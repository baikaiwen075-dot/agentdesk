import type {
  AgentEvent, NodeDescriptor, PermissionRequest, Project, ProviderManifest, TaskStatus, TokenUsage,
} from '@agentdesk/shared';
import type { Health, Task } from './api';
import type { Push } from './ws';

export interface Snapshot {
  health?: Health;
  projects: Project[];
  providers: ProviderManifest[];
  nodes: NodeDescriptor[];
  tasks: Task[];
  pending: PermissionRequest[];
}
export interface State extends Snapshot {
  projectId?: string;
  taskId?: string;
  events: Record<string, TimelineEvent[]>;
  lastSeq: Record<string, number>;
  eventOrder: string[];
  usageRevision: number;
}
export type TimelineEvent = AgentEvent & { seq?: number };
export const initialState: State = {
  projects: [], providers: [], nodes: [], tasks: [], pending: [], events: {}, lastSeq: {}, eventOrder: [], usageRevision: 0,
};

type Action = Push
  | { type: 'project'; id: string }
  | { type: 'task'; id: string }
  | { type: 'department'; id: string; department: Task['department'] }
  | { type: 'snapshot'; snapshot: Partial<Snapshot>; concurrent: Push[] }
  | { type: 'history'; id: string; events: TimelineEvent[]; concurrent: TimelineEvent[] };

function upsert<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex(t => t.id === item.id);
  return index < 0 ? [...items, item] : items.with(index, item);
}

const bufferSize = 600;
const taskLimit = 24;
export function joinEvents(history: TimelineEvent[], live: TimelineEvent[]) {
  const left = history.slice(-bufferSize);
  const right = live.slice(-bufferSize);
  // Legacy WS frames have no seq. Match only contiguous REST/WS overlap and
  // never compare two sequenced events by content.
  if (left.some(e => e.seq === undefined) || right.some(e => e.seq === undefined)) {
    const key = ({ seq: _, ...event }: TimelineEvent) => JSON.stringify(event);
    const keys = left.map(key), incoming = right.map(key);
    let overlap = Math.min(left.length, right.length);
    const matches = (event: TimelineEvent, i: number) => {
      const j = left.length - overlap + i;
      const seq = left[j]!.seq;
      return seq !== undefined && event.seq !== undefined ? seq === event.seq : keys[j] === incoming[i];
    };
    while (overlap && !right.slice(0, overlap).every(matches)) overlap--;
    for (const [i, row] of right.splice(0, overlap).entries()) {
      if (row.seq !== undefined) left[left.length - overlap + i] = row;
    }
  }
  // An older peer may have sent unsequenced rows among sequenced ones.
  // Keep those positions, sorting and deduplicating only the known sequences.
  const indexed = new Map<number, TimelineEvent>();
  const positions: TimelineEvent[] = [];
  for (const row of [...left, ...right]) {
    if (row.seq === undefined || !indexed.has(row.seq)) positions.push(row);
    if (row.seq !== undefined) indexed.set(row.seq, row);
  }
  const sorted = [...indexed.values()].sort((a, b) => a.seq! - b.seq!);
  let index = 0;
  return positions.map(row => row.seq === undefined ? row : sorted[index++]!).slice(-bufferSize);
}

function cacheEvents(state: State, id: string, rows: TimelineEvent[]): State {
  const events = { ...state.events, [id]: rows };
  const lastSeq = { ...state.lastSeq };
  const latest = rows.findLast(row => row.seq !== undefined);
  if (latest) lastSeq[id] = latest.seq!;
  else delete lastSeq[id];
  const eventOrder = [...state.eventOrder.filter(key => key !== id), id];
  if (eventOrder.length > taskLimit) {
    const index = eventOrder[0] === state.taskId ? 1 : 0;
    const oldest = eventOrder.splice(index, 1)[0]!;
    delete events[oldest];
    delete lastSeq[oldest];
  }
  return { ...state, events, lastSeq, eventOrder };
}

