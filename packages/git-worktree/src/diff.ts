import { copyFile, mkdtemp, rm } from 'node:fs/promises';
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
async function checkTaskFiles(path: string, files: WorktreeDiff['files']) {
  if (!files.length) return;
  const exclude = await gitPath(path, 'info/exclude');
  const ignored = new Set(nulFields(await git(path, ['ls-files', '-ci', '-z', '--exclude-from=' + exclude])));
  if (files.some((file) => ignored.has(file.path) ||
    /(?:^|\/)(?:\.env(?:\..*)?|secrets\.enc|[^/]+\.(?:sqlite3?|db)(?:-wal|-shm)?)$/i.test(file.path))) {
    throw new WorktreeError(path, 'Refusing to share or commit private files');
  }
}

async function readDiff(path: string, options: string[], paths: string[], env?: NodeJS.ProcessEnv, base = 'HEAD') {
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none'];
  const output = await git(path, [
    '-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', ...flags, '--raw', '--numstat', '--patch', '--binary', '-z',
    ...options, base, '--', ...paths,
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

export async function getDiff(worktreePath: string, base = 'HEAD'): Promise<WorktreeDiff> {
  if (base !== 'HEAD' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Expected a base commit ID');
  const status = nulFields(await git(worktreePath, [
    'status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all', '--ignore-submodules=none',
  ]));
  if (!status.length && base === 'HEAD') return { files: [], patch: '', isClean: true };
  let scratch: string | undefined;
  try {
    let env: NodeJS.ProcessEnv | undefined;
    if (status.some((entry) => entry.startsWith('?? '))) {
      scratch = await mkdtemp(join(tmpdir(), 'ad-index-'));
      const index = join(scratch, 'index');
      await copyFile(await gitPath(worktreePath, 'index'), index).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      env = { GIT_INDEX_FILE: index };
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
    if (base !== 'HEAD') await checkTaskFiles(worktreePath, diff.files);
    return { ...diff, isClean: !diff.files.length && !status.length };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
