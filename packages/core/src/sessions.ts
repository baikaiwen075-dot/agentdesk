import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { HeadlessJsonAdapter, UniversalAcpAdapter, type AdapterOptions } from '@agentdesk/acp-runtime';
import {
  AgentDeskError, PermissionDeniedError, ProviderUnavailableError, PROTOCOL_VERSION,
  type InvalidationResource, type AgentAdapter, type AgentEvent, type CompiledWorkspaceConfig, type DataPolicy, type PermissionDecision,
  type PermissionRequest, type Project, type ProviderManifest, type RoleProfile, type WorktreeInfo,
} from '@agentdesk/shared';
import { calculateUsageCostUsd } from './cost-calculator.js';
import { PermissionGate } from './permission-gate.js';
import { isQuotaLimitMessage } from './quota-fallback.js';
import { assessReviewVerdict } from './review-verdict.js';
import type { AgentDeskStore, DecisionChannel, StoredTask } from './store.js';

export type AdapterFactory = (provider: ProviderManifest, options: AdapterOptions) => AgentAdapter;
export type OrchestrationMessage =
  | { type: 'resource_invalidated'; resource: InvalidationResource }
  | { type: 'task_updated'; task: StoredTask }
  | { type: 'task_deleted'; taskId: string }
  | { type: 'event_push'; event: AgentEvent; seq?: number }
  | { type: 'approval_request'; request: PermissionRequest }
  | { type: 'approval_decision'; decision: PermissionDecision };

export interface SessionOptions {
  coalesceMs?: number;
  warmPoolTtlMs?: number;
  warmPoolMaxSize?: number;
  adapterFactory?: AdapterFactory;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  approvalTimeoutMs?: number;
  accountPolicies?: Readonly<Record<string, DataPolicy>>;
}

export class AgentTurnError extends Error {
  constructor(readonly status: 'failed' | 'cancelled', readonly quotaExceeded = false) {
    super(quotaExceeded ? 'Agent session failed: provider quota or rate limit exceeded' : 'Agent session ' + status);
  }
}

class QuotaProviderUnavailableError extends ProviderUnavailableError {}

export function isQuotaFailure(error: unknown): boolean {
  return error instanceof QuotaProviderUnavailableError ||
    (error instanceof AgentTurnError && error.status === 'failed' && error.quotaExceeded);
}

interface LiveSession {
  adapter: UniversalAcpAdapter;
  adapterSessionId: string;
  providerSessionId?: string;
}

interface Turn {
  warm?: LiveSession;
  parkSession?: (session: LiveSession) => Promise<boolean>;
  adapterFactory?: AdapterFactory;
  task: StoredTask;
  project: Project;
  provider: ProviderManifest;
  worktree: WorktreeInfo;
  config: CompiledWorkspaceConfig;
  profile: RoleProfile;
  prompt: string;
  resumeSessionId?: string;
  conversation?: string;
  signal: AbortSignal;
  readOnly?: boolean;
  followUps?: string[];
}

type Listener = (message: OrchestrationMessage & { version: typeof PROTOCOL_VERSION }) => void;
interface ActiveSession {
  adapter: AgentAdapter;
  id: string;
  readOnly?: boolean;
  queue?: string[];
  followUps?: string[];
  stopping?: Promise<void>;
}
const now = () => new Date().toISOString();

type Message = Extract<AgentEvent, { kind: 'message' }>;

class MessageCoalescer {
  private pending?: Message;
  private timer?: NodeJS.Timeout;
  private failure?: Error;

  constructor(private readonly ms: number, private readonly push: (event: Message) => void) {}

  append(event: Message) {
    if (this.ms <= 0) return this.push(event);
    const prior = this.pending;
    if (prior && prior.taskId === event.taskId && prior.sessionId === event.sessionId
      && (prior.channel ?? 'output') === (event.channel ?? 'output')) {
      prior.text += event.text;
    } else {
      this.flush();
      this.pending = { ...event };
    }
    if (this.pending && this.pending.text.length >= 4096) this.flush();
    else this.timer ??= setTimeout(this.flushDeferred, this.ms).unref();
  }

