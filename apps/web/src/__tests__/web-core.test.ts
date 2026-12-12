import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION as version, type AgentEvent, type NodeDescriptor, type PermissionRequest, type Project, type ProviderManifest,
} from '@agentdesk/shared';
import { App } from '../App';
import { executionOptions } from '../components/TaskFields';
import { createApi, type Task } from '../lib/api';
import { readToken } from '../lib/auth';
import {
  blocked, detectScopeConflicts, groupTasks, initialState, joinEvents, parseDiff, pendingCount, projectTasks,
  reducer, selectedProject, selectedTask,
} from '../lib/state';
import { connectSocket, parseFrame, type Push } from '../lib/ws';

const timestamp = '2026-12-12T00:00:00Z';
const project: Project = {
  id: 'p', dataPolicy: 'private', name: 'Web', repoPath: 'D:\\web', createdAt: timestamp, defaultBranch: 'main',
};
const task: Task = {
  id: 't', title: 'Test', prompt: 'Test', nodeId: 'local-win', projectId: project.id, status: 'running',
  createdAt: timestamp, updatedAt: timestamp, writeScope: ['src'], providerId: 'codex', budgetLimitUsd: 1,
};
const context = { taskId: task.id, timestamp, sessionId: 's' };
const request: PermissionRequest = {
  ...context, id: 'r', action: 'write_file', description: 'Edit', risk: 'medium', targetPath: 'a.ts',
};
const node: NodeDescriptor = {
  id: 'local-win', os: 'win32', arch: 'x64', capabilities: ['acp'], status: 'online', lastHeartbeatAt: timestamp,
};
const decision = { requestId: 'r', decidedBy: 'test', decidedAt: timestamp, decision: 'allow' } as const;
const event: AgentEvent = { ...context, kind: 'message', text: '你好' };
const push = (frame: Push) => parseFrame(JSON.stringify(frame));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('real-time workspace', () => {
  it('selects the active project, updates tasks and nodes and groups only the current project', () => {
    const state = reducer(initialState, { type: 'snapshot', concurrent: [], snapshot: {
      projects: [project], tasks: [task, { ...task, id: 'other', projectId: 'q' }], providers: [], nodes: [], pending: [],
    } });
    expect(selectedProject(state)).toEqual(project);
    const next = reducer(state, push({ type: 'task_updated', version, task: { ...task, status: 'reviewing' } }));
    expect(groupTasks(projectTasks(next)).map(g => g.tasks.length)).toEqual([0, 0, 1, 0]);
    expect(next.tasks).toHaveLength(2);
    expect(state.tasks[0]?.status).toBe('running');
    const online = reducer(next, push({ type: 'node_heartbeat', version, node }));
    const offline = reducer(online, push({ type: 'node_heartbeat', version, node: { ...node, status: 'offline' } }));
    expect(offline.nodes.map(n => n.status)).toEqual(['offline']);
  });

  it('deduplicates approval requests and does not resurrect a decision racing a snapshot', () => {
    const start = push({ type: 'approval_request', version, request });
    const finish = push({ type: 'approval_decision', version, decision });
    const state = reducer(reducer(initialState, start), start);
    expect(pendingCount(state)).toBe(1);
    expect(pendingCount(reducer(state, finish))).toBe(0);
    expect(pendingCount(reducer(state, { type: 'snapshot', snapshot: state, concurrent: [finish] }))).toBe(0);
  });

  it('keeps the inspected task selected across new arrivals and concurrent status changes', () => {
    const snapshot = { projects: [project], tasks: [task], providers: [], nodes: [], pending: [] };
    const initial = reducer(initialState, { type: 'snapshot', snapshot, concurrent: [] });
    const updated = reducer(initial, { type: 'snapshot', snapshot, concurrent: [
      { type: 'task_updated', version, task: { ...task, status: 'awaiting_approval' } },
      { type: 'task_updated', version, task: { ...task, id: 'new' } },
    ] });
    expect(selectedTask(updated)).toMatchObject({ id: task.id, status: 'awaiting_approval' });
    expect(selectedTask(reducer(updated, { type: 'task', id: 'new' }))?.id).toBe('new');
  });

  it('disallows providers marked training_allowed for private projects', () => {
    const provider = {
      id: 'model', displayName: 'Model', tier: 'L1', headless: null,
      acp: { command: 'model', transport: 'stdio', args: [] },
      defaults: { billingMode: 'api', dataPolicy: 'training_allowed' },
      configTargets: { rulesFile: 'AGENTS.md', skillsDir: 'skills', mcpFormat: 'codex-toml' },
    } satisfies ProviderManifest;
    expect(blocked(project, provider)).toBe(true);
    expect(blocked({ ...project, dataPolicy: 'training_allowed' }, provider)).toBe(false);
  });

  it('buffers event_push per task and reconciles repeated chunks without removing valid duplicate tokens', () => {
    const message = push({ type: 'event_push', version, event });
    const state = reducer(reducer(initialState, message), message);
    expect(state.events.t).toEqual([event, event]);
    const last = { ...event, text: '!' };
    expect(joinEvents([event, event], [event, last])).toEqual([event, event, last]);
    const other = reducer(state, { type: 'event_push', version, event: { ...event, taskId: 'u' } });
    expect(other.events.u).toHaveLength(1);
    expect(other.events.t).toHaveLength(2);
    expect(joinEvents(Array<AgentEvent>(650).fill(event), [])).toHaveLength(600);
    expect(() => parseFrame('{"version":"0.1.0","type":"event_push","event":{}}')).toThrow();
  });

  it('matches portable subtree conflicts while respecting transitive dependencies and path boundaries', () => {
    const part = (id: string, path: string, dependsOn: string[] = []) => ({ id, writeScope: [path], dependsOn });
    const first = part('one', 'src\\Web/');
    const second = part('two', 'src/web/index.ts');
    expect(detectScopeConflicts([first, second, part('three', 'src/website')]))
      .toEqual([{ path: 'src/web/index.ts', subtaskIds: ['one', 'two'] }]);
    expect(detectScopeConflicts([first, part('two', 'docs', ['one']), part('three', 'src/web', ['two'])])).toEqual([]);
  });

  it('parses CRLF patches, file metadata, line numbers, and content beginning with repeated signs', () => {
    const lines = parseDiff('--- a/file\r\n+++ b/file\r\n@@ -8,2 +5,2 @@\r\n keep\r\n--- drop\r\n+++ add');
    expect(lines.map(l => l.kind)).toEqual(['meta', 'meta', 'hunk', 'context', 'remove', 'add']);
    expect(lines[4]).toMatchObject({ text: '--- drop', old: 9 });
    expect(lines[5]?.next).toBe(6);
  });
});

