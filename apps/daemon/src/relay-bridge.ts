import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { z } from 'zod';
import {
  workerMethods, type AgentDeskOrchestrator, type RemoteWorkerTransport, type WorkerInput, type WorkerMethod, type WorkerOutput,
} from '@agentdesk/core';
import {
  AgentDeskError, peerNodeId, PROTOCOL_VERSION as version, type AgentEvent, type JsonValue, type NodeDescriptor,
  type NodeId, type PermissionDecision, type RelayMessage,
} from '@agentdesk/shared';
import {
  decodeRelayMessage, encodeRelayMessage, HttpProxyRequestSchema, HttpProxyResponseSchema,
  MAX_RELAY_FRAME_BYTES, RELAY_CLOSE_CODES, RELAY_FRAME_BUDGET as frameBudget,
} from '@agentdesk/relay-protocol';

export interface RelayBridgeOptions {
  url: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
}

function cfAccessCredentials(cfAccessClientId?: string, cfAccessClientSecret?: string) {
  if (cfAccessClientId === undefined && cfAccessClientSecret === undefined) return undefined;
  if (cfAccessClientId === undefined || cfAccessClientSecret === undefined) {
    throw new Error('Set both AGENTDESK_CF_ACCESS_CLIENT_ID and AGENTDESK_CF_ACCESS_CLIENT_SECRET');
  }
  // Allow only a single visible ASCII value per header. Never echo credentials in errors.
  for (const value of [cfAccessClientId, cfAccessClientSecret]) {
    if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value) || value.includes(',')) {
      throw new Error('Cloudflare Access client ID and secret must be non-blank single tokens without whitespace');
    }
  }
  return { cfAccessClientId, cfAccessClientSecret };
}

export function relayFromEnv(env: NodeJS.ProcessEnv = process.env): RelayBridgeOptions | undefined {
  const { AGENTDESK_RELAY_URL: url, AGENTDESK_RELAY_TOKEN: token } = env;
  const access = cfAccessCredentials(env.AGENTDESK_CF_ACCESS_CLIENT_ID, env.AGENTDESK_CF_ACCESS_CLIENT_SECRET);
  if (!url && !token && !access) return undefined;
  if (!url || !token) throw new Error('Set both AGENTDESK_RELAY_URL and AGENTDESK_RELAY_TOKEN');
  return { url, token, ...access };
}

export function relayConfig(options: RelayBridgeOptions) {
  const delay = z.number().int().positive().max(2_147_483_647);
  const min = delay.parse(options.reconnectMinMs ?? 1000);
  const max = delay.min(min).parse(options.reconnectMaxMs ?? 30_000);
  if (!URL.canParse(options.url)) throw new Error('Invalid relay URL');
  const url = new URL(options.url);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'wss:' && !(local && url.protocol === 'ws:')) {
    throw new Error('Remote relay connections require wss://');
  }
  if (url.username || url.password || url.search || url.hash || !/^\S+$/.test(options.token)) {
    throw new Error('Use a relay URL without credentials, query or fragment and a separate token');
  }
  url.pathname = url.pathname.replace(/\/(?:ws\/daemon\/?)?$/, '') + '/ws/daemon';
  const access = cfAccessCredentials(options.cfAccessClientId, options.cfAccessClientSecret);
  const headers = access && {
    'CF-Access-Client-Id': access.cfAccessClientId,
    'CF-Access-Client-Secret': access.cfAccessClientSecret,
  };
  return { url, token: options.token, min, max, headers };
}

type Rpc = Extract<RelayMessage, { type: 'rpc_request' }>;

// Keep outbound messages compatible with 4 MiB peers even when the local
// transport accepts larger frames. Measure the entire UTF-8 envelope.
const tooLarge = {
  status: 413, contentType: 'application/json',
  body: { error: 'PAYLOAD_TOO_LARGE', message: 'Relay response too large. Use pagination, a smaller limit or a narrower diff.' },
};

