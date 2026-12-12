import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WorktreeManager } from '@agentdesk/git-worktree';
import { PrivacyPolicyViolationError, ProviderUnavailableError } from '@agentdesk/shared';
import { git, gitFixture } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore, DispatchRaceSchema, MergeTaskSchema } from '../index.js';
import { contributor, mock, reviewer, subtask } from './fixtures.js';

const codex = { ...mock, id: 'codex' };
const claude = { ...mock, id: 'claude-code' };
const third = { ...mock, id: 'antigravity-cli' };
const providerIds = [codex.id, claude.id, third.id];
const wait = { timeout: 40_000, interval: 40 };
const red = '### 发现的问题\n高危 缺少校验\n[VERDICT: NEEDS_FIX]';
const green = '[VERDICT: PASS]';
type Call = { provider: string; prompt: string; path: string; signal: AbortSignal };
type Outcome = { response?: string; error?: string; status?: 'failed' | 'cancelled'; approval?: boolean };

function setup(turn: (call: Call) => Outcome | Promise<Outcome>, startup?: (id: string) => void) {
  const { root, repoPath, worktreeRoot } = gitFixture();
  const store = new AgentDeskStore();
  const { id: projectId } = store.createProject({ name: 'test', repoPath, worktreeRoot });
  const worktreeManager = new WorktreeManager();
  const calls: Call[] = [];
  const engine = new AgentDeskOrchestrator({
    store, worktreeManager, runtimeDir: join(root, 'runtime'), providers: [codex, claude, third, mock, reviewer, contributor],
    adapterFactory(manifest, options) {
      let taskId: string;
      let path: string;
      return {
        manifest, probe: async () => ({ available: true }),
        async startSession(input) {
          startup?.(manifest.id);
          taskId = input.taskId;
          path = input.worktree.path;
          return randomUUID();
        },
        async *prompt(sessionId, prompt) {
          const identity = { sessionId, taskId, timestamp: new Date().toISOString() };
          const call = { provider: manifest.id, path, prompt, signal: options.signal! };
          calls.push(call);
          const result = await turn(call);
          if (result.approval) yield {
            ...identity, kind: 'permission_request', id: randomUUID(), action: 'run_command',
            risk: 'medium', description: 'Run a tool',
          };
          if (result.response) yield { ...identity, kind: 'message', text: result.response };
          if (result.error) yield { ...identity, kind: 'diagnostic', message: result.error, level: 'error' };
          yield { ...identity, kind: 'status', status: result.status ?? 'completed' };
        },
        decidePermission: async () => {}, cancel: async () => {}, closeSession: async () => {},
      };
    },
  });
  onTestFinished(async () => { await engine.close(); store.close(); });
  const input = { projectId, title: 'test', prompt: '实现需求', providerId: codex.id, writeScope: ['result.txt'] };
  const race = { projectId, title: input.title, prompt: input.prompt, writeScope: input.writeScope, providerIds };
  const ready = (id: string) => vi.waitUntil(() => {
    const t = store.requireTask(id);
    return t.status === 'reviewing' && engine.canPromptTask(id) ? t : undefined;
  }, wait);
  const diagnostics = (id: string) => store.listTaskEvents(id).flatMap(({ event }) =>
    event.kind === 'diagnostic' ? [event.message] : []);
  return { engine, store, input, race, projectId, worktreeRoot, worktreeManager, repoPath, calls, ready, diagnostics };
}

