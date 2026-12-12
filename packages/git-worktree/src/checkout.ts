import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorktreeError, type WorktreeInfo } from '@agentdesk/shared';
import { commonGitDir, git, hasCode, nulFields, withFileLock } from './git.js';

type Checkout = Pick<WorktreeInfo, 'repoPath' | 'path' | 'branch'>;

function hash(id: string): string {
  return createHash('sha256').update(process.platform === 'win32' ? id.toLowerCase() : id).digest('hex').slice(0, 24);
}

export async function withBranchLock<T>({ repoPath, branch }: Checkout, action: () => Promise<T>): Promise<T> {
  return withFileLock(join(await commonGitDir(repoPath), 'agentdesk-branch-' + hash(branch) + '.lock'), action);
}

export async function branchTip(repoPath: string, branch: string): Promise<string> {
  return (await git(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/heads/' + branch], undefined, [1])).trimEnd();
}

export async function listWorktrees(repoPath: string) {
  const output = await git(repoPath, ['worktree', 'list', '--porcelain', '-z']);
  return output.split('\0\0').filter(Boolean).map((record) => {
    const fields = nulFields(record);
    const value = (key: string) => fields.find((line) => line.startsWith(key + ' '))?.slice(key.length + 1);
    return {
      path: resolve(value('worktree')!), head: value('HEAD'), branch: value('branch')?.replace(/^refs\/heads\//, ''),
      detached: fields.includes('detached'), bare: fields.includes('bare'),
      locked: fields.some((line) => /^locked(?: |$)/.test(line)), prunable: fields.some((line) => /^prunable(?: |$)/.test(line)),
    };
  });
}

export async function findCheckout(trees: Awaited<ReturnType<typeof listWorktrees>>, path: string) {
  const exact = trees.find((tree) => relative(tree.path, path) === '');
  if (exact || !existsSync(path)) return exact;
  const canonical = realpathSync.native(path);
  return trees.find((tree) => relative(tree.path, canonical) === '');
}

async function directoryIdentity({ path, repoPath, branch }: Checkout): Promise<string> {
  const dir = await lstat(path, { bigint: true });
  const canonical = realpathSync.native(path);
  const repo = relative(canonical, realpathSync.native(repoPath));
  if (!dir.isDirectory() || canonical === dirname(canonical)
    || !(isAbsolute(repo) || repo === '..' || repo.startsWith('..' + sep))) {
    throw new WorktreeError(path, 'Expected a linked worktree directory');
  }
  return JSON.stringify([canonical, branch, String(dir.dev), String(dir.ino)]);
}

export async function removeCheckout(tree: Checkout, force: boolean, registered = true): Promise<void> {
  const { repoPath, path } = tree;
  const remove = () => git(repoPath, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', path]);
  // Even a missing directory can have a registered worktree. Remove only this entry.
  if (registered && !existsSync(path)) {
    await remove();
    return;
  }
  if (process.platform !== 'win32') {
    if (registered) await remove();
    else if (existsSync(path)) throw new WorktreeError(path, 'Directory is not a registered worktree');
    return;
  }
  const receipt = join(await commonGitDir(repoPath), 'agentdesk-removal-' + hash(resolve(path)) + '.json');
  if (!existsSync(path)) {
    await rm(receipt, { force: true });
    return;
  }
  const identity = await directoryIdentity(tree);
  if (registered) {
    for (let attempt = 0; ; attempt++) {
      try {
        await remove();
        return;
      } catch (error) {
        if (!(error instanceof WorktreeError)
          || !/EBUSY|EPERM|ENOTEMPTY|permission denied|resource busy|directory not empty|access is denied|used by another process|failed to delete .*invalid argument/i.test(error.message)) throw error;
        // Git for Windows can unregister a checkout and delete its .git file before reporting a sharing violation.
        if (!await findCheckout(await listWorktrees(repoPath), path)) {
          if (!existsSync(path)) return;
          await writeFile(receipt, identity, { flag: 'wx', mode: 0o600 });
          break;
        }
        if (attempt === 4) throw error;
        await delay(50 * 2 ** attempt);
      }
    }
  }
  const saved = await readFile(receipt, 'utf8').catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) throw new WorktreeError(path, 'Directory is not a registered worktree');
    throw error;
  });
  if (saved !== await directoryIdentity(tree) || existsSync(join(path, '.git'))) {
    throw new WorktreeError(path, 'The partially removed worktree has been replaced');
  }
  try {
    await rm(path, { recursive: true, maxRetries: 8, retryDelay: 100 });
  } catch (cause) {
    throw new WorktreeError(path, 'Worktree files are still in use. Release them and retry removal.', { cause });
  }
  await rm(receipt);
}
