import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { Readable } from 'node:stream';
import {
  assertDataPolicyCompatible, PermissionDecisionSchema, ProviderUnavailableError,
  type AgentAdapter, type AgentEvent, type PermissionDecision, type PermissionRequest, type ProviderManifest,
  type TaskStatus,
} from '@agentdesk/shared';
import { AcpClient } from './acp-client.js';
import { runWithTimeout, type ExecutionOptions } from './execution.js';
import {
  agentEvent, estimateTextTokens, extractUsage, normalizeAcpUpdate, normalizeHeadlessLine, normalizePermissionRequest,
  type EventContext, type UsageCursor,
} from './normalizer.js';
import { probeProvider } from './probe.js';
import { killProcessTree, spawnSafeProcess, type SpawnOptions } from './spawner.js';
import { fields, readLines, type Fields } from './wire.js';

export interface AdapterOptions extends ExecutionOptions {
  manifest: ProviderManifest;
  spawnOptions?: SpawnOptions;
  extraArgs?: readonly string[];
  onProviderSessionId?: (id: string) => void;
  onSessionResumed?: (resumed: boolean) => void;
  onPermissionRequest?: (
    request: PermissionRequest, signal: AbortSignal,
  ) => PermissionDecision | void | Promise<PermissionDecision | void>;
}

export type StartSessionOptions = Parameters<AgentAdapter['startSession']>[0];
type SessionSpawnOptions = SpawnOptions & { cwd: string; extraArgs: readonly string[]; resumeSessionId?: string };

interface Transport {
  client?: AcpClient;
  prompt(prompt: string): Promise<void | 'cancelled'>;
  close(cancel: boolean): Promise<void>;
}

type Outcome = 'allow' | 'deny' | 'cancelled';
type TurnBindings = ExecutionOptions & Pick<AdapterOptions, 'onPermissionRequest'>;

class Session {
  private readonly pending = new Map<string, (outcome: Outcome) => void>();
  private readonly diagnostics: AgentEvent[] = [];
  private stream?: Readable;
  private controller?: AbortController;
  closing?: Promise<void>;

  readonly exitListeners = new Set<() => void>();
  bindings: TurnBindings;

  constructor(public context: EventContext, { signal, timeoutMs, idleTimeoutMs, onPermissionRequest }: TurnBindings) {
    this.bindings = { signal, timeoutMs, idleTimeoutMs, onPermissionRequest };
  }

  rebindContext(context: EventContext, bindings: TurnBindings) {
    if (this.stream || this.closing) throw new Error('Session busy or closed');
    this.context = context;
    this.bindings = bindings;
  }

  notifyExit() {
    for (const listener of this.exitListeners) {
      try { listener(); } catch { /* Notify remaining observers. */ }
    }
    this.exitListeners.clear();
  }

  emit(event: AgentEvent): void {
    if (this.stream && this.controller) this.stream.push(event);
    else if (event.kind === 'diagnostic' && this.diagnostics.length < 100) this.diagnostics.push(event);
  }

  diagnostic(message: string, level: 'warning' | 'error' = 'warning'): void {
    this.emit(agentEvent(this.context, { kind: 'diagnostic', level, message }));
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

  async *run(transport: Transport, prompt: string, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    if (this.stream || this.closing) throw new Error('Session busy or closed');
    const stream = this.stream = new Readable({ objectMode: true, read() {} });
    this.controller = new AbortController();
    this.status('running');
    for (const event of this.diagnostics.splice(0)) this.emit({ ...event, ...this.context });
    let failure: unknown;
    let cancelled = false;
    const finished = transport.prompt(prompt).then((result) => {
      cancelled = result === 'cancelled';
    }).catch((error: unknown) => {
      if (!this.closing && !signal?.aborted) {
        failure = error;
        this.diagnostic(String(error), 'error');
      }
    }).finally(() => {
      this.abortPending();
      this.status(this.closing || signal?.aborted || cancelled ? 'cancelled' : failure ? 'failed' : 'completed');
      this.controller = undefined;
      stream.push(null);
    });
    try {
      yield* stream as AsyncIterable<AgentEvent>;
      if (failure) throw failure;
    } finally {
      try {
        await Promise.all([finished, !stream.readableEnded && this.close(transport, true)]);
      } finally {
        this.stream = undefined;
      }
    }
  }

  close(transport: Transport, cancel: boolean): Promise<void> {
    this.abortPending();
    return this.closing ??= transport.close(cancel);
  }
}

abstract class Adapter implements AgentAdapter {
  protected readonly sessions = new Map<string, { session: Session; transport: Transport }>();
  readonly manifest: ProviderManifest;

