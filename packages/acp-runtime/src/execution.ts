export interface ExecutionOptions {
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

/** Wait for teardown before reporting interruption, even if the process exits during termination. */
export async function runWithTimeout<T>(
  label: string, options: ExecutionOptions, run: (activity: () => void) => Promise<T>, stop: () => Promise<void>,
): Promise<T> {
  const { signal, timeoutMs, idleTimeoutMs = 600_000 } = options;
  let interrupt!: (error: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  const abort = () => interrupt(signal?.reason);
  const idle = setTimeout(() => interrupt(new Error(label + ' idle timeout')), idleTimeoutMs);
  const deadline = timeoutMs === undefined ? undefined
    : setTimeout(() => interrupt(new Error(label + ' timed out')), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    // Attach process listeners synchronously and turn a synchronous throw into a rejection.
    const work = async () => run(() => idle.refresh());
    return await Promise.race([interrupted, work()]);
  } catch (error) {
    await stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(idle);
    clearTimeout(deadline);
  }
}