// A live deletion and a reconnect snapshot should select the same surviving
// contestant. Unrelated active tasks must not take over the inspector.
function reconcileSelection(previous: State, next: State) {
  const tasks = projectTasks(next);
  if (tasks.some(t => t.id === next.taskId)) return next;
  const removed = previous.tasks.find(t => t.id === previous.taskId && t.projectId === next.projectId);
  const winner = removed?.raceId && tasks.find(t => t.raceId === removed.raceId && t.mergedTargetCommit);
  return { ...next, taskId: winner ? winner.id : selectedTask(next, tasks)?.id };
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'resource_invalidated': return state;
    case 'snapshot': {
      const next = { ...state, ...action.snapshot };
      if (!selectedProject(next)) next.projectId = next.projects[0]?.id;
      const merged = action.concurrent.reduce<State>(reducer, next);
      if (action.snapshot.tasks) {
        const ids = new Set(merged.tasks.map(t => t.id));
        if (merged.pending.length) {
          // Tasks and approvals refresh independently. Keep requests for newly arriving tasks.
          const removed = new Set(state.tasks.filter(t => !ids.has(t.id)).map(t => t.id));
          merged.pending = merged.pending.filter(request => !removed.has(request.taskId));
        }
        merged.eventOrder = merged.eventOrder.filter(id => ids.has(id));
        merged.events = Object.fromEntries(Object.entries(merged.events).filter(([id]) => ids.has(id)));
        merged.lastSeq = Object.fromEntries(Object.entries(merged.lastSeq).filter(([id]) => ids.has(id)));
      }
      return reconcileSelection(state, merged);
    }
    case 'project': {
      const next = { ...state, projectId: action.id, taskId: undefined };
      return { ...next, taskId: selectedTask(next)?.id };
    }
    case 'task': return state.tasks.some(t => t.id === action.id && t.projectId === state.projectId)
      ? { ...state, taskId: action.id } : state;
    case 'department':
      return { ...state, tasks: state.tasks.map(t => t.id === action.id ? { ...t, department: action.department } : t) };
    case 'operation_updated': return state;
    case 'node_heartbeat': return { ...state, nodes: upsert(state.nodes, action.node) };
    case 'task_updated': {
      const prev = state.tasks.find(t => t.id === action.task.id);
      return {
        ...state, tasks: upsert(state.tasks, {
          ...(prev?.department !== undefined && { department: prev.department }),
          ...(prev?.useMemory !== undefined && { useMemory: prev.useMemory }),
          ...(prev?.permissionMode !== undefined && { permissionMode: prev.permissionMode }),
          ...action.task,
        }),
        taskId: state.taskId ?? (action.task.projectId === state.projectId ? action.task.id : undefined),
      };
    }
    case 'task_deleted': {
      const events = { ...state.events };
      const lastSeq = { ...state.lastSeq };
      delete events[action.taskId];
      delete lastSeq[action.taskId];
      const next: State = {
        ...state,
        tasks: state.tasks.filter(t => t.id !== action.taskId),
        pending: state.pending.filter(r => r.taskId !== action.taskId),
        events,
        lastSeq,
        eventOrder: state.eventOrder.filter(id => id !== action.taskId),
        taskId: state.taskId === action.taskId ? undefined : state.taskId,
      };
      return reconcileSelection(state, next);
    }
    case 'approval_request': return { ...state, pending: upsert(state.pending, action.request) };
    case 'approval_decision':
      return { ...state, pending: state.pending.filter(r => r.id !== action.decision.requestId) };
    case 'history': {
      if (!Object.hasOwn(state.events, action.id) && !state.tasks.some(t => t.id === action.id)) return state;
      const previous = Object.hasOwn(state.events, action.id) ? state.events[action.id]! : [];
      const rows = joinEvents(action.events, action.concurrent);
      return cacheEvents(state, action.id, joinEvents(previous.filter(e => e.seq !== undefined), rows));
    }
    case 'event_push': {
      const { event, seq } = action;
      const previous = Object.hasOwn(state.events, event.taskId) ? state.events[event.taskId]! : [];
      const row = seq === undefined ? event : { ...event, seq };
      const last = state.lastSeq[event.taskId];
      if (seq !== undefined && last !== undefined && seq <= last && previous.some(e => e.seq === seq)) return state;
      const rows = seq === undefined || last === undefined || seq > last
        ? [...previous.slice(1 - bufferSize), row] : joinEvents(previous, [row]);
      const next = cacheEvents(state, event.taskId, rows);
      if (event.kind === 'usage') next.usageRevision++;
      return next;
    }
  }
}

