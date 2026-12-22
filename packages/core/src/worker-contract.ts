import { z } from 'zod';
import {
  CollectedPipelineResultSchema, DataPolicySchema, McpServerConfigSchema, ProjectSchema, RoleProfileSchema, RuleAssetSchema,
  SubTaskSpecSchema, TaskArtifactContentSchema, TaskArtifactFileSchema, VerifyCommandSchema,
  type AgentEvent, type NodeId, type PermissionDecision, type ProbeResult, type RepositoryInspection,
} from '@agentdesk/shared';

const text = z.string().min(1);
const id = z.string().uuid();
const count = z.number().int().safe().nonnegative();
const task = z.object({ taskId: id }).strict();
const session = task.extend({ sessionId: id });
const worktree = z.object({ repoPath: text, path: text, branch: z.string(), baseCommit: z.string() }).strict();
const file = task.extend({ path: TaskArtifactFileSchema.shape.path });
const chunk = z.string().max(700_000).regex(/^[A-Za-z0-9+/]*={0,2}$/);
const probe = z.object({
  available: z.boolean(), executablePath: text.optional(), version: text.optional(), diagnostic: z.string().optional(),
}).strict();
const repoPath = ProjectSchema.shape.cloudRepoPath.unwrap();
const assets = z.object({
  profile: RoleProfileSchema, rules: z.array(RuleAssetSchema), servers: z.array(McpServerConfigSchema),
  secrets: z.record(z.string()), contract: z.string(),
  skills: z.array(z.object({
    id: text, files: z.array(z.object({ path: TaskArtifactFileSchema.shape.path, content: z.string() }).strict()),
  }).strict()),
}).strict();
export type PortableAssets = z.infer<typeof assets>;

function method<I extends z.ZodTypeAny, O extends z.ZodTypeAny>(input: I, output: O) { return { input, output }; }
const ok = z.null();
const parent = z.object({
  branchName: text, mergedTargetCommit: text.optional(), mergedSourceCommit: text.optional(), worktreePath: text.optional(),
}).strict();

// Validate both halves at the network boundary. Only the worker chooses executables and checkout paths.
export const workerMethods = {
  collect_ops_health: method(z.object({}).strict(), CollectedPipelineResultSchema),
  check_policy: method(z.object({ providerId: text, projectPolicy: DataPolicySchema }).strict(), ok),
  probe_providers: method(z.object({ providerId: text.optional() }).strict(), z.record(probe)),
  inspect_repository: method(z.object({ repoPath }).strict(), z.object({
    exists: z.boolean(), isDirectory: z.boolean(), isRepo: z.boolean(), hasCommits: z.boolean(), currentBranch: text.optional(),
  }).strict()),
  create_workspace: method(task.extend({
    repoPath: repoPath.optional(), defaultBranch: text, hooks: ProjectSchema.shape.hooks, parents: z.array(id),
  }), worktree),
  get_workspace: method(task, worktree),
  prepare_task: method(task.extend({
    providerId: text, projectPolicy: DataPolicySchema, writeScope: SubTaskSpecSchema.shape.writeScope,
    resumeSessionId: text.optional(),
    assets: assets.optional(), timeoutMs: count.optional(), idleTimeoutMs: count.optional(),
  }), z.object({ sessionId: id, providerSessionId: text.optional(), resumed: z.boolean().optional(), worktree }).strict()),
  run_turn: method(session.extend({ prompt: text }), ok),
  close_turn: method(session, ok),
  cancel_turn: method(task, ok),
  verify: method(task.extend({ command: VerifyCommandSchema, timeoutMs: count.optional(), idleTimeoutMs: count.optional() }),
    z.object({ code: z.number().nullable(), output: z.string() }).strict()),
  list_artifacts: method(task, z.array(TaskArtifactFileSchema)),
  read_artifact: method(file, TaskArtifactContentSchema),
  download_artifact: method(file.extend({ offset: count }), z.object({ sizeBytes: count, updatedAt: text, base64: chunk }).strict()),
  upload_artifact: method(file.extend({ offset: count, base64: chunk }), ok),
  checkpoint: method(task.extend({ message: text }), ok),
  get_diff: method(task.extend({ target: text.optional() }), z.object({
    files: z.array(z.object({ path: text, status: text, additions: count, deletions: count }).strict()),
    patch: z.string(), isClean: z.boolean(),
  }).strict()),
  branch_tip: method(task, text.nullable()),
  merge_task: method(task.extend({
    target: text, strategy: z.enum(['merge', 'squash']), message: text, upstream: z.array(parent),
  }), z.object({ source: text, commit: text }).strict()),
  cleanup: method(task.extend({ expectedCommit: text.optional(), hooks: ProjectSchema.shape.hooks }), ok),
};
export type WorkerMethod = keyof typeof workerMethods;
export type WorkerInput<M extends WorkerMethod> = z.output<typeof workerMethods[M]['input']>;
export type WorkerOutput<M extends WorkerMethod> = z.output<typeof workerMethods[M]['output']>;
export type ProviderProbeResult = ProbeResult & { providerId: string };

export interface RemoteWorkerTransport {
  isNodeOnline(node: NodeId): boolean;
  probeProviders(node: NodeId, providerId?: string): Promise<ProviderProbeResult[]>;
  inspectRepository(node: NodeId, repoPath: string): Promise<RepositoryInspection>;
  call<M extends WorkerMethod>(node: NodeId, method: M, input: WorkerInput<M>): Promise<WorkerOutput<M>>;
  listen(sessionId: string, receive: (event: AgentEvent) => void): () => void;
  decide(node: NodeId, decision: PermissionDecision): void;
}
