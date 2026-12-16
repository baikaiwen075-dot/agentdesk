import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { AgentEvent } from '@agentdesk/shared';
import { ApiError, createApi, type Api, type Assets, type NodeId, type TaskEvent } from './api';
import { initialState, projectTasks, reducer, selectedProject, selectedTask, type Snapshot } from './state';
import { connectSocket, type Connection, type Push } from './ws';

export function explain(error: unknown) {
  if (error instanceof ApiError) {
    const issues = error.issues.map(i => i.path.join('.') + ' (' + i.code + ')');
    return [error.code, error.message, ...issues].join(' · ');
  }
  if (error instanceof TypeError && /fetch/i.test(error.message)) return '无法连接 daemon，请检查服务与网络';
  return error instanceof Error ? error.message : '操作失败，请重试';
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (e) { setError(explain(e)); }
    finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run, mounted };
}

export function useDebouncedQuery(input: string, delay: number) {
  const query = input.trim();
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query), delay);
    return () => clearTimeout(timer);
  }, [query, delay]);
  return settled;
}

// Preserve the last good result on background refresh, never across changes of resource.
export function useResource<T>(key: string, load: () => Promise<T>, revision = 0, pollMs = 0) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>({ key });
  const [count, reload] = useReducer((n: number) => n + 1, 0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!key) {
      setResult(prev => prev.key ? { key } : prev);
      setLoading(false);
      return;
    }
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    async function fetchData() {
      setLoading(true);
      try {
        const data = await load();
        if (!stale) setResult({ key, data });
      } catch (e) {
        if (!stale) setResult(prev => ({ key, data: prev.key === key ? prev.data : undefined, error: explain(e) }));
      } finally {
        if (!stale) {
          setLoading(false);
          if (pollMs) timer = setTimeout(fetchData, pollMs);
        }
      }
    }
    void fetchData();
    return () => { stale = true; clearTimeout(timer); };
  }, [key, count, revision, pollMs]);
  return { ...(result.key === key ? result : {}), loading: !!key && (result.key !== key || loading), reload };
}

const emptyAssets: Assets = { rules: [], profiles: [], mcps: [], skills: [] };

const labels = { health: '服务状态', projects: '项目', providers: '提供方', nodes: '节点', tasks: '任务', pending: '待审批' };
type Resource = keyof Snapshot;
export async function syncSnapshot(
  api: Api, apply: (key: Resource, data: Partial<Snapshot>, error?: string) => void,
) {
  async function load<K extends Resource>(key: K, read: () => Promise<Snapshot[K]>) {
    try {
      const value = await read();
      apply(key, { [key]: value });
    } catch (error) {
      apply(key, {}, labels[key] + '同步失败 · ' + explain(error));
    }
  }
  // Publish each section immediately. A slow endpoint must not hold back the rest.
  await Promise.allSettled([
    load('health', api.health), load('projects', api.projects), load('providers', api.providers),
    load('nodes', api.nodes), load('tasks', api.tasks), load('pending', async () => (await api.approvals()).pending),
  ]);
}

export async function loadEvents(api: Api, taskId: string, afterSeq?: number) {
  const rows: TaskEvent[] = [];
  for (;;) {
    const page = await api.events(taskId, { afterSeq, limit: 200 });
    rows.push(...page);
    if (afterSeq === undefined || page.length < 200) return rows;
    // A large offline gap exceeds the display buffer. Resume at the latest page.
    if (rows.length >= 600) return api.events(taskId, { limit: 600 });
    afterSeq = page.at(-1)!.seq;
  }
}

