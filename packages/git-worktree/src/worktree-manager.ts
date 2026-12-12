import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { DEFAULT_WORKTREE_ROOT_NAME, WorktreeError, type WorktreeHookConfig, type WorktreeInfo } from '@agentdesk/shared';
import { branchTip, findCheckout, listWorktrees, removeCheckout, withBranchLock } from './checkout.js';
import { getDiff } from './diff.js';
import { registerPrivateExcludes, unregisterPrivateExcludes, updateExcludes, validateMarker } from './excludes.js';
import { commonGitDir, git, gitPath, nulFields, withFileLock } from './git.js';
import { runHooks } from './hooks.js';

interface WorktreePathOptions {
  repoPath: string;
  taskId: string;
  worktreeRoot?: string;
}

function shortSegment(label: string, identity: string): string {
  const prefix = label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 12).replace(/^-|-$/g, '');
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 10);
  return (prefix || 'wt') + '-' + hash;
}

export function resolveWorktreePath({ repoPath, taskId, worktreeRoot }: WorktreePathOptions): string {
  if (!taskId.trim()) throw new WorktreeError(repoPath, 'Expected a task ID');
  const repo = resolve(repoPath);
  const windows = process.platform === 'win32';
  const root = worktreeRoot ?? join(windows ? parse(repo).root : tmpdir(), DEFAULT_WORKTREE_ROOT_NAME);
  const path = resolve(root, shortSegment(basename(repo), windows ? repo.toLowerCase() : repo), shortSegment(taskId, taskId));
  if (windows && path.length >= 248) throw new WorktreeError(path, 'Choose a shorter worktree root');
  return path;
}

export function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address === 'object') resolvePort(address.port);
        else reject(new Error('Could not allocate a loopback port'));
      });
    });
  });
}

async function ensureMergeReady(path: string): Promise<void> {
  const gitDir = (await git(path, ['rev-parse', '--absolute-git-dir'])).trimEnd();
  const state = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];
  if (state.some((item) => existsSync(join(gitDir, item))) || await git(path, ['status', '--porcelain', '-z', '--untracked-files=normal'])) {
    throw new WorktreeError(path, 'Merge requires a clean target checkout without a Git operation in progress');
  }
}

interface MergeOptions {
  repoPath: string;
  worktree: WorktreeInfo;
  targetBranch: string;
  strategy: 'squash' | 'merge';
  commitMessage: string;
}

