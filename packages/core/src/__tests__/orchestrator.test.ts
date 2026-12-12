import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { UniversalAcpAdapter } from '@agentdesk/acp-runtime';
import { PrivacyPolicyViolationError, ScopeConflictError } from '@agentdesk/shared';
import { git, gitFixture } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, detectScopeConflicts, summarizeUsage } from '../index.js';
import { contributor, decision, mock, reviewer, subtask } from './fixtures.js';
import { verify } from '../verify.js';

const timeout = { timeout: 25_000, interval: 50 };
function setup() {
  const { root, repoPath, worktreeRoot } = gitFixture();
  const store = new AgentDeskStore();
  const project = store.createProject({ repoPath, worktreeRoot, name: 'Test' });
  const providers = [mock, reviewer, contributor];
  const engine = new AgentDeskOrchestrator({
    store, providers, runtimeDir: join(root, 'runtime'),
    adapterFactory: (_, options) => new UniversalAcpAdapter(options),
  });
  onTestFinished(async () => { await engine.close(); store.close(); });
  const projectId = project.id;
  const pending = async () => vi.waitUntil(() => engine.permissionGate.listPending()[0], timeout);
  const status = (id: string, value: string) => vi.waitFor(() => expect(store.requireTask(id).status).toBe(value), timeout);
  return { engine, store, repoPath, worktreeRoot, projectId, pending, status };
}

