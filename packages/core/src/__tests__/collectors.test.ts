import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CollectedPipelineResultSchema, type AgentAdapter, type AgentEvent, type ScheduleInput } from '@agentdesk/shared';
import { temporaryDirectory } from '../../../git-worktree/src/__tests__/git-fixture.js';
import {
  AgentDeskOrchestrator, AgentDeskStore, collectOpsHealth, collectTechIntel, workerMethods,
  type AdapterFactory, type OpsHealthDeps, type RemoteWorkerTransport,
} from '../index.js';
import { contributor, mock, reviewer } from './fixtures.js';

const now = () => new Date('2026-12-22T03:00:00Z');
const disk = (bavail: number, ffree = 75) => ({ blocks: 100, bavail, bsize: 4096, files: 100, ffree });
function host(overrides: { failed?: string; daemon?: string; errors?: string; ssh?: string } = {}) {
  const exec = vi.fn<NonNullable<OpsHealthDeps['exec']>>(async (cmd, args) => {
    let stdout = '';
    if (args.includes('--failed')) stdout = overrides.failed ?? '';
    else if (args[0] === 'show') stdout = args.at(-1) === 'agentdesk-daemon'
      ? overrides.daemon ?? 'active\r\nloaded\r\n' : 'not-found\ninactive\n';
    else if (cmd === 'ss') stdout = 'tcp LISTEN 0 32 [::]:443 *:*\nudp UNCONN 0 0 *:53 *:*\ntcp LISTEN 0 32 *:443 *:*';
    else if (cmd === 'journalctl') stdout = (args.includes('ssh') ? overrides.ssh : overrides.errors) ?? '';
    return { stdout, stderr: '', code: 0 };
  });
  return { now, platform: 'linux', cpus: () => 2, totalmem: () => 100, freemem: () => 30, loadavg: () => [1, 2, 1],
    uptime: () => 123, hostname: () => 'node-one', arch: () => 'x64', statfs: () => disk(60), exec } satisfies OpsHealthDeps;
}

