import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import staticFiles from '@fastify/static';
import websocket from '@fastify/websocket';
import { z } from 'zod';
import { loadProviderManifests } from '@agentdesk/acp-runtime';
import { loadAssetLibrary } from '@agentdesk/config-compiler';
import { AgentDeskOrchestrator, AgentDeskStore, type OrchestratorOptions } from '@agentdesk/core';
import {
  DEFAULT_DAEMON_PORT, NodeDescriptorSchema, PermissionDecisionSchema, PROTOCOL_VERSION,
  type ProviderManifest,
} from '@agentdesk/shared';
import { errorResponse, registerApi } from './api.js';
import { RelayBridge, relayConfig, relayFromEnv, type RelayBridgeOptions } from './relay-bridge.js';

export interface DaemonOptions extends Omit<OrchestratorOptions, 'providers' | 'store' | 'library'> {
  host?: string;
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

export async function createDaemonServer(options: DaemonOptions = {}) {
  const { relay = relayFromEnv(), ...localOptions } = options;
  const tunnel = relay && relayConfig(relay);
  const host = options.host ?? '127.0.0.1';
  const port = z.number().int().min(0).max(65535).parse(options.port ?? DEFAULT_DAEMON_PORT);
  const nodeId = z.enum(['local-win', 'oci-phoenix']).parse(options.nodeId ?? process.env.AGENTDESK_NODE_ID
    ?? (process.platform === 'win32' ? 'local-win' : 'oci-phoenix'));
  const dataDir = resolve(options.dataDir ?? join(homedir(), '.agentdesk'));
  const assetsDir = resolve(options.assetsDir ?? join(dataDir, 'assets'));
  const providers = options.providers ?? await loadProviderManifests(options.providersDir
    ?? fileURLToPath(new URL('../../../providers/', import.meta.url)));
  const store = options.store ?? new AgentDeskStore(options.dbPath ?? join(dataDir, 'agentdesk.db'));
  const orchestrator = new AgentDeskOrchestrator({
    ...localOptions, store, providers, nodeId, runtimeDir: options.runtimeDir ?? join(dataDir, 'runtime'),
    library: () => loadAssetLibrary({ globalDir: assetsDir }),
  });

  const app = Fastify();
  const bridge = tunnel && new RelayBridge(tunnel, app, orchestrator);
  app.setErrorHandler((error, _request, reply) => {
    const { status, ...body } = errorResponse(error);
    return reply.code(status).send(body);
  });
  // Local control routes can execute project commands. Apply the same origin check to HTTP and WS upgrades.
  app.addHook('onRequest', async (request, reply) => {
    const { origin, host: authority } = request.headers;
    const validHost = !authority || [host, 'localhost', '127.0.0.1', '[::1]'].includes(request.hostname);
    const validOrigin = !origin || origin === 'http://' + authority || origin === 'https://' + authority
      || options.allowedOrigins?.includes(origin);
    if (!validHost || !validOrigin) return reply.code(403).send({ code: 'FORBIDDEN', message: 'Host or origin rejected' });
  });
  await app.register(cors, { origin: [...(options.allowedOrigins ?? [])], methods: ['GET', 'POST', 'PUT', 'DELETE'] });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  function broadcast(message: unknown) {
    const data = JSON.stringify(message);
    for (const socket of app.websocketServer.clients) {
      if (socket.readyState !== socket.OPEN) continue;
      if (socket.bufferedAmount > 4 * 1024 * 1024) socket.close(1013, 'Client too slow');
      else socket.send(data);
    }
  }

  function heartbeat(status: 'online' | 'offline') {
    const node = store.upsertNode(NodeDescriptorSchema.parse({
      id: nodeId, os: nodeId === 'local-win' ? 'win32' : 'linux', arch: process.arch,
      capabilities: ['git-worktree', 'acp', 'headless'], status, lastHeartbeatAt: new Date().toISOString(),
    }));
    broadcast({ type: 'node_heartbeat', version: PROTOCOL_VERSION, node });
    if (status === 'online') bridge?.heartbeat(node);
  }

  const unsubscribe = orchestrator.subscribe(broadcast);
  let timer: NodeJS.Timeout | undefined;
  app.addHook('onReady', async () => {
    heartbeat('online');
    timer = setInterval(() => heartbeat('online'), options.heartbeatMs ?? 15_000);
    timer.unref();
  });
  // Stop pending agents before Fastify waits for in-flight planner and review requests.
  app.addHook('preClose', async () => {
    clearInterval(timer);
    bridge?.close();
    unsubscribe();
    await orchestrator.close();
  });
  app.addHook('onClose', async () => {
    try { heartbeat('offline'); }
    finally { if (!options.store) store.close(); }
  });

  app.get('/ws', { websocket: true }, (socket) => {
    socket.send(JSON.stringify({ type: 'node_heartbeat', version: PROTOCOL_VERSION, node: store.getNode(nodeId) }));
    socket.on('message', (data) => {
      try {
        const frame = approval.parse(JSON.parse(data.toString('utf8')));
        orchestrator.decideApproval(frame.decision, frame.decidedVia);
      } catch (error) {
        const detail = error instanceof SyntaxError ? { status: 400, code: 'INVALID_INPUT' } : errorResponse(error);
        socket.send(JSON.stringify({ type: 'error', version: PROTOCOL_VERSION, ...detail }));
      }
    });
  });

  await app.register(async (api) => registerApi(api, { orchestrator, providers, nodeId, assetsDir }), { prefix: '/api/v1' });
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
