import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeHeadlessLine } from '@agentdesk/acp-runtime';
import { describe, expect, it, vi } from 'vitest';
import { temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, calculateUsageCostUsd, scanLocalUsageLogs, summarizeUsage } from '../index.js';
import { subtask } from './fixtures.js';

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 5 };
const pricing = { inputUsd: 2, outputUsd: 10, cacheReadUsd: 0.5, cacheWriteUsd: 3 };
const timestamp = new Date().toISOString();

describe('SQLite repository and cost accounting', () => {
  it('keeps context and cost fields distinct when upgrading a partially migrated usage table', () => {
    const path = join(temporaryDirectory(), 'usage.db');
    const old = new AgentDeskStore(path);
    const { id: projectId } = old.createProject({ name: 'legacy', repoPath: '/test' });
    const { id: taskId, nodeId } = old.createTask({ projectId, title: 'legacy', prompt: 'test' });
    const { id: sessionId } = old.createSession({ taskId, nodeId, providerId: 'mock', worktreePath: '/wt' });
    old.close();
    const db = new DatabaseSync(path);
    try { db.exec('ALTER TABLE usage_records DROP COLUMN context_used'); }
    finally { db.close(); }
    const store = new AgentDeskStore(path);
    try {
      const data = { ...usage, contextUsed: 50, contextSize: 4096, directCostUsd: 0.25 };
      store.recordUsage({ projectId, taskId, sessionId, providerId: 'mock', billingMode: 'api', usage: data });
      expect(store.listUsageRecords()).toMatchObject([{ usage: data }]);
    } finally { store.close(); }
  });

  it('upgrades legacy project and task automation columns and reopens ordered JSON, flags and race index', () => {
    const path = join(temporaryDirectory(), 'race.db');
    const old = new AgentDeskStore(path);
    const { id: projectId } = old.createProject({ name: 'legacy', repoPath: '/test' });
    old.createTask({ id: 'legacy', projectId, title: 'legacy', prompt: 'before', autoReviewProviderId: 'reviewer' });
    old.close();
    const db = new DatabaseSync(path);
    try {
      db.exec('DROP INDEX tasks_by_race; ALTER TABLE tasks DROP COLUMN race_id; ALTER TABLE tasks DROP COLUMN auto_review_round;');
      db.exec('ALTER TABLE tasks DROP COLUMN verification_status');
      for (const table of ['projects', 'tasks']) {
        for (const key of ['auto_review_loop', 'auto_review_max_rounds', 'fallback_provider_ids_json']) {
          db.exec('ALTER TABLE ' + table + ' DROP COLUMN ' + key);
        }
      }
    } finally { db.close(); }
    const settings = { autoReviewLoop: true, autoReviewMaxRounds: 2, fallbackProviderIds: ['z', 'a'] };
    const migrated = new AgentDeskStore(path);
    try {
      expect(migrated.requireTask('legacy')).not.toHaveProperty('autoReviewLoop');
      expect(migrated.requireTask('legacy').autoReviewProviderId).toBe('reviewer');
      migrated.updateTask('legacy', { verificationStatus: 'passed' });
      migrated.updateProject(projectId, settings);
      migrated.createTask({ projectId, id: 'r', title: 'race', prompt: 'after', raceId: 'race', ...settings });
      expect(migrated.requireTask('r').autoReviewLoop).toBe(true);
      migrated.updateTask('r', { autoReviewLoop: false, autoReviewRound: 1, fallbackProviderIds: [] });
    } finally { migrated.close(); }
    const reopened = new AgentDeskStore(path);
    try {
      expect(reopened.requireProject(projectId)).toMatchObject(settings);
      reopened.updateProject(projectId, { autoReviewLoop: false });
      expect(reopened.requireProject(projectId).autoReviewLoop).toBe(false);
      expect(reopened.requireTask('legacy').verificationStatus).toBe('passed');
      expect(reopened.listTasks({ raceId: 'race' })).toMatchObject([
        { id: 'r', autoReviewLoop: false, autoReviewRound: 1, autoReviewMaxRounds: 2, fallbackProviderIds: [] },
      ]);
    } finally { reopened.close(); }
    const check = new DatabaseSync(path);
    try {
      expect(check.prepare('PRAGMA index_info(tasks_by_race)').all()).toMatchObject([{ name: 'race_id' }]);
      check.exec('UPDATE tasks SET auto_review_loop=2');
    } finally { check.close(); }
    const invalid = new AgentDeskStore(path);
    try { expect(() => invalid.requireTask('r')).toThrow(); }
    finally { invalid.close(); }
  });

  it('deduplicates overlapping files and maintains independent Codex high watermarks across interleaved sessions', async () => {
    const root = temporaryDirectory();
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    const claude = (sessionId: string, id?: string) => JSON.stringify({
      sessionId, requestId: id ?? 'request', message: { id, usage: { input_tokens: 20, cache_read_input_tokens: 4 } },
    });
    write(join(claudeDir, 'a.jsonl'), [claude('a', 'm'), claude('a')].join('\n'));
    write(join(claudeDir, 'b.jsonl'), [claude('a'), claude('a', 'm'), claude('b', 'm')].join('\n'));
    const counters = (input_tokens: number) => ({ input_tokens, cached_input_tokens: 40, output_tokens: 3 });
    const count = (session_id: string, n: number) => JSON.stringify({ session_id, payload: {
      info: { total_token_usage: counters(n) },
    } });
    write(join(codexDir, 'a.jsonl'), [count('one', 100), count('two', 70), count('one', 120)].join('\n'));
    write(join(codexDir, 'b.jsonl'), [count('one', 100), count('one', 120), count('two', 80), count('one', 125)].join('\n'));
    const records = await scanLocalUsageLogs({ claudeDir, codexDir });
    expect(records.filter(r => r.providerId === 'claude-code').map(r => r.sessionId)).toEqual(['a', 'a', 'b']);
    const rows = records.filter(r => r.providerId === 'codex');
    expect(rows.map(r => [r.sessionId, r.usage.inputTokens])).toEqual([
      ['one', 60], ['two', 30], ['one', 20], ['two', 10], ['one', 5],
    ]);
    const live = normalizeHeadlessLine(JSON.stringify({ type: 'turn.completed', usage: counters(100) }),
      { taskId: 't', sessionId: 'one' })[0];
    expect(live).toMatchObject({ kind: 'usage', usage: { inputTokens: 60, cacheReadTokens: 40, outputTokens: 3 } });
    expect(rows[0]!.usage).toEqual(live?.kind === 'usage' ? live.usage : undefined);
  });

  it('migrates legacy dependencies in spec order once, including forward references', () => {
    const path = join(temporaryDirectory(), 'legacy.db');
    const store = new AgentDeskStore(path);
    const { id: projectId } = store.createProject({ name: 'test', repoPath: '/test' });
    const subtasks = [subtask('c', [], ['b', 'a']), subtask('a'), subtask('b', [], ['a'])];
    const plan = store.createPlan({ id: 'p', projectId, objective: 'test', subtasks, sharedContracts: [], scopeConflicts: [] });
    for (const { id, title, prompt } of subtasks) {
      store.createTask({ id: 'task-' + id, planId: plan.id, projectId, title, prompt, status: 'reviewing' });
    }
    store.close();
    const db = new DatabaseSync(path);
    try {
      db.exec(`ALTER TABLE projects DROP COLUMN auto_review_provider_id;
        ALTER TABLE tasks DROP COLUMN auto_review_provider_id;
        ALTER TABLE tasks DROP COLUMN review_provider_id;
        ALTER TABLE tasks DROP COLUMN depends_on_task_ids_json;
        ALTER TABLE tasks DROP COLUMN merged_source_commit;
        ALTER TABLE tasks DROP COLUMN merged_target_commit;`);
    } finally { db.close(); }
    for (let open = 0; open < 2; open++) {
      const upgraded = new AgentDeskStore(path);
      try {
        if (!open) {
          expect(upgraded.requireProject(projectId).autoReviewProviderId).toBeUndefined();
          upgraded.updateProject(projectId, { autoReviewProviderId: 'reviewer' });
          upgraded.createTask({ projectId, id: 'auto', title: 'auto', prompt: 'test', autoReviewProviderId: 'reviewer' });
          upgraded.updateTask('auto', { reviewProviderId: 'manual', reviewSummary: '审阅报告' });
        }
        expect(upgraded.requireProject(projectId).autoReviewProviderId).toBe('reviewer');
        expect(upgraded.requireTask('auto')).toMatchObject({
          autoReviewProviderId: 'reviewer', reviewProviderId: 'manual', reviewSummary: '审阅报告',
        });
        expect(upgraded.listTasks({ planId: plan.id }).map((t) => t.dependsOnTaskIds)).toEqual([['task-b', 'task-a'], [], ['task-a']]);
        expect(upgraded.createTask({ projectId, title: 'new', prompt: 'new' }).dependsOnTaskIds).toEqual([]);
      } finally { upgraded.close(); }
    }
  });

  it('atomically recovers interrupted tasks, sessions, approvals and plans on startup exactly once', async () => {
    const path = join(temporaryDirectory(), 'interrupted.db');
    const crashed = new AgentDeskStore(path);
    const { id: projectId } = crashed.createProject({ name: 'test', repoPath: '/test' });
    for (const status of ['queued', 'running', 'planning', 'awaiting_approval', 'reviewing', 'completed'] as const) {
      const planId = 'p-' + status;
      crashed.createPlan({ id: planId, projectId, objective: 'test', sharedContracts: [], scopeConflicts: [], subtasks: [subtask(status)] });
      crashed.updatePlanStatus(planId, 'running');
      crashed.createTask({ id: status, projectId, planId, title: status, prompt: status, status });
    }
    const taskId = 'awaiting_approval';
    const session = crashed.createSession({ taskId, nodeId: 'local-win', providerId: 'mock', worktreePath: '/test' });
    const request = { taskId, sessionId: session.id, timestamp, action: 'run_command' as const,
      risk: 'medium' as const, description: 'test' };
    crashed.createApproval({ ...request, id: 'pending' });
    crashed.createApproval({ ...request, id: 'decided' });
    const decision = { requestId: 'decided', decidedBy: 'operator', decision: 'allow' as const, decidedAt: timestamp };
    crashed.decideApproval(decision, 'desktop');
    crashed.close();

    const store = new AgentDeskStore(path);
    try {
      vi.spyOn(store, 'appendEvent').mockImplementationOnce(() => { throw new Error('write failure'); });
      expect(() => store.recoverInterruptedState()).toThrow('write failure');
      expect(store.getApproval('pending')?.decision).toBeUndefined();
      expect(store.getSession(session.id)?.endedAt).toBeUndefined();
      expect(store.requireTask('queued').status).toBe('queued');
      const engine = new AgentDeskOrchestrator({ store, providers: [] });
      await engine.close();
      store.recoverInterruptedState();
      expect(store.listApprovals().filter((item) => !item.decision)).toHaveLength(0);
      const endedAt = store.getSession(session.id)?.endedAt;
      expect(endedAt).toBeTruthy();
      expect(store.getApproval('pending')).toMatchObject({
        decision: { requestId: 'pending', decision: 'deny', decidedBy: 'system:recovery',
          reason: 'Daemon restarted before approval completed', decidedAt: endedAt },
        decidedVia: 'policy', decidedAt: endedAt,
      });
      expect(store.getApproval('decided')).toMatchObject({ decision, decidedVia: 'desktop' });
      for (const task of store.listTasks()) {
        const interrupted = !['completed', 'reviewing'].includes(task.id);
        const expected = interrupted ? task.id === 'queued' ? 'cancelled' : 'failed' : task.id;
        expect(task.status).toBe(expected);
        expect(store.requirePlan(task.planId!).status).toBe(expected);
        const events = store.listTaskEvents(task.id);
        expect(events).toHaveLength(interrupted ? 1 : 0);
        if (interrupted) expect(events[0]?.event).toMatchObject({ kind: 'diagnostic', message: expect.stringMatching(/restarted/) });
      }
    } finally { store.close(); }
  });

  it('persists all application tables, enforces ownership, rolls back and cascades without deleting nodes', () => {
    const path = join(temporaryDirectory(), 'data', 'desk.db');
    let store = new AgentDeskStore(path);
    try {
      const project = store.createProject({ name: 'demo', repoPath: '/test', hooks: { setup: [], cleanup: [] } });
      const projectId = project.id;
      store.updateProject(projectId, { name: 'new name' });
      const spec = { id: 'plan', projectId, objective: 'ship', sharedContracts: [], scopeConflicts: [],
        subtasks: [{ id: 'a', title: 'a', prompt: 'hello', dependsOn: [], writeScope: ['src'] }] };
      store.createPlan(spec, 'codex');
      store.updatePlanStatus('plan', 'running');
      const task = store.createTask({ projectId, title: 'a', prompt: 'hello', planId: 'plan', writeScope: ['src'],
        verifyCommand: ['node', '--version'], budgetLimitUsd: 3 });
      const taskId = task.id;
      store.updateTask(taskId, { branchName: 'test', status: 'running' });
      const session = store.createSession({ taskId, nodeId: 'local-win', worktreePath: '/tmp/wt', providerId: 'codex' });
      const sessionId = session.id;
      const request = { taskId, sessionId, id: 'approval', timestamp, action: 'run_command' as const,
        risk: 'medium' as const, description: 'test' };
      store.createApproval(request);
      const decision = { requestId: request.id, decision: 'allow' as const, decidedBy: 'user', decidedAt: timestamp };
      store.decideApproval(decision, 'desktop');
      expect(() => store.decideApproval(decision, 'mobile')).toThrow(/already/);
      const event = { taskId, sessionId, timestamp, kind: 'usage' as const, usage };
      const { seq } = store.appendEvent(event);
      store.appendEvent({ taskId, sessionId, timestamp, kind: 'message', text: '你好' });
      const data = { projectId, taskId, sessionId, providerId: 'codex', usage, billingMode: 'api' as const };
      expect(() => store.recordUsage({ ...data, sessionId: 'missing' })).toThrow();
      const cost = calculateUsageCostUsd(usage, pricing);
      expect(cost).toBe(435 / 1e6);
      expect(calculateUsageCostUsd(usage)).toBeUndefined();
      store.recordUsage({ ...data, estimatedCostUsd: cost });
      store.recordUsage(data);
      store.recordUsage({ ...data, billingMode: 'subscription', estimatedCostUsd: 900, providerId: 'claude-code' });
      store.endSession(sessionId, 0);
      const node = store.upsertNode({ id: 'local-win', os: 'win32', arch: 'x64', capabilities: ['acp'],
        status: 'online', lastHeartbeatAt: timestamp });
      store.upsertNode({ ...node, status: 'degraded' });
      store.close();
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
        const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type!='shadow' AND name NOT LIKE 'sqlite_%'").all();
        expect(tables.map(row => row.name).sort()).toEqual([
          'approvals', 'briefings', 'memory_entries', 'memory_entries_fts', 'nodes', 'plans', 'projects', 'schedules', 'sessions',
          'system_settings', 'task_events', 'tasks', 'usage_records',
        ]);
      } finally { db.close(); }

      store = new AgentDeskStore(path);
      expect(store.listProjects()).toEqual([{ ...project, name: 'new name' }]);
      expect(store.listPlans(projectId)[0]).toMatchObject({ spec, status: 'running' });
      expect(store.listTasks({ planId: 'plan' })[0]).toMatchObject({ ...task, status: 'running', updatedAt: expect.stringMatching(/T/) });
      expect(store.listSessions(taskId)[0]).toMatchObject({ ...session, exitCode: 0 });
      expect(store.listApprovals()).toMatchObject([{ request, decision, decidedVia: 'desktop' }]);
      expect(store.listTaskEvents(taskId, seq)).toMatchObject([{ seq: seq + 1, event: { text: '你好' } }]);
      const summary = summarizeUsage(store.listUsageRecords({ taskId }));
      expect(store.taskCostUsd(taskId)).toBe(cost);
      expect(store.taskCostUsd('missing')).toBe(0);
      expect(summary).toMatchObject({ estimatedApiCostUsd: cost, unpricedApiRecords: 1, subscriptionUsage: usage,
        apiUsage: { inputTokens: 200, cacheWriteTokens: 10 } });
      expect(summary.byProject[projectId]).toEqual(summary.byTask[taskId]);
      expect(summary.byProvider['claude-code']?.estimatedApiCostUsd).toBe(0);
      expect(summary.byProvider.codex?.unpricedApiRecords).toBe(1);
      expect(() => store.transaction(() => { store.deleteProject(projectId); throw new Error('rollback'); })).toThrow('rollback');
      expect(store.deleteProject(projectId)).toBe(true);
      expect([store.listProjects(), store.listPlans(), store.listTasks(), store.listSessions(taskId),
        store.listApprovals(), store.listUsageRecords(), store.listTaskEvents(taskId)].flat()).toEqual([]);
      expect(store.listNodes()).toEqual([{ ...node, status: 'degraded' }]);
      expect(store.deleteNode(node.id)).toBe(true);
      expect(store.getNode(node.id)).toBeUndefined();
    } finally { store.close(); }
  });

  it('normalizes Claude message duplicates and Codex counters, ignoring noise, missing folders and unrelated files', async () => {
    const root = temporaryDirectory();
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    expect(await scanLocalUsageLogs({ claudeDir, codexDir })).toEqual([]);
    const claude = JSON.stringify({ timestamp, sessionId: 'c1', message: { id: 'm1', model: 'test',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } } });
    write(join(claudeDir, 'project', 'c.jsonl'), ['junk', claude, 'null', claude, '{'].join('\r\n'));
    write(join(claudeDir, 'skip.txt'), claude);
    const count = (n: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
      info: { total_token_usage: { input_tokens: n, output_tokens: 3, cached_input_tokens: 4 } } } });
    write(join(codexDir, '2026', 'd.jsonl'), ['{"type":"session_meta","payload":{"id":"s"}}', count(12), count(12),
      count(14), '{"payload":{"info":{"last_token_usage":{"input_tokens":1,"output_tokens":1}}}}'].join('\n'));
    expect(await scanLocalUsageLogs({ claudeDir, codexDir })).toMatchObject([
      { providerId: 'claude-code', usage, model: 'test', recordedAt: timestamp, sessionId: 'c1' },
      { providerId: 'codex', sessionId: 's', usage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4 } },
      { providerId: 'codex', usage: { inputTokens: 2, outputTokens: 0, cacheReadTokens: 0 } },
      { providerId: 'codex', usage: { inputTokens: 1, outputTokens: 1 } },
    ]);
  });
});