  constructor(protected options: AdapterOptions) {
    this.manifest = options.manifest;
  }

  probe() {
    return probeProvider(this.manifest);
  }

  protected abstract connect(session: Session, opts: SessionSpawnOptions): Promise<Transport>;

  async startSession(options: StartSessionOptions): Promise<string> {
    this.options.signal?.throwIfAborted();
    assertDataPolicyCompatible(options.projectPolicy ?? 'private', this.manifest.defaults.dataPolicy, options.accountPolicy);
    const sessionId = randomUUID();
    const session = new Session({ taskId: options.taskId, sessionId }, this.options);
    const transport = await this.connect(session, {
      resumeSessionId: options.resumeSessionId,
      extraArgs: options.config.extraArgs ?? this.options.extraArgs ?? [],
      cwd: options.worktree.path, env: { ...this.options.spawnOptions?.env, ...options.config.envOverrides },
    });
    if (this.options.signal?.aborted) {
      await session.close(transport, true);
      this.options.signal.throwIfAborted();
    }
    this.sessions.set(sessionId, { session, transport });
    return sessionId;
  }

  async *prompt(sessionId: string, prompt: string): AsyncGenerator<AgentEvent> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error('Unknown session: ' + sessionId);
    try {
      yield* entry.session.run(entry.transport, prompt, entry.session.bindings.signal);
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
    try { await entry.session.close(entry.transport, cancel); }
    finally { this.sessions.delete(sessionId); }
  }

  cancel(sessionId: string): Promise<void> { return this.stop(sessionId, true); }
  closeSession(sessionId: string): Promise<void> { return this.stop(sessionId, false); }
}

export class UniversalAcpAdapter extends Adapter {
  // The pool owns a dedicated adapter. Drop the launch environment and completed
  // turn's closures while the transport retains its remote ID and usage cursor.
  releaseTurn(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.session.rebindContext(entry.session.context, {});
    if (this.sessions.size === 1) this.options = { manifest: this.manifest };
    entry.transport.client?.setIdle(true);
  }

  isSessionAlive(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return !entry?.session.closing && !!entry?.transport.client?.isAlive;
  }

  rebindSession(sessionId: string, { eventSessionId, ...bindings }: TurnBindings & { eventSessionId: string }): void {
    const entry = this.sessions.get(sessionId);
    if (!entry?.transport.client?.isAlive) throw new Error('Unknown or closed session: ' + sessionId);
    entry.session.rebindContext({ taskId: entry.session.context.taskId, sessionId: eventSessionId }, bindings);
    entry.transport.client.setIdle(false);
  }

  onSessionExit(sessionId: string, listener: () => void): () => void {
    const session = this.sessions.get(sessionId)?.session;
    if (!session || !this.isSessionAlive(sessionId)) {
      listener();
      return () => {};
    }
    session.exitListeners.add(listener);
    return () => { session.exitListeners.delete(listener); };
  }

