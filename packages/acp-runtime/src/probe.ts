import { isAbsolute } from 'node:path';
import type { ProbeResult, ProviderManifest } from '@agentdesk/shared';
import { killProcessTree, resolveExecutable, spawnResolved } from './spawner.js';

export async function probeProvider(
  manifest: ProviderManifest, opts: { timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const probe = manifest.probe ?? { command: manifest.acp.command, args: ['--version'] };
  try {
    const target = resolveExecutable(probe.command);
    const child = spawnResolved(target, probe.args, {});
    const executablePath = target.resolvedPath;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(0, 4096); });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, 4096); });
    return await new Promise<ProbeResult>((finish) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void killProcessTree(child).then(
          () => finish({ available: false, executablePath, diagnostic: 'Probe timed out' }),
          (error: unknown) => finish({ available: false, executablePath, diagnostic: String(error) }),
        );
      }, opts.timeoutMs ?? 5000);
      child.once('error', (error) => {
        clearTimeout(timer);
        finish({ available: false, executablePath, diagnostic: error.message });
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (timedOut) return;
        if (code === 0) {
          const version = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0];
          finish({ available: true, executablePath, ...(version && { version }) });
        } else {
          finish({ available: false, executablePath, diagnostic: stderr.trim() || stdout.trim() || 'Probe exited: ' + (signal ?? code) });
        }
      });
      child.stdin.end();
    });
  } catch (error) {
    return { available: false, diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export async function probeAllProviders(manifests: readonly ProviderManifest[]): Promise<Record<string, ProbeResult>> {
  return Object.fromEntries(await Promise.all(manifests.map(async (manifest) =>
    [manifest.id, await probeProvider(manifest)] as const)));
}

export function buildTerminalLaunchSpec(worktreePath: string) {
  if (!isAbsolute(worktreePath) || /[\0\r\n"]/.test(worktreePath)) throw new Error('Invalid worktree path');
  if (process.platform === 'win32') {
    // Windows Terminal interprets semicolons as command separators even without cmd.exe.
    if (!worktreePath.includes(';')) {
      try {
        resolveExecutable('wt.exe');
        return { command: 'wt.exe', args: ['-d', worktreePath], cwd: worktreePath, shell: false as const };
      } catch { /* Windows Terminal is optional. */ }
    }
    return { command: 'powershell.exe', args: ['-NoLogo', '-NoProfile'], cwd: worktreePath, shell: false as const };
  }
  return { command: '/bin/sh', args: [], cwd: worktreePath, shell: false as const };
}
