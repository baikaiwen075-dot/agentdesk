import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { DEFAULT_RELAY_PORT, NodeIdSchema, type NodeDescriptor } from '@agentdesk/shared';
import {
  generateAccessToken, hashToken, HttpProxyRequestSchema, MAX_RELAY_FRAME_BYTES,
  prefersAsync, RELAY_CLOSE_CODES, verifyTokenHash,
} from '@agentdesk/relay-protocol';
import { authenticate, RelayTunnel } from './tunnel.js';

export interface RelayOptions {
  primaryNodeId?: NodeDescriptor['id'];
  host?: string;
  port?: number;
  daemonToken?: string;
  daemonTokenHash?: string;
  workerToken?: string;
  workerTokenHash?: string;
  clientTokens?: readonly string[];
  clientTokenHashes?: readonly string[];
  pairingCode?: string;
  webDistDir?: string;
  rpcTimeoutMs?: number;
}

const reserved = (url: string) => /^\/(?:api|ws|relay)(?:[/?]|$)/i.test(url);
const bearer = (header?: string) => /^Bearer +([^\s,]+)$/i.exec(header ?? '')?.[1];
const list = (value?: string) => value?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
const digest = z.string().regex(/^[a-f0-9]{64}$/i).transform(s => s.toLowerCase());
const pairBody = z.object({ pairingCode: z.string().min(1).max(256), label: z.string().max(128).optional() }).strict();
const unauthorized = { code: 'UNAUTHORIZED', message: 'Invalid or missing credentials' };

function credentials(options: RelayOptions) {
  const hash = (token: string) => hashToken(z.string().regex(/^\S+$/).parse(token));
  const daemonHash = options.daemonTokenHash ?? (options.daemonToken === undefined ? process.env.RELAY_DAEMON_TOKEN_HASH : undefined);
  const daemon = daemonHash !== undefined ? digest.parse(daemonHash) : hash(options.daemonToken ?? process.env.RELAY_DAEMON_TOKEN ?? '');
  const workerHash = options.workerTokenHash ?? (options.workerToken === undefined ? process.env.RELAY_WORKER_TOKEN_HASH : undefined);
  const token = options.workerToken ?? process.env.RELAY_WORKER_TOKEN;
  const worker = workerHash !== undefined ? digest.parse(workerHash) : token === undefined ? undefined : hash(token);
  const explicit = options.clientTokens !== undefined || options.clientTokenHashes !== undefined;
  const tokens = explicit ? options.clientTokens ?? [] : list(process.env.RELAY_CLIENT_TOKENS);
  const hashes = explicit ? options.clientTokenHashes ?? [] : list(process.env.RELAY_CLIENT_TOKEN_HASHES);
  const clients = new Set([...tokens.map(hash), ...hashes.map(h => digest.parse(h))]);
  const code = options.pairingCode ?? process.env.RELAY_PAIRING_CODE;
  const pairing = code ? hash(code) : undefined;
  if ((worker && (clients.has(worker) || pairing === worker)) || clients.has(daemon) || pairing === daemon || (pairing && clients.has(pairing))) {
    throw new Error('Use distinct credentials for daemon, clients and pairing');
  }
  return { daemon, worker, clients, pairing };
}

