import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { HeadlessJsonAdapter, killProcessTree, probeAllProviders, UniversalAcpAdapter } from '@agentdesk/acp-runtime';
import { compileWorkspaceConfig, revokeWorkspaceConfig, type AssetLibrary } from '@agentdesk/config-compiler';
import { allocateFreePort, resolveWorktreePath, WorktreeManager } from '@agentdesk/git-worktree';
import {
  AgentDeskError, assertDataPolicyCompatible, type AgentAdapter, type AgentEvent, type PermissionDecision, type PermissionRequest,
  type ProviderManifest, type SkillAsset, type WorktreeInfo,
} from '@agentdesk/shared';
import { downloadArtifactChunk, listArtifacts, readArtifact, writeArtifactChunk } from './artifact-workspace.js';
import { inspectRequest } from './guards.js';
import { collectOpsHealth } from './collectors.js';
import type { SessionOptions } from './sessions.js';
import { verify } from './verify.js';
import { workerMethods, type PortableAssets, type WorkerInput, type WorkerMethod, type WorkerOutput } from './worker-contract.js';

export interface WorkerExecutorOptions extends SessionOptions {
  dataDir: string;
  providers: readonly ProviderManifest[];
  onEvent: (event: AgentEvent) => void;
  onProbe: (results: WorkerOutput<'probe_providers'>) => void;
}
type Handlers = { [M in WorkerMethod]: (params: WorkerInput<M>) => Promise<WorkerOutput<M>> };
interface Turn {
  adapter: AgentAdapter;
  id: string;
  prefix?: string;
  release: () => Promise<void>;
  worktree: WorktreeInfo;
  writeScope: string[];
  pending: Map<string, PermissionRequest>;
  running?: Promise<void>;
}
function repository(path: string) {
  // Keep legacy /C:/... URI paths, but never resolve a foreign drive relative to a Linux worker's cwd.
  if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw new AgentDeskError('INVALID_INPUT', 'Expected an absolute repository path on the worker');
  }
  return resolve(path);
}
const invalid = (message: string) => new AgentDeskError('INVALID_STATE', message);
const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

async function unpack(assets: PortableAssets, runtime: string): Promise<AssetLibrary> {
  const skills = new Map<string, SkillAsset>();
  for (const [index, skill] of assets.skills.entries()) {
    const sourceDir = join(runtime, 'skill-' + index);
    await mkdir(sourceDir, { mode: 0o700 });
    for (const { path, content } of skill.files) {
      if (Buffer.byteLength(content) >= 256 * 1024) throw invalid('Skill file too large');
      await writeArtifactChunk(sourceDir, path, [], 0, Buffer.from(content));
    }
    skills.set(skill.id, { id: skill.id, name: skill.id, sourceDir });
  }
  return {
    skills, profiles: new Map(), rules: new Map(assets.rules.map(rule => [rule.id, rule])),
    globalRuleIds: assets.rules.map(rule => rule.id), mcpServers: new Map(assets.servers.map(server => [server.id, server])),
  };
}

export class WorkerExecutor {
  private readonly git = new WorktreeManager();
  private readonly folders = new Map<string, string>();
  private readonly ports = new Map<string, number>();
  private readonly turns = new Map<string, Turn>();
  private readonly operations = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
  private readonly root: string;
  private readonly excluded: string[];

  constructor(private readonly options: WorkerExecutorOptions) {
    this.root = options.dataDir;
    this.excluded = ['references', 'outputs', ...options.providers.flatMap(p => [p.configTargets.rulesFile, p.configTargets.skillsDir])];
  }

