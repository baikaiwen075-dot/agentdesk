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
import { generateAccessToken, hashToken, RELAY_CLOSE_CODES, verifyTokenHash } from '@agentdesk/relay-protocol';
import { AgentDeskOrchestrator, AgentDeskStore, type OrchestratorOptions } from '@agentdesk/core';
import {
  DAEMON_CREDENTIAL, DEFAULT_DAEMON_PORT, NodeDescriptorSchema, NodeIdSchema, PermissionDecisionSchema, PROTOCOL_VERSION, RelayAuthSchema,
  type NodeDescriptor, type ProviderManifest,
} from '@agentdesk/shared';
import { errorResponse, registerApi } from './api.js';
import { RelayBridge, relayConfig, relayFromEnv, type RelayBridgeOptions } from './relay-bridge.js';

export interface DaemonOptions extends Omit<OrchestratorOptions, 'providers' | 'store' | 'library'> {
  host?: string;
  authToken?: string;
  authTokenHash?: string;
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
const reserved = (url: string) => /^\/(?:api|ws)(?:[/?]|$)/i.test(url);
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

function daemonDigest(host: string, token?: string, hash?: string) {
  if (hash !== undefined) {
    if (!/^[a-f0-9]{64}$/i.test(hash)) throw new Error('Invalid daemon authTokenHash');
    return hash;
  }
  if (token !== undefined) {
    if (!/^[\x21-\x7e]+$/.test(token) || token.includes(',')) throw new Error('Invalid daemon authToken');
    return hashToken(token);
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('Non-loopback daemon requires AGENTDESK_DAEMON_AUTH_TOKEN or authTokenHash');
  }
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
  const { relay = relayFromEnv(), authToken = process.env.AGENTDESK_DAEMON_AUTH_TOKEN, authTokenHash, ...localOptions } = options;
  const host = options.host === '[::1]' ? '::1' : options.host ?? '127.0.0.1';
  const digest = daemonDigest(host, authToken, authTokenHash);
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
  const bridgeToken = tunnel && digest ? generateAccessToken() : undefined;
  const bridgeDigest = bridgeToken && hashToken(bridgeToken);
  for (const node of store.listNodes()) {
    if (node.id !== nodeId && node.status !== 'offline') store.upsertNode({ ...node, status: 'offline' });
  }
  const bridge = tunnel && new RelayBridge(tunnel, app, orchestrator, bridgeToken, broadcast, nodeId);
  if (bridge) orchestrator.setRemoteWorker(bridge);
  app.setErrorHandler((error, _request, reply) => {
    const { status, ...body } = errorResponse(error);
    return reply.code(status).send(body);
  });
  // Local control routes can execute project commands. Apply the same origin check to HTTP and WS upgrades.
  app.addHook('onRequest', async (request, reply) => {
    if (reserved(request.url)) reply.header('Cache-Control', 'no-store');
    const { origin, host: authority } = request.headers;
    const validHost = !authority || [host, 'localhost', '127.0.0.1', '[::1]', request.socket.localAddress].includes(request.hostname);
    const validOrigin = !origin || origin === 'http://' + authority || origin === 'https://' + authority
      || options.allowedOrigins?.includes(origin);
    if (!validHost || !validOrigin) return reply.code(403).send({ code: 'FORBIDDEN', message: 'Host or origin rejected' });
    const preflight = request.method === 'OPTIONS' && origin && request.headers['access-control-request-method'];
    if (digest && !preflight && (request.routeOptions.url?.startsWith('/api/v1/') || request.url.startsWith('/api/v1/'))) {
      const token = bearer(request.headers.authorization);
      if (!token || !(verifyTokenHash(token, digest) || (bridgeDigest && verifyTokenHash(token, bridgeDigest)))) {
        return reply.header('WWW-Authenticate', 'Bearer').code(401).send({ code: 'UNAUTHORIZED', message: 'Unauthorized' });
      }
    }
  });
  await app.register(cors, {
    origin: [...(options.allowedOrigins ?? [])], methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    exposedHeaders: ['X-Has-More'],
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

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
      if (status === 'online') bridge?.heartbeat(currentNode);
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
    socket.on('message', (data) => {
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
    if (!digest) return attach(socket);
    const reject = () => socket.close(RELAY_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
    const header = request.headers.authorization;
    if (header !== undefined) {
      const token = bearer(header);
      return token && verifyTokenHash(token, digest) ? attach(socket) : reject();
    }
    // Browser clients cannot set upgrade headers. No heartbeat, broadcasts or approvals before authentication.
    const deadline = setTimeout(reject, 3000);
    socket.once('close', () => clearTimeout(deadline));
    socket.once('message', (data, binary) => {
      clearTimeout(deadline);
      if (binary || socket.readyState !== socket.OPEN) return reject();
      try {
        const frame = authFrame.parse(JSON.parse(data.toString('utf8')));
        if (verifyTokenHash(frame.token, digest)) return attach(socket);
      } catch { /* Malformed and invalid credentials have the same response. */ }
      reject();
    });
  });

  await app.register(async (api) => registerApi(api, {
    orchestrator, providers, probeLocal, nodeId, assetsDir, getAssetLibrary, invalidateAssets,
    resolveSecret, setManagedSecret: secrets.set,
    currentNode: () => currentNode, canDispatch: () => failures < failureLimit,
    onProgress: operation => {
      const frame = { type: 'operation_updated', version: PROTOCOL_VERSION, operation } as const;
      broadcast(frame);
      bridge?.send(frame);
    },
  }), { prefix: '/api/v1' });
  const web = options.webDistDir && resolve(options.webDistDir);
  if (web && statSync(web, { throwIfNoEntry: false })?.isDirectory()) {
    await app.register(staticFiles, {
      root: web, allowedPath: (_path, _root, request) => !reserved(request.url),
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
