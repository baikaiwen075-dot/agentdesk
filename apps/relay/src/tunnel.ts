import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  peerNodeId, PROTOCOL_VERSION as version, RelayAuthSchema, RelayDecisionSchema, type NodeDescriptor,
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
  private readonly sockets = new Map<NodeDescriptor['id'], WebSocket>();
  private readonly nodes = new Map<NodeDescriptor['id'], NodeDescriptor>();
  private get daemon() { return this.sockets.get(this.primaryNodeId); }
  private get worker() { return this.sockets.get(this.workerNodeId); }
  private readonly clients = new Set<WebSocket>();
  private readonly pending = new Map<string, (result: HttpProxyResponse) => void>();

  readonly workerNodeId: NodeDescriptor['id'];

  constructor(private readonly timeoutMs: number, readonly primaryNodeId: NodeDescriptor['id'] = 'local-win') {
    this.workerNodeId = peerNodeId(primaryNodeId);
  }

  health() {
    return {
      ok: true, version, primaryNodeId: this.primaryNodeId,
      daemonConnected: !!this.daemon && this.daemon.readyState === this.daemon.OPEN,
      workerConnected: !!this.worker && this.worker.readyState === this.worker.OPEN,
      nodes: [...this.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  private broadcast(data: string) {
    for (const client of this.clients) send(client, data);
  }

  private heartbeat(node: NodeDescriptor) {
    this.nodes.set(node.id, node);
    this.broadcast(JSON.stringify({ type: 'node_heartbeat', version, node }));
    const peer = node.id === this.workerNodeId ? this.daemon : this.worker;
    if (peer) send(peer, encodeRelayMessage({ type: 'heartbeat', version, node }));
  }

  disconnect(id?: NodeDescriptor['id']) {
    if (!id) {
      for (const key of this.sockets.keys()) this.disconnect(key);
      return;
    }
    this.sockets.delete(id);
    if (id === this.primaryNodeId) for (const finish of this.pending.values()) finish(unavailable);
    const node = this.nodes.get(id);
    if (node) this.heartbeat({ ...node, status: 'offline' });
  }

  attachDaemon(socket: WebSocket, nodeId: NodeDescriptor['id']) {
    const previous = this.sockets.get(nodeId);
    if (previous) {
      previous.close(codes.DAEMON_REPLACED, 'Daemon replaced');
      this.disconnect(nodeId);
    }
    this.sockets.set(nodeId, socket);
    const worker = this.nodes.get(this.workerNodeId);
    if (nodeId === this.primaryNodeId && worker) send(socket, encodeRelayMessage({ type: 'heartbeat', version, node: worker }));
    socket.once('close', () => {
      if (this.sockets.get(nodeId) === socket) this.disconnect(nodeId);
    });
    socket.on('message', (data, binary) => {
      if (this.sockets.get(nodeId) !== socket || socket.readyState !== socket.OPEN) return;
      try {
        if (binary) throw new Error('Expected text');
        const frame = decodeRelayMessage(data.toString('utf8'));
        if (frame.type === 'heartbeat') {
          if (frame.node.id !== nodeId) throw new Error('Node mismatch');
          return this.heartbeat(frame.node);
        }
        if (nodeId === this.workerNodeId) {
          if (frame.type !== 'worker_rpc_response' &&
            !((frame.type === 'worker_event' || frame.type === 'worker_permission_request') && frame.nodeId === nodeId)) {
            throw new Error('Unexpected worker frame');
          }
          if (this.daemon) send(this.daemon, JSON.stringify(frame));
          return;
        }
        switch (frame.type) {
          case 'worker_rpc_request': case 'worker_permission_decision':
            if (frame.targetNodeId !== this.workerNodeId) throw new Error('Invalid worker');
            if (this.worker && send(this.worker, JSON.stringify(frame))) return;
            if (frame.type === 'worker_rpc_request') send(socket, encodeRelayMessage({
              type: 'worker_rpc_response', version, requestId: frame.requestId,
              response: { error: { code: -32001, message: 'Target worker node is offline' } },
            }));
            return;
          case 'rpc_response': {
            const finish = this.pending.get(frame.requestId);
            if (!finish) return; // Late or duplicate response.
            if ('error' in frame.response) return finish(badGateway);
            // HTTP errors (including a frame-budget 413) are valid RPC results.
            const result = HttpProxyResponseSchema.safeParse(frame.response.result);
            return finish(result.success ? result.data : badGateway);
          }
          case 'resource_invalidated':
          case 'operation_updated': case 'task_updated': case 'task_deleted': case 'event_push': case 'approval_request': case 'approval_decision':
            return this.broadcast(JSON.stringify(frame));
          default: throw new Error('Unexpected daemon frame');
        }
      } catch {
        socket.close(codes.INVALID_FRAME, 'Invalid daemon frame');
        this.disconnect(nodeId);
      }
    });
  }

  attachClient(socket: WebSocket) {
    this.clients.add(socket);
    socket.once('close', () => this.clients.delete(socket));
    for (const node of this.health().nodes) send(socket, JSON.stringify({ type: 'node_heartbeat', version, node }));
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
