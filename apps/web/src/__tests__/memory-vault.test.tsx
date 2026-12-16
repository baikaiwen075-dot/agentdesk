import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type NodeDescriptor, type Project } from '@agentdesk/shared';
import { ApprovalCard } from '../components/ApprovalCard';
import { TaskQueue } from '../components/TaskQueue';
import { createApi, type MemorySearchHit, type Task } from '../lib/api';
import * as desk from '../lib/desk';
import { MemoryVaultView, searchVault } from '../views/MemoryVaultView';
import { TelemetryNodesView } from '../views/TelemetryNodesView';

const timestamp = '2026-12-15T08:00:00Z';
const project: Project = {
  id: 'p', dataPolicy: 'private', name: '控制台', repoPath: 'D:\\desk', createdAt: timestamp, defaultBranch: 'main',
};
const hit: MemorySearchHit = {
  id: 'm', projectId: 'p', department: 'software', kind: 'decision', source: 'auto_review',
  title: '索引策略', content: '同步中文与代码标识符', snippet: '同步中文…', tags: ['fts5'],
  pinned: true, archived: false, recallCount: 8, lastRecalledAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
};
const task: Task = {
  id: 't', projectId: 'p', title: '检查索引', prompt: '检查', status: 'running', providerId: 'codex', nodeId: 'oci-phoenix',
  writeScope: [], createdAt: timestamp, updatedAt: timestamp,
};
const worker: NodeDescriptor = {
  id: 'oci-phoenix', os: 'linux', arch: 'arm64', status: 'online', lastHeartbeatAt: timestamp,
  capabilities: ['git-worktree', 'folder-artifacts', 'acp', 'headless', 'provider:codex', 'provider:gemini-cli'],
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function render(page: ReactNode, nodes: NodeDescriptor[] = [], current?: Project, nodeId?: NodeDescriptor['id']) {
  function Workspace() {
    const model = desk.useDeskModel('');
    const tasks = [task, { ...task, id: 'old', status: 'completed' as const }, { ...task, id: 'local', nodeId: 'local-win' as const }];
    const health = nodeId && { ok: true, version: PROTOCOL_VERSION, nodeId } as const;
    const state = { ...model.state, tasks, nodes, health, projects: current ? [current] : [] };
    return <desk.DeskContext.Provider value={{ ...model, state, tasks, project: current }}>{page}</desk.DeskContext.Provider>;
  }
  return renderToStaticMarkup(<Workspace/>);
}

describe('memory REST and dispatch contracts', () => {
  it('maps all memory operations, preserves false flags, and treats recall as a fresh preview', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const api = createApi('token');
    const data = { title: '规范', content: '提交前验证', projectId: project.id };
    const patch = { department: null, projectId: null, pinned: false };
    const recall = { query: '验证', recordRecall: false };
    await api.memories();
    await api.memories({ projectId: 'p/a', q: 'A+B 中文', pinned: false, includeArchived: true, limit: 5 });
    await api.memory('a/b');
    await api.createMemory(data);
    await api.updateMemory('a/b', patch);
    await expect(api.deleteMemory('a/b')).resolves.toBeUndefined();
    await api.recallMemories(recall);
    await api.backfillMemories();
    await api.backfillMemories({ projectId: 'p' });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.body && JSON.parse(String(init.body))])).toEqual([
      ['/api/v1/memories', 'GET', undefined],
      ['/api/v1/memories?projectId=p%2Fa&q=A%2BB+%E4%B8%AD%E6%96%87&pinned=false&includeArchived=true&limit=5', 'GET', undefined],
      ['/api/v1/memories/a%2Fb', 'GET', undefined], ['/api/v1/memories', 'POST', data],
      ['/api/v1/memories/a%2Fb', 'PATCH', patch], ['/api/v1/memories/a%2Fb', 'DELETE', undefined],
      ['/api/v1/memories/recall', 'POST', recall], ['/api/v1/memories/backfill', 'POST', {}],
      ['/api/v1/memories/backfill', 'POST', { projectId: 'p' }],
    ]);
    const headers = fetch.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(headers.every(h => h.get('Authorization') === 'Bearer token')).toBe(true);
    for (const i of [3, 7, 8]) expect(headers[i]?.has('Idempotency-Key')).toBe(true);
    expect(headers[6]?.has('Idempotency-Key')).toBe(false);
  });

  it('propagates explicit opt-outs to the project, task, race, planner, plan dispatch and scheduler', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const api = createApi();
    const fields = { projectId: 'p', title: '任务', prompt: '核对', useMemory: false };
    await api.updateProject('p', { memoryEnabled: false });
    await api.dispatchTask({ ...fields, providerId: 'codex' });
    await api.dispatchRace({ ...fields, providerIds: ['codex', 'other'] });
    await api.generatePlan({ projectId: 'p', objective: '核对', plannerProviderId: 'codex', useMemory: false });
    await api.dispatchPlan('plan', { useMemory: false });
    await api.updateSchedule('schedule', { useMemory: false });
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0]).toEqual({ memoryEnabled: false });
    for (const body of bodies.slice(1)) expect(body.useMemory).toBe(false);
  });
});

