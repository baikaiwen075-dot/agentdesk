import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentDeskOrchestrator } from '@agentdesk/core';
import { createRelayServer } from '@agentdesk/relay';
import { generateAccessToken, hashToken, RELAY_CLOSE_CODES } from '@agentdesk/relay-protocol';
import { DAEMON_CREDENTIAL, inheritedEnvironment, PROTOCOL_VERSION as version, UTF8_PROCESS_ENV } from '@agentdesk/shared';
import { decision, mock } from '../../../../packages/core/src/__tests__/fixtures.js';
import { temporaryDirectory, write } from '../../../../packages/git-worktree/src/__tests__/git-fixture.js';
import { createDaemonServer, createWorkerClient, loadWorkerConfig, parseWorkerEnv, relayConfig, type DaemonOptions } from '../index.js';

const client = generateAccessToken();
const worker = generateAccessToken();
const pairingCode = generateAccessToken();
const headers = { authorization: 'Bearer ' + client };
const options = {
  nodeId: 'oci-phoenix', port: 0, providers: [mock], schedulerIntervalMs: 0, publicAccess: true,
  clientTokenHashes: [hashToken(client)], workerTokenHash: hashToken(worker),
} as const;
const wait = { timeout: 12_000, interval: 25 };

async function daemon(extra: DaemonOptions = {}) {
  const attached = vi.spyOn(AgentDeskOrchestrator.prototype, 'setRemoteWorker');
  const app = await createDaemonServer({ ...options, dataDir: temporaryDirectory(), ...extra });
  onTestFinished(() => app.close());
  const origin = (await app.start()).replace('http:', 'ws:');
  const health = async () => (await app.inject('/relay/health')).json();
  return { app, origin, health, transport: attached.mock.calls[0]?.[0] };
}

