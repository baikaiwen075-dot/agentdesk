import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION as version, type InvalidationResource } from '@agentdesk/shared';
import { TaskInspector } from '../components/TaskInspector';
import type { Bootstrap, Task } from '../lib/api';
import * as desk from '../lib/desk';
import * as ws from '../lib/ws';

let unmount: (() => void) | undefined;
afterEach(() => {
  if (unmount) act(unmount);
  unmount = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const invalidate = (resource: InvalidationResource) => ({ version, type: 'resource_invalidated', resource } as const);
it('validates resource notifications strictly', () => {
  for (const resource of ['schedules', 'briefings', 'assets'] as const) {
    expect(ws.parseFrame(JSON.stringify(invalidate(resource)))).toEqual(invalidate(resource));
  }
  for (const extra of [{ resource: 'tasks' }, { resource: null }, { resource: ['assets'] }, { id: 1 }]) {
    expect(() => ws.parseFrame(JSON.stringify({ ...invalidate('assets'), ...extra }))).toThrow();
  }
});

it('does not mount artifact or diff readers on the default progress tab', async () => {
  const readers = vi.spyOn(desk, 'useResource').mockReturnValue({ loading: true, reload: vi.fn() });
  const api = vi.fn();
  vi.stubGlobal('fetch', api);
  const timestamp = new Date().toISOString();
  const task: Task = {
    id: 't', projectId: 'p', nodeId: 'local-win', title: 'test', prompt: 'test', status: 'running',
    worktreePath: '/work', writeScope: [], createdAt: timestamp, updatedAt: timestamp,
  };
  function Test() {
    const model = desk.useDeskModel('');
    return createElement(desk.DeskContext.Provider, { value: { ...model, task, tasks: [task] } },
      createElement(TaskInspector, { task }));
  }
  const html = renderToStaticMarkup(createElement(Test));
  expect(html).toContain('aria-pressed="true">进度流');
  expect(html).toContain('产出物预览');
  for (const [key, load] of readers.mock.calls) if (key) await load();
  expect(readers.mock.calls.filter(([key]) => !!key)).toHaveLength(0);
  expect(api).not.toHaveBeenCalled();
});

// A hook-only root renders no DOM children. Exercise actual React effects, rerenders
// and cleanup with just the two event targets needed by the client renderer.
async function mount<T>(hook: () => T) {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: false, nodeType: 9 });
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', { document: page, HTMLIFrameElement: class {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', ownerDocument: page, namespaceURI: 'http://www.w3.org/1999/xhtml',
  }) as unknown as HTMLElement);
  let current!: T;
  function Reader() { current = hook(); return null; }
  await act(async () => root.render(createElement(Reader)));
  unmount = () => root.unmount();
  return {
    read: () => current,
    tick: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
    visibility: (hidden: boolean) => act(async () => {
      page.hidden = hidden;
      page.dispatchEvent(new Event('visibilitychange'));
    }),
  };
}

it('pauses polling while hidden and resumes immediately without parallel timers', async () => {
  const load = vi.fn(async () => 1);
  const view = await mount(() => desk.useResource('active', load, 0, 5000));
  expect(view.read().data).toBe(1);
  await view.tick(5000);
  expect(load).toHaveBeenCalledTimes(2);
  await view.visibility(true);
  await view.tick(30_000);
  expect(load).toHaveBeenCalledTimes(2);
  await view.visibility(false);
  expect(load).toHaveBeenCalledTimes(3);
  await view.tick(5000);
  expect(load).toHaveBeenCalledTimes(4);
});

const snapshot: Bootstrap = {
  health: { ok: true, version, nodeId: 'oci-phoenix' }, projects: [], nodes: [], providers: [], tasks: [],
  pending: [], schedules: [], briefings: [], assets: { rules: [], skills: [], profiles: [], mcps: [] },
};

async function workspace(status = 200, delayed?: Promise<Response>) {
  let socket!: Parameters<typeof ws.connectSocket>[0];
  vi.spyOn(ws, 'connectSocket').mockImplementation(options => {
    socket = options;
    return { close: vi.fn(), decide: vi.fn() };
  });
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.slice('/api/v1/'.length).split('?')[0]!;
    calls.push(path);
    if (path === 'bootstrap') return delayed ?? Response.json(snapshot, { status });
    if (path === 'approvals') return Response.json({ pending: [] });
    return Response.json(snapshot[path as keyof Bootstrap] ?? []);
  });
  const view = await mount(() => desk.useDeskModel(''));
  return {
    ...view, calls,
    status: (next: ws.Connection) => act(async () => socket.onStatus(next)),
    push: (frame: ws.Push) => act(async () => socket.onPush(frame)),
  };
}

it('seeds all resources once, targets invalidations and syncs only on stale visibility or recovery', async () => {
  const view = await workspace();
  expect(view.calls).toEqual([]);
  await view.status('online');
  await view.tick(250);
  await view.status('online');
  await view.visibility(true);
  await view.visibility(false);
  expect(view.calls).toEqual(['bootstrap']);
  expect(view.read().library.data).toEqual(snapshot.assets);
  expect(view.read().briefings.data).toEqual([]);
  expect(view.read().schedules.data).toEqual([]);
  await view.push(invalidate('schedules'));
  await view.push(invalidate('briefings'));
  await view.push(invalidate('assets'));
  await act(async () => { await view.read().library.reload(); });
  await view.tick(61_000);
  expect(view.calls).toEqual(['bootstrap', 'schedules', 'briefings', 'assets', 'assets']);
  await view.visibility(false);
  await view.status('offline');
  await view.status('online');
  expect(view.calls.filter(p => p === 'bootstrap')).toHaveLength(3);
});

it('uses the 250 ms fallback only once and replays concurrent socket changes', async () => {
  let finish!: (response: Response) => void;
  const view = await workspace(200, new Promise(resolve => { finish = resolve; }));
  await view.tick(249);
  expect(view.calls).toEqual([]);
  await view.tick(1);
  await view.status('online');
  await view.push(invalidate('assets'));
  const node = { id: 'local-win', os: 'win32', arch: 'x64', capabilities: [], status: 'online', lastHeartbeatAt: new Date().toISOString() } as const;
  await view.push({ type: 'node_heartbeat', version, node: { ...node, capabilities: [] } });
  await act(async () => finish(Response.json({ ...snapshot, assets: { ...snapshot.assets, rules: [{ id: 'stale' }] } })));
  expect(view.calls).toEqual(['bootstrap', 'assets']);
  expect(view.read().state.nodes).toEqual([node]);
  expect(view.read().assets.rules).toEqual([]);
});

it.each([404, 413])('falls back to nine independent reads on %i', async status => {
  const view = await workspace(status);
  await view.status('online');
  await view.tick(60_000);
  expect(view.calls.sort()).toEqual(['approvals', 'assets', 'bootstrap', 'briefings', 'health', 'nodes', 'projects', 'providers', 'schedules', 'tasks']);
  expect(view.read().state.health).toEqual(snapshot.health);
  expect(view.read().schedules.loading).toBe(false);
  expect(view.read().syncError).toBe('');
});

it('surfaces authentication failure without fanning out requests', async () => {
  const view = await workspace(401);
  await view.status('online');
  expect(view.calls).toEqual(['bootstrap']);
  expect(view.read().syncError).toBeTruthy();
  expect(view.read().loading).toBe(false);
});
