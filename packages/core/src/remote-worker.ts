import { lstatSync, realpathSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { AssetLibrary } from '@agentdesk/config-compiler';
import { resolveSecretTemplates } from '@agentdesk/config-compiler';
import {
  AgentDeskError, type AgentAdapter, type AgentEvent, type NodeId, type PermissionDecision, type RoleProfile,
} from '@agentdesk/shared';
import { downloadArtifactChunk, listArtifacts, readArtifact } from './artifact-workspace.js';
import type { AdapterFactory } from './sessions.js';
import { required } from './store.js';
import type { PortableAssets, RemoteWorkerTransport, WorkerOutput } from './worker-contract.js';

export async function portableAssets(
  library: AssetLibrary, profile: RoleProfile, contract: string, resolve?: (name: string) => string | undefined,
): Promise<PortableAssets> {
  const rules = [...new Set([...library.globalRuleIds, ...profile.ruleIds])].map(id => required(library.rules.get(id), 'Rule'));
  const servers = profile.mcpServerIds.map(id => required(library.mcpServers.get(id), 'MCP'));
  const secrets = new Map<string, string>();
  for (const server of servers) {
    const values = server.transport === 'stdio' ? [server.command, ...server.args, ...Object.values(server.env)]
      : [server.url, ...Object.values(server.headers ?? {})];
    for (const value of values) resolveSecretTemplates(value, name => {
      const secret = resolve?.(name);
      if (secret !== undefined) secrets.set(name, secret);
      return secret;
    });
  }
  const skills: PortableAssets['skills'] = [];
  for (const id of profile.skillIds) {
    const { sourceDir } = required(library.skills.get(id), 'Skill');
    if (!lstatSync(sourceDir).isDirectory()) throw new AgentDeskError('INVALID_INPUT', 'Invalid skill directory');
    const root = realpathSync.native(sourceDir);
    const files = [];
    for (const file of await listArtifacts(root, [])) {
      if (file.sizeBytes >= 256 * 1024 || file.path.split('/').some(part => part.startsWith('.'))) continue;
      const { content, kind, truncated } = await readArtifact(root, file.path, []);
      if (kind !== 'other' && !truncated && !/[\0\uFFFD]/.test(content)) files.push({ path: file.path, content });
    }
    if (!files.some(file => file.path === 'SKILL.md')) throw new AgentDeskError('INVALID_INPUT', 'Missing portable SKILL.md for ' + id);
    skills.push({ id, files });
  }
  return { profile, rules, servers, secrets: Object.fromEntries(secrets), contract, skills };
}

export async function uploadArtifacts(bridge: RemoteWorkerTransport, node: NodeId, taskId: string,
  root: string, excluded: string[], signal: AbortSignal) {
  for (const file of await listArtifacts(root, excluded)) {
    let offset = 0;
    do {
      signal.throwIfAborted();
      const { base64, sizeBytes } = await downloadArtifactChunk(root, file.path, excluded, offset);
      if (sizeBytes !== file.sizeBytes || (!base64 && file.sizeBytes)) throw new Error('Artifact changed during upload');
      await bridge.call(node, 'upload_artifact', { taskId, path: file.path, offset, base64 });
      offset += Buffer.byteLength(base64, 'base64');
    } while (offset < file.sizeBytes);
  }
}

// AgentSessions remains the sole consumer of events, approvals, budgets and usage.
// A queued follow-up reuses the same remote adapter and provider session.
export function remoteAdapter(bridge: RemoteWorkerTransport, node: NodeId, taskId: string,
  prepared: WorkerOutput<'prepare_task'>): AdapterFactory {
  const { sessionId, providerSessionId } = prepared;
  return (manifest, options): AgentAdapter => ({
    manifest,
    async probe() { return (await bridge.probeProviders(node, manifest.id))[0] ?? { available: false }; },
    async startSession() {
      if (providerSessionId) options.onProviderSessionId?.(providerSessionId);
      options.onSessionResumed?.(Boolean(prepared.resumed));
      return sessionId;
    },
    async *prompt(_, prompt) {
      const stream = new Readable({ objectMode: true, read() {} });
      const release = bridge.listen(sessionId, event => {
        if (event.taskId !== taskId || event.sessionId !== sessionId) return;
        if (event.kind === 'permission_request' && options.onPermissionRequest) {
          const { kind: _, ...request } = event;
          const decide = (decision: PermissionDecision | void) => {
            if (decision && !stream.destroyed) bridge.decide(node, decision);
          };
          void Promise.resolve(options.onPermissionRequest(request, options.signal!)).then(decide, () => decide({
            requestId: request.id, decision: 'deny', decidedBy: 'policy:error', decidedAt: new Date().toISOString(),
          }));
        }
        stream.push(event);
      });
      try {
        void bridge.call(node, 'run_turn', { taskId, sessionId, prompt }).then(
          () => stream.push(null), error => stream.destroy(error),
        );
        yield* stream as AsyncIterable<AgentEvent>;
      } finally { release(); stream.destroy(); }
    },
    async decidePermission(_, decision) { bridge.decide(node, decision); },
    async cancel() { await bridge.call(node, 'cancel_turn', { taskId }); },
    async closeSession() { await bridge.call(node, 'close_turn', { taskId, sessionId }); },
  });
}
