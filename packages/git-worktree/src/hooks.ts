import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, resolve } from 'node:path';
import { inheritedEnvironment, UTF8_PROCESS_ENV, WorktreeError, type WorktreeHookConfig } from '@agentdesk/shared';

function hookCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32' || /\.(exe|com)$/i.test(command)) return [command];
  const pathKey = Object.keys(env).findLast((key) => key.toUpperCase() === 'PATH');
  const dirs = /[\\/]/.test(command) ? [cwd] : [cwd, ...(env[pathKey ?? 'Path'] ?? '').split(delimiter)];
  const extensions = extname(command) ? [''] : ['.exe', '.com', '.cmd', '.ps1'];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const file = resolve(dir, command + ext);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      if (!/\.(cmd|ps1)$/i.test(file)) return [file];
      // npm's shims quote the Node entry point relative to the shim. Never evaluate the wrapper.
      const match = /"(?:%~dp0[\\/]?|%dp0%[\\/]|\$basedir[\\/])([^"\r\n]+)"\s+(?:%\*|\$args)/i.exec(readFileSync(file, 'utf8'));
      const script = match && resolve(dirname(file), match[1]!);
      if (script && statSync(script, { throwIfNoEntry: false })?.isFile()
        && (/\.[cm]?js$/i.test(script) || /^#![^\n]*\bnode\b/.test(readFileSync(script, 'utf8').split('\n', 1)[0]!))) {
        return [process.execPath, script];
      }
      throw new WorktreeError(cwd, `Hook requires a native executable or a Node entry point: ${command}`);
    }
  }
  return [command];
}

export async function runHooks(
  phase: keyof WorktreeHookConfig, hooks: WorktreeHookConfig | undefined, path: string, extraEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const env = {
    ...inheritedEnvironment(process.env), AGENTDESK_WORKTREE_PATH: path, ...extraEnv,
    ...UTF8_PROCESS_ENV, GIT_TERMINAL_PROMPT: '0',
  };
  for (const hook of hooks?.[phase] ?? []) {
    const [command, ...prefix] = hookCommand(hook.command, path, env);
    await new Promise<void>((done, fail) => {
      const child = spawn(command!, [...prefix, ...hook.args], { cwd: path, env, stdio: 'ignore', shell: false, windowsHide: true });
      const failed = (reason: string) => fail(new WorktreeError(path, `Worktree ${phase} hook failed: ${hook.command} (${reason})`));
      child.once('error', (error) => failed(error.message));
      child.once('close', (code, signal) => code === 0 ? done() : failed(signal ?? 'exit ' + code));
    });
  }
}
