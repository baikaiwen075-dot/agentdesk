import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { AgentEvent } from '@agentdesk/shared';
import { ApiError, createApi, type Assets } from './api';
import { initialState, projectTasks, reducer, selectedProject, selectedTask } from './state';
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
  return { busy, error, run };
}

// Preserve the last good result on background refresh, never across changes of resource.
export function useResource<T>(key: string, load: () => Promise<T>, revision = 0, pollMs = 0) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>({ key });
  const [count, reload] = useReducer((n: number) => n + 1, 0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!key) return;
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

export function useDeskModel(token: string) {
  const api = useMemo(() => createApi(token), [token]);
  const [state, dispatch] = useReducer(reducer, initialState);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [attempt, reconnect] = useReducer((n: number) => n + 1, 0);
  const [syncError, setSyncError] = useState('');
  const [wsError, setWsError] = useState('');
  const [eventError, setEventError] = useState('');
  const [revision, bump] = useReducer((n: number) => n + 1, 0);
  const [loading, setLoading] = useState(true);
  const [toast, notify] = useState('');
  const snapshotBuffer = useRef<Push[] | null>(null);
  const eventBuffer = useRef<{ id: string; events: AgentEvent[] } | null>(null);
  const library = useResource('assets', api.assets, revision);
  const tasks = useMemo(() => projectTasks(state), [state.tasks, state.projectId]);
  const task = selectedTask(state, tasks);

  const push = useCallback((frame: Push) => {
    if (frame.type !== 'event_push') snapshotBuffer.current?.push(frame);
    else if (eventBuffer.current?.id === frame.event.taskId) eventBuffer.current.events.push(frame.event);
    dispatch(frame);
  }, []);

  const refresh = useCallback(async () => {
    const concurrent: Push[] = [];
    snapshotBuffer.current = concurrent;
    try {
      const [health, projects, providers, nodes, tasks, { pending }] = await Promise.all([
        api.health(), api.projects(), api.providers(), api.nodes(), api.tasks(), api.approvals(),
      ]);
      if (snapshotBuffer.current !== concurrent) return;
      dispatch({ type: 'snapshot', snapshot: { health, projects, providers, nodes, tasks, pending }, concurrent });
      setSyncError('');
      bump();
    } catch (error) {
      if (snapshotBuffer.current === concurrent) setSyncError(explain(error));
    } finally {
      if (snapshotBuffer.current === concurrent) {
        snapshotBuffer.current = null;
        setLoading(false);
      }
    }
  }, [api]);

  useEffect(() => {
    setConnection('connecting');
    void refresh();
    const client = connectSocket({
      token, onPush: push, onError: setWsError,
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
    if (connection !== 'offline' && !syncError) return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => clearInterval(timer);
  }, [connection, syncError, refresh]);

  const taskId = task?.id;
  useEffect(() => {
    setEventError('');
    if (!taskId) return;
    const buffer = { id: taskId, events: [] as AgentEvent[] };
    eventBuffer.current = buffer;
    api.events(taskId).then(rows => {
      if (eventBuffer.current === buffer) dispatch({
        type: 'history', id: taskId, events: rows.map(r => r.event), concurrent: buffer.events,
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
    api, state, connection, syncError, wsError, eventError, loading, refresh, reconnect, revision, dispatch, push,
    library, assets: library.data ?? emptyAssets, project: selectedProject(state), tasks, task, toast, notify,
  };
}

export type Desk = ReturnType<typeof useDeskModel>;
export const DeskContext = createContext<Desk | null>(null);
export function useDesk() {
  const desk = useContext(DeskContext);
  if (!desk) throw new Error('缺少工作区上下文');
  return desk;
}
