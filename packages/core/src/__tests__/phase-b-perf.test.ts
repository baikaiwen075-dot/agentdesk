import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { UniversalAcpAdapter } from '@agentdesk/acp-runtime';
import { loadAssetLibrary } from '@agentdesk/config-compiler';
import type { AgentEvent } from '@agentdesk/shared';
import { git, gitFixture, temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskStore, AgentDeskOrchestrator, type StoredTaskEvent } from '../index.js';
import { AgentSessions } from '../sessions.js';
import { mock } from './fixtures.js';

const timestamp = '2026-12-01T00:00:00.000Z';
const providerId = mock.id;

function fixture(path?: string) {
  const store = new AgentDeskStore(path);
  onTestFinished(() => store.close());
  const project = store.createProject({ repoPath: process.cwd(), name: 'Test' });
  const task = store.createTask({ title: 'Test', projectId: project.id, prompt: 'test', providerId });
  return { store, project, task };
}

function stream(coalesceMs?: number) {
  const { store, project, task } = fixture();
  const pushed: StoredTaskEvent[] = [];
  const sessions = new AgentSessions(store, { coalesceMs });
  sessions.subscribe(frame => {
    if (frame.type === 'event_push') pushed.push({ seq: frame.seq!, event: frame.event });
  });
  const context = { taskId: task.id, sessionId: 'session', timestamp };
  const message = (text: string, channel?: 'output' | 'thought' | 'plan') =>
    ({ ...context, kind: 'message' as const, text, channel });
  const controller = new AbortController();
  const run = (prompt: () => AsyncIterable<AgentEvent>, target = task, sessionId = context.sessionId) => sessions.run({
    task: target, project, provider: mock, prompt: target.prompt, signal: controller.signal,
    profile: { id: 'dev', name: 'Dev', ruleIds: [], skillIds: [], mcpServerIds: [],
      permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' } },
    worktree: { repoPath: project.repoPath, path: project.repoPath, branch: 'main', baseCommit: '' },
    config: { worktreePath: project.repoPath, providerId, generatedFiles: [], mountedSkillDirs: [] },
    adapterFactory: manifest => ({
      manifest, probe: async () => ({ available: true }), startSession: async () => sessionId, prompt,
      cancel: async () => {}, closeSession: async () => {}, decidePermission: async () => {},
    }),
  });
  return { context, message, run, controller, pushed, store, project, rows: () => store.listTaskEvents(task.id) };
}

describe('stream persistence', () => {
  it('preserves text and push sequence across channels, tools, status, long chunks and end of stream', async () => {
    const { run, pushed, rows, context, message } = stream();
    await run(async function* () {
      for (let i = 0; i < 100; i++) yield message('abcde', i % 2 ? undefined : 'output');
      yield message('think', 'thought');
      const burst = rows();
      expect(burst.length).toBeLessThanOrEqual(3);
      expect(burst.map(r => r.event.kind === 'message' && r.event.text).join('')).toBe('abcde'.repeat(100));
      yield message('plan', 'plan');
      expect(rows().at(-1)?.event).toMatchObject({ text: 'think' });
      yield { ...context, kind: 'tool_call', callId: 'id', name: 'read', input: {} };
      expect(rows().slice(-2).map(r => r.event.kind)).toEqual(['message', 'tool_call']);
      yield message('next');
      yield { ...context, kind: 'status', status: 'running' };
      expect(rows().slice(-2).map(r => r.event.kind)).toEqual(['message', 'status']);
      yield message('x'.repeat(4095));
      yield message('x');
      expect(rows().at(-1)?.event).toMatchObject({ text: 'x'.repeat(4096) });
      yield message('end');
    });
    expect(rows().at(-1)?.event).toMatchObject({ text: 'end' });
    expect(rows()).toEqual(pushed);
    expect(pushed.map(r => r.seq)).toEqual(pushed.map((_, i) => i + 1));
  });

  it('flushes on timer and abort even when the producer is paused', async () => {
    const { run, message, controller, rows } = stream(15);
    await expect(run(async function* () {
      yield message('first');
      await delay(40);
      expect(rows()).toHaveLength(1);
      yield message('second');
      controller.abort();
      expect(rows()).toHaveLength(2);
    })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('can disable coalescing', async () => {
    const { run, message, rows } = stream(0);
    await run(async function* () { yield message('a'); yield message('b'); });
    expect(rows()).toHaveLength(2);
  });

  it('preserves global SQLite ordering when tasks interleave and a producer fails', async () => {
    const { store, project, run, message, pushed, rows } = stream();
    const other = store.createTask({ title: 'Other', projectId: project.id, prompt: 'other', providerId });
    await expect(run(async function* () {
      yield message('before');
      await run(async function* () {
        yield { ...message('between'), taskId: other.id, sessionId: 'other' };
      }, other, 'other');
      yield message('after');
      throw new Error('producer failed');
    })).rejects.toThrow('producer failed');
    expect(pushed.map(({ event }) => event.kind === 'message' && event.text)).toEqual(['before', 'between', 'after']);
    expect(rows().map(r => r.seq)).toEqual([1, 3]);
    expect(store.listTaskEvents(other.id)[0]?.seq).toBe(2);
  });
});

describe('SQLite telemetry', () => {
  it('tunes the live connection, migrates indexes and uses indexed plans for the actual cached SQL', () => {
    const path = join(temporaryDirectory(), 'legacy.db');
    const { store } = fixture(path);
    const db = store['db'];
    for (const [pragma, value] of Object.entries({
      synchronous: 1, temp_store: 2, cache_size: -16000, busy_timeout: 5000, foreign_keys: 1, journal_mode: 'wal',
    })) expect(Object.values(db.prepare('PRAGMA ' + pragma).get()!)).toEqual([value]);
    expect(db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type!='shadow' AND name NOT LIKE 'sqlite_%'").all()).toHaveLength(13);
    const indexes = ['usage_by_recorded', 'events_by_kind_seq', 'sessions_by_started'];
    for (const index of indexes) db.exec('DROP INDEX ' + index);
    store.close();
    const reopened = new AgentDeskStore(path);
    try {
      const names = reopened['db'].prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
      expect(names).toEqual(expect.arrayContaining(indexes));
      const since = timestamp;
      reopened.listToolEvents({ since, providerId, projectId: 'p' });
      reopened.quotaFallbacks(since, since, 'p');
      reopened.listUsageRecords({ since });
      reopened.listAllSessions({ since });
      const plan = (pattern: string) => {
        const sql = [...reopened['statements'].keys()].find(q => q.includes(pattern))!;
        return reopened['db'].prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
      };
      const tools = plan('UNION ALL');
      expect(tools.match(/SEARCH e USING INDEX events_by_kind_seq/g)).toHaveLength(2);
      expect(tools).not.toMatch(/SCAN (e|task_events)|TEMP B-TREE/);
      const quota = plan("e.kind='diagnostic'");
      expect(quota).toContain('SEARCH e USING INDEX events_by_kind_seq');
      expect(quota).not.toMatch(/SCAN (e|task_events)/);
      expect(plan('recorded_at>=')).toContain('SEARCH usage_records USING INDEX usage_by_recorded');
      expect(plan('s.started_at>=')).toContain('SEARCH s USING INDEX sessions_by_started');
    } finally { reopened.close(); }
    expect(reopened['statements'].size).toBe(0);
  });

  it('limits the combined tool streams globally and preserves full payloads in sequence order', () => {
    const { store, project, task } = fixture();
    const session = store.createSession({ taskId: task.id, providerId, worktreePath: project.repoPath, nodeId: task.nodeId });
    const context = { taskId: task.id, sessionId: session.id, timestamp };
    store.transaction(() => {
      for (let i = 0; i < 2501; i++) {
        const callId = String(i);
        store.appendEvent({ ...context, kind: 'tool_call', callId, name: 'read', input: { paths: [i] } });
        store.appendEvent({ ...context, kind: 'message', text: 'ignored' });
        store.appendEvent({ ...context, kind: 'tool_result', callId, output: [null, i], isError: false });
      }
    });
    const events = store.listToolEvents({ projectId: project.id, since: timestamp, providerId });
    expect(events).toHaveLength(5000);
    expect(events[0]).toEqual({
      taskId: task.id, kind: 'tool_call', timestamp,
      event: { ...context, kind: 'tool_call', callId: '1', name: 'read', input: { paths: [1] } },
    });
    expect(events.at(-1)?.event).toEqual({
      ...context, kind: 'tool_result', callId: '2500', output: [null, 2500], isError: false,
    });
    expect(store.listToolEvents({ providerId: 'different' })).toEqual([]);
  });

  it('keeps legacy insertion order and selects the latest scoped rows with stable timestamp ties', () => {
    const { store, project, task } = fixture();
    const session = store.createSession({ taskId: task.id, providerId, worktreePath: project.repoPath, nodeId: task.nodeId });
    const filter = { taskId: task.id, providerId, projectId: project.id };
    for (const [i, day] of [3, 1, 4, 2, 4].entries()) {
      store.recordUsage({
        ...filter, id: String(i), sessionId: session.id, recordedAt: timestamp.replace('01T', '0' + day + 'T'),
        usage: { inputTokens: 1, outputTokens: 2 }, billingMode: 'api',
      });
    }
    expect(store.listUsageRecords(filter).map(r => r.id)).toEqual(['0', '1', '2', '3', '4']);
    const since = timestamp.replace('01T', '03T');
    expect(store.listUsageRecords({ ...filter, since, limit: 4 }).map(r => r.id)).toEqual(['0', '2', '4']);
    expect(store.listUsageRecords({ since, limit: 2 }).map(r => r.id)).toEqual(['2', '4']);
    expect(store.listUsageRecords({ since, limit: 1 })[0]?.id).toBe('4');
  });
});

const timeout = { timeout: 20_000, interval: 40 };
const gone = (pid: number) => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

function workspace(maxSize = 3, ttlMs = 30_000) {
  const { root, repoPath, worktreeRoot } = gitFixture();
  const runtimeDir = join(root, 'runtime');
  const assets = join(root, 'assets');
  const store = new AgentDeskStore();
  const provider = { ...mock, acp: { ...mock.acp, args: [...mock.acp.args, '--report-pid'] } };
  const projectId = store.createProject({ name: 'pool', repoPath, worktreeRoot }).id;
  let secret = 'first';
  const engine = new AgentDeskOrchestrator({
    store, providers: [provider], runtimeDir, schedulerIntervalMs: 0, warmPoolTtlMs: ttlMs, warmPoolMaxSize: maxSize,
    adapterFactory: (_, opts) => new UniversalAcpAdapter(opts),
    library: () => loadAssetLibrary({ globalDir: assets }), resolveSecret: () => secret,
  });
  onTestFinished(async () => { await engine.close(); store.close(); });
  const pids = (id: string) => store.listTaskEvents(id).flatMap(({ event }) => {
    const pid = event.kind === 'message' && /pid=(\d+)/.exec(event.text);
    return pid ? [Number(pid[1])] : [];
  });
  const wait = async (id: string, count: number) => {
    await vi.waitUntil(() => store.listSessions(id).length === count && store.listSessions(id).every(s => s.endedAt)
      && engine.canPromptTask(id), timeout);
    expect(store.requireTask(id).status).toMatch(/^(reviewing|completed)$/);
    const pid = pids(id)[count - 1]!;
    expect(process.kill(pid, 0)).toBe(true);
    return pid;
  };
  const dispatch = async (prompt: string, roleProfileId?: string) => {
    const { id } = await engine.dispatchSingleTask({
      projectId, providerId, title: prompt, prompt, roleProfileId, writeScope: ['edit.txt'],
    });
    return { id, pid: await wait(id, 1), path: store.requireTask(id).worktreePath! };
  };
  return { engine, projectId, store, wait, dispatch, pids, root, assets, runtimeDir, rotate: () => { secret = 'second'; } };
}

describe('warm ACP sessions', () => {
  it('reuses the live PID with fresh event IDs, skips history and invalidates on rule, secret or skill changes', async () => {
    const { engine, store, assets, dispatch, wait, rotate, runtimeDir } = workspace();
    const skill = join(assets, 'skills', 'docs', 'SKILL.md');
    write(skill, '# Docs');
    write(join(assets, 'mcps', 'demo.json'), JSON.stringify({
      id: 'demo', command: 'node', transport: 'stdio', args: [], env: { KEY: '${secret:DEMO}' },
    }));
    write(join(assets, 'profiles', 'dev.json'), JSON.stringify({
      id: 'dev', name: 'Dev', skillIds: ['docs'], mcpServerIds: ['demo'],
      permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' },
    }));
    const { id, pid, path } = await dispatch('chat:first', 'dev');
    const runtime = join(runtimeDir, readdirSync(runtimeDir)[0]!);
    expect(existsSync(join(runtime, 'codex', 'config.toml'))).toBe(true);
    expect(git(path, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(path, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(path, '.agents', 'skills', 'docs'))).toBe(false);
    engine.sendFollowUpPrompt(id, 'chat:second');
    expect(await wait(id, 2)).toBe(pid);
    expect(engine.getWarmPoolStats()).toEqual({ size: 1, hits: 1, misses: 1, evictions: 0 });
    const sessions = store.listSessions(id);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map(s => s.id)).size).toBe(2);
    for (const session of sessions) {
      expect(session).toMatchObject({ endedAt: expect.any(String), exitCode: 0, providerSessionId: 'mock-provider-session' });
      expect(store.listTaskEvents(id).some(({ event }) => event.kind === 'message' && event.sessionId === session.id && event.text.includes('pid=' + pid))).toBe(true);
    }
    const second = store.listTaskEvents(id).map(r => r.event).filter(e => e.sessionId === sessions[1]!.id);
    expect(second.some(e => e.kind === 'diagnostic' && e.message.includes('已命中温热会话池'))).toBe(true);
    expect(second.some(e => e.kind === 'message' && e.text.includes('Reply:second|hasHistory=false'))).toBe(true);
    expect(store.listUsageRecords({ taskId: id }).map(r => r.sessionId)).toEqual(sessions.map(s => s.id));
    let last = pid;
    for (const [i, change] of [() => write(join(assets, 'rules', 'global.md'), '# New rule'), rotate, () => write(skill, '# Docs changed')].entries()) {
      change();
      engine.sendFollowUpPrompt(id, 'chat:recompile');
      const next = await wait(id, i + 3);
      expect(next).not.toBe(last);
      gone(last);
      expect(existsSync(runtime)).toBe(false);
      last = next;
    }
    expect(engine.getWarmPoolStats().evictions).toBe(3);
    await engine.close();
    gone(last);
    expect(readdirSync(runtimeDir)).toEqual([]);
  }, 60_000);

  it('rebinds permission requests to the next SQLite session and cancels that active prompt', async () => {
    const { engine, store, dispatch, runtimeDir } = workspace();
    const { id, pid } = await dispatch('chat:hello');
    engine.sendFollowUpPrompt(id, 'outside');
    const request = await vi.waitUntil(() => engine.permissionGate.listPending().find(r => r.taskId === id), timeout);
    expect(request.sessionId).toBe(store.listSessions(id)[1]!.id);
    expect(engine.getWarmPoolStats().hits).toBe(1);
    await engine.cancelTask(id);
    expect(store.listSessions(id)[1]!.exitCode).toBe(130);
    gone(pid);
    expect(readdirSync(runtimeDir)).toEqual([]);
  }, 35_000);

  it.each(['merge', 'delete', 'cancel', 'deleteProject'] as const)('evicts an idle child on %s', async action => {
    const { engine, projectId, dispatch, runtimeDir } = workspace();
    const { id, pid } = await dispatch('edit');
    if (action === 'merge') await engine.mergeTask(id, { strategy: 'squash', cleanup: true });
    if (action === 'delete') await engine.deleteTask(id, { cleanupWorktree: true });
    if (action === 'cancel') await engine.cancelTask(id);
    if (action === 'deleteProject') {
      engine.deleteProject(projectId);
      await vi.waitFor(() => expect(readdirSync(runtimeDir)).toEqual([]), timeout);
    }
    expect(engine.getWarmPoolStats().size).toBe(0);
    gone(pid);
    expect(readdirSync(runtimeDir)).toEqual([]);
  }, 35_000);

  it('evicts before archiving a folder workspace', async () => {
    const { engine, store, root, pids, runtimeDir } = workspace();
    write(join(root, 'docs', 'input.md'), 'project');
    const { id: projectId } = store.createProject({
      name: 'docs', repoPath: join(root, 'docs'), worktreeRoot: join(root, 'trees'), workspaceMode: 'folder_artifacts',
    });
    const { id } = await engine.dispatchSingleTask({ projectId, providerId, title: 'report', prompt: 'artifact:hello' });
    await vi.waitUntil(() => ['failed', 'completed'].includes(store.requireTask(id).status), timeout);
    expect(store.requireTask(id).mergedTargetCommit).toMatch(/^archived:/);
    expect(engine.getWarmPoolStats()).toMatchObject({ size: 0, evictions: 1 });
    gone(pids(id)[0]!);
    expect(readdirSync(runtimeDir)).toEqual([]);
  }, 35_000);

  it('expires idle processes and cleans their runtime directories', async () => {
    const { engine, runtimeDir, dispatch } = workspace(1, 1500);
    const { pid } = await dispatch('chat:ttl');
    await vi.waitFor(() => expect(readdirSync(runtimeDir)).toEqual([]), timeout);
    expect(engine.getWarmPoolStats()).toMatchObject({ size: 0, evictions: 1 });
    gone(pid);
  }, 35_000);

  it('evicts the oldest parked process at capacity and observes unexpected child exit', async () => {
    const { engine, runtimeDir, dispatch } = workspace(1);
    const first = await dispatch('chat:old');
    const dir = join(runtimeDir, readdirSync(runtimeDir)[0]!);
    const second = await dispatch('chat:new');
    gone(first.pid);
    expect(existsSync(dir)).toBe(false);
    expect(engine.getWarmPoolStats()).toMatchObject({ size: 1, evictions: 1 });
    process.kill(second.pid);
    await vi.waitFor(() => expect(readdirSync(runtimeDir)).toEqual([]), timeout);
    expect(engine.getWarmPoolStats()).toMatchObject({ size: 0, evictions: 2 });
  }, 45_000);
});
