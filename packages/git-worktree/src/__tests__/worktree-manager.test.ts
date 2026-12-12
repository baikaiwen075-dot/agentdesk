import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { WorktreeError } from '@agentdesk/shared';
import { describe, expect, it, vi } from 'vitest';
import { git as runGit, withFileLock } from '../git.js';
import { runHooks } from '../hooks.js';
import { allocateFreePort, resolveWorktreePath, WorktreeManager } from '../index.js';
import { git, gitFixture, temporaryDirectory, write } from './git-fixture.js';

const manager = new WorktreeManager();
const read = (path: string) => readFileSync(path, 'utf8');
const head = (path: string) => git(path, 'rev-parse', 'HEAD').trimEnd();
const status = (path: string) => git(path, 'status', '--porcelain');

it.runIf(process.platform === 'win32')('uses Node for Electron hook shims without affecting the following native hook', async () => {
  const root = temporaryDirectory();
  write(join(root, 'test.cmd'), '@node "%~dp0\\hook.cjs" %*');
  write(join(root, 'test.ps1'), '& node "$basedir/hook.cjs" $args');
  write(join(root, 'hook.cjs'), 'require("node:fs").appendFileSync("out", process.env.ELECTRON_RUN_AS_NODE ?? "native")');
  Object.defineProperty(process.versions, 'electron', { value: '45.7.0', configurable: true });
  try {
    await runHooks('setup', { setup: [
      { command: 'test.cmd', args: [] }, { command: process.execPath, args: ['hook.cjs'] },
    ], cleanup: [] }, root, { PATH: root, ProgramFiles: root });
    await runHooks('setup', { setup: [{ command: 'test.ps1', args: [] }], cleanup: [] }, root, { PATH: dirname(process.execPath) });
    expect(read(join(root, 'out'))).toBe('1nativenative');
  } finally { Reflect.deleteProperty(process.versions, 'electron'); }
});

