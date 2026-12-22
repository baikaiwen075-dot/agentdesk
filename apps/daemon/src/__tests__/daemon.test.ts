import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDeskStore } from '@agentdesk/core';
import * as compiler from '@agentdesk/config-compiler';
import { generateAccessToken, hashToken } from '@agentdesk/relay-protocol';
import { RelayMessageSchema, type PermissionRequest } from '@agentdesk/shared';
import { contributor, decision, mock, reviewer, subtask } from '../../../../packages/core/src/__tests__/fixtures.js';
import { git, gitFixture, temporaryDirectory, write } from '../../../../packages/git-worktree/src/__tests__/git-fixture.js';
import { createDaemonServer, relayConfig, relayFromEnv } from '../index.js';

const timeout = { timeout: 20_000, interval: 50 };
const providers = [mock, reviewer, contributor];

describe('bounded telemetry and asset snapshots', () => {
  it('returns the latest usage rows within the requested interval in chronological order', async () => {
    const dataDir = temporaryDirectory();
    const app = await createDaemonServer({ providers: [], dataDir, schedulerIntervalMs: 0 });
    try {
      const { store } = app;
      const projectId = store.createProject({ name: 'Usage', repoPath: dataDir }).id;
      const taskId = store.createTask({ projectId, title: 'usage', prompt: 'test', providerId: mock.id }).id;
      const sessionId = store.createSession({ taskId, providerId: mock.id, nodeId: 'local-win', worktreePath: dataDir }).id;
      const times = [1, 2, 3, 4].map(day => '2026-12-0' + day + 'T00:00:00.000Z');
      for (const recordedAt of times) store.recordUsage({
        projectId, taskId, sessionId, providerId: mock.id, billingMode: 'api', recordedAt,
        usage: { inputTokens: 1, outputTokens: 2 },
      });
      const usage = (query: string) => app.inject('/api/v1/telemetry/usage?' + query);
      expect((await usage('since=' + times[1] + '&limit=2')).json()).toMatchObject([
        { recordedAt: times[2] }, { recordedAt: times[3] },
      ]);
      expect((await usage('since=' + times[3] + '&limit=2000')).json()).toHaveLength(1);
      expect((await usage('since=2026-12-04T08:00:00%2B08:00&limit=1')).json()).toHaveLength(1);
      for (const query of ['since=no', 'limit=0', 'limit=2001', 'limit=1.5']) {
        expect((await usage(query)).statusCode).toBe(400);
      }
    } finally { await app.close(); }
  });

  it('reuses unchanged assets and reloads after PUT, DELETE and external skill edits', async () => {
    const dataDir = temporaryDirectory();
    const app = await createDaemonServer({ providers: [], dataDir, schedulerIntervalMs: 0 });
    const load = vi.spyOn(compiler, 'loadAssetLibrary');
    const assets = async () => (await app.inject('/api/v1/assets')).json();
    const url = '/api/v1/assets/rules/example';
    try {
      expect((await assets()).rules).toEqual([]);
      await assets();
      expect(load).toHaveBeenCalledTimes(1);
      for (const content of ['first', 'other']) {
        expect((await app.inject({ method: 'PUT', url, payload: { name: 'Test', content } })).statusCode).toBe(200);
        expect((await assets()).rules).toMatchObject([{ id: 'example', content }]);
      }
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
      expect((await assets()).rules).toEqual([]);
      const file = join(dataDir, 'assets', 'skills', 'example', 'SKILL.md');
      write(file, '# Initial');
      expect((await assets()).skills[0].name).toBe('Initial');
      write(file, '# Updated skill');
      expect((await assets()).skills[0].name).toBe('Updated skill');
      await assets();
      expect(load).toHaveBeenCalledTimes(6);
    } finally { load.mockRestore(); await app.close(); }
  });
});

describe('department packs and artifact routes', () => {
  it('installs idempotently, preserves customized MCPs and exposes archived output over REST', async () => {
    const root = temporaryDirectory();
    const app = await createDaemonServer({
      providers, dataDir: root, schedulerIntervalMs: 0,
      adapterFactory(manifest) {
        return {
          manifest, probe: async () => ({ available: true }),
          async startSession({ worktree }) {
            write(join(worktree.path, '复习 & 题.md'), '# 测试');
            return 'session';
          },
          async *prompt() {}, closeSession: async () => {}, cancel: async () => {}, decidePermission: async () => {},
        };
      },
    });
    const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: object) =>
      app.inject({ method, url: '/api/v1/' + path, payload });
    try {
      const custom = { id: 'context7', transport: 'streamable_http', url: 'https://example.test/mcp' };
      expect((await send('PUT', 'assets/mcps/context7', custom)).statusCode).toBe(200);
      const result = await send('POST', 'departments/learning/install', {});
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ departmentId: 'learning', rule: { id: 'dept-learning-rule' },
        profile: { id: 'dept-learning-profile' }, mcps: expect.arrayContaining([custom]) });
      expect((await send('POST', 'departments/learning/install')).json()).toEqual(result.json());
      expect((await send('GET', 'assets')).json().mcps).toEqual([custom]);
      expect((await send('POST', 'departments/software/install')).statusCode).toBe(200);
      expect((await send('GET', 'assets')).json().mcps).toEqual([custom, expect.objectContaining({ id: 'deepwiki' })]);
      expect((await send('POST', 'departments/unknown/install')).statusCode).toBe(404);
      const project = await send('POST', 'projects', {
        id: 'p', name: '学习', repoPath: join(root, 'notes'), worktreeRoot: join(root, 'wt'), workspaceMode: 'folder_artifacts',
      });
      expect(project.json().workspaceMode).toBe('folder_artifacts');
      expect((await send('PATCH', 'projects/p', { workspaceMode: 'git_worktree' })).json().workspaceMode).toBe('git_worktree');
      expect((await send('PATCH', 'projects/p', { workspaceMode: 'folder_artifacts' })).statusCode).toBe(200);
      const job = await send('POST', 'tasks', {
        providerId: mock.id, projectId: 'p', title: '题', prompt: '复习', roleProfileId: 'dept-learning-profile',
      });
      const path = 'tasks/' + job.json().id + '/artifacts';
      await vi.waitUntil(async () => (await send('GET', path)).json().archivedDir, timeout);
      expect((await send('GET', path)).json().files).toMatchObject([{ path: '复习 & 题.md', kind: 'markdown' }]);
      expect((await send('GET', path + '/content?path=' + encodeURIComponent('复习 & 题.md'))).json())
        .toMatchObject({ content: '# 测试', truncated: false });
      const bytes = await send('GET', path + '/download?path=' + encodeURIComponent('复习 & 题.md'));
      expect(Buffer.from(bytes.json().base64, 'base64').toString('utf8')).toBe('# 测试');
      expect((await send('GET', path + '/content?path=..%2Fsecret')).statusCode).toBe(400);
    } finally { await app.close(); }
  }, 25_000);
});

