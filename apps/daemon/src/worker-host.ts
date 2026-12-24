import { WebSocket } from 'ws';
import type { AgentDeskOrchestrator } from '@agentdesk/core';
import {
  decodeRelayMessage, encodeRelayMessage, MAX_RELAY_FRAME_BYTES, RELAY_CLOSE_CODES, verifyTokenHash,
} from '@agentdesk/relay-protocol';
import {
  PROTOCOL_VERSION as version, RelayAuthSchema, type NodeDescriptor, type NodeId, type RelayMessage,
} from '@agentdesk/shared';
import { WorkerTransport } from './worker-transport.js';

interface HostOptions {
  peerNodeId: NodeId;
  workerDigest: string;
  orchestrator: AgentDeskOrchestrator;
  getCurrentNode: () => NodeDescriptor;
  broadcast: (frame: unknown) => void;
}

export class DirectWorkerHost extends WorkerTransport {
  private readonly authenticating = new Set<WebSocket>();
  private closed = false;

  constructor(private readonly options: HostOptions) {
    super(options.peerNodeId, options.orchestrator, options.broadcast);
  }

  isWorkerConnected() { return this.socket?.readyState === WebSocket.OPEN; }

  notifyPrimaryHeartbeat(node: NodeDescriptor) {
    this.send({ type: 'heartbeat', version, node });
  }

  protected send(frame: RelayMessage) {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_RELAY_FRAME_BYTES) return socket.terminate();
    socket.send(encodeRelayMessage(frame));
  }

  private detach(socket: WebSocket) {
    // A replaced socket can complete its close handshake after its successor is online.
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.offline();
  }

  attach(socket: WebSocket) {
    if (this.closed) return socket.terminate();
    this.authenticating.add(socket);
    const reject = () => socket.close(RELAY_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
    const timer = setTimeout(reject, 5000).unref();
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(timer);
      this.authenticating.delete(socket);
      this.detach(socket);
    });
    socket.once('message', (data, binary) => {
      clearTimeout(timer);
      this.authenticating.delete(socket);
      if (this.closed || binary || !Buffer.isBuffer(data) || data.length > 4096 || socket.readyState !== WebSocket.OPEN) return reject();
      try {
        const frame = RelayAuthSchema.parse(JSON.parse(data.toString('utf8')));
        if (frame.nodeId !== this.peerNodeId || !verifyTokenHash(frame.token, this.options.workerDigest)) return reject();
      } catch { return reject(); }

      if (this.socket) {
        this.socket.close(RELAY_CLOSE_CODES.DAEMON_REPLACED, 'Worker replaced');
        this.detach(this.socket);
      }
      this.socket = socket;
      this.notifyPrimaryHeartbeat(this.options.getCurrentNode());
      socket.on('message', (raw, isBinary) => {
        if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
        try {
          if (isBinary) throw new Error('Expected text');
          this.receiveWorkerFrame(decodeRelayMessage(raw.toString('utf8')));
        } catch {
          socket.close(RELAY_CLOSE_CODES.INVALID_FRAME, 'Invalid worker frame');
          this.detach(socket);
        }
      });
    });
  }

  close() {
    this.closed = true;
    for (const socket of this.authenticating) socket.terminate();
    const socket = this.socket;
    if (socket) {
      this.detach(socket);
      socket.terminate();
    }
  }
}