describe('AgentDeskOrchestrator', () => {
  it('does not pass daemon secrets to verification commands', async () => {
    vi.stubEnv('AGENTDESK_SECRET_DEMO', 'inherited').stubEnv('AGENTDESK_DAEMON_AUTH_TOKEN', 'fixture');
    try {
      const script = 'process.exit(process.env.AGENTDESK_SECRET_DEMO || process.env.AGENTDESK_DAEMON_AUTH_TOKEN ? 1 : 0)';
      expect(await verify([process.execPath, '-e', script], process.cwd(), new AbortController().signal))
        .toEqual({ code: 0, output: '' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('finds only unordered overlap and considers portable directory boundaries', () => {
    const a = subtask('a', ['src/auth']);
    const b = subtask('b', ['SRC/auth/login.ts']);
    expect(detectScopeConflicts([a, b, subtask('c', ['src/authentication'])])).toEqual([
      { path: 'SRC/auth/login.ts', subtaskIds: ['a', 'b'] },
    ]);
    expect(detectScopeConflicts([{ ...b, dependsOn: ['x'] }, subtask('x', [], ['a']), a])).toEqual([]);
    expect(detectScopeConflicts([a, subtask('b', ['src/auth'])])).toHaveLength(1);
  });

  it('validates planner output and preflights every provider before any checkout', async () => {
    const { engine, projectId, worktreeRoot, store } = setup();
    const base = { projectId, objective: 'plan' };
    await expect(engine.generatePlanWithPlanner({ ...base, plannerProviderId: contributor.id }))
      .rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    const plan = await engine.generatePlanWithPlanner({ ...base, plannerProviderId: mock.id });
    expect(store.listApprovals()).toMatchObject([{
      request: { action: 'read_file', risk: 'medium' }, decision: { decision: 'deny', decidedBy: 'policy:deny' },
    }]);
    expect(plan.spec).toMatchObject({ projectId, scopeConflicts: [{ path: 'same' }] });
    await expect(engine.dispatchPlan(plan.id)).rejects.toBeInstanceOf(ScopeConflictError);
    const invalid = engine.createPlan({ ...base, subtasks: [subtask('a'), { ...subtask('b'), providerId: contributor.id }] });
    await expect(engine.dispatchPlan(invalid.id)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    await expect(engine.dispatchSingleTask({ projectId, providerId: contributor.id, prompt: 'hi', title: 'hi' }))
      .rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    expect(store.listTasks({ planId: invalid.id })).toHaveLength(0);
    expect(existsSync(worktreeRoot)).toBe(false);
  }, 30_000);

  it('runs isolated siblings, queues another turn, verifies, cross-reviews and squash merges both', async () => {
    const { engine, projectId, repoPath, store, pending, status } = setup();
    const events: string[] = [];
    const unsubscribe = engine.subscribe((message) => events.push(message.type));
    const plan = engine.createPlan({
      projectId, objective: 'parallel', subtasks: [subtask('one', ['next.txt']), subtask('two')],
      sharedContracts: [{ id: 'api', description: 'Public contract', paths: ['types.ts'] }],
    });
    const [one, two] = await engine.dispatchPlan(plan.id, {
      verifyCommand: [process.execPath, '-e', 'console.log(process.argv[1])', 'literal & 中文'],
    });
    const request = await pending();
    expect(request).toMatchObject({ taskId: one!.id, risk: 'medium', action: 'write_file' });
    await status(two!.id, 'reviewing');
    const paused = store.requireTask(one!.id);
    expect(paused.status).toBe('awaiting_approval');
    expect(paused.worktreePath).not.toBe(store.requireTask(two!.id).worktreePath);
    expect(git(paused.worktreePath!, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(paused.worktreePath!, 'AGENTS.md'), 'utf8')).toContain('Public contract');
    engine.sendFollowUpPrompt(one!.id, 'next');
    engine.decideApproval(decision(request!.id), 'mobile');
    await status(one!.id, 'reviewing');
    expect(store.getApproval(request!.id)?.decidedVia).toBe('mobile');
    expect(store.listTaskEvents(one!.id).some(({ event }) =>
      event.kind === 'diagnostic' && event.message.includes('literal & 中文'))).toBe(true);
    const diff = await engine.getTaskDiff(one!.id);
    expect(diff.files.map((f) => f.path)).toEqual(['next.txt', 'one.txt']);
    await expect(engine.runCrossReview(one!.id, contributor.id)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    expect((await engine.runCrossReview(one!.id, reviewer.id)).reviewSummary).toBe('Reviewed the unified diff');
    expect(store.listApprovals(one!.id).at(-1)).toMatchObject({
      request: { action: 'read_file', risk: 'medium' }, decision: { decision: 'deny', decidedBy: 'policy:deny' },
    });
    for (const task of [one!, two!]) {
      const result = await engine.mergeTask(task.id, { strategy: 'squash', cleanup: true });
      expect(result.task.status).toBe('completed');
      expect(existsSync(result.task.worktreePath!)).toBe(false);
      expect(readFileSync(join(repoPath, task.title + '.txt'), 'utf8')).toBe('written\n');
    }
    unsubscribe();
    expect(events).toEqual(expect.arrayContaining(['task_updated', 'event_push', 'approval_request', 'approval_decision']));
    expect(store.requirePlan(plan.id).status).toBe('completed');
    expect(git(repoPath, 'status', '--porcelain')).toBe('');
    expect(git(repoPath, 'ls-files')).not.toContain('AGENTS.md');
    const exclude = resolve(repoPath, git(repoPath, 'rev-parse', '--git-path', 'info/exclude').trim());
    expect(readFileSync(exclude, 'utf8')).not.toContain('agentdesk:begin');
    const summary = summarizeUsage(store.listUsageRecords());
    expect(summary).toMatchObject({ apiUsage: { inputTokens: 300 }, subscriptionUsage: { inputTokens: 100 } });
    expect(summary.estimatedApiCostUsd).toBeCloseTo(0.00093, 8);
    expect(store.listSessions(one!.id).map((s) => s.exitCode)).toEqual([0, 0]);
  }, 60_000);

  it('unblocks dependents with upstream files while an unrelated sibling waits and cancels its approval', async () => {
    const { engine, store, projectId, pending, status } = setup();
    const plan = engine.createPlan({ projectId, objective: 'dag', subtasks: [
      subtask('dependent', ['parent.txt', 'dependent.txt'], ['parent']), subtask('parent'), subtask('hold', []),
    ] });
    const tasks = await engine.dispatchPlan(plan.id);
    const approval = await pending();
    await status(tasks[0]!.id, 'reviewing');
    const diff = await engine.getTaskDiff(tasks[0]!.id);
    expect(diff.files.map((f) => f.path)).toEqual(['dependent.txt']);
    expect(store.requireTask(tasks[2]!.id).status).toBe('awaiting_approval');
    await engine.cancelTask(tasks[2]!.id);
    expect(engine.permissionGate.listPending()).toEqual([]);
    expect(store.getApproval(approval!.id)?.decision?.decision).toBe('deny');
    expect(store.requireTask(tasks[2]!.id).status).toBe('cancelled');
    expect(store.listSessions(tasks[2]!.id)[0]?.exitCode).toBe(130);
  }, 50_000);

  it('dispatches on a repo tracking AGENTS.md and sends the contract only on the first ACP prompt', async () => {
    const { engine, store, projectId, repoPath, pending, status } = setup();
    const original = '# Repository instructions\n';
    writeFileSync(join(repoPath, 'AGENTS.md'), original);
    git(repoPath, 'add', 'AGENTS.md');
    git(repoPath, 'commit', '-qm', 'repository rules');
    const task = await engine.dispatchSingleTask({
      projectId, title: 'tracked', providerId: mock.id, prompt: 'first', writeScope: ['second.txt'],
    });
    const approval = await pending();
    const path = store.requireTask(task.id).worktreePath!;
    expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toBe(original);
    expect(git(path, 'status', '--porcelain')).toBe('');
    expect(store.listTaskEvents(task.id).some(({ event }) =>
      event.kind === 'message' && event.text.includes('## Task contract\nWrite scope: ["second.txt"]\n\nfirst'))).toBe(true);
    engine.sendFollowUpPrompt(task.id, 'second');
    engine.decideApproval(decision(approval!.id), 'desktop');
    await status(task.id, 'reviewing');
    expect((await engine.getTaskDiff(task.id)).files.map(({ path }) => path)).toEqual(['first.txt', 'second.txt']);
    expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toBe(original);
    expect(git(path, 'diff', 'HEAD', '--', 'AGENTS.md')).toBe('');
    expect(store.requireTask(task.id).prompt).toBe('first');
  }, 30_000);

  it('retains agent commits for review and prevents sharing force-added private config', async () => {
    const { engine, store, projectId, repoPath, status, pending } = setup();
    const task = await engine.dispatchSingleTask({
      projectId, title: 'commit', providerId: mock.id, prompt: 'committed',
    });
    const approval = await pending();
    const path = store.requireTask(task.id).worktreePath!;
    writeFileSync(join(path, 'AGENTS.md'), 'edited instructions');
    engine.decideApproval(decision(approval!.id), 'desktop');
    await status(task.id, 'reviewing');
    expect(git(path, 'status', '--porcelain')).toBe('');
    expect(store.listSessions(task.id)[0]?.providerSessionId).toBe('mock-provider-session');
    expect((await engine.getTaskDiff(task.id)).patch).toContain('+written');
    expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toBe('edited instructions');
    git(path, 'add', '-f', '--', 'AGENTS.md');
    await expect(engine.runCrossReview(task.id, reviewer.id)).rejects.toThrow(/private/);
    await expect(engine.mergeTask(task.id, { strategy: 'merge' })).rejects.toThrow(/private/);
    git(path, 'restore', '--staged', '--', 'AGENTS.md');
    writeFileSync(join(path, '.env'), 'test fixture');
    await expect(engine.getTaskDiff(task.id)).rejects.toThrow(/private/);
    expect(git(repoPath, 'ls-files')).not.toContain('committed.txt');
  }, 30_000);

  it('runs the L2 headless transport and resumes an approved budget pause to a clean finish', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const project = store.createProject({ name: 'headless', repoPath, worktreeRoot });
    const script = fileURLToPath(new URL('../../../acp-runtime/src/__tests__/fixtures/mock-headless.mjs', import.meta.url));
    const engine = new AgentDeskOrchestrator({
      store, runtimeDir: join(root, 'runtime'),
      providers: [{ ...mock, tier: 'L2', headless: { command: process.execPath, args: [script] } }],
    });
    try {
      const task = await engine.dispatchSingleTask({
        projectId: project.id, title: 'test', prompt: 'literal & 中文', providerId: mock.id, budgetLimitUsd: 0,
      });
      const request = await vi.waitUntil(() => engine.permissionGate.listPending()[0], timeout);
      expect(request?.risk).toBe('medium');
      engine.decideApproval(decision(request!.id), 'api');
      await vi.waitFor(() => expect(store.requireTask(task.id).status).toBe('completed'), timeout);
      expect(store.listUsageRecords()).toMatchObject([{ source: 'headless', usage: { inputTokens: 3, outputTokens: 8 } }]);
    } finally { await engine.close(); store.close(); }
  }, 30_000);

  it('pauses at cumulative API budget, denies continuation and records nonzero verification', async () => {
    const { engine, projectId, store, pending, status } = setup();
    const task = await engine.dispatchSingleTask({ projectId, title: 'budget', providerId: mock.id,
      prompt: 'charge', writeScope: ['extra.txt'], budgetLimitUsd: 0.0005 });
    const first = await pending();
    engine.sendFollowUpPrompt(task.id, 'extra');
    engine.decideApproval(decision(first!.id), 'desktop');
    const budget = await pending();
    expect(budget).toMatchObject({ risk: 'medium', description: expect.stringMatching(/budget/i) });
    expect(store.listUsageRecords({ taskId: task.id })).toHaveLength(2);
    expect(store.requireTask(task.id).status).toBe('awaiting_approval');
    engine.decideApproval(decision(budget!.id, 'deny'), 'api');
    await status(task.id, 'failed');
    const fail = await engine.dispatchSingleTask({ projectId, title: 'verify', providerId: mock.id,
      prompt: 'no changes', verifyCommand: [process.execPath, '-e', 'process.exit(7)'] });
    await status(fail.id, 'failed');
    expect(store.listTaskEvents(fail.id).some(({ event }) =>
      event.kind === 'diagnostic' && event.message.includes('Verification exit 7'))).toBe(true);
  }, 50_000);
});