function compact(frame: RelayMessage): RelayMessage | undefined {
  switch (frame.type) {
    case 'rpc_response': return { ...frame, response: { result: tooLarge } };
    case 'task_updated': {
      const { id, projectId, status, createdAt, updatedAt, nodeId, title, canPrompt, canOpenTerminal, permissionMode,
        raceId, planId, providerId, mergedTargetCommit, autoReviewRound, verificationStatus, reviewSeverity } = frame.task;
      return { ...frame, task: {
        id, projectId, status, createdAt, updatedAt, nodeId, canPrompt, canOpenTerminal, permissionMode,
        raceId, planId, providerId, mergedTargetCommit, autoReviewRound, verificationStatus, reviewSeverity,
        title: title.trim().slice(0, 256), prompt: '[Truncated by relay]', dependsOnTaskIds: [], writeScope: [],
      } };
    }
    case 'approval_decision': return { ...frame, decision: { ...frame.decision, reason: 'Truncated by relay' } };
    case 'approval_request':
    case 'event_push': {
      // Never offer approval of a partially visible command.
      const { taskId, sessionId, timestamp } = frame.type === 'event_push' ? frame.event : frame.request;
      return {
        type: 'event_push', version, truncated: true, seq: frame.type === 'event_push' ? frame.seq : undefined,
        event: { kind: 'diagnostic', taskId, sessionId, timestamp, level: 'warning',
          message: 'Truncated by relay. Inspect the full event on the local daemon.' },
      };
    }
  }
}

type WorkerResponse = Extract<RelayMessage, { type: 'worker_rpc_response' }>['response'];

export class RelayBridge implements RemoteWorkerTransport {
  private readonly pending = new Map<string, (response: WorkerResponse) => void>();
  private readonly streams = new Map<string, (event: AgentEvent) => void>();
  private socket?: WebSocket;
  private reconnect?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private node?: NodeDescriptor;
  private readonly peerNodeId: NodeId;
  private attempts = 0;

  constructor(
    private readonly config: ReturnType<typeof relayConfig>,
    private readonly app: FastifyInstance,
    private readonly orchestrator: AgentDeskOrchestrator,
    private readonly localToken?: string,
    private readonly broadcast?: (frame: unknown) => void,
    localNodeId: NodeId = 'local-win',
  ) {
    this.peerNodeId = peerNodeId(localNodeId);
  }

  isNodeOnline(id: NodeId) {
    return id === this.peerNodeId && this.socket?.readyState === WebSocket.OPEN &&
      this.orchestrator.store.getNode(id)?.status === 'online';
  }

  private presence(node: NodeDescriptor) {
    if (node.status !== 'online') this.rejectPending();
    const previous = this.orchestrator.store.getNode(node.id);
    this.orchestrator.store.upsertNode(node);
    if (previous?.status !== node.status) this.orchestrator.refreshNodeTasks(node.id);
    this.broadcast?.({ type: 'node_heartbeat', version, node });
  }

  private rejectPending() {
    for (const finish of this.pending.values()) finish({ error: { code: -32001, message: 'Target worker node is offline' } });
  }

  private offline() {
    this.rejectPending();
    const peer = this.orchestrator.store.getNode(this.peerNodeId);
    if (peer && peer.status !== 'offline') this.presence({ ...peer, status: 'offline' });
  }

  listen(id: string, receive: (event: AgentEvent) => void) {
    this.streams.set(id, receive);
    return () => { this.streams.delete(id); };
  }

  decide(targetNodeId: NodeId, decision: PermissionDecision) {
    this.send({ type: 'worker_permission_decision', version, targetNodeId, decision });
  }

  async probeProviders(node: NodeId, providerId?: string) {
    const results = await this.call(node, 'probe_providers', { providerId });
    return Object.entries(results).map(([providerId, result]) => ({ providerId, ...result }));
  }

  inspectRepository(node: NodeId, repoPath: string) { return this.call(node, 'inspect_repository', { repoPath }); }

