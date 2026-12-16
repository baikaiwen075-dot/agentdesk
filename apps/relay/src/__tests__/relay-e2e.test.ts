import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createDaemonServer } from '@agentdesk/daemon';
import { PROTOCOL_VERSION as version, UTF8_PROCESS_ENV } from '@agentdesk/shared';
import {
  decodeRelayMessage, generateAccessToken, generatePairingCode, hashToken, RELAY_CLOSE_CODES,
} from '@agentdesk/relay-protocol';
import { contributor, decision, mock, reviewer } from '../../../../packages/core/src/__tests__/fixtures.js';
import { gitFixture, temporaryDirectory } from '../../../../packages/git-worktree/src/__tests__/git-fixture.js';
import { parseFrame, type Push } from '../../../web/src/lib/ws.js';
import { createRelayServer } from '../index.js';

const wait = { timeout: 20_000, interval: 40 };
const web = fileURLToPath(new URL('../../../web/', import.meta.url));
const webDistDir = join(web, 'dist');
const bash = process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git/bin/bash.exe') : '/bin/bash';
const auth = (token: string) => ({ authorization: 'Bearer ' + token });
const frame = (token: string, nodeId?: string) => JSON.stringify({ type: 'auth', version, token, nodeId });
const cloudflare = {
  host: 'desk.example.com', origin: 'https://desk.example.com', 'x-forwarded-proto': 'https',
  'cf-ray': '0123456789abcdef-KUL', 'cf-connecting-ip': '192.0.2.10',
};

async function rejected(url: string, first?: string) {
  const socket = new WebSocket(url);
  const closed = once(socket, 'close');
  if (first) {
    await once(socket, 'open');
    socket.send(first);
  }
  expect((await closed)[0]).toBe(RELAY_CLOSE_CODES.UNAUTHORIZED);
}