describe('long-term memories', () => {
  it('validates CRUD, scope, project settings, read-only previews and backfill over HTTP', async () => {
    const app = await createDaemonServer({ providers, dataDir: temporaryDirectory(), schedulerIntervalMs: 0 });
    const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
      app.inject({ method, url: '/api/v1/' + path, payload });
    try {
      const projectId = 'p';
      const project = await send('POST', 'projects', { id: projectId, name: '测试', repoPath: '/repo', memoryEnabled: false });
      expect(project.json().memoryEnabled).toBe(false);
      expect((await send('PATCH', 'projects/p', { memoryEnabled: true })).json().memoryEnabled).toBe(true);
      expect((await send('GET', 'projects')).json()).toMatchObject([{ memoryEnabled: true }]);
      expect((await send('PATCH', 'projects/p', { memoryEnabled: 'false' })).statusCode).toBe(400);
      const input = { projectId, kind: 'fact', department: 'admin', title: '简报', content: '使用代理节点', tags: [' FTS5 '] };
      const created = await send('POST', 'memories', input);
      expect(created.statusCode).toBe(201);
      const entry = created.json();
      expect(entry).toMatchObject({ ...input, source: 'manual', tags: ['FTS5'], pinned: false, recallCount: 0 });
      const path = 'memories/' + entry.id;
      expect((await send('GET', path)).json()).toEqual(entry);
      const found = await send('GET', 'memories?q=' + encodeURIComponent('节点') + '&projectId=p&pinned=false&limit=1');
      expect(found.json()).toMatchObject([{ id: entry.id, score: expect.any(Number), snippet: input.content }]);
      expect((await send('GET', 'memories?globalOnly=1')).json()).toEqual([]);
      const recall = { query: '如何使用 FTS5', projectId };
      const preview = await send('POST', 'memories/recall', recall);
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ hits: [{ id: entry.id }], context: expect.stringContaining(input.content) });
      expect((await send('GET', path)).json().recallCount).toBe(0);
      expect((await send('POST', 'memories/recall', { ...recall, recordRecall: true })).statusCode).toBe(200);
      expect((await send('GET', path)).json().recallCount).toBe(1);
      expect((await send('PATCH', path, { projectId: null, department: null, pinned: true, archived: true })).statusCode).toBe(200);
      expect((await send('GET', 'memories?includeArchived=false')).json()).toEqual([]);
      const list = await send('GET', 'memories?includeArchived=1&globalOnly=true&pinned=1&kind=fact');
      expect(list.json()).toMatchObject([{ id: entry.id, pinned: true }]);
      expect(list.json()[0]).not.toHaveProperty('department');
      expect((await send('POST', 'memories', { ...input, source: 'auto_review' })).statusCode).toBe(400);
      expect((await send('PATCH', path, { recallCount: 5 })).statusCode).toBe(400);
      for (const query of ['limit=0', 'foo=1', 'pinned=banana']) {
        expect((await send('GET', 'memories?' + query)).statusCode).toBe(400);
      }
      expect((await send('DELETE', path)).statusCode).toBe(204);
      expect((await send('GET', path)).statusCode).toBe(404);
      expect((await send('DELETE', path)).statusCode).toBe(404);
      app.store.createTask({ projectId, title: '历史任务', prompt: '迁移设置', status: 'completed' });
      const backfill = await send('POST', 'memories/backfill', { projectId });
      expect(backfill.statusCode).toBe(200);
      expect(backfill.json()).toEqual({ tasksIndexed: 1, briefingsIndexed: 0, skipped: 0, totalMemories: 1 });
      expect((await send('POST', 'memories/backfill')).json().tasksIndexed).toBe(0);
    } finally { await app.close(); }
  });
});

describe('schedules and daily briefings', () => {
  it('manages, triggers and lists scoped records and protects webhook credentials', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const app = await createDaemonServer({ providers, dataDir: temporaryDirectory(), schedulerIntervalMs: 0,
      fetchImpl, resolveSecret: () => 'expanded-value' });
    const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
      app.inject({ method, url: '/api/v1/' + path, payload });
    try {
      const project = await send('POST', 'projects', { id: 'p', name: '测试', repoPath: '/repo', department: 'admin' });
      expect(project.json().department).toBe('admin');
      expect((await send('PATCH', 'projects/p', { department: 'content' })).json().department).toBe('content');
      const body = { projectId: 'p', name: '早报', kind: 'briefing', cronExpr: '30 7 * * *' };
      const created = await send('POST', 'schedules', body);
      expect(created.statusCode).toBe(201);
      const path = 'schedules/' + created.json().id;
      expect((await send('GET', 'schedules?projectId=p')).json()).toEqual([created.json()]);
      expect((await send('PATCH', path, { enabled: false })).json().enabled).toBe(false);
      expect((await send('PUT', path, { ...body, name: '日报' })).json().name).toBe('日报');
      expect((await send('PUT', path, { enabled: false })).json()).toMatchObject({ name: '日报', enabled: false });
      const run = await send('POST', path + '/run', {});
      expect(run.statusCode).toBe(202);
      expect(run.json().lastStatus).toBe('succeeded');
      const hook = 'briefings/webhook';
      expect((await send('PUT', hook, { enabled: true, kind: 'generic', url: 'https://example.test?token=raw' })).statusCode).toBe(400);
      const config = { enabled: true, kind: 'generic', url: 'https://example.test/?key=${secret:KEY}' };
      expect((await send('PUT', hook, config)).statusCode).toBe(200);
      expect((await send('POST', hook + '/test', {})).json().webhookStatus).toBe('sent');
      expect((await send('GET', hook)).json()).toEqual(config);
      const briefing = await send('POST', 'briefings/generate', { projectId: 'p', windowHours: 168, pushWebhook: true });
      expect(briefing.statusCode).toBe(201);
      expect(briefing.json().webhookStatus).toBe('sent');
      expect(briefing.body).not.toContain('expanded-value');
      expect((await send('GET', 'briefings?projectId=p&limit=1')).json()).toEqual([briefing.json()]);
      expect((await send('DELETE', 'briefings/' + briefing.json().id)).statusCode).toBe(204);
      expect((await send('DELETE', path)).statusCode).toBe(204);
    } finally { await app.close(); }
  });
});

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

