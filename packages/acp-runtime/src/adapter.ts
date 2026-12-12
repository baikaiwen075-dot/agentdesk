import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  assertDataPolicyCompatible, PermissionDecisionSchema, ProviderUnavailableError,
  type AgentAdapter, type AgentEvent, type PermissionDecision, type PermissionRequest, type ProviderManifest,
  type TaskStatus,
} from '@agentdesk/shared';
import { AcpClient } from './acp-client.js';
import {
  agentEvent, extractUsage, normalizeAcpUpdate, normalizeHeadlessLine, normalizePermissionRequest, type EventContext,
} from './normalizer.js';
import { probeProvider } from './probe.js';
import { killProcessTree, spawnSafeProcess, type SpawnOptions } from './spawner.js';
import { readLines, type Fields } from './wire.js';

export interface AdapterOptions {
  manifest: ProviderManifest;
  spawnOptions?: SpawnOptions;
  signal?: AbortSignal;
  onProviderSessionId?: (id: string) => void;
  onPermissionRequest?: (
    request: PermissionRequest, signal: AbortSignal,
  ) => PermissionDecision | void | Promise<PermissionDecision | void>;
}

export type StartSessionOptions = Parameters<AgentAdapter['startSession']>[0];
type SessionSpawnOptions = SpawnOptions & { cwd: string };

interface Transport {
  prompt(prompt: string): Promise<void>;
  close(cancel: boolean): Promise<void>;
}

type Outcome = 'allow' | 'deny' | 'cancelled';

class Session {
  private readonly pending = new Map<string, (outcome: Outcome) => void>();
  private readonly diagnostics: AgentEvent[] = [];
  private stream?: Readable;
  private controller?: AbortController;
  closing?: Promise<void>;

  constructor(readonly context: EventContext) {}

  emit(event: AgentEvent): void {
    if (this.stream && this.controller) this.stream.push(event);
    else if (event.kind === 'diagnostic' && this.diagnostics.length < 100) this.diagnostics.push(event);
  }

  diagnostic(message: string): void {
    this.emit(agentEvent(this.context, { kind: 'diagnostic', level: 'warning', message }));
  }

  private status(status: TaskStatus): void {
    this.emit(agentEvent(this.context, { kind: 'status', status }));
  }

  async permission(params: Fields, handler: AdapterOptions['onPermissionRequest']): Promise<Outcome> {
    const controller = this.controller;
    if (!controller || controller.signal.aborted) return 'cancelled';
    const request = normalizePermissionRequest(params, this.context);
    const response = new Promise<Outcome>((resolve) => this.pending.set(request.id, resolve));
    this.status('awaiting_approval');
    this.emit(agentEvent(this.context, { kind: 'permission_request', ...request }));
    if (handler) {
      void Promise.resolve().then(() => handler(request, controller.signal)).then((decision) => {
        if (!decision || !this.pending.has(request.id)) return;
        if (decision.requestId !== request.id) throw new Error('Mismatched permission decision');
        this.decide(decision);
      }).catch((error: unknown) => {
        if (!this.pending.has(request.id)) return;
        this.diagnostic('Permission handler failed: ' + String(error));
        this.pending.get(request.id)?.('deny');
      });
    }
    const outcome = await response;
    this.pending.delete(request.id);
    if (!this.pending.size && !controller.signal.aborted) this.status('running');
    return outcome;
  }

  decide(decision: PermissionDecision): void {
    const { requestId, decision: outcome } = PermissionDecisionSchema.parse(decision);
    const resolve = this.pending.get(requestId);
    if (!resolve) throw new Error('Unknown pending permission: ' + requestId);
    this.pending.delete(requestId);
    resolve(outcome);
  }

  private abortPending(): void {
    this.controller?.abort();
    for (const resolve of this.pending.values()) resolve('cancelled');
    this.pending.clear();
  }

  async *run(transport: Transport, prompt: string): AsyncGenerator<AgentEvent> {
    if (this.stream || this.closing) throw new Error('Session busy or closed');
    const stream = this.stream = new Readable({ objectMode: true, read() {} });
    this.controller = new AbortController();
    this.status('running');
    for (const event of this.diagnostics.splice(0)) this.emit(event);
    let failure: unknown;
    const finished = transport.prompt(prompt).catch((error: unknown) => {
      if (!this.closing) {
        failure = error;
        this.diagnostic(String(error));
      }
    }).finally(() => {
      this.abortPending();
      this.status(this.closing ? 'cancelled' : failure ? 'failed' : 'completed');
      this.controller = undefined;
      stream.push(null);
    });
    try {
      yield* stream as AsyncIterable<AgentEvent>;
      if (failure) throw failure;
    } finally {
      if (!stream.readableEnded) await this.close(transport, true);
      await finished;
      this.stream = undefined;
    }
  }

  close(transport: Transport, cancel: boolean): Promise<void> {
    this.abortPending();
    return this.closing ??= transport.close(cancel);
  }
}

