import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { loadProviderManifests } from '@agentdesk/acp-runtime';
import { WorkerExecutor, type SessionOptions } from '@agentdesk/core';
import {
  decodeRelayMessage, encodeRelayMessage, MAX_RELAY_FRAME_BYTES, RELAY_CLOSE_CODES, RELAY_FRAME_BUDGET,
} from '@agentdesk/relay-protocol';
import {
  AgentDeskError, DAEMON_CREDENTIAL, NodeIdSchema, peerNodeId, PROTOCOL_VERSION as version,
  type JsonValue, type ProviderManifest, type RelayMessage,
} from '@agentdesk/shared';
import { relayConfig, type RelayBridgeOptions } from './relay-bridge.js';

export interface WorkerOptions extends SessionOptions {
  relay?: RelayBridgeOptions;
  nodeId?: string;
  dataDir?: string;
  providersDir?: string;
  providers?: readonly ProviderManifest[];
  heartbeatMs?: number;
}

type Request = Extract<RelayMessage, { type: 'worker_rpc_request' }>;
const transferId = z.object({ transfer: z.string().uuid() }).strict();
const chunk = transferId.extend({ offset: z.number().int().safe().nonnegative() });

// Large JSON values (diffs, file listings and packs) use pull-based chunks.
// Artifact contents use separate file RPCs and never accumulate here.
class Transfers {
  private readonly buffers = new Map<string, { data: Buffer; timer: NodeJS.Timeout }>();

  clear() {
    for (const item of this.buffers.values()) clearTimeout(item.timer);
    this.buffers.clear();
  }

  private take(id: string) {
    const item = this.buffers.get(id);
    if (!item) throw new Error('Unknown transfer');
    clearTimeout(item.timer);
    this.buffers.delete(id);
    return item.data;
  }

  private save(id: string, data: Buffer) {
    const timer = setTimeout(() => this.buffers.delete(id), 120_000).unref();
    this.buffers.set(id, { data, timer });
  }

  async request(executor: WorkerExecutor, { method, params }: Request): Promise<JsonValue> {
    if (method === 'upload_params') {
      const { transfer, offset, data } = chunk.extend({ data: z.string().max(1_400_000) }).parse(params);
      const previous = offset ? this.take(transfer) : Buffer.alloc(0);
      if (previous.length !== offset || this.buffers.has(transfer)) throw new Error('Invalid transfer');
      this.save(transfer, Buffer.concat([previous, Buffer.from(data, 'base64')]));
      return null;
    }
    if (method === 'download_result') {
      const { transfer, offset } = chunk.parse(params);
      const data = this.take(transfer);
      const part = data.subarray(offset, offset + 1024 * 1024);
      if (offset + part.length < data.length) this.save(transfer, data);
      return part.toString('base64');
    }
    const reference = transferId.safeParse(params);
    const input = reference.success ? JSON.parse(this.take(reference.data.transfer).toString('utf8')) : params;
    const result = await executor.dispatch(method, input);
    const bytes = Buffer.from(JSON.stringify(result));
    if (bytes.length <= RELAY_FRAME_BUDGET - 1024) return JSON.parse(bytes.toString('utf8'));
    const transfer = randomUUID();
    this.save(transfer, bytes);
    return { transfer, size: bytes.length };
  }
}