  // Timer and AbortSignal listeners cannot throw into the consuming async iterator.
  readonly flushDeferred = () => {
    try { this.flush(); }
    catch (error) { this.failure = error instanceof Error ? error : new Error(String(error)); }
  };

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.failure) throw this.failure;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) this.push(pending);
  }
}

// Provider errors may include argv, credentials or entire JSON payloads. Only
// expose recognized causes, never an arbitrary line from a child process.
function startupReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'ENOENT' || /ENOENT|executable not found/i.test(message)) return 'Executable not found (ENOENT). Check PATH';
  if (code === 'EACCES' || code === 'EPERM' || /EACCES|EPERM|permission denied/i.test(message)) return 'Permission denied. Check executable access';
  if (/protocolVersion|protocol (?:version|mismatch)/i.test(message)) return 'Missing or incompatible ACP protocolVersion. Expected v1';
  if (/shim|executable name|native agent executable/i.test(message)) return 'Invalid executable or unsupported Node shim';
  if (/timed out|timeout/i.test(message)) return 'ACP handshake timed out';
  if (error instanceof SyntaxError || /JSON|invalid ACP response|missing ACP sessionId/i.test(message)) return 'Invalid JSON or ACP handshake response';
  if (/exited/i.test(message)) return 'Provider exited during the ACP handshake';
  if (/unauthorized|authentication|api key|login/i.test(message)) return 'Check provider authentication';
  if (/headless command/i.test(message)) return 'No headless command configured';
  return 'Check provider command and ACP configuration';
}

export class AgentSessions {
  private readonly listeners = new Set<Listener>();
  private readonly sessions = new Map<string, ActiveSession>();
  private lastStream?: MessageCoalescer;
  private readonly budgetRequests = new Set<string>();
  readonly gate: PermissionGate;

