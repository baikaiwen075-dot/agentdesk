import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished } from 'vitest';

export function temporaryDirectory(): string {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'ad-m1-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return root;
}

export function write(path: string, text: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8', PYTHONUTF8: '1', FORCE_COLOR: '0', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

export function gitFixture() {
  const root = temporaryDirectory();
  const repoPath = join(root, 'repo');
  mkdirSync(repoPath);
  git(repoPath, 'init', '--template=', '-b', 'main');
  git(repoPath, 'config', 'user.name', 'AgentDesk Test');
  git(repoPath, 'config', 'user.email', 'test@example.invalid');
  git(repoPath, 'config', 'commit.gpgsign', 'false');
  git(repoPath, 'config', 'core.hooksPath', join(root, 'no-hooks'));
  git(repoPath, 'config', 'core.autocrlf', 'false');
  git(repoPath, 'config', 'core.excludesFile', join(root, 'empty-global-exclude'));
  write(join(repoPath, 'README.md'), 'base\n');
  write(join(repoPath, '.gitignore'), '# Project excludes\n');
  git(repoPath, 'add', '--', '.');
  git(repoPath, 'commit', '-qm', 'base');
  return { root, repoPath, worktreeRoot: join(root, 'wt') };
}
