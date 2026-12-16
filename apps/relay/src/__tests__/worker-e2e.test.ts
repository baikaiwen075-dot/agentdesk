import { once } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDaemonServer, createWorkerClient } from '@agentdesk/daemon';
import { PROTOCOL_VERSION as version, ProjectSchema, RelayMessageSchema, type NodeDescriptor, type ProviderManifest } from '@agentdesk/shared';
import { hashToken, RELAY_CLOSE_CODES } from '@agentdesk/relay-protocol';
import { contributor, decision, mock } from '../../../../packages/core/src/__tests__/fixtures.js';
import { gitFixture, temporaryDirectory, write } from '../../../../packages/git-worktree/src/__tests__/git-fixture.js';
import { createRelayServer, type RelayOptions } from '../index.js';

const wait = { timeout: 20_000, interval: 40 };
const nodeId = 'oci-phoenix';
const auth = { daemonToken: 'control', workerTokenHash: hashToken('worker'), clientTokens: ['mobile'], port: 0 };
const node: NodeDescriptor = {
  id: nodeId, os: 'linux', arch: 'arm64', status: 'online', capabilities: [], lastHeartbeatAt: new Date().toISOString(),
};
const author: ProviderManifest = {
  ...mock, id: 'author', acp: { ...mock.acp, args: [fileURLToPath(new URL('./mock-worker.mjs', import.meta.url))] },
  configTargets: { ...mock.configTargets, mcpFormat: 'claude-json' },
};
const headless: ProviderManifest = {
  ...mock, id: 'batch', tier: 'L2', headless: { command: process.execPath, args: ['-e', [
    "const fs = require('node:fs')",
    "fs.writeFileSync('batch.txt', process.cwd())",
    "console.log(JSON.stringify({type:'result',usage:{input_tokens:3, output_tokens:8}}))",
  ].join(';')] },
};
const cloudAuth = { daemonToken: 'cloud', workerToken: 'win', clientTokens: ['phone'], port: 0 };

async function connect(url: string, token: string, id?: string) {
  const socket = new WebSocket(url + (id ? '/ws/daemon' : '/ws'));
  onTestFinished(() => socket.terminate());
  const frames: Record<string, any>[] = [];
  socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'auth', version, token, nodeId: id }));
  return { socket, frames, send: (frame: object) => socket.send(JSON.stringify({ version, ...frame })) };
}

async function hub(options: RelayOptions = auth) {
  const relay = await createRelayServer(options);
  onTestFinished(async () => { await relay.close(); });
  const url = (await relay.start()).replace('http:', 'ws:');
  const health = async () => (await relay.inject('/relay/health')).json();
  const api = async (method: 'POST' | 'GET' | 'PATCH' | 'DELETE', path: string, payload?: object, status = 200) => {
    const headers = { authorization: 'Bearer ' + options.clientTokens![0] };
    const response = await relay.inject({ method, url: '/api/v1' + path, headers, payload });
    expect(response.statusCode, response.body.slice(0, 512)).toBe(status);
    return response.body ? response.json() : undefined;
  };
  return { url, health, relay, api };
}

function taskWaiter(daemon: Awaited<ReturnType<typeof createDaemonServer>>) {
  const { store } = daemon;
  return async (id: string, status: string) => {
    await vi.waitUntil(() => {
      const task = store.requireTask(id);
      if (task.status === 'failed') throw new Error(JSON.stringify(store.listTaskEvents(id)));
      return task.status === status && (status !== 'reviewing' || daemon.orchestrator.canPromptTask(id));
    }, wait);
    return store.requireTask(id);
  };
}