describe('REST contract', () => {
  it('uses same-origin paths, encodes IDs/queries, preserves zero, and sets the optional Bearer token', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json([]));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi('test-token');
    await api.events('task/a', { afterSeq: 0, limit: 50 });
    await api.usage({ providerId: 'codex', projectId: '项目 & 1', taskId: undefined });
    await createApi().health();
    const calls = fetchMock.mock.calls;
    expect(calls[0]?.[0]).toBe('/api/v1/tasks/task%2Fa/events?afterSeq=0&limit=50');
    expect(new Headers(calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer test-token');
    const url = new URL(String(calls[1]?.[0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/telemetry/usage');
    expect(Object.fromEntries(url.searchParams)).toEqual({ providerId: 'codex', projectId: '项目 & 1' });
    expect(new Headers(calls[2]?.[1]?.headers).has('Authorization')).toBe(false);
  });

  it('uses strict payloads for plan execution and approval and accepts empty DELETE responses', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    await api.dispatchPlan('p', executionOptions({ command: '["node","test suite.js"]', budget: '0' }));
    await api.decide('r', { decision: 'deny', decidedVia: 'mobile', reason: '跳过' });
    await expect(api.deleteAsset('rules', 'x')).resolves.toBeUndefined();
    const calls = fetchMock.mock.calls;
    expect(calls[0]?.[0]).toBe('/api/v1/plans/p/dispatch');
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ verifyCommand: ['node', 'test suite.js'], budgetLimitUsd: 0 });
    expect(calls[1]?.[0]).toBe('/api/v1/approvals/r/decide');
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ decision: 'deny', decidedVia: 'mobile', reason: '跳过' });
    expect(calls[2]?.[1]).toMatchObject({ method: 'DELETE', body: undefined });
  });

  it('reports daemon AgentDeskError bodies, validation paths and non-JSON proxy errors', async () => {
    const error = { code: 'SCOPE_CONFLICT', message: 'Conflicting write scope' };
    const issues = [{ path: ['subtasks', 1, 'prompt'], code: 'invalid_type' }];
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(error, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ code: 'INVALID_INPUT', message: 'Invalid request', issues }, { status: 400 }))
      .mockResolvedValueOnce(new Response('upstream offline', { status: 502 })));
    const api = createApi();
    await expect(api.dispatchPlan('p')).rejects.toMatchObject({ ...error, status: 409 });
    await expect(api.createPlan({ objective: 'test', projectId: 'p', subtasks: [] })).rejects.toMatchObject({ issues });
    await expect(api.health()).rejects.toMatchObject({ status: 502, code: 'HTTP_ERROR' });
  });

  it('maps task actions, plan generation and provider probing to the daemon paths and body shapes', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApi();
    const generate = { projectId: 'p', objective: 'test', plannerProviderId: 'codex' };
    const merge = { strategy: 'squash', cleanup: true, commitMessage: 'reviewed' } as const;
    await api.generatePlan(generate);
    await api.probe('codex');
    await api.prompt('t', 'test');
    await api.review('t', 'reviewer');
    await api.merge('t', merge);
    await api.cancel('t');
    await api.terminal('t');
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method,
      init?.body && JSON.parse(String(init.body))])).toEqual([
      ['/api/v1/plans/generate', 'POST', generate],
      ['/api/v1/providers/probe', 'POST', { providerId: 'codex' }],
      ['/api/v1/tasks/t/prompt', 'POST', { prompt: 'test' }],
      ['/api/v1/tasks/t/review', 'POST', { reviewerProviderId: 'reviewer' }],
      ['/api/v1/tasks/t/merge', 'POST', merge],
      ['/api/v1/tasks/t/cancel', 'POST', {}],
      ['/api/v1/tasks/t/terminal', 'GET', undefined],
    ]);
  });
});