describe('read-only ops collection', () => {
  it('allows absent services, handles systemd property order and sends only bounded probes', async () => {
    const deps = host();
    const result = await collectOpsHealth(deps);
    expect(result).toMatchObject({ severity: 'ok', durationMs: 0, anomalies: [], stats: {
      memUsedPct: 70, diskUsedPct: 40, inodeUsedPct: 25, daemon: 'active', relay: '未安装', listeningPorts: '53, 443',
    } });
    expect(deps.exec).toHaveBeenCalledTimes(6);
    expect(deps.exec).toHaveBeenCalledWith('ss', ['-tuln']);
    expect(deps.exec).toHaveBeenCalledWith('journalctl', expect.arrayContaining(['-n', '20', 'err..emerg', '24 hours ago']));
    expect(workerMethods.collect_ops_health.output.parse(result)).toEqual(result);
    expect(workerMethods.collect_ops_health.input.safeParse({ path: '/tmp' }).success).toBe(false);
    expect(CollectedPipelineResultSchema.safeParse({ ...result, reportFileName: '../report.md' }).success).toBe(false);
    expect(CollectedPipelineResultSchema.safeParse({ ...result, compactContext: 'a'.repeat(4001) }).success).toBe(false);
  });

  it('groups and redacts journal lines before storing any summary and counts only SSH failures', async () => {
    const secrets = 'Bearer hiddenA token=hiddenB api_key=hiddenC secret=hiddenD password="hidden E" sk-hiddenF ghp_hiddenG bot12:hiddenH'
      + ' Authorization: Basic hiddenI {"apiKey":"hiddenJ"}';
    const errors = [1, 2].map(i => '2026-12-22T01:00:0' + i + '+0000 srv daemon[' + i + ']: failure ' + secrets).join('\r\n');
    const ssh = 'Invalid user root\r\nFailed password for bob\r\nAccepted password\n'.repeat(25);
    const result = await collectOpsHealth({ ...host({ errors, ssh }), statfs: () => disk(20) });
    expect(result).toMatchObject({ severity: 'warn', stats: { sshFailures: 50, errorLogCount: 1 } });
    expect(result.anomalies).toHaveLength(3);
    expect(result.compactContext).toContain('[REDACTED]');
    expect(JSON.parse(result.compactContext).errors).toMatchObject([{ count: 2 }]);
    expect(JSON.stringify(result)).not.toMatch(/hidden|bob|root/);
    expect(result.deterministicMarkdown).toContain('2 次');
  });

  it('alerts on failed units, stopped services, disk and sustained load and bounds the context', async () => {
    const result = await collectOpsHealth({
      ...host({ failed: 'broken.service loaded failed failed broken', daemon: 'loaded\ninactive',
        errors: Array.from({ length: 20 }, (_, i) => i + 'x'.repeat(500)).join('\n') }),
      statfs: () => disk(10), loadavg: () => [1, 1, 4.1],
    });
    expect(result.severity).toBe('alert');
    for (const cause of ['broken.service', 'inactive', '90', '4.1']) expect(result.anomalies.join(' ')).toContain(cause);
    expect(result.compactContext.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(result.compactContext).errors.length).toBeLessThan(20);
    expect(result.deterministicMarkdown).toContain('19xxx');
  });

  it.each([
    [8, 100, 0, 'alert'], [15, 100, 0, 'warn'], [100, 10, 0, 'alert'], [100, 20, 0, 'warn'],
    [100, 100, 2.4, 'ok'], [100, 100, 4, 'warn'], [100, 100, 4.01, 'alert'],
  ] as const)('applies threshold boundaries at free %i, inodes %i and load %f', async (free, inodes, load, severity) => {
    const result = await collectOpsHealth({ ...host(), freemem: () => free, statfs: () => disk(50, inodes), loadavg: () => [0, 0, load] });
    expect(result.severity).toBe(severity);
  });

  it('skips Linux probes on Windows and tolerates missing mounts, commands and journal overflow', async () => {
    const deps = host();
    const statfs = vi.fn(() => { throw new Error('EPERM'); });
    const win = await collectOpsHealth({ ...deps, platform: 'win32', statfs });
    expect(statfs).toHaveBeenCalledWith(process.cwd());
    expect(deps.exec).not.toHaveBeenCalled();
    expect(win.stats.diskUsedPct).toBe('不可用');
    const missing = await collectOpsHealth({ ...deps, exec: async cmd => {
      if (cmd === 'journalctl') return { stdout: 'Failed password\n'.repeat(80), stderr: 'overflow', code: 1 };
      throw new Error('ENOENT');
    } });
    expect(missing).toMatchObject({ severity: 'ok', stats: { sshFailures: '不可用', daemon: '不可用' } });
  });
});

