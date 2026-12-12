import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { WorktreeError } from '@agentdesk/shared';
import { describe, expect, it, vi } from 'vitest';
import { git as runGit } from '../git.js';
import { runHooks } from '../hooks.js';
import { allocateFreePort, resolveWorktreePath, WorktreeManager } from '../index.js';
import { git, gitFixture, temporaryDirectory, write } from './git-fixture.js';

const manager = new WorktreeManager();
const read = (path: string) => readFileSync(path, 'utf8');
const head = (path: string) => git(path, 'rev-parse', 'HEAD').trimEnd();
const status = (path: string) => git(path, 'status', '--porcelain');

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
    const blocks = read(exclude);
    for (const id of ids) expect(blocks.split('# agentdesk:begin ' + id)).toHaveLength(2);
    expect(blocks).toContain(original);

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
