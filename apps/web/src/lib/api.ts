import type {
  CreateMemory, MemoryEntry, MemoryQuery, MemorySearchHit, RecallMemory, UpdateMemory,
  TaskArtifactFile, TaskArtifactContent, BriefingInput, BriefingWebhookConfig, DepartmentId, PermissionMode,
  SaveTelegramConfig, ScheduleInput, StoredBriefing, StoredSchedule, TelegramConfig, TelemetryInsights, TestTelegramConfig,
  AgentEvent, ApprovalRecord, CostSummary, DiscoveredMcpServer, McpServerConfig, NodeDescriptor, PermissionDecision,
  OperationProgress, PermissionRequest, PlanSpec, ProbeResult, Project, ProviderManifest, RoleProfile, RuleAsset,
  RepositoryInspection, SkillAsset, SubTaskSpec, TaskRecord, UsageRecord, PROTOCOL_VERSION,
} from '@agentdesk/shared';

export type {
  CreateMemory, MemoryEntry, MemoryKind, MemoryQuery, MemorySearchHit, MemorySource, RecallMemory, UpdateMemory,
} from '@agentdesk/shared';

export type NodeId = NodeDescriptor['id'];
export type Health = { ok: boolean; version: typeof PROTOCOL_VERSION; nodeId: NodeId };
export type NewProject = Pick<Project, 'name' | 'repoPath'> & Partial<Project> & { initGit?: boolean };
export type AutomationOptions = Pick<Project, 'autoReviewLoop' | 'autoReviewMaxRounds' | 'fallbackProviderIds'>;
export type ReviewOptions = AutomationOptions & { autoReviewProviderId?: string | null };
export type ProjectPatch = Partial<Pick<Project, 'name' | 'defaultBranch' | 'dataPolicy' | 'worktreeRoot' | 'workspaceMode' | 'memoryEnabled'>>
  & Omit<ReviewOptions, 'autoReviewMaxRounds'> & { autoReviewMaxRounds?: number | null; department?: DepartmentId | null;
    permissionMode?: PermissionMode | null; defaultNodeId?: NodeId | null; cloudRepoPath?: string | null };
export interface Execution { nodeId?: NodeId; useMemory?: boolean; permissionMode?: PermissionMode; verifyCommand?: string[]; budgetLimitUsd?: number }
export interface Task extends TaskRecord, Execution, AutomationOptions {
  department?: DepartmentId;
  canPrompt?: boolean;
  canOpenTerminal?: boolean;
  planId?: string;
  raceId?: string;
  mergedTargetCommit?: string;
  verificationStatus?: 'passed' | 'failed';
  autoReviewRound?: number;
  reviewSeverity?: 'pass' | 'high_or_medium' | 'unknown';
  nodeId: NodeId;
  branchName?: string;
  worktreePath?: string;
  writeScope: string[];
  autoReviewProviderId?: string;
  reviewProviderId?: string;
  reviewSummary?: string;
}
export type NewTask = Pick<Task, 'projectId' | 'title' | 'prompt' | 'roleProfileId' | 'department'>
  & Execution & ReviewOptions & { providerId: string; writeScope?: string[] };
export type NewRace = Omit<NewTask, 'providerId'> & { providerIds: string[] };
export interface Plan {
  id: string;
  projectId: string;
  objective: string;
  plannerProviderId?: string;
  spec: PlanSpec;
  status: 'draft' | 'running' | 'reviewing' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
}
export type NewPlan = Pick<Plan, 'projectId' | 'objective' | 'plannerProviderId'> &
  Partial<Pick<PlanSpec, 'id' | 'sharedContracts' | 'scopeConflicts'>> & {
    subtasks: (Omit<SubTaskSpec, 'dependsOn'> & { dependsOn?: string[] })[];
  };
