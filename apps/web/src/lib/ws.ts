import {
  AgentEventSchema, NodeDescriptorSchema, PermissionDecisionSchema, PermissionRequestSchema,
  PROTOCOL_VERSION, SessionRecordSchema, SubTaskSpecSchema, TaskRecordSchema, type AgentEvent, type NodeDescriptor,
  type PermissionDecision, type PermissionRequest,
} from '@agentdesk/shared';
import type { Channel, Task } from './api';

export type Push = { version: typeof PROTOCOL_VERSION } & (
  | { type: 'node_heartbeat'; node: NodeDescriptor }
  | { type: 'event_push'; event: AgentEvent }
  | { type: 'approval_request'; request: PermissionRequest }
  | { type: 'approval_decision'; decision: PermissionDecision }
  | { type: 'task_updated'; task: Task }
);
export type Connection = 'connecting' | 'online' | 'offline';

const taskSchema = TaskRecordSchema.extend({
  planId: TaskRecordSchema.shape.id.optional(),
  nodeId: SessionRecordSchema.shape.nodeId,
  branchName: TaskRecordSchema.shape.id.optional(),
  worktreePath: TaskRecordSchema.shape.id.optional(),
  writeScope: SubTaskSpecSchema.shape.writeScope,
  reviewSummary: TaskRecordSchema.shape.id.optional(),
}).passthrough();

// RelayMessageSchema does not include the daemon's node_heartbeat and task_updated frames.
export function parseFrame(raw: string): Push {
  const frame = JSON.parse(raw) as Record<string, unknown> | null;
  if (frame?.version !== PROTOCOL_VERSION) throw new Error('协议版本不兼容');
  const version = PROTOCOL_VERSION;
  switch (frame.type) {
    case 'node_heartbeat': return { version, type: frame.type, node: NodeDescriptorSchema.parse(frame.node) };
    case 'event_push': return { version, type: frame.type, event: AgentEventSchema.parse(frame.event) };
    case 'approval_request': return { version, type: frame.type, request: PermissionRequestSchema.parse(frame.request) };
    case 'approval_decision': return { version, type: frame.type, decision: PermissionDecisionSchema.parse(frame.decision) };
    case 'task_updated': {
      const task = taskSchema.parse(frame.task);
      const { budgetLimitUsd, verifyCommand } = task;
      if (budgetLimitUsd !== undefined && typeof budgetLimitUsd !== 'number'
        || verifyCommand !== undefined && !(Array.isArray(verifyCommand) && verifyCommand.every(s => typeof s === 'string'))) {
        throw new Error('无效的任务参数');
      }
      return { version, type: frame.type, task: { ...task, budgetLimitUsd, verifyCommand } };
    }
    case 'error': throw new Error('WebSocket · ' + (frame.message || frame.code || '请求被拒绝'));
    default: throw new Error('无法识别实时消息');
  }
}

export function connectSocket(options: {
  token: string;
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
