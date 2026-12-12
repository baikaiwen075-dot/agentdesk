import { once } from 'node:events';
import { createServer } from 'node:net';
import { createDaemonServer } from '@agentdesk/daemon';
import { DAEMON_CREDENTIAL, PermissionRequestSchema, PROTOCOL_VERSION, RelayMessageSchema, type RelayMessage } from '@agentdesk/shared';
import { explicitEnv, loadDaemonConfig } from './env-file.js';
import type { DesktopPaths } from './paths.js';

export type DesktopEvent = Extract<RelayMessage, { type: 'approval_request' | 'approval_decision' | 'task_updated' }>;
type Server = Awaited<ReturnType<typeof createDaemonServer>>;
type Listener = (event: DesktopEvent) => void;
type Connection = { mode: 'hosted' | 'attached'; url: string; relayConfigured: boolean };

// Creating an orchestrator immediately recovers interrupted jobs in SQLite.
// Check ownership before opening the database of a possibly live daemon.
async function checkPort(host: string, port: number) {
  if (!port) return;
  const probe = createServer(socket => socket.destroy());
  probe.listen({ host, port });
  await once(probe, 'listening');
  await new Promise<void>(resolve => probe.close(() => resolve()));
}

function apiRequest(url: string, token?: string) {
  return fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(2500),
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
}

export class DaemonHost {
  private readonly overrides: NodeJS.ProcessEnv;
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Set<string>();
  private readonly countListeners = new Set<() => void>();
  private snapshotChanges?: Map<string, boolean>;
  private connection?: Connection;
  private token?: string;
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
    if (!this.token || !this.connection || !URL.canParse(url)) return;
    const target = new URL(url);
    if (target.username || target.password) return;
    const origin = this.connection.url;
    if ((target.origin === origin && target.pathname.startsWith('/api/v1/'))
      || (target.origin === origin.replace(/^http:/, 'ws:') && target.pathname === '/ws')) {
      return 'Bearer ' + this.token;
    }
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
          response = await apiRequest(endpoint, token);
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
      const response = await apiRequest(url + '/api/v1/approvals?status=pending', this.token);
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

  private watchExternal(url: string) {
    const socket = new WebSocket(url.replace(/^http:/, 'ws:') + '/ws');
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      if (this.token) socket.send(JSON.stringify({ type: 'auth', version: PROTOCOL_VERSION, token: this.token }));
      void this.refreshPending(url);
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || typeof data !== 'string') return;
      try {
        const frame = RelayMessageSchema.safeParse(JSON.parse(data)).data;
        if (frame?.type === 'task_updated' || frame?.type === 'approval_request' || frame?.type === 'approval_decision') {
          this.forward(frame);
        }
      } catch { /* Ignore malformed external frames. */ }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.snapshotChanges = undefined;
      this.reconnect = setTimeout(() => this.watchExternal(url), 3000);
    };
  }

  private async close() {
    const server = this.server;
    this.server = undefined;
    this.connection = undefined;
    this.token = undefined;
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
    await server?.close();
  }
}
