import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Socket } from 'node:net';
import type { JsonValue } from '@agentdesk/shared';
import { runWithTimeout, type ExecutionOptions } from './execution.js';
import { killProcessTree, spawnSafeProcess, type SpawnOptions } from './spawner.js';
import { fields, readLines, text, type Fields } from './wire.js';

export interface AcpClientOptions extends ExecutionOptions {
  command: string;
  args?: readonly string[];
  spawnOptions?: SpawnOptions;
  onDiagnostic?: (message: string) => void;
  onExit?: () => void;
  onUpdate?: (params: Fields) => void;
  onPermissionRequest?: (params: Fields) => Promise<'allow' | 'deny' | 'cancelled'>;
  handshakeTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (result: Fields) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  activity?: () => void;
  sessionId?: string;
}

interface RestoreSessionOptions {
  sessionId: string;
  cwd: string;
  mcpServers?: readonly JsonValue[];
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private failure?: Error;
  private closing?: Promise<void>;
  private exitNotified = false;
  private readonly options: AcpClientOptions;
  private capabilities: Fields = {};

  get peerCapabilities(): Readonly<Fields> { return this.capabilities; }

  get isAlive(): boolean {
    return !this.failure && !this.closing && this.child.exitCode === null && this.child.signalCode === null;
  }

  setIdle(idle: boolean): void {
    const method = idle ? 'unref' : 'ref';
    this.child[method]();
    for (const pipe of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if (pipe instanceof Socket) pipe[method]();
    }
  }

  constructor({ spawnOptions, ...options }: AcpClientOptions) {
    this.options = options;
    const child = this.child = spawnSafeProcess(options.command, options.args, spawnOptions);
    child.once('error', (error) => this.fail(error));
    child.stdin.on('error', (error) => this.fail(error));
    // 'exit' can precede the last JSON-RPC line (including an unterminated final line).
    child.once('exit', () => this.notifyExit());
    child.once('close', (code, signal) => this.fail(new Error('ACP process exited: ' + (signal ?? code))));
    readLines(child.stderr, (line) => options.onDiagnostic?.(line));
    readLines(child.stdout, (line) => {
      try {
        const msg = fields(JSON.parse(line));
        if (msg.jsonrpc !== '2.0') options.onDiagnostic?.(line);
        else this.receive(msg);
      } catch (error) {
        options.onDiagnostic?.(error instanceof SyntaxError ? line : String(error));
      }
    });
  }

  async initialize(): Promise<Fields> {
    this.capabilities = {};
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const version = result.protocolVersion;
    if (version === undefined) throw new Error('Missing ACP protocolVersion (expected v1)');
    if (version !== 1 && !(typeof version === 'string' && /^1(?:\.\d+){0,2}$/.test(version))) {
      throw new Error('Incompatible ACP protocolVersion (expected v1)');
    }
    this.capabilities = structuredClone(fields(result.agentCapabilities));
    return result;
  }

  async newSession({ cwd, mcpServers = [] }: { cwd: string; mcpServers?: readonly JsonValue[] }) {
    const result = await this.request('session/new', { cwd, mcpServers });
    const sessionId = text(result.sessionId);
    if (!sessionId) throw new Error('Missing ACP sessionId');
    return { sessionId };
  }

  loadSession({ sessionId, cwd, mcpServers = [] }: RestoreSessionOptions) {
    return this.request('session/load', { sessionId, cwd, mcpServers });
  }

  resumeSession({ sessionId, cwd, mcpServers = [] }: RestoreSessionOptions) {
    return this.request('session/resume', { sessionId, cwd, mcpServers });
  }

  prompt({ sessionId, prompt, ...options }: ExecutionOptions & { sessionId: string; prompt: string }): Promise<Fields> {
    return runWithTimeout('ACP prompt', { ...this.options, ...options }, (activity) =>
      this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, activity),
    () => this.cancel({ sessionId }));
  }

  async cancel({ sessionId }: { sessionId: string }): Promise<void> {
    if (!this.failure) this.send({ method: 'session/cancel', params: { sessionId } });
    await this.close();
  }

  close(): Promise<void> {
    this.fail(new Error('ACP client closed'));
    return this.closing ??= killProcessTree(this.child);
  }

  private notifyExit(): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    try { this.options.onExit?.(); } catch { /* Observers cannot interrupt teardown. */ }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.notifyExit();
  }

  private send(message: Fields): void {
    if (this.failure) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', 'utf8');
  }

  private request(method: string, params: Fields, activity?: () => void): Promise<Fields> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, activity, sessionId: text(params.sessionId) };
      if (method !== 'session/prompt') {
        pending.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error('ACP handshake timed out: ' + method));
        }, this.options.handshakeTimeoutMs ?? 30_000);
      }
      this.pending.set(id, pending);
      this.send({ id, method, params });
    });
  }

  private receive({ method, id, params, result, error }: Fields): void {
    if (typeof method === 'string') {
      const sessionId = fields(params).sessionId;
      for (const pending of this.pending.values()) {
        if (sessionId === pending.sessionId) pending.activity?.();
      }
      if (typeof id === 'number' || typeof id === 'string') {
        if (method === 'session/request_permission') {
          // Do not block the line reader while an operator is deciding.
          void this.replyPermission(id, fields(params));
        } else {
          this.send({ id, error: { code: -32601, message: 'Method not found' } });
        }
      } else if (method === 'session/update') {
        this.options.onUpdate?.(fields(params));
      }
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error !== undefined) pending.reject(new Error(text(fields(error).message) ?? 'ACP request failed'));
    else if (result === undefined) pending.reject(new Error('Invalid ACP response'));
    else pending.resolve(fields(result));
  }

  private async replyPermission(id: string | number, params: Fields): Promise<void> {
    let optionId: string | undefined;
    try {
      const decision = await this.options.onPermissionRequest?.(params);
      if (decision === 'allow' || decision === 'deny') {
        const options = Array.isArray(params.options) ? params.options.map(fields) : [];
        const kind = decision === 'allow' ? 'allow_once' : 'reject_once';
        optionId = text(options.find((o) => o.kind === kind)?.optionId);
      }
    } catch (error) {
      this.options.onDiagnostic?.('Permission handler failed: ' + String(error));
    }
    const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    this.send({ id, result: { outcome } });
  }
}