export const selectedProject = (state: State) => state.projects.find(p => p.id === state.projectId);
export const projectTasks = (state: State) => state.tasks.filter(t => t.projectId === state.projectId).reverse();
export function selectedTask(state: State, tasks = projectTasks(state)) {
  return tasks.find(t => t.id === state.taskId) ?? groupTasks(tasks).find(g => g.tasks.length)?.tasks[0];
}
export const pendingCount = (state: State) => state.pending.length;
export const blocked = (project?: Pick<Project, 'dataPolicy'>, provider?: ProviderManifest) =>
  project?.dataPolicy === 'private' && provider?.defaults.dataPolicy === 'training_allowed';
export const statusText: Record<TaskStatus, string> = {
  queued: '排队中', planning: '规划中', running: '进行中', awaiting_approval: '等待审批',
  reviewing: '待审阅', completed: '已完成', failed: '失败', cancelled: '已取消',
};
export const active = (task: Task) => ['queued', 'running', 'planning', 'awaiting_approval'].includes(task.status);
// Workers serve artifacts and diffs over RPC even without a terminal on the control host.
export function canReadWorktree(task: Task, health?: Health) {
  const controlNode = health?.nodeId ?? 'local-win';
  return !!task.worktreePath && (task.nodeId !== controlNode || task.canOpenTerminal !== false);
}
export function reviewSelection(tasks: Task[], task?: Task) {
  const race = (t?: Task) => t?.raceId ? tasks.filter(s => s.raceId === t.raceId && s.projectId === t.projectId) : [];
  const selected = task?.status === 'reviewing' || race(task).length > 1 ? task : tasks.find(t => t.status === 'reviewing');
  return { selected, contestants: race(selected).reverse() };
}
export function groupTasks(tasks: Task[]) {
  return [
    { title: '进行中', tone: 'cyan', tasks: tasks.filter(t => active(t) && t.status !== 'awaiting_approval') },
    { title: '等待审批', tone: 'amber', tasks: tasks.filter(t => t.status === 'awaiting_approval') },
    { title: '待审阅', tone: 'violet', tasks: tasks.filter(t => t.status === 'reviewing') },
    { title: '已完成/其他', tone: 'muted', tasks: tasks.filter(t => !active(t) && t.status !== 'reviewing') },
  ];
}
export const tokens = (u?: TokenUsage) => u ? u.inputTokens + u.outputTokens
  + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) : 0;

export { detectScopeConflicts } from '@agentdesk/shared';

export type DiffLine = { kind: 'add' | 'remove' | 'hunk' | 'meta' | 'context'; text: string; old?: number; next?: number };
export function parseDiff(patch: string): DiffLine[] {
  let old = 0, next = 0, inHunk = false;
  return patch.split(/\r?\n/).map((text): DiffLine => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (match) {
      old = Number(match[1]);
      next = Number(match[2]);
      inHunk = true;
    }
    if (text.startsWith('diff --git ')) inHunk = false;
    if (text.startsWith('@@')) return { kind: 'hunk', text };
    if (!inHunk && /^(?:\+\+\+|---) /.test(text)) return { kind: 'meta', text };
    if (text.startsWith('+')) return { kind: 'add', text, next: inHunk ? next++ : undefined };
    if (text.startsWith('-')) return { kind: 'remove', text, old: inHunk ? old++ : undefined };
    if (inHunk && text.startsWith(' ')) return { kind: 'context', text, old: old++, next: next++ };
    return { kind: 'meta', text };
  });
}