describe('relay readiness', () => {
  it('imports a hash token and immediately removes it from browser history', () => {
    const replaceState = vi.fn(), setItem = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal('location', { hash: '#token=test%2Btoken', pathname: '/', search: '?view=1' });
    vi.stubGlobal('localStorage', { setItem });
    vi.stubGlobal('history', { replaceState });
    expect(readToken()).toBe('test+token');
    expect(setItem).toHaveBeenCalledWith('agentdesk.relayToken', 'test+token');
    expect(replaceState).toHaveBeenCalledWith(undefined, '', '/?view=1');
  });

  it('authenticates optional relay connections, sends exact decisions, backs off and stops on close', () => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      send = vi.fn();
      close = () => this.onclose?.();
      constructor(readonly url: URL) { sockets.push(this); }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    const handlers = { onPush: vi.fn(), onStatus: vi.fn(), onError: vi.fn() };
    const client = connectSocket({ token: 'test', ...handlers });
    const first = sockets[0]!;
    first.onopen?.();
    expect(first.url.href).toBe('wss://example.test/ws');
    expect(JSON.parse(first.send.mock.calls[0]![0])).toEqual({ type: 'auth', version, token: 'test' });
    for (const status of ['offline', 'online', 'online']) {
      first.onmessage?.({ data: JSON.stringify({ type: 'node_heartbeat', version, node: { ...node, status } }) });
    }
    expect(handlers.onStatus.mock.calls).toEqual([['online'], ['offline'], ['online']]);
    client.decide(decision, 'mobile');
    expect(JSON.parse(first.send.mock.calls[1]![0])).toEqual({ type: 'approval_decision', version, decision, decidedVia: 'mobile' });
    first.close();
    vi.advanceTimersByTime(750);
    sockets[1]!.close();
    vi.advanceTimersByTime(1499);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    client.close();
    vi.runAllTimers();
    expect(sockets).toHaveLength(3);
    const local = connectSocket({ token: '', ...handlers });
    sockets[3]!.onopen?.();
    expect(sockets[3]!.send).not.toHaveBeenCalled();
    local.close();
  });
});

describe('SSR shell', () => {
  it('renders all five desktop views in navigation without accessing browser globals', () => {
    const html = renderToStaticMarkup(createElement(App));
    for (const label of ['任务控制台', '计划工作室', '审阅与合并', '资产中心', '用量与节点', '手机预览']) {
      expect(html).toContain(label);
    }
  });

  it('renders mobile approval, task and dispatch navigation', () => {
    const html = renderToStaticMarkup(createElement(App, { initialMobile: true }));
    for (const label of ['移动导航', '审批', '任务', '派单']) expect(html).toContain(label);
    expect(html).not.toContain('手机预览');
  });
});
