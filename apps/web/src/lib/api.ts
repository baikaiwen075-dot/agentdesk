import type {
  AgentEvent, ApprovalRecord, CostSummary, McpServerConfig, NodeDescriptor, PermissionDecision,
  PermissionRequest, PlanSpec, ProbeResult, Project, ProviderManifest, RoleProfile, RuleAsset,
  SkillAsset, SubTaskSpec, TaskRecord, UsageRecord, PROTOCOL_VERSION,
} from '@agentdesk/shared';

export type NodeId = NodeDescriptor['id'];
export type Health = { ok: true; version: typeof PROTOCOL_VERSION; nodeId: NodeId };
export type NewProject = Pick<Project, 'name' | 'repoPath'> & Partial<Project>;
export interface Execution { verifyCommand?: string[]; budgetLimitUsd?: number }
export interface Task extends TaskRecord, Execution {
  planId?: string;
  nodeId: NodeId;
  branchName?: string;
  worktreePath?: string;
  writeScope: string[];
  reviewSummary?: string;
}
export type NewTask = Pick<Task, 'projectId' | 'title' | 'prompt' | 'roleProfileId'>
  & Execution & { providerId: string; writeScope?: string[] };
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
export type PlanOptions = Execution & { defaultProviderId?: string; roleProfileId?: string };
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
type UsageFilter = { projectId?: string; providerId?: string; taskId?: string };
type Issue = { path: (string | number)[]; code: string };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly issues: Issue[] = []) {
    super(message);
  }
}
function query(params: Record<string, string | number | undefined>) {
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
  async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' });
    if (token) headers.set('Authorization', 'Bearer ' + token);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch('/api/v1' + path, {
      method, headers, body: JSON.stringify(body), cache: 'no-store', redirect: 'error',
    });
    if (response.status === 204) return undefined as T;
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || data === null) {
      const detail = data as { code?: string; message?: string; issues?: Issue[] } | null;
      throw new ApiError(response.status, detail?.code ?? 'HTTP_ERROR',
        detail?.message ?? '服务未返回有效数据，请检查连接', Array.isArray(detail?.issues) ? detail.issues : []);
    }
    return data as T;
  }

  return {
    health: () => request<Health>('/health'),
    nodes: () => request<NodeDescriptor[]>('/nodes'),
    providers: () => request<ProviderManifest[]>('/providers'),
    probe: (providerId?: string) => request<Record<string, ProbeResult>>('/providers/probe', 'POST', { providerId }),
    projects: () => request<Project[]>('/projects'),
    createProject: (data: NewProject) => request<Project>('/projects', 'POST', data),
    deleteProject: (id: string) => request<void>('/projects/' + segment(id), 'DELETE'),
    plans: (projectId?: string) => request<Plan[]>('/plans' + query({ projectId })),
    createPlan: (data: NewPlan) => request<Plan>('/plans', 'POST', data),
    generatePlan: (data: { projectId: string; objective: string; plannerProviderId: string }) =>
      request<Plan>('/plans/generate', 'POST', data),
    dispatchPlan: (id: string, data: PlanOptions = {}) =>
      request<{ tasks: Task[] }>('/plans/' + segment(id) + '/dispatch', 'POST', data),
    tasks: (filter: { projectId?: string; planId?: string } = {}) => request<Task[]>('/tasks' + query(filter)),
    dispatchTask: (data: NewTask) => request<Task>('/tasks', 'POST', data),
    task: (id: string) => request<Task>(taskPath(id)),
    events: (id: string, filter: { afterSeq?: number; limit?: number } = {}) =>
      request<TaskEvent[]>(taskPath(id) + '/events' + query(filter)),
    diff: (id: string) => request<Diff>(taskPath(id) + '/diff'),
    prompt: (id: string, prompt: string) => request<{ queued: true }>(taskPath(id) + '/prompt', 'POST', { prompt }),
    cancel: (id: string) => request<Task>(taskPath(id) + '/cancel', 'POST', {}),
    review: (id: string, reviewerProviderId: string) =>
      request<Task>(taskPath(id) + '/review', 'POST', { reviewerProviderId }),
    merge: (id: string, data: MergeOptions) =>
      request<{ task: Task; commit: string }>(taskPath(id) + '/merge', 'POST', data),
    terminal: (id: string) => request<Terminal>(taskPath(id) + '/terminal'),
    approvals: (taskId?: string) =>
      request<{ pending: PermissionRequest[]; history: Approval[] }>('/approvals' + query({ taskId })),
    decide: (id: string, data: Decision) =>
      request<Approval>('/approvals/' + segment(id) + '/decide', 'POST', data),
    assets: () => request<Assets>('/assets'),
    saveAsset: <G extends WritableGroup>(group: G, value: Asset<G>) =>
      request<Asset<G>>('/assets/' + group + '/' + segment(value.id), 'PUT', value),
    deleteAsset: (group: WritableGroup, id: string) => request<void>('/assets/' + group + '/' + segment(id), 'DELETE'),
    summary: (filter: UsageFilter = {}) => request<Summary>('/telemetry/summary' + query(filter)),
    usage: (filter: UsageFilter = {}) => request<Usage[]>('/telemetry/usage' + query(filter)),
  };
}
export type Api = ReturnType<typeof createApi>;
