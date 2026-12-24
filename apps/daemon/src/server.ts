import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import staticFiles from '@fastify/static';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { loadProviderManifests, probeAllProviders } from '@agentdesk/acp-runtime';
import { loadAssetLibrary, SecretStore, writePrivateFile, type AssetLibrary } from '@agentdesk/config-compiler';
import { generateAccessToken, hashToken, MAX_RELAY_FRAME_BYTES, RELAY_CLOSE_CODES, verifyTokenHash } from '@agentdesk/relay-protocol';
import { AgentDeskOrchestrator, AgentDeskStore, type OrchestratorOptions } from '@agentdesk/core';
import {
  DAEMON_CREDENTIAL, DEFAULT_DAEMON_PORT, NodeDescriptorSchema, NodeIdSchema, peerNodeId, PermissionDecisionSchema, PROTOCOL_VERSION, RelayAuthSchema,
  type NodeDescriptor, type ProviderManifest,
} from '@agentdesk/shared';
import { errorResponse, registerApi } from './api.js';
import { DirectWorkerHost } from './worker-host.js';
import { RelayBridge, relayConfig, relayFromEnv, type RelayBridgeOptions } from './relay-bridge.js';

export interface DaemonOptions extends Omit<OrchestratorOptions, 'providers' | 'store' | 'library'> {
  host?: string;
  authToken?: string;
  authTokenHash?: string;
  clientTokens?: readonly string[];
  clientTokenHashes?: readonly string[];
  workerToken?: string;
  workerTokenHash?: string;
  pairingCode?: string;
  publicAccess?: boolean;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  store?: AgentDeskStore;
  providers?: readonly ProviderManifest[];
  providersDir?: string;
  assetsDir?: string;
  webDistDir?: string;
  heartbeatMs?: number;
  allowedOrigins?: readonly string[];
  relay?: RelayBridgeOptions;
}

const approval = z.object({
  type: z.literal('approval_decision'), version: z.literal(PROTOCOL_VERSION).optional(),
  decision: PermissionDecisionSchema, decidedVia: z.enum(['desktop', 'mobile', 'api']).default('desktop'),
}).strict();
const reserved = (url: string) => /^\/(?:api|ws|relay)(?:[/?]|$)/i.test(url);
const authFrame = RelayAuthSchema.omit({ nodeId: true }).partial({ version: true });
const bearer = (header?: string) => /^Bearer +([^\s,]+)$/i.exec(header ?? '')?.[1];

function takeSecrets(dataDir: string) {
  const store = new SecretStore();
  const managed = new Map<string, string>();
  const secretsPath = join(dataDir, 'managed-secrets.json');
  const normalize = (name: string) => process.platform === 'win32' ? name.toUpperCase() : name;
  try {
    const raw = JSON.parse(readFileSync(secretsPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v.trim()) {
          const key = normalize(k);
          managed.set(key, v);
          store.set(key, v);
        }
      }
    }
  } catch { /* No managed secrets persisted yet. */ }
  for (const [key, value] of Object.entries(process.env)) {
    if (!DAEMON_CREDENTIAL.test(key)) continue;
    if (/^AGENTDESK_SECRET_/i.test(key) && value !== undefined) {
      store.set(normalize(key.slice('AGENTDESK_SECRET_'.length)), value);
    }
    delete process.env[key];
  }
  const get = (name: string) => store.get(normalize(name));
  const set = (name: string, value: string) => {
    const key = normalize(name);
    managed.set(key, value);
    store.set(key, value);
    writePrivateFile(secretsPath, JSON.stringify(Object.fromEntries(managed), null, 2) + '\n');
  };
  return { get, set };
}

const list = (value?: string) => value?.split(',').map(item => item.trim()).filter(Boolean) ?? [];
const pairBody = z.object({ pairingCode: z.string().min(1).max(256), label: z.string().max(128).optional() }).strict();

function credential(value: string, name: string, hashed = false) {
  if (hashed ? !/^[a-f0-9]{64}$/i.test(value) : !/^[\x21-\x7e]+$/.test(value) || value.includes(',')) {
    throw new Error('Invalid daemon ' + name);
  }
  return hashed ? value.toLowerCase() : hashToken(value);
}

