import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { AgentDeskError, DEFAULT_WORKTREE_ROOT_NAME, WorktreeError, type WorktreeHookConfig, type WorktreeInfo } from '@agentdesk/shared';
import { branchTip, findCheckout, listWorktrees, removeCheckout, withBranchLock } from './checkout.js';
import { checkTaskFiles, getDiff, hasUnmergedBase, mergeTree } from './diff.js';
import { registerPrivateExcludes, unregisterPrivateExcludes, validateMarker } from './excludes.js';
import { commonGitDir, git, gitPath, nulFields, withFileLock } from './git.js';
import { runHooks, type HookOptions } from './hooks.js';
import { initializeRepository, inspectRepository } from './repository.js';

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
  expectedSource?: string;
  hasDependencies?: boolean;
}

async function mergeIntoCheckout(path: string, opts: MergeOptions): Promise<string> {
  const { worktree, strategy, commitMessage, expectedSource } = opts;
  const head = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
  let source = await branchTip(path, worktree.branch);
  if (!source || (expectedSource && expectedSource !== source)) throw new WorktreeError(path, 'Task branch has changed');
  if (opts.hasDependencies && await hasUnmergedBase(path, head, worktree.baseCommit)) {
    if (strategy === 'merge') {
      throw new AgentDeskError('INVALID_STATE', 'Merge would restore unmerged upstream history. Use squash for this task.');
    }
    // After an upstream squash, Git's common ancestor predates the prerequisite.
    // Apply only the reviewed delta, including edits to files added upstream.
    const tree = await mergeTree(path, head, source, worktree.baseCommit);
    source = (await git(path, ['commit-tree', tree, '-p', head, '-m', commitMessage])).trimEnd();
  }
  if (strategy === 'merge') {
    // Compare merge commits to each parent, including conflict resolutions and
    // paths no longer present in the index. Merge only the exact tip scanned.
    const names = await git(path, ['log', '--root', '--format=', '--diff-merges=separate',
      '--name-only', '--no-renames', '-z', head + '..' + source, '--']);
    await checkTaskFiles(worktree.path, nulFields(names), true);
  }
  const mergeHead = await gitPath(path, 'MERGE_HEAD');
  try {
    await git(path, ['merge', ...(strategy === 'squash' ? ['--squash', '--ff'] : ['--no-ff']),
      '--no-commit', '--no-edit', '--no-overwrite-ignore', '--', source]);
    const staged = nulFields(await git(path, ['diff', '--cached', '--no-renames', '--name-only', '-z']));
    await checkTaskFiles(worktree.path, staged);
    if (existsSync(mergeHead) || staged.length) {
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

// All mutations of an existing task branch take the repository lock first.
async function withMutationLock<T>(tree: WorktreeInfo, action: () => Promise<T>) {
  const lock = join(await commonGitDir(tree.repoPath), 'agentdesk-merge.lock');
  return withFileLock(lock, () => withBranchLock(tree, action));
}

export class WorktreeManager {
  readonly inspectRepository = inspectRepository;
  readonly initializeRepository = initializeRepository;
  readonly registerPrivateExcludes = registerPrivateExcludes;
  readonly unregisterPrivateExcludes = unregisterPrivateExcludes;
  readonly getDiff = getDiff;
  readonly branchTip = branchTip;
  readonly listWorktrees = listWorktrees;

  async isIntegrated(repoPath: string, targetBranch: string, task: {
    branchName?: string; worktreePath?: string; mergedSourceCommit?: string; mergedTargetCommit?: string;
  }): Promise<boolean> {
    if (!task.branchName) return false;
    const tip = await branchTip(repoPath, task.branchName);
    const target = await branchTip(repoPath, targetBranch);
    if (!target) return false;
    const contains = async (commit: string) =>
      !(await git(repoPath, ['rev-list', '--max-count=1', target + '..' + commit, '--']));
    if (tip && await contains(tip)) return true;
    // Squash does not make the source an ancestor. A receipt is valid only for
    // that source tip and while its resulting commit is still on the target.
    if (task.mergedSourceCommit && task.mergedTargetCommit) {
      return (!tip || tip === task.mergedSourceCommit) && await contains(task.mergedTargetCommit);
    }
    // A no-op task can inherit a synthetic join commit from its dependencies.
    return !!(tip && task.worktreePath && tip === await this.taskBase(task.worktreePath));
  }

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
    await withMutationLock(worktree, async () => {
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

  async createWorktree(opts: WorktreePathOptions & HookOptions & {
    baseBranch?: string; branchName?: string; hooks?: WorktreeHookConfig; extraEnv?: Record<string, string>;
  }): Promise<{ worktree: WorktreeInfo; allocatedPort: number }> {
    opts.signal?.throwIfAborted();
    const repoPath = canonical(opts.repoPath);
    const path = resolveWorktreePath(opts);
    const branch = opts.branchName ?? 'agentdesk/' + basename(path);
    const checkout = { path, repoPath, branch };
    await mkdir(dirname(path), { recursive: true });
    return withBranchLock(checkout, async () => {
      opts.signal?.throwIfAborted();
      if (await branchTip(repoPath, branch)) throw new WorktreeError(path, 'Branch already exists: ' + branch);
      try {
        await withFileLock(join(await commonGitDir(repoPath), 'agentdesk-worktree.lock'), async () => {
          await git(repoPath, ['worktree', 'add', '-b', branch, '--', path, opts.baseBranch ?? 'HEAD']);
        });
        const baseCommit = (await git(path, ['rev-parse', 'HEAD'])).trimEnd();
        const allocatedPort = await allocateFreePort();
        await runHooks('setup', opts.hooks, path, {
          AGENTDESK_PORT: String(allocatedPort), AGENTDESK_TASK_ID: opts.taskId, ...opts.extraEnv,
        }, opts);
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
    return withMutationLock({ ...worktree, repoPath }, async () => {
      for (const branch of [targetBranch, worktree.branch]) {
        await git(repoPath, ['show-ref', '--verify', '--', 'refs/heads/' + branch]);
      }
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

  async removeWorktree(worktree: WorktreeInfo, opts: HookOptions & {
    hooks?: WorktreeHookConfig; markerId?: string; deleteBranch?: boolean; force?: boolean;
    expectedCommit?: string;
  } = {}): Promise<void> {
    const { repoPath, path, branch } = worktree;
    if (opts.markerId !== undefined) validateMarker(path, opts.markerId);
    await withMutationLock(worktree, async () => {
      opts.signal?.throwIfAborted();
      const checkTip = async () => {
        const tip = await branchTip(repoPath, branch);
        if (opts.expectedCommit !== undefined && tip !== opts.expectedCommit) {
          throw new WorktreeError(path, 'Task branch has changed since merge. Refusing to delete ' + branch);
        }
        return tip;
      };
      const trees = await listWorktrees(repoPath);
      const checkout = await findCheckout(trees, path);
      if (checkout && checkout === trees[0]) throw new WorktreeError(path, 'Cannot remove the primary checkout');
      if (checkout && checkout.branch !== branch) throw new WorktreeError(path, 'Worktree branch has changed');
      const present = checkout !== undefined && existsSync(path);
      if (opts.deleteBranch && opts.expectedCommit !== undefined) await checkTip();
      if (present) await runHooks('cleanup', opts.hooks, path, undefined, opts);
      opts.signal?.throwIfAborted();
      if (opts.deleteBranch && opts.expectedCommit !== undefined) await checkTip();
      // Git removes the private exclude and config along with the linked metadata.
      await removeCheckout(worktree, opts.force ?? false, present);
      await git(repoPath, ['worktree', 'prune']);
      if (opts.deleteBranch && await checkTip()) {
        if (opts.expectedCommit === undefined) await git(repoPath, ['branch', '-D', '--', branch]);
        else {
          if ((await listWorktrees(repoPath)).some((tree) => tree.branch === branch)) {
            throw new WorktreeError(path, 'Cannot delete a checked-out branch');
          }
          // Compare and delete atomically even against external Git writers that do not take our locks.
          await git(repoPath, ['update-ref', '--no-deref', '-d', 'refs/heads/' + branch, opts.expectedCommit]);
        }
      }
    });
  }
}
