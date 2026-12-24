import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { z } from 'zod';
import {
  workerMethods, type AgentDeskOrchestrator, type RemoteWorkerTransport, type WorkerInput, type WorkerMethod, type WorkerOutput,
} from '@agentdesk/core';
import {
  AgentDeskError, PROTOCOL_VERSION as version, type AgentEvent, type JsonValue, type NodeDescriptor,
  type NodeId, type PermissionDecision, type RelayMessage,
} from '@agentdesk/shared';
import {
  encodeRelayMessage, MAX_RELAY_FRAME_BYTES, RELAY_FRAME_BUDGET as frameBudget,
} from '@agentdesk/relay-protocol';

type WorkerResponse = Extract<RelayMessage, { type: 'worker_rpc_response' }>['response'];

export abstract class WorkerTransport implements RemoteWorkerTransport {
  private readonly pending = new Map<string, (response: WorkerResponse) => void>();
  private readonly streams = new Map<string, (event: AgentEvent) => void>();
  protected socket?: WebSocket;

  constructor(
    protected readonly peerNodeId: NodeId,
    protected readonly orchestrator: AgentDeskOrchestrator,
    private readonly broadcast?: (frame: unknown) => void,
  ) {}

  protected abstract send(frame: RelayMessage): void;

  protected receiveWorkerFrame(frame: RelayMessage) {
    if (frame.type === 'heartbeat' && frame.node.id === this.peerNodeId) {
      this.presence(frame.node);
    } else if (frame.type === 'worker_rpc_response') {
      this.pending.get(frame.requestId)?.(frame.response);
    } else if (frame.type === 'worker_event' || frame.type === 'worker_permission_request') {
      if (frame.nodeId !== this.peerNodeId) throw new Error('Wrong worker node');
      const event: AgentEvent = frame.type === 'worker_event' ? frame.event : { ...frame.request, kind: 'permission_request' };
      this.streams.get(event.sessionId)?.(event);
    } else {
      throw new Error('Unexpected worker frame');
    }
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

  protected offline() {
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
}