function feeds(fail = '') {
  return vi.fn<typeof fetch>(async input => {
    const url = String(input);
    if (fail && url.includes(fail)) return new Response('offline', { status: 503 });
    if (url.includes('api.github.com')) return Response.json({ items: [{
      full_name: url.includes('created:') ? 'Team/Seen' : 'Team/Fresh', description: 'A <b>useful</b>\nrepo', stargazers_count: 300,
    }] });
    if (url.endsWith('topstories.json')) return Response.json([12, 13, 14, '../untrusted', -3]);
    if (url.endsWith('12.json')) return Response.json({ title: 'Old post', url: 'https://EXAMPLE.org/old/' });
    if (url.endsWith('13.json')) return Response.json({ title: '<b>New</b>\u0000post', url: 'javascript:alert(1)', score: 42 });
    if (url.endsWith('14.json')) return Response.json({ title: 'Already covered', score: 99 });
    if (url.includes('huggingface.co')) return Response.json([{ paper: {
      title: 'Daily <em>paper</em>', id: '2612.12345', upvotes: 9, summary: '<p>Research</p>\r\nnotes',
    } }]);
    throw new Error('unexpected URL');
  });
}
describe('public tech intelligence', () => {
  it('fetches fixed GET endpoints, sanitizes text and matches normalized repository names, URLs and titles', async () => {
    const fetchImpl = feeds();
    const result = await collectTechIntel({ now, fetchImpl, recentMemoryTexts: [
      'team/seen', '[旧闻](https://example.org/OLD)', 'Already COVERED',
    ] });
    expect(result).toMatchObject({ severity: 'ok', stats: { dedupedCount: 3, itemCount: 3 } });
    expect(result.compactContext).not.toMatch(/Seen|Old post|Already|[<>]|javascript:|\\u0000/);
    for (const name of ['Team/Fresh', 'New post', 'Daily paper', 'Research notes']) expect(result.compactContext).toContain(name);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    const signals = new Set();
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/(?:api\.github\.com|hacker-news\.firebaseio\.com|huggingface\.co)\//);
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', signal: expect.any(AbortSignal) });
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
      signals.add(init?.signal);
    }
    expect(signals.size).toBe(4);
    expect(fetchImpl.mock.calls[0]?.[0]).toContain('created:>=2026-12-15');
    expect(fetchImpl.mock.calls[1]?.[0]).toContain('pushed:>=2026-12-20');
  });

  it('reports partial outages including HN items and a complete outage without losing healthy sources', async () => {
    for (const fail of ['huggingface.co', '/item/13']) {
      const result = await collectTechIntel({ now, fetchImpl: feeds(fail) });
      expect(result.severity).toBe('warn');
      expect(result.anomalies.join()).toContain(fail.includes('item') ? 'Hacker News' : 'Hugging Face');
      expect(result.compactContext).toContain('Team/Fresh');
    }
    const failed = await collectTechIntel({ now, fetchImpl: async () => { throw new Error('offline'); } });
    expect(failed).toMatchObject({ severity: 'warn', stats: { itemCount: 0, failedSources: 4 } });
    expect(failed.anomalies.join()).toContain('全部');
  });

  it('keeps complete JSON records under 10k while reporting all available entries', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('github.com')) return Response.json({ items: [] });
      if (url.includes('huggingface.co')) return Response.json([]);
      if (url.endsWith('topstories.json')) return Response.json(Array.from({ length: 30 }, (_, i) => i + 1));
      return Response.json({ title: url + 'y'.repeat(300), text: 'x'.repeat(1000), url: 'https://example.org/' + 'p'.repeat(400) + url });
    });
    const result = await collectTechIntel({ now, fetchImpl });
    expect(result.stats.itemCount).toBe(18);
    expect(result.compactContext.length).toBeLessThanOrEqual(10000);
    expect(JSON.parse(result.compactContext).items.length).toBeLessThan(18);
    expect(result.deterministicMarkdown).toContain('item/18.json');
  });
});

it('migrates old schedules and round-trips collector settings including explicit none and false', () => {
  const path = join(temporaryDirectory(), 'migration.db');
  const old = new AgentDeskStore(path);
  const projectId = old.createProject({ name: '项目', repoPath: '/repo' }).id;
  const { id } = old.createSchedule({ name: '旧任务', kind: 'task', projectId, providerId: mock.id, prompt: '巡检', cronExpr: '0 1 * * *' });
  old.close();
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE schedules DROP COLUMN collector_mode; ALTER TABLE schedules DROP COLUMN skip_llm_if_healthy;');
  db.close();
  const migrated = new AgentDeskStore(path);
  expect(migrated.requireSchedule(id).collectorMode).toBeUndefined();
  expect(migrated.requireSchedule(id).skipLlmIfHealthy).toBeUndefined();
  migrated.updateSchedule(id, { collectorMode: 'ops_health', skipLlmIfHealthy: true });
  migrated.close();
  const reopened = new AgentDeskStore(path);
  try {
    expect(reopened.requireSchedule(id)).toMatchObject({ collectorMode: 'ops_health', skipLlmIfHealthy: true });
    reopened.updateSchedule(id, { collectorMode: 'none', skipLlmIfHealthy: false });
    expect(reopened.requireSchedule(id)).toMatchObject({ collectorMode: 'none', skipLlmIfHealthy: false });
  } finally { reopened.close(); }
});

