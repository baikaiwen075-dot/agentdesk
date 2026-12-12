import { killProcessTree, spawnSafeProcess } from '@agentdesk/acp-runtime';

export async function verify(argv: readonly string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawnSafeProcess(argv[0]!, argv.slice(1), { cwd });
  let output = '';
  const append = (chunk: string) => { output = (output + chunk).slice(-8192); };
  child.stdout.setEncoding('utf8').on('data', append);
  child.stderr.setEncoding('utf8').on('data', append);
  let stopping: Promise<void> | undefined;
  const abort = () => { stopping = killProcessTree(child); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      child.stdin.end();
    });
    signal.throwIfAborted();
    return { code, output: output.trim() };
  } finally {
    signal.removeEventListener('abort', abort);
    await stopping;
  }
}
