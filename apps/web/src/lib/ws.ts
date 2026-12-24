import {
  InvalidationResourceSchema, type InvalidationResource, EventPushSchema, NodeDescriptorSchema, OperationProgressSchema, PermissionDecisionSchema, PermissionRequestSchema,
  PROTOCOL_VERSION, StoredTaskSchema, type AgentEvent, type NodeDescriptor, type OperationProgress,
  type PermissionDecision, type PermissionRequest,
} from '@agentdesk/shared';
import type { Channel, Task } from './api.js';

export type Push = { version: typeof PROTOCOL_VERSION } & (
  | { type: 'resource_invalidated'; resource: InvalidationResource }
  | { type: 'node_heartbeat'; node: NodeDescriptor }
  | { type: 'event_push'; event: AgentEvent; seq?: number; truncated?: true }
  | { type: 'operation_updated'; operation: OperationProgress }
  | { type: 'approval_request'; request: PermissionRequest }
  | { type: 'approval_decision'; decision: PermissionDecision }
  | { type: 'task_updated'; task: Task }
  | { type: 'task_deleted'; taskId: string }
);
export type Connection = 'connecting' | 'online' | 'offline';

export function parseFrame(raw: string): Push {
  const frame = JSON.parse(raw) as Record<string, unknown> | null;
  if (frame?.version !== PROTOCOL_VERSION) throw new Error('协议版本不兼容');
  const version = PROTOCOL_VERSION;
  switch (frame.type) {
    case 'resource_invalidated':
      if (Object.keys(frame).length !== 3) throw new Error('无效的资源通知');
      return { version, type: frame.type, resource: InvalidationResourceSchema.parse(frame.resource) };
    case 'node_heartbeat': return { version, type: frame.type, node: NodeDescriptorSchema.parse(frame.node) };
    case 'event_push': return EventPushSchema.parse(frame);
    case 'operation_updated': return { version, type: frame.type, operation: OperationProgressSchema.parse(frame.operation) };
    case 'approval_request': return { version, type: frame.type, request: PermissionRequestSchema.parse(frame.request) };
    case 'approval_decision': return { version, type: frame.type, decision: PermissionDecisionSchema.parse(frame.decision) };
    case 'task_updated': return { version, type: frame.type, task: StoredTaskSchema.parse(frame.task) };
    case 'task_deleted': {
      if (typeof frame.taskId !== 'string' || !frame.taskId.trim()) throw new Error('无效的任务 ID');
      return { version, type: frame.type, taskId: frame.taskId };
    }
    case 'error': throw new Error('WebSocket · ' + (frame.message || frame.code || '请求被拒绝'));
    default: throw new Error('无法识别实时消息');
  }
}

export function connectSocket(options: {
  token: string;
  primaryNodeId?: () => NodeDescriptor['id'] | undefined;
  onPush: (push: Push) => void;
  onStatus: (status: Connection) => void;
  onError: (error: string) => void;
}) {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let closed = false;
  let attempts = 0;
  function retry() {
    if (closed) return;
    options.onStatus('offline');
    timer = setTimeout(open, Math.min(30_000, 750 * 2 ** attempts++));
  }
  function open() {
    const url = new URL('/ws', window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try { ws = new WebSocket(url); }
    catch { retry(); return; }
    socket = ws;
    let daemonOffline = false;
    ws.onopen = () => {
      if (closed) return;
      if (options.token) ws.send(JSON.stringify({ type: 'auth', version: PROTOCOL_VERSION, token: options.token }));
      options.onStatus('online');
    };
    ws.onmessage = ({ data }) => {
      if (closed || typeof data !== 'string') return;
      try {
        const push = parseFrame(data);
        attempts = 0;
        options.onPush(push);
        // The relay can remain connected while the daemon restarts. Refresh the
        // snapshot on recovery to pick up approvals missed during the outage.
        // Legacy callers without health discovery use the original Windows primary.
        // With discovery, ignore early heartbeats until health identifies the daemon.
        const primary = options.primaryNodeId ? options.primaryNodeId() : options.token ? 'local-win' : undefined;
        if (push.type === 'node_heartbeat' && push.node.id === primary) {
          const offline = push.node.status === 'offline';
          if (daemonOffline !== offline) options.onStatus(offline ? 'offline' : 'online');
          daemonOffline = offline;
        }
      } catch (error) {
        options.onError(error instanceof Error && error.name === 'Error' ? error.message : '实时消息格式错误');
      }
    };
    ws.onerror = () => ws.close();
    ws.onclose = retry;
  }
  open();
  return {
    decide(decision: PermissionDecision, decidedVia: Channel) {
      if (socket?.readyState !== WebSocket.OPEN) throw new Error('实时连接已断开');
      socket.send(JSON.stringify({ type: 'approval_decision', version: PROTOCOL_VERSION, decision, decidedVia }));
    },
    close() {
      closed = true;
      clearTimeout(timer);
      socket?.close();
    },
  };
}
