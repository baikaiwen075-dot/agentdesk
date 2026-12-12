import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION as version, RelayAuthSchema, RelayDecisionSchema, type NodeDescriptor,
} from '@agentdesk/shared';
import {
  decodeRelayMessage, encodeRelayMessage, HttpProxyResponseSchema, MAX_RELAY_FRAME_BYTES,
  RELAY_CLOSE_CODES as codes, type HttpProxyRequest, type HttpProxyResponse,
} from '@agentdesk/relay-protocol';

const offline = { code: 'DAEMON_OFFLINE', message: 'Local daemon is not connected' };
const unavailable = { status: 503, body: offline };
const badGateway = { status: 502, body: { code: 'BAD_GATEWAY', message: 'Invalid daemon response' } };

function send(socket: WebSocket, data: string): boolean {
  if (socket.readyState !== socket.OPEN) return false;
  if (socket.bufferedAmount > MAX_RELAY_FRAME_BYTES) {
    socket.close(1013, 'Slow connection');
    return false;
  }
  socket.send(data);
  return true;
}

export function authenticate(socket: WebSocket, accept: (token: string, nodeId?: NodeDescriptor['id']) => boolean) {
  const reject = () => socket.close(codes.UNAUTHORIZED, 'Unauthorized');
  const timeout = setTimeout(reject, 5000);
  socket.once('close', () => clearTimeout(timeout));
  socket.once('message', (data, binary) => {
    clearTimeout(timeout);
    if (socket.readyState !== socket.OPEN) return;
    if (!binary && Buffer.isBuffer(data) && data.length <= 4096) {
      try {
        const { token, nodeId } = RelayAuthSchema.parse(JSON.parse(data.toString('utf8')));
        if (accept(token, nodeId)) return;
      } catch { /* Use the same failure for malformed credentials and an invalid token. */ }
    }
    reject();
  });
}

export class RelayTunnel {
  private daemon?: WebSocket;
  private node?: NodeDescriptor;
  private readonly clients = new Set<WebSocket>();
  private readonly pending = new Map<string, (result: HttpProxyResponse) => void>();

  constructor(private readonly timeoutMs: number) {}

  health() {
    return {
      ok: true, version, daemonConnected: !!this.daemon && this.daemon.readyState === this.daemon.OPEN,
      nodes: this.node ? [this.node] : [],
    };
  }

  private broadcast(data: string) {
    for (const client of this.clients) send(client, data);
  }

  private heartbeat(node: NodeDescriptor) {
    this.node = node;
    this.broadcast(JSON.stringify({ type: 'node_heartbeat', version, node }));
  }

  disconnect() {
    this.daemon = undefined;
    for (const finish of this.pending.values()) finish(unavailable);
    if (this.node) this.heartbeat({ ...this.node, status: 'offline' });
  }

  attachDaemon(socket: WebSocket, nodeId: NodeDescriptor['id']) {
    if (this.daemon) {
      this.daemon.close(codes.DAEMON_REPLACED, 'Daemon replaced');
      this.disconnect();
    }
    this.daemon = socket;
    if (this.node?.id !== nodeId) this.node = undefined;
    socket.once('close', () => {
      if (this.daemon === socket) this.disconnect();
    });
    socket.on('message', (data, binary) => {
      if (this.daemon !== socket || socket.readyState !== socket.OPEN) return;
      try {
        if (binary) throw new Error('Expected text');
        const frame = decodeRelayMessage(data.toString('utf8'));
        switch (frame.type) {
          case 'heartbeat':
            if (frame.node.id !== nodeId) throw new Error('Node mismatch');
            return this.heartbeat(frame.node);
          case 'rpc_response': {
            const finish = this.pending.get(frame.requestId);
            if (!finish) return; // Late or duplicate response.
            if ('error' in frame.response) return finish(badGateway);
            // HTTP errors (including a frame-budget 413) are valid RPC results.
            const result = HttpProxyResponseSchema.safeParse(frame.response.result);
            return finish(result.success ? result.data : badGateway);
          }
          case 'operation_updated': case 'task_updated': case 'task_deleted': case 'event_push': case 'approval_request': case 'approval_decision':
            return this.broadcast(JSON.stringify(frame));
          default: throw new Error('Unexpected daemon frame');
        }
      } catch {
        socket.close(codes.INVALID_FRAME, 'Invalid daemon frame');
        this.disconnect();
      }
    });
  }

  attachClient(socket: WebSocket) {
    this.clients.add(socket);
    socket.once('close', () => this.clients.delete(socket));
    if (this.node) send(socket, JSON.stringify({ type: 'node_heartbeat', version, node: this.node }));
    socket.on('message', (data, binary) => {
      if (socket.readyState !== socket.OPEN) return;
      try {
        if (binary || !Buffer.isBuffer(data) || data.length > 64 * 1024) throw new Error('Invalid client message');
        const { decision } = RelayDecisionSchema.parse(JSON.parse(data.toString('utf8')));
        const message = encodeRelayMessage({ type: 'approval_decision', version, decision });
        if (!this.daemon || !send(this.daemon, message)) {
          send(socket, JSON.stringify({ type: 'error', version, ...offline }));
        }
      } catch { socket.close(codes.INVALID_FRAME, 'Invalid client frame'); }
    });
  }

  async proxy(params: HttpProxyRequest): Promise<HttpProxyResponse> {
    const socket = this.daemon;
    if (!socket || socket.readyState !== socket.OPEN) return unavailable;
    if (this.pending.size >= 128) {
      return { status: 503, body: { code: 'RELAY_BUSY', message: 'Too many pending requests' } };
    }
    const requestId = randomUUID();
    const data = encodeRelayMessage({ type: 'rpc_request', version, requestId, method: 'http_proxy', params });
    return new Promise(resolve => {
      const finish = (result: HttpProxyResponse) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => finish({
        status: 504, body: { code: 'RPC_TIMEOUT', message: 'Local daemon did not respond in time' },
      }), this.timeoutMs);
      this.pending.set(requestId, finish);
      if (!send(socket, data)) finish(unavailable);
    });
  }
}
