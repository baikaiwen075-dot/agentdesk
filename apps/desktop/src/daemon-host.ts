import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createDaemonServer, createWorkerClient } from '@agentdesk/daemon';
import {
  DAEMON_CREDENTIAL, peerNodeId, PermissionRequestSchema, PROTOCOL_VERSION, RelayMessageSchema, type NodeId, type RelayMessage,
} from '@agentdesk/shared';
import { explicitEnv, loadDaemonConfig } from './env-file.js';
import type { DesktopPaths } from './paths.js';

export type DesktopEvent = Extract<RelayMessage, { type: 'approval_request' | 'approval_decision' | 'task_updated' }>;
type Server = Awaited<ReturnType<typeof createDaemonServer>>;
type Listener = (event: DesktopEvent) => void;
type Connection = { mode: 'hosted' | 'attached' | 'cloud-worker'; url: string; relayConfigured: boolean };

// Creating an orchestrator immediately recovers interrupted jobs in SQLite.
// Check ownership before opening the database of a possibly live daemon.
async function checkPort(host: string, port: number) {
  if (!port) return;
  const probe = createServer(socket => socket.destroy());
  probe.listen({ host, port });
  await once(probe, 'listening');
  await new Promise<void>(resolve => probe.close(() => resolve()));
}

function apiRequest(url: string, headers?: Record<string, string>) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2500), headers });
}

export class DaemonHost {
  private readonly overrides: NodeJS.ProcessEnv;
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Set<string>();
  private readonly countListeners = new Set<() => void>();
  private snapshotChanges?: Map<string, boolean>;
  private connection?: Connection;
  private token?: string;
  private accessHeaders?: Record<string, string>;
  private worker?: Awaited<ReturnType<typeof createWorkerClient>>;
  private server?: Server;
  private unsubscribe?: () => void;
  private socket?: WebSocket;
  private reconnect?: NodeJS.Timeout;
  private queue = Promise.resolve();

