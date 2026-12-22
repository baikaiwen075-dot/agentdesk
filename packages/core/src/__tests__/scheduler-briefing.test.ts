import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { gitFixture, temporaryDirectory } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, deliverBriefingWebhook, webhookTestMessage } from '../index.js';
import { contributor, decision, mock } from './fixtures.js';

const daily = { name: '晨报', kind: 'briefing', cronExpr: '* * * * *' } as const;
const webhook = { enabled: true, kind: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/${secret:KEY}' } as const;
function setup(path?: string) {
  const store = new AgentDeskStore(path);
  const engine = new AgentDeskOrchestrator({ store, providers: [mock, contributor], schedulerIntervalMs: 0 });
  onTestFinished(async () => { await engine.close(); store.close(); });
  return { store, engine };
}

describe('persistent scheduler', () => {
  it('migrates legacy schedules and retains their binding across failed dispatch and restart', async () => {
    const path = join(temporaryDirectory(), 'schedules.db');
    const old = new AgentDeskStore(path);
    const projectId = old.createProject({ name: '项目', repoPath: join(temporaryDirectory(), 'missing') }).id;
    const { id } = old.createSchedule({ ...daily, kind: 'task', projectId, providerId: mock.id, prompt: '无' });
    old.close();
    const db = new DatabaseSync(path);
    db.exec('ALTER TABLE schedules DROP COLUMN reuse_session; ALTER TABLE schedules DROP COLUMN thread_task_id;');
    db.close();
    const migrated = new AgentDeskStore(path);
    expect(migrated.requireSchedule(id).reuseSession).toBeUndefined();
    migrated.updateSchedule(id, { reuseSession: true, threadTaskId: 'bound' });
    migrated.close();
    const { engine, store } = setup(path);
    await expect(engine.runScheduleNow(id)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(store.requireSchedule(id)).toMatchObject({ reuseSession: true, threadTaskId: 'bound', lastStatus: 'failed' });
    expect(engine.updateSchedule(id, { nodeId: 'oci-phoenix' }).threadTaskId).toBeUndefined();
  });

  it('runs twice in one persistent task and clears its binding when disabled', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { engine, store } = setup();
    const projectId = store.createProject({ name: '执行', repoPath, worktreeRoot }).id;
    const s = engine.createSchedule({ ...daily, projectId, kind: 'task', providerId: mock.id, prompt: 'chat:每日', reuseSession: true });
    const run = async () => {
      const result = await engine.runScheduleNow(s.id);
      await vi.waitFor(() => expect(store.requireSchedule(s.id).lastStatus).toBe('succeeded'), { timeout: 20_000 });
      return result;
    };
    const first = await run();
    expect(first.threadTaskId).toBeTruthy();
    expect(await run()).toMatchObject({ lastTaskId: first.threadTaskId, threadTaskId: first.threadTaskId });
    expect(store.listTasks()).toHaveLength(1);
    expect(store.listSessions(first.threadTaskId!)).toHaveLength(2);
    expect(store.listTaskEvents(first.threadTaskId!).some(({ event }) => event.kind === 'diagnostic'
      && /\[定时执行 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\nchat:每日/.test(event.message))).toBe(true);
    expect(engine.updateSchedule(s.id, { reuseSession: false }).threadTaskId).toBeUndefined();
    expect(store.requireSchedule(s.id).reuseSession).toBe(false);
  }, 45_000);

  it('migrates existing rows, reopens flags and reports and recovers interrupted schedules', async () => {
    const path = join(temporaryDirectory(), 'old.db');
    const old = new AgentDeskStore(path);
    const { id: projectId } = old.createProject({ name: '项目', repoPath: '/repo' });
    const task = old.createTask({ projectId, title: '旧任务', prompt: 'test' });
    old.close();
    const db = new DatabaseSync(path);
    db.exec('ALTER TABLE projects DROP COLUMN department; ALTER TABLE tasks DROP COLUMN department;'
      + 'DROP TABLE schedules; DROP TABLE briefings; DROP TABLE system_settings;');
    db.close();
    const migrated = new AgentDeskStore(path);
    expect(migrated.requireTask(task.id).department).toBeUndefined();
    migrated.updateTask(task.id, { department: 'admin' });
    migrated.updateProject(projectId, { department: 'operations' });
    const s = migrated.createSchedule({ ...daily, projectId, enabled: false, autoReviewLoop: false, pushWebhook: true,
      lastStatus: 'running', fallbackProviderIds: ['mock'], verifyCommand: ['node', '-v'] });
    migrated.setBriefingWebhook(webhook);
    migrated.close();
    const { engine, store } = setup(path);
    expect(store.requireProject(projectId).department).toBe('operations');
    expect(store.requireTask(task.id).department).toBe('admin');
    expect(store.listSchedules(projectId)).toMatchObject([{ ...s, updatedAt: expect.any(String), lastStatus: 'failed',
      lastError: 'Daemon restarted during scheduled run' }]);
    expect(store.getBriefingWebhook()).toEqual(webhook);
    const b = await engine.generateBriefing({ projectId, pushWebhook: true });
    expect(b.webhookStatus).toBe('failed');
    expect(b.webhookError).toContain('SECRET_NOT_FOUND');
    expect(store.listBriefings(projectId, 1)).toEqual([b]);
    expect(store.updateBriefing(b.id, { title: '归档' }).title).toBe('归档');
    expect(store.deleteBriefing(b.id)).toBe(true);
    expect(store.deleteBriefingWebhook()).toBe(true);
    engine.deleteSchedule(s.id);
    expect(store.listSchedules()).toEqual([]);
  });

  it('runs the optional unreferenced timer and clears it during shutdown', async () => {
    vi.useFakeTimers();
    const store = new AgentDeskStore();
    const engine = new AgentDeskOrchestrator({ store, providers: [] });
    try {
      vi.setSystemTime(new Date(2026, 11, 15, 8, 0, 50));
      engine.createSchedule(daily);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.listBriefings()).toHaveLength(1);
      await engine.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); store.close(); }
  });

  it('claims a minute once, permits manual execution when paused and drains its clock', async () => {
    const { engine, store } = setup();
    const s = engine.createSchedule(daily);
    const date = new Date(s.nextRunAt!);
    await Promise.all([engine.tickSchedules(date), engine.tickSchedules(date)]);
    await engine.tickSchedules(new Date(+date + 30_000));
    expect(store.listBriefings()).toHaveLength(1);
    expect(store.requireSchedule(s.id)).toMatchObject({ lastStatus: 'succeeded', lastRunAt: date.toISOString(),
      nextRunAt: new Date(+date + 60_000).toISOString(), lastBriefingId: store.listBriefings()[0]!.id });
    engine.updateSchedule(s.id, { enabled: false });
    await engine.tickSchedules(new Date(+date + 120_000));
    expect((await engine.runScheduleNow(s.id)).nextRunAt).toBeUndefined();
    expect(store.listBriefings()).toHaveLength(2);
    await engine.close();
    await expect(engine.runScheduleNow(s.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('waits for real worktree jobs and records success and failure without overlapping', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { engine, store } = setup();
    const projectId = store.createProject({ name: '执行', repoPath, worktreeRoot }).id;
    const s = engine.createSchedule({ ...daily, projectId, kind: 'task', providerId: 'mock', taskTitle: '检查',
      department: 'learning', autoReviewLoop: true, fallbackProviderIds: [], prompt: 'no changes', budgetLimitUsd: 1 });
    const date = new Date(s.nextRunAt!);
    await Promise.all([engine.tickSchedules(date), engine.tickSchedules(date)]);
    await expect(engine.runScheduleNow(s.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const current = () => store.requireSchedule(s.id);
    expect(store.listTasks()).toMatchObject([{ id: current().lastTaskId, title: '检查', autoReviewLoop: true,
      department: 'learning', budgetLimitUsd: 1 }]);
    await vi.waitFor(() => expect(current().lastStatus).toBe('succeeded'), { timeout: 20_000 });
    engine.updateSchedule(s.id, { prompt: 'broken' });
    await engine.runScheduleNow(s.id);
    await vi.waitFor(() => expect(current().lastStatus).toBe('failed'), { timeout: 20_000 });
    expect(store.listTasks()).toHaveLength(2);
  }, 45_000);
});

describe('briefing privacy and progress', () => {
  it('uses an isolated read-only turn, applies account policy and falls back on quota', async () => {
    const store = new AgentDeskStore();
    const project = store.createProject({ name: '私有', repoPath: '/project' });
    store.createTask({ projectId: project.id, title: '真实进展', prompt: '保密指令', status: 'completed' });
    let scratch = '', taskId = '', sent = '', calls = 0;
    const engine = new AgentDeskOrchestrator({
      store, providers: [mock, { ...mock, id: 'blocked' }], accountPolicies: { blocked: 'training_allowed' },
      adapterFactory: manifest => ({
        manifest, probe: async () => ({ available: true }), cancel: async () => {}, closeSession: async () => {},
        decidePermission: async () => {},
        async startSession(options) {
          calls++;
          scratch = options.worktree.path;
          taskId = options.taskId;
          expect(options.projectPolicy).toBe('private');
          expect(options.config.generatedFiles).toEqual([]);
          expect(existsSync(scratch)).toBe(true);
          return 's' + calls;
        },
        async *prompt(sessionId, prompt) {
          sent = prompt;
          if (calls > 1) throw new Error('429 rate limit exceeded');
          yield { sessionId, taskId, timestamp: new Date().toISOString(), kind: 'message', text: '本日进展顺利。' };
        },
      }),
    });
    onTestFinished(async () => { await engine.close(); store.close(); });
    const blocked = await engine.generateBriefing({ providerId: 'blocked' });
    expect(blocked.markdown).toContain('隐私策略');
    expect(calls).toBe(0);
    const success = await engine.generateBriefing({ providerId: 'mock' });
    expect(success.aiNarrative).toBe('本日进展顺利。');
    expect(sent).toContain('真实进展');
    expect(sent).not.toContain('保密指令');
    expect(existsSync(scratch)).toBe(false);
    const failed = await engine.generateBriefing({ providerId: 'mock' });
    expect(failed.aiNarrative).toBeUndefined();
    expect(failed.markdown).toContain('AI 摘要暂不可用');
    expect(failed.markdown).toContain('真实进展');
  });

  it('includes usage, decisions, verdicts and fallback events and blocks global private narration', async () => {
    const { engine, store } = setup();
    const publicProject = store.createProject({ repoPath: '/public', name: '公开', dataPolicy: 'training_allowed' });
    const projectId = store.createProject({ repoPath: '/private', name: '私有', department: 'intelligence' }).id;
    const base = { projectId, title: '内部标题', prompt: '不发送此指令' };
    const task = store.createTask({ ...base, status: 'completed', department: 'content', mergedTargetCommit: 'hash' });
    store.createTask({ ...base, status: 'failed', reviewSummary: '【高危】错误' });
    store.createTask({ ...base, status: 'reviewing', autoReviewLoop: true, reviewSummary: '[VERDICT: PASS]' });
    for (let i = 0; i < 2; i++) store.createTask({ ...base, status: 'reviewing', raceId: 'race' });
    store.createTask({ ...base, projectId: publicProject.id, status: 'running', department: 'content' });
    const taskId = task.id, timestamp = new Date().toISOString();
    const sessionId = store.createSession({ taskId, nodeId: task.nodeId, providerId: 'mock', worktreePath: '/wt' }).id;
    store.createApproval({ id: 'a', sessionId, taskId, timestamp, description: '检查写入', risk: 'medium', action: 'write_file' });
    store.appendEvent({ sessionId, taskId, kind: 'diagnostic', level: 'info', message: '触发限额，切换至 mock', timestamp });
    store.recordUsage({ projectId, taskId, sessionId, providerId: 'mock', billingMode: 'api', estimatedCostUsd: 0.25,
      usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 5 } });
    store.createTask({ ...base, status: 'failed', updatedAt: '2001-01-01T00:00:00Z' });
    engine.createSchedule(daily);
    const report = await engine.generateBriefing({ providerId: contributor.id });
    expect(store.listTasks()).toHaveLength(7);
    expect(report.stats).toMatchObject({ totalTasks: 6, totalTokens: 45, estimatedApiCostUsd: 0.25,
      activeSchedules: 1, pendingApprovals: 1, byDepartment: { intelligence: { completed: 1, reviewing: 3, failed: 1 },
        content: { active: 1 } } });
    expect(report.pendingDecisions).toHaveLength(3);
    for (const label of ['已合并', '绿灯', '中高危', '限额', '待审批', '赛马待采纳', '隐私策略', '情报研究部']) {
      expect(report.markdown).toContain(label);
    }
    expect(report.markdown).not.toContain(base.prompt);
    const scoped = await engine.generateBriefing({ projectId: publicProject.id });
    expect(scoped.markdown).not.toContain('检查写入');
    expect(scoped.stats.totalTokens).toBe(0);
  });
});

describe('webhook wire format', () => {
  it('adopts the last task and pushes only the newest queued or revised reply', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const engine = new AgentDeskOrchestrator({ store, providers: [mock], schedulerIntervalMs: 0, fetchImpl, resolveSecret: () => 'tok' });
    onTestFinished(async () => { await engine.close(); store.close(); });
    store.setBriefingWebhook({ ...webhook, kind: 'telegram', telegramChatId: '123' });
    const projectId = store.createProject({ name: '执行', repoPath, worktreeRoot }).id;
    const task = await engine.dispatchSingleTask({ projectId, providerId: mock.id, title: '巡检', prompt: 'first' });
    const pending = await vi.waitUntil(() => engine.permissionGate.listPending()[0], { timeout: 15_000 });
    const s = engine.createSchedule({ ...daily, kind: 'task', projectId, providerId: mock.id, prompt: 'chat:排队', pushWebhook: true });
    store.updateSchedule(s.id, { lastTaskId: task.id });
    engine.updateSchedule(s.id, { reuseSession: true });
    expect((await engine.runScheduleNow(s.id)).threadTaskId).toBe(task.id);
    engine.decideApproval(decision(pending!.id), 'desktop');
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    expect(store.listSessions(task.id)).toHaveLength(1);
    const payload = () => String(fetchImpl.mock.calls.at(-1)?.[1]?.body);
    expect(payload()).toContain('Reply:排队');
    expect(payload()).not.toContain('finished first.txt');
    engine.updateSchedule(s.id, { prompt: 'chat:修订' });
    await engine.runScheduleNow(s.id);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2), { timeout: 15_000 });
    expect(payload()).toContain('Reply:修订');
    expect(payload()).not.toContain('Reply:排队');
    expect(store.listSessions(task.id)).toHaveLength(2);
  }, 50_000);

  it.each(['generic', 'telegram', 'discord', 'feishu'] as const)('formats %s with secrets only at delivery', async kind => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const message = { ...webhookTestMessage(), markdown: '测'.repeat(2000) };
    const input = { ...webhook, kind, telegramChatId: '123', headers: { Authorization: 'Bearer ${secret:KEY}' } };
    expect(await deliverBriefingWebhook(input, message, { fetchImpl, resolveSecret: () => 'resolved' })).toEqual({ webhookStatus: 'sent' });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(webhook.url.replace('${secret:KEY}', 'resolved'));
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer resolved');
    const text = message.markdown;
    expect(JSON.parse(String(init?.body))).toEqual({
      generic: message, discord: { content: text.slice(0, 1950) }, feishu: { msg_type: 'text', content: { text } },
      telegram: { chat_id: '123', text },
    }[kind]);
  });
  it('blocks internal hosts, mapped IPs and leaking error details', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('resolved'));
    for (const host of ['127.1', '10.1.1.2', '172.31.0.1', '169.254.1.1', '192.168.1.2', '240.0.0.1', '198.18.0.1',
      'localhost.', 'box.local', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[fd00::2]', '[fe80::1]']) {
      expect((await deliverBriefingWebhook({ ...webhook, url: 'https://' + host }, webhookTestMessage(), { fetchImpl })).webhookStatus)
        .toBe('failed');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    const failure = await deliverBriefingWebhook(webhook, webhookTestMessage(), { fetchImpl, resolveSecret: () => 'resolved' });
    expect(failure.webhookError).not.toContain('resolved');
  });

  it('truncates long Telegram messages at 4000 chars and pushes scheduled task completions', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const longMsg = { ...webhookTestMessage(), markdown: 'A'.repeat(4500) };
    const tgHook = {
      enabled: true,
      kind: 'telegram' as const,
      url: 'https://api.telegram.org/bot${secret:TELEGRAM_BOT_TOKEN}/sendMessage',
      telegramChatId: '998877',
    };
    expect(await deliverBriefingWebhook(tgHook, longMsg, { fetchImpl, resolveSecret: () => 'tok' })).toEqual({ webhookStatus: 'sent' });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { chat_id: string; text: string };
    expect(body.chat_id).toBe('998877');
    expect(body.text.length).toBeLessThanOrEqual(4000);
    expect(body.text).toContain('完整内容请在 AgentDesk 查看');

    const { repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const engine = new AgentDeskOrchestrator({
      store, providers: [mock], schedulerIntervalMs: 0,
      fetchImpl, resolveSecret: () => 'tok',
    });
    onTestFinished(async () => { await engine.close(); store.close(); });
    store.setBriefingWebhook(tgHook);
    const projectId = store.createProject({ name: '运维产线', repoPath, worktreeRoot, department: 'operations' }).id;
    const sched = engine.createSchedule({
      ...daily, projectId, kind: 'task', providerId: 'mock', taskTitle: '每日巡检',
      prompt: 'no changes', pushWebhook: true, permissionMode: 'auto',
    });
    await engine.runScheduleNow(sched.id);
    await vi.waitFor(() => expect(store.requireSchedule(sched.id).lastStatus).toBe('succeeded'), { timeout: 20_000 });
    await vi.waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    const pushPayload = JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body)) as { chat_id: string; text: string };
    expect(pushPayload.chat_id).toBe('998877');
    expect(pushPayload.text).toContain('每日巡检');
    expect(pushPayload.text).toContain('运维产线');
  }, 45_000);
});