describe('multi-agent dispatch and adoption', () => {
  it('rejects self-races and preflights all contestants, reviewers and backups before allocating anything', async () => {
    const { engine, store, input, race, projectId, worktreeRoot } = setup(() => ({}));
    for (const ids of [[], ['codex'], ['codex', 'codex']]) {
      expect(DispatchRaceSchema.safeParse({ ...race, providerIds: ids }).success).toBe(false);
    }
    expect(MergeTaskSchema.safeParse({ strategy: 'merge', winnerTaskId: 'id' }).success).toBe(false);
    for (const id of [contributor.id, 'missing']) {
      const failure = id === 'missing' ? ProviderUnavailableError : PrivacyPolicyViolationError;
      for (const settings of [{ providerIds: [...providerIds, id] }, { autoReviewProviderId: id },
        { fallbackProviderIds: [claude.id, id] }]) {
        await expect(engine.dispatchRaceTasks({ ...race, ...settings })).rejects.toBeInstanceOf(failure);
      }
      expect(() => engine.updateProject(projectId, { fallbackProviderIds: [id] })).toThrow(failure);
      await expect(engine.dispatchSingleTask({ ...input, fallbackProviderIds: [id] })).rejects.toBeInstanceOf(failure);
    }
    store.updateProject(projectId, { fallbackProviderIds: [contributor.id] });
    const plan = engine.createPlan({ projectId, objective: 'plan', subtasks: [subtask('a')] });
    await expect(engine.dispatchPlan(plan.id)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    await expect(engine.dispatchRaceTasks(race)).rejects.toBeInstanceOf(PrivacyPolicyViolationError);
    expect(store.requirePlan(plan.id).status).toBe('draft');
    expect(store.listTasks()).toEqual([]);
    expect(existsSync(worktreeRoot)).toBe(false);
  });

  it('runs three worktrees concurrently, protects losers on merge failure and cancels before cleanup', async () => {
    const barrier = Promise.withResolvers<void>();
    const { engine, store, race, calls, ready, repoPath, worktreeManager } = setup(async ({ path, provider, signal }) => {
      if (calls.length === 3) barrier.resolve();
      await Promise.race([barrier.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
      writeFileSync(join(path, 'result.txt'), provider);
      return { approval: provider === third.id };
    });
    const { raceId, tasks } = await engine.dispatchRaceTasks({ ...race, budgetLimitUsd: 1 });
    expect(tasks.map(t => t.providerId)).toEqual(providerIds);
    expect(tasks.every(t => t.raceId === raceId && t.budgetLimitUsd === 1)).toBe(true);
    const [winner, other, pending] = tasks.map(t => t.id) as [string, string, string];
    const unrelated = store.createTask({ projectId: race.projectId, title: 'other', prompt: 'unrelated' });
    const another = store.createProject({ name: 'another', repoPath, worktreeRoot: 'unused' });
    const foreign = store.createTask({ projectId: another.id, title: 'other', prompt: 'unrelated', raceId });
    await ready(winner);
    await ready(other);
    await vi.waitUntil(() => store.requireTask(pending).status === 'awaiting_approval', wait);
    expect(new Set(calls.map(c => c.path)).size).toBe(3);
    const adopt = { strategy: 'squash', winnerTaskId: winner, cleanup: true } as const;
    await expect(engine.adoptRaceWinner('another', adopt)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    vi.spyOn(worktreeManager, 'mergeWorktree').mockRejectedValueOnce(new Error('conflict'));
    await expect(engine.adoptRaceWinner(raceId, adopt)).rejects.toThrow('conflict');
    expect(store.listTasks({ raceId, projectId: race.projectId }).map(t => t.status))
      .toEqual(['reviewing', 'reviewing', 'awaiting_approval']);
    const merging = engine.adoptRaceWinner(raceId, adopt);
    await expect(engine.adoptRaceWinner(raceId, { ...adopt, winnerTaskId: other })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const result = await merging;
    expect(result.cleanedTaskIds).toEqual([other, pending]);
    expect(store.listTasks({ raceId, projectId: race.projectId })).toMatchObject([{ id: winner, status: 'completed' }]);
    expect(store.requireTask(unrelated.id).status).toBe('queued');
    expect(store.requireTask(foreign.id).status).toBe('queued');
    expect(engine.permissionGate.listPending()).toEqual([]);
    expect(calls.every(c => !existsSync(c.path))).toBe(true);
    expect(git(repoPath, 'rev-parse', 'main').trim()).toBe(result.commit);
    expect(readFileSync(join(repoPath, 'result.txt'), 'utf8')).toBe(codex.id);
    expect(git(repoPath, 'status', '--porcelain')).toBe('');
  }, 65_000);

  it('can retain losing work and skips self-review and already deleted siblings', async () => {
    const { engine, store, race, ready } = setup(({ path, provider, prompt }) => {
      if (prompt.startsWith('Read-only')) return { response: green };
      writeFileSync(join(path, 'result.txt'), provider);
      return {};
    });
    const { raceId, tasks } = await engine.dispatchRaceTasks({ ...race, autoReviewProviderId: codex.id, autoReviewLoop: true });
    expect(tasks.map(t => t.autoReviewProviderId)).toEqual([undefined, codex.id, codex.id]);
    const results = await Promise.all(tasks.map(t => ready(t.id)));
    await engine.deleteTask(tasks[2]!.id, { cleanupWorktree: true });
    const outcome = await engine.adoptRaceWinner(raceId, { strategy: 'merge', winnerTaskId: tasks[0]!.id, cleanupLosers: false });
    expect(outcome.cleanedTaskIds).toEqual([]);
    expect(store.requireTask(tasks[1]!.id).reviewSummary).toBe(green);
    expect(existsSync(results[1]!.worktreePath!)).toBe(true);
  }, 60_000);
});

describe('automatic review and in-place repair', () => {
  it.each([false, undefined])('preserves single-pass review on negative reports when loop is %s', async autoReviewLoop => {
    const { engine, input, ready, calls, worktreeManager } = setup(({ path, provider }) => {
      if (provider === reviewer.id) return { response: red };
      writeFileSync(join(path, 'result.txt'), 'first');
      return {};
    });
    const checkpoint = vi.spyOn(worktreeManager, 'checkpointWorktree');
    const { id } = await engine.dispatchSingleTask({ ...input, autoReviewLoop, autoReviewProviderId: reviewer.id });
    expect(await ready(id)).toMatchObject({ reviewSummary: red, autoReviewRound: 0 });
    expect(calls.map(c => c.provider)).toEqual([codex.id, reviewer.id]);
    expect(calls[1]!.prompt).toContain('按以下三个标题');
    expect(calls[1]!.prompt).not.toContain('[VERDICT:');
    expect(checkpoint).not.toHaveBeenCalled();
  }, 50_000);

  it.each([true, false])('checkpoints, verifies each pass and stops at green or the exact repair limit (green=%s)', async passes => {
    let reviews = 0;
    const { engine, input, projectId, ready, calls, diagnostics, worktreeManager } = setup(({ path, provider }) => {
      if (provider === reviewer.id) return { response: ++reviews > 1 && passes ? green : red };
      writeFileSync(join(path, 'result.txt'), 'version ' + reviews);
      return {};
    });
    const checkpoint = vi.spyOn(worktreeManager, 'checkpointWorktree');
    const capped: string[] = [];
    engine.subscribe(message => {
      if (message.type === 'task_updated' && message.task.autoReviewRound === message.task.autoReviewMaxRounds) {
        capped.push(message.task.status);
      }
    });
    engine.updateProject(projectId, { autoReviewLoop: true, autoReviewProviderId: reviewer.id });
    const task = await engine.dispatchSingleTask({
      ...input, autoReviewMaxRounds: passes ? undefined : 2, verifyCommand: [process.execPath, '-e', 'console.log("ok")'],
    });
    const rounds = passes ? 1 : 2;
    expect(task).toMatchObject({ autoReviewRound: 0, autoReviewMaxRounds: passes ? 3 : 2 });
    const result = await ready(task.id);
    expect(result).toMatchObject({ autoReviewRound: rounds, reviewSummary: passes ? green : red, verificationStatus: 'passed' });
    expect(checkpoint.mock.calls.map(c => c[1])).toEqual(Array.from({ length: rounds }, (_, i) => 'Auto-Loop checkpoint round ' + (i + 1)));
    expect(reviews).toBe(rounds + 1);
    expect(calls).toHaveLength(2 * (rounds + 1));
    expect([...new Set(capped)]).toEqual(passes ? [] : ['reviewing']);
    expect(readFileSync(join(result.worktreePath!, 'result.txt'), 'utf8')).toBe('version ' + rounds);
    expect(calls.filter(c => c.provider === codex.id).every(c => c.path === result.worktreePath)).toBe(true);
    expect(calls[1]!.prompt).toContain('### 审阅结论');
    for (const text of [red, '不可信', 'result.txt', '测试']) expect(calls[2]!.prompt).toContain(text);
    expect(calls.at(-1)!.prompt).toContain('+version ' + rounds);
    expect(diagnostics(task.id).filter(s => s.startsWith('Verification exit 0'))).toHaveLength(rounds + 1);
    expect(diagnostics(task.id).at(-1)).toContain(passes ? '绿灯' : '最大自动修复轮数（2 轮）');
  }, 55_000);

  it('fails the task when verification fails during repair and never sends that diff to review', async () => {
    let writes = 0;
    const { engine, input, store, calls } = setup(({ path, provider }) => {
      if (provider === reviewer.id) return { response: red };
      writeFileSync(join(path, 'result.txt'), String(++writes));
      return {};
    });
    const { id } = await engine.dispatchSingleTask({
      ...input, autoReviewLoop: true, autoReviewProviderId: reviewer.id,
      verifyCommand: [process.execPath, '-e', 'process.exit(require("fs").readFileSync("result.txt","utf8")==="1"?0:2)'],
    });
    await vi.waitUntil(() => store.requireTask(id).status === 'failed', wait);
    expect(store.requireTask(id)).toMatchObject({ autoReviewRound: 1, verificationStatus: 'failed' });
    expect(store.requireTask(id).reviewSummary).toBeUndefined();
    expect(calls).toHaveLength(3);
  }, 50_000);

  it('supports plan inheritance and explicit revision overrides, including empty backup lists', async () => {
    const { engine, store, projectId, ready } = setup(({ path, provider }) => {
      if (provider === reviewer.id) return { response: green };
      writeFileSync(join(path, 'result.txt'), provider);
      return {};
    });
    const settings = { autoReviewLoop: true, autoReviewMaxRounds: 4, fallbackProviderIds: [claude.id], autoReviewProviderId: reviewer.id };
    engine.updateProject(projectId, settings);
    const plan = engine.createPlan({ projectId, objective: 'plan', subtasks: [subtask('a')] });
    const [t] = await engine.dispatchPlan(plan.id);
    const id = t!.id;
    expect(await ready(id)).toMatchObject({ ...settings, autoReviewRound: 0, reviewSummary: green });
    expect(() => engine.sendFollowUpPrompt(id, 'edit', { fallbackProviderIds: [contributor.id] })).toThrow(PrivacyPolicyViolationError);
    const overrides = { autoReviewLoop: false, fallbackProviderIds: [], autoReviewMaxRounds: 1, providerId: claude.id };
    engine.sendFollowUpPrompt(id, 'edit', overrides);
    expect(await ready(id)).toMatchObject({ ...overrides, reviewSummary: green });
    expect(store.listSessions(id)).toHaveLength(4);
  }, 50_000);
});

describe('quota handoff', () => {
  it('keeps the switched executor for repairs and never returns to an exhausted provider', async () => {
    let reviews = 0;
    const { engine, input, ready, calls } = setup(({ provider, path }) => {
      if (provider === reviewer.id) return { response: ++reviews === 1 ? red : green };
      if (provider === codex.id || (provider === claude.id && reviews)) return { status: 'failed', error: 'HTTP 429' };
      writeFileSync(join(path, 'result.txt'), provider);
      return {};
    });
    const { id } = await engine.dispatchSingleTask({
      ...input, fallbackProviderIds: providerIds, autoReviewProviderId: reviewer.id, autoReviewLoop: true,
    });
    expect(await ready(id)).toMatchObject({ providerId: third.id, autoReviewRound: 1, reviewSummary: green });
    expect(calls.map(c => c.provider)).toEqual([codex.id, claude.id, reviewer.id, claude.id, third.id, reviewer.id]);
  }, 50_000);

  it('preserves queued operator instructions and checks live overrides before switching', async () => {
    const release = Promise.withResolvers<void>();
    const { engine, input, calls, ready } = setup(async ({ provider, path }) => {
      if (provider === codex.id) {
        await release.promise;
        return { error: 'rate_limit_exceeded', status: 'failed' };
      }
      writeFileSync(join(path, 'result.txt'), provider);
      return {};
    });
    const { id } = await engine.dispatchSingleTask(input);
    try {
      await vi.waitUntil(() => engine.canPromptTask(id), wait);
      expect(() => engine.sendFollowUpPrompt(id, 'blocked', { fallbackProviderIds: [contributor.id] }))
        .toThrow(PrivacyPolicyViolationError);
      expect(engine.sendFollowUpPrompt(id, '不要改接口', { fallbackProviderIds: [claude.id] }).mode).toBe('queued');
    } finally { release.resolve(); }
    expect((await ready(id)).providerId).toBe(claude.id);
    expect(calls[1]!.prompt).toContain('不要改接口');
    expect(calls[1]!.prompt).not.toContain('blocked');
  }, 50_000);

  it('commits partial progress, resumes on the same branch and suppresses self-review after fallback', async () => {
    const { engine, projectId, input, ready, calls, diagnostics } = setup(({ provider, path }) => {
      if (provider === codex.id) {
        writeFileSync(join(path, 'partial.txt'), 'first');
        return { error: "You've hit your usage limit", status: 'failed' };
      }
      writeFileSync(join(path, 'result.txt'), readFileSync(join(path, 'partial.txt'), 'utf8') + ' + second');
      return {};
    });
    engine.updateProject(projectId, { fallbackProviderIds: [codex.id, claude.id, third.id], autoReviewProviderId: claude.id });
    const task = await engine.dispatchSingleTask({ ...input, writeScope: ['partial.txt', 'result.txt'] });
    const result = await ready(task.id);
    expect(result.providerId).toBe(claude.id);
    expect(calls.map(c => c.provider)).toEqual([codex.id, claude.id]);
    expect(calls[0]!.path).toBe(calls[1]!.path);
    for (const text of ['限额', 'git status', 'git diff', input.prompt]) expect(calls[1]!.prompt).toContain(text);
    expect(git(result.worktreePath!, 'log', '-1', '--format=%s')).toContain('Checkpoint before fallback from codex to claude-code');
    expect((await engine.getTaskDiff(task.id)).patch).toContain('+first + second');
    expect(diagnostics(task.id).join('\n')).toContain('跳过自动审阅');
  }, 50_000);

  it('handles thrown prompt and sanitized startup quota errors in order within a repair turn', async () => {
    let repairing = false;
    const starts: string[] = [];
    const { engine, input, ready, diagnostics } = setup(({ provider, path }) => {
      if (provider === reviewer.id) return { response: repairing ? green : red };
      if (provider === codex.id && existsSync(join(path, 'result.txt'))) {
        repairing = true;
        throw new Error('HTTP 429 token=secret-value');
      }
      writeFileSync(join(path, 'result.txt'), provider);
      return {};
    }, id => {
      starts.push(id);
      if (id === claude.id) throw new Error('insufficient_quota token=secret-value');
    });
    const { id } = await engine.dispatchSingleTask({
      ...input, autoReviewProviderId: reviewer.id, autoReviewLoop: true, fallbackProviderIds: providerIds,
    });
    expect(await ready(id)).toMatchObject({ providerId: third.id, autoReviewRound: 1, reviewSummary: green });
    expect(starts).toEqual([codex.id, reviewer.id, ...providerIds, reviewer.id]);
    expect(diagnostics(id).join('\n')).not.toContain('secret-value');
  }, 50_000);

  it('never retries ordinary errors or cancellation and stops when the ordered list is exhausted', async () => {
    const { engine, race, store, calls } = setup(({ provider }) => {
      if (provider === claude.id) return { status: 'cancelled', error: 'HTTP 429' };
      if (provider === third.id) return { status: 'failed', error: 'TypeError: undefined' };
      return { status: 'failed', error: 'quota exceeded' };
    });
    const { tasks } = await engine.dispatchRaceTasks({ ...race, fallbackProviderIds: [codex.id, mock.id] });
    await vi.waitFor(() => expect(tasks.map(t => store.requireTask(t.id).status)).toEqual(['failed', 'cancelled', 'failed']), wait);
    expect(calls).toHaveLength(4);
    expect(store.requireTask(tasks[0]!.id).providerId).toBe(mock.id);
  }, 50_000);
});
