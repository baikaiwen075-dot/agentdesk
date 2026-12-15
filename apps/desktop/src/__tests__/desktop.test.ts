import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDaemonServer } from '@agentdesk/daemon';
import { DEFAULT_DAEMON_PORT, inheritedEnvironment, PROTOCOL_VERSION, UTF8_PROCESS_ENV } from '@agentdesk/shared';
import { DaemonHost, type DesktopEvent } from '../daemon-host.js';
import { loadDaemonConfig, parseEnvFile } from '../env-file.js';
import { resolvePaths, loadBounds, saveBounds, logDesktop } from '../paths.js';
import { loadIcons } from '../icons.js';
import { DesktopNotifications } from '../notifications.js';

function temporaryPaths() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentdesk-desktop-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  return resolvePaths(false, '', { AGENTDESK_DATA_DIR: dataDir });
}

describe('desktop settings', () => {
  it('ignores malformed lines and unrelated variables, treating shell syntax as literal text', () => {
    expect(parseEnvFile([
      '\uFEFF  # 中文', '', 'export AGENTDESK_SECRET_key = "a=b # c" # test',
      "AGENTDESK_SECRET_OTHER='$(echo x) = %PATH%'", 'AGENTDESK_PORT=0 # comment',
      'AGENTDESK_SECRET_EMPTY=', 'AGENTDESK_SECRET_BAD="unterminated', "AGENTDESK_HOST='foo' extra",
      'AGENTDESK_NODE_ID', '=oops', 'PATH=ignored', 'NODE_OPTIONS=ignored', 'AGENTDESK_DATA_DIR=/tmp',
    ].join('\r\n'))).toEqual({
      [process.platform === 'win32' ? 'AGENTDESK_SECRET_KEY' : 'AGENTDESK_SECRET_key']: 'a=b # c',
      AGENTDESK_SECRET_OTHER: '$(echo x) = %PATH%', AGENTDESK_PORT: '0', AGENTDESK_SECRET_EMPTY: '',
    });
  });

  it('supports a missing file, paired Access credentials, and explicit overrides including empty strings', () => {
    const { relayEnvPath } = temporaryPaths();
    expect(loadDaemonConfig(relayEnvPath, {})).toMatchObject({ host: '127.0.0.1', port: DEFAULT_DAEMON_PORT, relay: undefined });
    writeFileSync(relayEnvPath, [
      'AGENTDESK_RELAY_URL=wss://relay.example', 'AGENTDESK_RELAY_TOKEN="a=b="',
      'AGENTDESK_CF_ACCESS_CLIENT_ID=client', 'AGENTDESK_CF_ACCESS_CLIENT_SECRET=secret',
      'AGENTDESK_HOST=localhost', 'AGENTDESK_PORT=5001', 'AGENTDESK_NODE_ID=local-win',
      'AGENTDESK_DAEMON_AUTH_TOKEN=auth', 'AGENTDESK_SECRET_API=中文', 'AGENTDESK_SECRET_BLANK=file',
    ].join('\n'));
    const env = { AGENTDESK_RELAY_TOKEN: 'override', AGENTDESK_PORT: '0', AGENTDESK_SECRET_BLANK: '' };
    const config = loadDaemonConfig(relayEnvPath, env);
    expect(config).toMatchObject({
      host: 'localhost', port: 0, nodeId: 'local-win', authToken: 'auth',
      relay: { url: 'wss://relay.example', token: 'override', cfAccessClientId: 'client', cfAccessClientSecret: 'secret' },
    });
    expect(config.resolveSecret('API')).toBe('中文');
    expect(config.resolveSecret('BLANK')).toBe('');
    expect(config.resolveSecret('MISSING')).toBeUndefined();
    expect(env).not.toHaveProperty('AGENTDESK_HOST');
    expect(() => loadDaemonConfig(relayEnvPath, { AGENTDESK_PORT: '65536' })).toThrow(/PORT/);
  });

  it('locates dev and packaged resources and restores visible bounds across display changes', () => {
    const paths = temporaryPaths();
    const repo = resolve(import.meta.dirname, '../../../..');
    expect(paths.providersDir).toBe(join(repo, 'providers'));
    expect(paths.webDistDir).toBe(join(repo, 'apps/web/dist'));
    const resources = join(paths.dataDir, 'resources');
    expect(resolvePaths(true, resources, { AGENTDESK_DATA_DIR: paths.dataDir })).toEqual({
      ...paths, providersDir: join(resources, 'providers'), webDistDir: join(resources, 'web-dist'),
    });
    const primary = { width: 1024, height: 768, x: 0, y: 0 };
    const secondary = { ...primary, x: -1024 };
    const bounds = { width: 900, height: 600, x: -945, y: 100 };
    saveBounds(paths.statePath, bounds);
    expect(loadBounds(paths.statePath, [primary, secondary])).toEqual(bounds);
    expect(loadBounds(paths.statePath, [primary])).toEqual({ ...bounds, x: 0 });
    saveBounds(paths.statePath, { width: 9999, height: -1, x: -10, y: 9999 });
    expect(loadBounds(paths.statePath, [primary])).toEqual({ width: 1024, height: 540, x: 0, y: 228 });
    writeFileSync(paths.statePath, '{');
    expect(loadBounds(paths.statePath, [primary])).toEqual(primary);
    writeFileSync(paths.logPath, Buffer.alloc(1024 * 1024));
    logDesktop(paths.logPath, '服务就绪');
    expect(statSync(paths.logPath + '.1').size).toBe(1024 * 1024);
    expect(readFileSync(paths.logPath, 'utf8')).toContain('服务就绪');
  });
});

