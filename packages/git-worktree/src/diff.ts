import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorktreeError } from '@agentdesk/shared';
import { git, gitPath, hasCode, nulFields } from './git.js';

export interface WorktreeDiff {
  files: { path: string; status: string; additions: number; deletions: number }[];
  patch: string;
  isClean: boolean;
}

// A forced add can put generated config (including resolved MCP secrets) into the index.
// Enforce this before returning a task patch to a reviewer as well as before committing it.
const sensitive = /(?:^|\/)(?:\.env(?:\.[^/]*)?|secrets\.enc|auth\.json|\.mcp\.json|[^/]+\.(?:sqlite3?|db)(?:-wal|-shm)?)$/i;
const config = /(?:^|\/)(?:\.gemini\/settings\.json|\.agents\/mcp_config\.json|\.codex\/config\.toml|cordis\.patch\.yml|muse\/settings\.json)$/i;

export async function checkTaskFiles(path: string, names: string[], history = false) {
  if (!names.length) return;
  const message = history
    ? 'Task history contains private files. Use squash or rewrite the branch history before merging.'
    : 'Refusing to share or commit private files';
  const saved = await readFile(await gitPath(path, 'agentdesk-private-paths'), 'utf8').catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return '';
    throw error;
  });
  const managed = new Set(nulFields(saved.toLowerCase()));
  // --no-index also matches files deleted before the tip. Bound each argument
  // list on Windows and prefix paths so a leading colon cannot introduce magic.
  let batch: string[] = [];
  let length = 0;
  const checkIgnored = async () => {
    if (await git(path, ['check-ignore', '--no-index', '--', ...batch], undefined, [1])) {
      throw new WorktreeError(path, message);
    }
    length = 0;
    batch = [];
  };
  for (const name of new Set(names)) {
    const key = name.toLowerCase();
    let privatePath = managed.has(key);
    for (let i = key.indexOf('/'); i >= 0 && !privatePath; i = key.indexOf('/', i + 1)) {
      privatePath = managed.has(key.slice(0, i));
    }
    if (sensitive.test(name) || config.test(name) || privatePath) {
      throw new WorktreeError(path, message);
    }
    batch.push('./' + name);
    length += name.length + 5;
    if (length > 8000) await checkIgnored();
  }
  if (batch.length) await checkIgnored();
}

// Join commits created by the scheduler can be unique even after both parents
// were merged. Only look for actual prerequisite commits outside the target.
export async function hasUnmergedBase(path: string, target: string, base: string) {
  return !!await git(path, ['rev-list', '--max-count=1', '--no-merges', target + '..' + base, '--']);
}

export async function mergeTree(path: string, target: string, source: string, base?: string, env?: NodeJS.ProcessEnv) {
  const [tree, ...conflictingFiles] = nulFields(await git(path, [
    'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages',
    ...(base ? ['--merge-base=' + base] : []), target, source,
  ], env, [1]));
  if (!tree || conflictingFiles.length) {
    throw new WorktreeError(path, 'Merge conflicts: ' + conflictingFiles.join(', '), { conflictingFiles });
  }
  return tree;
}

async function readDiff(path: string, options: string[], paths: string[], env?: NodeJS.ProcessEnv, base = 'HEAD', tree?: string) {
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none'];
  const output = await git(path, [
    '-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', ...flags, '--raw', '--numstat', '--patch', '--binary', '-z',
    ...options, base, ...(tree ? [tree] : []), '--', ...paths,
  ], env);
  // Git emits raw header/path pairs, then numstat records, then NUL NUL and the unified patch.
  const split = output.indexOf('\0\0');
  if (split < 0) return { files: [], patch: '' };
  const fields = nulFields(output.slice(0, split));
  const statuses = new Map<string, string>();
  let i = 0;
  while (fields[i]?.startsWith(':')) {
    statuses.set(fields[i + 1]!, fields[i]!.slice(-1));
    i += 2;
  }
  const files = fields.slice(i).map((field) => {
    const [, added, removed, name] = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(field)!;
    return { path: name!, status: statuses.get(name!)!, additions: Number(added) || 0, deletions: Number(removed) || 0 };
  });
  return { files, patch: output.slice(split + 2) };
}

export async function getDiff(worktreePath: string, base = 'HEAD', target?: string): Promise<WorktreeDiff> {
  if (base !== 'HEAD' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Expected a base commit ID');
  const status = nulFields(await git(worktreePath, [
    'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none',
  ]));
  if (!status.length && base === 'HEAD') return { files: [], patch: '', isClean: true };
  let scratch: string | undefined;
  try {
    let env: NodeJS.ProcessEnv | undefined;
    if (target || status.some((entry) => entry.startsWith('?? '))) {
      scratch = await mkdtemp(join(tmpdir(), 'ad-index-'));
      const index = join(scratch, 'index');
      await copyFile(await gitPath(worktreePath, 'index'), index).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      env = { GIT_INDEX_FILE: index };
      if (target) {
        // Do not leave preview commits or copies of uncommitted files in the repository.
        env.GIT_OBJECT_DIRECTORY = join(scratch, 'objects');
        await mkdir(env.GIT_OBJECT_DIRECTORY);
        env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(await gitPath(worktreePath, 'objects'));
      }
      await git(worktreePath, ['-c', 'core.hooksPath=' + scratch, '-c', 'core.splitIndex=false',
        'add', '--intent-to-add', '--', '.'], env);
    }
    const diff = await readDiff(worktreePath, [], [], env, base);
    const visible = new Set(diff.files.map((file) => file.path));
    // An unstaged edit can exactly undo a staged edit. Show the staged change in that case.
    for (const entry of status) {
      const name = entry.slice(3);
      if ('ADMRT'.includes(entry[0]!) && !visible.has(name)) {
        const staged = await readDiff(worktreePath, ['--cached'], [name], undefined, base);
        diff.files.push(...staged.files);
        diff.patch += staged.patch;
      }
    }
    if (base !== 'HEAD') await checkTaskFiles(worktreePath, diff.files.map((file) => file.path));
    if (target) {
      // Preview the actual three-way merge, including uncommitted edits, without
      // touching the real index, either checkout or either branch.
      let source = 'HEAD';
      if (status.length && env && scratch) {
        await git(worktreePath, ['-c', 'core.hooksPath=' + scratch, 'add', '--all', '--', '.'], env);
        const tree = (await git(worktreePath, ['write-tree'], env)).trimEnd();
        source = (await git(worktreePath, ['commit-tree', tree, '-p', 'HEAD', '-m', 'AgentDesk merge preview'], env)).trimEnd();
      }
      const tip = (await git(worktreePath, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + target])).trimEnd();
      const deltaBase = await hasUnmergedBase(worktreePath, tip, base) ? base : undefined;
      const merged = await mergeTree(worktreePath, tip, source, deltaBase, env);
      const preview = await readDiff(worktreePath, [], [], env, tip, merged);
      await checkTaskFiles(worktreePath, preview.files.map((file) => file.path));
      return { ...preview, isClean: !preview.files.length };
    }
    return { ...diff, isClean: !diff.files.length && !status.length };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