  protected async connect(session: Session, spawnOptions: SessionSpawnOptions): Promise<Transport> {
    const { signal } = session.bindings;
    signal?.throwIfAborted();
    let sessionId: string | undefined;
    let replaying = false;
    let lastUsage: string | undefined;
    let sawBillableUsage = false;
    let emittedOutputTokens = 0;
    let toolInputTokens = 0;
    let toolTurns = 0;
    let baselineContextUsed: number | undefined;
    const gauge: { contextUsed?: number; contextSize?: number } = {};
    const cursor: UsageCursor = { cumulativeUsd: 0 };
    const isBillable = (u: {
      inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; directCostUsd?: number;
    }) => u.inputTokens > 0 || u.outputTokens > 0 || (u.cacheReadTokens ?? 0) > 0
      || (u.cacheWriteTokens ?? 0) > 0 || u.directCostUsd !== undefined;
    const client = new AcpClient({
      ...this.manifest.acp, args: [...this.manifest.acp.args, ...spawnOptions.extraArgs], spawnOptions,
      onExit: () => session.notifyExit(),
      onDiagnostic: (line) => session.diagnostic(line),
      onUpdate: (params) => {
        // Loading may replay prior messages and costs. Do not advance the usage cursor either.
        if (replaying) return;
        if (!sessionId || params.sessionId !== sessionId) return;
        for (const event of normalizeAcpUpdate(params, session.context, cursor)) {
          if (event.kind === 'usage') {
            if (event.usage.contextUsed !== undefined) gauge.contextUsed = event.usage.contextUsed;
            if (event.usage.contextSize !== undefined) gauge.contextSize = event.usage.contextSize;
            if (!isBillable(event.usage)) continue;
            sawBillableUsage = true;
            lastUsage = JSON.stringify(event.usage);
          } else if (event.kind === 'message') {
            emittedOutputTokens += estimateTextTokens(event.text);
          } else if (event.kind === 'tool_call') {
            emittedOutputTokens += estimateTextTokens(event.name) + estimateTextTokens(JSON.stringify(event.input ?? ''));
          } else if (event.kind === 'tool_result') {
            toolInputTokens += estimateTextTokens(JSON.stringify(event.output ?? ''));
            toolTurns++;
          }
          session.emit(event);
        }
      },
      onPermissionRequest: async (params) => !sessionId || params.sessionId !== sessionId
        ? 'cancelled' : session.permission(params, session.bindings.onPermissionRequest),
    });
    // Cancellation can arrive before startSession has returned a local session ID.
    const abort = () => { void client.close().catch(() => undefined); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.initialize();
      const caps = client.peerCapabilities;
      const supportsLoad = caps.loadSession === true;
      const supportsResume = Boolean(fields(caps.sessionCapabilities).resume);
      const { resumeSessionId, cwd } = spawnOptions;
      if (resumeSessionId && (supportsLoad || supportsResume)) {
        replaying = true;
        sessionId = resumeSessionId;
        try {
          if (supportsLoad) await client.loadSession({ sessionId, cwd });
          else await client.resumeSession({ sessionId, cwd });
        } catch {
          signal?.throwIfAborted();
          sessionId = undefined;
          session.diagnostic('未能恢复历史会话，已自动开启新会话');
        } finally {
          await Promise.resolve();
          replaying = false;
        }
      }
      const resumed = sessionId !== undefined;
      sessionId ??= (await client.newSession({ cwd })).sessionId;
      const remote = { sessionId };
      this.options.onProviderSessionId?.(sessionId);
      this.options.onSessionResumed?.(resumed);
      return {
        client,
        async prompt(prompt) {
          lastUsage = undefined;
          sawBillableUsage = false;
          emittedOutputTokens = 0;
          toolInputTokens = 0;
          toolTurns = 0;
          gauge.contextUsed = undefined;
          gauge.contextSize = undefined;
          const { signal, timeoutMs, idleTimeoutMs } = session.bindings;
          const result = await client.prompt({ sessionId: remote.sessionId, prompt, signal, timeoutMs, idleTimeoutMs });
          const usage = extractUsage(result, cursor);
          if (usage) {
            if (usage.contextUsed !== undefined) gauge.contextUsed = usage.contextUsed;
            if (usage.contextSize !== undefined) gauge.contextSize = usage.contextSize;
            if (isBillable(usage) && JSON.stringify(usage) !== lastUsage) {
              sawBillableUsage = true;
              session.emit(agentEvent(session.context, { kind: 'usage', usage }));
            }
          }
          if (result.stopReason === 'cancelled') return 'cancelled' as const;
          if (result.stopReason !== undefined && result.stopReason !== 'end_turn') {
            throw new Error('ACP prompt stopped: ' + String(result.stopReason));
          }
          // Fallback for minimal ACP bridges (such as @deepseek-ai/dsh-acp) or gauge-only updates
          // that omit token breakdowns on the wire.
          if (!sawBillableUsage && (emittedOutputTokens > 0 || (gauge.contextUsed ?? 0) > (baselineContextUsed ?? 0))) {
            const promptTokens = estimateTextTokens(prompt) + toolInputTokens;
            const outputTokens = Math.max(1, emittedOutputTokens);
            const deltaGauge = gauge.contextUsed !== undefined && gauge.contextUsed > (baselineContextUsed ?? 0)
              ? gauge.contextUsed - (baselineContextUsed ?? 0) : undefined;
            const inputTokens = deltaGauge !== undefined
              ? Math.max(promptTokens, deltaGauge - outputTokens)
              : promptTokens * Math.max(1, toolTurns + 1);
            baselineContextUsed = gauge.contextUsed ?? ((baselineContextUsed ?? 0) + inputTokens + outputTokens);
            session.emit(agentEvent(session.context, {
              kind: 'usage',
              usage: {
                inputTokens,
                outputTokens,
                ...(gauge.contextUsed !== undefined && { contextUsed: gauge.contextUsed }),
                ...(gauge.contextSize !== undefined && { contextSize: gauge.contextSize }),
              },
            }));
          } else if (gauge.contextUsed !== undefined) {
            baselineContextUsed = gauge.contextUsed;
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

  protected async connect(session: Session, opts: SessionSpawnOptions): Promise<Transport> {
    const command = this.manifest.headless;
    if (!command) throw new ProviderUnavailableError(this.manifest.id, 'No headless command configured');
    let child: ChildProcess | undefined;
    const options = this.options;
    const close = async () => { if (child) await killProcessTree(child); };
    return {
      async prompt(prompt) {
        options.signal?.throwIfAborted();
        const proc = spawnSafeProcess(command.command, [...command.args, ...opts.extraArgs, prompt], opts);
        child = proc;
        // One invocation is one turn. Claude's final aggregate supersedes the
        // provisional usage on assistant messages, including tool rounds.
        let usage: Extract<AgentEvent, { kind: 'usage' }> | undefined;
        let failure: string | undefined;
        readLines(proc.stderr, (line) => session.diagnostic(line));
        readLines(proc.stdout, (line) => {
          try {
            for (const event of normalizeHeadlessLine(line, session.context)) {
              if (event.kind === 'usage') usage = event;
              else if (event.kind === 'diagnostic' && event.level === 'error') failure ??= event.message;
              else session.emit(event);
            }
          } catch {
            failure ??= 'Invalid headless event';
          }
        });
        try {
          await runWithTimeout('Headless prompt', options, (activity) => new Promise<void>((resolve, reject) => {
            proc.stdout.on('data', activity);
            proc.stderr.on('data', activity);
            proc.once('error', reject);
            proc.once('close', (code, signal) => code === 0 && !failure ? resolve()
              : reject(new Error(failure ?? 'Headless process exited: ' + (signal ?? code))));
            proc.stdin.end();
          }), close);
        } finally {
          if (usage) session.emit(usage);
          child = undefined;
        }
      },
      close,
    };
  }
}
