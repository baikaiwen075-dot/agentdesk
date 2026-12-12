export interface NodeExecutable {
  executable: string;
  runAsNode?: true;
}

/** Keep filesystem checks in the caller. Never resolve Node via a shell or the worktree's cwd. */
export function nodeShimRuntime(
  env: Record<string, string | undefined>,
  runtime: { platform: string; execPath: string; versions: Record<string, string | undefined> },
  findBinary: (directory: string, name: string) => string | undefined,
): NodeExecutable {
  if (!runtime.versions.electron) return { executable: runtime.execPath };
  const windows = runtime.platform === 'win32';
  const value = (name: string) => windows
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name)?.[1] : env[name];
  const dirs = (value('PATH') ?? '').split(windows ? ';' : ':');
  if (windows) dirs.push((value('PROGRAMFILES') ?? 'C:\\Program Files') + '\\nodejs');
  for (const dir of dirs) {
    const executable = findBinary(dir.replace(/^"|"$/g, ''), windows ? 'node.exe' : 'node');
    if (executable) return { executable };
  }
  return { executable: runtime.execPath, runAsNode: true };
}