async function mergeIntoCheckout(path: string, { worktree, strategy, commitMessage }: MergeOptions): Promise<string> {
  const head = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
  const mergeHead = await gitPath(path, 'MERGE_HEAD');
  try {
    await git(path, ['merge', ...(strategy === 'squash' ? ['--squash', '--ff'] : ['--no-ff']),
      '--no-commit', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/' + worktree.branch]);
    if (existsSync(mergeHead) || await git(path, ['diff', '--cached', '--name-only', '-z'])) {
      await git(path, ['commit', '-m', commitMessage]);
    } else if (strategy === 'squash' && existsSync(await gitPath(path, 'SQUASH_MSG'))) {
      await git(path, ['reset', '--merge', head]);
    }
  } catch (cause) {
    const conflictingFiles = nulFields(await git(path, ['diff', '--name-only', '--diff-filter=U', '-z']));
    try {
      if (existsSync(mergeHead)) await git(path, ['merge', '--abort']);
      // Squash does not create MERGE_HEAD, even when it leaves an unmerged index.
      else if (strategy === 'squash') await git(path, ['reset', '--merge', head]);
    } catch (rollback) {
      throw new WorktreeError(path, 'Git merge rollback failed', { cause: new AggregateError([cause, rollback]), conflictingFiles });
    }
    if (conflictingFiles.length) throw new WorktreeError(path, 'Merge conflicts: ' + conflictingFiles.join(', '), { cause, conflictingFiles });
    throw cause;
  }
  return (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
}

function canonical(path: string): string {
  return realpathSync.native(path);
}

export class WorktreeManager {
  readonly registerPrivateExcludes = registerPrivateExcludes;
  readonly unregisterPrivateExcludes = unregisterPrivateExcludes;
  readonly getDiff = getDiff;
  readonly listWorktrees = listWorktrees;

  // Worktree-local refs survive daemon restarts and disappear with the checkout.
  async markTaskBase(path: string): Promise<string> {
    const base = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
    await git(path, ['update-ref', 'refs/worktree/agentdesk-base', base]);
    return base;
  }

  async taskBase(path: string): Promise<string> {
    return (await git(path, ['rev-parse', '--verify', 'refs/worktree/agentdesk-base'])).trimEnd();
  }

  async checkpointWorktree(worktree: WorktreeInfo, message: string): Promise<void> {
    const { path, branch, baseCommit } = worktree;
    await withBranchLock(worktree, async () => {
      if ((await git(path, ['branch', '--show-current'])).trimEnd() !== branch) {
        throw new WorktreeError(path, 'Worktree branch has changed');
      }
      await getDiff(path, baseCommit);
      const status = nulFields(await git(path, ['status', '--porcelain', '-z', '--no-renames']));
      if (!status.length) return;
      if (status.some((item) => !item.startsWith('??') && item[0] !== ' ' && item[1] !== ' ')) {
        throw new WorktreeError(path, 'Resolve overlapping staged and unstaged changes before merging');
      }
      await git(path, ['add', '--all', '--', '.']);
      if (await git(path, ['diff', '--cached', '--name-only', '-z'])) {
        await git(path, ['commit', '-m', message]);
      }
      await ensureMergeReady(path);
    });
  }

  async checkGitHealth(repoPath: string) {
    const gitVersion = (await git(repoPath, ['--version'])).trimEnd();
    const isRepo = (await git(repoPath, ['rev-parse', '--is-inside-work-tree'], undefined, [128])).trimEnd() === 'true';
    const warnings: string[] = [];
    if (process.platform === 'win32' && isRepo
      && (await git(repoPath, ['config', '--get', 'core.longpaths'], undefined, [1])).trim().toLowerCase() !== 'true') {
      warnings.push('Enable core.longpaths for long Windows paths');
    }
    return { gitVersion, isRepo, warnings };
  }

  async createWorktree(opts: WorktreePathOptions & {
    baseBranch?: string; branchName?: string; hooks?: WorktreeHookConfig; extraEnv?: Record<string, string>;
  }): Promise<{ worktree: WorktreeInfo; allocatedPort: number }> {
    const repoPath = canonical(opts.repoPath);
    const path = resolveWorktreePath(opts);
    const branch = opts.branchName ?? 'agentdesk/' + basename(path);
    const checkout = { path, repoPath, branch };
    await mkdir(dirname(path), { recursive: true });
    return withBranchLock(checkout, async () => {
      if (await branchTip(repoPath, branch)) throw new WorktreeError(path, 'Branch already exists: ' + branch);
      try {
        await withFileLock(join(await commonGitDir(repoPath), 'agentdesk-worktree.lock'), async () => {
          await git(repoPath, ['worktree', 'add', '-b', branch, '--', path, opts.baseBranch ?? 'HEAD']);
        });
        const baseCommit = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
        const allocatedPort = await allocateFreePort();
        await runHooks('setup', opts.hooks, path, {
          AGENTDESK_PORT: String(allocatedPort), AGENTDESK_TASK_ID: opts.taskId, ...opts.extraEnv,
        });
        return { worktree: { ...checkout, baseCommit }, allocatedPort };
      } catch (cause) {
        if (cause instanceof WorktreeError && /a branch named .* already exists/i.test(cause.message)) throw cause;
        try {
          // worktree add -b can create the ref even if checkout or Git's post-checkout hook fails.
          const trees = await listWorktrees(repoPath);
          const attached = trees.find((tree) => tree.branch === branch);
          if (!attached || attached === await findCheckout(trees, path)) {
            if (attached) await removeCheckout(checkout, true);
            if (await branchTip(repoPath, branch)) await git(repoPath, ['branch', '-D', '--', branch]);
          }
        } catch (rollback) {
          throw new WorktreeError(path, 'Worktree setup rollback failed', { cause: new AggregateError([cause, rollback]) });
        }
        throw cause;
      }
    });
  }

  async mergeWorktree(opts: MergeOptions): Promise<string> {
    const { repoPath, targetBranch, worktree } = opts;
    if (targetBranch === worktree.branch) throw new WorktreeError(repoPath, 'Source and target branches must differ');
    for (const branch of [targetBranch, worktree.branch]) {
      await git(repoPath, ['show-ref', '--verify', '--', 'refs/heads/' + branch]);
    }
    return withFileLock(join(await commonGitDir(repoPath), 'agentdesk-merge.lock'), async () => {
      const checkout = (await this.listWorktrees(repoPath)).find((tree) => tree.branch === targetBranch);
      const path = checkout?.path ?? repoPath;
      await ensureMergeReady(path);
      if (checkout) return mergeIntoCheckout(path, opts);
      const original = (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, [1])).trimEnd();
      const head = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
      try {
        await git(path, ['switch', '--no-guess', '--no-overwrite-ignore', '--', targetBranch]);
        return await mergeIntoCheckout(path, opts);
      } finally {
        const current = (await git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, [1])).trimEnd();
        if (current === targetBranch) {
          await git(path, ['switch', '--no-overwrite-ignore', ...(original ? ['--no-guess', '--', original] : ['--detach', head])]);
        }
      }
    });
  }

  async removeWorktree(worktree: WorktreeInfo, opts: {
    hooks?: WorktreeHookConfig; markerId?: string; deleteBranch?: boolean; force?: boolean;
  } = {}): Promise<void> {
    const { repoPath, path, branch } = worktree;
    if (opts.markerId !== undefined) validateMarker(path, opts.markerId);
    await withBranchLock(worktree, async () => {
      const trees = await listWorktrees(repoPath);
      const checkout = await findCheckout(trees, path);
      if (checkout && checkout === trees[0]) throw new WorktreeError(path, 'Cannot remove the primary checkout');
      if (checkout && checkout.branch !== branch) throw new WorktreeError(path, 'Worktree branch has changed');
      const present = checkout !== undefined && existsSync(path);
      const exclude = opts.markerId !== undefined && await gitPath(present ? path : repoPath, 'info/exclude');
      if (present) await runHooks('cleanup', opts.hooks, path);
      await removeCheckout(worktree, opts.force ?? false, present);
      // Keep generated files ignored until Git has checked for user changes and removed the tree.
      if (exclude) await updateExcludes(exclude, opts.markerId!);
      await git(repoPath, ['worktree', 'prune']);
      if (opts.deleteBranch && await branchTip(repoPath, branch)) await git(repoPath, ['branch', '-D', '--', branch]);
    });
  }
}
