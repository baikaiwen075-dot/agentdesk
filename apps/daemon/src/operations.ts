import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { AgentDeskError, type OperationProgress } from '@agentdesk/shared';
import { IdempotencyKeySchema, prefersAsync } from '@agentdesk/relay-protocol';

interface Response { status: number; body: unknown }
interface Entry {
  key?: string;
  fingerprint?: string;
  progress?: OperationProgress;
  response: Promise<Response>;
  finished?: Response;
  expires: number;
  bytes: number;
}

// JSON object key order is immaterial, array order is significant.
function fingerprint(request: FastifyRequest) {
  const body = JSON.stringify({ route: request.routeOptions.url, params: request.params, body: request.body }, (_, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

// Keep a single lifetime for an idempotency response and its polling record.
// Running actions are pinned, even if the originating HTTP request disconnects.
export class Operations {
  private readonly entries = new Map<string, Entry>();
  private readonly keys = new Map<string, string>();
  private readonly active = new Set<Promise<Response>>();
  private bytes = 0;

  constructor(
    private readonly publish: (progress: OperationProgress) => void,
    private readonly failure: (error: unknown) => Response,
  ) {}

  async drain() { await Promise.allSettled(this.active); }

  private prune(reserve = 0) {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (!entry.finished) continue;
      if (entry.expires > now && this.entries.size + reserve <= 256 && this.bytes <= 32 * 1024 * 1024) continue;
      this.entries.delete(id);
      if (entry.key) this.keys.delete(entry.key);
      this.bytes -= entry.bytes;
    }
  }

  private lookup(id: string) {
    this.prune();
    const entry = this.entries.get(id);
    if (entry) {
      this.entries.delete(id);
      this.entries.set(id, entry);
    }
    return entry;
  }

  get(id: string) {
    const entry = this.lookup(id);
    if (!entry?.progress) throw new AgentDeskError('NOT_FOUND', 'Operation not found');
    const { progress, finished } = entry;
    if (!finished) return progress;
    return progress.status === 'failed'
      ? { ...progress, error: finished.body, httpStatus: finished.status }
      : { ...progress, result: finished.body };
  }

  async run(request: FastifyRequest, status: number, work: () => unknown, long?: { taskId?: string }): Promise<Response> {
    const alias = request.headers['x-idempotency-key'];
    const key = IdempotencyKeySchema.optional().parse(request.headers['idempotency-key'] ?? alias);
    if (alias !== undefined && alias !== key) throw new AgentDeskError('INVALID_INPUT', 'Conflicting idempotency keys');
    const asyncMode = long && (prefersAsync(request.headers.prefer)
      || (request.query as Record<string, unknown>).async === '1');
    const hash = key && fingerprint(request);
    if (key) {
      const previous = this.lookup(this.keys.get(key) ?? '');
      if (previous) {
        if (previous.fingerprint !== hash) throw new AgentDeskError('INVALID_STATE', 'Idempotency key reused for a different request');
        return previous.response;
      }
    }
    if (!key && !asyncMode) return { status, body: await work() };

    this.prune(1);
    if (this.entries.size >= 256) return { status: 503, body: { code: 'BUSY', message: 'Too many active operations' } };
    const operationId = randomUUID();
    const progress: OperationProgress | undefined = asyncMode ? { operationId, status: 'running', ...long } : undefined;
    const done = Promise.resolve().then(work).then(body => ({ status, body }), this.failure);
    const entry: Entry = {
      key, fingerprint: hash, progress, expires: Infinity, bytes: 0,
      response: progress ? Promise.resolve({ status: 202, body: progress }) : done,
    };
    this.entries.set(operationId, entry);
    this.active.add(done);
    if (key) this.keys.set(key, operationId);
    if (progress) this.publish(progress);
    void done.then(result => {
      this.active.delete(done);
      entry.finished = result;
      entry.expires = Date.now() + 30 * 60_000;
      entry.bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      this.bytes += entry.bytes;
      // A long operation may have started before all the cached short actions.
      // Treat completion as recent activity so the next poll can find it.
      this.entries.delete(operationId);
      this.entries.set(operationId, entry);
      if (progress) {
        entry.progress = { ...progress, status: result.status >= 400 ? 'failed' : 'completed' };
        this.publish(entry.progress);
      }
      this.prune();
    });
    return entry.response;
  }
}