describe('AgentDesk mobile relay', () => {
  it('proxies discovery, encoded project settings, race, prompt and async adoption with live deletion frames', async () => {
    const { repoPath, worktreeRoot } = gitFixture();
    const home = temporaryDirectory();
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      mcpServers: { sample: { command: 'node', env: { TOKEN: 'opaque-test-value' } } },
    }));
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'] });
    const url = (await relay.start()).replace('http:', 'ws:');
    const daemon = await createDaemonServer({
      dataDir: temporaryDirectory(), providers: [mock, reviewer, contributor], authTokenHash: hashToken('local'),
      relay: { url, token: 'daemon' },
    });
    const headers = auth('mobile');
    const socket = new WebSocket(url + '/ws', { headers });
    const messages: Push[] = [];
    socket.on('message', raw => messages.push(parseFrame(raw.toString('utf8'))));
    const api = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, extra?: Record<string, string>) =>
      relay.inject({ method, url: '/api/v1' + path, headers: { ...headers, ...extra }, payload });
    try {
      await vi.waitUntil(() => messages.some(m => m.type === 'node_heartbeat'), wait);
      vi.stubEnv('HOME', home).stubEnv('USERPROFILE', home);
      const discovery = await api('GET', '/assets/mcps/discover');
      expect(discovery.statusCode).toBe(200);
      expect(discovery.headers['cache-control']).toBe('no-store');
      expect(discovery.json().discovered).toMatchObject([{ config: { id: 'sample', env: { TOKEN: '${secret:TOKEN}' } } }]);
      expect(discovery.body).not.toContain('opaque-test-value');
      expect((await api('GET', '/assets/mcps/discover?homeDir=other')).statusCode).toBe(400);
      vi.unstubAllEnvs();
      const projectId = '仓库 A/one..two';
      daemon.store.createProject({ id: projectId, name: 'race', repoPath, worktreeRoot });
      const project = '/projects/' + encodeURIComponent(projectId);
      expect((await api('PATCH', project, { fallbackProviderIds: [contributor.id] })).statusCode).toBe(403);
      const settings = { autoReviewLoop: true, autoReviewMaxRounds: 2, fallbackProviderIds: [reviewer.id] };
      expect((await api('PATCH', project, settings)).json()).toMatchObject({ id: projectId, ...settings });
      const scheduled = await api('POST', '/schedules', { kind: 'briefing', name: '日报', cronExpr: '0 7 * * *', projectId });
      expect(scheduled.statusCode).toBe(201);
      const path = '/schedules/' + scheduled.json<{ id: string }>().id;
      expect((await api('PATCH', path, { enabled: false })).statusCode).toBe(200);
      expect((await api('POST', path + '/run', {})).json()).toMatchObject({ lastStatus: 'succeeded' });
      expect((await api('GET', '/briefings?limit=1')).json()).toMatchObject([{ projectId }]);
      const payload = { projectId, department: 'content', useMemory: false, title: '竞速', prompt: 'race',
        providerIds: [mock.id, reviewer.id], writeScope: ['race.txt', 'more.txt'] };
      expect((await api('POST', '/races', { ...payload, providerIds: [mock.id, mock.id] })).statusCode).toBe(400);
      const dispatch = () => api('POST', '/races', payload, { 'idempotency-key': 'race-retry' });
      const race = await dispatch();
      expect(race.statusCode).toBe(202);
      expect((await dispatch()).json()).toEqual(race.json());
      const { raceId, tasks } = race.json<{ raceId: string; tasks: { id: string }[] }>();
      expect(tasks).toHaveLength(2);
      const winnerTaskId = tasks[0]!.id, loser = tasks[1]!.id;
      const list = () => api('GET', '/tasks?projectId=' + encodeURIComponent(projectId) + '&raceId=' + raceId);
      await vi.waitUntil(() => tasks.every(t => daemon.store.requireTask(t.id).status === 'reviewing'
        && daemon.orchestrator.canPromptTask(t.id)), wait);
      expect((await list()).json()).toMatchObject(tasks.map(t => ({ id: t.id, raceId, department: 'content', useMemory: false, ...settings })));
      expect(messages.some(m => m.type === 'task_updated' && ('department' in m.task || 'useMemory' in m.task))).toBe(false);
      const prompt = '/tasks/' + winnerTaskId + '/prompt';
      expect((await api('POST', prompt, { prompt: 'more', autoReviewLoop: false, fallbackProviderIds: [] })).json())
        .toEqual({ queued: true, mode: 'revise' });
      await vi.waitUntil(() => !daemon.store.requireTask(winnerTaskId).autoReviewLoop
        && daemon.store.requireTask(winnerTaskId).status === 'reviewing' && daemon.orchestrator.canPromptTask(winnerTaskId), wait);
      const events = await api('GET', '/tasks/' + winnerTaskId + '/events?afterSeq=0&limit=1');
      expect(events.headers['x-has-more']).toBe('true');
      expect(events.json()).toHaveLength(1);
      const adopt = { winnerTaskId, strategy: 'squash', cleanup: true };
      expect((await api('POST', '/races/wrong/adopt', adopt)).statusCode).toBe(409);
      const accept = () => api('POST', '/races/' + raceId + '/adopt', adopt,
        { prefer: 'wait=2, Respond-Async', 'idempotency-key': 'adopt-retry' });
      const accepted = await accept();
      expect(accepted.statusCode).toBe(202);
      expect((await accept()).json()).toEqual(accepted.json());
      const { operationId } = accepted.json<{ operationId: string }>();
      await vi.waitUntil(() => messages.some(m => m.type === 'operation_updated'
        && m.operation.operationId === operationId && m.operation.status === 'completed'), wait);
      const poll = await api('GET', '/operations/' + operationId);
      expect(poll.json()).toMatchObject({ status: 'completed', result: { cleanedTaskIds: [loser],
        task: { id: winnerTaskId, status: 'completed', canOpenTerminal: false } } });
      expect(messages.filter(m => m.type === 'task_deleted')).toEqual([{ type: 'task_deleted', version, taskId: loser }]);
      expect(messages).toContainEqual(expect.objectContaining({ type: 'task_updated',
        task: expect.objectContaining({ id: winnerTaskId, raceId, status: 'completed', canOpenTerminal: false }) }));
      expect((await list()).json()).toEqual([poll.json().result.task]);
      expect((await api('GET', '/tasks/' + loser)).statusCode).toBe(404);
      expect(readFileSync(join(repoPath, 'more.txt'), 'utf8')).toBe('written\n');
    } finally {
      vi.unstubAllEnvs();
      socket.terminate();
      await daemon.close();
      await relay.close();
    }
  }, 65_000);

  it.runIf(existsSync(bash))('uses the retained relay.env listener for installer health checks without evaluating it', () => {
    const installer = readFileSync(join(web, '../../deploy/ubuntu24/install-relay.sh'), 'utf8');
    const parser = installer.match(/^relay_origin\(\) \{[\s\S]*?^\}/m)?.[0];
    expect(parser).toBeDefined();
    const run = (args: string[], input: string) => execFileSync(bash, args, {
      input, encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, ...UTF8_PROCESS_ENV },
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    run(['-n'], installer);
    // Run only the parser, substituting stdin for the privileged configuration file.
    const origin = (input: string) => run(['-c', 'sudo() { "$@"; }\n' + parser + '\nrelay_origin -'], input);
    expect(origin('RELAY_DAEMON_TOKEN_HASH=hidden\n')).toBe('http://127.0.0.1:4790');
    expect(origin('RELAY_HOST=0.0.0.0\nRELAY_PORT=5500\n')).toBe('http://127.0.0.1:5500');
    expect(origin('RELAY_HOST=::\n')).toBe('http://[::1]:4790');
    expect(origin('RELAY_PORT=4790\nRELAY_HOST="192.168.2.1"\r\n RELAY_PORT = \'5151\'\n')).toBe('http://192.168.2.1:5151');
    expect(origin('RELAY_HOST=fd00::2\n')).toBe('http://[fd00::2]:4790');
    expect(() => origin('RELAY_PORT=$(echo 4999)\n')).toThrow();
  });

  it('keeps one tunnel through oversized UTF-8 events, HTTP 413 and concurrent asynchronous retries', async () => {
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'], rpcTimeoutMs: 1500 });
    const url = (await relay.start()).replace('http:', 'ws:');
    let upgrades = 0;
    relay.server.on('upgrade', req => { if (req.url === '/ws/daemon') upgrades++; });
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const huge = '测'.repeat(1_500_000);
    const daemon = await createDaemonServer({
      dataDir: temporaryDirectory(), providers: [mock], relay: { url, token: 'daemon', reconnectMinMs: 30_000 },
      adapterFactory: manifest => {
        let taskId: string;
        return {
          manifest, probe: async () => ({ available: true }),
          startSession: async input => { taskId = input.taskId; return 'large-session'; },
          async *prompt(sessionId) {
            const identity = { taskId, sessionId, timestamp: new Date().toISOString() };
            yield { ...identity, kind: 'message', channel: 'thought', text: huge };
            await paused;
            yield { ...identity, kind: 'message', text: JSON.stringify({
              subtasks: [{ id: 'one', title: 'one', prompt: 'hello', writeScope: [] }],
            }) };
          },
          decidePermission: async () => undefined, cancel: async () => resume(), closeSession: async () => undefined,
        };
      },
    });
    const headers = auth('mobile');
    const get = (path: string) => relay.inject({ url: '/api/v1' + path, headers });
    const socket = new WebSocket(url + '/ws', { headers });
    const messages: Push[] = [];
    socket.on('message', raw => messages.push(parseFrame(raw.toString('utf8'))));
    try {
      await vi.waitUntil(() => messages.some(m => m.type === 'node_heartbeat'), wait);
      const project = daemon.store.createProject({ name: 'test', repoPath: process.cwd() });
      const post = (objective = 'plan') => relay.inject({
        method: 'POST', url: '/api/v1/plans/generate',
        headers: { ...headers, prefer: 'respond-async', 'x-idempotency-key': 'same-plan' },
        payload: { projectId: project.id, plannerProviderId: mock.id, objective },
      });
      const [first, second] = await Promise.all([post(), post()]);
      expect(first.statusCode).toBe(202);
      expect(first.json()).toMatchObject({ status: 'running' });
      expect(second.json()).toEqual(first.json());
      expect((await post('different')).statusCode).toBe(409);
      const poll = () => get('/operations/' + first.json().operationId);
      expect((await poll()).json().status).toBe('running');
      const event = await vi.waitUntil(() => messages.find(m => m.type === 'event_push'), wait);
      const task = daemon.store.listTasks()[0]!;
      const stored = daemon.store.listTaskEvents(task.id)[0]!;
      expect(event).toMatchObject({ seq: stored.seq, truncated: true, event: {
        taskId: task.id, sessionId: 'large-session', kind: 'diagnostic', message: expect.stringMatching(/truncated/i),
      } });
      expect(stored.event).toMatchObject({ text: huge });
      const events = '/tasks/' + task.id + '/events';
      const oversized = await get(events);
      expect(oversized.statusCode).toBe(413);
      expect(oversized.json()).toMatchObject({ error: 'PAYLOAD_TOO_LARGE', message: expect.stringContaining('pagination') });
      expect((await get('/health')).statusCode).toBe(200);
      resume();
      await vi.waitUntil(() => messages.some(m => m.type === 'operation_updated' && m.operation.status === 'completed'), wait);
      expect((await poll()).json()).toMatchObject({ status: 'completed', result: { objective: 'plan' } });
      expect((await post()).json()).toEqual(first.json());
      const recent = await get(events + '?limit=1');
      expect(recent.statusCode).toBe(200);
      expect(recent.headers['x-has-more']).toBe('true');
      expect(daemon.store.listPlans()).toHaveLength(1);
      expect(daemon.store.listTasks()).toHaveLength(1);
      expect(upgrades).toBe(1);
    } finally {
      resume();
      socket.terminate();
      await daemon.close();
      await relay.close();
    }
  }, 30_000);

  it.each([true, false])('sends Access headers only when configured, including on reconnect (enabled=%s)', async enabled => {
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'] });
    const url = (await relay.start()).replace('http:', 'ws:');
    const upgrades: IncomingHttpHeaders[] = [];
    relay.server.on('upgrade', request => {
      if (request.url === '/ws/daemon') upgrades.push(request.headers);
    });
    const access = enabled ? { cfAccessClientId: 'fixture.access', cfAccessClientSecret: 'fixture-secret' } : undefined;
    let daemon: Awaited<ReturnType<typeof createDaemonServer>> | undefined;
    try {
      daemon = await createDaemonServer({
        dataDir: temporaryDirectory(), providers: [mock],
        relay: { url, token: 'daemon', reconnectMinMs: 40, ...access },
      });
      const online = async () => (await relay.inject('/relay/health')).json<{ daemonConnected: boolean }>().daemonConnected;
      await vi.waitUntil(online, wait);
      for (const socket of relay.websocketServer.clients) socket.terminate();
      await vi.waitUntil(() => upgrades.length >= 2 && online(), wait);
      for (const headers of upgrades) {
        expect(headers['cf-access-client-id']).toBe(access?.cfAccessClientId);
        expect(headers['cf-access-client-secret']).toBe(access?.cfAccessClientSecret);
        expect(headers['sec-websocket-extensions']).toBeUndefined();
        expect(headers.authorization).toBeUndefined();
      }
    } finally {
      await daemon?.close();
      await relay.close();
    }
  }, 30_000);

  it('accepts Cloudflare HTTPS and WS traffic while enforcing origin, authentication and no-store', async () => {
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'] });
    const ws = (await relay.start()).replace('http:', 'ws:');
    const mobile = new WebSocket(ws + '/ws', { headers: cloudflare });
    let cacheControl: string | undefined;
    mobile.once('upgrade', response => { cacheControl = response.headers['cache-control']; });
    try {
      await once(mobile, 'open');
      mobile.send(frame('mobile'));
      expect(cacheControl).toBe('no-store');
      // Exercise Fastify's authority fallback without an HTTP/1.1 Host header.
      const client = await relay.injectWS('/ws', {
        headers: { ':authority': cloudflare.host, origin: cloudflare.origin, ...auth('mobile') },
      });
      client.terminate();
      const health = await relay.inject({ url: '/relay/health', headers: cloudflare });
      expect(health.statusCode).toBe(200);
      expect(health.headers['cache-control']).toBe('no-store');
      expect(health.headers['content-security-policy']).toContain("connect-src 'self' wss://desk.example.com;");
      const api = await relay.inject({ url: '/api/v1/health', headers: cloudflare });
      expect(api.statusCode).toBe(401);
      expect(api.headers['cache-control']).toBe('no-store');
      const spoofed = { ...cloudflare, origin: 'https://other.example.com', 'x-forwarded-host': 'other.example.com' };
      for (const url of ['/api/v1/health', '/relay/health', '/ws']) {
        const rejected = await relay.inject({ url, headers: { ...spoofed, ...auth('mobile') } });
        expect(rejected.statusCode).toBe(403);
        expect(rejected.headers['cache-control']).toBe('no-store');
      }
    } finally {
      mobile.terminate();
      await relay.close();
    }
  });

  it('authenticates, pairs once and runs an approved Git task over real HTTP and WebSocket connections', async () => {
    // CI runs tests before the workspace build. Exercise the actual Vite bundle on a clean checkout too.
    if (!existsSync(join(webDistDir, 'index.html'))) {
      execFileSync(process.execPath, [join(web, 'node_modules/vite/bin/vite.js'), 'build'], {
        cwd: web, shell: false, windowsHide: true, env: { ...process.env, ...UTF8_PROCESS_ENV },
      });
    }
    const { root, repoPath, worktreeRoot } = gitFixture();
    const daemonToken = generateAccessToken();
    const clientToken = generateAccessToken();
    const pairingCode = generatePairingCode();
    const relay = await createRelayServer({
      port: 0, daemonTokenHash: hashToken(daemonToken), clientTokenHashes: [hashToken(clientToken)], pairingCode, webDistDir,
    });
    const address = await relay.start();
    const ws = address.replace('http:', 'ws:');
    const openDaemon = async () => {
      const local = await createDaemonServer({
        dataDir: root, port: 0, nodeId: 'local-win', providers: [mock, contributor], heartbeatMs: 100,
        authTokenHash: hashToken(generateAccessToken()),
        relay: { url: ws + '/', token: daemonToken, reconnectMinMs: 40, reconnectMaxMs: 150 },
      });
      await local.start();
      return local;
    };
    const health = async () => (await fetch(address + '/relay/health')).json() as Promise<{
      daemonConnected: boolean; nodes: { status: string }[];
    }>;
    let daemon: Awaited<ReturnType<typeof openDaemon>> | undefined;
    const sockets: WebSocket[] = [];
    try {
      expect(await health()).toEqual({ ok: true, version, primaryNodeId: 'local-win', daemonConnected: false, workerConnected: false, nodes: [] });
      const index = readFileSync(join(webDistDir, 'index.html'), 'utf8');
      expect(index).toContain('AgentDesk');
      for (const path of ['/', '/tasks/preview']) expect(await (await fetch(address + path)).text()).toBe(index);
      expect(await (await fetch(address + '/manifest.webmanifest')).json()).toMatchObject({ short_name: 'AgentDesk' });
      for (const path of ['/api/missing', '/ws/missing', '/relay/missing']) {
        expect((await fetch(address + path)).status).toBe(404);
      }
      for (const headers of [{}, auth('bad'), auth(daemonToken)]) {
        expect((await fetch(address + '/api/v1/projects', { headers })).status).toBe(401);
      }
      expect((await fetch(address + '/api/v1/tasks', {
        method: 'POST', body: '{', headers: { 'content-type': 'application/json' },
      })).status).toBe(401);
      await Promise.all([
        rejected(ws + '/ws', frame(daemonToken)), rejected(ws + '/ws', '{'),
        rejected(ws + '/ws/daemon', frame(clientToken, 'local-win')), rejected(ws + '/ws/daemon', frame(daemonToken)),
      ]);

      const pair = (code: string) => fetch(address + '/relay/pair', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairingCode: code, label: '手机' }),
      });
      expect((await pair('wrong')).status).toBe(401);
      const response = await pair(pairingCode);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { token } = await response.json() as { token: string };
      expect(token).toMatch(/^[\w-]{43}$/);
      expect((await pair(pairingCode)).status).toBe(401);
      const api = (path: string, method = 'GET', data?: object) => fetch(address + '/api/v1' + path, {
        method, headers: { ...auth(token), ...(data && { 'content-type': 'application/json' }) }, body: JSON.stringify(data),
      });
      expect((await api('/health')).status).toBe(503);
      daemon = await openDaemon();
      await vi.waitUntil(async () => (await health()).nodes[0]?.status === 'online', wait);
      expect(await health()).toMatchObject({ daemonConnected: true, nodes: [{ id: 'local-win' }] });
      expect(await (await api('/health')).json()).toEqual({ ok: true, version, nodeId: 'local-win' });
      const proxied = await relay.inject({ url: '/api/v1/health', headers: { ...cloudflare, ...auth(token) } });
      expect(proxied.statusCode).toBe(200);
      expect(proxied.headers['cache-control']).toBe('no-store');
      const page = await relay.inject({ url: '/', headers: cloudflare });
      expect(page.body).toBe(index);
      expect(page.headers['content-security-policy']).toContain("connect-src 'self' wss://desk.example.com;");
      const mobile = new WebSocket(ws + '/ws');
      const second = new WebSocket(ws + '/ws', { headers: auth(clientToken) });
      sockets.push(mobile, second);
      const messages: Push[] = [];
      const mirror: Push[] = [];
      const errors: string[] = [];
      mobile.on('message', data => {
        try { messages.push(parseFrame(data.toString('utf8'))); }
        catch (e) { errors.push(String(e)); }
      });
      second.on('message', data => mirror.push(parseFrame(data.toString('utf8'))));
      await once(mobile, 'open');
      mobile.send(frame(token));
      await vi.waitUntil(() => messages.length && mirror.length, wait);
      expect(messages[0]).toMatchObject({ type: 'node_heartbeat', node: { status: 'online' } });
      expect(mirror[0]).toMatchObject({ type: 'node_heartbeat', node: { status: 'online' } });
      expect((await api('/projects', 'POST', { extra: true })).status).toBe(400);
      expect((await api('/projects', 'POST', { id: 'p', name: '手机项目', repoPath, worktreeRoot })).status).toBe(201);
      const patched = await api('/projects/p', 'PATCH', { name: '远程设置', autoReviewProviderId: mock.id });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toMatchObject({ id: 'p', name: '远程设置', autoReviewProviderId: mock.id });
      expect(daemon.store.requireProject('p').autoReviewProviderId).toBe(mock.id);
      expect((await api('/projects/p', 'PATCH', { autoReviewProviderId: contributor.id })).status).toBe(403);
      expect((await api('/projects/p', 'PATCH', { autoReviewProviderId: null })).status).toBe(200);
      expect(daemon.store.requireProject('p').autoReviewProviderId).toBeUndefined();
      const task = { projectId: 'p', title: 'Remote', prompt: 'mobile', providerId: mock.id };
      expect((await api('/tasks', 'POST', { ...task, providerId: contributor.id })).status).toBe(403);
      const created = await api('/tasks', 'POST', task);
      expect(created.status).toBe(202);
      const { id } = await created.json() as { id: string };
      const approval = await vi.waitUntil(() => messages.find(m => m.type === 'approval_request'), wait);
      expect(approval.request.taskId).toBe(id);
      expect(await (await api('/approvals?taskId=' + id)).json()).toMatchObject({ pending: [approval.request] });
      const allow = JSON.stringify({ type: 'approval_decision', version, decision: decision(approval.request.id), decidedVia: 'mobile' });
      mobile.send(allow);
      await vi.waitUntil(() => messages.some(m => m.type === 'task_updated' && m.task.status === 'reviewing'), wait);
      expect(daemon.store.getApproval(approval.request.id)?.decidedVia).toBe('mobile');
      expect(mirror.map(m => m.type)).toEqual(expect.arrayContaining(['event_push', 'approval_request', 'approval_decision']));
      const path = '/tasks/' + id;
      expect(await (await api(path + '/events?afterSeq=0&limit=1')).json()).toHaveLength(1);
      expect(await (await api(path + '/diff')).json()).toMatchObject({ patch: expect.stringContaining('+written') });
      expect(await (await api(path + '/merge', 'POST', { strategy: 'squash', cleanup: true })).json())
        .toMatchObject({ task: { status: 'completed' } });
      expect(readFileSync(join(repoPath, 'mobile.txt'), 'utf8')).toBe('written\n');
      expect(errors).toEqual([]);

      // Drop only the transport. The running daemon must reconnect without a restart.
      for (const socket of relay.websocketServer.clients) socket.terminate();
      await vi.waitUntil(() => mobile.readyState === WebSocket.CLOSED, wait);
      await vi.waitUntil(async () => (await api('/health')).ok, wait);
      expect((await api('/tasks/missing')).status).toBe(404);
      await daemon.close();
      daemon = undefined;
      await vi.waitUntil(async () => !(await health()).daemonConnected, wait);
      const offline = await api('/health');
      expect(offline.status).toBe(503);
      expect(await offline.json()).toEqual({ code: 'DAEMON_OFFLINE', message: 'Local daemon is not connected' });
      expect((await health()).nodes[0]?.status).toBe('offline');
      const waiting = new WebSocket(ws + '/ws');
      sockets.push(waiting);
      const frames: unknown[] = [];
      waiting.on('message', data => frames.push(JSON.parse(data.toString())));
      await once(waiting, 'open');
      waiting.send(frame(token));
      waiting.send(allow);
      await vi.waitUntil(() => frames.length >= 2, wait);
      expect(frames[1]).toMatchObject({ type: 'error', code: 'DAEMON_OFFLINE' });
      daemon = await openDaemon();
      await vi.waitUntil(async () => (await health()).daemonConnected, wait);
      expect(await (await api(path)).json()).toMatchObject({ id, status: 'completed' });
      expect((await api('/assets/rules/r', 'PUT', { name: '规则', content: 'Test' })).status).toBe(200);
      const deleted = await api('/assets/rules/r', 'DELETE');
      expect(deleted.status).toBe(204);
      expect(await deleted.text()).toBe('');
    } finally {
      for (const socket of sockets) socket.terminate();
      await daemon?.close();
      await relay.close();
    }
  }, 60_000);

  it('enforces the five-second first-frame deadline and isolates client traffic', async () => {
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'] });
    const ws = (await relay.start()).replace('http:', 'ws:');
    try {
      await Promise.all([rejected(ws + '/ws'), rejected(ws + '/ws/daemon')]);
      const client = new WebSocket(ws + '/ws');
      await once(client, 'open');
      client.send(frame('mobile'));
      client.send(JSON.stringify({ type: 'rpc_request', version, method: 'http_proxy', requestId: 'r' }));
      expect((await once(client, 'close'))[0]).toBe(RELAY_CLOSE_CODES.INVALID_FRAME);
    } finally { await relay.close(); }
  }, 12_000);

  it('times out abandoned RPCs, rejects malformed results and drains pending work on replacement', async () => {
    const relay = await createRelayServer({ port: 0, daemonToken: 'daemon', clientTokens: ['mobile'], rpcTimeoutMs: 400 });
    const address = await relay.start();
    const url = address.replace('http:', 'ws:') + '/ws/daemon';
    const call = () => fetch(address + '/api/v1/health', { headers: auth('mobile') });
    const daemon = new WebSocket(url);
    try {
      await once(daemon, 'open');
      daemon.send(frame('daemon', 'local-win'));
      await vi.waitUntil(async () => (await relay.inject('/relay/health')).json().daemonConnected, wait);
      expect((await call()).status).toBe(504);
      const message = once(daemon, 'message');
      const invalid = call();
      const rpc = decodeRelayMessage(String((await message)[0]));
      if (rpc.type !== 'rpc_request') throw new Error('Missing RPC');
      expect(rpc.params).toEqual({ method: 'GET', path: '/api/v1/health' });
      daemon.send(JSON.stringify({ type: 'rpc_response', version, requestId: rpc.requestId, response: { result: {} } }));
      expect((await invalid).status).toBe(502);
      const pending = call();
      await once(daemon, 'message');
      const replacement = new WebSocket(url);
      await once(replacement, 'open');
      replacement.send(frame('daemon', 'local-win'));
      expect((await once(daemon, 'close'))[0]).toBe(RELAY_CLOSE_CODES.DAEMON_REPLACED);
      expect((await pending).status).toBe(503);
      expect((await relay.inject('/relay/health')).json().daemonConnected).toBe(true);
      replacement.terminate();
    } finally {
      daemon.terminate();
      await relay.close();
    }
  }, 10_000);
});
