import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import type { PermissionRequest } from '@agentdesk/shared';

const sensitive = /(?:^|[\\/\s"'=])(?:\.ssh|\.aws|\.gnupg|auth\.json|secrets\.enc|\.env(?:\.[^\\/\s"']*)?|[^\\/\s"']*\.(?:pem|key)|id_rsa|id_ed25519|credentials\.json|\.credentials\.yaml)(?=$|[\\/\s"':])/i;
const destructive = [
  /\brm(?:\.exe)?\s+(?=[^;&|\n]*?(?:-[a-z]*r|--recursive))(?=[^;&|\n]*?(?:-[a-z]*f|--force))/i,
  /\bgit(?:\.exe)?\s+push\b[^;&|\n]*?\s(?:--force(?:-with-lease)?\b|-[a-z]*f[a-z]*\b)/i,
  /\bgit(?:\.exe)?\s+reset\b[^;&|\n]*?\s--hard\b/i,
  /(?:^|[\\/\s;&|])format(?:\.com|\.exe)?\s+/i,
  /\bdel\s+(?=[^;&|\n]*\/f\b)(?=[^;&|\n]*\/s\b)(?=[^;&|\n]*\/q\b)/i,
];

function dangerousCommand(command: string): boolean {
  const normalized = command.replace(/["'^]/g, '');
  return destructive.some((pattern) => pattern.test(normalized)) || sensitive.test(normalized);
}

function portable(path: string): string {
  return path.replace(/\\/g, '/');
}

function isWithin(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + '/');
}

type Target = { blocked: true } | { blocked: false; relative?: string };

function checkTarget(worktree: string, target: string): Target {
  const windows = /^[a-z]:\//i.test(worktree) || worktree.startsWith('//');
  const fold = (value: string) => windows ? value.toLowerCase() : value;
  const root = fold(worktree.replace(/\/+$/, ''));
  const path = fold(portable(target));
  if (sensitive.test(path)) return { blocked: true };
  // Avoid looking up UNC hosts, device paths or drive-relative names on the local machine.
  if (/[\0\r\n]|^\/\/|^[a-z]:(?!\/)/i.test(path)) return { blocked: true };
  const absolute = /^(?:[a-z]:)?\//i.test(path);
  if (absolute && !isWithin(path, root)) {
    if (path.split('/').includes('..')) return { blocked: true };
    return { blocked: false };
  }
  if (/^(?:~|\$[\w{]|%[^%]+%)/.test(path)) return { blocked: false };
  const relative = absolute ? path.slice(root.length + 1) : path;
  const parts: string[] = [];
  const checkLinks = isAbsolute(worktree) && windows === (process.platform === 'win32');
  let linked = false;
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      // A parent step through a junction need not have the lexical parent as its destination.
      if (linked || !parts.pop()) return { blocked: true };
      continue;
    }
    if (/:|[. ]$/.test(part)) return { blocked: true };
    parts.push(part);
    if (!checkLinks) continue;
    const current = join(worktree, ...parts);
    try {
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const destination = fold(portable(realpathSync.native(current)));
        if (!isWithin(destination, root) || sensitive.test(destination)) return { blocked: true };
        linked = true;
      }
    } catch {
      return { blocked: true };
    }
  }
  // An internal link may alias a different write scope.
  return { blocked: false, relative: linked ? undefined : parts.join('/') };
}

export function inspectRequest(
  request: PermissionRequest, worktreePath: string, writeScope: readonly string[],
): { block?: string; ask?: boolean } {
  const { action, command, description, targetPath, additionalPaths } = request;
  const shell = action === 'run_command' || action === 'git_push' || action === 'git_commit';
  if ((command && dangerousCommand(command)) || (shell && dangerousCommand(description))) {
    return { block: 'Destructive command or sensitive host access' };
  }
  const write = action === 'write_file' || action === 'delete_file';
  const read = action === 'read_file';
  const paths = targetPath ? [targetPath, ...(additionalPaths ?? [])] : additionalPaths ?? [];
  if (!paths.length && (write || read) && sensitive.test(description)) {
    return { block: 'Sensitive host access' };
  }
  let ask = (write || read) && !targetPath;
  const worktree = portable(worktreePath);
  const windows = /^[a-z]:\//i.test(worktree);
  for (const path of paths) {
    const target = checkTarget(worktree, path);
    if (target.blocked) return { block: 'Unsafe path or sensitive host access' };
    const relative = target.relative;
    if (read && (relative === undefined || portable(path).split('/').includes('..'))) ask = true;
    if (write && (relative === undefined || !writeScope.some((scope) => {
      const prefix = posix.normalize(portable(scope)).replace(/\/+$/, '');
      return isWithin(relative, windows ? prefix.toLowerCase() : prefix);
    }))) ask = true;
  }
  return { ask };
}