async function connect(origin: string, path = '/ws') {
  const socket = new WebSocket(origin + path);
  onTestFinished(() => socket.terminate());
  const frames: Record<string, any>[] = [];
  socket.on('message', raw => frames.push(JSON.parse(raw.toString('utf8'))));
  const [response] = await once(socket, 'upgrade');
  expect(response.headers['cache-control']).toBe('no-store');
  const send = (frame: object) => socket.send(JSON.stringify({ version, ...frame }));
  return { socket, frames, send };
}

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('direct cloud ingress', () => {
  it('isolates roles and forbids unauthenticated or ambiguous listeners', async () => {
    for (const config of [{ workerTokenHash: hashToken(client).toUpperCase() }, { pairingCode: worker }, { pairingCode: client }]) {
      await expect(createDaemonServer({ ...options, ...config })).rejects.toThrow('Use distinct credentials for clients, worker and pairing');
    }
    await expect(createDaemonServer({ ...options, relay: { url: 'https://desk.example.com', token: worker } }))
      .rejects.toThrow('Cannot enable both outbound relay bridge and direct worker ingress');
    await expect(createDaemonServer({ publicAccess: true })).rejects.toThrow(/client/);
    for (const config of [{ workerTokenHash: 'x' }, { clientTokens: ['x,y'] }, { pairingCode: ' ' }, { clientTokenHashes: ['x'] }]) {
      await expect(createDaemonServer({ ...options, ...config })).rejects.toThrow(/Invalid daemon/);
    }
  });

  it('captures env credentials before scrubbing and protects the public origin and bootstrap', async () => {
    const values = {
      DAEMON_AUTH_TOKEN_HASH: hashToken(generateAccessToken()), CLIENT_TOKENS: generateAccessToken(),
      CLIENT_TOKEN_HASHES: hashToken(client), WORKER_TOKEN_HASH: hashToken(worker), PAIRING_CODE: pairingCode,
    };
    const keys = Object.entries(values).map(([key, value]) => {
      const name = 'AGENTDESK_' + key;
      vi.stubEnv(name, value);
      return name;
    });
    vi.stubEnv('AGENTDESK_PUBLIC_ACCESS', 'true');
    const dataDir = temporaryDirectory();
    const privateValue = generateAccessToken();
    write(join(dataDir, 'assets', 'mcps', 'legacy.json'), JSON.stringify({
      id: 'legacy', transport: 'stdio', command: 'node', env: { VENDOR: privateValue },
    }));
    const app = await createDaemonServer({ dataDir, providers: [] });
    onTestFinished(() => app.close());
    expect(keys.every(key => DAEMON_CREDENTIAL.test(key) && process.env[key] === undefined)).toBe(true);
    const host = 'desk.example.com';
    const url = '/api/v1/bootstrap';
    expect((await app.inject({ url, headers: { host } })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { host, authorization: 'Bearer ' + worker } })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { ...headers, host, origin: 'https://other.example.com' } })).statusCode).toBe(403);
    const res = await app.inject({ url, headers: { ...headers, host, origin: 'https://' + host } });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    expect(res.headers['content-security-policy']).toContain('wss://' + host);
    expect(res.body.includes(privateValue)).toBe(false);
    expect(res.json()).toMatchObject({
      health: { ok: true, version }, nodes: [expect.objectContaining({ status: 'online' })],
      providers: [], projects: [], tasks: [], pending: [], schedules: [], briefings: [],
      assets: { mcps: [{ env: { VENDOR: '$' + '{secret:VENDOR}' } }] },
    });
  });

  it('consumes a pairing code once and caps attempts even on the authenticated loopback listener', async () => {
    const { app } = await daemon({ pairingCode, clientTokenHashes: [] });
    const pair = () => app.inject({ url: '/relay/pair', method: 'POST', payload: { pairingCode } });
    const response = await pair();
    expect(response.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/bootstrap', headers: { authorization: 'Bearer ' + response.json().token } })).statusCode).toBe(200);
    for (let i = 0; i < 4; i++) expect((await pair()).statusCode).toBe(401);
    expect((await pair()).statusCode).toBe(429);
    expect((await app.inject({ url: '/relay/pair', method: 'POST', payload: { pairingCode: 'a'.repeat(2049) } })).statusCode).toBe(413);
  });

  it('limits both socket roles and detaches a replacement on invalid frames', async () => {
    const { origin, health, transport } = await daemon();
    for (const path of ['/ws', '/ws/worker']) {
      for (const data of [Buffer.from('x'), 'x'.repeat(4097)]) {
        const { socket } = await connect(origin, path);
        socket.send(data);
        expect((await once(socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.UNAUTHORIZED);
      }
    }
    for (const [token, nodeId] of [[client, 'local-win'], [worker, 'oci-phoenix']]) {
      const denied = await connect(origin, '/ws/worker');
      denied.send({ type: 'auth', token, nodeId });
      expect((await once(denied.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.UNAUTHORIZED);
    }
    const browser = await connect(origin);
    browser.send({ type: 'auth', token: client });
    await vi.waitUntil(() => browser.frames.length, wait);
    browser.socket.send('x'.repeat(65537));
    expect((await once(browser.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.INVALID_FRAME);
    const auth = { type: 'auth', token: worker, nodeId: 'local-win' };
    const old = await connect(origin, '/ws/daemon');
    old.send(auth);
    await vi.waitUntil(() => old.frames[0]?.node.id === 'oci-phoenix', wait);
    old.send({ type: 'heartbeat', node: { ...old.frames[0]!.node, id: 'local-win', os: 'win32' } });
    const host = transport!;
    await vi.waitUntil(() => host.isNodeOnline('local-win'), wait);
    const pending = expect(host.probeProviders('local-win')).rejects.toThrow(/offline/);
    await vi.waitUntil(() => old.frames.some(frame => frame.type === 'worker_rpc_request'), wait);
    const replacement = await connect(origin, '/ws/worker');
    const closed = once(old.socket, 'close');
    replacement.send(auth);
    expect((await closed)[0]).toBe(RELAY_CLOSE_CODES.DAEMON_REPLACED);
    await pending;
    replacement.send({ type: 'heartbeat', node: old.frames[0]!.node });
    expect((await once(replacement.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.INVALID_FRAME);
    expect((await health()).workerConnected).toBe(false);
  });

  it.each(['/ws/worker/', '/ws/daemon'])('runs remote approvals, events and health RPCs through %s', async path => {
    const { app, origin, health, transport } = await daemon();
    const phone = await connect(origin);
    phone.send({ type: 'auth', token: client });
    expect(await health()).toMatchObject({ directMode: true, daemonConnected: true, workerConnected: false, primaryNodeId: 'oci-phoenix' });
    const relay = { url: origin + path, token: worker };
    expect(relayConfig(relay).url.pathname).toBe(path.replace(/\/$/, ''));
    let finish!: (decision: string) => void;
    const approved = new Promise<string>(resolve => { finish = resolve; });
    const win = await createWorkerClient({
      nodeId: 'local-win', dataDir: temporaryDirectory(), providers: [mock], relay,
      adapterFactory(manifest) {
        let taskId: string, directory: string;
        return {
          manifest, probe: async () => ({ available: true }),
          async startSession(input) { taskId = input.taskId; directory = input.worktree.path; return crypto.randomUUID(); },
          async *prompt(sessionId) {
            yield { kind: 'permission_request', id: 'ask', taskId, sessionId, timestamp: new Date().toISOString(),
              action: 'write_file', risk: 'medium', description: 'Save report', targetPath: 'report.md' };
            if (await approved === 'allow') write(join(directory, 'report.md'), 'complete');
          },
          async decidePermission(_id, answer) { finish(answer.decision); },
          async closeSession() {}, async cancel() { finish('deny'); },
        };
      },
    });
    onTestFinished(() => win.close());
    await vi.waitUntil(() => app.store.getNode('local-win')?.status === 'online', wait);
    expect((await health()).workerConnected).toBe(true);
    const host = transport!;
    expect((await host.call('local-win', 'collect_ops_health', {})).mode).toBe('ops_health');
    const root = temporaryDirectory();
    const project = await app.inject({ url: '/api/v1/projects', method: 'POST', headers, payload: {
      id: 'p', name: 'reports', repoPath: join(root, 'reports'), worktreeRoot: join(root, 'wt'), workspaceMode: 'folder_artifacts',
    } });
    expect(project.statusCode).toBe(201);
    const settings = { department: 'admin', permissionMode: 'review', useMemory: false } as const;
    const submitted = await app.inject({ url: '/api/v1/tasks', method: 'POST', headers,
      payload: { projectId: 'p', title: 'report', prompt: 'report', providerId: mock.id, nodeId: 'local-win', ...settings } });
    expect(submitted.statusCode).toBe(202);
    const { id } = submitted.json();
    const approval = await vi.waitUntil(() => {
      const status = app.store.requireTask(id).status;
      if (['failed', 'completed', 'cancelled'].includes(status)) {
        throw new Error('Unexpected task status before approval: ' + status);
      }
      return phone.frames.find(f => f.type === 'approval_request');
    }, wait);
    expect(phone.frames.find(f => f.type === 'task_updated' && f.task.id === id)?.task).toMatchObject(settings);
    const snapshot = (await app.inject({ url: '/api/v1/bootstrap', headers })).json();
    expect(snapshot.pending[0].id).toBe(approval.request.id);
    expect(snapshot.tasks[0]).toMatchObject({ ...settings, canPrompt: app.orchestrator.canPromptTask(id) });
    phone.send({ type: 'approval_decision', decision: decision(approval.request.id) });
    await vi.waitUntil(() => app.store.requireTask(id).status === 'completed', wait);
    expect(readFileSync(join(app.store.requireTask(id).worktreePath!, 'report.md'), 'utf8')).toBe('complete');
    await win.close();
    await vi.waitUntil(() => app.store.getNode('local-win')?.status === 'offline', wait);
    expect(await health()).toMatchObject({ daemonConnected: true, workerConnected: false });
  }, 30_000);
});

it.each(['direct', 'relay'])('delivers targeted invalidations via %s', async mode => {
  const bridge = generateAccessToken();
  const relay = mode === 'relay' ? await createRelayServer({ port: 0, clientTokens: [client], daemonToken: bridge }) : undefined;
  if (relay) onTestFinished(() => relay.close());
  const url = (await relay?.start())?.replace('http:', 'ws:');
  const { app, origin } = await daemon(url ? {
    relay: { url, token: bridge }, publicAccess: false, nodeId: 'local-win', workerTokenHash: undefined,
    authToken: client, clientTokenHashes: [],
  } : {});
  if (relay) await vi.waitUntil(async () => (await relay.inject('/relay/health')).json().daemonConnected, wait);
  const phone = await connect(url ?? origin);
  phone.send({ type: 'auth', token: client });
  await vi.waitUntil(() => phone.frames.some(f => f.type === 'node_heartbeat'), wait);
  const endpoint = relay ?? app;
  async function mutate(method: 'POST' | 'PUT' | 'DELETE', path: string, payload?: object) {
    const result = await endpoint.inject({ url: '/api/v1/' + path, method, payload, headers });
    expect(result.statusCode).toBeLessThan(300);
    return result.body ? result.json() : null;
  }
  const schedule = await mutate('POST', 'schedules', { name: 'daily', kind: 'briefing', cronExpr: '0 10 * * *' });
  const path = 'schedules/' + schedule.id;
  await mutate('PUT', path, { enabled: false });
  const run = await mutate('POST', path + '/run', {});
  await mutate('DELETE', 'briefings/' + run.lastBriefingId);
  await mutate('DELETE', path);
  await mutate('POST', 'departments/learning/install', {});
  await mutate('PUT', 'assets/rules/demo', { name: 'demo', content: 'test' });
  await mutate('DELETE', 'assets/rules/demo');
  await vi.waitFor(() => expect(phone.frames.filter(f => f.type === 'resource_invalidated').map(f => f.resource)).toEqual([
    'schedules', 'schedules', 'schedules', 'briefings', 'schedules', 'briefings', 'schedules', 'assets', 'assets', 'assets',
  ]), wait);
}, 20_000);

it('loads only safe worker keys, validates overrides, redacts CLI output and refuses a live PID', () => {
  const root = temporaryDirectory();
  const file = join(root, 'relay.env');
  const text = '\uFEFFexport AGENTDESK_RELAY_URL="https://desk.example.com/ws/worker/" # route\r\n'
    + 'AGENTDESK_RELAY_TOKEN=' + worker + '\r\nAGENTDESK_NODE_ID=local-win\r\nAGENTDESK_WORKER_DATA_DIR="' + root + '"\r\n'
    + 'AGENTDESK_CF_ACCESS_CLIENT_ID=' + client + '\r\nAGENTDESK_CF_ACCESS_CLIENT_SECRET=' + pairingCode
    + '\r\nAGENTDESK_CLIENT_TOKEN=ignored\r\nAGENTDESK_WORKER_TOKEN=$(echo invalid)\r\n';
  write(file, text);
  expect(Object.keys(parseWorkerEnv(text))).toHaveLength(6);
  const config = loadWorkerConfig(file, { AGENTDESK_NODE_ID: 'oci-phoenix' });
  expect(config.remoteConsoleUrl).toBe('https://desk.example.com');
  expect(config.relay.token === worker && config.nodeId === 'oci-phoenix').toBe(true);
  expect(() => loadWorkerConfig(file, { AGENTDESK_CF_ACCESS_CLIENT_SECRET: '' })).toThrow(/成对/);
  expect(() => loadWorkerConfig(file, { AGENTDESK_WORKER_TOKEN: 'a,b' })).toThrow(/令牌/);
  const cli = fileURLToPath(new URL('../worker-cli.ts', import.meta.url));
  // CI tests before building the workspace. Resolve source packages as Vitest does.
  const tsconfig = join(root, 'tsconfig.json');
  write(tsconfig, JSON.stringify({ compilerOptions: { baseUrl: resolve('.'), paths: { '@agentdesk/*': ['packages/*/src/index.ts'] } } }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, '--env-file', file, ...args], {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 12_000,
      env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV, TSX_TSCONFIG_PATH: tsconfig },
    });
    const output = result.stdout + result.stderr;
    expect([client, worker, pairingCode].some(key => output.includes(key))).toBe(false);
    return { status: result.status, output };
  };
  expect(run('--check')).toMatchObject({ status: 0, output: expect.stringContaining('wss://desk.example.com/ws/worker') });
  const pid = join(root, 'worker.pid');
  expect(existsSync(pid)).toBe(false);
  expect(run('--check', '--relay-url', 'http://remote.invalid').status).toBe(1);
  write(pid, String(process.pid));
  expect(run()).toMatchObject({ status: 1, output: expect.stringContaining('正在运行') });
  expect(readFileSync(pid, 'utf8')).toBe(String(process.pid));
  // A stale lock is reclaimed, then released even if provider initialization fails.
  write(pid, '2147483647');
  expect(run('--providers-dir', join(root, 'missing')).status).toBe(1);
  expect(existsSync(pid)).toBe(false);
}, 45_000);
