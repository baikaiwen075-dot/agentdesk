import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { PermissionRequest } from '@agentdesk/shared';
import { gitFixture, temporaryDirectory, write } from '../../../git-worktree/src/__tests__/git-fixture.js';
import { AgentDeskOrchestrator, AgentDeskStore } from '../index.js';
import { mock, reviewer, subtask } from './fixtures.js';

const link = (source: string, target: string) => symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
const wait = { timeout: 15_000, interval: 40 };
type Call = {
  path: string; provider: string; prompt: string; taskId: string;
  ask: (action: PermissionRequest['action'], path: string, additionalPaths?: string[]) => Promise<string>;
};

async function setup(turn: (call: Call) => Promise<string | void>, git = false) {
  const fixture = git ? gitFixture() : undefined;
  const root = fixture?.root ?? temporaryDirectory();
  const repoPath = join(root, 'repo');
  const worktreeRoot = join(root, 'wt');
  const store = new AgentDeskStore();
  const engine = new AgentDeskOrchestrator({
    store, runtimeDir: join(root, 'runtime'), providers: [mock, { ...mock, id: 'second' }, reviewer],
    schedulerIntervalMs: 0, approvalTimeoutMs: 1000,
    adapterFactory(manifest, options) {
      let taskId: string;
      let path: string;
      return {
        manifest, probe: async () => ({ available: true }),
        async startSession(input) {
          taskId = input.taskId;
          path = input.worktree.path;
          return randomUUID();
        },
        async *prompt(sessionId, prompt) {
          const identity = { sessionId, taskId, timestamp: new Date().toISOString() };
          const ask: Call['ask'] = async (action, targetPath, additionalPaths) => (await options.onPermissionRequest!({
            ...identity, id: randomUUID(), action, risk: 'low', targetPath, additionalPaths, description: 'tool',
          }, options.signal!)).decision;
          const text = await turn({ provider: manifest.id, path, prompt, taskId, ask });
          if (text) yield { ...identity, kind: 'message', text };
          yield { ...identity, kind: 'status', status: 'completed' };
        },
        decidePermission: async () => {}, cancel: async () => {}, closeSession: async () => {},
      };
    },
  });
  onTestFinished(async () => { await engine.close(); store.close(); });
  write(join(repoPath, 'course-notes.md'), '原始讲义');
  const project = await engine.registerProject({
    name: '学习', repoPath, worktreeRoot, defaultBranch: 'main', dataPolicy: 'private',
    workspaceMode: git ? undefined : 'folder_artifacts',
  });
  const input = { projectId: project.id, providerId: 'mock', title: '复习 / Java', prompt: '复习' };
  const ready = (id: string) => vi.waitUntil(() => {
    const t = store.requireTask(id);
    if (t.status === 'failed') throw new Error(JSON.stringify(store.listTaskEvents(id)));
    return t.status === 'completed' || (t.status === 'reviewing' && engine.canPromptTask(id)) ? t : undefined;
  }, wait);
  return { engine, store, project, repoPath, root, input, ready };
}

it('honors memory switches for tasks, schedules and plans and isolates indexing failures', async () => {
  const prompts: string[] = [];
  const { engine, store, input, ready } = await setup(async ({ path, prompt }) => {
    prompts.push(prompt);
    write(join(path, 'notes.md'), '新笔记');
    return '整理了复习笔记';
  });
  const { projectId } = input;
  const pin = engine.createMemory({ projectId, title: '固定', content: '已有笔记', pinned: true });
  engine.updateProject(projectId, { memoryEnabled: false });
  await ready((await engine.dispatchSingleTask({ ...input, useMemory: true })).id);
  engine.updateProject(projectId, { memoryEnabled: true });
  const schedule = engine.createSchedule({ projectId, providerId: input.providerId, prompt: input.prompt, useMemory: false, kind: 'task', name: '每日笔记',
    taskTitle: input.title, cronExpr: '0 12 * * *', enabled: false });
  const result = await engine.runScheduleNow(schedule.id);
  expect((await ready(result.lastTaskId!)).useMemory).toBe(false);
  const plan = engine.createPlan({ projectId, objective: '准备', subtasks: [subtask('a')] });
  const [task] = await engine.dispatchPlan(plan.id, { useMemory: false });
  expect((await ready(task!.id)).useMemory).toBe(false);
  expect(prompts).toEqual([input.prompt, input.prompt, 'a']);
  expect(store.requireMemory(pin.id).recallCount).toBe(0);
  const broken = vi.spyOn(store, 'createMemory').mockImplementationOnce(() => { throw new Error('index error'); });
  try {
    const completed = await ready((await engine.dispatchSingleTask(input)).id);
    expect(completed.status).toBe('completed');
    expect(prompts.at(-1)).toContain('已有笔记');
    expect(store.listTaskEvents(completed.id).some(({ event }) =>
      event.kind === 'diagnostic' && event.message.includes('长期记忆索引失败'))).toBe(true);
  } finally { broken.mockRestore(); }
});