  private rpc(targetNodeId: NodeId, method: string, params: Record<string, JsonValue>): Promise<JsonValue> {
    if (!this.isNodeOnline(targetNodeId)) return Promise.reject(new AgentDeskError('INVALID_STATE', 'Target worker node is offline'));
    const requestId = randomUUID();
    const data = encodeRelayMessage({ type: 'worker_rpc_request', version, requestId, targetNodeId, method, params });
    if (Buffer.byteLength(data) > frameBudget) return Promise.reject(new AgentDeskError('INVALID_INPUT', 'Worker payload too large'));
    return new Promise((resolve, reject) => {
      const timeout = method === 'run_turn' ? 3_600_000 : 120_000;
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new AgentDeskError('INVALID_STATE', 'Worker RPC timeout: ' + method));
      }, timeout);
      this.pending.set(requestId, response => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        if ('result' in response) resolve(response.result);
        else reject(new AgentDeskError(response.error.code === -32003 ? 'PRIVACY_POLICY_VIOLATION' : 'INVALID_STATE', response.error.message));
      });
      if (!this.socket || this.socket.bufferedAmount > MAX_RELAY_FRAME_BYTES) this.socket?.terminate();
      else this.socket.send(data);
    });
  }

  async call<M extends WorkerMethod>(node: NodeId, method: M, input: WorkerInput<M>): Promise<WorkerOutput<M>> {
    const json = JSON.stringify(workerMethods[method].input.parse(input));
    let params = JSON.parse(json);
    if (Buffer.byteLength(json) > frameBudget - 1024) {
      const transfer = randomUUID();
      const bytes = Buffer.from(json);
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        await this.rpc(node, 'upload_params', { transfer, offset, data: bytes.subarray(offset, offset + 1024 * 1024).toString('base64') });
      }
      params = { transfer };
    }
    let result = await this.rpc(node, method, params);
    const segmented = z.object({ transfer: z.string().uuid(), size: z.number().int().positive() }).strict().safeParse(result);
    if (segmented.success) {
      const { transfer, size } = segmented.data;
      const parts: Buffer[] = [];
      for (let offset = 0; offset < size;) {
        const data = await this.rpc(node, 'download_result', { transfer, offset });
        const bytes = Buffer.from(z.string().parse(data), 'base64');
        if (!bytes.length || offset + bytes.length > size) throw new Error('Invalid worker response chunk');
        parts.push(bytes);
        offset += bytes.length;
      }
      result = JSON.parse(Buffer.concat(parts).toString('utf8'));
    }
    return workerMethods[method].output.parse(result) as WorkerOutput<M>;
  }

  // The server owns the heartbeat schedule and the SQLite node record.
  heartbeat(node: NodeDescriptor) {
    this.node = node;
    if (!this.unsubscribe) {
      this.unsubscribe = this.orchestrator.subscribe(frame => this.send(frame));
      this.connect();
    } else {
      this.send({ type: 'heartbeat', version, node });
    }
  }

  private connect() {
    const socket = new WebSocket(this.config.url, {
      headers: this.config.headers, followRedirects: false,
      handshakeTimeout: 10_000, maxPayload: MAX_RELAY_FRAME_BYTES, perMessageDeflate: false,
    });
    this.socket = socket;
    socket.once('open', () => {
      if (this.socket !== socket || !this.node) return;
      this.send({ type: 'auth', version, token: this.config.token, nodeId: this.node.id });
      this.send({ type: 'heartbeat', version, node: this.node });
      let alive = true;
      socket.on('pong', () => { alive = true; this.attempts = 0; });
      this.watchdog = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, 20_000);
      this.watchdog.unref();
    });
    socket.on('message', (data, binary) => {
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (binary) throw new Error('Expected text');
        const frame = decodeRelayMessage(data.toString('utf8'));
        if (frame.type === 'heartbeat' && frame.node.id === this.peerNodeId) {
          this.presence(frame.node);
        } else if (frame.type === 'worker_rpc_response') {
          this.pending.get(frame.requestId)?.(frame.response);
        } else if (frame.type === 'worker_event' || frame.type === 'worker_permission_request') {
          if (frame.nodeId !== this.peerNodeId) throw new Error('Wrong worker node');
          const event: AgentEvent = frame.type === 'worker_event' ? frame.event : { ...frame.request, kind: 'permission_request' };
          this.streams.get(event.sessionId)?.(event);
        } else if (frame.type === 'rpc_request') {
          void this.proxy(socket, frame);
        } else if (frame.type === 'approval_decision') {
          // A competing decision may have already won the transaction.
          try { this.orchestrator.decideApproval(frame.decision, 'mobile'); }
          catch { /* A stale approval must not interrupt unrelated requests. */ }
        } else throw new Error('Unexpected relay frame');
      } catch { socket.close(RELAY_CLOSE_CODES.INVALID_FRAME, 'Invalid relay frame'); }
    });
    socket.on('error', () => socket.terminate());
    socket.once('close', code => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.offline();
      clearInterval(this.watchdog);
      // Do not fight a newer authenticated daemon for ownership of the tunnel.
      if (code === RELAY_CLOSE_CODES.DAEMON_REPLACED) return;
      const delay = Math.min(this.config.max, this.config.min * 2 ** this.attempts++);
      this.reconnect = setTimeout(() => this.connect(), delay);
      this.reconnect.unref();
    });
  }

  send(frame: RelayMessage) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    // Legacy relay peers validate task keys strictly. New settings are synchronized over REST.
    if (frame.type === 'task_updated') {
      const { department: _, useMemory: _memory, ...task } = frame.task;
      frame = { ...frame, task };
    }
    let data = encodeRelayMessage(frame);
    if (Buffer.byteLength(data, 'utf8') > frameBudget) {
      const fallback = compact(frame);
      if (!fallback) return;
      data = encodeRelayMessage(fallback);
      if (Buffer.byteLength(data, 'utf8') > frameBudget) return;
    }
    if (socket.bufferedAmount > MAX_RELAY_FRAME_BYTES) {
      socket.terminate();
      return;
    }
    socket.send(data);
  }

  private async proxy(socket: WebSocket, { requestId, method, params }: Rpc) {
    const respond = (response: Extract<RelayMessage, { type: 'rpc_response' }>['response']) => {
      // A slow local request must never respond on a successor's connection.
      if (socket === this.socket) this.send({ type: 'rpc_response', version, requestId, response });
    };
    try {
      const parsed = HttpProxyRequestSchema.safeParse(params);
      if (method !== 'http_proxy' || !parsed.success) {
        return respond({ error: { code: -32602, message: 'Invalid HTTP proxy request' } });
      }
      const { method: verb, path, query, body, idempotencyKey, respondAsync } = parsed.data;
      const result = await this.app.inject({
        method: verb, url: path + (query ? '?' + query.replace(/^\?/, '') : ''),
        headers: {
          host: '127.0.0.1', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
          ...(respondAsync && { prefer: 'respond-async' }),
          ...(this.localToken && { authorization: 'Bearer ' + this.localToken }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      if (result.rawPayload.length > frameBudget) return respond({ result: tooLarge });
      const contentType = result.headers['content-type'];
      const response = HttpProxyResponseSchema.parse({
        status: result.statusCode,
        ...(result.headers['x-has-more'] !== undefined && { hasMore: result.headers['x-has-more'] === 'true' }),
        ...(typeof contentType === 'string' ? { contentType } : {}),
        ...(result.body ? { body: JSON.parse(result.body) } : {}),
      });
      respond({ result: response });
    } catch {
      respond({ error: { code: -32603, message: 'Local request failed' } });
    }
  }

  close() {
    clearTimeout(this.reconnect);
    clearInterval(this.watchdog);
    this.unsubscribe?.();
    const socket = this.socket;
    this.socket = undefined;
    this.offline();
    socket?.terminate();
  }
}