describe('project repository registration', () => {
  it('inspects missing paths, plain files, empty folders, unborn branches and existing roots without writing', async () => {
    const root = temporaryDirectory();
    const path = join(root, '项目 & test');
    const missing = { exists: false, isDirectory: false, isRepo: false, hasCommits: false };
    expect(await manager.inspectRepository(path)).toEqual(missing);
    expect(readdirSync(root)).toEqual([]);
    write(join(root, 'file'), 'plain');
    expect(await manager.inspectRepository(join(root, 'file'))).toEqual({ ...missing, exists: true });
    mkdirSync(path);
    expect(await manager.inspectRepository(path)).toEqual({ ...missing, exists: true, isDirectory: true });
    expect(readdirSync(path)).toEqual([]);
    git(path, 'init', '--template=', '-b', 'trunk');
    expect(await manager.inspectRepository(path)).toEqual({
      exists: true, isDirectory: true, isRepo: true, hasCommits: false, currentBranch: 'trunk',
    });
    expect(readdirSync(path)).toEqual(['.git']);
    expect(existsSync(join(path, '.git', 'index'))).toBe(false);
    git(path, 'config', 'user.name', 'Original');
    git(path, 'config', 'user.email', 'original@example.invalid');
    write(join(path, 'README.md'), '自己写的说明\n');
    write(join(path, 'src', 'file.txt'), 'data');
    await manager.initializeRepository(path);
    expect(await manager.inspectRepository(path)).toEqual({
      exists: true, isDirectory: true, isRepo: true, hasCommits: true, currentBranch: 'trunk',
    });
    expect(git(path, 'show', 'HEAD:README.md')).toBe('自己写的说明\n');
    expect(git(path, 'show', 'HEAD:src/file.txt')).toBe('data');
    expect(git(path, 'config', '--local', 'user.name').trim()).toBe('Original');
    expect(git(path, 'config', '--local', 'user.email').trim()).toBe('original@example.invalid');
  }, 20_000);

  it('initializes a missing folder with local identity, branch, README and one commit only', async () => {
    const root = temporaryDirectory();
    const path = join(root, '目录', '新项目');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1').stubEnv('GIT_CONFIG_GLOBAL', join(root, 'no-global-config'));
    try {
      await manager.initializeRepository(path);
      expect(git(path, 'branch', '--show-current').trim()).toBe('main');
      expect(git(path, 'log', '--format=%s').trim()).toBe('chore: initial commit');
      expect(git(path, 'config', '--local', 'user.name').trim()).toBeTruthy();
      expect(git(path, 'config', '--local', 'user.email')).toContain('@');
      expect(read(join(path, 'README.md'))).toBe('# 新项目\n');
      expect(status(path)).toBe('');
      const before = head(path);
      write(join(path, 'README.md'), 'edited');
      await expect(manager.initializeRepository(path, 'other')).rejects.toBeInstanceOf(WorktreeError);
      expect(head(path)).toBe(before);
      expect(read(join(path, 'README.md'))).toBe('edited');
      expect(git(path, 'diff', '--cached')).toBe('');
    } finally { vi.unstubAllEnvs(); }
  }, 20_000);

  it('rejects nested paths, bad input and orphan branches without touching the parent repository', async () => {
    const { root, repoPath } = gitFixture();
    const child = join(repoPath, 'nested');
    for (const path of ['relative', root + '\0', root + '\n', child, join(repoPath, '.git')]) {
      await expect(manager.initializeRepository(path)).rejects.toBeInstanceOf(WorktreeError);
    }
    expect(existsSync(child)).toBe(false);
    mkdirSync(child);
    await expect(manager.initializeRepository(child)).rejects.toBeInstanceOf(WorktreeError);
    expect(readdirSync(child)).toEqual([]);
    expect(status(repoPath)).toBe('');
    git(child, 'init', '--template=', '-b', 'nested');
    await expect(manager.initializeRepository(child)).rejects.toBeInstanceOf(WorktreeError);
    expect(readdirSync(child)).toEqual(['.git']);
    expect(git(repoPath, 'diff', '--cached')).toBe('');
    const fresh = join(root, 'other');
    await expect(manager.initializeRepository(fresh, 'bad..branch')).rejects.toBeInstanceOf(WorktreeError);
    expect(existsSync(fresh)).toBe(false);
    git(repoPath, 'switch', '--orphan', 'other');
    await expect(manager.initializeRepository(repoPath)).rejects.toBeInstanceOf(WorktreeError);
    expect(existsSync(join(repoPath, 'README.md'))).toBe(false);
  }, 20_000);

  it('does not stage private files, respects gitignore and preserves existing content', async () => {
    const path = temporaryDirectory();
    write(join(path, '.env'), 'fixture');
    write(join(path, 'local.sqlite'), 'fixture');
    write(join(path, 'README.md'), 'existing');
    await expect(manager.initializeRepository(path, 'dev')).rejects.toThrow(/private/);
    expect(git(path, 'ls-files')).toBe('');
    write(join(path, 'private.key'), 'fixture');
    await expect(manager.initializeRepository(path, 'dev')).rejects.toThrow('密钥');
    expect(git(path, 'ls-files')).toBe('');
    write(join(path, '.gitignore'), '.env\n*.sqlite\n*.key\n');
    await manager.initializeRepository(path, 'dev');
    expect(git(path, 'ls-files').trim().split(/\r?\n/)).toEqual(['.gitignore', 'README.md']);
    expect(read(join(path, 'README.md'))).toBe('existing');
  }, 20_000);
});

describe('worktree paths and ports', () => {
  it('bounds both components and distinguishes long, unsafe, and case-folding identifiers', () => {
    const root = temporaryDirectory();
    const opts = { repoPath: join(root, 'aux.'), worktreeRoot: root, taskId: '<NUL>?/..\\' + 'x'.repeat(300) };
    const path = resolveWorktreePath(opts);
    expect(dirname(dirname(path))).toBe(root);
    for (const part of [basename(path), basename(dirname(path))]) expect(part).toMatch(/^[a-z0-9-]{1,24}$/);
    expect(resolveWorktreePath(opts)).toBe(path);
    expect(resolveWorktreePath({ ...opts, taskId: opts.taskId + '!' })).not.toBe(path);
    expect(resolveWorktreePath({ ...opts, taskId: opts.taskId.toLowerCase() })).not.toBe(path);
    expect(resolveWorktreePath({ ...opts, repoPath: join(root, 'other', 'aux.') })).not.toBe(path);
    const defaultRoot = dirname(dirname(resolveWorktreePath({ repoPath: root, taskId: 'task' })));
    expect(basename(defaultRoot)).toBe('ad-wt');
    if (process.platform === 'win32') expect(dirname(defaultRoot)).toBe(parse(root).root);
  });

  it('releases the ephemeral IPv4 socket before returning', async () => {
    const port = await allocateFreePort();
    await new Promise<void>((done, fail) => {
      const server = createServer();
      server.once('error', fail).listen(port, '127.0.0.1', () => server.close((error) => error ? fail(error) : done()));
    });
  });
});

