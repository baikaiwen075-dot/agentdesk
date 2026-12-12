import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskStore, calculateUsageCostUsd, scanLocalUsageLogs, summarizeUsage } from '../index.js';

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 5 };
const pricing = { inputUsd: 2, outputUsd: 10, cacheReadUsd: 0.5, cacheWriteUsd: 3 };
const timestamp = new Date().toISOString();

describe('SQLite repository and cost accounting', () => {
  it('persists all eight tables, enforces ownership, rolls back and cascades without deleting nodes', () => {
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
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toHaveLength(8);
      } finally { db.close(); }

      store = new AgentDeskStore(path);
      expect(store.listProjects()).toEqual([{ ...project, name: 'new name' }]);
      expect(store.listPlans(projectId)[0]).toMatchObject({ spec, status: 'running' });
      expect(store.listTasks({ planId: 'plan' })[0]).toMatchObject({ ...task, status: 'running', updatedAt: expect.stringMatching(/T/) });
      expect(store.listSessions(taskId)[0]).toMatchObject({ ...session, exitCode: 0 });
      expect(store.listApprovals()).toMatchObject([{ request, decision, decidedVia: 'desktop' }]);
      expect(store.listTaskEvents(taskId, seq)).toMatchObject([{ seq: seq + 1, event: { text: '你好' } }]);
      const summary = summarizeUsage(store.listUsageRecords({ taskId }));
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
