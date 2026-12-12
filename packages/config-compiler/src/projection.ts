import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { UTF8_PROCESS_ENV } from '@agentdesk/shared';
import { writePrivateFile } from './files.js';

type Content = { file: Buffer } | { link: string };
export interface Projection {
  root: 'worktree' | 'runtime';
  path: string;
  content: Content;
}

function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

function signature(content: Content) {
  if ('file' in content) return 'file:' + digest(content.file);
  return 'link:' + (process.platform === 'win32' ? toNamespacedPath(content.link).toLowerCase() : content.link);
}

export function validateComponent(part: string): void {
  if (!part || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(part) || /^\.git(?:ignore)?$/i.test(part)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
    throw new Error('Invalid configuration path component: ' + part);
  }
}

function targetPath(root: string, path: string) {
  const parts = path.split('/');
  let target = root;
  for (const [i, part] of parts.entries()) {
    validateComponent(part);
    target = join(target, part);
    if (i < parts.length - 1) {
      const parent = lstatSync(target, { throwIfNoEntry: false });
      if (parent && !parent.isDirectory()) throw new Error('Config parent must be a directory: ' + target);
    }
  }
  return target;
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Resolve junctions in the existing prefix before creating a new task runtime directory.
export function runtimePath(path: string): string {
  const absolute = resolve(path);
  if (lstatSync(absolute, { throwIfNoEntry: false })) return realpathSync(absolute);
  if (dirname(absolute) === absolute) throw new Error('Runtime filesystem root does not exist: ' + absolute);
  return join(runtimePath(dirname(absolute)), basename(absolute));
}

function existing(path: string): Content | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) return { link: resolve(dirname(path), readlinkSync(path)) };
  if (stat.isFile()) return { file: readFileSync(path) };
  throw new Error('Config target is occupied: ' + path);
}

function install(path: string, current: Content | undefined, next: Content | undefined) {
  if (current && (!next || 'link' in current || 'link' in next)) unlinkSync(path);
  if (!next) return;
  if ('file' in next) writePrivateFile(path, next.file);
  else {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(next.link, path, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

function readOwnership(path: string): Map<string, string> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return new Map();
  if (!stat.isFile()) throw new Error('Invalid config ownership file: ' + path);
  const values: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid config ownership file');
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !/^(worktree|runtime)\//.test(key)) throw new Error('Invalid config ownership entry');
    result.set(key, value);
  }
  return result;
}

function assertUntracked(worktree: string, paths: string[]) {
  if (!lstatSync(join(worktree, '.git'), { throwIfNoEntry: false })) return;
  // An existing mount or a previously generated file can have been added to the index.
  for (let i = 0; i < paths.length; i += 32) {
    const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', ...paths.slice(i, i + 32)], {
      cwd: worktree, shell: false, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...UTF8_PROCESS_ENV, GIT_TERMINAL_PROMPT: '0' },
    });
    if (tracked) throw new Error('Git already tracks a config target: ' + tracked.split('\0', 1)[0]);
  }
}

export function applyProjections(worktree: string, runtime: string, projections: Projection[]): void {
  if (inside(worktree, runtime)) throw new Error('The runtime directory must be outside the worktree');
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const receipt = join(runtime, '.agentdesk-' + digest(worktree).slice(0, 20) + '.json');
  const lock = join(runtime, '.agentdesk-compile.lock');
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    // A digest outside the checkout distinguishes generated JSON from a user's own settings.
    const previous = readOwnership(receipt);
    const desired = new Map(projections.map((p) => [p.root + '/' + p.path, p.content] as const));
    if (desired.size !== projections.length) throw new Error('Overlapping config targets');
    const changes: { path: string; before?: Content; after?: Content }[] = [];
    const worktreeTargets: string[] = [];
    const next = new Map<string, string>();
    const locations = new Set<string>();
    for (const key of new Set([...desired.keys(), ...previous.keys()])) {
      const local = key.startsWith('worktree/');
      const relativePath = key.slice(key.indexOf('/') + 1);
      const path = targetPath(local ? worktree : runtime, relativePath);
      if (local) worktreeTargets.push(relativePath);
      if (!local && inside(worktree, path)) throw new Error('Runtime config would be inside the worktree');
      const location = process.platform === 'win32' ? path.toLowerCase() : path;
      if (locations.has(location)) throw new Error('Overlapping config target: ' + path);
      locations.add(location);
      const after = desired.get(key);
      const before = existing(path);
      const oldSignature = before && signature(before);
      if (before && previous.get(key) !== oldSignature && !(after && 'link' in after && 'link' in before)) {
        throw new Error('Config target contains user changes: ' + path);
      }
      const newSignature = after && signature(after);
      if (newSignature !== undefined) next.set(key, newSignature);
      if (newSignature !== oldSignature) changes.push({ path, before, after });
    }
    assertUntracked(worktree, worktreeTargets);
    // Also reject a file or skill mount used as the parent of another output.
    for (const path of locations) {
      for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
        if (locations.has(parent)) throw new Error('Overlapping config target: ' + parent);
      }
    }
    const applied: typeof changes = [];
    try {
      for (const change of changes) {
        applied.push(change);
        install(change.path, change.before, change.after);
      }
      if (changes.length || next.size !== previous.size) {
        writePrivateFile(receipt, JSON.stringify(Object.fromEntries(next)) + '\n');
      }
    } catch (error) {
      const errors: unknown[] = [error];
      for (const change of applied.reverse()) {
        try { install(change.path, existing(change.path), change.before); }
        catch (rollback) { errors.push(rollback); }
      }
      if (errors.length > 1) throw new AggregateError(errors, 'Config rollback failed');
      throw error;
    }
  } finally {
    unlinkSync(lock);
  }
}