it('creates new folders without Git and rejects files and nested workspace roots', async () => {
  const { engine, root, project, repoPath } = await setup(async () => {});
  const input = { ...project, id: undefined, repoPath: join(root, 'new') };
  await engine.registerProject(input, true);
  expect(readdirSync(input.repoPath)).toEqual([]);
  await expect(engine.registerProject({ ...input, repoPath: join(repoPath, 'course-notes.md') })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  const nested = await engine.registerProject({ ...input, worktreeRoot: input.repoPath });
  const { id } = await engine.dispatchSingleTask({ projectId: nested.id, title: 'test', prompt: 'test', providerId: 'mock' });
  await vi.waitUntil(() => engine.store.requireTask(id).status === 'failed', wait);
  expect(readdirSync(input.repoPath)).toEqual([]);
});

it('guards references, hides projections, verifies, auto-archives and leaves both inputs and archives intact', async () => {
  let run = '';
  const { engine, store, input, ready, repoPath } = await setup(async ({ path, taskId, ask }) => {
    run = path;
    expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toContain('references/');
    const ref = 'references/course-notes.md';
    expect(await ask('read_file', ref)).toBe('allow');
    expect(readFileSync(join(path, ref), 'utf8')).toBe('原始讲义');
    expect(await ask('write_file', ref)).toBe('deny');
    expect(await ask('delete_file', 'references')).toBe('deny');
    expect(await ask('write_file', join(repoPath, 'course-notes.md'))).toBe('deny');
    expect(await ask('write_file', 'study-guide.md', ['references\\new.txt'])).toBe('deny');
    expect(await ask('read_file', 'references/outputs/old.md')).toBe('deny');
    link(repoPath, join(path, 'alias'));
    expect(await ask('write_file', 'alias/new.md')).toBe('deny');
    write(join(path, 'study-guide.md'), '# 栈\r\n后进先出\n');
    write(join(path, 'quiz.html'), '<p>Quiz</p>');
    write(join(path, '.env'), 'private');
    const files = await engine.listTaskArtifacts(taskId);
    expect(files.files.map(f => f.path)).toEqual(['quiz.html', 'study-guide.md']);
    expect((await engine.getTaskDiff(taskId)).patch).not.toContain('references/');
    expect(readFileSync(join(path, ref), 'utf8')).toBe('原始讲义');
    await expect(engine.readTaskArtifact(taskId, 'alias/course-notes.md')).rejects.toThrow();
  });
  write(join(repoPath, 'outputs', 'old.md'), 'old');
  const { id } = await engine.dispatchSingleTask({
    ...input, writeScope: ['study-guide.md', 'references'], verifyCommand: [process.execPath, '-e', 'require("fs").accessSync("quiz.html")'],
  });
  const task = await ready(id);
  expect(task).toMatchObject({ status: 'completed', verificationStatus: 'passed', mergedTargetCommit: expect.stringMatching(/^archived:\d{8}-/) });
  expect(store.findAutoMemoryByTask(id)).toMatchObject({
    kind: 'artifact_summary', source: 'auto_task', content: expect.stringContaining(task.mergedTargetCommit!),
  });
  expect(store.findAutoMemoryByTask(id)?.content).toContain('study-guide.md');
  expect(store.listApprovals(id)[0]?.request.risk).toBe('low');
  await vi.waitUntil(() => !existsSync(run), wait);
  const { files, archivedDir } = await engine.listTaskArtifacts(id);
  expect(archivedDir).toBe(join(repoPath, 'outputs', task.mergedTargetCommit!.slice(9)));
  expect(files.map(f => f.kind)).toEqual(['html', 'markdown']);
  expect(readdirSync(archivedDir!)).toHaveLength(2);
  expect((await engine.readTaskArtifact(id, 'study-guide.md')).content).toContain('后进先出');
  expect((await engine.getTaskDiff(id)).patch).toContain('@@ -0,0 +1,2 @@\n+# 栈\n+后进先出\n');
  for (const path of ['../course-notes.md', '..\\x', '/file', 'C:/file', '.git/config', 'references/course-notes.md']) {
    await expect(engine.readTaskArtifact(id, path)).rejects.toThrow();
  }
  await engine.deleteTask(id, { cleanupWorktree: true });
  expect(readFileSync(join(repoPath, 'course-notes.md'), 'utf8')).toBe('原始讲义');
  expect(readFileSync(join(archivedDir!, 'quiz.html'), 'utf8')).toContain('Quiz');
  expect(existsSync(join(repoPath, '.git'))).toBe(false);
}, 20_000);

it('runs review loops and in-place revisions in two isolated contestants and archives only the winner', async () => {
  const { engine, store, repoPath, input, ready } = await setup(async ({ path, provider, prompt }) => {
    if (provider === reviewer.id) {
      expect(prompt).toContain('diff --git a/pelican.html b/pelican.html');
      return prompt.includes('+draft') ? '[VERDICT: NEEDS_FIX]' : '[VERDICT: PASS]';
    }
    const file = join(path, 'pelican.html');
    write(file, prompt === '润色' ? 'final' : existsSync(file) ? provider : 'draft');
  });
  const { raceId, tasks } = await engine.dispatchRaceTasks({
    projectId: input.projectId, title: input.title, prompt: input.prompt, providerIds: ['mock', 'second'],
    autoReviewProviderId: reviewer.id, autoReviewLoop: true,
  });
  const [a, b] = await Promise.all(tasks.map(t => ready(t.id)));
  expect(a!.worktreePath).not.toBe(b!.worktreePath);
  for (const t of [a!, b!]) {
    expect(t).toMatchObject({ status: 'reviewing', autoReviewRound: 1, reviewSummary: '[VERDICT: PASS]' });
    expect((await engine.readTaskArtifact(t.id, 'pelican.html')).content).toBe(t.providerId);
    expect(existsSync(join(t.worktreePath!, 'references'))).toBe(false);
  }
  expect(existsSync(join(repoPath, 'outputs'))).toBe(false);
  expect(engine.sendFollowUpPrompt(a!.id, '润色').mode).toBe('revise');
  await ready(a!.id);
  const result = await engine.adoptRaceWinner(raceId, { strategy: 'squash', winnerTaskId: a!.id, cleanupLosers: true });
  expect(result.cleanedTaskIds).toEqual([b!.id]);
  expect(result.task.status).toBe('completed');
  expect(readdirSync(join(repoPath, 'outputs'))).toHaveLength(1);
  expect((await engine.readTaskArtifact(a!.id, 'pelican.html')).content).toBe('final');
  expect(store.getTask(b!.id)).toBeUndefined();
  expect(existsSync(b!.worktreePath!)).toBe(false);
  expect(readFileSync(join(repoPath, 'course-notes.md'), 'utf8')).toBe('原始讲义');
});

it('copies parent artifacts, limits UTF-8 previews and detects binary files', async () => {
  const { engine, input, ready } = await setup(async ({ path, prompt }) => {
    if (prompt === 'a') return write(join(path, 'notes', 'a.md'), '讲义');
    expect(readFileSync(join(path, 'notes', 'a.md'), 'utf8')).toBe('讲义');
    write(join(path, 'quiz.htm'), '测'.repeat(180000));
    write(join(path, 'fake.svg'), Buffer.from([65, 0, 66]));
  });
  const plan = engine.createPlan({ projectId: input.projectId, objective: '练习', subtasks: [subtask('a'), subtask('b', [], ['a'])] });
  const [, child] = await engine.dispatchPlan(plan.id);
  const done = await ready(child!.id);
  const file = await engine.readTaskArtifact(done.id, 'quiz.htm');
  expect(file).toMatchObject({ truncated: true, sizeBytes: 540000, kind: 'html' });
  expect(file.content).toBe('测'.repeat(Math.floor(524288 / 3)));
  expect((await engine.readTaskArtifact(done.id, 'fake.svg')).kind).toBe('other');
  const chunks = await Promise.all([0, 524288].map(offset => engine.downloadTaskArtifact(done.id, 'quiz.htm', offset)));
  expect(Buffer.concat(chunks.map(part => Buffer.from(part.base64, 'base64'))).toString('utf8')).toBe('测'.repeat(180000));
});

it('keeps verified parent files across a diamond without duplicating old outputs', async () => {
  const { engine, input, ready } = await setup(async ({ path, prompt }) => {
    write(join(path, prompt + '.md'), prompt);
  });
  const plan = engine.createPlan({ projectId: input.projectId, objective: '组合', subtasks: [
    subtask('a'), subtask('b', ['b.md'], ['a']), subtask('c', ['c.md'], ['a']), subtask('d', ['d.md'], ['b', 'c']),
  ] });
  const tasks = await engine.dispatchPlan(plan.id);
  const child = await ready(tasks[3]!.id);
  expect((await engine.listTaskArtifacts(child.id)).files.map(f => f.path)).toEqual(['a.md', 'b.md', 'c.md', 'd.md']);
});

it('does not archive failed verification or missing deliverables', async () => {
  const { engine, store, input, repoPath } = await setup(async ({ path, prompt }) => {
    if (prompt !== 'empty') write(join(path, 'draft.md'), 'draft');
  });
  const failed = await engine.dispatchSingleTask({ ...input, verifyCommand: [process.execPath, '-e', 'process.exit(1)'] });
  const empty = await engine.dispatchSingleTask({ ...input, prompt: 'empty' });
  await vi.waitUntil(() => [failed, empty].every(t => store.requireTask(t.id).status === 'failed'), wait);
  expect(store.requireTask(failed.id).verificationStatus).toBe('failed');
  expect(existsSync(join(repoPath, 'outputs'))).toBe(false);
});

it('holds reviewed deliverables for adoption and records the output path and note', async () => {
  const { engine, input, store, ready, repoPath } = await setup(async ({ provider, path }) => {
    if (provider === reviewer.id) return '[VERDICT: PASS]';
    write(join(path, 'answer.json'), '{"ok":true}');
  });
  const { id } = await engine.dispatchSingleTask({ ...input, autoReviewProviderId: reviewer.id });
  expect((await ready(id)).status).toBe('reviewing');
  expect(existsSync(join(repoPath, 'outputs'))).toBe(false);
  const result = await engine.mergeTask(id, { strategy: 'merge', commitMessage: '人工采纳' });
  expect(result.task.status).toBe('completed');
  expect(result.commit).toMatch(/^archived:/);
  expect((await engine.readTaskArtifact(id, 'answer.json')).kind).toBe('json');
  expect(store.listTaskEvents(id).some(({ event }) => event.kind === 'diagnostic'
    && event.message.includes(result.task.worktreePath!) && event.message.includes('人工采纳'))).toBe(true);
});

it('refuses archive junctions, and deleting a failed sandbox never follows a remounted link', async () => {
  const { engine, repoPath, input, store } = await setup(async ({ path }) => {
    writeFileSync(join(path, 'a.md'), 'draft');
  });
  link(repoPath, join(repoPath, 'outputs'));
  const { id } = await engine.dispatchSingleTask(input);
  await vi.waitUntil(() => store.requireTask(id).status === 'failed', wait);
  const run = store.requireTask(id).worktreePath!;
  link(repoPath, join(run, 'references'));
  await engine.deleteTask(id, { cleanupWorktree: true });
  expect(existsSync(run)).toBe(false);
  expect(readFileSync(join(repoPath, 'course-notes.md'), 'utf8')).toBe('原始讲义');
});

it('previews changed Git files without exposing unchanged files', async () => {
  const { engine, input, ready } = await setup(async ({ path }) => {
    write(join(path, 'pelican-bike.html'), 'hello');
  }, true);
  const { id } = await engine.dispatchSingleTask(input);
  await ready(id);
  expect((await engine.listTaskArtifacts(id)).files.map(f => f.path)).toEqual(['pelican-bike.html']);
  expect((await engine.readTaskArtifact(id, 'pelican-bike.html')).content).toBe('hello');
  await expect(engine.readTaskArtifact(id, 'README.md')).rejects.toThrow();
}, 20_000);
