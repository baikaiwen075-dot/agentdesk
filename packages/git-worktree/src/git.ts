import { execFile, type ExecFileException } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inheritedEnvironment, UTF8_PROCESS_ENV, WorktreeError } from '@agentdesk/shared';

const exec = promisify(execFile);

export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export async function git(
  cwd: string, args: string[], env?: NodeJS.ProcessEnv, allowedExitCodes: number[] = [],
): Promise<string> {
  try {
    const { stdout } = await exec('git', args, {
      cwd, shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
      env: { ...inheritedEnvironment(process.env), ...env, ...UTF8_PROCESS_ENV, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  } catch (cause) {
    const error = cause as ExecFileException & { stderr?: string; stdout?: string };
    if (typeof error.code === 'number' && allowedExitCodes.includes(error.code)) return error.stdout ?? '';
    throw new WorktreeError(cwd, error.stderr?.trim() || `Git failed (${error.code ?? 'unknown error'})`, { cause });
  }
}

export async function gitPath(cwd: string, name: string): Promise<string> {
  return resolve(cwd, (await git(cwd, ['rev-parse', '--git-path', name])).replace(/\r?\n$/, ''));
}

export async function commonGitDir(repoPath: string): Promise<string> {
  return resolve(repoPath, (await git(repoPath, ['rev-parse', '--git-common-dir'])).replace(/\r?\n$/, ''));
}

export function nulFields(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

// Linked worktrees and separate daemon processes can operate on the same Git metadata.
export async function withFileLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
      break;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (Date.now() >= deadline) throw new WorktreeError(path, `Git metadata lock is busy: ${path}`);
      await delay(25);
    }
  }
  try {
    return await action();
  } finally {
    await unlink(path);
  }
}