export async function createWorkerClient(options: WorkerOptions = {}) {
  const nodeId = NodeIdSchema.parse(options.nodeId ?? process.env.AGENTDESK_NODE_ID
    ?? (process.platform === 'win32' ? 'local-win' : 'oci-phoenix'));
  const peer = peerNodeId(nodeId);
  const config = relayConfig(options.relay ?? {
    url: process.env.AGENTDESK_RELAY_URL ?? 'ws://127.0.0.1:4790',
    token: process.env.AGENTDESK_WORKER_TOKEN ?? process.env.AGENTDESK_RELAY_TOKEN ?? '',
    cfAccessClientId: process.env.AGENTDESK_CF_ACCESS_CLIENT_ID, cfAccessClientSecret: process.env.AGENTDESK_CF_ACCESS_CLIENT_SECRET,
  });
  for (const key of Object.keys(process.env)) if (DAEMON_CREDENTIAL.test(key)) delete process.env[key];
  const providers = options.providers ?? await loadProviderManifests(options.providersDir ?? process.env.AGENTDESK_PROVIDERS_DIR
    ?? fileURLToPath(new URL('../../../providers/', import.meta.url)));
  const root = resolve(options.dataDir ?? process.env.AGENTDESK_WORKER_DATA_DIR ?? join(homedir(), '.agentdesk-worker'));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const available = new Set<string>();
  let socket: WebSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;
  let attempts = 0;
  let draining = Promise.resolve();
  const transfers = new Transfers();

  function send(frame: RelayMessage) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const data = encodeRelayMessage(frame);
    if (Buffer.byteLength(data) > RELAY_FRAME_BUDGET) throw new Error('Worker frame too large');
    if (socket.bufferedAmount > MAX_RELAY_FRAME_BYTES) return socket.terminate();
    socket.send(data);
  }

  function heartbeat() {
    send({ type: 'heartbeat', version, node: {
      ...(nodeId === 'local-win' ? { id: nodeId, os: 'win32' as const } : { id: nodeId, os: 'linux' as const }),
      arch: process.arch === 'arm64' ? 'arm64' : 'x64', status: 'online',
      capabilities: ['git-worktree', 'folder-artifacts', 'acp', 'headless', ...[...available].sort().map(id => 'provider:' + id)],
      lastHeartbeatAt: new Date().toISOString(),
    } });
  }

  const executor = new WorkerExecutor({
    ...options, providers, dataDir: await realpath(root),
    onProbe(results) {
      for (const [id, result] of Object.entries(results)) {
        if (result.available) available.add(id);
        else available.delete(id);
      }
      heartbeat();
    },
    onEvent(event) {
      if (event.kind === 'permission_request') {
        const { kind: _, ...request } = event;
        send({ type: 'worker_permission_request', version, nodeId, request });
      } else send({ type: 'worker_event', version, nodeId, event });
    },
  });
  await executor.init();

  async function request(connection: WebSocket, frame: Request) {
    const { requestId } = frame;
    try {
      await draining;
      if (connection !== socket) return;
      const result = await transfers.request(executor, frame);
      if (connection === socket) send({ type: 'worker_rpc_response', version, requestId, response: { result } });
    } catch (error) {
      const code = error instanceof AgentDeskError && error.code === 'PRIVACY_POLICY_VIOLATION' ? -32003 : -32603;
      const message = error instanceof AgentDeskError ? error.message.slice(0, 1024) : 'Worker operation failed: ' + frame.method.slice(0, 80);
      if (connection === socket) send({ type: 'worker_rpc_response', version, requestId, response: { error: { code, message } } });
    }
  }

  function drain() {
    transfers.clear();
    draining = draining.then(() => executor.disconnect());
    return draining;
  }
  function start() {
    if (stopped || socket) return;
    const connection = socket = new WebSocket(config.url, {
      headers: config.headers, handshakeTimeout: 10_000, maxPayload: MAX_RELAY_FRAME_BYTES,
      followRedirects: false, perMessageDeflate: false,
    });
    connection.once('open', () => {
      if (socket !== connection) return;
      send({ type: 'auth', version, nodeId, token: config.token });
      heartbeat();
      let alive = true;
      connection.on('pong', () => { alive = true; attempts = 0; });
      timer = setInterval(() => {
        if (!alive) return connection.terminate();
        if (connection.readyState !== WebSocket.OPEN) return;
        alive = false;
        connection.ping();
        heartbeat();
      }, options.heartbeatMs ?? 15_000);
    });
    connection.on('message', (data, binary) => {
      if (socket !== connection) return;
      try {
        if (binary) throw new Error('Unexpected binary data');
        const frame = decodeRelayMessage(data.toString('utf8'));
        if (frame.type === 'heartbeat' && frame.node.id === peer) {
          if (frame.node.status === 'offline') void drain();
        } else if (frame.type === 'worker_rpc_request' && frame.targetNodeId === nodeId && frame.requestId.length <= 128) {
          void request(connection, frame);
        } else if (frame.type === 'worker_permission_decision' && frame.targetNodeId === nodeId) {
          void executor.decide(frame.decision).catch(() => connection.terminate());
        } else throw new Error('Unexpected relay frame');
      } catch { connection.close(RELAY_CLOSE_CODES.INVALID_FRAME, 'Invalid relay frame'); }
    });
    connection.on('error', () => connection.terminate());
    connection.once('close', code => {
      if (socket !== connection) return;
      clearInterval(timer);
      socket = undefined;
      void drain().then(() => {
        if (!stopped && code !== RELAY_CLOSE_CODES.DAEMON_REPLACED) {
          retry = setTimeout(start, Math.min(config.max, config.min * 2 ** attempts++));
        }
      });
    });
  }
  start();
  return {
    start,
    async close() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(timer);
      const connection = socket;
      socket = undefined;
      connection?.terminate();
      await drain();
    },
  };
}