function setup(workspaceMode: 'git_worktree' | 'folder_artifacts' = 'folder_artifacts') {
  const root = temporaryDirectory();
  const repoPath = join(root, 'project');
  const worktreeRoot = join(root, 'wt');
  const runtimeDir = join(root, 'tmp');
  mkdirSync(repoPath);
  const store = new AgentDeskStore();
  const project = store.createProject({ name: '产线', workspaceMode, repoPath, worktreeRoot, dataPolicy: 'private' });
  const ops: OpsHealthDeps = host();
  const intel = { now, fetchImpl: feeds() };
  const pushed: string[] = [];
  const starts: Parameters<AgentAdapter['startSession']>[0][] = [];
  const prompts: string[] = [];
  const replies: (string | Error)[] = [];
  const adapterFactory = vi.fn<AdapterFactory>(manifest => {
    let taskId: string;
    return {
      manifest, probe: async () => ({ available: true }),
      async startSession(input) {
        starts.push(input);
        taskId = input.taskId;
        return randomUUID();
      },
      async *prompt(sessionId, prompt) {
        prompts.push(prompt);
        const response = replies.shift() ?? '# 单轮报告';
        if (response instanceof Error) throw response;
        yield { taskId, sessionId, timestamp: now().toISOString(), kind: 'message', channel: 'output', text: response };
      },
      async closeSession() {}, async decidePermission() {}, async cancel() {},
    };
  });
  const engine = new AgentDeskOrchestrator({
    store, providers: [mock, contributor, reviewer], schedulerIntervalMs: 0, runtimeDir, adapterFactory,
    collectorDeps: { ops, intel },
    fetchImpl: async (_, init) => {
      pushed.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true });
    },
    resolveSecret: () => 'test',
  });
  onTestFinished(async () => { await engine.close(); store.close(); });
  store.setBriefingWebhook({ enabled: true, kind: 'telegram', telegramChatId: '123',
    url: 'https://api.telegram.org/bot${secret:KEY}/sendMessage' });
  const schedule = (overrides: Partial<ScheduleInput> = {}) => engine.createSchedule({
    kind: 'task', name: '每日巡检', prompt: '生成报告', projectId: project.id, providerId: mock.id, pushWebhook: true,
    collectorMode: 'ops_health', cronExpr: '0 7 * * *', ...overrides,
  }).id;
  async function run(id: string) {
    const result = await engine.runScheduleNow(id);
    await vi.waitFor(() => expect(store.requireSchedule(id).lastStatus).toBe('succeeded'), { interval: 10, timeout: 5000 });
    return store.requireTask(result.lastTaskId!);
  }
  return { store, engine, project, ops, intel, starts, adapterFactory, prompts, replies, pushed, worktreeRoot, schedule, run };
}

