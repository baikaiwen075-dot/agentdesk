import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { z } from 'zod';
import type { AgentDeskOrchestrator } from '@agentdesk/core';
import { PROTOCOL_VERSION as version, type NodeDescriptor, type RelayMessage } from '@agentdesk/shared';
import {
  decodeRelayMessage, encodeRelayMessage, HttpProxyRequestSchema, HttpProxyResponseSchema,
  MAX_RELAY_FRAME_BYTES, RELAY_CLOSE_CODES,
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

export function relayFromEnv(): RelayBridgeOptions | undefined {
  const { AGENTDESK_RELAY_URL: url, AGENTDESK_RELAY_TOKEN: token } = process.env;
  const access = cfAccessCredentials(process.env.AGENTDESK_CF_ACCESS_CLIENT_ID, process.env.AGENTDESK_CF_ACCESS_CLIENT_SECRET);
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

export class RelayBridge {
  private socket?: WebSocket;
  private reconnect?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private node?: NodeDescriptor;
  private attempts = 0;

  constructor(
    private readonly config: ReturnType<typeof relayConfig>,
    private readonly app: FastifyInstance,
    private readonly orchestrator: AgentDeskOrchestrator,
    private readonly localToken?: string,
  ) {}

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
        if (frame.type === 'rpc_request') {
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
      clearInterval(this.watchdog);
      // Do not fight a newer authenticated daemon for ownership of the tunnel.
      if (code === RELAY_CLOSE_CODES.DAEMON_REPLACED) return;
      const delay = Math.min(this.config.max, this.config.min * 2 ** this.attempts++);
      this.reconnect = setTimeout(() => this.connect(), delay);
      this.reconnect.unref();
    });
  }

  private send(frame: RelayMessage) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const data = encodeRelayMessage(frame);
    if (socket.bufferedAmount > MAX_RELAY_FRAME_BYTES || Buffer.byteLength(data) > MAX_RELAY_FRAME_BYTES) {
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
      const { method: verb, path, query, body } = parsed.data;
      const result = await this.app.inject({
        method: verb, url: path + (query ? '?' + query.replace(/^\?/, '') : ''),
        headers: {
          host: '127.0.0.1', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.localToken && { authorization: 'Bearer ' + this.localToken }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      if (result.rawPayload.length > MAX_RELAY_FRAME_BYTES - 1024) {
        return respond({ error: { code: -32001, message: 'Response too large' } });
      }
      const contentType = result.headers['content-type'];
      const response = HttpProxyResponseSchema.parse({
        status: result.statusCode,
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
    socket?.terminate();
  }
}