async function setup() {
  const { url, health, api } = await hub();
  const dataDir = temporaryDirectory();
  const providers = [author, { ...author, id: 'reader' }, mock, contributor, headless, { ...headless, id: 'batch-two' }];
  const worker = await createWorkerClient({
    nodeId, providers, dataDir: temporaryDirectory(), relay: { url, token: 'worker' },
  });
  onTestFinished(() => worker.close());
  await vi.waitUntil(async () => (await health()).nodes[0]?.status === 'online', wait);
  const daemon = await createDaemonServer({
    port: 0, dataDir, providers, nodeId: 'local-win', relay: { url, token: 'control' },
    resolveSecret: key => key === 'FIXTURE' ? 'fixture-secret' : undefined,
  });
  onTestFinished(async () => { await daemon.close(); });
  const { store } = daemon;
  await vi.waitUntil(() => store.getNode(nodeId)?.status === 'online', wait);
  return { url, health, worker, daemon, api, store, dataDir, done: taskWaiter(daemon) };
}

describe('dual-node worker', () => {
  it('rejects invalid paths, mixed relay roles, unknown keys and remote plaintext', async () => {
    for (const path of ['C:\\repo', 'D:/Code/my-app', '/home/ubuntu/repo']) {
      expect(ProjectSchema.shape.cloudRepoPath.safeParse(path).success).toBe(true);
    }
    for (const path of ['', '  ', 'C:repo', '\\repo', 'D:\\repo\n', 'relative', '/project\0', '/path\r', '/path\n']) {
      expect(ProjectSchema.shape.cloudRepoPath.safeParse(path).success).toBe(false);
    }
    const frame = { type: 'worker_rpc_request', version, requestId: 'id', targetNodeId: nodeId, method: 'prepare_task' };
    expect(RelayMessageSchema.safeParse(frame).success).toBe(true);
    for (const extra of [{ token: 'x' }, { version: 'future' }, { targetNodeId: 'unknown' }]) {
      expect(RelayMessageSchema.safeParse({ ...frame, ...extra }).success).toBe(false);
    }
    await expect(createWorkerClient({ relay: { url: 'ws://remote.example', token: 'test' } })).rejects.toThrow(/wss:/);
  });

  it('isolates credentials, replacement, presence and offline RPC errors', async () => {
    await expect(createRelayServer({ ...auth, clientTokens: ['worker'] })).rejects.toThrow(/distinct/);
    await expect(createRelayServer({ ...auth, pairingCode: 'worker' })).rejects.toThrow(/distinct/);
    const { url, health } = await hub();
    for (const [token, id] of [['worker', 'local-win'], ['control', nodeId]] as const) {
      const bad = await connect(url, token, id);
      expect((await once(bad.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.UNAUTHORIZED);
    }
    const client = await connect(url, 'mobile');
    const worker = await connect(url, 'worker', nodeId);
    worker.send({ type: 'heartbeat', node });
    await vi.waitUntil(async () => (await health()).nodes.length === 1, wait);
    const primary = await connect(url, 'control', 'local-win');
    await vi.waitUntil(() => primary.frames.some(f => f.node?.id === nodeId), wait);
    const replaced = once(worker.socket, 'close');
    const next = await connect(url, 'worker', nodeId);
    expect((await replaced)[0]).toBe(RELAY_CLOSE_CODES.DAEMON_REPLACED);
    next.send({ type: 'heartbeat', node });
    await vi.waitUntil(() => primary.frames.filter(f => f.node?.status === 'online').length === 2, wait);
    expect(await health()).toMatchObject({ daemonConnected: true, workerConnected: true });
    next.socket.close();
    await vi.waitUntil(async () => !(await health()).workerConnected, wait);
    primary.send({ type: 'worker_rpc_request', requestId: 'r1', targetNodeId: nodeId, method: 'probe_providers' });
    await vi.waitUntil(() => primary.frames.some(f => f.requestId === 'r1'), wait);
    expect(primary.frames.at(-1)).toEqual({ type: 'worker_rpc_response', version, requestId: 'r1',
      response: { error: { code: -32001, message: 'Target worker node is offline' } } });
    expect(client.frames.at(-1)).toMatchObject({ type: 'node_heartbeat', node: { status: 'offline' } });
  });

  it('authenticates by configured role and keeps an in-flight phone request alive across Windows disconnect', async () => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('RELAY_PRIMARY_NODE_ID', 'unknown');
    await expect(createRelayServer(cloudAuth)).rejects.toThrow();
    vi.stubEnv('RELAY_PRIMARY_NODE_ID', 'oci-phoenix');
    const { url, health, api } = await hub(cloudAuth);
    for (const [token, id] of [['win', 'oci-phoenix'], ['cloud', 'local-win']] as const) {
      const bad = await connect(url, token, id);
      expect((await once(bad.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.UNAUTHORIZED);
    }
    const worker = await connect(url, 'win', 'local-win');
    worker.send({ type: 'heartbeat', node: { ...node, id: 'local-win', os: 'win32' } });
    await vi.waitUntil(async () => (await health()).nodes.length === 1, wait);
    const primary = await connect(url, 'cloud', 'oci-phoenix');
    await vi.waitUntil(() => primary.frames.some(f => f.node?.id === 'local-win'), wait);
    primary.send({ type: 'heartbeat', node });
    await vi.waitUntil(() => worker.frames.some(f => f.node?.id === 'oci-phoenix'), wait);
    const pending = api('GET', '/projects');
    const rpc = await vi.waitUntil(() => primary.frames.find(f => f.type === 'rpc_request'), wait);
    worker.socket.close();
    await vi.waitUntil(() => primary.frames.some(f => f.node?.status === 'offline'), wait);
    primary.send({ type: 'rpc_response', requestId: rpc.requestId, response: { result: { status: 200, body: [] } } });
    expect(await pending).toEqual([]);
    primary.send({ type: 'worker_rpc_request', requestId: 'offline', targetNodeId: 'local-win', method: 'probe_providers' });
    const reply = await vi.waitUntil(() => primary.frames.find(f => f.requestId === 'offline'), wait);
    expect(reply.response.error).toEqual({ code: -32001, message: 'Target worker node is offline' });
    primary.send({ type: 'worker_rpc_request', requestId: 'self', targetNodeId: 'oci-phoenix', method: 'probe_providers' });
    expect((await once(primary.socket, 'close'))[0]).toBe(RELAY_CLOSE_CODES.INVALID_FRAME);
    expect(await api('GET', '/projects', undefined, 503)).toMatchObject({ code: 'DAEMON_OFFLINE' });
  }, 30_000);

  it('runs Windows-only Git and artifact tasks from OCI, then keeps the phone and cloud tasks online without Windows', async () => {
    const { url, health, api } = await hub({ ...cloudAuth, primaryNodeId: 'oci-phoenix' });
    const dataDir = temporaryDirectory();
    const win = gitFixture();
    const marker = join(dataDir, 'available');
    const optional = { ...mock, id: 'optional', probe: { command: process.execPath,
      args: ['-e', "process.exit(require('node:fs').existsSync(process.argv[1]) ? 0 : 1)", marker] } };
    const daemon = await createDaemonServer({
      nodeId: 'oci-phoenix', relay: { url, token: 'cloud' }, providers: [mock, headless, optional], dataDir,
    });
    onTestFinished(async () => { await daemon.close(); });
    const done = taskWaiter(daemon);
    const phone = await connect(url, 'phone');
    const winDir = temporaryDirectory();
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('AGENTDESK_CLIENT_TOKEN', 'desktop-test');
    const winWorker = await createWorkerClient({
      nodeId: 'local-win', relay: { url, token: 'win' }, providers: [mock, headless], dataDir: winDir,
    });
    onTestFinished(() => winWorker.close());
    expect(process.env.AGENTDESK_CLIENT_TOKEN).toBeUndefined();
    await vi.waitUntil(() => daemon.store.getNode('local-win')?.status === 'online', wait);
    await vi.waitFor(async () => expect(await health()).toMatchObject({
      primaryNodeId: 'oci-phoenix', daemonConnected: true, workerConnected: true,
      nodes: [
        { id: 'local-win', os: 'win32', status: 'online', capabilities: expect.arrayContaining(['provider:mock']) },
        { id: 'oci-phoenix', os: 'linux', status: 'online', capabilities: expect.arrayContaining(['folder-artifacts', 'provider:batch']) },
      ],
    }), wait);
    expect((await api('GET', '/nodes')).filter((n: NodeDescriptor) => n.status === 'online')).toHaveLength(2);
    expect(daemon.store.getNode('oci-phoenix')?.capabilities).not.toContain('provider:optional');
    write(marker, 'ready');
    expect(await api('POST', '/providers/probe', { nodeId: 'oci-phoenix', providerId: 'optional' }))
      .toMatchObject({ optional: { available: true } });
    await vi.waitUntil(() => phone.frames.some(f => f.node?.id === 'oci-phoenix'
      && f.node.capabilities.includes('provider:optional') && f.node.capabilities.includes('provider:batch')), wait);
    expect(await api('POST', '/providers/probe', { nodeId: 'local-win', providerId: 'mock' }))
      .toMatchObject({ mock: { available: true } });

    const placeholder = join(dataDir, 'no-cloud-checkout');
    expect(await api('POST', '/projects/inspect-repo', { nodeId: 'local-win', repoPath: win.repoPath }))
      .toMatchObject({ isRepo: true, hasCommits: true });
    const git = await api('POST', '/projects', {
      name: 'Windows only', workspaceMode: 'git_worktree', repoPath: placeholder,
      defaultNodeId: 'local-win', cloudRepoPath: win.repoPath,
    }, 201);
    const payload = { projectId: git.id, title: '窗口组件修复', prompt: 'windows', providerId: mock.id };
    expect(await api('POST', '/tasks', { ...payload, nodeId: 'oci-phoenix' }, 400))
      .toMatchObject({ code: 'INVALID_INPUT', message: expect.stringMatching(/主控节点（oci-phoenix）.*local-win/) });
    const { id } = await api('POST', '/tasks', payload, 202);
    const approval = await vi.waitUntil(() => phone.frames.find(f => f.type === 'approval_request' && f.request.taskId === id), wait);
    expect(phone.frames.some(f => f.type === 'event_push' && f.event.taskId === id && f.event.text === 'clean checkout')).toBe(true);
    phone.send({ type: 'approval_decision', decision: decision(approval.request.id) });
    const task = await done(id, 'reviewing');
    expect(task.nodeId).toBe('local-win');
    expect(daemon.store.getApproval(approval.request.id)?.decidedVia).toBe('mobile');
    expect((await api('GET', '/tasks/' + id + '/diff')).patch).toContain('+written');
    expect(await api('POST', '/tasks/' + id + '/merge', { strategy: 'squash', cleanup: true }))
      .toMatchObject({ task: { status: 'completed' } });
    expect(readFileSync(join(win.repoPath, 'windows.txt'), 'utf8')).toBe('written\n');
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(existsSync(placeholder)).toBe(false);
    expect(daemon.store.searchMemories({ projectId: git.id, q: '窗口组件' })).toMatchObject([{ taskId: id }]);

    const folder = await api('POST', '/projects', {
      name: 'Reports', repoPath: join(dataDir, 'reports'), worktreeRoot: join(dataDir, 'wt'), workspaceMode: 'folder_artifacts',
    }, 201);
    const batch = { projectId: folder.id, title: '跨节点归档', prompt: 'batch', providerId: 'batch' };
    const remote = await api('POST', '/tasks', { ...batch, nodeId: 'local-win' }, 202);
    const synced = await done(remote.id, 'completed');
    expect(synced.worktreePath).toContain(folder.repoPath);
    expect(readFileSync(join(synced.worktreePath!, 'batch.txt'), 'utf8')).toContain(winDir);

    await winWorker.close();
    await vi.waitUntil(() => daemon.store.getNode('local-win')?.status === 'offline', wait);
    expect(await health()).toMatchObject({ daemonConnected: true, workerConnected: false, primaryNodeId: 'oci-phoenix',
      nodes: [{ id: 'local-win', status: 'offline' }, { id: 'oci-phoenix', status: 'online' }] });
    expect(await api('GET', '/projects')).toMatchObject([{ id: git.id }, { id: folder.id }]);
    expect(await api('GET', '/memories?projectId=' + folder.id + '&q=' + encodeURIComponent('跨节点归档')))
      .toMatchObject([{ taskId: remote.id, kind: 'artifact_summary', source: 'auto_task' }]);
    expect((await api('GET', '/tasks/' + remote.id + '/artifacts/content?path=batch.txt')).content).toContain(winDir);
    expect(await api('POST', '/tasks', payload, 409)).toMatchObject({ message: 'Target worker node is offline' });
    const local = await api('POST', '/tasks', { ...batch, title: '云端持续运行' }, 202);
    expect(await done(local.id, 'completed')).toMatchObject({ nodeId: 'oci-phoenix' });
    expect((await api('GET', '/tasks/' + local.id + '/artifacts/content?path=batch.txt')).content).toContain(folder.worktreeRoot);
    await vi.waitUntil(() => phone.frames.some(f => f.type === 'task_updated' && f.task.id === local.id && f.task.status === 'completed'), wait);
  }, 60_000);

  it('projects a portable pack, gates tools on Windows, syncs large outputs and indexes archived revisions', async () => {
    const { api, store, dataDir, health, url, worker, daemon, done } = await setup();
    const desktop = new WebSocket((await daemon.start()).replace('http:', 'ws:') + '/ws');
    onTestFinished(() => desktop.terminate());
    const events: Record<string, any>[] = [];
    desktop.on('message', raw => events.push(JSON.parse(raw.toString())));
    const mobile = await connect(url, 'mobile');
    expect(await health()).toMatchObject({ daemonConnected: true, workerConnected: true,
      nodes: [{ id: 'local-win', status: 'online' }, { id: nodeId, status: 'online' }] });
    expect((await api('GET', '/nodes')).filter((n: NodeDescriptor) => n.status === 'online')).toHaveLength(2);
    expect(store.getNode(nodeId)?.capabilities).toContain('provider:author');
    expect(await api('POST', '/providers/probe', { nodeId, providerId: 'author' })).toMatchObject({ author: { available: true } });
    const asset = (path: string, value: object | string) =>
      write(join(dataDir, 'assets', path), typeof value === 'string' ? value : JSON.stringify(value));
    asset('rules/portable.md', 'portable rule');
    asset('skills/demo/SKILL.md', '# demo');
    asset('skills/demo/doc/info.txt', 'portable text');
    asset('skills/demo/.env', 'private');
    asset('skills/demo/too-big.txt', 'x'.repeat(256 * 1024));
    asset('mcps/sample.json', { id: 'sample', transport: 'stdio', command: 'node', env: { KEY: '$' + '{secret:FIXTURE}' } });
    asset('profiles/writer.json', { id: 'writer', name: 'writer', skillIds: ['demo'], ruleIds: ['portable'],
      mcpServerIds: ['sample'], permissionPolicy: { low: 'allow', medium: 'ask', high: 'deny' } });
    const { id: projectId } = await api('POST', '/projects', {
      name: 'drafts', repoPath: join(dataDir, 'source'), worktreeRoot: join(dataDir, 'wt'), defaultNodeId: nodeId,
      workspaceMode: 'folder_artifacts',
    }, 201);
    const payload = { projectId, title: '凤凰节点协同', prompt: 'draft', providerId: 'author', roleProfileId: 'writer', autoReviewProviderId: 'reader' };
    await api('POST', '/tasks', { ...payload, providerId: contributor.id }, 403);
    const { id } = await api('POST', '/tasks', payload, 202);
    await vi.waitUntil(() => mobile.frames.some(f => f.type === 'approval_request'), wait);
    expect(events.some(f => f.type === 'event_push' && f.event.text === 'portable assets ready')).toBe(true);
    const approval = store.listApprovals(id, 'pending')[0]!;
    expect(approval.request.targetPath).toBe('draft.md');
    mobile.send({ type: 'approval_decision', decision: decision(approval.request.id) });
    const task = await done(id, 'reviewing');
    expect(task.reviewSummary, JSON.stringify(store.listTaskEvents(id))).toContain('PASS');
    expect(store.getApproval(approval.request.id)?.decidedVia).toBe('mobile');
    expect(store.listApprovals(id)).toContainEqual(expect.objectContaining({
      request: expect.objectContaining({ risk: 'high', targetPath: '../outside.txt' }),
      decision: expect.objectContaining({ decision: 'deny', decidedBy: 'policy:deny' }),
    }));
    expect(statSync(join(task.worktreePath!, 'large.bin')).size).toBe(5 * 1024 * 1024);
    expect(existsSync(join(task.worktreePath!, '.env'))).toBe(false);
    expect(await api('GET', '/tasks/' + id)).toMatchObject({ nodeId, canPrompt: true, canOpenTerminal: false });
    await api('GET', '/tasks/' + id + '/terminal', undefined, 409);
    const preview = () => api('GET', '/tasks/' + id + '/artifacts/content?path=draft.md');
    expect((await preview()).content).toBe('远端初稿');
    await api('POST', '/tasks/' + id + '/prompt', { prompt: 'revise' }, 202);
    const revised = await done(id, 'reviewing');
    expect(existsSync(join(revised.worktreePath!, 'large.bin'))).toBe(false);
    await api('POST', '/tasks/' + id + '/merge', { strategy: 'squash' });
    expect((await preview()).content).toContain('已修订');
    expect(store.requireTask(id).worktreePath).toContain('outputs');
    expect(store.searchMemories({ projectId, q: '凤凰节点协同' }).some(m => m.taskId === id)).toBe(true);
    await worker.close();
    await vi.waitUntil(() => events.some(f => f.type === 'node_heartbeat' && f.node.id === nodeId && f.node.status === 'offline'), wait);
    expect(store.getNode(nodeId)?.status).toBe('offline');
  }, 60_000);

  it('inspects, verifies, revises and merges exclusively in the cloud checkout', async () => {
    const local = gitFixture(), cloud = gitFixture();
    const { api, store, done } = await setup();
    const { id: projectId } = store.createProject({ name: 'git', repoPath: local.repoPath, worktreeRoot: local.worktreeRoot });
    const payload = { projectId, nodeId, prompt: 'cloud', title: 'Remote Git', providerId: mock.id, writeScope: ['cloud.txt', 'second.txt'],
      verifyCommand: [process.execPath, '-e', "require('fs').accessSync('cloud.txt')"] };
    expect((await api('POST', '/tasks', payload, 400)).message).toContain('cloudRepoPath');
    const cloudRepoPath = decodeURIComponent(pathToFileURL(cloud.repoPath).pathname);
    expect(await api('POST', '/projects/inspect-repo', { nodeId, repoPath: cloudRepoPath })).toMatchObject({ isRepo: true, hasCommits: true });
    await api('PATCH', '/projects/' + projectId, { cloudRepoPath });
    const { id } = await api('POST', '/tasks', payload, 202);
    const task = await done(id, 'reviewing');
    expect(task.verificationStatus).toBe('passed');
    expect((await api('GET', '/tasks/' + id + '/diff')).patch).toContain('+written');
    expect(store.listApprovals(id)[0]?.decision?.decidedBy).toBe('policy:auto');
    await api('POST', '/tasks/' + id + '/prompt', { prompt: 'second' }, 202);
    await done(id, 'reviewing');
    await api('POST', '/tasks/' + id + '/merge', { strategy: 'squash', cleanup: true });
    expect(readFileSync(join(cloud.repoPath, 'second.txt'), 'utf8')).toContain('written');
    expect(existsSync(join(local.repoPath, 'cloud.txt'))).toBe(false);
    expect(existsSync(task.worktreePath!)).toBe(false);
    await api('PATCH', '/projects/' + projectId, { cloudRepoPath: null, defaultNodeId: null });
    expect(store.requireProject(projectId).cloudRepoPath).toBeUndefined();
  }, 60_000);

  it('routes schedules, a mixed-node artifact plan and a headless race, then invalidates presence on control disconnect', async () => {
    const { api, store, url, health, dataDir, done } = await setup();
    const { id: projectId } = await api('POST', '/projects', { name: 'batch', repoPath: join(dataDir, 'project'),
      worktreeRoot: join(dataDir, 'wt'), workspaceMode: 'folder_artifacts' }, 201);
    const payload = { projectId, nodeId, prompt: 'batch', providerId: 'batch',
      verifyCommand: [process.execPath, '-e', "if(require('fs').readFileSync('batch.txt','utf8')!==process.cwd())process.exit(1)"] };
    const scheduled = await api('POST', '/schedules', { ...payload, kind: 'task', name: 'Scheduled', cronExpr: '0 7 * * *' }, 201);
    expect(store.requireSchedule(scheduled.id).nodeId).toBe(nodeId);
    const { lastTaskId } = await api('POST', '/schedules/' + scheduled.id + '/run', {}, 202);
    expect(await done(lastTaskId, 'completed')).toMatchObject({ nodeId, verificationStatus: 'passed' });
    expect(store.listUsageRecords({ taskId: lastTaskId })).toMatchObject([{ source: 'headless', usage: { inputTokens: 3 } }]);
    const plan = await api('POST', '/plans', { projectId, objective: 'route', subtasks: [
      { id: 'one', title: 'one', prompt: 'batch', nodeId: 'local-win', writeScope: ['batch.txt'] },
      { id: 'two', title: 'two', prompt: 'batch', dependsOn: ['one'], writeScope: ['batch.txt'] },
    ] }, 201);
    const dispatched = await api('POST', '/plans/' + plan.id + '/dispatch', { nodeId, defaultProviderId: 'batch' }, 202);
    const [first, second] = dispatched.tasks;
    expect(first.nodeId).toBe('local-win');
    expect((await done(second.id, 'completed')).nodeId).toBe(nodeId);
    const race = await api('POST', '/races', {
      nodeId, projectId, providerIds: ['batch', 'batch-two'], title: 'Race', prompt: 'go',
    }, 202);
    for (const task of race.tasks) expect((await done(task.id, 'reviewing')).nodeId).toBe(nodeId);
    const winnerTaskId = race.tasks[0].id;
    await api('POST', '/races/' + race.raceId + '/adopt', { winnerTaskId, strategy: 'squash' });
    expect(store.getTask(race.tasks[1].id)).toBeUndefined();
    await connect(url, 'control', 'local-win');
    await vi.waitUntil(() => store.getNode(nodeId)?.status === 'offline', wait);
    expect((await health()).workerConnected).toBe(true);
  }, 45_000);

  it('cancels a live remote process and releases the workspace', async () => {
    const { api, store, dataDir } = await setup();
    const { id: projectId } = await api('POST', '/projects', { name: 'hold', repoPath: join(dataDir, 'project'),
      worktreeRoot: join(dataDir, 'wt'), workspaceMode: 'folder_artifacts' }, 201);
    const { id } = await api('POST', '/tasks', { projectId, nodeId, title: 'hold', prompt: 'hold', providerId: 'author' }, 202);
    const output = () => store.listTaskEvents(id).map(e => e.event.kind === 'message' ? e.event.text : '').join('');
    await vi.waitUntil(() => output().startsWith('pid='), wait);
    const pid = Number(output().slice(4));
    expect((await api('POST', '/tasks/' + id + '/cancel', {})).status).toBe('cancelled');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), wait);
  }, 30_000);
});