describe('scheduled pipeline execution', () => {
  it('archives green reports at zero cost, reuses one card, isolates notifications and preserves both archives', async () => {
    const { store, project, ops, schedule, run, adapterFactory, pushed } = setup();
    const id = schedule({ reuseSession: true, skipLlmIfHealthy: true });
    const first = await run(id);
    expect(first.status).toBe('completed');
    expect(first.worktreePath).toContain(join(project.repoPath, 'outputs'));
    expect(store.listSessions(first.id)).toMatchObject([{ exitCode: 0 }]);
    expect(store.listTaskEvents(first.id).filter(({ event }) => event.kind === 'message')).toHaveLength(1);
    expect(store.searchMemories({ projectId: project.id, q: 'ops-health-report.md' })).toHaveLength(1);
    store.updateTask(first.id, { reviewSummary: '旧审阅', reviewProviderId: reviewer.id, verificationStatus: 'passed' });
    ops.hostname = () => 'node-two';
    const second = await run(id);
    expect(second.id).toBe(first.id);
    expect(second.worktreePath).toBe(first.worktreePath + '-2');
    expect(second.reviewProviderId ?? second.reviewSummary ?? second.verificationStatus).toBeUndefined();
    expect(store.listTasks()).toHaveLength(1);
    expect(store.listUsageRecords()).toHaveLength(0);
    expect(adapterFactory).not.toHaveBeenCalled();
    for (const [i, task] of [first, second].entries()) {
      const name = i ? 'node-two' : 'node-one';
      expect(readFileSync(join(task.worktreePath!, 'ops-health-report.md'), 'utf8')).toContain(name);
      expect(pushed[i]).toContain('【产线绿灯 · 0 Token】');
      expect(pushed[i]).toContain('采集引擎：03 运维确定性采集');
      expect(pushed[i]).toContain(name);
    }
    expect(pushed[1]).not.toContain('node-one');
    expect(store.listSessions(first.id).every(s => !existsSync(s.worktreePath))).toBe(true);
  });

  it('keeps alerts for review after one isolated no-tool turn, and recovers a missing workspace on reuse', async () => {
    const { ops, engine, starts, prompts, schedule, run, pushed, adapterFactory } = setup();
    ops.statfs = () => disk(9);
    const id = schedule({ reuseSession: true, permissionMode: 'full_access' });
    const task = await run(id);
    expect(task.status).toBe('reviewing');
    expect(task.mergedTargetCommit).toBeUndefined();
    expect(engine.taskView(task).canPrompt).toBe(true);
    expect(adapterFactory).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('严禁调用任何工具');
    expect(prompts[0]).toContain('严重度：alert');
    expect(starts[0]?.config).toMatchObject({ generatedFiles: [], mountedSkillDirs: [] });
    expect(basename(starts[0]!.worktree.path)).toMatch(/^pipe-/);
    expect(existsSync(starts[0]!.worktree.path)).toBe(false);
    expect(readFileSync(join(task.worktreePath!, 'ops-health-report.md'), 'utf8')).toBe('# 单轮报告');
    expect(pushed[0]).toContain('【产线告警】');
    renameSync(task.worktreePath!, task.worktreePath + '-moved');
    ops.statfs = () => disk(20);
    const next = await run(id);
    expect(next).toMatchObject({ id: task.id, status: 'completed' });
    expect(pushed[1]).toContain('【产线预警】');
  });

  it('deduplicates scoped and global intel memories, archives synthesis and falls back on quota or empty replies', async () => {
    const { store, engine, project, schedule, run, prompts, replies, pushed } = setup();
    engine.createMemory({ projectId: project.id, department: 'intelligence', title: 'Team/Seen', content: '项目历史' });
    engine.createMemory({ department: 'intelligence', title: '全局', content: 'https://example.org/old' });
    engine.createMemory({ department: 'operations', title: 'Team/Fresh', content: '其他部门' });
    const id = schedule({ collectorMode: 'tech_intel', department: 'intelligence' });
    const task = await run(id);
    expect(task.status).toBe('completed');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Team\/Seen|Old post/);
    expect(prompts[0]).toContain('Team/Fresh');
    const context = prompts[0]!.split('\n').at(-1)!;
    expect(context.length).toBeLessThanOrEqual(10_000);
    expect(JSON.parse(context).stats.dedupedCount).toBe(2);
    expect(readFileSync(join(task.worktreePath!, 'tech-intelligence-brief.md'), 'utf8')).toBe('# 单轮报告');
    expect(pushed[0]).toContain('单轮 1-shot 研判');
    for (const error of [new Error('quota exceeded'), '  ']) {
      replies.push(error);
      const fallback = await run(id);
      expect(fallback.id).not.toBe(task.id);
      expect(readFileSync(join(fallback.worktreePath!, 'tech-intelligence-brief.md'), 'utf8')).toContain('技术情报');
      expect(pushed.at(-1)).toContain('技术情报');
    }
    expect(store.listTasks()).toHaveLength(3);
  });

  it('deduplicates fallback providers and keeps review failures in reviewing', async () => {
    const { run, schedule, replies, adapterFactory, pushed } = setup();
    replies.push(new Error('HTTP 429'), '备用报告');
    const task = await run(schedule({ skipLlmIfHealthy: false, fallbackProviderIds: [mock.id, contributor.id, reviewer.id] }));
    expect(task.providerId).toBe(reviewer.id);
    expect(adapterFactory).toHaveBeenCalledTimes(2);
    expect(pushed[0]).toContain('备用报告');
    replies.push(new Error('review failure'));
    const reviewed = await run(schedule({ autoReviewProviderId: reviewer.id }));
    expect(reviewed.status).toBe('reviewing');
    expect(reviewed.reviewSummary).toBeUndefined();
  });

  it('skips healthy intel only on opt-in and still synthesizes a partial outage', async () => {
    const { run, schedule, adapterFactory, intel, prompts, pushed } = setup();
    const id = schedule({ collectorMode: 'tech_intel', skipLlmIfHealthy: true, useMemory: false });
    const green = await run(id);
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(pushed[0]).toContain('【产线绿灯 · 0 Token】');
    intel.fetchImpl = feeds('huggingface.co');
    const warning = await run(id);
    expect(warning.id).not.toBe(green.id);
    expect(adapterFactory).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain('Team/Fresh');
    expect(pushed[1]).toContain('【产线预警】');
  });

  it('never calls Git and reuses a pathless task without enabling revision, including on alert', async () => {
    const { project, store, ops, engine, worktreeRoot, schedule, run } = setup('git_worktree');
    const id = schedule({ reuseSession: true });
    const first = await run(id);
    expect(first.status).toBe('completed');
    ops.freemem = () => 1;
    const second = await run(id);
    expect(second).toMatchObject({ id: first.id, status: 'reviewing' });
    expect(second.branchName ?? second.worktreePath).toBeUndefined();
    expect(engine.taskView(second)).toMatchObject({ canPrompt: false, canOpenTerminal: false });
    expect(store.listTasks()).toHaveLength(1);
    expect(readdirSync(project.repoPath)).toEqual([]);
    expect(existsSync(worktreeRoot)).toBe(false);
  });

  it('checks provider policy before even a zero-token dispatch', async () => {
    const { engine, schedule, store, adapterFactory, ops } = setup();
    const id = schedule({ providerId: contributor.id });
    await expect(engine.runScheduleNow(id)).rejects.toMatchObject({ code: 'PRIVACY_POLICY_VIOLATION' });
    expect(store.requireSchedule(id).lastStatus).toBe('failed');
    expect(ops.exec).not.toHaveBeenCalled();
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(store.listTasks()).toHaveLength(0);
  });

  it('denies tool requests during synthesis even if a schedule grants full access', async () => {
    const { adapterFactory, run, schedule } = setup();
    const decisions: string[] = [];
    const create = adapterFactory.getMockImplementation()!;
    adapterFactory.mockImplementation((manifest, options) => {
      const adapter = create(manifest, options);
      const start = adapter.startSession;
      let taskId: string;
      return {
        ...adapter,
        startSession(input) { taskId = input.taskId; return start(input); },
        async *prompt(sessionId, prompt) {
          for (const action of ['read_file', 'run_command'] as const) {
            const decision = await options.onPermissionRequest!({
              taskId, sessionId, timestamp: now().toISOString(), action, id: randomUUID(), risk: 'low',
              description: '工具探测', targetPath: 'test.txt',
            }, options.signal!);
            if (decision) decisions.push(decision.decision);
          }
          yield* adapter.prompt(sessionId, prompt);
        },
      };
    });
    await run(schedule({ skipLlmIfHealthy: false, permissionMode: 'full_access' }));
    expect(decisions).toEqual(['deny', 'deny']);
  });

  it('collects on the worker via an empty RPC and archives on the controller', async () => {
    const { engine, ops, run, schedule, pushed } = setup();
    const call = vi.fn(async () => collectOpsHealth({ ...host(), hostname: () => 'remote-node' }));
    engine.setRemoteWorker({ isNodeOnline: () => true, call } as unknown as RemoteWorkerTransport);
    const task = await run(schedule({ nodeId: 'oci-phoenix' }));
    expect(call).toHaveBeenCalledExactlyOnceWith('oci-phoenix', 'collect_ops_health', {});
    expect(ops.exec).not.toHaveBeenCalled();
    expect(readFileSync(join(task.worktreePath!, 'ops-health-report.md'), 'utf8')).toContain('remote-node');
    expect(pushed[0]).toContain('remote-node');
  });

  it('checks remote policy before an isolated alert turn without transferring assets or creating a checkout', async () => {
    const { engine, adapterFactory, run, schedule, pushed } = setup();
    const sessionId = randomUUID();
    let emit: (event: AgentEvent) => void;
    const call = vi.fn(async (_node: string, method: string, input: { taskId: string }) => {
      if (method === 'collect_ops_health') return collectOpsHealth({ ...host(), freemem: () => 5 });
      if (method === 'prepare_task') return { sessionId, worktree: { path: '/tmp/run-worker', repoPath: '/tmp/run-worker', branch: '', baseCommit: '' } };
      if (method === 'run_turn') emit({ sessionId, taskId: input.taskId, kind: 'message', timestamp: now().toISOString(), text: '远程报告' });
      return null;
    });
    engine.setRemoteWorker({
      isNodeOnline: () => true, call,
      listen(_id: string, receive: typeof emit) { emit = receive; return () => {}; },
    } as unknown as RemoteWorkerTransport);
    const task = await run(schedule({ nodeId: 'oci-phoenix' }));
    expect(call.mock.calls.map(([, method]) => method)).toEqual([
      'collect_ops_health', 'check_policy', 'prepare_task', 'run_turn', 'close_turn',
    ]);
    expect(call.mock.calls[2]?.[2]).toMatchObject({ projectPolicy: 'private', assets: undefined });
    expect(task.status).toBe('reviewing');
    expect(adapterFactory).not.toHaveBeenCalled();
    expect(pushed[0]).toContain('远程报告');
  });
});