export type PlanOptions = Execution & ReviewOptions & { defaultProviderId?: string; roleProfileId?: string };
export type TaskEvent = { seq: number; event: AgentEvent };
export interface Diff {
  files: { path: string; status: string; additions: number; deletions: number }[];
  patch: string;
  isClean: boolean;
}
export type Terminal = { command: string; args: string[]; cwd: string; shell: false };
export type MergeOptions = { strategy: 'squash' | 'merge'; commitMessage?: string; cleanup?: boolean };
export type Channel = 'desktop' | 'mobile' | 'api';
export type Decision = Pick<PermissionDecision, 'decision'> & Partial<PermissionDecision> & { decidedVia?: Channel };
export interface Approval extends ApprovalRecord {
  createdAt: string;
  decidedAt?: string;
  decidedVia?: Channel | 'policy';
}
export interface Assets {
  rules: RuleAsset[];
  skills: SkillAsset[];
  mcps: McpServerConfig[];
  profiles: RoleProfile[];
}
export interface Bootstrap {
  health: Health;
  nodes: NodeDescriptor[];
  providers: ProviderManifest[];
  projects: Project[];
  tasks: Task[];
  pending: PermissionRequest[];
  schedules: StoredSchedule[];
  briefings: StoredBriefing[];
  assets: Assets;
}
export type WritableGroup = Exclude<keyof Assets, 'skills'>;
export type Asset<G extends WritableGroup = WritableGroup> = Assets[G][number];
export type Usage = UsageRecord & {
  projectId: string; source: 'acp' | 'headless' | 'claude-jsonl' | 'codex-jsonl';
};
export interface Summary extends CostSummary {
  byProject: Record<string, CostSummary>;
  byTask: Record<string, CostSummary>;
  byProvider: Record<string, CostSummary>;
}
type UsageFilter = { projectId?: string; providerId?: string; taskId?: string; since?: string; limit?: number };
type Issue = { path: (string | number)[]; code: string };
type Operation<T> = OperationProgress & {
  result?: T; httpStatus?: number; error?: { message: string; code: string; issues?: Issue[] };
};

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly issues: Issue[] = []) {
    super(message);
  }
}
function query(params: Record<string, string | number | boolean | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  return search.size ? '?' + search.toString() : '';
}
function segment(id: string) {
  if (!id.trim() || id === '.' || id === '..') throw new Error('标识符无效');
  return encodeURIComponent(id);
}
const taskPath = (id: string) => '/tasks/' + segment(id);