  async init() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.handlers.probe_providers({});
  }

  async dispatch(method: string, params: unknown) {
    if (!Object.hasOwn(workerMethods, method)) throw invalid('Unknown worker method');
    const name = method as WorkerMethod;
    const input = workerMethods[name].input.parse(params);
    const handler = this.handlers[name] as (arg: typeof input) => Promise<unknown>;
    return workerMethods[name].output.parse(await handler(input));
  }

  private async operation<T>(taskId: string, run: (signal: AbortSignal) => Promise<T>) {
    if (this.operations.has(taskId) || this.turns.has(taskId)) throw invalid('Worker task is busy');
    const controller = new AbortController();
    const done = run(controller.signal);
    this.operations.set(taskId, { controller, done });
    try { return await done; }
    finally { this.operations.delete(taskId); }
  }

  private metadata(id: string) { return join(this.root, id + '.json'); }

  private async workspace(id: string): Promise<WorktreeInfo> {
    const folder = this.folders.get(id);
    if (folder) {
      if (realpathSync.native(folder) !== folder) throw invalid('Artifact directory changed');
      return { path: folder, repoPath: folder, baseCommit: '', branch: '' };
    }
    const repoPath = z.string().parse(JSON.parse(await readFile(this.metadata(id), 'utf8')));
    const path = resolveWorktreePath({ repoPath, taskId: id, worktreeRoot: join(this.root, 'wt') });
    if (realpathSync.native(path) !== path) throw invalid('Worktree path changed');
    return { repoPath, path, branch: 'agentdesk/' + basename(path), baseCommit: await this.git.taskBase(path) };
  }

  private async create(input: WorkerInput<'create_workspace'>, signal: AbortSignal) {
    const { taskId, repoPath, defaultBranch, hooks, parents } = input;
    if (this.folders.has(taskId) || existsSync(this.metadata(taskId))) throw invalid('Workspace already exists');
    if (!repoPath) {
      const dir = await mkdtemp(join(this.root, 'art-'));
      this.folders.set(taskId, realpathSync.native(dir));
      return this.workspace(taskId);
    }
    const upstream = await Promise.all(parents.map(id => this.workspace(id)));
    const root = realpathSync.native(repository(repoPath));
    if (upstream.some(w => w.repoPath !== root)) throw invalid('Incompatible upstream checkout');
    const { worktree, allocatedPort } = await this.git.createWorktree({
      repoPath: root, taskId, worktreeRoot: join(this.root, 'wt'), hooks, baseBranch: upstream[0]?.branch ?? defaultBranch,
      signal, killTree: killProcessTree, timeoutMs: this.options.timeoutMs, idleTimeoutMs: this.options.idleTimeoutMs,
    });
    try {
      for (const parent of upstream.slice(1)) await this.git.mergeWorktree({
        repoPath: root, worktree: parent, strategy: 'merge', targetBranch: worktree.branch, commitMessage: 'Integrate prerequisite',
      });
      worktree.baseCommit = await this.git.markTaskBase(worktree.path);
      signal.throwIfAborted();
      await writeFile(this.metadata(taskId), JSON.stringify(root), { mode: 0o600, flag: 'wx' });
      this.ports.set(taskId, allocatedPort);
      return worktree;
    } catch (error) {
      await this.git.removeWorktree(worktree, { force: true, deleteBranch: true });
      throw error;
    }
  }

  private provider({ providerId, projectPolicy }: WorkerInput<'check_policy'>) {
    const manifest = this.options.providers.find(p => p.id === providerId);
    if (!manifest) throw invalid('Unavailable worker provider');
    const accountPolicy = this.options.accountPolicies?.[providerId];
    assertDataPolicyCompatible(projectPolicy, manifest.defaults.dataPolicy, accountPolicy);
    return { manifest, accountPolicy };
  }

  private async prepare(input: WorkerInput<'prepare_task'>, signal: AbortSignal) {
    const { taskId, assets, providerId, projectPolicy, writeScope } = input;
    const { manifest, accountPolicy } = this.provider(input);
    const runtime = realpathSync.native(await mkdtemp(join(this.root, 'run-')));
    let worktree: WorktreeInfo = { path: runtime, repoPath: runtime, branch: '', baseCommit: '' };
    let compiled = false;
    const release = async () => {
      try {
        if (!compiled) return;
        const retained = revokeWorkspaceConfig(worktree.path, runtime);
        if (worktree.branch) {
          if (retained.length) await this.git.registerPrivateExcludes(worktree.path, retained, taskId);
          else await this.git.unregisterPrivateExcludes(worktree.path, taskId);
        }
        if (retained.length) throw invalid('Managed configuration changed');
      } finally { await remove(runtime); }
    };
    try {
      if (assets) worktree = await this.workspace(taskId);
      const config = assets ? compileWorkspaceConfig({
        provider: manifest, worktreePath: worktree.path, runtimeDir: runtime, library: await unpack(assets, runtime),
        roleProfile: assets.profile, contractBriefMarkdown: assets.contract,
        resolveSecret: name => Object.hasOwn(assets.secrets, name) ? assets.secrets[name] : undefined,
      }) : undefined;
      compiled = !!config;
      if (config) {
        if (worktree.branch) {
          await this.git.registerPrivateExcludes(worktree.path, [...config.generatedFiles, ...config.mountedSkillDirs], taskId);
          if (!(await this.git.getDiff(worktree.path)).isClean) throw invalid('Worker checkout is not clean');
        }
        config.envOverrides.AGENTDESK_PORT = String(this.ports.get(taskId) ?? await allocateFreePort());
        this.ports.delete(taskId);
        config.envOverrides.AGENTDESK_TASK_ID = taskId;
      }
      let providerSessionId: string | undefined;
      let resumed: boolean | undefined;
      const options = {
        manifest, signal, timeoutMs: input.timeoutMs ?? this.options.timeoutMs,
        idleTimeoutMs: input.idleTimeoutMs ?? this.options.idleTimeoutMs,
        onProviderSessionId: (value: string) => { providerSessionId = value; },
        onSessionResumed: (value: boolean) => { resumed = value; },
      };
      const adapter = this.options.adapterFactory?.(manifest, options) ?? (manifest.tier === 'L2' && manifest.headless
        ? new HeadlessJsonAdapter(options) : new UniversalAcpAdapter(options));
      const id = await adapter.startSession({
        resumeSessionId: assets ? input.resumeSessionId : undefined,
        taskId, worktree, projectPolicy, accountPolicy, config: config ?? {
          providerId, worktreePath: runtime, generatedFiles: [], mountedSkillDirs: [],
        },
      });
      this.turns.set(taskId, { adapter, id, worktree, release, writeScope, prefix: config?.promptPrefix, pending: new Map() });
      return { sessionId: id, providerSessionId, ...(resumed !== undefined && { resumed }), worktree };
    } catch (error) { await release(); throw error; }
  }

  private async prompt(taskId: string, turn: Turn, prompt: string) {
    const { adapter, id } = turn;
    const text = turn.prefix ? turn.prefix + '\n' + prompt : prompt;
    turn.prefix = undefined;
    for await (const event of adapter.prompt(id, text)) {
      if (event.taskId !== taskId || event.sessionId !== id) throw invalid('Incorrect worker session');
      if (event.kind === 'permission_request') {
        const guard = this.inspect(turn, event);
        if (guard.block) event.risk = 'high';
        else if (guard.ask && event.risk === 'low') event.risk = 'medium';
        turn.pending.set(event.id, event);
      }
      this.options.onEvent(event);
    }
  }

  private inspect(turn: Turn, request: PermissionRequest) {
    return inspectRequest(request, turn.worktree.path, turn.writeScope, {
      workspaceMode: this.folders.has(request.taskId) ? 'folder_artifacts' : undefined,
    });
  }

  async decide(decision: PermissionDecision) {
    for (const turn of this.turns.values()) {
      const request = turn.pending.get(decision.requestId);
      if (!request) continue;
      turn.pending.delete(decision.requestId);
      // A directory may have become a symlink while the user was deciding.
      const guard = this.inspect(turn, request);
      if (decision.decision === 'allow' && (guard.block || (guard.ask && decision.decidedBy === 'policy:auto'))) {
        decision = { ...decision, decision: 'deny', decidedBy: 'policy:deny', reason: guard.block ?? 'Scope changed' };
      }
      return turn.adapter.decidePermission(turn.id, decision);
    }
  }

  private async stop(taskId: string, sessionId?: string) {
    const operation = this.operations.get(taskId);
    if (operation && !sessionId) {
      operation.controller.abort();
      await operation.done.catch(() => undefined);
    }
    const turn = this.turns.get(taskId);
    if (!turn || (sessionId && sessionId !== turn.id)) return;
    this.turns.delete(taskId);
    try {
      if (sessionId && !turn.running) await turn.adapter.closeSession(turn.id);
      else await turn.adapter.cancel(turn.id);
      await turn.running?.catch(() => undefined);
    } finally { await turn.release(); }
  }

  private async cleanup({ taskId, hooks, expectedCommit }: WorkerInput<'cleanup'>) {
    if (this.turns.has(taskId)) throw invalid('Active turn');
    this.ports.delete(taskId);
    const folder = this.folders.get(taskId);
    if (folder) {
      await remove(folder);
      this.folders.delete(taskId);
    } else if (existsSync(this.metadata(taskId))) {
      await this.git.removeWorktree(await this.workspace(taskId), {
        markerId: taskId, deleteBranch: true, expectedCommit, force: !expectedCommit, hooks,
        killTree: killProcessTree, timeoutMs: this.options.timeoutMs, idleTimeoutMs: this.options.idleTimeoutMs,
      });
      await rm(this.metadata(taskId));
    }
    return null;
  }

  async disconnect() {
    const tasks = new Set([...this.turns.keys(), ...this.operations.keys()]);
    await Promise.allSettled([...tasks].map(id => this.stop(id)));
    await Promise.allSettled([...this.folders.keys()].map(taskId => this.cleanup({ taskId })));
  }

  private async artifacts(taskId: string, path?: string) {
    const tree = await this.workspace(taskId);
    const changed = tree.branch ? (await this.git.getDiff(tree.path, tree.baseCommit)).files
      .filter(f => f.status !== 'D').map(f => f.path) : undefined;
    if (path && changed && !changed.includes(path)) throw invalid('Not an output file');
    return { root: tree.path, excluded: tree.branch ? [] : this.excluded, changed };
  }

  private readonly handlers: Handlers = {
    collect_ops_health: async () => collectOpsHealth(),
    check_policy: async input => { this.provider(input); return null; },
    probe_providers: async ({ providerId }) => {
      const providers = this.options.providers.filter(p => !providerId || p.id === providerId);
      if (providerId && !providers.length) throw invalid('Provider not found');
      const results = await probeAllProviders(providers);
      this.options.onProbe(results);
      return results;
    },
    inspect_repository: ({ repoPath }) => this.git.inspectRepository(repository(repoPath)),
    create_workspace: input => this.operation(input.taskId, signal => this.create(input, signal)),
    get_workspace: ({ taskId }) => this.workspace(taskId),
    prepare_task: input => this.operation(input.taskId, signal => this.prepare(input, signal)),
    run_turn: async ({ taskId, sessionId, prompt }) => {
      const turn = this.turns.get(taskId);
      if (!turn || turn.id !== sessionId || turn.running) throw invalid('No idle session');
      turn.running = this.prompt(taskId, turn, prompt);
      try { await turn.running; }
      finally { turn.running = undefined; }
      return null;
    },
    close_turn: async ({ taskId, sessionId }) => { await this.stop(taskId, sessionId); return null; },
    cancel_turn: async ({ taskId }) => { await this.stop(taskId); return null; },
    verify: ({ taskId, command, timeoutMs, idleTimeoutMs }) => this.operation(taskId, async signal =>
      verify(command, (await this.workspace(taskId)).path, { signal, timeoutMs, idleTimeoutMs })),
    upload_artifact: async ({ taskId, path, offset, base64 }) => {
      if (!this.folders.has(taskId) || this.turns.has(taskId)) throw invalid('Cannot upload to this workspace');
      await writeArtifactChunk((await this.workspace(taskId)).path, path, this.excluded, offset, Buffer.from(base64, 'base64'));
      return null;
    },
    list_artifacts: async ({ taskId }) => {
      const { root, excluded, changed } = await this.artifacts(taskId);
      return listArtifacts(root, excluded, changed);
    },
    read_artifact: async ({ taskId, path }) => {
      const { root, excluded } = await this.artifacts(taskId, path);
      return readArtifact(root, path, excluded);
    },
    download_artifact: async ({ taskId, path, offset }) => {
      const { root, excluded } = await this.artifacts(taskId, path);
      return downloadArtifactChunk(root, path, excluded, offset);
    },
    checkpoint: async ({ taskId, message }) => {
      await this.git.checkpointWorktree(await this.workspace(taskId), message);
      return null;
    },
    get_diff: async ({ taskId, target }) => {
      const tree = await this.workspace(taskId);
      return this.git.getDiff(tree.path, tree.baseCommit, target);
    },
    branch_tip: async ({ taskId }) => {
      const tree = await this.workspace(taskId);
      return await this.git.branchTip(tree.repoPath, tree.branch) ?? null;
    },
    merge_task: async ({ taskId, target, strategy, message, upstream }) => {
      const worktree = await this.workspace(taskId);
      const { repoPath, branch } = worktree;
      for (const parent of upstream) {
        if (!await this.git.isIntegrated(repoPath, target, parent)) throw invalid('Merge upstream dependencies first');
      }
      await this.git.checkpointWorktree(worktree, message);
      const source = await this.git.branchTip(repoPath, branch);
      if (!source) throw invalid('Missing task branch');
      const commit = await this.git.mergeWorktree({
        repoPath, worktree, strategy, targetBranch: target, commitMessage: message, expectedSource: source,
        hasDependencies: upstream.length > 0,
      });
      return { source, commit };
    },
    cleanup: input => this.cleanup(input),
  };
}