  constructor(
    private readonly paths: DesktopPaths,
    env = process.env,
    private readonly createServer = createDaemonServer,
  ) {
    // Snapshot only explicit overrides once. Neither file values nor captured
    // credentials should be inherited by a renderer, a hook or an agent.
    this.overrides = explicitEnv(env);
    if (env === process.env) {
      for (const key of Object.keys(env)) if (DAEMON_CREDENTIAL.test(key)) delete env[key];
    }
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onPendingChanged(listener: () => void) {
    this.countListeners.add(listener);
    return () => this.countListeners.delete(listener);
  }

  getStatus() {
    const state = this.connection ?? { mode: 'stopped' as const, url: undefined, relayConfigured: false };
    return { ...state, pendingApprovals: this.pending.size };
  }

  authorizationFor(url: string) {
    return this.headersFor(url).Authorization;
  }

  headersFor(url: string): Record<string, string> {
    if (!this.connection || !URL.canParse(url)) return {};
    const target = new URL(url);
    if (target.username || target.password || !/^(https?|wss?):$/.test(target.protocol)) return {};
    if (target.origin.replace(/^ws/, 'http') !== this.connection.url) return {};
    const headers = { ...this.accessHeaders };
    if (this.token && (target.pathname === '/ws' || target.pathname.startsWith('/api/v1/'))) {
      headers.Authorization = 'Bearer ' + this.token;
    }
    return headers;
  }

  private enqueue<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  start() { return this.enqueue(() => this.open()); }
  stop() { return this.enqueue(() => this.close()); }
  restart() {
    return this.enqueue(async () => {
      await this.close();
      return this.open();
    });
  }

  private forward(event: DesktopEvent) {
    if (event.type !== 'task_updated') {
      const id = event.type === 'approval_request' ? event.request.id : event.decision.requestId;
      const added = event.type === 'approval_request';
      this.snapshotChanges?.set(id, added);
      if (added) this.pending.add(id);
      else this.pending.delete(id);
      this.notifyCount();
    }
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* An unavailable tray must not interrupt an approval. */ }
    }
  }

  private notifyCount() {
    for (const listener of this.countListeners) {
      try { listener(); } catch { /* A destroyed tray cannot process further updates. */ }
    }
  }

  private async open() {
    if (this.connection) return this.getStatus();
    const { dataDir, providersDir, webDistDir, relayEnvPath } = this.paths;
    const options = loadDaemonConfig(relayEnvPath, this.overrides);
    if (options.mode === 'cloud-worker') {
      const nodeId = options.nodeId ?? 'local-win';
      this.worker = await createWorkerClient({
        nodeId, dataDir: join(dataDir, 'worker'), providersDir, relay: options.relay,
      });
      this.connection = { mode: 'cloud-worker', url: options.remoteUrl, relayConfigured: true };
      this.token = options.clientToken;
      this.accessHeaders = options.accessHeaders;
      this.watchExternal(options.remoteUrl, peerNodeId(nodeId));
      return this.getStatus();
    }
    const { host, port, authToken } = options;
    let server: Server | undefined;
    try {
      await checkPort(host === '[::1]' ? '::1' : host, port);
      server = await this.createServer({ ...options, dataDir, providersDir, webDistDir });
      this.unsubscribe = server.orchestrator.subscribe(event => {
        if (event.type === 'approval_request' || event.type === 'approval_decision' || event.type === 'task_updated') {
          this.forward(event);
        }
      });
      const address = new URL(await server.start());
      if (address.hostname === '0.0.0.0') address.hostname = '127.0.0.1';
      if (address.hostname === '[::]') address.hostname = '[::1]';
      this.server = server;
      this.token = authToken;
      this.connection = { mode: 'hosted', url: address.origin, relayConfigured: !!options.relay };
    } catch (error) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      await server?.close();
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error;
      if (host !== '127.0.0.1' && host !== 'localhost') throw new Error('本机服务端口已被占用，请检查 AGENTDESK_PORT');
      await this.attach(port, authToken);
    }
    return this.getStatus();
  }

  private async attach(port: number, token?: string) {
    const url = 'http://127.0.0.1:' + port;
    let credential: string | undefined;
    try {
      const endpoint = url + '/api/v1/health';
      let response = await apiRequest(endpoint);
      // An occupied port may be unrelated. Never send a token in the initial probe.
      if (token && response.status === 401 && response.headers.get('www-authenticate') === 'Bearer') {
        const challenge: unknown = await response.json();
        if (challenge && typeof challenge === 'object' && 'code' in challenge && challenge.code === 'UNAUTHORIZED') {
          credential = token;
          response = await apiRequest(endpoint, { Authorization: 'Bearer ' + token });
        }
      }
      const health: unknown = await response.json();
      if (!response.ok || !health || typeof health !== 'object' || !('ok' in health) || typeof health.ok !== 'boolean'
        || !('version' in health) || health.version !== PROTOCOL_VERSION) throw new Error('Invalid health response');
    } catch {
      throw new Error('端口 ' + port + ' 已被占用，无法确认是兼容的 AgentDesk 服务。请检查端口和本机认证令牌。');
    }
    this.connection = { mode: 'attached', url, relayConfigured: false };
    this.token = credential;
    await this.refreshPending(url);
    this.watchExternal(url);
  }

  private async refreshPending(url: string) {
    // Preserve decisions received while an older HTTP snapshot is in flight.
    const changes = new Map<string, boolean>();
    this.snapshotChanges = changes;
    try {
      const endpoint = url + '/api/v1/approvals?status=pending';
      const response = await apiRequest(endpoint, this.headersFor(endpoint));
      const data: unknown = await response.json();
      if (changes !== this.snapshotChanges || !response.ok || !data || typeof data !== 'object' || !('pending' in data)) return;
      const requests = PermissionRequestSchema.array().parse(data.pending);
      const before = this.pending.size;
      this.pending.clear();
      for (const request of requests) if (!changes.has(request.id)) this.pending.add(request.id);
      for (const [id, added] of changes) if (added) this.pending.add(id);
      if (before !== this.pending.size) this.notifyCount();
    } catch { /* The next WebSocket connection will refresh the snapshot. */ }
    finally { if (changes === this.snapshotChanges) this.snapshotChanges = undefined; }
  }

  private watchExternal(url: string, primary?: NodeId) {
    const endpoint = url.replace(/^http/, 'ws') + '/ws';
    const socket = new WebSocket(endpoint, {
      headers: this.headersFor(endpoint), handshakeTimeout: 10_000, followRedirects: false,
    });
    this.socket = socket;
    let primaryOnline = false;
    socket.onerror = () => socket.terminate();
    socket.onopen = () => {
      if (this.socket !== socket) return;
      void this.refreshPending(url);
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || typeof data !== 'string') return;
      try {
        const message = JSON.parse(data);
        // The relay socket can outlive a control daemon restart.
        if (message?.type === 'node_heartbeat') {
          if (primary && message.version === PROTOCOL_VERSION && message.node?.id === primary) {
            const online = message.node.status === 'online';
            if (online && !primaryOnline && !this.snapshotChanges) void this.refreshPending(url);
            primaryOnline = online;
          }
          return;
        }
        const frame = RelayMessageSchema.safeParse(message).data;
        if (frame?.type === 'task_updated' || frame?.type === 'approval_request' || frame?.type === 'approval_decision') {
          this.forward(frame);
        }
      } catch { /* Ignore malformed external frames. */ }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.snapshotChanges = undefined;
      this.reconnect = setTimeout(() => this.watchExternal(url, primary), 3000);
    };
  }

  private async close() {
    const server = this.server;
    const worker = this.worker;
    this.server = undefined;
    this.worker = undefined;
    this.connection = undefined;
    this.token = undefined;
    this.accessHeaders = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.reconnect);
    const socket = this.socket;
    this.socket = undefined;
    this.snapshotChanges = undefined;
    socket?.close();
    if (this.pending.size) {
      this.pending.clear();
      this.notifyCount();
    }
    await worker?.close();
    await server?.close();
  }
}
