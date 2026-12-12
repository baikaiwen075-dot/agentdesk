import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, posix, win32 } from 'node:path';
import { WorktreeError } from '@agentdesk/shared';
import { gitPath, hasCode, withFileLock } from './git.js';

function literalPattern(input: string): string {
  const path = input.replaceAll('\\', '/');
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (!parts.length || posix.isAbsolute(path) || win32.parse(path).root || /[:\x00-\x1f]/.test(path)
    || parts.some((part) => part === '..' || part.toLowerCase() === '.git')) {
    throw new WorktreeError(input, 'Expected a path relative to the worktree');
  }
  // Anchor at the root, escape Git wildcards, and match a directory junction or symlink itself.
  return '/' + parts.join('/').replace(/[[\]*? ]/g, '\\$&');
}

export function validateMarker(file: string, markerId: string): void {
  if (!markerId.trim() || /[\x00-\x1f\x7f]/.test(markerId)) throw new WorktreeError(file, 'Invalid exclude marker ID');
}

export async function updateExcludes(file: string, markerId: string, paths?: readonly string[]): Promise<void> {
  validateMarker(file, markerId);
  const patterns = paths && [...new Set(paths.map(literalPattern))].sort();
  const begin = '# agentdesk:begin ' + markerId;
  const end = '# agentdesk:end ' + markerId;
  await mkdir(dirname(file), { recursive: true });
  await withFileLock(file + '.agentdesk.lock', async () => {
    const original = await readFile(file, 'utf8').catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return '';
      throw error;
    });
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const lines: string[] = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const content = lines.map((line) => line.replace(/\r?\n$/, ''));
    const first = content.indexOf(begin);
    const last = content.indexOf(end);
    const nested = first >= 0 && content.slice(first + 1, last).some((line) => /^# agentdesk:(begin|end) /.test(line));
    if ((first < 0) !== (last < 0) || last < first || content.lastIndexOf(begin) !== first
      || content.lastIndexOf(end) !== last || nested) {
      throw new WorktreeError(file, `Malformed exclude block for ${markerId}`);
    }
    const block = patterns ? [begin, ...patterns, end].join(eol) : '';
    if (first >= 0) {
      const ending = lines[last]!.match(/\r?\n$/)?.[0] ?? '';
      lines.splice(first, last - first + 1, block ? block + ending : '');
      if (!block && !ending && first > 0) lines[first - 1] = lines[first - 1]!.replace(/\r?\n$/, '');
    } else if (block) {
      if (original && !original.endsWith('\n')) lines.push(eol);
      lines.push(original && !original.endsWith('\n') ? block : block + eol);
    }
    const next = lines.join('');
    if (next === original) return;
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, next, { flag: 'wx' });
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  });
}

export async function registerPrivateExcludes(path: string, paths: readonly string[], markerId: string): Promise<void> {
  await updateExcludes(await gitPath(path, 'info/exclude'), markerId, paths);
  // The generated files and exclude block may be revoked before review. Keep their
  // names (never contents) in worktree-local metadata until Git removes the checkout.
  if (paths.length) {
    const file = await gitPath(path, 'agentdesk-private-paths');
    await writeFile(file, paths.map((name) => name.replaceAll('\\', '/')).join('\0') + '\0', { flag: 'a', mode: 0o600 });
  }
}

export async function unregisterPrivateExcludes(path: string, markerId: string): Promise<void> {
  await updateExcludes(await gitPath(path, 'info/exclude'), markerId);
}