function assetSignature(root: string) {
  const snapshot: unknown[] = [];
  const inspect = (path: string) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    snapshot.push([path, stat?.mtimeMs, stat?.size, stat?.ino]);
    return stat;
  };
  for (const group of ['', 'rules', 'skills', 'mcps', 'profiles']) {
    const dir = join(root, group);
    if (!inspect(dir)?.isDirectory()) continue;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (group === '') snapshot.push(name);
      else if (inspect(path)?.isDirectory() && group === 'skills') inspect(join(path, 'SKILL.md'));
    }
  }
  return JSON.stringify(snapshot);
}

function defaultPoolTtl() {
  const value = process.env.AGENTDESK_WARM_POOL_TTL_MS?.trim();
  const ms = value && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(ms) && ms <= 2_147_483_647 ? ms : 5 * 60_000;
}

export async function createDaemonServer(options: DaemonOptions = {}) {
  const {
    relay = relayFromEnv(), authToken = process.env.AGENTDESK_DAEMON_AUTH_TOKEN,
    authTokenHash = process.env.AGENTDESK_DAEMON_AUTH_TOKEN_HASH,
    clientTokens = list(process.env.AGENTDESK_CLIENT_TOKENS),
    clientTokenHashes = list(process.env.AGENTDESK_CLIENT_TOKEN_HASHES),
    workerToken = process.env.AGENTDESK_WORKER_TOKEN, workerTokenHash = process.env.AGENTDESK_WORKER_TOKEN_HASH,
    pairingCode = process.env.AGENTDESK_PAIRING_CODE, publicAccess, ...localOptions
  } = options;
  const host = options.host === '[::1]' ? '::1' : options.host ?? '127.0.0.1';
  if (relay && (workerToken !== undefined || workerTokenHash !== undefined)) {
    throw new Error('Cannot enable both outbound relay bridge and direct worker ingress');
  }
  const clientDigests = new Set([
    ...clientTokens.map(token => credential(token, 'clientTokens')),
    ...clientTokenHashes.map(hash => credential(hash, 'clientTokenHashes', true)),
  ]);
  if (authToken !== undefined) clientDigests.add(credential(authToken, 'authToken'));
  if (authTokenHash !== undefined) clientDigests.add(credential(authTokenHash, 'authTokenHash', true));
  const workerPlain = workerToken === undefined ? undefined : credential(workerToken, 'workerToken');
  const workerDigest = workerTokenHash === undefined ? workerPlain : credential(workerTokenHash, 'workerTokenHash', true);
  let pairingDigest = pairingCode === undefined ? undefined : credential(pairingCode, 'pairingCode');
  if ((workerDigest && (clientDigests.has(workerDigest) || workerDigest === pairingDigest))
      || (pairingDigest && clientDigests.has(pairingDigest))) {
    throw new Error('Use distinct credentials for clients, worker and pairing');
  }
  const publicAccessEnv = ['1', 'true'].includes(process.env.AGENTDESK_PUBLIC_ACCESS ?? '');
  const directCloud = Boolean(workerDigest || publicAccess || publicAccessEnv || clientTokens.length || clientTokenHashes.length);
  const requiresAuth = Boolean(clientDigests.size || pairingDigest);
  if (!requiresAuth) {
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      throw new Error('Non-loopback daemon requires AGENTDESK_DAEMON_AUTH_TOKEN or authTokenHash');
    }
    if (directCloud) throw new Error('Direct cloud requires client tokens or a pairing code');
  }
  const tunnel = relay && relayConfig(relay);
  const port = z.number().int().min(0).max(65535).parse(options.port ?? DEFAULT_DAEMON_PORT);
  const nodeId = NodeIdSchema.parse(options.nodeId ?? process.env.AGENTDESK_NODE_ID
    ?? (tunnel || process.platform === 'win32' ? 'local-win' : 'oci-phoenix'));
  const dataDir = resolve(options.dataDir ?? join(homedir(), '.agentdesk'));
  const secrets = takeSecrets(dataDir);
  const resolveSecret = (name: string) => secrets.get(name) ?? options.resolveSecret?.(name);
  const assetsDir = resolve(options.assetsDir ?? join(dataDir, 'assets'));
  let cached: { signature: string; library: AssetLibrary } | undefined;
  const invalidateAssets = () => { cached = undefined; };
  const getAssetLibrary = () => {
    const signature = assetSignature(assetsDir);
    if (cached?.signature !== signature) cached = { signature, library: loadAssetLibrary({ globalDir: assetsDir }) };
    return cached.library;
  };
  const providers = options.providers ?? await loadProviderManifests(options.providersDir
    ?? fileURLToPath(new URL('../../../providers/', import.meta.url)));
  const store = options.store ?? new AgentDeskStore(options.dbPath ?? join(dataDir, 'agentdesk.db'));
  const orchestrator = new AgentDeskOrchestrator({
    ...localOptions, store, providers, nodeId, runtimeDir: options.runtimeDir ?? join(dataDir, 'runtime'),
    resolveSecret,
    library: getAssetLibrary,
    warmPoolTtlMs: options.warmPoolTtlMs ?? defaultPoolTtl(),
    warmPoolMaxSize: options.warmPoolMaxSize ?? 3,
  });

  const app = Fastify();
  // Relay HTTP calls use app.inject. Give that local hop its own ephemeral credential,
  // so a hash-only daemon never needs the plaintext listener token.
  const bridgeToken = tunnel && requiresAuth ? generateAccessToken() : undefined;
  const bridgeDigest = bridgeToken && hashToken(bridgeToken);
  const validClient = (token?: string) => !!token && (
    [...clientDigests].some(hash => verifyTokenHash(token, hash)) || (bridgeDigest && verifyTokenHash(token, bridgeDigest))
  );
  for (const node of store.listNodes()) {
    if (node.id !== nodeId && node.status !== 'offline') store.upsertNode({ ...node, status: 'offline' });
  }
  const bridge = tunnel && new RelayBridge(tunnel, app, orchestrator, bridgeToken, broadcast, nodeId);
  if (bridge) orchestrator.setRemoteWorker(bridge);
  const workerHost = workerDigest ? new DirectWorkerHost({
    peerNodeId: peerNodeId(nodeId), workerDigest, orchestrator, getCurrentNode: () => currentNode, broadcast,
  }) : undefined;
  if (workerHost) orchestrator.setRemoteWorker(workerHost);
  app.setErrorHandler((error, _request, reply) => {
    const { status, ...body } = errorResponse(error);
    return reply.code(status).send(body);
  });
  // Local control routes can execute project commands. Apply the same origin check to HTTP and WS upgrades.
  app.addHook('onRequest', async (request, reply) => {
    if (reserved(request.url)) reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    const { origin, host: authority } = request.headers;
    const validHost = directCloud || !authority || [host, 'localhost', '127.0.0.1', '[::1]', request.socket.localAddress].includes(request.hostname);
    const validOrigin = !origin || origin === 'http://' + authority || origin === 'https://' + authority
      || options.allowedOrigins?.includes(origin);
    if (!validHost || !validOrigin) return reply.code(403).send({ code: 'FORBIDDEN', message: 'Host or origin rejected' });
    if (directCloud) {
      const wss = authority && /^[a-z0-9.:[\]-]+$/i.test(authority) ? ' wss://' + authority : '';
      reply.header('Content-Security-Policy', "default-src 'self'; connect-src 'self'" + wss
        + "; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
    }
    const preflight = request.method === 'OPTIONS' && origin && request.headers['access-control-request-method'];
    if (requiresAuth && !preflight && (request.routeOptions.url?.startsWith('/api/v1/') || request.url.startsWith('/api/v1/'))) {
      const token = bearer(request.headers.authorization);
      if (!validClient(token)) {
        return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ code: 'UNAUTHORIZED', message: 'Unauthorized' });
      }
    }
  });
  await app.register(cors, {
    origin: [...(options.allowedOrigins ?? [])], methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    exposedHeaders: ['X-Has-More'],
  });
  await app.register(websocket, { options: { maxPayload: MAX_RELAY_FRAME_BYTES } });
  app.websocketServer.on('headers', headers => { headers.push('Cache-Control: no-store'); });
  const waiting = new WeakSet<WebSocket>();
  const watchdog = setInterval(() => {
    for (const socket of app.websocketServer.clients) {
      if (waiting.has(socket)) socket.terminate();
      else if (socket.readyState === socket.OPEN) {
        waiting.add(socket);
        socket.once('pong', () => waiting.delete(socket));
        socket.ping();
      }
    }
  }, 25_000).unref();

  const authorized = new WeakSet<WebSocket>();
  function broadcast(message: unknown) {
    const data = JSON.stringify(message);
    for (const socket of app.websocketServer.clients) {
      if (socket.readyState !== socket.OPEN || !authorized.has(socket)) continue;
      if (socket.bufferedAmount > 4 * 1024 * 1024) socket.close(1013, 'Client too slow');
      else socket.send(data);
    }
  }

  const failureLimit = 5;
  let failures = 0;
  let currentNode: NodeDescriptor;
  let closing = false;
  const availableProviders = new Set<string>();
  const latestProbe = new Map<string, symbol>();
  async function probeLocal(selected: readonly ProviderManifest[]) {
    // A slow startup probe must not overwrite a newer manual probe of one provider.
    const probe = Symbol();
    for (const provider of selected) latestProbe.set(provider.id, probe);
    const results = await probeAllProviders(selected);
    if (!closing) {
      for (const [id, result] of Object.entries(results)) {
        if (latestProbe.get(id) !== probe) continue;
        if (result.available) availableProviders.add(id);
        else availableProviders.delete(id);
      }
      heartbeat('online');
    }
    return results;
  }

  function heartbeat(status: 'online' | 'offline') {
    const node = NodeDescriptorSchema.parse({
      id: nodeId, os: nodeId === 'local-win' ? 'win32' : 'linux', arch: process.arch,
      capabilities: ['git-worktree', 'folder-artifacts', 'acp', 'headless', ...[...availableProviders].sort().map(id => 'provider:' + id)],
      status, lastHeartbeatAt: new Date().toISOString(),
    });
    try {
      currentNode = store.upsertNode(node);
      failures = 0;
    } catch (error) {
      // Retry only on the next interval. A synchronous retry loop would block the API.
      failures = Math.min(failureLimit, failures + 1);
      currentNode = { ...node, status: 'degraded' };
      console.warn('SQLite heartbeat failed', failures, error instanceof Error ? error.message : 'Database error');
    }
    try {
      broadcast({ type: 'node_heartbeat', version: PROTOCOL_VERSION, node: currentNode });
      if (status === 'online') {
        bridge?.heartbeat(currentNode);
        workerHost?.notifyPrimaryHeartbeat(currentNode);
      }
    } catch (error) {
      console.warn('Heartbeat broadcast failed', error instanceof Error ? error.message : 'Transport error');
    }
  }

  const unsubscribe = orchestrator.subscribe(broadcast);
  let timer: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    heartbeat('online');
    timer = setInterval(() => heartbeat('online'), options.heartbeatMs ?? 15_000);
    timer.unref();
    setImmediate(() => {
      if (!closing) void probeLocal(providers).catch(() => console.warn('Startup provider probe failed'));
    }).unref();
  });
  // Stop pending agents before Fastify waits for in-flight planner and review requests.
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(timer);
    clearInterval(watchdog);
    workerHost?.close();
    for (const socket of app.websocketServer.clients) socket.terminate();
    unsubscribe();
    try { await orchestrator.close(); }
    finally { bridge?.close(); }
  });
  app.addHook('onClose', async () => {
    try { heartbeat('offline'); }
    finally { if (!options.store) store.close(); }
  });

  function attach(socket: WebSocket) {
    authorized.add(socket);
    socket.send(JSON.stringify({ type: 'node_heartbeat', version: PROTOCOL_VERSION, node: currentNode }));
    for (const node of store.listNodes()) {
      if (node.id !== nodeId) socket.send(JSON.stringify({ type: 'node_heartbeat', version: PROTOCOL_VERSION, node }));
    }
    socket.on('message', (data, binary) => {
      if (binary || !Buffer.isBuffer(data) || data.length > 64 * 1024) {
        return socket.close(RELAY_CLOSE_CODES.INVALID_FRAME, 'Invalid client frame');
      }
      if (socket.readyState !== socket.OPEN) return;
      try {
        const frame = approval.parse(JSON.parse(data.toString('utf8')));
        orchestrator.decideApproval(frame.decision, frame.decidedVia);
      } catch (error) {
        const detail = error instanceof SyntaxError ? { status: 400, code: 'INVALID_INPUT' } : errorResponse(error);
        socket.send(JSON.stringify({ type: 'error', version: PROTOCOL_VERSION, ...detail }));
      }
    });
  }

  app.get('/ws', { websocket: true }, (socket, request) => {
    if (!requiresAuth) return attach(socket);
    const reject = () => socket.close(RELAY_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
    const header = request.headers.authorization;
    if (header !== undefined) {
      const token = bearer(header);
      return validClient(token) ? attach(socket) : reject();
    }
    // Browser clients cannot set upgrade headers. No heartbeat, broadcasts or approvals before authentication.
    const deadline = setTimeout(reject, 3000).unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.once('message', (data, binary) => {
      clearTimeout(deadline);
      if (binary || !Buffer.isBuffer(data) || data.length > 4096 || socket.readyState !== socket.OPEN) return reject();
      try {
        const frame = authFrame.parse(JSON.parse(data.toString('utf8')));
        if (validClient(frame.token)) return attach(socket);
      } catch { /* Malformed and invalid credentials have the same response. */ }
      reject();
    });
  });

  const canDispatch = () => failures < failureLimit;
  if (workerHost) {
    for (const path of ['/ws/worker', '/ws/daemon']) {
      app.get(path, { websocket: true }, socket => workerHost.attach(socket));
    }
  }
  if (directCloud) {
    app.get('/relay/health', async () => ({
      ok: canDispatch(), version: PROTOCOL_VERSION, primaryNodeId: nodeId, daemonConnected: true,
      workerConnected: workerHost?.isWorkerConnected() ?? false, directMode: true,
      nodes: store.listNodes().sort((a, b) => a.id.localeCompare(b.id)),
    }));
  }
  if (directCloud || pairingDigest) {
    let attempts = 0;
    let resetAt = 0;
    app.post('/relay/pair', { bodyLimit: 2048 }, async (request, reply) => {
      const now = Date.now();
      if (now >= resetAt) {
        attempts = 0;
        resetAt = now + 60_000;
      }
      if (++attempts > 5) return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Try again later' });
      const body = pairBody.safeParse(request.body);
      if (!pairingDigest || !body.success || !verifyTokenHash(body.data.pairingCode, pairingDigest)) {
        return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Invalid or missing credentials' });
      }
      pairingDigest = undefined;
      const token = generateAccessToken();
      clientDigests.add(hashToken(token));
      return { token };
    });
  }

  await app.register(async (api) => registerApi(api, {
    orchestrator, providers, probeLocal, nodeId, assetsDir, getAssetLibrary, invalidateAssets,
    resolveSecret, setManagedSecret: secrets.set,
    currentNode: () => currentNode, canDispatch,
    onResourceInvalidated: resource => {
      const frame = { type: 'resource_invalidated', version: PROTOCOL_VERSION, resource } as const;
      broadcast(frame);
      bridge?.send(frame);
    },
    onProgress: operation => {
      const frame = { type: 'operation_updated', version: PROTOCOL_VERSION, operation } as const;
      broadcast(frame);
      bridge?.send(frame);
    },
  }), { prefix: '/api/v1' });
  const web = options.webDistDir && resolve(options.webDistDir);
  if (web && statSync(web, { throwIfNoEntry: false })?.isDirectory()) {
    await app.register(staticFiles, {
      root: web, dotfiles: 'deny', allowedPath: (_path, _root, request) => !reserved(request.url),
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !reserved(req.url) && statSync(join(web, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ code: 'NOT_FOUND', message: 'Route not found' });
    });
  }
  const services = { store, orchestrator, start: () => app.listen({ host, port }) };
  const server: Omit<typeof app, 'then'> & typeof services = Object.assign(app, services);
  await server.ready();
  return server;
}
