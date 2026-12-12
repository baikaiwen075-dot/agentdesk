import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { inheritedEnvironment, nodeShimRuntime, UTF8_PROCESS_ENV, WorktreeError, type NodeExecutable, type WorktreeHookConfig } from '@agentdesk/shared';

function hookCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): NodeExecutable & { script?: string } {
  if (process.platform !== 'win32' || /\.(exe|com)$/i.test(command)) return { executable: command };
  const pathKey = Object.keys(env).findLast((key) => key.toUpperCase() === 'PATH');
  const dirs = /[\\/]/.test(command) ? [cwd] : [cwd, ...(env[pathKey ?? 'Path'] ?? '').split(delimiter)];
  const extensions = extname(command) ? [''] : ['.exe', '.com', '.cmd', '.bat', '.ps1'];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const file = resolve(dir, command + ext);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      if (!/\.(cmd|bat|ps1)$/i.test(file)) return { executable: file };
      // npm's shims quote the Node entry point relative to the shim. Never evaluate the wrapper.
      const match = /"(?:%~dp0[\\/]*|%dp0%[\\/]+|\$(?:basedir|PSScriptRoot)[\\/]+)([^":\r\n]+)"\s+(?:%\*|\$args|@args)/i.exec(readFileSync(file, 'utf8'));
      const script = match && resolve(dirname(file), match[1]!);
      if (script && statSync(script, { throwIfNoEntry: false })?.isFile()
        && (/\.[cm]?js$/i.test(script) || /^#![^\n]*\bnode\b/.test(readFileSync(script, 'utf8').split('\n', 1)[0]!))) {
        const runtime = nodeShimRuntime(env, process, (directory, name) => {
          if (!isAbsolute(directory)) return;
          const binary = join(directory, name);
          try { if (statSync(binary, { throwIfNoEntry: false })?.isFile()) return binary; }
          catch { /* Ignore inaccessible PATH entries. */ }
        });
        return { ...runtime, script };
      }
      throw new WorktreeError(cwd, `Hook requires a native executable or a Node entry point: ${command}`);
    }
  }
  return { executable: command };
}

export interface HookOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  /** The orchestrator supplies the native tree fallback for restricted Windows sessions. */
  killTree?: (child: ChildProcess) => Promise<void>;
}

async function terminateHook(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, shell: false, timeout: 10_000,
          env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
        });
    } catch { child.kill('SIGKILL'); }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

export async function runHooks(
  phase: keyof WorktreeHookConfig, hooks: WorktreeHookConfig | undefined, path: string, extraEnv?: NodeJS.ProcessEnv,
  options: HookOptions = {},
): Promise<void> {
  const { signal, timeoutMs, idleTimeoutMs = 600_000, killTree = terminateHook } = options;
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...inheritedEnvironment(process.env), AGENTDESK_WORKTREE_PATH: path, ...extraEnv,
    ...UTF8_PROCESS_ENV, GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of Object.keys(env)) {
    if (key === 'ELECTRON_RUN_AS_NODE' || (process.platform === 'win32' && key.toUpperCase() === 'ELECTRON_RUN_AS_NODE')) delete env[key];
  }
  for (const hook of hooks?.[phase] ?? []) {
    signal?.throwIfAborted();
    const { executable, script, runAsNode } = hookCommand(hook.command, path, env);
    const child = spawn(executable, script ? [script, ...hook.args] : hook.args, {
      cwd: path, env: runAsNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
      stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32',
    });
    const closed = once(child, 'close');
    let stop: Promise<void> | undefined;
    let stopFailure: unknown;
    const abort = () => {
      if (stop) return;
      stop = Promise.resolve().then(() => killTree(child)).catch(error => {
        stopFailure = error;
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
    };
    const idle = setTimeout(abort, idleTimeoutMs);
    const deadline = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
    child.stdout.on('data', () => idle.refresh());
    child.stderr.on('data', () => idle.refresh());
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const [code, reason] = await closed;
      await stop;
      signal?.throwIfAborted();
      if (stopFailure) throw stopFailure;
      if (stop) throw new Error('timed out');
      if (code !== 0) throw new Error(String(reason ?? 'exit ' + code));
    } catch (cause) {
      signal?.throwIfAborted();
      throw new WorktreeError(path, 'Worktree ' + phase + ' hook failed: ' + hook.command + ' (' + String(cause) + ')', { cause });
    } finally {
      signal?.removeEventListener('abort', abort);
      clearTimeout(idle);
      clearTimeout(deadline);
    }
  }
}