describe('Star-Dome Memory Vault', () => {
  it('merges only scoped lists and preserves pin priority and ascending BM25 order', async () => {
    const global = { ...hit, id: 'g', projectId: undefined, pinned: false, score: -3 };
    const memories = vi.fn<ReturnType<typeof createApi>['memories']>(async filter =>
      filter?.globalOnly ? [global] : [hit, { ...hit, id: 'b', pinned: false, score: -1 }]);
    const fields = { q: '索引', includeArchived: true, department: 'software' } as const;
    const filter = { ...fields, projectId: 'p' };
    const combined = await searchVault({ memories }, 'both', filter);
    expect(combined.map(item => item.id)).toEqual(['m', 'g', 'b']);
    expect(memories.mock.calls).toEqual([[filter], [{ ...fields, globalOnly: true }]]);
    memories.mockClear();
    await searchVault({ memories }, 'project', filter);
    await searchVault({ memories }, 'global', filter);
    await searchVault({ memories }, 'both', fields);
    expect(memories.mock.calls).toEqual([[filter], [{ ...fields, globalOnly: true }], [{ ...fields, globalOnly: true }]]);
  });

  it('shows scoped KPIs, text snippets, escaped content, source and reversible actions', () => {
    vi.spyOn(desk, 'useResource').mockReturnValue({
      data: [hit, { ...hit, id: 'g', projectId: undefined, archived: true, pinned: false, source: 'manual', snippet: '<b>文本</b>' }],
      loading: false, reload: vi.fn(),
    });
    const html = render(<MemoryVaultView initialQuery="中文" selectedId="m"/>, [], { ...project, memoryEnabled: false });
    for (const text of ['value="中文"', 'data-selected="true"', '召回演练', '一键回填历史', '新建记忆', '仅看置顶', '包含已归档',
      '项目 1 · 全局 1', '>16</strong>', '已关闭', '索引策略', '架构决策', '审阅沉淀', '软件研发部', '#fts5', '同步中文…',
      '展开全文', '召回 8 次', '取消置顶', '编辑', '取消归档', '删除', '&lt;b&gt;文本&lt;/b&gt;']) expect(html).toContain(text);
    expect(html).not.toContain(hit.content);
    const noProject = render(<MemoryVaultView/>);
    expect(noProject).toContain('未选择项目');
    expect(noProject).not.toContain('仅当前项目');
  });
});

describe('dual-node operations', () => {
  it('separates runtime and provider pills, counts tasks by node, and limits probes to online nodes', () => {
    const html = render(<TelemetryNodesView/>, [worker]);
    for (const text of ['运行中 1 · 累计 2 项任务', '运行中 1 · 累计 1 项任务', 'folder-artifacts', 'git-worktree',
      '上报模型', 'codex', 'gemini-cli']) expect(html).toContain(text);
    expect(html).not.toMatch(/provider:|install-worker/);
    expect(html.match(/探测节点模型/g)).toHaveLength(1);
    const offline = render(<TelemetryNodesView/>, [{ ...worker, status: 'offline' }]);
    expect(offline).toContain('bash deploy/ubuntu24/install-worker.sh');
    expect(offline).toContain('install-cloud-control.sh');
    expect(offline).toContain('主控节点');
    expect(offline).not.toContain('主控节点 · 24h');
    expect(offline).not.toMatch(/探测节点模型|gemini-cli/);
  });

  it('labels cloud control and explains why phone access survives Windows shutdown', () => {
    const html = render(<TelemetryNodesView/>, [worker, {
      ...worker, id: 'local-win', os: 'win32', status: 'offline',
    }], project, 'oci-phoenix');
    expect(html).toMatch(/local-win<\/h3>.*算力节点 · Worker.*Windows 本地算力节点当前离线/);
    expect(html).toMatch(/oci-phoenix<\/h3>.*主控节点 · 24h/);
    expect(html).toContain('云端主控与手机端仍可 24 小时正常运行');
    expect(html).not.toContain('install-worker.sh');
  });

  it('labels queue and approval cards with the execution node', () => {
    const html = render(<><TaskQueue/><ApprovalCard mobile request={{
      id: 'r', taskId: task.id, sessionId: 's', risk: 'medium', action: 'write_file', description: 'Edit', timestamp,
    }}/></>, [worker], project);
    expect(html.match(/class="pill violet">oci-phoenix/g)).toHaveLength(3);
    expect(html).toContain('class="pill cyan">local-win');
  });
});