describe('in-process desktop daemon', () => {
  it('serves the real providers and reloads file credentials without losing explicit overrides', async () => {
    const paths = temporaryPaths();
    const create = vi.fn(createDaemonServer);
    const host = new DaemonHost(paths, { AGENTDESK_PORT: '0', AGENTDESK_SECRET_FIXED: 'override' }, create);
    writeFileSync(paths.relayEnvPath, 'AGENTDESK_NODE_ID=local-win\nAGENTDESK_SECRET_API=first');
    try {
      const [status, again] = await Promise.all([host.start(), host.start()]);
      expect(again).toEqual(status);
      expect(create).toHaveBeenCalledTimes(1);
      expect(status.mode).toBe('hosted');
      const api = status.url + '/api/v1/';
      expect(await (await fetch(api + 'health')).json()).toEqual({ ok: true, version: PROTOCOL_VERSION, nodeId: 'local-win' });
      expect(await (await fetch(api + 'providers')).json()).toHaveLength(7);
      // CI runs tests before the first Vite build.
      if (existsSync(join(paths.webDistDir, 'index.html'))) {
        expect(await (await fetch(status.url!)).text()).toContain('id="root"');
      }
      expect(create.mock.calls[0]?.[0]?.resolveSecret?.('API')).toBe('first');
      writeFileSync(paths.relayEnvPath, [
        'AGENTDESK_NODE_ID=oci-phoenix', 'AGENTDESK_DAEMON_AUTH_TOKEN=test-token',
        'AGENTDESK_SECRET_API=second', 'AGENTDESK_SECRET_FIXED=ignored',
        'AGENTDESK_RELAY_URL=ws://127.0.0.1:1', 'AGENTDESK_RELAY_TOKEN=test-relay',
      ].join('\n'));
      const next = await host.restart();
      expect(next.relayConfigured).toBe(true);
      expect(create.mock.calls[1]?.[0]?.resolveSecret?.('API')).toBe('second');
      expect(create.mock.calls[1]?.[0]?.resolveSecret?.('FIXED')).toBe('override');
      const health = next.url + '/api/v1/health';
      expect((await fetch(health)).status).toBe(401);
      expect(host.authorizationFor(health)).toBe('Bearer test-token');
      expect(host.authorizationFor(next.url!.replace('http:', 'ws:') + '/ws')).toBe('Bearer test-token');
      expect(host.authorizationFor('https://example.invalid/api/v1/health')).toBeUndefined();
      expect(host.authorizationFor('invalid url')).toBeUndefined();
      expect(host.authorizationFor(health.replace('://', '://user@'))).toBeUndefined();
      expect(host.authorizationFor(next.url + '/')).toBeUndefined();
      const authenticated = await fetch(health, { headers: { Authorization: 'Bearer test-token' } });
      expect(await authenticated.json()).toMatchObject({ ok: true, nodeId: 'oci-phoenix' });
      await host.stop();
      expect(host.getStatus().mode).toBe('stopped');
      expect(host.authorizationFor(health)).toBeUndefined();
      await expect(fetch(health)).rejects.toThrow();
    } finally { await host.stop(); }
  }, 15_000);

  it('forwards real permission events and attaches without recovering or stopping the live database', async () => {
    const paths = temporaryPaths();
    const create = vi.fn(createDaemonServer);
    const credentials = { AGENTDESK_DAEMON_AUTH_TOKEN: 'test-attachment' };
    const host = new DaemonHost(paths, { ...credentials, AGENTDESK_PORT: '0' }, create);
    const events: DesktopEvent[] = [];
    host.onPendingChanged(() => { throw new Error('tray destroyed'); });
    const countChanged = vi.fn();
    host.onPendingChanged(countChanged);
    const stop = host.subscribe(event => events.push(event));
    const { url } = await host.start();
    const peer = new DaemonHost(paths, { ...credentials, AGENTDESK_PORT: new URL(url!).port });
    const remote: DesktopEvent[] = [];
    peer.subscribe(event => remote.push(event));
    const result = create.mock.results[0];
    if (result?.type !== 'return') throw new Error('Expected an in-process daemon');
    const server = await result.value;
    const { store, orchestrator } = server;
    const controller = new AbortController();
    try {
      const project = store.createProject({ name: 'demo', repoPath: paths.dataDir });
      const task = store.createTask({ projectId: project.id, title: '审批', prompt: 'test' });
      const session = store.createSession({
        taskId: task.id, nodeId: 'local-win', providerId: 'codex', worktreePath: paths.dataDir,
      });
      const request = (id: string) => orchestrator.permissionGate.requestPermission({
        id, taskId: task.id, sessionId: session.id, timestamp: new Date().toISOString(),
        action: 'write_file', description: '修改文件', risk: 'medium', targetPath: 'a.txt',
      }, {
        worktreePath: paths.dataDir, writeScope: ['a.txt'], signal: controller.signal,
        roleProfile: { permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' } },
      });
      const first = request('one');
      expect(events.map(event => event.type)).toEqual(['task_updated', 'approval_request']);
      expect(host.getStatus().pendingApprovals).toBe(1);
      expect(countChanged).toHaveBeenCalledOnce();
      expect(await peer.start()).toMatchObject({ mode: 'attached', url, pendingApprovals: 1 });
      expect(store.requireTask(task.id).status).toBe('awaiting_approval');
      await vi.waitUntil(() => server.websocketServer.clients.size === 1);
      const second = request('two');
      await vi.waitUntil(() => remote.some(event => event.type === 'approval_request'));
      expect(peer.getStatus().pendingApprovals).toBe(2);
      for (const requestId of ['one', 'two']) {
        orchestrator.decideApproval({ requestId, decision: 'deny', decidedAt: new Date().toISOString(), decidedBy: 'test' }, 'desktop');
      }
      await Promise.all([first, second]);
      expect(host.getStatus().pendingApprovals).toBe(0);
      await vi.waitUntil(() => peer.getStatus().pendingApprovals === 0);
      expect(events.at(-1)?.type).toBe('approval_decision');
      expect(remote.map(event => event.type)).toContain('task_updated');
      const notifications = new DesktopNotifications();
      expect(notifications.next(events[1]!, true)).toMatchObject({ title: 'AgentDesk 需要审批', body: 'write_file · 修改文件' });
      const update = { type: 'task_updated', version: PROTOCOL_VERSION, task: { ...task, status: 'reviewing' } } as const;
      expect(notifications.next(update, false)).toBeUndefined();
      const reviewed = { ...update, task: { ...update.task, reviewSummary: 'ok' } };
      expect(notifications.next(reviewed, false)?.title).toContain('审阅');
      expect(notifications.next(reviewed, false)).toBeUndefined();
      expect(notifications.next({ ...update, task: { ...task, status: 'failed' } }, true)).toBeUndefined();
      stop();
      await peer.stop();
      expect((await fetch(url + '/api/v1/health', { headers: { Authorization: 'Bearer test-attachment' } })).ok).toBe(true);
    } finally {
      controller.abort();
      await peer.stop();
      await host.stop();
    }
  }, 15_000);

  it('rejects unrelated HTTP services on the configured port', async () => {
    const headers: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      headers.push(req.headers.authorization);
      res.end('{"ok":true}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
      const host = new DaemonHost(temporaryPaths(), { AGENTDESK_PORT: String(address.port), AGENTDESK_DAEMON_AUTH_TOKEN: 'private' });
      await expect(host.start()).rejects.toThrow(/端口.*已被占用/);
      expect(headers).toEqual([undefined]);
      expect(host.getStatus().mode).toBe('stopped');
    } finally { server.close(); }
  });
});

it('generates valid PNGs and four independently decodable ICO entries without Electron', () => {
  const { dataDir } = temporaryPaths();
  execFileSync(process.execPath, [resolve(import.meta.dirname, '../../scripts/generate-icons.mjs'), dataDir], {
    shell: false, windowsHide: true, env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
  });
  function checkPng(data: Buffer, size: number) {
    expect(data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([data.readUInt32BE(16), data.readUInt32BE(20)]).toEqual([size, size]);
    const chunks: string[] = [];
    for (let offset = 8; offset < data.length;) {
      const end = offset + 8 + data.readUInt32BE(offset);
      const type = data.toString('ascii', offset + 4, offset + 8);
      chunks.push(type);
      expect(crc32(data.subarray(offset + 4, end))).toBe(data.readUInt32BE(end));
      if (type === 'IDAT') expect(inflateSync(data.subarray(offset + 8, end))).toHaveLength((4 * size + 1) * size);
      offset = end + 4;
    }
    expect(chunks).toEqual(['IHDR', 'IDAT', 'IEND']);
  }
  const { window, tray, alert } = loadIcons(dataDir);
  checkPng(window, 256);
  checkPng(tray, 32);
  checkPng(alert, 32);
  expect(tray.equals(alert)).toBe(false);
  const ico = readFileSync(join(dataDir, 'icon.ico'));
  expect(ico.subarray(0, 6).toString('hex')).toBe('000001000400');
  for (const [index, size] of [16, 32, 48, 256].entries()) {
    const entry = 6 + index * 16;
    expect(ico[entry] || 256).toBe(size);
    expect(ico[entry + 1] || 256).toBe(size);
    const offset = ico.readUInt32LE(entry + 12);
    checkPng(ico.subarray(offset, offset + ico.readUInt32LE(entry + 8)), size);
  }
});
