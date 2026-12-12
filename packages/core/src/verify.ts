import { killProcessTree, runWithTimeout, spawnSafeProcess, type ExecutionOptions } from '@agentdesk/acp-runtime';

export async function verify(argv: readonly string[], cwd: string, options: ExecutionOptions | AbortSignal = {}) {
  const limits = 'aborted' in options ? { signal: options } : options;
  limits.signal?.throwIfAborted();
  const child = spawnSafeProcess(argv[0]!, argv.slice(1), { cwd });
  let output = '';
  const append = (chunk: string) => { output = (output + chunk).slice(-8192); };
  const code = await runWithTimeout('Verification', limits, (activity) => new Promise<number | null>((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', append).on('data', activity);
    child.stderr.setEncoding('utf8').on('data', append).on('data', activity);
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.end();
  }), () => killProcessTree(child));
  return { code, output: output.trim() };
}