export function useDeskModel(token: string) {
  const api = useMemo(() => createApi(token), [token]);
  const [state, dispatch] = useReducer(reducer, initialState);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [attempt, reconnect] = useReducer((n: number) => n + 1, 0);
  const [errors, setErrors] = useState<Partial<Record<Resource, string>>>({});
  const syncError = errors.health ?? '';
  const degraded = state.health?.ok === false || Object.values(errors).some(Boolean);
  const [wsError, setWsError] = useState('');
  const [eventError, setEventError] = useState('');
  const [revision, bump] = useReducer((n: number) => n + 1, 0);
  const [loading, setLoading] = useState(true);
  const [toast, notify] = useState('');
  const knownTasks = useRef(new Set<string>());
  const primaryNodeId = useRef<NodeId>(undefined);
  const snapshotBuffer = useRef<Push[] | null>(null);
  const eventBuffer = useRef<{ id: string; events: AgentEvent[] } | null>(null);
  const cursor = useRef<{ id: string; seq: number } | null>(null);
  const schedules = useResource('schedules', api.schedules, revision, 15_000);
  const briefings = useResource('briefings', api.briefings, revision, 30_000);
  const library = useResource('assets', api.assets, revision);
  const tasks = useMemo(() => projectTasks(state), [state.tasks, state.projectId]);
  const task = selectedTask(state, tasks);

  const push = useCallback((frame: Push) => {
    if (frame.type === 'operation_updated') {
      if (frame.operation.status !== 'running') bump();
      return;
    }
    if (frame.type === 'task_updated' && !knownTasks.current.has(frame.task.id)) {
      knownTasks.current.add(frame.task.id);
      // Strict older relays cannot forward the department key on a task frame.
      if (frame.task.department === undefined) void api.task(frame.task.id).then(task => {
        if (task.department) dispatch({ type: 'department', id: task.id, department: task.department });
      }).catch(() => { /* A deletion can race this read. The next snapshot also restores metadata. */ });
    }
    if (frame.type === 'task_deleted') knownTasks.current.delete(frame.taskId);
    if (frame.type === 'task_deleted' && eventBuffer.current?.id === frame.taskId) {
      eventBuffer.current = null;
      cursor.current = null;
    }
    if (frame.type !== 'event_push') snapshotBuffer.current?.push(frame);
    else if (frame.seq === undefined && eventBuffer.current?.id === frame.event.taskId) {
      const { events } = eventBuffer.current;
      events.push(frame.event);
      if (events.length > 600) events.shift();
    }
    dispatch(frame);
  }, [api]);

  const refresh = useCallback(async () => {
    const concurrent: Push[] = [];
    snapshotBuffer.current = concurrent;
    bump();
    await syncSnapshot(api, (key, snapshot, error) => {
      if (snapshotBuffer.current !== concurrent) return;
      setErrors(previous => ({ ...previous, [key]: error }));
      if (key === 'projects') setLoading(false);
      if (error) return;
      if (snapshot.health) primaryNodeId.current = snapshot.health.nodeId;
      if (snapshot.tasks) knownTasks.current = new Set(snapshot.tasks.map(t => t.id));
      const replay = concurrent.filter(frame => (key === 'tasks' || key === 'pending') && frame.type === 'task_deleted'
        || key === 'tasks' && frame.type === 'task_updated'
        || key === 'nodes' && frame.type === 'node_heartbeat'
        || key === 'pending' && (frame.type === 'approval_request' || frame.type === 'approval_decision'));
      dispatch({ type: 'snapshot', snapshot, concurrent: replay });
    });
    if (snapshotBuffer.current === concurrent) snapshotBuffer.current = null;
  }, [api]);

  useEffect(() => {
    setConnection('connecting');
    void refresh();
    const client = connectSocket({
      token, primaryNodeId: () => primaryNodeId.current, onPush: push, onError: setWsError,
      onStatus: status => {
        setConnection(status);
        if (status === 'online') {
          setWsError('');
          void refresh();
        }
      },
    });
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      snapshotBuffer.current = null;
      client.close();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [token, push, refresh, attempt]);

  useEffect(() => {
    if (connection !== 'offline' && !degraded) return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => clearInterval(timer);
  }, [connection, degraded, refresh]);

  const taskId = task?.id;
  useEffect(() => {
    setEventError('');
    if (cursor.current?.id !== taskId) cursor.current = null;
    if (!taskId) return;
    const buffer = { id: taskId, events: [] as AgentEvent[] };
    eventBuffer.current = buffer;
    // Only advance the REST cursor after a successful page. A WS event received
    // just after reconnection could otherwise skip the entire offline gap.
    loadEvents(api, taskId, cursor.current?.seq).then(rows => {
      if (eventBuffer.current !== buffer) return;
      cursor.current = { id: taskId, seq: rows.at(-1)?.seq ?? cursor.current?.seq ?? 0 };
      dispatch({
        type: 'history', id: taskId, events: rows.map(r => ({ ...r.event, seq: r.seq })), concurrent: buffer.events,
      });
    }).catch(e => {
      if (eventBuffer.current === buffer) setEventError(explain(e));
    }).finally(() => {
      if (eventBuffer.current === buffer) eventBuffer.current = null;
    });
    return () => { eventBuffer.current = null; };
  }, [api, taskId, revision]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => notify(''), 3800);
    return () => clearTimeout(timer);
  }, [toast]);

  return {
    api, state, connection, syncError, errors, wsError, eventError, loading, refresh, reconnect, revision, dispatch, push,
    schedules, briefings, library, assets: library.data ?? emptyAssets, project: selectedProject(state), tasks, task, toast, notify,
  };
}

export type Desk = ReturnType<typeof useDeskModel>;
export const DeskContext = createContext<Desk | null>(null);
export function useDesk() {
  const desk = useContext(DeskContext);
  if (!desk) throw new Error('缺少工作区上下文');
  return desk;
}
