import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, relative, resolve, win32 } from 'node:path';
import { WorktreeError } from '@agentdesk/shared';
import { commonGitDir, git, gitPath, hasCode, withFileLock } from './git.js';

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

async function readExcludes(file: string): Promise<string> {
  return readFile(file, 'utf8').catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return '';
    throw error;
  });
}

async function updateExcludes(file: string, markerId: string, paths?: readonly string[]): Promise<void> {
  validateMarker(file, markerId);
  const patterns = paths && [...new Set(paths.map(literalPattern))].sort();
  const begin = '# agentdesk:begin ' + markerId;
  const end = '# agentdesk:end ' + markerId;
  await mkdir(dirname(file), { recursive: true });
  await withFileLock(file + '.agentdesk.lock', async () => {
    const original = await readExcludes(file);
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

async function configureExcludes(path: string, markerId: string, paths?: readonly string[]) {
  validateMarker(path, markerId);
  paths?.forEach(literalPattern);
  const common = await commonGitDir(path);
  const dir = resolve(path, (await git(path, ['rev-parse', '--git-dir'])).trimEnd());
  if (!relative(common, dir)) return updateExcludes(await gitPath(path, 'info/exclude'), markerId, paths);

  // Linked checkouts share info/exclude. Serialize the one-time extension
  // change with worktree creation and keep each override in config.worktree.
  const file = join(dir, 'agentdesk-exclude');
  await withFileLock(join(common, 'agentdesk-worktree.lock'), async () => {
    const enabled = await git(path, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], undefined, [1]);
    if (enabled.trim() !== 'true') {
      if (!paths) return;
      await git(path, ['config', '--local', 'extensions.worktreeConfig', 'true']);
    }
    const key = 'core.excludesFile';
    const current = await git(path, ['config', '--worktree', '--get-all', key], undefined, [1]);
    const installed = current.split(/\r?\n/).includes(file);
    if (!installed) {
      if (!paths) return;
      const configured = await git(path, ['config', '--path', '--get', key], undefined, [1]);
      const configHome = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), '.config');
      const inherited = configured ? configured.replace(/\r?\n$/, '') : join(configHome, 'git', 'ignore');
      const seed = inherited ? await readExcludes(resolve(path, inherited)) : '';
      await writeFile(file, seed, { flag: 'wx', mode: 0o600 });
    }
    try {
      await updateExcludes(file, markerId, paths);
      if (!installed) {
        // Appending lets us restore a previous per-worktree setting verbatim.
        await git(path, ['config', '--worktree', '--add', key, file]);
      } else if (!paths && !/^# agentdesk:begin /m.test(await readExcludes(file))) {
        await git(path, ['config', '--worktree', '--fixed-value', '--unset-all', key, file]);
        await rm(file, { force: true });
      }
    } catch (error) {
      if (!installed) await rm(file, { force: true });
      throw error;
    }
  });
}

export async function registerPrivateExcludes(path: string, paths: readonly string[], markerId: string): Promise<void> {
  await configureExcludes(path, markerId, paths);
  // The generated files and exclude block may be revoked before review. Keep their
  // names (never contents) in worktree-local metadata until Git removes the checkout.
  if (paths.length) {
    const file = await gitPath(path, 'agentdesk-private-paths');
    await writeFile(file, paths.map((name) => name.replaceAll('\\', '/')).join('\0') + '\0', { flag: 'a', mode: 0o600 });
  }
}

export async function unregisterPrivateExcludes(path: string, markerId: string): Promise<void> {
  await configureExcludes(path, markerId);
}
