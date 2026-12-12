import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDeskStore } from '@agentdesk/core';
import { RelayMessageSchema, type PermissionRequest } from '@agentdesk/shared';
import { contributor, decision, mock, reviewer, subtask } from '../../../../packages/core/src/__tests__/fixtures.js';
import { git, gitFixture, temporaryDirectory, write } from '../../../../packages/git-worktree/src/__tests__/git-fixture.js';
import { createDaemonServer, relayConfig, relayFromEnv } from '../index.js';

const timeout = { timeout: 20_000, interval: 50 };
const providers = [mock, reviewer, contributor];

describe('Cloudflare Access relay configuration', () => {
  const base = { url: 'wss://desk.example.com', token: 'daemon' };
  const idKey = 'AGENTDESK_CF_ACCESS_CLIENT_ID';
  const secretKey = 'AGENTDESK_CF_ACCESS_CLIENT_SECRET';
  const access = { cfAccessClientId: 'test.access', cfAccessClientSecret: 'test-secret' };

  afterEach(() => { vi.unstubAllEnvs(); });

  it('keeps Access optional and requires a configured relay when credentials are present', () => {
    vi.stubEnv('AGENTDESK_RELAY_URL', undefined).stubEnv('AGENTDESK_RELAY_TOKEN', undefined);
    vi.stubEnv(idKey, undefined).stubEnv(secretKey, undefined);
    expect(relayFromEnv()).toBeUndefined();
    vi.stubEnv(idKey, access.cfAccessClientId).stubEnv(secretKey, access.cfAccessClientSecret);
    expect(relayFromEnv).toThrow('Set both AGENTDESK_RELAY_URL and AGENTDESK_RELAY_TOKEN');
    vi.stubEnv('AGENTDESK_RELAY_URL', base.url).stubEnv('AGENTDESK_RELAY_TOKEN', base.token);
    expect(relayFromEnv()).toEqual({ ...base, ...access });
    vi.stubEnv(idKey, undefined).stubEnv(secretKey, undefined);
    expect(relayFromEnv()).toEqual(base);
    expect(relayConfig(base).headers).toBeUndefined();
  });

  it('requires both credentials and rejects blank, split or unsafe header values from either source', () => {
    vi.stubEnv('AGENTDESK_RELAY_URL', base.url).stubEnv('AGENTDESK_RELAY_TOKEN', base.token);
    for (const invalid of [undefined, '', ' ', ' leading', 'trailing ', 'two words', 'a\tb', 'a\r', 'b\n', 'a\r\nX: b', 'a,b']) {
      const error = invalid === undefined ? 'Set both ' + idKey + ' and ' + secretKey : 'non-blank single tokens';
      for (const pair of [{ ...access, cfAccessClientId: invalid }, { ...access, cfAccessClientSecret: invalid }]) {
        vi.stubEnv(idKey, pair.cfAccessClientId).stubEnv(secretKey, pair.cfAccessClientSecret);
        expect(relayFromEnv).toThrow(error);
        expect(() => relayConfig({ ...base, ...pair })).toThrow(error);
      }
    }
  });

  it('requires WSS for remote Access upgrades and keeps secrets out of the URL', () => {
    const config = relayConfig({ ...base, ...access, url: 'https://desk.example.com' });
    expect(config.url.href).toBe('wss://desk.example.com/ws/daemon');
    expect(config.headers).toEqual({
      'CF-Access-Client-Id': access.cfAccessClientId, 'CF-Access-Client-Secret': access.cfAccessClientSecret,
    });
    for (const url of ['ws://desk.example.com', 'http://desk.example.com', 'ws://localhost.example.com']) {
      expect(() => relayConfig({ ...base, ...access, url })).toThrow('Remote relay connections require wss://');
    }
  });
});

