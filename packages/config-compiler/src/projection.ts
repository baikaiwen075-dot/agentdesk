import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { inheritedEnvironment, tryClaimLock, UTF8_PROCESS_ENV } from '@agentdesk/shared';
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

class OccupiedParentError extends Error {}

function targetPath(root: string, path: string) {
  const parts = path.split('/');
  let target = root;
  for (const [i, part] of parts.entries()) {
    validateComponent(part);
    target = join(target, part);
    if (i < parts.length - 1) {
      const parent = lstatSync(target, { throwIfNoEntry: false });
      if (parent && !parent.isDirectory()) throw new OccupiedParentError('Config parent must be a directory: ' + target);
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

function existing(path: string, stat = lstatSync(path, { throwIfNoEntry: false })): Content | undefined {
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

function trackedTargets(worktree: string, paths: string[]) {
  const result = new Set<string>();
  if (!lstatSync(join(worktree, '.git'), { throwIfNoEntry: false })) return result;
  // An existing mount or a previously generated file can have been added to the index.
  for (let i = 0; i < paths.length; i += 32) {
    const batch = paths.slice(i, i + 32);
    const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', ...batch], {
      cwd: worktree, shell: false, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV, GIT_TERMINAL_PROMPT: '0' },
    });
    if (!tracked) continue;
    const names = tracked.split('\0');
    for (const path of batch) {
      if (names.some((name) => name === path || name.startsWith(path + '/'))) result.add(path);
    }
  }
  return result;
}

function lockRuntime(runtime: string) {
  const release = tryClaimLock({
    create: (key, value) => writeFileSync(key, value, { flag: 'wx', mode: 0o600 }),
    read: (key) => readFileSync(key, 'utf8'),
    modified: (key) => statSync(key).mtimeMs,
    remove: unlinkSync,
    checkOwner: (pid) => process.kill(pid, 0),
  }, join(runtime, '.agentdesk-compile.lock'), { pid: process.pid, createdAt: Date.now(), nonce: randomUUID() });
  if (!release) throw new Error('Workspace configuration lock is busy');
  return release;
}

function receiptPath(worktree: string, runtime: string) {
  return join(runtime, '.agentdesk-' + digest(worktree).slice(0, 20) + '.json');
}

export function applyProjections(
  worktree: string, runtime: string, projections: readonly Projection[], rulesFile: string, instructions: string,
): string | undefined {
  if (inside(worktree, runtime)) throw new Error('The runtime directory must be outside the worktree');
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const receipt = receiptPath(worktree, runtime);
  const release = lockRuntime(runtime);
  try {
    // A digest outside the checkout distinguishes generated JSON from a user's own settings.
    const previous = readOwnership(receipt);
    const rulesKey = 'worktree/' + rulesFile;
    const rulesPath = targetPath(worktree, rulesFile);
    const stat = lstatSync(rulesPath, { throwIfNoEntry: false });
    // A repeat compile may refresh our own unmodified rules, but never the project's copy.
    const preserve = (stat && (!stat.isFile() || !previous.has(rulesKey)
      || previous.get(rulesKey) !== signature({ file: readFileSync(rulesPath) })))
      || trackedTargets(worktree, [rulesFile]).has(rulesFile);
    if (preserve) previous.delete(rulesKey);
    const desired = new Map<string, Content>();
    desired.set(preserve ? 'runtime/agentdesk-instructions.md' : rulesKey, { file: Buffer.from(instructions) });
    for (const p of projections) desired.set(p.root + '/' + p.path, p.content);
    if (desired.size !== projections.length + 1) throw new Error('Overlapping config targets');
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
    const [tracked] = trackedTargets(worktree, worktreeTargets);
    if (tracked) throw new Error('Git already tracks a config target: ' + tracked);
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
    return preserve ? instructions : undefined;
  } finally {
    release();
  }
}

/** Revoke only unchanged projections. Keep replaced or indexed paths private for review. */
export function revokeWorkspaceConfig(worktreePath: string, runtimeDir: string): string[] {
  const worktree = realpathSync(worktreePath);
  const runtime = runtimePath(runtimeDir);
  if (inside(worktree, runtime)) throw new Error('The runtime directory must be outside the worktree');
  const receipt = receiptPath(worktree, runtime);
  if (!lstatSync(receipt, { throwIfNoEntry: false })) return [];
  const release = lockRuntime(runtime);
  try {
    const owned = readOwnership(receipt);
    const paths = [...owned.keys()].filter((key) => key.startsWith('worktree/')).map((key) => key.slice('worktree/'.length));
    if (!paths.length) return [];
    const tracked = trackedTargets(worktree, paths);
    const retained: string[] = [];
    const errors: unknown[] = [];
    for (const relativePath of paths) {
      const key = 'worktree/' + relativePath;
      try {
        const path = targetPath(worktree, relativePath);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        const current = stat && (stat.isFile() || stat.isSymbolicLink()) && existing(path, stat);
        if (tracked.has(relativePath)) retained.push(relativePath);
        else if (current && signature(current) === owned.get(key)) unlinkSync(path);
        else if (stat) retained.push(relativePath);
        owned.delete(key);
      } catch (error) {
        // A blocked or locked target must not prevent revocation of other credentials.
        if (error instanceof OccupiedParentError) {
          retained.push(relativePath);
          owned.delete(key);
        } else errors.push(error);
      }
    }
    writePrivateFile(receipt, JSON.stringify(Object.fromEntries(owned)) + '\n');
    if (errors.length) throw new AggregateError(errors, 'Could not revoke all workspace projections');
    return retained;
  } finally {
    release();
  }
}
