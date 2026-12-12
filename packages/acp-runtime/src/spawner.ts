import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, closeSync, constants, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inheritedEnvironment, nodeShimRuntime, UTF8_PROCESS_ENV, type NodeExecutable } from '@agentdesk/shared';
import { killWindowsTree, trackWindowsTree } from './windows-tree.js';

const windows = process.platform === 'win32';

export interface ResolvedExecutable extends NodeExecutable {
  prefixArgs: string[];
  resolvedPath: string;
}

export function resolveNodeExecutable(env: NodeJS.ProcessEnv): NodeExecutable {
  return nodeShimRuntime(env, process, (dir, name) => {
    if (!isAbsolute(dir)) return;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* Ignore inaccessible PATH entries. */ }
  });
}

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

function environment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows passes only the first alphabetically sorted copy of a case-insensitive key.
  const env: NodeJS.ProcessEnv = {};
  for (const source of [inheritedEnvironment(process.env), overrides ?? {}, UTF8_PROCESS_ENV]) {
    for (const [key, value] of Object.entries(source)) env[windows ? key.toUpperCase() : key] = value;
  }
  return env;
}

function hasNodeShebang(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const header = Buffer.alloc(4096);
    const bytes = readSync(fd, header);
    return /^#![^\r\n]*\bnode(?:\.exe)?\b/i.test(header.toString('utf8', 0, bytes));
  } finally { closeSync(fd); }
}

function shimEntry(file: string): string {
  // npm and pnpm quote the script relative to the wrapper. Never evaluate shim contents.
  const wrapper = readFileSync(file, 'utf8');
  const match = /"(?:%~dp0[\\/]*|%dp0%[\\/]+|\$(?:basedir|PSScriptRoot)[\\/]+)([^":\r\n]+)"\s+(?:%\*|\$args|@args)/i.exec(wrapper);
  if (match) {
    const entry = resolve(dirname(file), match[1]!.replace(/[\\/]/g, sep));
    if (statSync(entry, { throwIfNoEntry: false })?.isFile()
      && (/\.[cm]?js$/i.test(entry) || (!extname(entry) && hasNodeShebang(entry)))) return entry;
  }
  throw new Error('Unsupported or broken Node shim: ' + file);
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).findLast((k) => (windows ? k.toUpperCase() === name.toUpperCase() : k === name));
  return key ? env[key] : undefined;
}

function fallbackBinDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  if (windows) {
    const localAppData = envValue(env, 'LOCALAPPDATA');
    const userProfile = envValue(env, 'USERPROFILE');
    const appData = envValue(env, 'APPDATA');
    if (localAppData) dirs.push(join(localAppData, 'agy', 'bin'));
    if (userProfile) dirs.push(join(userProfile, '.local', 'bin'));
    if (appData) dirs.push(join(appData, 'npm'));
  } else {
    const home = envValue(env, 'HOME');
    if (home) dirs.push(join(home, '.local', 'bin'), join(home, '.agy', 'bin'), join(home, '.npm-global', 'bin'));
  }
  return dirs;
}

export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): ResolvedExecutable {
  if (!command.trim() || /[\0\r\n]/.test(command)) throw new Error('Invalid executable name');
  const rawDirs = /[\\/]/.test(command)
    ? ['.']
    : [...(envValue(env, 'PATH') ?? '').split(delimiter).filter(Boolean), ...fallbackBinDirs(env)];
  const seen = new Set<string>();
  const dirs = rawDirs.filter((dir) => {
    const cleaned = dir.replace(/^"|"$/g, '');
    const key = windows ? cleaned.toLowerCase() : cleaned;
    if (!cleaned || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const suffixes = windows && !extname(command) ? ['.exe', '.cmd', '.bat', '.ps1'] : [''];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const resolvedPath = resolve(dir.replace(/^"|"$/g, ''), command + suffix);
      if (!statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) continue;
      if (/\.(cmd|bat|ps1)$/i.test(resolvedPath)) {
        return { ...resolveNodeExecutable(env), prefixArgs: [shimEntry(resolvedPath)], resolvedPath };
      }
      if (windows) {
        if (!/\.exe$/i.test(resolvedPath) || /^cmd\.exe$/i.test(basename(resolvedPath))) {
          throw new Error('Expected a native agent executable: ' + resolvedPath);
        }
      } else {
        try { accessSync(resolvedPath, constants.X_OK); } catch { continue; }
      }
      return { executable: resolvedPath, prefixArgs: [], resolvedPath };
    }
  }
  throw new Error('Executable not found: ' + command);
}

export function spawnResolved(
  target: ResolvedExecutable, args: readonly string[], opts: SpawnOptions,
): ChildProcessWithoutNullStreams {
  const startedAt = Date.now();
  const env = environment(opts.env);
  if (target.runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(target.executable, [...target.prefixArgs, ...args], {
    cwd: opts.cwd, env, stdio: 'pipe',
    shell: false, windowsHide: true, detached: !windows,
  });
  if (windows) trackWindowsTree(child, startedAt);
  return child;
}

export function spawnSafeProcess(
  command: string, args: readonly string[] = [], opts: SpawnOptions = {},
): ChildProcessWithoutNullStreams {
  const path = opts.cwd && /[\\/]/.test(command) ? resolve(opts.cwd, command) : command;
  return spawnResolved(resolveExecutable(path, environment(opts.env)), args, opts);
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

const stopping = new WeakMap<ChildProcess, Promise<void>>();

export function killProcessTree(child: ChildProcess, graceMs = 500): Promise<void> {
  const pending = stopping.get(child);
  if (pending) return pending;
  const result = terminate(child, graceMs);
  stopping.set(child, result);
  return result;
}

async function terminate(child: ChildProcess, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const done = exited() ? Promise.resolve() : new Promise<void>((resolveExit) => {
    child.once('exit', () => resolveExit());
  });
  if (windows) {
    try {
      await killWindowsTree(child, pid, exited);
    } catch (error) {
      if (!exited()) child.kill('SIGKILL');
      await done;
      throw error;
    }
  } else {
    // spawnSafeProcess makes the child the leader of its own POSIX process group.
    if (signalGroup(pid, 'SIGTERM')) {
      const deadline = Date.now() + graceMs;
      while (signalGroup(pid, 0) && Date.now() < deadline) await delay(10);
      if (signalGroup(pid, 0)) {
        signalGroup(pid, 'SIGKILL');
        const deadline = Date.now() + 1000;
        while (signalGroup(pid, 0) && Date.now() < deadline) await delay(10);
      }
    } else if (!exited()) {
      child.kill('SIGKILL');
    }
  }
  await done;
}