describe('AgentDesk local daemon', () => {
  it('validates HTTP input, exposes nodes and probes, manages durable assets and projects, isolates SPA routes', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const webDistDir = join(root, 'web');
    write(join(webDistDir, 'index.html'), '<html>AgentDesk SPA</html>');
    write(join(webDistDir, 'entry.js'), 'app()');
    write(join(root, 'assets', 'skills', 'test', 'SKILL.md'), '# Fixture\n');
    const app = await createDaemonServer({ dataDir: root, providers, nodeId: 'oci-phoenix', webDistDir });
    const get = (url: string) => app.inject('/api/v1' + url);
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url: '/api/v1' + url, payload });
    try {
      expect((await get('/health')).json()).toMatchObject({ ok: true, nodeId: 'oci-phoenix' });
      expect((await get('/nodes')).json()).toMatchObject([{ id: 'oci-phoenix', os: 'linux', status: 'online' }]);
      expect((await get('/providers')).json()).toEqual(providers);
      expect((await post('/providers/probe', { providerId: 'mock' })).json()).toMatchObject({ mock: { available: true } });
      expect((await get('/tasks/missing')).statusCode).toBe(404);
      expect((await post('/projects', { unexpected: true })).statusCode).toBe(400);
      expect((await app.inject({ url: '/api/v1/health', headers: { origin: 'https://example.invalid' } })).statusCode).toBe(403);
      expect((await app.inject('/review/42')).body).toContain('AgentDesk SPA');
      expect((await app.inject('/entry.js')).body).toBe('app()');
      expect((await app.inject('/api/missing')).statusCode).toBe(404);
      expect((await app.inject('/ws/missing')).statusCode).toBe(404);

      const assets = {
        rules: { name: '规则', content: 'Verify carefully' },
        mcps: { transport: 'stdio', command: 'node', args: [], env: { KEY: '${secret:KEY}' } },
        profiles: { name: 'Dev', ruleIds: ['item'], permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' } },
      };
      for (const [group, payload] of Object.entries(assets)) {
        const response = await app.inject({ method: 'PUT', url: '/api/v1/assets/' + group + '/item', payload });
        expect(response.statusCode).toBe(200);
      }
      expect((await get('/assets')).json()).toMatchObject({
        skills: [{ name: 'Fixture' }], rules: [assets.rules], mcps: [assets.mcps], profiles: [assets.profiles],
      });
      expect((await app.inject({ method: 'PUT', url: '/api/v1/assets/rules/item',
        payload: { ...assets.rules, id: 'other' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PUT', url: '/api/v1/assets/rules/item',
        payload: { ...assets.rules, content: 'new' } })).statusCode).toBe(200);
      expect(readFileSync(join(root, 'assets', 'rules', 'item.md'), 'utf8')).toContain('new');
      for (const group of Object.keys(assets)) {
        const response = await app.inject({ method: 'DELETE', url: '/api/v1/assets/' + group + '/item' });
        expect(response.statusCode).toBe(204);
      }
      expect((await get('/assets')).json()).toMatchObject({ rules: [], mcps: [], profiles: [] });

      const project = await post('/projects', { id: 'local', repoPath, worktreeRoot, name: 'fixture' });
      expect(project.statusCode).toBe(201);
      expect((await get('/projects')).json()).toEqual([project.json()]);
      const task = { projectId: 'local', prompt: 'private', title: 'private', providerId: contributor.id };
      expect((await post('/tasks', task)).statusCode).toBe(403);
      expect((await post('/tasks', { ...task, providerId: 'unknown' })).statusCode).toBe(503);
      expect((await post('/tasks', { ...task, verifyCommand: 'unsafe | command' })).statusCode).toBe(400);
      const plan = await post('/plans/generate', { projectId: 'local', plannerProviderId: mock.id, objective: 'plan' });
      expect(plan.statusCode).toBe(201);
      expect((await post('/plans/' + plan.json().id + '/dispatch', {})).statusCode).toBe(409);
      expect((await app.inject({ method: 'DELETE', url: '/api/v1/projects/local' })).statusCode).toBe(204);
      expect((await get('/projects')).json()).toEqual([]);
      expect((await get('/plans')).json()).toEqual([]);
    } finally { await app.close(); }
  }, 30_000);

  it('serves a real HTTP + WS plan, authorizes from both transports, reviews, merges and accounts for usage', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const app = await createDaemonServer({ port: 0, dataDir: root, providers, heartbeatMs: 100 });
    const address = await app.start();
    const url = address + '/api/v1';
    const socket = new WebSocket(address.replace('http:', 'ws:') + '/ws');
    const messages: { type: string; request?: PermissionRequest; version?: string }[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    const post = async (path: string, data: object, code = 200) => {
      const response = await fetch(url + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
      });
      const body = await response.text();
      expect(response.status, body).toBe(code);
      return JSON.parse(body) as Record<string, unknown>;
    };
    try {
      await once(socket, 'open');
      socket.send('{');
      await vi.waitUntil(() => messages.some((m) => m.type === 'error'), timeout);
      await post('/projects', { id: 'p', name: 'p', repoPath, worktreeRoot }, 201);
      const plan = await post('/plans', { projectId: 'p', objective: 'parallel',
        subtasks: [subtask('left', []), subtask('right', [])] }, 201);
      const { tasks } = await post('/plans/' + plan.id + '/dispatch', {}, 202);
      expect(tasks).toHaveLength(2);
      await vi.waitUntil(() => messages.filter((m) => m.type === 'approval_request').length === 2, timeout);
      const requests = messages.filter((m) => m.type === 'approval_request').map((m) => m.request!);
      const [first, second] = requests;
      const get = (path: string) => app.inject('/api/v1' + path);
      expect((await get('/approvals')).json().pending).toHaveLength(2);
      expect((await get('/tasks/' + first!.taskId + '/terminal')).json()).toMatchObject({ shell: false });
      expect((await app.inject({ method: 'DELETE', url: '/api/v1/projects/p' })).statusCode).toBe(409);
      await post('/approvals/' + first!.id + '/decide', { decision: 'allow', decidedVia: 'desktop' });
      socket.send(JSON.stringify({ type: 'approval_decision', decision: decision(second!.id), decidedVia: 'mobile' }));
      await vi.waitUntil(() => messages.filter((m) => m.type === 'approval_decision').length === 2, timeout);
      await vi.waitUntil(() => app.store.requirePlan(String(plan.id)).status === 'reviewing', timeout);
      expect((await get('/approvals')).json().pending).toEqual([]);
      expect(app.store.getApproval(second!.id)?.decidedVia).toBe('mobile');
      await post('/approvals/' + first!.id + '/decide', { decision: 'deny' }, 409);
      for (const request of requests) {
        const path = '/tasks/' + request.taskId;
        const task = (await get(path)).json();
        expect(task.status).toBe('reviewing');
        expect((await get(path + '/events?afterSeq=0&limit=1')).json()).toHaveLength(1);
        expect((await get(path + '/diff')).json().patch).toContain('+written');
        if (request === first) {
          expect((await post(path + '/review', { reviewerProviderId: reviewer.id })).reviewSummary).toContain('Reviewed');
        }
        await post(path + '/merge', { strategy: 'squash', cleanup: true });
        expect(existsSync(task.worktreePath)).toBe(false);
      }
      expect(git(repoPath, 'status', '--porcelain')).toBe('');
      expect((await get('/telemetry/usage?providerId=mock')).json()).toHaveLength(2);
      expect((await get('/telemetry/summary?projectId=p')).json()).toMatchObject({
        estimatedApiCostUsd: 0.00062, apiUsage: { inputTokens: 200 }, subscriptionUsage: { inputTokens: 100 },
      });
      for (const m of messages.filter((m) => m.type.startsWith('approval_') || m.type === 'event_push')) {
        expect(RelayMessageSchema.safeParse(m).success).toBe(true);
      }
      expect(messages.map((m) => m.type)).toEqual(expect.arrayContaining(['node_heartbeat', 'task_updated', 'event_push']));
      expect(messages.filter((m) => m.type === 'node_heartbeat').length).toBeGreaterThan(1);
    } finally {
      socket.terminate();
      await app.close();
    }
  }, 60_000);

  it('cancels a paused standalone task on shutdown and preserves its decisions after reopening', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const app = await createDaemonServer({ dataDir: root, providers });
    try {
      app.store.createProject({ id: 'p', name: 'Test', repoPath, worktreeRoot });
      const response = await app.inject({ method: 'POST', url: '/api/v1/tasks',
        payload: { projectId: 'p', title: 'shutdown', providerId: mock.id, prompt: 'pause' } });
      expect(response.statusCode).toBe(202);
      await vi.waitUntil(() => app.orchestrator.permissionGate.listPending()[0], timeout);
    } finally { await app.close(); }
    const reopened = await createDaemonServer({ dataDir: root, providers });
    try {
      const [task] = reopened.store.listTasks();
      expect(task?.status).toBe('cancelled');
      expect(reopened.store.listSessions(task!.id)[0]?.exitCode).toBe(130);
      expect((await reopened.inject('/api/v1/approvals')).json()).toMatchObject({
        pending: [], history: [{ decision: { decision: 'deny' }, decidedVia: 'policy' }],
      });
    } finally { await reopened.close(); }
  }, 30_000);

  it('leaves caller-owned SQLite open and marks the node offline on shutdown', async () => {
    const root = temporaryDirectory();
    const store = new AgentDeskStore();
    try {
      const app = await createDaemonServer({ store, dataDir: root, nodeId: 'local-win' });
      expect((await app.inject('/api/v1/providers')).json()).toHaveLength(6);
      await app.close();
      expect(store.getNode('local-win')?.status).toBe('offline');
    } finally { store.close(); }
  });
});