export function createApi(token = '') {
  // Keep the key across ambiguous network failures (including polling). A
  // confirmed result ends that action so intentional repeats get a fresh key.
  const retries = new Map<string, { key: string; expires: number }>();
  async function request<T>(path: string, method = 'GET', body?: unknown, background = false): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    if (background) headers.set('Prefer', 'respond-async');
    const payload = JSON.stringify(body);
    const signature = method === 'POST' && !['/providers/probe', '/projects/inspect-repo', '/memories/recall'].includes(path)
      ? path + '\n' + payload : '';
    if (signature) {
      const previous = retries.get(signature);
      const key = previous && previous.expires > Date.now() ? previous.key : crypto.getRandomValues(new Uint32Array(4)).join('-');
      headers.set('Idempotency-Key', key);
      retries.set(signature, { key, expires: Date.now() + 30 * 60_000 });
      if (retries.size > 64) retries.delete(retries.keys().next().value!);
    }
    const response = await fetch('/api/v1' + path, {
      method, headers, body: payload, cache: 'no-store', redirect: 'error',
      signal: method === 'GET' ? AbortSignal.timeout(15_000) : undefined,
    });
    if (response.status === 204) return undefined as T;
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || (data === null && path !== '/briefings/webhook')) {
      if (response.status >= 400 && response.status < 500) retries.delete(signature);
      const detail = data as { code?: string; error?: string; message?: string; issues?: Issue[] } | null;
      throw new ApiError(response.status, detail?.code ?? detail?.error ?? 'HTTP_ERROR',
        detail?.message ?? '服务未返回有效数据，请检查连接', Array.isArray(detail?.issues) ? detail.issues : []);
    }
    if (background && response.status === 202) {
      let operation = data as Operation<T>;
      const poll = '/operations/' + segment(operation.operationId);
      while (operation.status === 'running') {
        await new Promise(resolve => setTimeout(resolve, 750));
        operation = await request<Operation<T>>(poll);
      }
      retries.delete(signature);
      if (operation.status !== 'completed' || operation.result === undefined) {
        const error = operation.error;
        throw new ApiError(operation.httpStatus ?? 500, error?.code ?? 'OPERATION_FAILED',
          error?.message ?? '后台操作失败', error?.issues);
      }
      return operation.result;
    }
    retries.delete(signature);
    return data as T;
  }

  return {
    bootstrap: () => request<Bootstrap>('/bootstrap'),
    health: () => request<Health>('/health'),
    nodes: () => request<NodeDescriptor[]>('/nodes'),
    providers: () => request<ProviderManifest[]>('/providers'),
    probe: (providerId?: string, nodeId?: NodeId) => request<Record<string, ProbeResult>>('/providers/probe', 'POST', { providerId, nodeId }),
    projects: () => request<Project[]>('/projects'),
    inspectRepository: (repoPath: string, nodeId?: NodeId) => request<RepositoryInspection>('/projects/inspect-repo', 'POST', { repoPath, nodeId }),
    createProject: (data: NewProject) => request<Project>('/projects', 'POST', data),
    updateProject: (id: string, patch: ProjectPatch) => request<Project>('/projects/' + segment(id), 'PATCH', patch),
    deleteProject: (id: string) => request<void>('/projects/' + segment(id), 'DELETE'),
    memories: (filter: MemoryQuery = {}) => request<MemorySearchHit[]>('/memories' + query(filter)),
    memory: (id: string) => request<MemoryEntry>('/memories/' + segment(id)),
    createMemory: (data: CreateMemory) => request<MemoryEntry>('/memories', 'POST', data),
    updateMemory: (id: string, patch: UpdateMemory) => request<MemoryEntry>('/memories/' + segment(id), 'PATCH', patch),
    deleteMemory: (id: string) => request<void>('/memories/' + segment(id), 'DELETE'),
    recallMemories: (data: RecallMemory) => request<{ hits: MemorySearchHit[]; context: string }>('/memories/recall', 'POST', data),
    backfillMemories: (data: { projectId?: string } = {}) =>
      request<{ tasksIndexed: number; briefingsIndexed: number; skipped: number; totalMemories: number }>('/memories/backfill', 'POST', data),
    schedules: (projectId?: string) => request<StoredSchedule[]>('/schedules' + query({ projectId })),
    createSchedule: (data: ScheduleInput) => request<StoredSchedule>('/schedules', 'POST', data),
    updateSchedule: (id: string, data: Partial<ScheduleInput>) => request<StoredSchedule>('/schedules/' + segment(id), 'PUT', data),
    deleteSchedule: (id: string) => request<void>('/schedules/' + segment(id), 'DELETE'),
    runSchedule: (id: string) => request<StoredSchedule>('/schedules/' + segment(id) + '/run', 'POST', {}, true),
    briefings: (projectId?: string, limit = 30) => request<StoredBriefing[]>('/briefings' + query({ projectId, limit })),
    generateBriefing: (data: BriefingInput = {}) => request<StoredBriefing>('/briefings/generate', 'POST', data, true),
    deleteBriefing: (id: string) => request<void>('/briefings/' + segment(id), 'DELETE'),
    webhook: () => request<BriefingWebhookConfig | null>('/briefings/webhook'),
    saveWebhook: (data: BriefingWebhookConfig) => request<BriefingWebhookConfig>('/briefings/webhook', 'PUT', data),
    testWebhook: (data: BriefingWebhookConfig) => request<Pick<StoredBriefing, 'webhookStatus' | 'webhookError'>>(
      '/briefings/webhook/test', 'POST', data),
    telegram: () => request<TelegramConfig>('/briefings/telegram'),
    saveTelegram: (data: SaveTelegramConfig) => request<TelegramConfig>('/briefings/telegram', 'PUT', data),
    testTelegram: (data: TestTelegramConfig) => request<Pick<StoredBriefing, 'webhookStatus' | 'webhookError'>>(
      '/briefings/telegram/test', 'POST', data),
    plans: (projectId?: string) => request<Plan[]>('/plans' + query({ projectId })),
    createPlan: (data: NewPlan) => request<Plan>('/plans', 'POST', data),
    generatePlan: (data: { projectId: string; objective: string; plannerProviderId: string; useMemory?: boolean }) =>
      request<Plan>('/plans/generate', 'POST', data, true),
    dispatchPlan: (id: string, data: PlanOptions = {}) =>
      request<{ tasks: Task[] }>('/plans/' + segment(id) + '/dispatch', 'POST', data),
    tasks: (filter: { projectId?: string; planId?: string; raceId?: string } = {}) => request<Task[]>('/tasks' + query(filter)),
    dispatchTask: (data: NewTask) => request<Task>('/tasks', 'POST', data),
    dispatchRace: (data: NewRace) => request<{ raceId: string; tasks: Task[] }>('/races', 'POST', data),
    adoptRace: (raceId: string, data: MergeOptions & { winnerTaskId: string; cleanupLosers?: boolean }) =>
      request<{ task: Task; commit: string; cleanedTaskIds: string[] }>('/races/' + segment(raceId) + '/adopt', 'POST', data, true),
    task: (id: string) => request<Task>(taskPath(id)),
    updateTask: (id: string, patch: { department?: DepartmentId | null; permissionMode?: PermissionMode | null }) =>
      request<Task>(taskPath(id), 'PATCH', patch),
    deleteTask: (id: string, cleanup = false) => request<void>(taskPath(id) + (cleanup ? '?cleanup=1' : ''), 'DELETE'),
    events: (id: string, filter: { afterSeq?: number; beforeSeq?: number; limit?: number } = {}) =>
      request<TaskEvent[]>(taskPath(id) + '/events' + query({ ...filter, limit: filter.limit ?? 200 })),
    artifacts: (id: string) => request<{ files: TaskArtifactFile[]; archivedDir?: string }>(taskPath(id) + '/artifacts'),
    artifactContent: (id: string, path: string) => request<TaskArtifactContent>(taskPath(id) + '/artifacts/content' + query({ path })),
    artifactChunk: (id: string, path: string, offset: number) =>
      request<{ sizeBytes: number; updatedAt: string; base64: string }>(taskPath(id) + '/artifacts/download' + query({ path, offset })),
    diff: (id: string) => request<Diff>(taskPath(id) + '/diff'),
    prompt: (id: string, prompt: string, options?: ReviewOptions & { providerId?: string }) =>
      request<{ queued: true; mode?: 'queued' | 'revise' }>(taskPath(id) + '/prompt', 'POST', { prompt, ...options }),
    cancel: (id: string) => request<Task>(taskPath(id) + '/cancel', 'POST', {}),
    review: (id: string, reviewerProviderId: string) =>
      request<Task>(taskPath(id) + '/review', 'POST', { reviewerProviderId }, true),
    translateReview: (id: string, providerId?: string) =>
      request<Task>(taskPath(id) + '/review/translate', 'POST', providerId ? { providerId } : {}, true),
    merge: (id: string, data: MergeOptions) =>
      request<{ task: Task; commit: string }>(taskPath(id) + '/merge', 'POST', data, true),
    terminal: (id: string) => request<Terminal>(taskPath(id) + '/terminal'),
    approvals: (taskId?: string) =>
      request<{ pending: PermissionRequest[]; history: Approval[] }>('/approvals' + query({ taskId, status: 'pending' })),
    decide: (id: string, data: Decision) =>
      request<Approval>('/approvals/' + segment(id) + '/decide', 'POST', data),
    installDepartment: (id: DepartmentId) =>
      request<{ departmentId: DepartmentId; rule: RuleAsset; mcps: McpServerConfig[]; profile: RoleProfile }>(
        '/departments/' + segment(id) + '/install', 'POST', {}),
    assets: () => request<Assets>('/assets'),
    discoverMcps: () => request<{ discovered: DiscoveredMcpServer[] }>('/assets/mcps/discover'),
    saveAsset: <G extends WritableGroup>(group: G, value: Asset<G>, createOnly = false) =>
      request<Asset<G>>('/assets/' + group + '/' + segment(value.id) + (createOnly ? '?createOnly=1' : ''), 'PUT', value),
    deleteAsset: (group: WritableGroup, id: string) => request<void>('/assets/' + group + '/' + segment(id), 'DELETE'),
    summary: (filter: UsageFilter = {}) => request<Summary>('/telemetry/summary' + query(filter)),
    usage: (filter: UsageFilter = {}) => request<Usage[]>('/telemetry/usage' + query(filter)),
    insights: (filter: { projectId?: string; providerId?: string; days?: number } = {}) =>
      request<TelemetryInsights>('/telemetry/insights' + query(filter)),
  };
}
export type Api = ReturnType<typeof createApi>;