  constructor(
    private readonly store: AgentDeskStore, private readonly options: SessionOptions,
    private readonly onPlanChange?: (planId: string) => void,
    private readonly canPromptTask?: (task: StoredTask) => boolean,
    private readonly localNodeId: StoredTask['nodeId'] = 'local-win',
    private readonly preserveTaskStatus?: (taskId: string) => boolean,
  ) {
    this.gate = new PermissionGate({
      timeoutMs: options.approvalTimeoutMs,
      onApprovalRequested: (request) => {
        store.createApproval(request);
        if (!this.preserveTaskStatus?.(request.taskId)) this.update(request.taskId, { status: 'awaiting_approval' });
        this.emit({ type: 'approval_request', request });
      },
    });
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(message: OrchestrationMessage) {
    for (const listener of this.listeners) {
      try { listener({ ...message, version: PROTOCOL_VERSION }); }
      catch { /* A disconnected observer cannot interrupt a task. */ }
    }
  }

  canPrompt(taskId: string) { return this.sessions.get(taskId)?.queue !== undefined; }
  isBudgetRequest(requestId: string) { return this.budgetRequests.has(requestId); }
  isReadOnlySession(taskId: string) { return !!this.sessions.get(taskId)?.readOnly; }

  taskView(task: StoredTask) {
    return {
      ...task,
      reviewSeverity: task.reviewSummary ? assessReviewVerdict(task.reviewSummary).severity : undefined,
      canPrompt: this.canPromptTask?.(task) ?? this.canPrompt(task.id),
      canOpenTerminal: task.nodeId === this.localNodeId && !!task.worktreePath && existsSync(task.worktreePath),
    };
  }

  publishTask(task: StoredTask) {
    this.emit({ type: 'task_updated', task: this.taskView(task) });
  }

  publishTaskDeleted(taskId: string) {
    this.emit({ type: 'task_deleted', taskId });
  }

  update(id: string, patch: Parameters<AgentDeskStore['updateTask']>[1]) {
    const task = this.store.updateTask(id, patch);
    this.publishTask(task);
    if (patch.status && task.planId) this.onPlanChange?.(task.planId);
    return task;
  }

  // seq is global across tasks. An interleaved stream also ends the previous
  // burst, but a deferred write error must still reach the originating turn.
  private switchStream(next?: MessageCoalescer) {
    if (this.lastStream === next) return;
    const previous = this.lastStream;
    this.lastStream = next;
    previous?.flushDeferred();
  }

  private push(event: AgentEvent) {
    const stored = this.store.appendEvent(event);
    this.emit({ type: 'event_push', ...stored });
  }

  private recordUsage(turn: Turn, event: Extract<AgentEvent, { kind: 'usage' }>, adapter: AgentAdapter, direct: boolean) {
    const { billingMode, pricingPer1MTokens } = turn.provider.defaults;
    // A final token breakdown often follows the cumulative cost frame for the same turn.
    const estimatedCostUsd = billingMode !== 'api' ? undefined
      : direct ? event.usage.directCostUsd ?? 0 : calculateUsageCostUsd(event.usage, pricingPer1MTokens);
    const stored = this.store.transaction(() => {
      const stored = this.store.appendEvent(event);
      this.store.recordUsage({
        projectId: turn.project.id, taskId: event.taskId, sessionId: event.sessionId, providerId: turn.provider.id,
        usage: event.usage, billingMode, estimatedCostUsd, recordedAt: event.timestamp,
        source: adapter instanceof HeadlessJsonAdapter || (turn.adapterFactory && turn.provider.tier === 'L2' && turn.provider.headless) ? 'headless' : 'acp',
      });
      return stored;
    });
    this.emit({ type: 'event_push', ...stored });
    return estimatedCostUsd;
  }

  diagnostic(taskId: string, message: string, level: 'info' | 'warning' | 'error' = 'info') {
    this.switchStream();
    this.push({ taskId, sessionId: 'orchestrator', timestamp: now(), kind: 'diagnostic', level, message });
  }

  recordReport(task: StoredTask, providerId: string, worktreePath: string, text: string) {
    this.switchStream();
    const session = this.store.createSession({
      id: randomUUID(), taskId: task.id, providerId, nodeId: task.nodeId, worktreePath,
    });
    this.push({ taskId: task.id, sessionId: session.id, timestamp: now(), kind: 'message', channel: 'output', text });
    this.store.endSession(session.id, 0);
  }

  decide(decision: PermissionDecision, via: DecisionChannel) {
    const record = this.store.transaction(() => {
      const saved = this.store.decideApproval(decision, via);
      if (!this.gate.resolveDecision(decision)) throw new AgentDeskError('INVALID_STATE', 'Approval is no longer pending');
      return saved;
    });
    this.emit({ type: 'approval_decision', decision });
    return record;
  }

  private async permission(turn: Turn, request: PermissionRequest, signal: AbortSignal, budget = false) {
    const { task, worktree, profile } = turn;
    const latest = this.store.getTask(task.id) ?? task;
    const permissionMode = !turn.readOnly && !budget ? (latest.permissionMode ?? turn.project.permissionMode) : undefined;
    const policy = { ...profile.permissionPolicy };
    // The worker promotes unsafe filesystem targets to high risk after inspecting real links.
    if (task.nodeId !== this.localNodeId && (!permissionMode || permissionMode === 'review')) policy.high = 'deny';
    if (turn.readOnly) {
      // Planners and reviewers only need low-risk reads inside their isolated scratch directory.
      policy.medium = policy.high = 'deny';
      if (request.action !== 'read_file') policy.low = 'deny';
    }
    if (budget) policy.medium = 'ask';
    const decision = await this.gate.requestPermission(request, {
      workspaceMode: turn.readOnly ? undefined : turn.project.workspaceMode,
      referencesPath: turn.readOnly ? undefined : turn.project.repoPath,
      permissionMode,
      roleProfile: { permissionPolicy: policy }, worktreePath: worktree.path, writeScope: task.writeScope, signal,
    });
    let record = this.store.getApproval(request.id);
    // Immediate policy decisions also need the gate's effective risk in the durable audit log.
    if (!record) record = this.store.createApproval(this.gate.getRequest(request.id) ?? request);
    if (!record.decision) {
      this.store.decideApproval(decision, 'policy');
      this.emit({ type: 'approval_decision', decision });
    }
    if (!turn.signal.aborted && !this.gate.listPending().some((p) => p.taskId === task.id)
      && this.store.requireTask(task.id).status === 'awaiting_approval') {
      this.update(task.id, { status: turn.readOnly ? task.status : 'running' });
    }
    return decision;
  }

  followUp(taskId: string, prompt: string) {
    const session = this.sessions.get(taskId);
    if (!session?.queue) throw new AgentDeskError('INVALID_STATE', 'No active execution session');
    if (!prompt.trim()) throw new AgentDeskError('INVALID_INPUT', 'Empty prompt');
    this.switchStream();
    // ACP only supports one outstanding prompt per session. Drain subsequent turns in order.
    session.queue.push(prompt);
    session.followUps?.push(prompt);
    this.diagnostic(taskId, '追加对话指令：\n' + prompt.trim());
  }

  async cancel(taskId: string) {
    this.switchStream();
    this.gate.cancelTaskPending(taskId);
    const session = this.sessions.get(taskId);
    if (session) {
      session.queue = undefined;
      await (session.stopping ??= session.adapter.cancel(session.id));
    }
  }

  // Only transport failures can trigger handoff. Permission, budget and
  // persistence errors in the consumer must never be interpreted as quota.
  private async *prompt(adapter: AgentAdapter, id: string, prompt: string, signal: AbortSignal) {
    try {
      yield* adapter.prompt(id, prompt);
    } catch (error) {
      if (!signal.aborted && error instanceof Error && error.name !== 'AbortError'
        && (!(error instanceof AgentDeskError) || error instanceof ProviderUnavailableError)
        && isQuotaLimitMessage(error.message)) throw new AgentTurnError('failed', true);
      throw error;
    }
  }

  async run(turn: Turn): Promise<string> {
    const { task, provider, signal, project, worktree, config } = turn;
    const taskId = task.id;
    signal.throwIfAborted();
    const handled = new Set<string>();
    const waiting = new Set<Promise<PermissionDecision>>();
    const ended = new AbortController();
    let budgetPause: Promise<boolean> | undefined;
    const requiresCost = task.budgetLimitUsd !== undefined && provider.defaults.billingMode === 'api'
      && !provider.defaults.pricingPer1MTokens;
    const unpriced = 'Cannot enforce API budget for ' + provider.id + ' without pricingPer1MTokens or direct USD cost';
    let direct = false;
    if (requiresCost) this.diagnostic(taskId, unpriced, 'warning');
    const messages = new MessageCoalescer(this.options.coalesceMs ?? 120, event => this.push(event));
    let eventSessionId: string;
    const onPermissionRequest = (request: PermissionRequest, adapterSignal: AbortSignal = signal) => {
      this.switchStream(messages);
      messages.flush();
      if (request.taskId !== taskId || request.sessionId !== eventSessionId) throw new Error('Invalid permission identity');
      handled.add(request.id);
      const result = (async () => {
        const toolSignal = AbortSignal.any([signal, adapterSignal, ended.signal]);
        const deny = (reason: string): PermissionDecision => ({
          requestId: request.id, decision: 'deny', decidedBy: 'policy:deny', reason, decidedAt: now(),
        });
        // Process preceding usage frames before authorizing the next tool.
        await setImmediate();
        if (toolSignal.aborted) return deny('Task cancelled');
        if (requiresCost && !direct) return deny(unpriced);
        if (budgetPause && !await budgetPause) return deny('Task budget exceeded');
        const decision = await this.permission(turn, request, toolSignal);
        if (decision.decision !== 'allow') return decision;
        // An operator may have approved the tool after a new cost limit was reached.
        // Recheck at the adapter boundary, including pauses that replace the one we awaited.
        while (budgetPause) {
          const pause = budgetPause;
          if (!await pause) return deny('Task budget exceeded');
          if (pause === budgetPause) break;
        }
        return toolSignal.aborted ? deny('Task cancelled') : decision;
      })();
      waiting.add(result);
      const remove = () => waiting.delete(result);
      void result.then(remove, remove);
      return result;
    };
    let providerSessionId: string | undefined;
    let sessionResumed = false;
    const options: AdapterOptions = {
      manifest: provider, signal, onPermissionRequest, spawnOptions: { env: config.envOverrides },
      timeoutMs: this.options.timeoutMs, idleTimeoutMs: this.options.idleTimeoutMs, extraArgs: config.extraArgs,
      onProviderSessionId: (value) => { providerSessionId = value; },
      onSessionResumed: (value) => { sessionResumed = value; },
    };
    let adapter: AgentAdapter;
    let id: string;
    try {
      if (turn.warm) {
        ({ adapter, adapterSessionId: id, providerSessionId } = turn.warm);
        eventSessionId = randomUUID();
        turn.warm.adapter.rebindSession(id, {
          eventSessionId, signal, onPermissionRequest, timeoutMs: options.timeoutMs, idleTimeoutMs: options.idleTimeoutMs,
        });
      } else {
        adapter = (turn.adapterFactory ?? this.options.adapterFactory)?.(provider, options)
          ?? (provider.tier === 'L2' && provider.headless ? new HeadlessJsonAdapter(options) : new UniversalAcpAdapter(options));
        id = await adapter.startSession({
          resumeSessionId: turn.readOnly ? undefined : turn.resumeSessionId,
          taskId, worktree, config, projectPolicy: project.dataPolicy, accountPolicy: this.options.accountPolicies?.[provider.id],
        });
        eventSessionId = id;
      }
    } catch (error) {
      ended.abort();
      if (turn.warm) await turn.warm.adapter.closeSession(turn.warm.adapterSessionId);
      await Promise.allSettled(waiting);
      if (error instanceof AgentDeskError && error.code === 'PRIVACY_POLICY_VIOLATION') throw error;
      if (!signal.aborted && error instanceof Error && isQuotaLimitMessage(error.message)
        && !/ENOENT|EACCES|EPERM|unauthorized|authentication|login/i.test(error.message)) {
        throw new QuotaProviderUnavailableError(provider.id, 'Provider ' + provider.id + ' quota or rate limit exceeded');
      }
      throw new ProviderUnavailableError(provider.id, 'Could not start provider ' + provider.id + '. ' + startupReason(error));
    }

    let initialPrompt = turn.prompt;
    if (!turn.readOnly && !turn.warm && !sessionResumed && turn.conversation) {
      initialPrompt = '<agentdesk_conversation>\n' + turn.conversation + '\n</agentdesk_conversation>\n\n' + initialPrompt;
    }
    if (config.promptPrefix) initialPrompt = config.promptPrefix + '\n' + initialPrompt;
    const queue = [initialPrompt];
    const session: ActiveSession = {
      adapter, id, readOnly: !!turn.readOnly, queue: turn.readOnly ? undefined : queue, followUps: turn.followUps,
    };
    this.sessions.set(taskId, session);
    signal.addEventListener('abort', messages.flushDeferred, { once: true });
    let exitCode = 1;
    let saved = false;
    try {
      this.store.createSession({ id: eventSessionId, taskId, providerId: provider.id, providerSessionId, nodeId: task.nodeId, worktreePath: worktree.path });
      saved = true;
      if (turn.warm) {
        this.switchStream();
        this.push({
          taskId, sessionId: eventSessionId, timestamp: now(), kind: 'diagnostic', level: 'info',
          message: '已命中温热会话池（复用常驻进程与上下文，零冷启动）',
        });
      }
      if (sessionResumed) this.diagnostic(taskId, '已恢复原生会话（' + provider.id + ' · 复用历史上下文与提示词缓存）');
      if (session.queue) this.publishTask(this.store.requireTask(taskId));
      let response = '';
      let cost = task.budgetLimitUsd === undefined ? 0 : this.store.taskCostUsd(taskId);
      let approvedCost = task.budgetLimitUsd;
      while (queue.length) {
        direct = false;
        signal.throwIfAborted();
        let quotaExceeded = false;
        for await (const event of this.prompt(adapter, id, queue.shift()!, signal)) {
          if (event.kind === 'diagnostic' && event.level === 'error' && isQuotaLimitMessage(event.message)) quotaExceeded = true;
          if (event.sessionId !== eventSessionId || event.taskId !== taskId) throw new Error('Invalid event identity');
          this.switchStream(messages);
          if (event.kind === 'message') messages.append(event);
          else messages.flush();
          if (event.kind === 'usage' && event.usage.directCostUsd !== undefined) direct = true;
          const estimatedCostUsd = event.kind === 'usage' ? this.recordUsage(turn, event, adapter, direct) : undefined;
          if (event.kind !== 'usage' && event.kind !== 'message') this.push(event);
          if (signal.aborted) continue;
          if (event.kind === 'message' && turn.readOnly && (!event.channel || event.channel === 'output')) response += event.text;
          if (event.kind === 'status' && (event.status === 'failed' || event.status === 'cancelled')) {
            if (event.status === 'cancelled') exitCode = 130;
            throw new AgentTurnError(event.status, event.status === 'failed' && quotaExceeded);
          }
          // Some injected adapters expose only the stream and decidePermission().
          if (event.kind === 'permission_request' && !handled.has(event.id)) {
            const { kind: _, ...request } = event;
            const decision = await onPermissionRequest(request, signal);
            await adapter.decidePermission(id, decision);
          }
          if (estimatedCostUsd === undefined) continue;
          cost += estimatedCostUsd;
          if (approvedCost !== undefined && cost > approvedCost) {
            const request: PermissionRequest = {
              id: randomUUID(), taskId, sessionId: eventSessionId, timestamp: now(), action: 'run_command', risk: 'medium',
              description: `API cost $${cost} exceeds the approved budget $${approvedCost}. Continue this task?`,
            };
            this.push({ kind: 'permission_request', ...request });
            this.budgetRequests.add(request.id);
            budgetPause = this.permission(turn, request, signal, true)
              .then((decision) => decision.decision === 'allow')
              .finally(() => this.budgetRequests.delete(request.id));
            if (!await budgetPause) throw new PermissionDeniedError(request.id, 'Task budget exceeded');
            budgetPause = undefined;
            approvedCost = cost;
          }
        }
        messages.flush();
        if (requiresCost && !direct && !signal.aborted) throw new Error(unpriced);
      }
      signal.throwIfAborted();
      exitCode = 0;
      return response.trim();
    } finally {
      signal.removeEventListener('abort', messages.flushDeferred);
      if (this.lastStream === messages) this.lastStream = undefined;
      messages.flushDeferred();
      ended.abort();
      this.sessions.delete(taskId);
      if (!turn.readOnly && saved) this.publishTask(this.store.requireTask(taskId));
      this.gate.cancelTaskPending(taskId);
      try {
        if (session.stopping) await session.stopping;
        else if (signal.aborted || exitCode !== 0) await adapter.cancel(id);
        else {
          let parked = false;
          try {
            if (!turn.readOnly && turn.parkSession && adapter instanceof UniversalAcpAdapter && adapter.isSessionAlive(id)) {
              adapter.releaseTurn(id);
              parked = await turn.parkSession({ adapter, adapterSessionId: id, providerSessionId });
            }
          } finally {
            if (!parked) await adapter.closeSession(id);
          }
        }
      } finally {
        await Promise.allSettled(waiting);
        if (saved) this.store.endSession(eventSessionId, signal.aborted ? 130 : exitCode);
        messages.flush();
      }
    }
  }
}