describe('real Git worktrees', () => {
  it('removes a missing checkout without pruning an unrelated temporarily offline worktree', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const create = (taskId: string) => manager.createWorktree({ repoPath, worktreeRoot, taskId });
    const { worktree } = await create('missing');
    const { worktree: other } = await create('offline');
    renameSync(other.path, other.path + '-offline');
    renameSync(worktree.path, worktree.path + '-moved');
    await manager.removeWorktree(worktree, { force: true, deleteBranch: true });
    expect((await manager.listWorktrees(repoPath)).map(t => t.branch)).toEqual(['main', other.branch]);
    expect(await manager.branchTip(repoPath, worktree.branch)).toBe('');
  }, 20_000);

  it('reaps the hook and surfaces termination failures that occur before the child closes', async () => {
    const killTree = vi.fn(async () => { throw new Error('stop failed'); });
    await expect(runHooks('setup', {
      setup: [{ command: process.execPath, args: ['-e', 'setTimeout(()=>{},250)'] }], cleanup: [],
    }, temporaryDirectory(), {}, { timeoutMs: 10, killTree })).rejects.toThrow('stop failed');
    expect(killTree).toHaveBeenCalledOnce();
  });

  it('reclaims dead and old corrupt locks and serializes contenders behind a live owner', async () => {
    const file = join(temporaryDirectory(), 'metadata.lock');
    const dead = 2147483647;
    expect(() => process.kill(dead, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    write(file, JSON.stringify({ pid: dead, createdAt: Date.now(), nonce: 'dead' }));
    const start = Date.now();
    await withFileLock(file, async () => {
      expect(Date.now() - start).toBeLessThan(1000);
      expect(JSON.parse(read(file))).toMatchObject({ pid: process.pid, nonce: expect.any(String), createdAt: expect.any(Number) });
    });
    write(file, '');
    utimesSync(file, 1, 1);
    const order: string[] = [];
    await Promise.all([1, 2].map((n) => withFileLock(file, async () => {
      const held = read(file);
      order.push('start' + n);
      await new Promise((done) => setTimeout(done, 60));
      expect(read(file)).toBe(held);
      order.push('end' + n);
    })));
    expect(order).toEqual(['start1', 'end1', 'start2', 'end2']);
    expect(existsSync(file)).toBe(false);
  });

  it('isolates two marker blocks from main and siblings and restores inherited and local ignores', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const opted = join(root, 'user ignore');
    write(opted, '/keep-private\n');
    git(repoPath, 'config', 'core.excludesFile', opted);
    const a = (await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'a' })).worktree.path;
    const b = (await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'b' })).worktree.path;
    const paths = [repoPath, a, b];
    for (const path of paths) {
      write(join(path, 'AGENTS.md'), 'local');
      write(join(path, 'keep-private'), 'ignored');
    }
    const file = join(git(a, 'rev-parse', '--absolute-git-dir').trimEnd(), 'agentdesk-exclude');
    await manager.registerPrivateExcludes(a, ['AGENTS.md'], 'one');
    await manager.registerPrivateExcludes(a, ['.mcp.json'], 'two');
    expect(paths.map(status)).toEqual(['?? AGENTS.md\n', '', '?? AGENTS.md\n']);
    expect(read(file)).toContain('/keep-private');
    await manager.unregisterPrivateExcludes(a, 'two');
    expect(status(a)).toBe('');
    await manager.unregisterPrivateExcludes(a, 'one');
    expect(existsSync(file)).toBe(false);
    expect(status(a)).toBe('?? AGENTS.md\n');
    expect(git(a, 'config', '--get', 'core.excludesFile').trimEnd()).toBe(opted);
    const prior = join(root, 'previous');
    write(prior, '/keep-private');
    git(a, 'config', '--worktree', 'core.excludesFile', prior);
    await manager.registerPrivateExcludes(a, ['AGENTS.md'], 'local');
    expect(status(a)).toBe('');
    await manager.unregisterPrivateExcludes(a, 'local');
    expect(git(a, 'config', '--worktree', '--get-all', 'core.excludesFile').trimEnd()).toBe(prior);
    expect(read(prior)).toBe('/keep-private');
  }, 20_000);

  it('rejects deletion when the branch advances after merge or inside a cleanup hook', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { worktree } = await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'receipt' });
    write(join(worktree.path, 'reviewed'), 'ok');
    await manager.checkpointWorktree(worktree, 'reviewed');
    const expectedCommit = head(worktree.path);
    await manager.mergeWorktree({ repoPath, worktree, targetBranch: 'main', strategy: 'squash',
      expectedSource: expectedCommit, commitMessage: 'squashed' });
    const opts = { deleteBranch: true, expectedCommit };
    await expect(manager.removeWorktree(worktree, { ...opts, hooks: { setup: [], cleanup: [
      { command: 'git', args: ['commit', '--allow-empty', '-qm', 'unmerged'] },
    ] } })).rejects.toThrow(/changed since merge/);
    const extra = head(worktree.path);
    expect(extra).not.toBe(expectedCommit);
    await expect(manager.removeWorktree(worktree, opts)).rejects.toBeInstanceOf(WorktreeError);
    expect(await manager.branchTip(repoPath, worktree.branch)).toBe(extra);
    expect(existsSync(worktree.path)).toBe(true);
  }, 25_000);

  it('times out hanging setup and cleanup hooks without losing an existing checkout', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const opts = { repoPath, worktreeRoot, taskId: 'hang' };
    const hang = { command: process.execPath, args: ['-e', 'setInterval(()=>{},10000)'] };
    await expect(manager.createWorktree({ ...opts, hooks: { setup: [hang], cleanup: [] }, timeoutMs: 150 }))
      .rejects.toThrow(/setup hook failed.*timed out/);
    expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
    const { worktree } = await manager.createWorktree(opts);
    await expect(manager.removeWorktree(worktree, { hooks: { setup: [], cleanup: [hang] }, idleTimeoutMs: 150 }))
      .rejects.toThrow(/cleanup hook failed.*timed out/);
    expect(head(worktree.path)).toBe(worktree.baseCommit);
  }, 20_000);

  it.each(['.mcp.json', 'managed/removed file.json'])('rejects intermediate private history for %s but allows a clean squash', async (name) => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { worktree } = await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'history' });
    const before = head(repoPath);
    const { path } = worktree;
    if (name.startsWith('managed/')) await manager.registerPrivateExcludes(path, [name], 'history');
    write(join(path, name), 'fixture only\n');
    git(path, 'add', '-f', '--', name);
    git(path, 'commit', '-qm', 'temporary file');
    const intermediate = head(path);
    git(path, 'rm', '--', name);
    write(join(path, 'safe.txt'), 'safe\n');
    git(path, 'add', 'safe.txt');
    git(path, 'commit', '-qm', 'safe final tree');
    await manager.unregisterPrivateExcludes(path, 'history');
    const opts = { repoPath, worktree, targetBranch: 'main', commitMessage: 'reviewed' };
    await expect(manager.mergeWorktree({ ...opts, strategy: 'merge' })).rejects.toMatchObject({
      code: 'WORKTREE_ERROR', message: expect.stringMatching(/private.*squash/i),
    });
    expect(head(repoPath)).toBe(before);
    expect(status(repoPath)).toBe('');
    await manager.mergeWorktree({ ...opts, strategy: 'squash' });
    expect(git(repoPath, 'rev-list', 'main')).not.toContain(intermediate);
    expect(git(repoPath, 'log', '--format=', '--name-only', 'main', '--', name)).toBe('');
    expect(read(join(repoPath, 'safe.txt'))).toBe('safe\n');
    expect(status(repoPath)).toBe('');
  }, 30_000);

  it('filters inherited credentials for Git and hooks but accepts explicit overrides', async () => {
    const { repoPath } = gitFixture();
    const key = 'AGENTDESK_SECRET_DEMO';
    const args = ['--config-env=agentdesk.test=' + key, 'config', '--get', 'agentdesk.test'];
    const hook = 'process.exit(process.env.AGENTDESK_SECRET_DEMO === process.argv[1] ? 0 : 1)';
    vi.stubEnv(key, 'inherited');
    try {
      await expect(runGit(repoPath, args)).rejects.toThrow(key);
      expect((await runGit(repoPath, args, { [key]: 'explicit' })).trim()).toBe('explicit');
      for (const values of [[], ['explicit']]) {
        const setup = [{ command: process.execPath, args: ['-e', hook, ...values] }];
        await runHooks('setup', { setup, cleanup: [] }, repoPath, values.length ? { [key]: values[0] } : undefined);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('provisions three tasks concurrently, reviews, merges, rolls back conflicts, and cleans up', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const base = head(repoPath);
    git(repoPath, 'config', 'core.longpaths', 'false');
    const health = await manager.checkGitHealth(repoPath);
    expect(health.isRepo).toBe(true);
    expect(health.gitVersion).toContain('git version');
    expect(health.warnings.length).toBe(process.platform === 'win32' ? 1 : 0);
    expect((await manager.checkGitHealth(root)).isRepo).toBe(false);
    const exclude = resolve(repoPath, git(repoPath, 'rev-parse', '--git-path', 'info/exclude').trimEnd());
    const original = '# User entry\r\n/local cache\r\n';
    write(exclude, original);
    const ids = ['feature', 'conflict', 'integration'];
    const hook = [
      'const fs = require("node:fs"), env = process.env;',
      'fs.writeFileSync(env.LOG, JSON.stringify([env.AGENTDESK_PORT, env.AGENTDESK_TASK_ID,',
      'env.AGENTDESK_WORKTREE_PATH, process.cwd(), env.LANG, env.LC_ALL, env.PYTHONUTF8,',
      'env.FORCE_COLOR, env.NO_COLOR, env.GIT_TERMINAL_PROMPT, process.argv[1]]));',
    ].join(' ');
    const argument = 'literal & (quoted) | 中文';
    const trees = await Promise.all(ids.map((taskId) => manager.createWorktree({
      repoPath, taskId, worktreeRoot, baseBranch: 'main', extraEnv: { LOG: join(root, taskId) },
      hooks: { setup: [
        { command: process.execPath, args: ['-e', hook, argument] },
        { command: process.execPath, args: ['-e', 'require("node:fs").accessSync(process.env.LOG)'] },
      ], cleanup: [] },
    })));
    expect((await manager.listWorktrees(repoPath)).map((tree) => tree.path).sort()).toEqual([repoPath, ...trees.map((t) => t.worktree.path)].sort());
    await Promise.all(trees.map(async ({ worktree, allocatedPort }, i) => {
      expect(worktree.baseCommit).toBe(base);
      expect(allocatedPort).toBeGreaterThan(0);
      expect(JSON.parse(read(join(root, ids[i]!)))).toEqual([
        String(allocatedPort), ids[i], worktree.path, worktree.path, 'en_US.UTF-8', 'C.UTF-8', '1', '0', '1', '0', argument,
      ]);
      const paths = ['managed\\' + ids[i] + '.json', 'space [literal].txt'];
      await manager.registerPrivateExcludes(worktree.path, paths, ids[i]!);
      await manager.registerPrivateExcludes(worktree.path, [...paths, ...paths], ids[i]!);
      write(join(worktree.path, 'managed', ids[i] + '.json'), 'generated');
      write(join(worktree.path, 'space [literal].txt'), 'generated');
      expect(status(worktree.path)).toBe('');
      expect(await manager.getDiff(worktree.path)).toEqual({ isClean: true, patch: '', files: [] });
      expect(read(join(worktree.path, '.gitignore'))).toBe('# Project excludes\n');
    }));
    expect(read(exclude)).toBe(original);
    for (const [i, { worktree }] of trees.entries()) {
      const privateFile = git(worktree.path, 'config', '--worktree', '--get', 'core.excludesFile').trimEnd();
      expect(read(privateFile).match(/^# agentdesk:begin .+$/gm)).toEqual(['# agentdesk:begin ' + ids[i]]);
    }

    const [feature, conflict, integration] = trees.map((item) => item.worktree);
    const path = feature!.path;
    write(join(path, 'README.md'), 'first\nsecond\n');
    write(join(path, 'staged.ts'), 'export const staged = true;\n');
    git(path, 'add', 'staged.ts');
    write(join(path, 'src', '新 file.ts'), 'export const value = 1;\n');
    write(join(path, 'binary.bin'), Buffer.from([0, 2, 35, 255]));
    write(join(path, 'empty.txt'), '');
    const index = git(path, 'ls-files', '--stage', '-z');
    const diff = await manager.getDiff(path);
    expect(git(path, 'ls-files', '--stage', '-z')).toBe(index);
    expect(diff.isClean).toBe(false);
    expect(diff.files).toEqual([
      { path: 'README.md', status: 'M', additions: 2, deletions: 1 },
      { path: 'binary.bin', status: 'A', additions: 0, deletions: 0 },
      { path: 'empty.txt', status: 'A', additions: 0, deletions: 0 },
      { path: 'src/新 file.ts', status: 'A', additions: 1, deletions: 0 },
      { path: 'staged.ts', status: 'A', additions: 1, deletions: 0 },
    ]);
    expect(diff.patch).toContain('+export const value = 1;');
    expect(diff.patch).toContain('GIT binary patch');
    expect(diff.patch).not.toContain('managed/');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'feature files');
    write(join(path, 'README.md'), 'feature complete\n');
    git(path, 'commit', '-qam', 'finish feature');
    const squash = await manager.mergeWorktree({ repoPath, worktree: feature!, targetBranch: 'main', strategy: 'squash', commitMessage: 'reviewed feature' });
    expect(head(repoPath)).toBe(squash);
    expect(git(repoPath, 'log', '-1', '--format=%P %s').trim()).toBe(base + ' reviewed feature');
    expect(read(join(repoPath, 'src', '新 file.ts'))).toContain('value = 1');

    write(join(conflict!.path, 'README.md'), 'other version\n');
    git(conflict!.path, 'commit', '-qam', 'conflicting edit');
    for (const strategy of ['merge', 'squash'] as const) {
      const merge = manager.mergeWorktree({ repoPath, worktree: conflict!, targetBranch: 'main', strategy, commitMessage: 'cannot merge' });
      await expect(merge).rejects.toBeInstanceOf(WorktreeError);
      await expect(merge).rejects.toMatchObject({ code: 'WORKTREE_ERROR', conflictingFiles: ['README.md'] });
      expect(head(repoPath)).toBe(squash);
      expect(status(repoPath)).toBe('');
      expect(read(join(repoPath, 'README.md'))).toBe('feature complete\n');
      for (const file of ['MERGE_HEAD', 'SQUASH_MSG']) expect(existsSync(join(repoPath, '.git', file))).toBe(false);
    }
    write(join(integration!.path, 'independent.txt'), 'ok\n');
    git(integration!.path, 'add', '.');
    git(integration!.path, 'commit', '-qm', 'independent work');
    await manager.mergeWorktree({ repoPath, worktree: integration!, targetBranch: 'main', strategy: 'merge', commitMessage: 'reviewed integration' });
    expect(git(repoPath, 'log', '-1', '--format=%P %s').trim()).toBe(`${squash} ${head(integration!.path)} reviewed integration`);
    for (const [i, { worktree }] of trees.entries()) {
      const log = join(root, 'cleanup-' + i);
      await manager.removeWorktree(worktree, {
        markerId: ids[i], deleteBranch: true, hooks: { setup: [], cleanup: [
          { command: process.execPath, args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],process.cwd())', log] },
        ] },
      });
      expect(read(log)).toBe(worktree.path);
      expect(existsSync(worktree.path)).toBe(false);
      expect(git(repoPath, 'branch', '--list', worktree.branch)).toBe('');
    }
    expect(read(exclude)).toBe(original);
    expect((await manager.listWorktrees(repoPath)).map((item) => item.path)).toEqual([repoPath]);
    expect(status(repoPath)).toBe('');
  }, 60_000);

  it('preserves staged edits cancelled in the working copy and refuses to remove dirty work', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { worktree } = await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'staging' });
    const path = worktree.path;
    await manager.registerPrivateExcludes(path, ['scratch.txt'], 'task');
    write(join(path, 'scratch.txt'), 'generated');
    write(join(path, 'README.md'), 'staged content\n');
    git(path, 'add', 'README.md');
    write(join(path, 'README.md'), 'base\n');
    const diff = await manager.getDiff(path);
    expect(diff.files).toEqual([{ path: 'README.md', status: 'M', additions: 1, deletions: 1 }]);
    expect(diff.patch).toContain('+staged content');
    await expect(manager.removeWorktree(worktree, { markerId: 'task' })).rejects.toBeInstanceOf(WorktreeError);
    expect(git(path, 'show', ':README.md')).toBe('staged content\n');
    expect(status(path)).not.toContain('scratch');
    await manager.unregisterPrivateExcludes(path, 'task');
    await manager.unregisterPrivateExcludes(path, 'task');
    expect(status(path)).toContain('scratch.txt');
    await manager.removeWorktree(worktree, { force: true, deleteBranch: true });
  }, 20_000);

  it('accepts repository and worktree roots reached through directory links', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    mkdirSync(worktreeRoot);
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const alias = join(root, 'repo-alias');
    const shortRoot = join(root, 'short');
    symlinkSync(repoPath, alias, kind);
    symlinkSync(worktreeRoot, shortRoot, kind);
    const opts = { repoPath: alias, worktreeRoot: shortRoot, taskId: 'aliases' };
    const { worktree } = await manager.createWorktree(opts);
    expect(worktree.path).toBe(resolveWorktreePath(opts));
    await manager.removeWorktree(worktree, { deleteBranch: true });
    expect(existsSync(worktree.path)).toBe(false);
    expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
  }, 15_000);

  it('updates only the requested literal patterns and restores an unterminated user exclude file', async () => {
    const { repoPath } = gitFixture();
    const file = resolve(repoPath, git(repoPath, 'rev-parse', '--git-path', 'info/exclude').trimEnd());
    write(file, 'user-pattern');
    await manager.registerPrivateExcludes(repoPath, ['first', 'old.txt'], 'one');
    await manager.registerPrivateExcludes(repoPath, ['second'], 'two');
    await manager.registerPrivateExcludes(repoPath, ['./odd [x].txt', 'folder\\child'], 'one');
    expect(git(repoPath, 'check-ignore', '--', 'odd [x].txt', 'odd x.txt', 'old.txt', 'folder/child', 'second').trimEnd().split(/\r?\n/))
      .toEqual(['odd [x].txt', 'folder/child', 'second']);
    const managed = read(file);
    for (const path of ['../outside', 'x/../outside', 'C:\\outside', '/root', 'one\n*']) {
      await expect(manager.registerPrivateExcludes(repoPath, [path], 'one')).rejects.toThrow(WorktreeError);
    }
    await expect(manager.unregisterPrivateExcludes(repoPath, 'one\n#')).rejects.toThrow(WorktreeError);
    expect(read(file)).toBe(managed);
    await manager.unregisterPrivateExcludes(repoPath, 'one');
    await manager.unregisterPrivateExcludes(repoPath, 'two');
    expect(read(file)).toBe('user-pattern');
  }, 15_000);

  it('removes only the new ref and checkout after Git itself partially fails', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const opts = { repoPath, worktreeRoot, taskId: 'occupied', branchName: 'new-branch' };
    const occupied = join(resolveWorktreePath(opts), 'personal.txt');
    write(occupied, 'preserve this file');
    await expect(manager.createWorktree(opts)).rejects.toThrow(WorktreeError);
    expect(read(occupied)).toBe('preserve this file');
    expect(git(repoPath, 'branch', '--list', opts.branchName)).toBe('');
    const hooks = join(root, 'git-hooks');
    const hook = join(hooks, 'post-checkout');
    write(hook, '#!/bin/sh\nexit 3\n');
    chmodSync(hook, 0o755);
    git(repoPath, 'config', 'core.hooksPath', hooks);
    await expect(manager.createWorktree({ ...opts, taskId: 'post-checkout' })).rejects.toThrow(WorktreeError);
    expect(git(repoPath, 'branch', '--list', opts.branchName)).toBe('');
    expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
    expect(existsSync(resolveWorktreePath({ ...opts, taskId: 'post-checkout' }))).toBe(false);
    git(repoPath, 'branch', opts.branchName);
    await expect(manager.createWorktree(opts)).rejects.toThrow('Branch already exists');
    expect(git(repoPath, 'rev-parse', opts.branchName).trim()).toBe(head(repoPath));
  }, 20_000);

  it('rolls back failed setup, preserves dirty targets, and restores a temporarily switched branch', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const opts = { repoPath, worktreeRoot, taskId: 'retry', branchName: 'feature/retry' };
    await expect(manager.createWorktree({ ...opts, hooks: { setup: [{ command: process.execPath, args: ['-e', 'process.exit(2)'] }], cleanup: [] } }))
      .rejects.toThrow(WorktreeError);
    expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
    const { worktree } = await manager.createWorktree(opts);
    git(repoPath, 'branch', 'release');
    write(join(worktree.path, 'README.md'), 'feature\n');
    git(worktree.path, 'commit', '-qam', 'feature');
    write(join(repoPath, 'README.md'), 'keep staged\n');
    git(repoPath, 'add', 'README.md');
    const merge = { repoPath, worktree, targetBranch: 'release', strategy: 'merge', commitMessage: 'release merge' } as const;
    await expect(manager.mergeWorktree(merge)).rejects.toThrow(WorktreeError);
    expect(git(repoPath, 'show', ':README.md')).toBe('keep staged\n');
    git(repoPath, 'commit', '-qm', 'main change');
    const original = head(repoPath);
    const merged = await manager.mergeWorktree(merge);
    expect(git(repoPath, 'rev-parse', 'release').trimEnd()).toBe(merged);
    expect(git(repoPath, 'branch', '--show-current').trimEnd()).toBe('main');
    expect(head(repoPath)).toBe(original);
    await manager.removeWorktree(worktree, { deleteBranch: true });
  }, 30_000);

  it.runIf(process.platform === 'win32')('runs an npm-style command shim through Node with literal arguments', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const shim = join(root, 'bin with spaces', 'tool.cmd');
    const log = join(root, 'args.json');
    write(shim, '@node "%~dp0tool" %*\r\n');
    write(join(dirname(shim), 'tool'), '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.argv[2], process.argv[3]);');
    const value = 'literal %PATH% & |';
    const { worktree } = await manager.createWorktree({
      repoPath, worktreeRoot, taskId: 'shim', hooks: { setup: [{ command: shim, args: [log, value] }], cleanup: [] },
    });
    expect(read(log)).toBe(value);
    await manager.removeWorktree(worktree, { deleteBranch: true });
  }, 15_000);

  it.runIf(process.platform === 'win32')('finishes removal after a real Windows file-sharing lock is released', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const { worktree } = await manager.createWorktree({ repoPath, worktreeRoot, taskId: 'locked' });
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      '$f = [IO.File]::OpenRead($env:AGENTDESK_TEST_FILE)',
      '[Console]::WriteLine("locked")',
      'Start-Sleep -Milliseconds 1200',
      '$f.Dispose()',
    ].join('; ')], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AGENTDESK_TEST_FILE: join(worktree.path, 'README.md'), PYTHONUTF8: '1', NO_COLOR: '1', FORCE_COLOR: '0', LANG: 'en_US.UTF-8' },
    });
    const closed = once(holder, 'close');
    try {
      const ready = await Promise.race([once(holder.stdout, 'data'), closed]);
      expect(String(ready[0]).trim()).toBe('locked');
      await manager.removeWorktree(worktree, { deleteBranch: true });
      expect(existsSync(worktree.path)).toBe(false);
      expect(await manager.listWorktrees(repoPath)).toHaveLength(1);
    } finally {
      await closed;
    }
  }, 20_000);
});