export async function createRelayServer(options: RelayOptions = {}) {
  const host = options.host ?? process.env.RELAY_HOST ?? '127.0.0.1';
  const port = z.coerce.number().int().min(0).max(65535).parse(options.port ?? process.env.RELAY_PORT ?? DEFAULT_RELAY_PORT);
  const timeoutMs = z.coerce.number().int().positive().max(2_147_483_647)
    .parse(options.rpcTimeoutMs ?? process.env.RELAY_RPC_TIMEOUT_MS ?? 30_000);
  const web = resolve(options.webDistDir ?? process.env.RELAY_WEB_DIST_DIR
    ?? fileURLToPath(new URL('../../web/dist/', import.meta.url)));
  const auth = credentials(options);
  const validClient = (token?: string) => !!token && [...auth.clients].some(h => verifyTokenHash(token, h));
  const primaryNodeId = NodeIdSchema.parse(options.primaryNodeId ?? process.env.RELAY_PRIMARY_NODE_ID ?? 'local-win');
  const tunnel = new RelayTunnel(timeoutMs, primaryNodeId);
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    return reply.code(status).send({ code: 'RELAY_ERROR', message: 'Unable to process request' });
  });
  app.addHook('onRequest', async (req, reply) => {
    if (reserved(req.url)) reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    // Authenticate before parsing a potentially large or malformed body.
    if (req.routeOptions.url === '/api/v1/*' && !validClient(bearer(req.headers.authorization))) {
      return reply.header('WWW-Authenticate', 'Bearer').code(401).send(unauthorized);
    }
    const { origin } = req.headers;
    // With trustProxy disabled, Fastify reads Host or :authority and ignores X-Forwarded-Host.
    const authority = req.host;
    if (origin && origin !== 'http://' + authority && origin !== 'https://' + authority) {
      return reply.code(403).send({ code: 'FORBIDDEN', message: 'Origin rejected' });
    }
    // Some browsers require the WSS origin to be explicit even with 'self'.
    const wss = authority && /^[a-z0-9.:[\]-]+$/i.test(authority) ? ' wss://' + authority : '';
    reply.header('Content-Security-Policy', "default-src 'self'; connect-src 'self'" + wss
      + "; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
  });
  await app.register(websocket, { options: { maxPayload: MAX_RELAY_FRAME_BYTES } });
  // ws writes the 101 response directly, bypassing Fastify's reply headers.
  app.websocketServer.on('headers', headers => {
    headers.push('Cache-Control: no-store');
  });

  app.get('/relay/health', async () => tunnel.health());
  let attempts = 0;
  let resetAt = 0;
  app.post('/relay/pair', { bodyLimit: 2048 }, async (req, reply) => {
    const body = pairBody.safeParse(req.body);
    if (!auth.pairing || !body.success) return reply.code(401).send(unauthorized);
    const now = Date.now();
    if (now >= resetAt) {
      attempts = 0;
      resetAt = now + 60_000;
    }
    if (++attempts > 5) return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Try again later' });
    if (!verifyTokenHash(body.data.pairingCode, auth.pairing)) return reply.code(401).send(unauthorized);
    auth.pairing = undefined;
    const token = generateAccessToken();
    auth.clients.add(hashToken(token));
    return { token };
  });

  app.get('/ws/daemon', { websocket: true }, socket => {
    authenticate(socket, (token, nodeId) => {
      if (!nodeId || !verifyTokenHash(token, nodeId === primaryNodeId ? auth.daemon : auth.worker ?? auth.daemon)) return false;
      tunnel.attachDaemon(socket, nodeId);
      return true;
    });
  });
  app.get('/ws', { websocket: true }, (socket, request) => {
    const login = (token: string, nodeId?: string) => {
      if (nodeId || !validClient(token)) return false;
      tunnel.attachClient(socket);
      return true;
    };
    const header = request.headers.authorization;
    if (header === undefined) authenticate(socket, login);
    else if (!login(bearer(header) ?? '')) socket.close(RELAY_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
  });

  // Detect half-open connections even when no operator is using the UI.
  const waiting = new WeakSet<WebSocket>();
  const alive = setInterval(() => {
    for (const socket of app.websocketServer.clients) {
      if (waiting.has(socket)) socket.terminate();
      else if (socket.readyState === socket.OPEN) {
        waiting.add(socket);
        socket.once('pong', () => waiting.delete(socket));
        socket.ping();
      }
    }
  }, 25_000);
  alive.unref();
  app.addHook('preClose', async () => {
    clearInterval(alive);
    tunnel.disconnect();
    for (const socket of app.websocketServer.clients) socket.terminate();
  });

  app.all('/api/v1/*', async (req, reply) => {
    const split = req.url.indexOf('?');
    const key = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
    if (req.headers['x-idempotency-key'] !== undefined && req.headers['x-idempotency-key'] !== key) {
      return reply.code(400).send({ code: 'INVALID_INPUT', message: 'Conflicting idempotency keys' });
    }
    const input = HttpProxyRequestSchema.safeParse({
      method: req.method, path: split < 0 ? req.url : req.url.slice(0, split),
      ...(key !== undefined && { idempotencyKey: key }),
      ...(prefersAsync(req.headers.prefer) && { respondAsync: true }),
      ...(split < 0 ? {} : { query: req.url.slice(split + 1) }),
      ...(req.body === undefined ? {} : { body: req.body }),
    });
    if (!input.success) return reply.code(400).send({ code: 'INVALID_INPUT', message: 'Invalid proxy request' });
    const result = await tunnel.proxy(input.data);
    reply.code(result.status);
    if (result.hasMore !== undefined) reply.header('X-Has-More', String(result.hasMore));
    if (result.body === undefined) return reply.send();
    // Do not expose arbitrary daemon-supplied active content on the PWA origin.
    const type = result.contentType && /^application\/json(?:\s*;|$)/i.test(result.contentType)
      ? result.contentType : 'application/json';
    return reply.type(type).send(JSON.stringify(result.body));
  });

  if (statSync(join(web, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    await app.register(staticFiles, { root: web, dotfiles: 'deny', allowedPath: (_path, _root, req) => !reserved(req.url) });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !reserved(req.url)) return reply.sendFile('index.html');
      return reply.code(404).send({ code: 'NOT_FOUND', message: 'Route not found' });
    });
  }
  const services = { start: () => app.listen({ host, port }) };
  const server: Omit<typeof app, 'then'> & typeof services = Object.assign(app, services);
  await server.ready();
  return server;
}