describe('MCP discovery and writes', () => {
  it('keeps legacy plaintext assets local while exposing safe references to clients', async () => {
    const dataDir = temporaryDirectory();
    const file = join(dataDir, 'assets', 'mcps', 'legacy.json');
    write(file, JSON.stringify({ id: 'old', command: 'node', transport: 'stdio', env: { VENDOR: 'private-value' } }));
    write(join(dataDir, 'assets', 'mcps', 'unsafe.json'), JSON.stringify({
      id: 'unsafe', transport: 'streamable_http', url: 'https://example.test/?token=private-value',
    }));
    const app = await createDaemonServer({ dataDir, providers });
    try {
      const result = await app.inject('/api/v1/assets');
      expect(result.statusCode).toBe(200);
      expect(result.json().mcps).toMatchObject([{ id: 'old', env: { VENDOR: '${secret:VENDOR}' } }]);
      expect(result.body).not.toContain('private-value');
      expect(readFileSync(file, 'utf8')).toContain('private-value');
    } finally { await app.close(); }
  });

  it('authenticates discovery and never exposes credentials or overwrites a duplicate on import', async () => {
    const home = temporaryDirectory();
    vi.stubEnv('HOME', home).stubEnv('USERPROFILE', home);
    try {
      expect(homedir()).toBe(home);
      write(join(home, '.claude.json'), JSON.stringify({
        mcpServers: { sample: { command: 'node', env: { API_KEY: 'raw-key' } } },
      }));
      const app = await createDaemonServer({ providers, dataDir: temporaryDirectory(), authToken: 'test' });
      try {
        const url = '/api/v1/assets/mcps/discover';
        const headers = { authorization: 'Bearer test' };
        expect((await app.inject({ url })).statusCode).toBe(401);
        expect((await app.inject({ url, headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
        expect((await app.inject({ url: url + '?homeDir=other', headers })).statusCode).toBe(400);
        const res = await app.inject({ url, headers });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).not.toContain('raw-key');
        const config = { id: 'sample', command: 'node', args: [], env: { API_KEY: '${secret:API_KEY}' }, transport: 'stdio' };
        expect(res.json()).toEqual({ discovered: [{ source: 'claude-code', config, redactedSecrets: ['API_KEY'] }] });
        const put = (payload: object, query = '') => app.inject({
          method: 'PUT', headers, url: '/api/v1/assets/mcps/sample' + query, payload,
        });
        for (const payload of [
          { ...config, env: { API_KEY: 'raw-key' } },
          { ...config, env: { ARBITRARY: 'raw-key' } },
          { transport: 'streamable_http', url: 'https://test.invalid', headers: { Authorization: 'Bearer raw-key' } },
        ]) {
          const rejected = await put(payload);
          expect(rejected.statusCode).toBe(400);
          expect(rejected.body).not.toContain('raw-key');
        }
        expect((await put(config, '?createOnly=1')).statusCode).toBe(200);
        expect((await put({ ...config, command: 'different' }, '?createOnly=1')).statusCode).toBe(409);
        expect((await app.inject({ url: '/api/v1/assets', headers })).json().mcps).toEqual([config]);
        expect((await put({ ...config, command: 'edited' })).statusCode).toBe(200);
      } finally { await app.close(); }
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('AgentDesk local daemon', () => {
  it('translates stored reports synchronously or as a task operation with an optional provider', async () => {
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers });
    try {
      const { id: projectId } = app.store.createProject({ name: 'Pelican', repoPath: process.cwd() });
      const { id } = app.store.createTask({ projectId, providerId: mock.id, title: 'test', prompt: 'test', status: 'completed' });
      const url = '/api/v1/tasks/' + id + '/review/translate';
      const post = (payload?: object, headers?: Record<string, string>) => app.inject({ method: 'POST', url, payload, headers });
      expect((await post()).statusCode).toBe(409);
      const english = { reviewSummary: '### Findings\n- Medium: Wheel misaligned (`pelican-bike.html:42`)\n[VERDICT: NEEDS_FIX]' };
      app.store.updateTask(id, english);
      expect((await post({ providerId: ' ' })).statusCode).toBe(400);
      expect((await post({ providerId: contributor.id })).statusCode).toBe(403);
      const result = await post({});
      expect(result.statusCode).toBe(200);
      const translated = {
        id, status: 'completed', reviewSummary: expect.stringContaining('车轮位置偏移'), reviewSeverity: 'high_or_medium',
        canPrompt: false, canOpenTerminal: false,
      };
      expect(result.json()).toMatchObject(translated);
      expect((await app.inject('/api/v1/tasks/' + id)).json()).toMatchObject(translated);
      app.store.updateTask(id, english);
      const accepted = await post({ providerId: reviewer.id }, { prefer: 'respond-async' });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({ taskId: id, status: 'running' });
      const operation = '/api/v1/operations/' + accepted.json<{ operationId: string }>().operationId;
      await vi.waitFor(async () => expect((await app.inject(operation)).json()).toMatchObject({
        status: 'completed', result: translated,
      }), timeout);
      expect(app.store.listSessions(id).map(session => session.providerId)).toEqual([mock.id, reviewer.id]);
    } finally { await app.close(); }
  }, 30_000);

  it('dispatches races once, accepts revision settings and polls async adoption without a false task ID', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers });
    const post = (path: string, payload: object, headers?: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/v1' + path, payload, headers });
    try {
      const projectId = 'race-project';
      app.store.createProject({ id: projectId, name: 'race', repoPath, worktreeRoot });
      const settings = { autoReviewLoop: true, autoReviewMaxRounds: 2, fallbackProviderIds: [reviewer.id] };
      const url = '/api/v1/projects/' + projectId;
      const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
      expect((await patch({ fallbackProviderIds: [contributor.id] })).statusCode).toBe(403);
      expect((await patch({ autoReviewMaxRounds: 6 })).statusCode).toBe(400);
      expect((await patch({ autoReviewMaxRounds: 0 })).statusCode).toBe(400);
      expect((await patch({ autoReviewLoop: 1 })).statusCode).toBe(400);
      expect((await patch({ fallbackProviderIds: [reviewer.id, reviewer.id] })).statusCode).toBe(400);
      expect((await patch(settings)).json()).toMatchObject(settings);
      expect((await patch({ autoReviewLoop: false, fallbackProviderIds: [] })).json())
        .toMatchObject({ autoReviewLoop: false, autoReviewMaxRounds: 2, fallbackProviderIds: [] });
      const reset = await patch({ autoReviewMaxRounds: null });
      expect(reset.statusCode).toBe(200);
      expect(reset.json()).not.toHaveProperty('autoReviewMaxRounds');
      expect(app.store.requireProject(projectId)).not.toHaveProperty('autoReviewMaxRounds');
      expect((await patch(settings)).json()).toMatchObject(settings);
      const body = { projectId, title: 'race', prompt: 'race', providerIds: [mock.id, reviewer.id], writeScope: ['race.txt', 'more.txt'] };
      expect((await post('/races', { ...body, providerIds: [mock.id, mock.id] })).statusCode).toBe(400);
      const dispatch = () => post('/races', body, { 'idempotency-key': 'dispatch' });
      const res = await dispatch();
      expect(res.statusCode).toBe(202);
      const { raceId, tasks } = res.json<{ raceId: string; tasks: { id: string }[] }>();
      expect((await dispatch()).json()).toEqual(res.json());
      expect(tasks).toHaveLength(2);
      for (const task of tasks) expect(task).toMatchObject({ ...settings, raceId, autoReviewRound: 0, canPrompt: false });
      const winnerTaskId = tasks[0]!.id;
      await vi.waitUntil(() => tasks.every(t => app.orchestrator.canPromptTask(t.id)
        && app.store.requireTask(t.id).status === 'reviewing'), timeout);
      const prompt = '/tasks/' + winnerTaskId + '/prompt';
      expect((await post(prompt, { prompt: 'more', fallbackProviderIds: [contributor.id] })).statusCode).toBe(403);
      const overrides = { autoReviewLoop: false, autoReviewMaxRounds: 1, fallbackProviderIds: [] };
      expect((await post(prompt, { prompt: 'more', ...overrides })).statusCode).toBe(202);
      await vi.waitUntil(() => !app.store.requireTask(winnerTaskId).autoReviewLoop
        && app.store.requireTask(winnerTaskId).status === 'reviewing' && app.orchestrator.canPromptTask(winnerTaskId), timeout);
      expect(app.store.requireTask(winnerTaskId)).toMatchObject(overrides);
      const adopt = { winnerTaskId, strategy: 'squash', cleanup: true };
      expect((await post('/races/wrong/adopt', adopt)).statusCode).toBe(409);
      const accept = () => post('/races/' + raceId + '/adopt', adopt, { prefer: 'respond-async', 'idempotency-key': 'adopt' });
      const accepted = await accept();
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).not.toHaveProperty('taskId');
      expect((await accept()).json()).toEqual(accepted.json());
      const operation = '/api/v1/operations/' + accepted.json<{ operationId: string }>().operationId;
      await vi.waitFor(async () => expect((await app.inject(operation)).json()).toMatchObject({
        status: 'completed', result: { task: { id: winnerTaskId, status: 'completed', canOpenTerminal: false },
          cleanedTaskIds: [tasks[1]!.id] },
      }), timeout);
      expect(readFileSync(join(repoPath, 'more.txt'), 'utf8')).toBe('written\n');
    } finally { await app.close(); }
  }, 65_000);

  it('patches only project settings, enforcing the effective provider and account policies before persisting', async () => {
    const app = await createDaemonServer({
      dataDir: temporaryDirectory(), providers, accountPolicies: { [mock.id]: 'training_allowed' },
    });
    const url = '/api/v1/projects/p';
    const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
    try {
      expect((await patch({ name: 'missing' })).statusCode).toBe(404);
      const project = app.store.createProject({ id: 'p', name: 'before', repoPath: process.cwd() });
      const settings = { name: '新项目', defaultBranch: 'trunk', worktreeRoot: 'D:\\wt', autoReviewProviderId: reviewer.id };
      const saved = await patch(settings);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ ...project, ...settings });
      expect((await patch({ name: 'after' })).json().autoReviewProviderId).toBe(reviewer.id);
      expect((await patch({ repoPath: '/other' })).statusCode).toBe(400);
      expect((await patch({ autoReviewProviderId: 'unknown' })).statusCode).toBe(503);
      for (const id of [mock.id, contributor.id]) {
        expect((await patch({ autoReviewProviderId: id })).statusCode).toBe(403);
        expect((await patch({ fallbackProviderIds: [reviewer.id, id] })).statusCode).toBe(403);
      }
      expect(app.store.requireProject('p').autoReviewProviderId).toBe(reviewer.id);
      expect((await patch({ dataPolicy: 'training_allowed', autoReviewProviderId: contributor.id })).statusCode).toBe(200);
      expect((await patch({ dataPolicy: 'private' })).statusCode).toBe(403);
      const cleared = await patch({ dataPolicy: 'private', autoReviewProviderId: null });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).not.toHaveProperty('autoReviewProviderId');
      expect(app.store.requireProject('p').autoReviewProviderId).toBeUndefined();
    } finally { await app.close(); }
  });

  it('allows authenticated PATCH from configured origins after a credential-free CORS preflight', async () => {
    const origin = 'https://desk.example.test';
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers, authToken: 'test', allowedOrigins: [origin] });
    try {
      const url = '/api/v1/projects/p';
      const preflight = await app.inject({ method: 'OPTIONS', url, headers: {
        origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'authorization,content-type',
      } });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-methods']).toContain('PATCH');
      const request = { method: 'PATCH', url, payload: { name: 'new' } } as const;
      expect((await app.inject({ ...request, headers: { origin } })).statusCode).toBe(401);
      app.store.createProject({ id: 'p', name: 'old', repoPath: process.cwd() });
      expect((await app.inject({ ...request, headers: { origin, authorization: 'Bearer test' } })).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('inspects repositories without writing and only initializes on explicit, validated registration', async () => {
    const dataDir = temporaryDirectory();
    const app = await createDaemonServer({ dataDir, providers });
    const repoPath = join(dataDir, '新项目');
    const post = (payload: object, route = '') => app.inject({ method: 'POST', url: '/api/v1/projects' + route, payload });
    const inspect = () => post({ repoPath }, '/inspect-repo');
    try {
      expect((await inspect()).json()).toEqual({ exists: false, isDirectory: false, isRepo: false, hasCommits: false });
      const input = { name: 'test', repoPath, defaultBranch: 'trunk' };
      expect((await post({ ...input, initGit: false })).statusCode).toBe(201);
      expect((await post({ ...input, initGit: true, autoReviewProviderId: contributor.id })).statusCode).toBe(403);
      expect(existsSync(repoPath)).toBe(false);
      const response = await post({ ...input, autoReviewProviderId: reviewer.id, initGit: true });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ ...input, autoReviewProviderId: reviewer.id });
      expect(response.json()).not.toHaveProperty('initGit');
      expect((await inspect()).json()).toEqual({
        exists: true, isDirectory: true, isRepo: true, hasCommits: true, currentBranch: 'trunk',
      });
      expect(git(repoPath, 'log', '-1', '--format=%s').trim()).toBe('chore: initial commit');
      expect((await post({ ...input, initGit: true })).statusCode).toBe(409);
      expect(app.store.listProjects()).toHaveLength(2);
    } finally { await app.close(); }
  }, 20_000);

  it('bounds the idempotency cache by recency and expiry without changing deliberate repeat submissions', async () => {
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers });
    const { id: projectId } = app.store.createProject({ name: 'test', repoPath: process.cwd() });
    const create = async (key: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans', headers: { 'idempotency-key': key },
        payload: { projectId, objective: 'test', subtasks: [subtask('a')] } });
      expect(res.statusCode).toBe(201);
      return res.json<{ id: string }>().id;
    };
    const clock = vi.spyOn(Date, 'now');
    try {
      const first = await create('first');
      const oldest = await create('oldest');
      for (let i = 0; i < 254; i++) await create('key-' + i);
      expect(await create('first')).toBe(first);
      await create('new');
      expect(await create('first')).toBe(first);
      expect(await create('oldest')).not.toBe(oldest);
      clock.mockReturnValue(Date.now() + 31 * 60_000);
      expect(await create('first')).not.toBe(first);
    } finally { clock.mockRestore(); await app.close(); }
  }, 15_000);

  it('drains an accepted merge before closing its SQLite database', async () => {
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers });
    const { id: projectId } = app.store.createProject({ name: 'test', repoPath: process.cwd() });
    const task = app.store.createTask({ projectId, title: 'ready', prompt: 'test', status: 'reviewing' });
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    const committed = vi.fn();
    vi.spyOn(app.orchestrator, 'mergeTask').mockImplementation(async id => {
      await pause;
      const updated = app.store.updateTask(id, { status: 'completed' });
      committed();
      return { task: updated, commit: 'commit' };
    });
    const accepted = await app.inject({ method: 'POST', url: '/api/v1/tasks/' + task.id + '/merge?async=1',
      payload: { strategy: 'merge' } });
    const closing = app.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await closing;
    expect(accepted.statusCode).toBe(202);
    expect(committed).toHaveBeenCalledOnce();
  });

  it('shares in-flight and completed results, rejects conflicts and polls async successes and failures', async () => {
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers });
    const project = app.store.createProject({ name: 'test', repoPath: process.cwd() });
    const input = { projectId: project.id, objective: 'plan', plannerProviderId: mock.id };
    const post = (url: string, payload: object, key: string, alias = false) => app.inject({
      method: 'POST', url: '/api/v1' + url, payload, headers: { [alias ? 'x-idempotency-key' : 'idempotency-key']: key },
    });
    try {
      const generate = vi.spyOn(app.orchestrator, 'generatePlanWithPlanner');
      const path = '/plans/generate';
      const [a, b] = await Promise.all([post(path, input, 'one'), post(path, input, 'one', true)]);
      expect(a.statusCode).toBe(201);
      expect(b.json()).toEqual(a.json());
      expect((await post(path, { plannerProviderId: mock.id, projectId: project.id, objective: 'plan' }, 'one')).json()).toEqual(a.json());
      expect((await post(path, { ...input, objective: 'different' }, 'one')).statusCode).toBe(409);
      expect(generate).toHaveBeenCalledTimes(1);
      const accepted = await post(path + '?async=1', input, 'two');
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({ status: 'running' });
      const poll = async (id: string, status: string) => vi.waitFor(async () => {
        const result = await app.inject('/api/v1/operations/' + id);
        expect(result.statusCode).toBe(200);
        expect(result.json().status).toBe(status);
        return result.json();
      }, timeout);
      const completed = await poll(accepted.json().operationId, 'completed');
      expect(completed.result).toMatchObject({ objective: 'plan' });
      expect((await post(path + '?async=1', input, 'two')).json()).toEqual(accepted.json());
      expect(app.store.listPlans()).toHaveLength(2);
      for (const [route, payload] of [['cross-review', { reviewerProviderId: reviewer.id }], ['merge', { strategy: 'merge' }]] as const) {
        const url = '/tasks/missing/' + route + '?async=1';
        const response = await post(url, payload, route);
        expect(response.statusCode).toBe(202);
        const result = await poll(response.json().operationId, 'failed');
        expect(result).toMatchObject({ taskId: 'missing', error: { code: 'NOT_FOUND' } });
        expect((await post(url, payload, route)).json()).toEqual(response.json());
      }
      expect((await app.inject('/api/v1/operations/missing')).statusCode).toBe(404);
    } finally { await app.close(); }
  }, 30_000);

  it('paginates recent history in ascending order and computes live flags independently of task status', async () => {
    const dataDir = temporaryDirectory();
    const app = await createDaemonServer({ dataDir, providers });
    try {
      const { store } = app;
      const { id: projectId } = store.createProject({ name: 'test', repoPath: dataDir });
      const task = store.createTask({ projectId, title: 'setup', prompt: 'p', status: 'running', worktreePath: dataDir });
      const path = '/api/v1/tasks/' + task.id;
      expect((await app.inject(path)).json()).toMatchObject({ canPrompt: false, canOpenTerminal: true });
      store.updateTask(task.id, { worktreePath: join(dataDir, 'removed') });
      expect((await app.inject('/api/v1/tasks')).json()).toMatchObject([{ canPrompt: false, canOpenTerminal: false }]);
      const event = { taskId: task.id, sessionId: 'orchestrator', kind: 'message' as const, text: 'x', timestamp: new Date().toISOString() };
      store.transaction(() => { for (let i = 0; i < 205; i++) store.appendEvent(event); });
      const page = (query = '') => app.inject(path + '/events' + query);
      const recent = await page();
      expect(recent.json()).toHaveLength(200);
      expect(recent.json()[0].seq).toBe(6);
      expect(recent.headers['x-has-more']).toBe('true');
      expect((await page('?beforeSeq=6&limit=2')).json()).toMatchObject([{ seq: 4 }, { seq: 5 }]);
      expect((await page('?afterSeq=1&limit=2')).json()).toMatchObject([{ seq: 2 }, { seq: 3 }]);
      const middle = await page('?afterSeq=3&beforeSeq=6&limit=2');
      expect(middle.json()).toMatchObject([{ seq: 4 }, { seq: 5 }]);
      expect(middle.headers['x-has-more']).toBe('false');
      for (const query of ['?limit=1001', '?limit=0', '?afterSeq=-1', '?beforeSeq=1.2']) {
        expect((await page(query)).statusCode).toBe(400);
      }
    } finally { await app.close(); }
  });

  it('survives a busy heartbeat, stops dispatch after five consecutive failures and recovers on the next tick', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new AgentDeskStore();
    const writeNode = vi.spyOn(store, 'upsertNode');
    const fail = () => { throw new Error('SQLITE_BUSY'); };
    try {
      const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers, store, heartbeatMs: 100 });
      try {
        const health = async () => (await app.inject('/api/v1/health')).json();
        const post = (path: string) => app.inject({ method: 'POST', url: '/api/v1' + path, payload: {} });
        writeNode.mockImplementationOnce(fail);
        expect(() => vi.advanceTimersByTime(100)).not.toThrow();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat'), 1, 'SQLITE_BUSY');
        expect(await health()).toMatchObject({ ok: true });
        expect((await app.inject('/api/v1/nodes')).json()).toMatchObject([{ status: 'degraded' }]);
        vi.advanceTimersByTime(100);
        expect((await app.inject('/api/v1/nodes')).json()).toMatchObject([{ status: 'online' }]);
        for (let tick = 0; tick < 5; tick++) writeNode.mockImplementationOnce(fail);
        vi.advanceTimersByTime(400);
        expect((await post('/tasks')).statusCode).toBe(400);
        vi.advanceTimersByTime(100);
        expect(await health()).toMatchObject({ ok: false });
        for (const path of ['/tasks', '/races', '/plans/generate', '/plans/id/dispatch', '/tasks/a/prompt',
          '/tasks/a/review', '/tasks/a/review/translate']) {
          expect((await post(path)).statusCode).toBe(503);
        }
        expect(store.listTasks()).toHaveLength(0);
        vi.advanceTimersByTime(100);
        expect(await health()).toMatchObject({ ok: true });
        expect((await app.inject('/api/v1/nodes')).json()).toMatchObject([{ status: 'online' }]);
        expect((await post('/tasks')).statusCode).toBe(400);
      } finally { await app.close(); }
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
      store.close();
    }
  });

  it('clears crashed sessions, active tasks and ghost approvals before serving requests and on cancellation', async () => {
    const dataDir = temporaryDirectory();
    const store = new AgentDeskStore(join(dataDir, 'agentdesk.db'));
    const { id: projectId } = store.createProject({ name: 'test', repoPath: dataDir });
    for (const status of ['running', 'queued', 'planning', 'awaiting_approval'] as const) {
      store.createTask({ id: status, projectId, title: status, prompt: status, status });
    }
    const ghost = (db: AgentDeskStore, taskId: string) => {
      const session = db.createSession({ taskId, providerId: mock.id, nodeId: 'local-win', worktreePath: dataDir });
      db.createApproval({ id: taskId, taskId, sessionId: session.id, action: 'run_command', description: 'test',
        risk: 'medium', timestamp: new Date().toISOString() });
    };
    ghost(store, 'awaiting_approval');
    store.close();
    const app = await createDaemonServer({ dataDir, providers });
    try {
      expect(app.store.listTasks().map((t) => t.status)).toEqual(['failed', 'cancelled', 'failed', 'failed']);
      expect(app.store.listSessions('awaiting_approval')[0]?.endedAt).toBeTruthy();
      const approvals = async () => (await app.inject('/api/v1/approvals')).json();
      expect(await approvals()).toMatchObject({
        pending: [], history: [{ decision: { decision: 'deny', decidedBy: 'system:recovery' }, decidedVia: 'policy' }],
      });
      const task = app.store.createTask({ projectId, title: 'orphan', prompt: 'test', status: 'awaiting_approval' });
      ghost(app.store, task.id);
      expect(app.orchestrator.permissionGate.listPending()).toEqual([]);
      expect((await approvals()).pending).toHaveLength(1);
      expect((await app.inject('/api/v1/approvals?status=pending')).json()).toMatchObject({
        pending: [{ id: task.id }], history: [{ request: { id: task.id } }],
      });
      expect((await app.inject({ method: 'POST', url: '/api/v1/tasks/' + task.id + '/cancel' })).statusCode).toBe(200);
      expect((await approvals()).pending).toEqual([]);
      expect(app.store.getApproval(task.id)?.decision?.decision).toBe('deny');
    } finally { await app.close(); }
  });

  it('refuses non-loopback startup without credentials and rejects malformed tokens and hashes', async () => {
    const dataDir = temporaryDirectory();
    vi.stubEnv('AGENTDESK_DAEMON_AUTH_TOKEN', undefined);
    try {
      for (const host of ['0.0.0.0', '::', '127.0.0.2', 'localhost.example.com']) {
        await expect(createDaemonServer({ dataDir, host, providers })).rejects.toThrow('AGENTDESK_DAEMON_AUTH_TOKEN');
      }
      for (const options of [{ authToken: '' }, { authToken: ' ' }, { authTokenHash: 'wrong' }]) {
        await expect(createDaemonServer({ dataDir, host: '0.0.0.0', providers, ...options })).rejects.toThrow('authToken');
      }
      expect(readdirSync(dataDir)).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('requires a Bearer token for HTTP and authenticates WS before the first heartbeat or decision', async () => {
    const token = generateAccessToken();
    const headers = { authorization: 'Bearer ' + token };
    const app = await createDaemonServer({
      host: '0.0.0.0', port: 0, dataDir: temporaryDirectory(), providers, authToken: token, heartbeatMs: 30,
    });
    const sockets: WebSocket[] = [];
    try {
      const address = (await app.start()).replace('0.0.0.0', '127.0.0.1');
      const url = address + '/api/v1/health';
      const ws = address.replace('http:', 'ws:') + '/ws';
      for (const authorization of ['', 'Basic ' + token, 'Bearer wrong']) {
        expect((await fetch(url, { headers: { authorization } })).status).toBe(401);
      }
      expect((await fetch(address + '/api/v1/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
      })).status).toBe(401);
      expect((await fetch(url, { headers })).status).toBe(200);
      const connect = (authorization?: string) => {
        const socket = new WebSocket(ws, { headers: authorization ? { authorization } : {} });
        sockets.push(socket);
        return socket;
      };
      const unauthorized = async (authorization?: string, frame?: object) => {
        const socket = connect(authorization);
        const onMessage = vi.fn();
        socket.on('message', onMessage);
        const closed = once(socket, 'close');
        if (frame) {
          await once(socket, 'open');
          socket.send(JSON.stringify(frame));
        }
        expect((await closed)[0]).toBe(4001);
        expect(onMessage).not.toHaveBeenCalled();
      };
      await Promise.all([
        unauthorized(), unauthorized('Bearer wrong'), unauthorized(undefined, { type: 'auth', token: 'bad' }),
        unauthorized(undefined, { type: 'approval_decision', decision: decision('unknown') }),
      ]);
      for (const header of [headers.authorization, undefined]) {
        const socket = connect(header);
        const first = once(socket, 'message');
        if (!header) {
          await once(socket, 'open');
          socket.send(JSON.stringify({ type: 'auth', token }));
        }
        expect(JSON.parse(String((await first)[0]))).toMatchObject({ type: 'node_heartbeat' });
      }
    } finally {
      for (const socket of sockets) socket.terminate();
      await app.close();
    }
  }, 15_000);

  it('supports hash-only authentication on loopback', async () => {
    const token = generateAccessToken();
    const app = await createDaemonServer({ dataDir: temporaryDirectory(), providers, authTokenHash: hashToken(token) });
    try {
      const url = '/api/v1/health';
      expect((await app.inject(url)).statusCode).toBe(401);
      expect((await app.inject({ url, headers: { authorization: 'Bearer ' + token } })).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('isolates startup secrets, resolves only the selected MCP and revokes it on all session exits', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const assets = join(root, 'assets');
    write(join(assets, 'mcps', 'demo.json'), JSON.stringify({
      id: 'demo', command: 'node', transport: 'stdio', args: [], env: { KEY: '${secret:DEMO}' },
    }));
    write(join(assets, 'profiles', 'dev.json'), JSON.stringify({
      id: 'dev', name: 'Dev', mcpServerIds: ['demo'], skillIds: ['docs'],
      permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' },
    }));
    write(join(assets, 'skills', 'docs', 'SKILL.md'), '# Docs\n');
    const provider = { ...mock, configTargets: { ...mock.configTargets, mcpFormat: 'claude-json' as const } };
    const token = generateAccessToken();
    vi.stubEnv('AGENTDESK_SECRET_DEMO', 'fixture-value').stubEnv('AGENTDESK_SECRET_OTHER', 'unrelated-value')
      .stubEnv('AGENTDESK_DAEMON_AUTH_TOKEN', token);
    try {
      const app = await createDaemonServer({ dataDir: root, providers: [provider] });
      try {
        expect(process.env.AGENTDESK_SECRET_DEMO).toBeUndefined();
        expect(process.env.AGENTDESK_SECRET_OTHER).toBeUndefined();
        expect(process.env.AGENTDESK_DAEMON_AUTH_TOKEN).toBeUndefined();
        const url = '/api/v1/health';
        expect((await app.inject(url)).statusCode).toBe(401);
        expect((await app.inject({ url, headers: { authorization: 'Bearer ' + token } })).statusCode).toBe(200);
        const { id: projectId } = app.store.createProject({ name: 'secret test', repoPath, worktreeRoot });
        const exclude = resolve(repoPath, git(repoPath, 'rev-parse', '--git-path', 'info/exclude').trimEnd());
        for (const [prompt, expected] of [
          ['no changes', 'completed'], ['pause', 'cancelled'], ['broken', 'failed'], ['committed', 'reviewing'],
        ] as const) {
          const { id } = await app.orchestrator.dispatchSingleTask({
            projectId, title: prompt, providerId: provider.id, roleProfileId: 'dev', prompt, writeScope: ['committed.txt'],
            verifyCommand: [process.execPath, '-e', 'if (require("node:fs").existsSync(".mcp.json")) process.exit(1)'],
          });
          const task = () => app.store.requireTask(id);
          if (expected === 'cancelled') {
            await vi.waitUntil(() => task().status === 'awaiting_approval', timeout);
            const path = task().worktreePath!;
            const config = readFileSync(join(path, '.mcp.json'), 'utf8');
            expect(config).toContain('fixture-value');
            expect(config).not.toContain('unrelated-value');
            write(join(path, 'local.txt'), 'untracked edits');
            await app.orchestrator.cancelTask(id);
            expect(readFileSync(join(path, 'local.txt'), 'utf8')).toBe('untracked edits');
          }
          await vi.waitFor(() => expect(task().status).toBe(expected), timeout);
          const path = task().worktreePath!;
          expect(app.store.listTaskEvents(id).some(({ event }) =>
            event.kind === 'message' && event.text === 'resolved MCP secret')).toBe(true);
          for (const name of ['.mcp.json', 'AGENTS.md', '.agents/skills/docs']) expect(existsSync(join(path, name))).toBe(false);
          expect(existsSync(exclude)).toBe(false);
          const runtime = join(root, 'runtime');
          const parked = readdirSync(runtime);
          expect(parked).toHaveLength(app.orchestrator.getWarmPoolStats().size);
          for (const dir of parked) {
            for (const file of readdirSync(join(runtime, dir))) {
              expect(readFileSync(join(runtime, dir, file), 'utf8')).not.toContain('fixture-value');
            }
          }
          if (expected === 'reviewing') {
            expect((await app.orchestrator.getTaskDiff(id)).patch).toContain('+written');
            await app.orchestrator.mergeTask(id, { strategy: 'squash', cleanup: false });
            expect(existsSync(join(path, 'committed.txt'))).toBe(true);
            expect(existsSync(join(path, '.mcp.json'))).toBe(false);
          }
        }
      } finally { await app.close(); }
      expect(readdirSync(join(root, 'runtime'))).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  }, 60_000);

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
    const post = async (path: string, data: object, code = 200, key?: string) => {
      const response = await fetch(url + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) }, body: JSON.stringify(data),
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
      const dispatch = () => post('/plans/' + plan.id + '/dispatch', {}, 202, 'batch');
      const { tasks } = await dispatch();
      expect((await dispatch()).tasks).toEqual(tasks);
      expect(tasks).toHaveLength(2);
      await vi.waitUntil(() => messages.filter((m) => m.type === 'approval_request').length === 2, timeout);
      const requests = messages.filter((m) => m.type === 'approval_request').map((m) => m.request!);
      const [first, second] = requests;
      const get = (path: string) => app.inject('/api/v1' + path);
      expect((await get('/approvals')).json().pending).toHaveLength(2);
      expect((await get('/tasks/' + first!.taskId)).json()).toMatchObject({ canPrompt: true, canOpenTerminal: true });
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
        expect(task).toMatchObject({ canPrompt: true, canOpenTerminal: true });
        for (const row of app.store.listTaskEvents(request.taskId)) {
          expect(messages).toContainEqual(expect.objectContaining({ type: 'event_push', seq: row.seq, event: row.event }));
        }
        expect((await get(path + '/events?afterSeq=0&limit=1')).json()).toHaveLength(1);
        expect((await get(path + '/diff')).json().patch).toContain('+written');
        if (request === first) {
          expect((await post(path + '/review', { reviewerProviderId: reviewer.id })).reviewSummary).toContain('Reviewed');
          await post(path + '/merge', { strategy: 'squash', cleanup: true });
        } else {
          for (const [route, body] of [
            ['cross-review', { reviewerProviderId: reviewer.id }], ['merge', { strategy: 'squash', cleanup: true }],
          ] as const) {
            const start = () => post(path + '/' + route + '?async=1', body, 202, route);
            const accepted = await start();
            expect(accepted).toMatchObject({ taskId: request.taskId, status: 'running' });
            await vi.waitFor(async () => {
              const result = (await get('/operations/' + accepted.operationId)).json();
              expect(result.status).toBe('completed');
              expect(result.result).toMatchObject(route === 'merge'
                ? { task: { canOpenTerminal: false } } : { reviewSummary: expect.stringContaining('Reviewed') });
            }, timeout);
            expect(await start()).toEqual(accepted);
          }
        }
        expect(existsSync(task.worktreePath)).toBe(false);
        expect((await get(path)).json()).toMatchObject({ canPrompt: false, canOpenTerminal: false });
      }
      expect(git(repoPath, 'status', '--porcelain')).toBe('');
      expect((await get('/telemetry/usage?providerId=mock')).json()).toHaveLength(2);
      expect((await get('/telemetry/summary?projectId=p')).json()).toMatchObject({
        estimatedApiCostUsd: 0.00062, apiUsage: { inputTokens: 200 }, subscriptionUsage: { inputTokens: 200 },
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
      const submit = () => app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { 'idempotency-key': 'shutdown' },
        payload: { projectId: 'p', title: 'shutdown', providerId: mock.id, prompt: 'pause' } });
      const response = await submit();
      expect((await submit()).json()).toEqual(response.json());
      expect(app.store.listTasks()).toHaveLength(1);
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
      expect((await reopened.inject({ method: 'DELETE', url: '/api/v1/tasks/' + task!.id + '?cleanup=1' })).statusCode).toBe(204);
      expect(reopened.store.listTasks()).toEqual([]);
      expect((await reopened.inject({ method: 'DELETE', url: '/api/v1/tasks/missing' })).statusCode).toBe(404);
    } finally { await reopened.close(); }
  }, 30_000);

  it('leaves caller-owned SQLite open and marks the node offline on shutdown', async () => {
    const root = temporaryDirectory();
    const store = new AgentDeskStore();
    try {
      const app = await createDaemonServer({ store, dataDir: root, nodeId: 'local-win' });
      expect((await app.inject('/api/v1/providers')).json()).toHaveLength(7);
      await app.close();
      expect(store.getNode('local-win')?.status).toBe('offline');
    } finally { store.close(); }
  });

  it('persists Telegram bot config without exposing tokens, switches live task permissionMode, and serves telemetry insights', async () => {
    const { root, repoPath, worktreeRoot } = gitFixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const app = await createDaemonServer({ dataDir: root, providers, fetchImpl, schedulerIntervalMs: 0 });
    try {
      // 1. Turnkey Telegram config CRUD + test without leaking botToken
      expect((await app.inject('/api/v1/briefings/telegram')).json()).toEqual({ enabled: false, chatId: '', hasBotToken: false });
      const saved = await app.inject({
        method: 'PUT', url: '/api/v1/briefings/telegram',
        payload: { enabled: true, chatId: '12345678', botToken: '999:SUPER_SECRET_BOT_TOKEN' },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ enabled: true, chatId: '12345678', hasBotToken: true });
      expect(saved.body).not.toContain('SUPER_SECRET_BOT_TOKEN');
      const testRes = await app.inject({ method: 'POST', url: '/api/v1/briefings/telegram/test', payload: { chatId: '12345678' } });
      expect(testRes.statusCode).toBe(200);
      expect(testRes.json()).toEqual({ webhookStatus: 'sent' });
      expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://api.telegram.org/bot999:SUPER_SECRET_BOT_TOKEN/sendMessage');

      // 2. Live PATCH /api/v1/tasks/:id respects writeScope boundaries under auto and unblocks under full_access
      app.store.createProject({ id: 'p', name: '工厂', repoPath, worktreeRoot, department: 'operations' });
      const submit = await app.inject({
        method: 'POST', url: '/api/v1/tasks',
        payload: { projectId: 'p', title: 'live-perm', providerId: mock.id, prompt: 'pause', writeScope: ['src'], permissionMode: 'review' },
      });
      expect(submit.statusCode).toBe(202);
      const taskId = submit.json<{ id: string }>().id;
      const pending = () => app.orchestrator.permissionGate.listPending().filter(r => r.taskId === taskId);
      await vi.waitUntil(() => pending().length === 1, timeout);
      // Out-of-scope write must NOT be silently auto-approved when switching to 'auto'.
      const autoPatched = await app.inject({
        method: 'PATCH', url: '/api/v1/tasks/' + taskId,
        payload: { permissionMode: 'auto' },
      });
      expect(autoPatched.statusCode).toBe(200);
      expect(autoPatched.json().permissionMode).toBe('auto');
      expect(pending()).toHaveLength(1);
      // Switching to 'full_access' unblocks non-blocked pending requests.
      const patched = await app.inject({
        method: 'PATCH', url: '/api/v1/tasks/' + taskId,
        payload: { permissionMode: 'full_access' },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().permissionMode).toBe('full_access');
      await vi.waitUntil(() => pending().length === 0, timeout);

      // Review translation route rejects stray nodeId instead of probing providers
      expect((await app.inject({
        method: 'POST', url: '/api/v1/tasks/' + taskId + '/review/translate',
        payload: { nodeId: 'oci-phoenix' },
      })).statusCode).toBe(400);

      // 3. Telemetry insights endpoint aggregates cache hit rate, chronological tool error counts, commands and daily buckets
      const session = app.store.createSession({ taskId, nodeId: 'local-win', providerId: mock.id, worktreePath: repoPath });
      app.store.recordUsage({
        projectId: 'p', taskId, sessionId: session.id, providerId: mock.id, billingMode: 'api',
        estimatedCostUsd: 0.1, usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 800 },
      });
      const ts = new Date().toISOString();
      app.store.appendEvent({ taskId, sessionId: session.id, timestamp: ts, kind: 'tool_call', callId: 'c1', name: 'run_command', input: { command: 'git status' } });
      app.store.appendEvent({ taskId, sessionId: session.id, timestamp: ts, kind: 'tool_result', callId: 'c1', output: 'fatal', isError: true });
      app.store.appendEvent({ taskId, sessionId: session.id, timestamp: ts, kind: 'tool_call', callId: 'c2', name: 'read_file', input: { path: 'README.md' } });
      const insights = (await app.inject('/api/v1/telemetry/insights?projectId=p')).json();
      expect(insights.kpis.totalTokens).toBeGreaterThanOrEqual(1100);
      expect(insights.kpis.cacheHitRate).toBeGreaterThan(0.5);
      expect(insights.kpis.cacheHitRate).toBeLessThanOrEqual(0.8);
      expect(insights.kpis.totalToolCalls).toBeGreaterThanOrEqual(2);
      expect(insights.kpis.toolErrorCount).toBeGreaterThanOrEqual(1);
      expect(insights.topTools.find((t: { name: string }) => t.name === 'run_command')).toMatchObject({ count: 1, errors: 1 });
      expect(insights.topCommands.some((c: { command: string }) => c.command === 'git')).toBe(true);
      expect(insights.daily).toHaveLength(84);
      expect(insights.recentTasks.length).toBeGreaterThanOrEqual(1);
    } finally { await app.close(); }

    // 4. Managed Telegram secret persists across daemon restart and allows disabling without chatId
    const reloaded = await createDaemonServer({ dataDir: root, providers, fetchImpl, schedulerIntervalMs: 0 });
    try {
      expect((await reloaded.inject('/api/v1/briefings/telegram')).json()).toEqual({
        enabled: true, chatId: '12345678', hasBotToken: true,
      });
      expect((await reloaded.inject({ method: 'POST', url: '/api/v1/briefings/telegram/test', payload: { chatId: '12345678' } })).json())
        .toEqual({ webhookStatus: 'sent' });
      const disabled = await reloaded.inject({
        method: 'PUT', url: '/api/v1/briefings/telegram',
        payload: { enabled: false, chatId: '' },
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json()).toEqual({ enabled: false, chatId: '', hasBotToken: true });
    } finally { await reloaded.close(); }
  }, 30_000);
});
