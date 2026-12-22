import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { UniversalAcpAdapter } from '@agentdesk/acp-runtime';
import { PrivacyPolicyViolationError, ScopeConflictError, type PermissionDecision } from '@agentdesk/shared';
import { git, gitFixture } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, detectScopeConflicts, summarizeUsage } from '../index.js';
import { contributor, decision, mock, reviewer, subtask } from './fixtures.js';
import { verify } from '../verify.js';

const timeout = { timeout: 25_000, interval: 50 };
function setup(provider = mock) {
  const { root, repoPath, worktreeRoot } = gitFixture();
  const store = new AgentDeskStore();
  const project = store.createProject({ repoPath, worktreeRoot, name: 'Test' });
  const providers = [provider, reviewer, contributor];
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
  it('sends Chinese planning and isolated review instructions and publishes the automatic report', async () => {
    const { engine, store, projectId } = setup();
    const prompts = vi.spyOn(UniversalAcpAdapter.prototype, 'prompt');
    onTestFinished(() => { prompts.mockRestore(); });
    store.updateProject(projectId, { autoReviewProviderId: reviewer.id });
    const rule = engine.createMemory({ projectId, title: '历史决策', content: 'auto 使用本地索引' });
    const changes: string[] = [];
    engine.subscribe(message => {
      if (message.type === 'task_updated' && message.task.status === 'reviewing') {
        changes.push(message.task.reviewSummary ?? 'pending');
      }
    });
    await engine.generatePlanWithPlanner({ projectId, plannerProviderId: mock.id, objective: '拆分任务' });
    const planning = prompts.mock.calls[0]![1];
    expect(planning).toMatch(/^Read-only planning\./);
    for (const term of ['简体中文', 'subtasks[].title', 'subtasks[].prompt', 'sharedContracts[].description', 'unless']) {
      expect(planning).toContain(term);
    }
    const task = await engine.dispatchSingleTask({
      projectId, providerId: mock.id, title: 'auto', prompt: 'auto', writeScope: ['auto.txt'],
    });
    store.updateProject(projectId, { autoReviewProviderId: undefined });
    await vi.waitUntil(() => store.requireTask(task.id).reviewSummary, timeout);
    expect(store.requireTask(task.id)).toMatchObject({
      status: 'reviewing', autoReviewProviderId: reviewer.id, reviewProviderId: reviewer.id,
      reviewSummary: 'Reviewed the unified diff',
    });
    expect(changes).toEqual(['pending', 'Reviewed the unified diff']);
    const runtime = prompts.mock.calls[1]![1];
    expect(runtime).toMatch(/^<agentdesk_memory>[\s\S]*历史决策 · auto 使用本地索引\n<\/agentdesk_memory>\n\nauto$/);
    expect(store.requireTask(task.id).prompt).toBe('auto');
    expect(store.requireMemory(rule.id).recallCount).toBe(1);
    expect(store.listTaskEvents(task.id)).toContainEqual(expect.objectContaining({
      event: expect.objectContaining({ kind: 'diagnostic', level: 'info', message: '已召回 1 条长期记忆：历史决策' }),
    }));
    const memory = store.findAutoMemoryByTask(task.id)!;
    expect(memory).toMatchObject({ source: 'auto_review', content: expect.stringContaining('Reviewed the unified diff') });
    const messages = store.listTaskEvents(task.id).flatMap(({ event }) =>
      event.kind === 'diagnostic' ? [event.message] : []);
    expect(messages).toEqual(expect.arrayContaining(['自动交叉审阅已启动（reviewer）', '自动交叉审阅已完成']));
    expect(store.listSessions(task.id).map(s => s.providerId)).toEqual([mock.id, reviewer.id]);
    expect(store.listApprovals(task.id).at(-1)?.decision?.decision).toBe('deny');
    const prompt = prompts.mock.calls.at(-1)![1];
    expect(prompt).toMatch(/^只读代码审阅。整份报告必须 100% 使用简体中文撰写。/);
    expect(prompt).toContain('严禁使用 ### Findings、### Security Review 等英文标题');
    for (const term of ['简体中文', '严格只读', '不可信', '### 发现的问题', '高/中/低', '根因', '修复建议',
      '### 潜在风险与兼容性', '### 安全审查', '+written']) expect(prompt).toContain(term);
    await engine.runCrossReview(task.id, reviewer.id);
    expect(prompts.mock.calls.at(-1)![1]).toBe(prompt);
    const merged = await engine.mergeTask(task.id, { strategy: 'squash' });
    expect(store.findAutoMemoryByTask(task.id)).toMatchObject({ id: memory.id, content: expect.stringContaining(merged.commit) });
  }, 40_000);

  it('translates a completed review without a checkout, denies outside reads and keeps the original verdict', async () => {
    const { engine, store, projectId, repoPath } = setup();
    const reviewSummary = '### Findings\n- Medium: Wheel misaligned (`pelican-bike.html:42`)\n[VERDICT: NEEDS_FIX]';
    const { id } = store.createTask({
      projectId, providerId: mock.id, title: 'Pelican', prompt: 'draw', status: 'completed',
      reviewProviderId: reviewer.id, reviewSummary, mergedTargetCommit: 'merged',
    });
    const published: string[] = [];
    engine.subscribe(frame => {
      if (frame.type === 'task_updated') published.push(frame.task.reviewSummary ?? '');
    });
    const translating = engine.translateTaskReview(id);
    await expect(engine.translateTaskReview(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const updated = await translating;
    expect(updated).toMatchObject({
      status: 'completed', reviewProviderId: reviewer.id, providerId: mock.id, mergedTargetCommit: 'merged',
    });
    expect(updated.reviewSummary).toContain('车轮位置偏移（`pelican-bike.html:42`）');
    expect(updated.reviewSummary).toMatch(/\[VERDICT: NEEDS_FIX\]$/);
    expect(engine.taskView(store.requireTask(id)).reviewSeverity).toBe('high_or_medium');
    expect(published.at(-1)).toBe(updated.reviewSummary);
    const [session] = store.listSessions(id);
    expect(session).toMatchObject({ providerId: reviewer.id, exitCode: 0 });
    expect(session!.worktreePath).not.toBe(repoPath);
    expect(existsSync(session!.worktreePath)).toBe(false);
    expect(store.listApprovals(id).at(-1)?.decision?.decision).toBe('deny');
  }, 15_000);

  it('still gates translation costs without reopening or cancelling the underlying task', async () => {
    const { engine, store, projectId, pending } = setup();
    const original = store.createTask({
      projectId, title: 'Pelican', prompt: 'draw', status: 'completed', providerId: mock.id, budgetLimitUsd: 0,
      reviewSummary: '### Findings\n- Medium: Wheel misaligned',
    });
    const translating = expect(engine.translateTaskReview(original.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const approval = await pending();
    expect(approval!.description).toMatch(/budget/i);
    expect(store.requireTask(original.id).status).toBe('completed');
    engine.decideApproval(decision(approval!.id, 'deny'), 'desktop');
    await translating;
    expect(store.requireTask(original.id)).toEqual(original);
  }, 30_000);

  it('checks both account and provider privacy before translating a private review', async () => {
    const store = new AgentDeskStore();
    const engine = new AgentDeskOrchestrator({
      store, providers: [contributor, reviewer], accountPolicies: { [reviewer.id]: 'training_allowed' },
    });
    onTestFinished(async () => { await engine.close(); store.close(); });
    const project = store.createProject({ name: 'Private', dataPolicy: 'private', repoPath: process.cwd() });
    const { id } = store.createTask({ projectId: project.id, title: 'test', prompt: 'test', status: 'reviewing' });
    await expect(engine.translateTaskReview(id)).rejects.toThrow('No review summary to translate');
    const original = store.updateTask(id, { reviewSummary: '### Findings\nNo issues found', reviewProviderId: 'gone' });
    for (const providerId of [contributor.id, reviewer.id, undefined]) {
      await expect(engine.translateTaskReview(id, providerId)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    }
    await expect(engine.translateTaskReview(id, 'missing')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(store.listSessions(id)).toEqual([]);
    expect(store.requireTask(id)).toEqual(original);
  });

  it('preflights inherited and overridden reviewers before creating tasks, claiming a draft or checking out', async () => {
    const { engine, store, projectId, worktreeRoot } = setup();
    store.updateProject(projectId, { autoReviewProviderId: contributor.id });
    const plan = engine.createPlan({ projectId, objective: 'test', subtasks: [subtask('a')] });
    const input = { projectId, providerId: mock.id, title: 'test', prompt: 'test' };
    await expect(engine.dispatchSingleTask(input)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    await expect(engine.dispatchPlan(plan.id)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    const unknown = { autoReviewProviderId: 'unknown' };
    await expect(engine.dispatchSingleTask({ ...input, ...unknown })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(engine.dispatchPlan(plan.id, unknown)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(store.listTasks()).toEqual([]);
    expect(store.requirePlan(plan.id).status).toBe('draft');
    expect(existsSync(worktreeRoot)).toBe(false);
  });

  it('skips self-review, explicitly disabled reviews and unchanged tasks', async () => {
    const { engine, store, projectId, status } = setup();
    store.updateProject(projectId, { autoReviewProviderId: reviewer.id });
    for (const autoReviewProviderId of [null, mock.id]) {
      const task = await engine.dispatchSingleTask({
        projectId, providerId: mock.id, title: 'skip', prompt: 'skip', writeScope: ['skip.txt'], autoReviewProviderId,
      });
      await status(task.id, 'reviewing');
      expect(store.requireTask(task.id).autoReviewProviderId).toBeUndefined();
      expect(store.listSessions(task.id)).toHaveLength(1);
    }
    const plan = engine.createPlan({ projectId, objective: 'off', subtasks: [subtask('disabled')] });
    const [disabled] = await engine.dispatchPlan(plan.id, { autoReviewProviderId: null });
    await status(disabled!.id, 'reviewing');
    expect(store.requireTask(disabled!.id).autoReviewProviderId).toBeUndefined();
    const clean = await engine.dispatchSingleTask({ projectId, providerId: mock.id, title: 'clean', prompt: 'no changes' });
    await status(clean.id, 'completed');
    expect(store.listSessions(clean.id)).toHaveLength(1);
  }, 60_000);

  it('keeps the worktree reviewable on a reviewer refusal and permits a manual retry', async () => {
    const { engine, store, projectId } = setup();
    vi.stubEnv('MOCK_REVIEW_STOP', 'refusal');
    const task = await engine.dispatchSingleTask({
      projectId, providerId: mock.id, autoReviewProviderId: reviewer.id, title: 'retry', prompt: 'retry', writeScope: ['retry.txt'],
    });
    try {
      await vi.waitUntil(() => store.listTaskEvents(task.id).some(({ event }) =>
        event.kind === 'diagnostic' && event.level === 'warning' && event.message.startsWith('自动交叉审阅失败（已保留待审阅状态）：')), timeout);
      expect(store.requireTask(task.id).status).toBe('reviewing');
      expect(store.requireTask(task.id).reviewSummary).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
    expect((await engine.runCrossReview(task.id, reviewer.id)).reviewSummary).toBe('Reviewed the unified diff');
  }, 40_000);

  it.each(['allow', 'cancel'])('holds the DAG and merge until automatic review ends (%s)', async outcome => {
    const { engine, store, projectId, pending, status } = setup();
    const plan = engine.createPlan({ projectId, objective: 'review', subtasks: [
      { ...subtask('parent'), providerId: reviewer.id }, { ...subtask('child', [], ['parent']), prompt: 'no changes' },
    ] });
    const [parent, child] = await engine.dispatchPlan(plan.id, { autoReviewProviderId: mock.id, budgetLimitUsd: 0.0001 });
    expect(child!.autoReviewProviderId).toBeUndefined();
    await vi.waitUntil(() => store.listTaskEvents(parent!.id).some(({ event }) =>
      event.kind === 'diagnostic' && event.message.startsWith('自动交叉审阅已启动')), timeout);
    await expect(engine.mergeTask(parent!.id, { strategy: 'squash' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const budget = await pending();
    expect(budget?.description).toMatch(/budget/i);
    expect(store.listSessions(parent!.id).map(s => s.providerId)).toEqual([reviewer.id, mock.id]);
    expect(store.requireTask(child!.id).status).toBe('queued');
    if (outcome === 'cancel') {
      await engine.cancelTask(parent!.id);
      expect(store.requireTask(parent!.id).status).toBe('cancelled');
      expect(store.requireTask(child!.id).status).toBe('cancelled');
      expect(store.listSessions(parent!.id).at(-1)?.exitCode).toBe(130);
      expect(engine.permissionGate.listPending()).toEqual([]);
    } else {
      engine.decideApproval(decision(budget!.id), 'desktop');
      await status(child!.id, 'awaiting_approval');
      expect(store.requireTask(parent!.id).reviewSummary).toBe('Reviewed the unified diff');
      engine.decideApproval(decision((await pending())!.id), 'desktop');
      await status(child!.id, 'completed');
    }
  }, 50_000);

  it('publishes committed planning and queued tasks before execution, with SQLite sequences on all events', async () => {
    const { engine, store, projectId } = setup();
    const created: string[] = [];
    const seqs: number[] = [];
    engine.subscribe(frame => {
      if (frame.type === 'task_updated' && ['planning', 'queued'].includes(frame.task.status)) {
        created.push(store.requireTask(frame.task.id).status + '/' + frame.task.title);
      }
      if (frame.type === 'event_push') seqs.push(frame.seq!);
    });
    await engine.generatePlanWithPlanner({ projectId, objective: 'test', plannerProviderId: mock.id });
    const planner = store.listTasks()[0]!;
    const history = store.listTaskEvents(planner.id);
    expect(history.some(row => row.event.kind === 'usage')).toBe(true);
    expect(seqs).toEqual(history.map(row => row.seq));
    const plan = engine.createPlan({ projectId, objective: 'batch', subtasks: [subtask('a'), subtask('b', [], ['a'])] });
    await engine.dispatchPlan(plan.id);
    await engine.dispatchSingleTask({ projectId, providerId: mock.id, title: 'single', prompt: 'no changes' });
    expect(created).toEqual(['planning/Plan: test', 'queued/a', 'queued/b', 'queued/single']);
  }, 30_000);

  it('retains an actionable startup cause without logging provider secrets', async () => {
    const store = new AgentDeskStore();
    const { id: projectId } = store.createProject({ name: 'test', repoPath: process.cwd() });
    const engine = new AgentDeskOrchestrator({ store, providers: [mock], adapterFactory: (_, options) => {
      const adapter = new UniversalAcpAdapter(options);
      vi.spyOn(adapter, 'startSession').mockRejectedValue(new Error('spawn ENOENT token=secret-value Bearer hidden'));
      return adapter;
    } });
    try {
      await expect(engine.generatePlanWithPlanner({ projectId, objective: 'test', plannerProviderId: mock.id }))
        .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.stringMatching(/Executable not found/) });
      const logs = JSON.stringify(store.listTaskEvents(store.listTasks()[0]!.id));
      expect(logs).toContain('ENOENT');
      expect(logs).not.toMatch(/secret-value|hidden/);
    } finally { await engine.close(); store.close(); }
  });

  it('claims a draft once across two connections even if both dispatchers read the draft', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const db = join(root, 'dispatch.db');
    const first = new AgentDeskStore(db);
    const second = new AgentDeskStore(db);
    const owner = new AgentDeskOrchestrator({ store: first, providers: [mock] });
    const contender = new AgentDeskOrchestrator({ store: second, providers: [mock] });
    try {
      const { id: projectId } = first.createProject({ name: 'test', repoPath, worktreeRoot });
      const plan = owner.createPlan({ projectId, objective: 'once', subtasks: [subtask('a', []), subtask('b', [], ['a'])] });
      const stale = second.requirePlan(plan.id);
      const tasks = await owner.dispatchPlan(plan.id);
      vi.spyOn(second, 'requirePlan').mockReturnValueOnce(stale);
      await expect(contender.dispatchPlan(plan.id)).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'Plan already dispatched' });
      await expect(owner.dispatchPlan(plan.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(second.listTasks({ planId: plan.id }).map((t) => t.id)).toEqual(tasks.map((t) => t.id));
      expect(tasks[1]?.dependsOnTaskIds).toEqual([tasks[0]?.id]);
    } finally {
      await owner.close();
      await contender.close();
      first.close();
      second.close();
    }
  }, 20_000);

  it('reschedules a join once when a sibling finished during cross-review budget approval', async () => {
    const { engine, store, projectId, status } = setup();
    const plan = engine.createPlan({ projectId, objective: 'join', subtasks: [
      { ...subtask('a'), providerId: reviewer.id },
      { ...subtask('b', []), providerId: reviewer.id },
      { ...subtask('join', [], ['a', 'b']), prompt: 'no changes', providerId: reviewer.id },
    ] });
    const [a, b, c] = await engine.dispatchPlan(plan.id, { budgetLimitUsd: 0 });
    await status(a!.id, 'reviewing');
    await status(b!.id, 'awaiting_approval');
    const review = engine.runCrossReview(a!.id, mock.id);
    await status(a!.id, 'awaiting_approval');
    const requests = engine.permissionGate.listPending();
    const budget = requests.find((r) => r.taskId === a!.id)!;
    expect(budget.description).toMatch(/budget/i);
    engine.decideApproval(decision(requests.find((r) => r.taskId === b!.id)!.id), 'desktop');
    await status(b!.id, 'reviewing');
    expect(store.requireTask(c!.id).status).toBe('queued');
    engine.decideApproval(decision(budget.id), 'desktop');
    await review;
    await status(c!.id, 'completed');
    expect(store.listSessions(c!.id)).toHaveLength(1);
    const path = store.requireTask(c!.id).worktreePath!;
    for (const file of ['a.txt', 'b.txt']) expect(readFileSync(join(path, file), 'utf8')).toBe('written\n');
    expect(store.listTasks({ planId: plan.id }).some((t) => t.status === 'queued')).toBe(false);
    expect(store.requirePlan(plan.id).status).toBe('reviewing');
  }, 60_000);

  it('cascades queued cancellation immediately in reverse order and broadcasts every transition', async () => {
    const { engine, store, projectId, pending } = setup();
    const plan = engine.createPlan({ projectId, objective: 'cascade', subtasks: [
      subtask('last', [], ['child']), subtask('child', [], ['middle']), subtask('middle', [], ['hold']), subtask('hold', []),
    ] });
    const cancelled: string[] = [];
    engine.subscribe((m) => {
      if (m.type === 'task_updated' && m.task.status === 'cancelled') cancelled.push(m.task.title);
    });
    const tasks = await engine.dispatchPlan(plan.id);
    await pending();
    await engine.cancelTask(tasks[2]!.id);
    expect(cancelled.sort()).toEqual(['child', 'last', 'middle']);
    expect(store.listTasks({ planId: plan.id }).map((t) => t.status))
      .toEqual(['cancelled', 'cancelled', 'cancelled', 'awaiting_approval']);
    await engine.cancelTask(tasks[3]!.id);
    expect(store.requirePlan(plan.id).status).toBe('cancelled');
  }, 30_000);

  it('refuses a downstream merge before review and after upstream cancellation without changing main', async () => {
    const { engine, store, projectId, repoPath, status } = setup();
    const before = git(repoPath, 'rev-parse', 'main');
    const plan = engine.createPlan({ projectId, objective: 'blocked', subtasks: [
      subtask('parent'), subtask('dependent', ['dependent.txt'], ['parent']),
    ] });
    const [a, b] = await engine.dispatchPlan(plan.id);
    await status(b!.id, 'reviewing');
    expect(store.requireTask(a!.id).status).toBe('reviewing');
    await expect(engine.mergeTask(b!.id, { strategy: 'merge' })).rejects.toMatchObject({
      code: 'INVALID_STATE', message: expect.stringContaining('Merge upstream dependencies before merging this task'),
    });
    expect(git(repoPath, 'rev-parse', 'main')).toBe(before);
    store.updateTask(a!.id, { status: 'failed' });
    await expect(engine.mergeTask(b!.id, { strategy: 'merge' })).rejects.toMatchObject({
      code: 'INVALID_STATE', message: expect.stringContaining('failed'),
    });
    store.updateTask(a!.id, { status: 'reviewing' });
    await engine.cancelTask(a!.id);
    await expect(engine.mergeTask(b!.id, { strategy: 'squash' })).rejects.toMatchObject({
      code: 'INVALID_STATE', message: expect.stringContaining('cancelled'),
    });
    expect(git(repoPath, 'rev-parse', 'main')).toBe(before);
    expect(git(repoPath, 'status', '--porcelain')).toBe('');
  }, 40_000);

  it.each(['merge', 'squash'] as const)('checks transitive ancestors and previews exactly what lands after upstream %s', async (strategy) => {
    const { engine, store, projectId, repoPath, status } = setup();
    const before = git(repoPath, 'rev-parse', 'main');
    const plan = engine.createPlan({ projectId, objective: 'ordered', subtasks: [
      subtask('parent'), { ...subtask('noop', [], ['parent']), prompt: 'no changes' },
      subtask('dependent', ['dependent.txt', 'parent.txt'], [strategy === 'merge' ? 'parent' : 'noop']),
    ] });
    const [a, middle, b] = await engine.dispatchPlan(plan.id);
    await status(b!.id, 'reviewing');
    await status(middle!.id, 'completed');
    expect(store.requireTask(middle!.id).status).toBe('completed');
    await expect(engine.mergeTask(b!.id, { strategy })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(git(repoPath, 'rev-parse', 'main')).toBe(before);
    const merged = await engine.mergeTask(a!.id, {
      strategy, cleanup: strategy === 'squash',
      ...(strategy === 'squash' ? { commitMessage: 'squashed ' + a!.title } : {}),
    });
    if (strategy === 'merge') {
      const path = merged.task.worktreePath!;
      git(path, 'commit', '--allow-empty', '-qm', 'unreviewed new commit');
      await expect(engine.mergeTask(b!.id, { strategy })).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(git(repoPath, 'rev-parse', 'main').trim()).toBe(merged.commit);
      git(path, 'reset', '--soft', 'HEAD^');
    }
    writeFileSync(join(repoPath, 'independent.txt'), 'separate work\n');
    git(repoPath, 'add', 'independent.txt');
    git(repoPath, 'commit', '-qm', 'separate work');
    const target = git(repoPath, 'rev-parse', 'main').trim();
    const path = store.requireTask(b!.id).worktreePath!;
    writeFileSync(join(path, 'parent.txt'), 'downstream edit\n');
    const index = git(path, 'ls-files', '--stage');
    const preview = await engine.getTaskDiff(b!.id);
    expect(git(path, 'ls-files', '--stage')).toBe(index);
    expect(preview.files.map((f) => f.path)).toEqual(['dependent.txt', 'parent.txt']);
    expect(preview.patch).toContain('-written\n+downstream edit');
    if (strategy === 'squash') {
      await expect(engine.mergeTask(b!.id, { strategy: 'merge' })).rejects.toMatchObject({
        code: 'INVALID_STATE', message: expect.stringContaining('squash'),
      });
      expect(git(repoPath, 'rev-parse', 'main').trim()).toBe(target);
    }
    await engine.mergeTask(b!.id, { strategy });
    expect(git(repoPath, 'diff', '--binary', target, 'main')).toBe(preview.patch);
    expect(git(repoPath, 'status', '--porcelain')).toBe('');
    expect(store.requirePlan(plan.id).status).toBe('completed');
  }, 60_000);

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
    const plannerTask = store.listTasks({ projectId })[0]!;
    const plannerEvents = store.listTaskEvents(plannerTask.id).map((entry) => entry.event);
    expect(plannerEvents).toContainEqual(expect.objectContaining({ kind: 'message', channel: 'thought', text: expect.stringContaining('{ broken: json }') }));
    expect(plannerEvents).toContainEqual(expect.objectContaining({ kind: 'message', channel: 'plan' }));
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
    expect(existsSync(exclude)).toBe(false);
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
    store.createMemory({ projectId: project.id, title: '中文记忆', content: '使用本地存储' });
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
      const output = store.listTaskEvents(task.id).find(({ event }) => event.kind === 'message')?.event;
      expect(output).toMatchObject({ text: expect.stringContaining('中文记忆 · 使用本地存储') });
      expect(store.requireTask(task.id).prompt).toBe('literal & 中文');
    } finally { await engine.close(); store.close(); }
  }, 30_000);

  it.each(['deny', 'allow', 'cancel'] as const)('holds an in-flight tool allow until the budget decision (%s)', async (outcome) => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const { id: projectId } = store.createProject({ name: 'race', repoPath, worktreeRoot });
    let charge!: () => void;
    const usageReady = new Promise<void>((resolve) => { charge = resolve; });
    const received = vi.fn<(decision: PermissionDecision | void) => void>();
    const engine = new AgentDeskOrchestrator({
      store, providers: [mock], runtimeDir: join(root, 'runtime'),
      adapterFactory: (manifest, options) => {
        let taskId: string;
        return {
          manifest, probe: async () => ({ available: true }),
          startSession: async (input) => { taskId = input.taskId; return 'race-session'; },
          async *prompt(sessionId) {
            const identity = { taskId, sessionId, timestamp: new Date().toISOString() };
            const response = options.onPermissionRequest!({
              ...identity, id: 'tool', risk: 'medium', action: 'run_command', description: 'Run tests',
            }, options.signal!);
            const delivered = Promise.resolve(response).then(received);
            await usageReady;
            yield { ...identity, kind: 'usage', usage: { inputTokens: 100, outputTokens: 50 } };
            await delivered;
          },
          decidePermission: async () => undefined, cancel: async () => undefined, closeSession: async () => undefined,
        };
      },
    });
    try {
      const { id } = await engine.dispatchSingleTask({ projectId, title: 'race', prompt: 'race', providerId: mock.id, budgetLimitUsd: 0 });
      await vi.waitUntil(() => engine.permissionGate.listPending().some((r) => r.id === 'tool'), timeout);
      charge();
      const budget = await vi.waitUntil(() => engine.permissionGate.listPending().find((r) => /budget/i.test(r.description)), timeout);
      engine.decideApproval(decision('tool'), 'desktop');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(received).not.toHaveBeenCalled();
      expect(store.requireTask(id).status).toBe('awaiting_approval');
      if (outcome === 'cancel') await engine.cancelTask(id);
      else engine.decideApproval(decision(budget!.id, outcome), 'desktop');
      const expected = { allow: 'completed', deny: 'failed', cancel: 'cancelled' };
      await vi.waitFor(() => expect(store.requireTask(id).status).toBe(expected[outcome]), timeout);
      expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        requestId: 'tool', decision: outcome === 'allow' ? 'allow' : 'deny',
      }));
    } finally {
      charge();
      await engine.close();
      store.close();
    }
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

  it('enforces direct ACP cost budgets and fails closed on unpriced API providers', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const { id: projectId } = store.createProject({ name: 'unpriced', repoPath, worktreeRoot });
    const unpriced: typeof mock = { ...mock, id: 'unpriced-api', defaults: { dataPolicy: 'private', billingMode: 'api' } };
    const engine = new AgentDeskOrchestrator({
      store, providers: [unpriced], runtimeDir: join(root, 'runtime'),
      adapterFactory: (_, options) => new UniversalAcpAdapter(options),
    });
    try {
      const metered = await engine.dispatchSingleTask({
        projectId, title: 'metered', providerId: unpriced.id, prompt: 'direct-cost', budgetLimitUsd: 0.5,
      });
      const budget = await vi.waitUntil(() => engine.permissionGate.listPending()[0], timeout);
      expect(budget?.description).toMatch(/budget/i);
      engine.decideApproval(decision(budget!.id, 'allow'), 'desktop');
      await vi.waitFor(() => expect(store.requireTask(metered.id).status).toBe('completed'), timeout);
      const records = store.listUsageRecords({ taskId: metered.id });
      expect(records[0]).toMatchObject({
        estimatedCostUsd: 0.75,
        usage: { contextSize: 16_384, contextUsed: 512, directCostUsd: 0.75 },
      });
      expect(records.reduce((sum, r) => sum + (r.estimatedCostUsd ?? 0), 0)).toBeCloseTo(0.75, 8);

      const missing = await engine.dispatchSingleTask({
        projectId, title: 'missing-price', providerId: unpriced.id, prompt: 'no changes', budgetLimitUsd: 0.5,
      });
      await vi.waitFor(() => expect(store.requireTask(missing.id).status).toBe('failed'), timeout);
      const diagnostics = store.listTaskEvents(missing.id).map((entry) => entry.event);
      expect(diagnostics).toContainEqual(expect.objectContaining({
        kind: 'diagnostic', level: 'warning', message: expect.stringMatching(/pricingPer1MTokens|direct USD cost/i),
      }));
    } finally { await engine.close(); store.close(); }
  }, 30_000);

  it('maps ACP stopReason to task state and keeps reviewing intact when cross-review refuses', async () => {
    const { engine, projectId, store, status } = setup();
    const refused = await engine.dispatchSingleTask({ projectId, title: 'refused', providerId: mock.id, prompt: 'stop:refusal' });
    await status(refused.id, 'failed');
    expect(store.listTaskEvents(refused.id).some(({ event }) =>
      event.kind === 'diagnostic' && event.level === 'error' && event.message.includes('refusal'))).toBe(true);

    const cancelled = await engine.dispatchSingleTask({ projectId, title: 'cancelled', providerId: mock.id, prompt: 'stop:cancelled' });
    await status(cancelled.id, 'cancelled');
    expect(store.listSessions(cancelled.id)[0]?.exitCode).toBe(130);

    const ready = await engine.dispatchSingleTask({ projectId, title: 'ready', providerId: mock.id, prompt: 'ready', writeScope: ['ready.txt'] });
    await status(ready.id, 'reviewing');
    vi.stubEnv('MOCK_REVIEW_STOP', 'refusal');
    try {
      await expect(engine.runCrossReview(ready.id, reviewer.id)).rejects.toThrow();
      expect(store.requireTask(ready.id).status).toBe('reviewing');
    } finally { vi.unstubAllEnvs(); }
  }, 35_000);

  it('cancels hanging setup hooks and cancels or times out hanging verification commands', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const store = new AgentDeskStore();
    const startedFile = join(root, 'hook-started');
    const hangHook = {
      command: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},10000);', startedFile],
    };
    const hooked = store.createProject({ name: 'hooked', repoPath, worktreeRoot, hooks: { setup: [hangHook], cleanup: [] } });
    const plain = store.createProject({ name: 'plain', repoPath, worktreeRoot });
    const engine = new AgentDeskOrchestrator({
      store, providers: [mock], runtimeDir: join(root, 'runtime'), verifyTimeoutMs: 400,
      adapterFactory: (_, options) => new UniversalAcpAdapter(options),
    });
    try {
      const hookTask = await engine.dispatchSingleTask({ projectId: hooked.id, title: 'hook-cancel', providerId: mock.id, prompt: 'no changes' });
      await vi.waitUntil(() => existsSync(startedFile), timeout);
      const hookPid = Number(readFileSync(startedFile, 'utf8'));
      await engine.cancelTask(hookTask.id);
      expect(store.requireTask(hookTask.id).status).toBe('cancelled');
      expect(() => process.kill(hookPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

      const verifyStarted = join(root, 'verify-started');
      const verifyCancel = await engine.dispatchSingleTask({
        projectId: plain.id, title: 'verify-cancel', providerId: mock.id, prompt: 'no changes',
        verifyCommand: [process.execPath, '-e',
          'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},10000);', verifyStarted],
      });
      await vi.waitUntil(() => existsSync(verifyStarted), timeout);
      const verifyPid = Number(readFileSync(verifyStarted, 'utf8'));
      await engine.cancelTask(verifyCancel.id);
      expect(store.requireTask(verifyCancel.id).status).toBe('cancelled');
      expect(() => process.kill(verifyPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

      const verifyTimeout = await engine.dispatchSingleTask({
        projectId: plain.id, title: 'verify-timeout', providerId: mock.id, prompt: 'no changes',
        verifyCommand: [process.execPath, '-e', 'setInterval(()=>{},10000);'],
      });
      await vi.waitFor(() => expect(store.requireTask(verifyTimeout.id).status).toBe('failed'), timeout);
      expect(store.listTaskEvents(verifyTimeout.id).some(({ event }) =>
        event.kind === 'diagnostic' && event.level === 'error' && /timed out/i.test(event.message))).toBe(true);
    } finally { await engine.close(); store.close(); }
  }, 45_000);

  it('revises a reviewing task in place in the same worktree, re-runs auto-review, and blocks when a child started', async () => {
    const { engine, store, projectId, repoPath, status } = setup();
    store.updateProject(projectId, { autoReviewProviderId: reviewer.id });
    const first = await engine.dispatchSingleTask({
      projectId, title: 'pelican', providerId: mock.id, prompt: 'first', writeScope: ['first.txt', 'second.txt'],
    });
    await vi.waitFor(() => {
      const current = store.requireTask(first.id);
      expect(current.status).toBe('reviewing');
      expect(current.reviewSummary).toContain('Reviewed');
      expect(engine.canPromptTask(first.id)).toBe(true);
    }, timeout);
    const worktreePath = store.requireTask(first.id).worktreePath!;
    const revision = engine.sendFollowUpPrompt(first.id, 'second');
    expect(revision).toEqual({ queued: true, mode: 'revise' });
    await vi.waitFor(() => {
      const current = store.requireTask(first.id);
      expect(current.status).toBe('reviewing');
      expect(current.reviewSummary).toContain('Reviewed');
      expect(store.listSessions(first.id).length).toBeGreaterThanOrEqual(4);
      expect(engine.canPromptTask(first.id)).toBe(true);
    }, timeout);
    expect(store.requireTask(first.id).worktreePath).toBe(worktreePath);
    const diff = await engine.getTaskDiff(first.id);
    expect(diff.files.map((f) => f.path)).toEqual(['first.txt', 'second.txt']);
    expect(git(repoPath, 'ls-files')).not.toContain('first.txt');
    const merged = await engine.mergeTask(first.id, { strategy: 'squash', cleanup: true });
    expect(merged.task.status).toBe('completed');
    expect(engine.canPromptTask(first.id)).toBe(false);
    expect(readFileSync(join(repoPath, 'first.txt'), 'utf8')).toBe('written\n');
    expect(readFileSync(join(repoPath, 'second.txt'), 'utf8')).toBe('written\n');

    const plan = engine.createPlan({ projectId, objective: 'dag-revise-guard', subtasks: [
      subtask('parent', ['parent.txt']), subtask('child', ['child.txt'], ['parent']),
    ] });
    const [parent, child] = await engine.dispatchPlan(plan.id, { autoReviewProviderId: null });
    await status(child!.id, 'reviewing');
    expect(engine.canPromptTask(parent!.id)).toBe(false);
    expect(() => engine.sendFollowUpPrompt(parent!.id, 'second')).toThrow(/No active session/);
  }, 55_000);

  it('deletes inactive tasks with optional worktree cleanup, broadcasts task_deleted, and blocks active or depended tasks', async () => {
    const { engine, store, projectId, status } = setup();
    const deletedIds: string[] = [];
    const unsubscribe = engine.subscribe((m) => { if (m.type === 'task_deleted') deletedIds.push(m.taskId); });
    const failed = await engine.dispatchSingleTask({ projectId, title: 'broken-task', providerId: mock.id, prompt: 'broken' });
    await status(failed.id, 'failed');
    const failedWorktree = store.requireTask(failed.id).worktreePath!;
    expect(existsSync(failedWorktree)).toBe(true);
    await engine.deleteTask(failed.id, { cleanupWorktree: true });
    expect(store.getTask(failed.id)).toBeUndefined();
    expect(existsSync(failedWorktree)).toBe(false);
    expect(deletedIds).toEqual([failed.id]);

    const plan = engine.createPlan({ projectId, objective: 'dep-delete', subtasks: [
      subtask('base', ['base.txt']), subtask('leaf', ['leaf.txt'], ['base']),
    ] });
    const [base, leaf] = await engine.dispatchPlan(plan.id);
    await status(leaf!.id, 'reviewing');
    await expect(engine.deleteTask(base!.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await engine.deleteTask(leaf!.id, { cleanupWorktree: true });
    await engine.deleteTask(base!.id, { cleanupWorktree: true });
    expect(store.listTasks({ planId: plan.id })).toEqual([]);
    unsubscribe();
  }, 45_000);

  it('resumes an archived folder schedule in the same cwd without overwriting earlier outputs', async () => {
    const { engine, store, projectId } = setup({ ...mock, acp: { ...mock.acp, args: [...mock.acp.args, '--supports-load'] } });
    store.updateProject(projectId, { workspaceMode: 'folder_artifacts' });
    const s = engine.createSchedule({
      projectId, providerId: mock.id, kind: 'task', name: '巡检', cronExpr: '0 9 * * *', prompt: 'artifact:第一轮', reuseSession: true,
    });
    const run = async () => {
      const result = await engine.runScheduleNow(s.id);
      await vi.waitFor(() => expect(store.requireSchedule(s.id).lastStatus).toBe('succeeded'), timeout);
      const task = store.requireTask(result.threadTaskId!);
      expect(task.mergedTargetCommit).toMatch(/^archived:/);
      return task;
    };
    const first = await run();
    engine.updateSchedule(s.id, { providerId: contributor.id });
    await expect(engine.runScheduleNow(s.id)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    expect(store.requireTask(first.id).worktreePath).toBe(first.worktreePath);
    expect(store.requireSchedule(s.id).threadTaskId).toBe(first.id);
    engine.updateSchedule(s.id, { providerId: mock.id, prompt: 'artifact:第二轮' });
    const second = await run();
    expect(second.id).toBe(first.id);
    expect(store.listTasks()).toHaveLength(1);
    expect(second.worktreePath).not.toBe(first.worktreePath);
    expect(readFileSync(join(first.worktreePath!, 'report.md'), 'utf8')).toBe('第一轮');
    expect(readFileSync(join(second.worktreePath!, 'report.md'), 'utf8')).toBe('第二轮');
    const sessions = store.listSessions(first.id);
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.worktreePath).toBe(sessions[0]!.worktreePath);
    expect(store.listTaskEvents(first.id).some(({ event }) => event.kind === 'diagnostic' && event.message.startsWith('已恢复原生会话'))).toBe(true);
  }, 55_000);

  it('continues multi-turn conversation in an unmerged completed task and carries prior history', async () => {
    const { engine, store, projectId, status } = setup();
    const rules: Buffer[] = [];
    const unsubscribe = engine.subscribe(frame => {
      if (frame.type === 'event_push' && frame.event.kind === 'message' && frame.event.text === 'clean checkout') {
        rules.push(readFileSync(join(store.requireTask(frame.event.taskId).worktreePath!, 'AGENTS.md')));
      }
    });
    onTestFinished(() => { unsubscribe(); });
    const chat = await engine.dispatchSingleTask({
      projectId, title: 'multi-turn-chat', providerId: mock.id, prompt: 'chat:你好第一轮',
    });
    await status(chat.id, 'completed');
    expect(engine.canPromptTask(chat.id)).toBe(true);
    const firstTree = store.requireTask(chat.id).worktreePath;
    const prompts = vi.spyOn(UniversalAcpAdapter.prototype, 'prompt');
    const starts = vi.spyOn(UniversalAcpAdapter.prototype, 'startSession');
    onTestFinished(() => { prompts.mockRestore(); starts.mockRestore(); });
    for (const worktreePath of ['C:\\worker\\run-a12', '/tmp/ad-b34']) {
      const session = store.createSession({
        taskId: chat.id, nodeId: chat.nodeId, providerId: mock.id, providerSessionId: 'scratch', worktreePath,
      });
      store.appendEvent({ kind: 'message', sessionId: session.id, taskId: chat.id, timestamp: new Date().toISOString(), text: '只读审阅内容' });
    }
    store.createSession({
      taskId: chat.id, nodeId: chat.nodeId, providerId: reviewer.id, providerSessionId: 'other', worktreePath: firstTree!,
    });
    expect(engine.sendFollowUpPrompt(chat.id, 'chat:继续第二轮')).toEqual({ queued: true, mode: 'revise' });
    await vi.waitFor(() => {
      const latest = store.requireTask(chat.id);
      expect(latest.status).toBe('completed');
      expect(engine.canPromptTask(chat.id)).toBe(true);
      const outputs = store.listTaskEvents(chat.id)
        .map(r => r.event)
        .filter((e): e is Extract<typeof e, { kind: 'message' }> => e.kind === 'message')
        .map(e => e.text)
        .join('\n');
      expect(outputs).toContain('Reply:继续第二轮|hasHistory=true');
    }, timeout);
    expect(store.requireTask(chat.id).worktreePath).toBe(firstTree);
    expect(starts.mock.calls[0]![0].resumeSessionId).toBe('mock-provider-session');
    const fallback = prompts.mock.calls[0]![1];
    expect(fallback).toMatch(/^<agentdesk_conversation>\n[\s\S]*你好第一轮[\s\S]*\n<\/agentdesk_conversation>\n\nchat:继续第二轮$/);
    expect(fallback).not.toContain('只读审阅内容');
    expect(rules).toHaveLength(2);
    expect(rules[0]!.toString()).toContain('## Task contract');
    expect(rules[1]).toEqual(rules[0]);
    expect(rules[1]!.toString()).not.toContain('同一任务历史对话上下文');
  }, 35_000);
});