abstract class Adapter implements AgentAdapter {
  private readonly sessions = new Map<string, { session: Session; transport: Transport }>();
  readonly manifest: ProviderManifest;

  constructor(protected readonly options: AdapterOptions) {
    this.manifest = options.manifest;
  }

  probe() {
    return probeProvider(this.manifest);
  }

  protected abstract connect(session: Session, opts: SessionSpawnOptions): Promise<Transport>;

  async startSession(options: StartSessionOptions): Promise<string> {
    assertDataPolicyCompatible(options.projectPolicy ?? 'private', this.manifest.defaults.dataPolicy, options.accountPolicy);
    const sessionId = randomUUID();
    const session = new Session({ taskId: options.taskId, sessionId });
    const transport = await this.connect(session, {
      cwd: options.worktree.path, env: { ...this.options.spawnOptions?.env, ...options.config.envOverrides },
    });
    this.sessions.set(sessionId, { session, transport });
    return sessionId;
  }

  async *prompt(sessionId: string, prompt: string): AsyncGenerator<AgentEvent> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error('Unknown session: ' + sessionId);
    try {
      yield* entry.session.run(entry.transport, prompt);
    } finally {
      if (entry.session.closing) this.sessions.delete(sessionId);
    }
  }

  async decidePermission(sessionId: string, decision: PermissionDecision): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error('Unknown session: ' + sessionId);
    entry.session.decide(decision);
  }

  private async stop(sessionId: string, cancel: boolean): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await entry.session.close(entry.transport, cancel);
    this.sessions.delete(sessionId);
  }

  cancel(sessionId: string): Promise<void> { return this.stop(sessionId, true); }
  closeSession(sessionId: string): Promise<void> { return this.stop(sessionId, false); }
}

export class UniversalAcpAdapter extends Adapter {
  protected async connect(session: Session, spawnOptions: SessionSpawnOptions): Promise<Transport> {
    const { signal } = this.options;
    signal?.throwIfAborted();
    let sessionId: string | undefined;
    let lastUsage: string | undefined;
    const client = new AcpClient({
      ...this.manifest.acp, spawnOptions,
      onDiagnostic: (line) => session.diagnostic(line),
      onUpdate: (params) => {
        if (!sessionId || params.sessionId !== sessionId) return;
        for (const event of normalizeAcpUpdate(params, session.context)) {
          if (event.kind === 'usage') lastUsage = JSON.stringify(event.usage);
          session.emit(event);
        }
      },
      onPermissionRequest: async (params) => !sessionId || params.sessionId !== sessionId
        ? 'cancelled' : session.permission(params, this.options.onPermissionRequest),
    });
    // Cancellation can arrive before startSession has returned a local session ID.
    const abort = () => { void client.close().catch(() => undefined); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.initialize();
      const remote = await client.newSession({ cwd: spawnOptions.cwd });
      sessionId = remote.sessionId;
      this.options.onProviderSessionId?.(remote.sessionId);
      return {
        async prompt(prompt) {
          lastUsage = undefined;
          const result = await client.prompt({ sessionId: remote.sessionId, prompt });
          const usage = extractUsage(result);
          if (usage && JSON.stringify(usage) !== lastUsage) {
            session.emit(agentEvent(session.context, { kind: 'usage', usage }));
          }
        },
        close: (cancel) => cancel ? client.cancel(remote) : client.close(),
      };
    } catch (error) {
      await client.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
}

export class HeadlessJsonAdapter extends Adapter {
  override async probe() {
    const command = this.manifest.headless?.command;
    if (!command) return { available: false, diagnostic: 'No headless command configured' };
    return probeProvider({ ...this.manifest, probe: { command, args: ['--version'] } });
  }

  protected async connect(session: Session, opts: SpawnOptions): Promise<Transport> {
    const command = this.manifest.headless;
    if (!command) throw new ProviderUnavailableError(this.manifest.id, 'No headless command configured');
    let child: ChildProcess | undefined;
    return {
      async prompt(prompt) {
        const proc = spawnSafeProcess(command.command, [...command.args, prompt], opts);
        child = proc;
        // One invocation is one turn. Claude's final aggregate supersedes the
        // provisional usage on assistant messages, including tool rounds.
        let usage: Extract<AgentEvent, { kind: 'usage' }> | undefined;
        readLines(proc.stderr, (line) => session.diagnostic(line));
        readLines(proc.stdout, (line) => {
          for (const event of normalizeHeadlessLine(line, session.context)) {
            if (event.kind === 'usage') usage = event;
            else session.emit(event);
          }
        });
        try {
          await new Promise<void>((resolve, reject) => {
            proc.once('error', reject);
            proc.once('close', (code, signal) => code === 0 ? resolve()
              : reject(new Error('Headless process exited: ' + (signal ?? code))));
            proc.stdin.end();
          });
        } finally {
          if (usage) session.emit(usage);
          child = undefined;
        }
      },
      close: async () => { if (child) await killProcessTree(child); },
    };
  }
}
