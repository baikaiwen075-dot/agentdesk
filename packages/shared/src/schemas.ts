import { z } from 'zod';
import { isValidCronExpression } from './cron.js';
import {
  COLLECTOR_MODES, PIPELINE_SEVERITIES,
  BILLING_MODES, DATA_POLICIES, INTEGRATION_TIERS, PERMISSION_MODES, PROTOCOL_VERSION, RISK_LEVELS, TASK_STATUSES,
} from './constants.js';

const text = z.string().regex(/\S/, 'Expected non-blank text');
const providerId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Expected a provider slug');
const timestamp = z.string().datetime({ offset: true });
const count = z.number().int().safe().nonnegative();
const usd = z.number().finite().nonnegative();
const unique = (values: string[]) => new Set(values).size === values.length;
const ids = z.array(text).refine(unique, 'Duplicate identifier');

// Use the same repository-relative spelling on Windows and POSIX.
const relativePath = text.refine(
  (path) => !/[:\\\x00-\x1f]/.test(path) && path.split('/').every(
    (part) => part.length > 0 && !/[. ]$/.test(part) && part.toLowerCase() !== '.git',
  ),
  'Expected a repository-relative path with portable components',
);
const configPath = relativePath.refine((path) => !/[<>"|?*]/.test(path), 'Expected a literal config target');
const command = z.object({
  command: text.refine((value) => !/[\r\n\x00]/.test(value), 'Invalid executable name'),
  args: z.array(z.string().refine((arg) => !arg.includes('\0'), 'Invalid argument')).default([]),
}).strict();

export const IntegrationTierSchema = z.enum(INTEGRATION_TIERS);
export type IntegrationTier = z.infer<typeof IntegrationTierSchema>;
export const BillingModeSchema = z.enum(BILLING_MODES);
export type BillingMode = z.infer<typeof BillingModeSchema>;
export const DataPolicySchema = z.enum(DATA_POLICIES);
export type DataPolicy = z.infer<typeof DataPolicySchema>;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export const PermissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;
export const PERMISSION_MODE_META: Record<PermissionMode, { label: string; shortLabel: string; description: string }> = {
  review: {
    label: '请求人工审查',
    shortLabel: '请求审查',
    description: '在沙盒中运行；执行命令、联网或范围外写入前询问',
  },
  auto: {
    label: '智能自动',
    shortLabel: '智能自动',
    description: '自动放行工作区内读写、常规命令与联网，仅询问越界或高风险操作',
  },
  full_access: {
    label: '完全访问（无限制）',
    shortLabel: '完全访问',
    description: '无限制自动运行所有命令、联网与读写（仍拦截宿主机核心私钥访问）',
  },
};
export const RiskLevelSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ProviderManifestSchema = z.object({
  id: providerId,
  displayName: text,
  tier: IntegrationTierSchema,
  acp: command.extend({
    transport: z.literal('stdio'),
    npmPackage: text.optional(),
  }),
  // A headless invocation appends the prompt as one additional argv element.
  headless: command.nullable(),
  configTargets: z.object({
    rulesFile: configPath,
    skillsDir: configPath,
    mcpFormat: z.enum([
      'antigravity-json', 'claude-json', 'codex-toml', 'gemini-json', 'dsh-cordis-yaml', 'muse-json',
    ]),
  }).strict(),
  defaults: z.object({
    billingMode: BillingModeSchema,
    dataPolicy: DataPolicySchema,
    pricingPer1MTokens: z.object({
      inputUsd: usd,
      outputUsd: usd,
      cacheReadUsd: usd.optional(),
      cacheWriteUsd: usd.optional(),
    }).strict().optional(),
  }).strict(),
  probe: command.optional(),
}).strict();
export type ProviderManifest = z.infer<typeof ProviderManifestSchema>;

export const TokenUsageSchema = z.object({
  /** Uncached input only. Cache reads and writes are separate billable buckets. */
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count.optional(),
  cacheWriteTokens: count.optional(),
  contextUsed: count.optional(),
  contextSize: count.optional(),
  /** Increment since the previous cumulative USD reading in this session. */
  directCostUsd: usd.optional(),
}).strict();
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const PermissionActionTypeSchema = z.enum([
  'read_file', 'write_file', 'delete_file', 'run_command', 'network', 'mcp_call', 'git_commit', 'git_push',
]);
export type PermissionActionType = z.infer<typeof PermissionActionTypeSchema>;

const eventContext = { taskId: text, sessionId: text, timestamp };
export const PermissionRequestSchema = z.object({
  ...eventContext,
  id: text,
  action: PermissionActionTypeSchema,
  risk: RiskLevelSchema,
  description: text,
  targetPath: text.optional(),
  additionalPaths: z.array(text).optional(),
  command: text.optional(),
}).strict();
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const PermissionDecisionSchema = z.object({
  requestId: text,
  decision: z.enum(['allow', 'deny']),
  decidedBy: text,
  decidedAt: timestamp,
  reason: text.optional(),
}).strict();
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

// JSON travels over the relay. Even inside an open-ended RPC result, undefined is not a value.
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const jsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonValue), z.record(jsonValue),
]));
export { jsonValue as JsonValueSchema };

export const AgentEventKindSchema = z.enum([
  'status', 'message', 'tool_call', 'tool_result', 'usage', 'permission_request', 'diagnostic',
]);
export type AgentEventKind = z.infer<typeof AgentEventKindSchema>;

export const AgentEventSchema = z.discriminatedUnion('kind', [
  z.object({ ...eventContext, kind: z.literal('status'), status: TaskStatusSchema }).strict(),
  z.object({
    ...eventContext, kind: z.literal('message'), text: z.string(),
    channel: z.enum(['output', 'thought', 'plan']).optional(),
  }).strict(),
  z.object({
    ...eventContext, kind: z.literal('tool_call'), callId: text, name: text, input: jsonValue,
  }).strict(),
  z.object({
    ...eventContext, kind: z.literal('tool_result'), callId: text, output: jsonValue, isError: z.boolean(),
  }).strict(),
  z.object({ ...eventContext, kind: z.literal('usage'), usage: TokenUsageSchema }).strict(),
  PermissionRequestSchema.extend({ kind: z.literal('permission_request') }),
  z.object({
    ...eventContext, kind: z.literal('diagnostic'), level: z.enum(['info', 'warning', 'error']), message: text,
  }).strict(),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const NodeIdSchema = z.enum(['local-win', 'oci-phoenix']);
export type NodeId = z.infer<typeof NodeIdSchema>;
export function peerNodeId(id: NodeId): NodeId {
  return id === 'local-win' ? 'oci-phoenix' : 'local-win';
}
const nodeId = NodeIdSchema;

export const SubTaskSpecSchema = z.object({
  nodeId: nodeId.optional(),
  id: text,
  title: text,
  prompt: text,
  providerId: providerId.optional(),
  roleProfileId: text.optional(),
  dependsOn: ids.default([]),
  writeScope: z.array(relativePath),
}).strict();
export type SubTaskSpec = z.infer<typeof SubTaskSpecSchema>;

export const SharedContractSchema = z.object({
  id: text,
  description: text,
  paths: z.array(relativePath).min(1),
}).strict();
export type SharedContract = z.infer<typeof SharedContractSchema>;

export const ScopeConflictSchema = z.object({
  path: relativePath,
  subtaskIds: z.array(text).min(2).refine(unique, 'A conflict needs distinct subtasks'),
}).strict();
export type ScopeConflict = z.infer<typeof ScopeConflictSchema>;

// Use the same case-insensitive subtree comparison for plan previews and dispatch.
export function detectScopeConflicts(tasks: readonly Pick<SubTaskSpec, 'id' | 'dependsOn' | 'writeScope'>[]): ScopeConflict[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const prepared = tasks.map(task => {
    const ancestors = new Set<string>();
    const stack = [...task.dependsOn];
    while (stack.length) {
      const id = stack.pop()!;
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      stack.push(...(byId.get(id)?.dependsOn ?? []));
    }
    const scope = task.writeScope.map(path => ({
      path, key: path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase(),
    }));
    return { id: task.id, ancestors, scope };
  });
  const conflicts: ScopeConflict[] = [];
  for (const [i, a] of prepared.entries()) {
    for (let j = i + 1; j < prepared.length; j++) {
      const b = prepared[j]!;
      if (a.ancestors.has(b.id) || b.ancestors.has(a.id)) continue;
      const paths = new Set<string>();
      for (const left of a.scope) for (const right of b.scope) {
        if (left.key === right.key || left.key.startsWith(right.key + '/')) paths.add(left.path);
        else if (right.key.startsWith(left.key + '/')) paths.add(right.path);
      }
      for (const path of paths) conflicts.push({ path, subtaskIds: [a.id, b.id] });
    }
  }
  return conflicts;
}

export const PlanSpecSchema = z.object({
  id: text,
  projectId: text,
  objective: text,
  subtasks: z.array(SubTaskSpecSchema).min(1),
  sharedContracts: z.array(SharedContractSchema).default([]),
  scopeConflicts: z.array(ScopeConflictSchema).default([]),
}).strict().superRefine((plan, ctx) => {
  const subtaskIds = plan.subtasks.map((task) => task.id);
  const knownIds = new Set(subtaskIds);
  if (knownIds.size !== subtaskIds.length) {
    ctx.addIssue({ code: 'custom', path: ['subtasks'], message: 'Duplicate subtask ID' });
    return;
  }
  if (!unique(plan.sharedContracts.map((contract) => contract.id))) {
    ctx.addIssue({ code: 'custom', path: ['sharedContracts'], message: 'Duplicate shared contract ID' });
  }
  for (const [i, conflict] of plan.scopeConflicts.entries()) {
    if (conflict.subtaskIds.some((id) => !knownIds.has(id))) {
      ctx.addIssue({ code: 'custom', path: ['scopeConflicts', i, 'subtaskIds'], message: 'Unknown subtask' });
    }
  }

  // Walk the dependency graph from its roots. Blocked vertices at the end form or depend on a cycle.
  const graph = new Map(plan.subtasks.map((task) => [
    task.id, { remaining: task.dependsOn.length, dependents: new Array<string>() },
  ]));
  for (const [i, task] of plan.subtasks.entries()) {
    for (const id of task.dependsOn) {
      const dependency = graph.get(id);
      if (!dependency) {
        ctx.addIssue({ code: 'custom', path: ['subtasks', i, 'dependsOn'], message: 'Unknown dependency' });
        return;
      }
      dependency.dependents.push(task.id);
    }
  }
  const ready = plan.subtasks.filter((task) => task.dependsOn.length === 0).map((task) => task.id);
  for (const id of ready) {
    for (const next of graph.get(id)!.dependents) {
      const dependent = graph.get(next)!;
      dependent.remaining -= 1;
      if (dependent.remaining === 0) ready.push(next);
    }
  }
  if (ready.length !== graph.size) {
    ctx.addIssue({ code: 'custom', path: ['subtasks'], message: 'Cyclic subtask dependencies' });
  }
});
export type PlanSpec = z.infer<typeof PlanSpecSchema>;

const template = z.string().refine(
  (value) => !value.includes('\0') && !value.replace(/\$\{secret:[A-Za-z_][A-Za-z0-9_]*\}/g, '').includes('${'),
  'Invalid template. Use a named secret reference such as ${secret:API_KEY}',
);
const envMap = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), template);
export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  command.extend({ id: text, transport: z.literal('stdio'), env: envMap }),
  z.object({
    id: text,
    transport: z.literal('streamable_http'),
    url: z.string().url().regex(/^https?:\/\//i, 'Expected an HTTP(S) endpoint'),
    headers: z.record(text, template).optional(),
  }).strict(),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const RuleAssetSchema = z.object({ id: text, name: text, content: text }).strict();
export type RuleAsset = z.infer<typeof RuleAssetSchema>;
export const SkillAssetSchema = z.object({ id: text, name: text, sourceDir: text }).strict();
export type SkillAsset = z.infer<typeof SkillAssetSchema>;

const policyAction = z.enum(['allow', 'ask', 'deny']);
export const RoleProfileSchema = z.object({
  id: text,
  name: text,
  ruleIds: ids.default([]),
  skillIds: ids.default([]),
  mcpServerIds: ids.default([]),
  permissionPolicy: z.object({ low: policyAction, medium: policyAction, high: policyAction }).strict(),
}).strict();
export type RoleProfile = z.infer<typeof RoleProfileSchema>;

export const WorktreeHookConfigSchema = z.object({
  setup: z.array(command).default([]),
  cleanup: z.array(command).default([]),
}).strict();
export type WorktreeHookConfig = z.infer<typeof WorktreeHookConfigSchema>;

const automation = {
  autoReviewLoop: z.boolean().optional(),
  autoReviewMaxRounds: z.number().int().min(1).max(5).optional(),
  fallbackProviderIds: z.array(providerId).refine(unique, 'Duplicate fallback provider').optional(),
};
export const DEPARTMENTS = ['software', 'intelligence', 'learning', 'content', 'operations', 'admin'] as const;
export const DepartmentIdSchema = z.enum(DEPARTMENTS);
export type DepartmentId = z.infer<typeof DepartmentIdSchema>;
export const DEPARTMENT_LABELS: Record<DepartmentId, string> = {
  software: '软件研发部', intelligence: '情报研究部', learning: '学习事务部',
  content: '内容生产部', operations: '基础设施部', admin: '行政事务部',
};

export const MEMORY_KINDS = ['decision', 'fact', 'preference', 'lesson', 'artifact_summary', 'briefing', 'manual'] as const;
export const MEMORY_SOURCES = ['manual', 'auto_task', 'auto_review', 'auto_briefing'] as const;
export const MemoryKindSchema = z.enum(MEMORY_KINDS);
export const MemorySourceSchema = z.enum(MEMORY_SOURCES);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;
export type MemorySource = z.infer<typeof MemorySourceSchema>;

const memoryScope = { projectId: text.optional(), department: DepartmentIdSchema.optional() };
export const CreateMemorySchema = z.object({
  ...memoryScope, kind: MemoryKindSchema.default('manual'), title: text.max(240), content: text.max(16_000),
  tags: z.array(z.string().trim().min(1)).max(24).refine(unique, 'Duplicate tag').default([]),
  pinned: z.boolean().default(false), archived: z.boolean().default(false),
}).strict();
export type CreateMemory = z.input<typeof CreateMemorySchema>;
export const UpdateMemorySchema = CreateMemorySchema.partial().extend({
  projectId: memoryScope.projectId.nullable(), department: memoryScope.department.nullable(),
});
export type UpdateMemory = z.infer<typeof UpdateMemorySchema>;
export const MemoryEntrySchema = CreateMemorySchema.extend({
  id: text, taskId: text.optional(), briefingId: text.optional(), kind: MemoryKindSchema, source: MemorySourceSchema,
  recallCount: count.default(0), lastRecalledAt: timestamp.optional(), createdAt: timestamp, updatedAt: timestamp,
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;
export const MemorySearchHitSchema = MemoryEntrySchema.extend({
  score: z.number().finite().optional(), snippet: z.string().optional(),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;
export const MemoryQuerySchema = z.object({
  ...memoryScope, q: z.string().optional(), globalOnly: z.boolean().optional(), kind: MemoryKindSchema.optional(),
  pinned: z.boolean().optional(), includeArchived: z.boolean().optional(), limit: count.positive().max(200).optional(),
}).strict();
export type MemoryQuery = z.infer<typeof MemoryQuerySchema>;
export const RecallMemorySchema = z.object({
  ...memoryScope, query: text, limit: count.positive().max(50).optional(), maxChars: count.positive().max(32_000).optional(),
  recordRecall: z.boolean().optional(),
}).strict();
export type RecallMemory = z.infer<typeof RecallMemorySchema>;

export const WorkspaceModeSchema = z.enum(['git_worktree', 'folder_artifacts']);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;
export const ArtifactKindSchema = z.enum(['markdown', 'html', 'svg', 'json', 'text', 'other']);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export const TaskArtifactFileSchema = z.object({
  path: relativePath, kind: ArtifactKindSchema, sizeBytes: count, updatedAt: timestamp,
}).strict();
export type TaskArtifactFile = z.infer<typeof TaskArtifactFileSchema>;
export const TaskArtifactContentSchema = TaskArtifactFileSchema.extend({
  content: z.string(), truncated: z.boolean(),
}).strict();
export type TaskArtifactContent = z.infer<typeof TaskArtifactContentSchema>;

export const ProjectSchema = z.object({
  defaultNodeId: nodeId.optional(),
  cloudRepoPath: text.refine(path => /^(?:\/|[a-zA-Z]:[\\/])/.test(path) && !/[\0\r\n]/.test(path),
    'Expected absolute Linux or Windows drive path').optional(),
  memoryEnabled: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  workspaceMode: WorkspaceModeSchema.optional(),
  department: DepartmentIdSchema.optional(),
  ...automation,
  id: text,
  name: text,
  repoPath: text,
  defaultBranch: text,
  dataPolicy: DataPolicySchema,
  worktreeRoot: text.optional(),
  autoReviewProviderId: providerId.optional(),
  hooks: WorktreeHookConfigSchema.optional(),
  createdAt: timestamp,
}).strict();
export type Project = z.infer<typeof ProjectSchema>;

export const TaskRecordSchema = z.object({
  id: text,
  projectId: text,
  title: text,
  prompt: text,
  status: TaskStatusSchema,
  providerId: providerId.optional(),
  roleProfileId: text.optional(),
  parentTaskId: text.optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict();
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const ReviewSeveritySchema = z.enum(['pass', 'high_or_medium', 'unknown']);
// Quoted reports and fenced examples are data, not the reviewer's conclusion.
export function reviewLines(summary: string) {
  const lines: string[] = [];
  let fence = '';
  for (const raw of summary.split(/\r?\n/)) {
    const line = raw.trimStart();
    if (fence) {
      if (line.startsWith(fence) && /^(?:`+|~+)\s*$/.test(line)) fence = '';
      continue;
    }
    fence = /^(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    if (!fence && !line.startsWith('>')) lines.push(line);
  }
  return lines;
}

export function parseReviewVerdictTag(summary?: string): 'PASS' | 'NEEDS_FIX' | undefined {
  if (!summary || !/\[VERDICT:/i.test(summary)) return;
  let last: 'PASS' | 'NEEDS_FIX' | undefined;
  for (const line of reviewLines(summary)) {
    const tag = /^\[VERDICT:[ \t]*(PASS|NEEDS_FIX)\][ \t]*$/i.exec(line)?.[1];
    if (tag) last = tag.toUpperCase() === 'PASS' ? 'PASS' : 'NEEDS_FIX';
  }
  return last;
}
export const VerifyCommandSchema = z.array(z.string().refine((s) => !s.includes('\0')))
  .min(1).refine(([cmd]) => !!cmd?.trim() && !/[\r\n]/.test(cmd), 'Expected an executable and arguments');
export const StoredTaskSchema = TaskRecordSchema.extend({
  useMemory: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  department: DepartmentIdSchema.optional(),
  ...automation,
  raceId: text.optional(), autoReviewRound: count.optional(),
  verificationStatus: z.enum(['passed', 'failed']).optional(),
  reviewSeverity: ReviewSeveritySchema.optional(),
  canPrompt: z.boolean().optional(), canOpenTerminal: z.boolean().optional(),
  planId: text.optional(), nodeId, dependsOnTaskIds: ids.default([]),
  mergedSourceCommit: text.optional(), mergedTargetCommit: text.optional(),
  branchName: text.optional(), worktreePath: text.optional(), writeScope: SubTaskSpecSchema.shape.writeScope,
  verifyCommand: VerifyCommandSchema.optional(), budgetLimitUsd: z.number().nonnegative().finite().optional(),
  autoReviewProviderId: providerId.optional(),
  reviewProviderId: providerId.optional(),
  reviewSummary: z.string().optional(),
});

// Each unadopted race needs one decision, even when multiple contestants are ready.
export function pendingReviews<T extends { status: TaskStatus; raceId?: string; mergedTargetCommit?: string }>(tasks: T[]) {
  const seen = new Set(tasks.filter(t => t.mergedTargetCommit).map(t => t.raceId));
  return tasks.filter(t => {
    if (t.status !== 'reviewing' || t.mergedTargetCommit) return false;
    if (!t.raceId) return true;
    if (seen.has(t.raceId)) return false;
    seen.add(t.raceId);
    return true;
  });
}

const briefingFields = {
  projectId: text.optional(), providerId: providerId.optional(),
  windowHours: z.number().int().min(1).max(168).default(24), pushWebhook: z.boolean().default(false),
};
export const GenerateBriefingSchema = z.object(briefingFields).strict();
export type BriefingInput = z.input<typeof GenerateBriefingSchema>;

export const CollectorModeSchema = z.enum(COLLECTOR_MODES);
export type CollectorMode = z.infer<typeof CollectorModeSchema>;
export const PipelineSeveritySchema = z.enum(PIPELINE_SEVERITIES);
export type PipelineSeverity = z.infer<typeof PipelineSeveritySchema>;
export const COLLECTOR_MODE_META: Record<CollectorMode, { label: string; shortLabel: string; description: string }> = {
  none: { label: '纯 AI 自主执行', shortLabel: '纯 AI', description: '由模型自主调用工具完成（适合开放式代码开发与探索任务）' },
  ops_health: { label: '03 运维确定性采集', shortLabel: '运维采集', description: '零 Token 采集 CPU/内存/磁盘/systemd/日志，绿灯直接归档，异常时单轮 AI 研判' },
  tech_intel: { label: '02 情报确定性采集', shortLabel: '情报采集', description: '零 Token 拉取 GitHub/AI 公开动态并按记忆去重，交给 AI 单轮精选排序' },
};

const collected = z.object({
  severity: PipelineSeveritySchema, collectedAt: timestamp, durationMs: count,
  headline: text, anomalies: z.array(text), deterministicMarkdown: text,
  stats: z.record(z.union([z.number().finite(), z.string(), z.boolean()])),
}).strict();
export const CollectedPipelineResultSchema = z.discriminatedUnion('mode', [
  collected.extend({
    mode: z.literal('ops_health'), reportFileName: z.literal('ops-health-report.md'), compactContext: text.max(4000),
  }),
  collected.extend({
    mode: z.literal('tech_intel'), reportFileName: z.literal('tech-intelligence-brief.md'), compactContext: text.max(10_000),
  }),
]);
export type CollectedPipelineResult = z.infer<typeof CollectedPipelineResultSchema>;

const scheduleFields = z.object({
  collectorMode: CollectorModeSchema.optional(),
  skipLlmIfHealthy: z.boolean().optional(),
  nodeId: nodeId.optional(),
  reuseSession: z.boolean().optional(),
  useMemory: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  ...automation, ...briefingFields, kind: z.enum(['task', 'briefing']), name: text, enabled: z.boolean(),
  cronExpr: text.refine(isValidCronExpression, 'Cron 表达式无效'), department: DepartmentIdSchema.optional(),
  prompt: text.optional(), taskTitle: text.optional(), roleProfileId: text.optional(),
  writeScope: z.array(relativePath).default([]), verifyCommand: VerifyCommandSchema.optional(),
  budgetLimitUsd: usd.optional(), autoReviewProviderId: providerId.optional(),
}).strict();

function checkTaskSchedule(data: z.output<typeof scheduleFields>, ctx: z.RefinementCtx) {
  if (data.kind !== 'task') return;
  for (const key of ['projectId', 'providerId', 'prompt'] as const) {
    if (!data[key]) ctx.addIssue({ code: 'custom', path: [key], message: '定时任务需要项目、模型和任务指令' });
  }
}

export const CreateScheduleSchema = scheduleFields.extend({ enabled: z.boolean().default(true) }).superRefine(checkTaskSchedule);
export type ScheduleInput = z.input<typeof CreateScheduleSchema>;
export const SchedulePatchSchema = scheduleFields.partial();
export const ScheduleSchema = scheduleFields.extend({
  id: text, createdAt: timestamp, updatedAt: timestamp, lastRunAt: timestamp.optional(), nextRunAt: timestamp.optional(),
  lastStatus: z.enum(['running', 'succeeded', 'failed']).optional(), lastTaskId: text.optional(),
  threadTaskId: text.optional(),
  lastBriefingId: text.optional(), lastError: z.string().optional(),
}).superRefine(checkTaskSchedule);
export type StoredSchedule = z.infer<typeof ScheduleSchema>;

export const BriefingRecordSchema = z.object({
  id: text, title: text, windowHours: briefingFields.windowHours.removeDefault(), windowStart: timestamp, windowEnd: timestamp,
  projectId: text.optional(), scheduleId: text.optional(), providerId: providerId.optional(),
  stats: z.object({
    totalTasks: count, completedTasks: count, reviewingTasks: count, failedTasks: count, activeTasks: count,
    pendingApprovals: count, activeSchedules: count, totalTokens: count, estimatedApiCostUsd: usd,
    byDepartment: z.record(z.object({
      total: count, completed: count, active: count, reviewing: count, failed: count,
    }).strict()),
  }).strict(),
  highlights: z.array(z.string()), anomalies: z.array(z.string()), pendingDecisions: z.array(z.string()),
  aiNarrative: z.string().optional(), markdown: text, webhookStatus: z.enum(['sent', 'failed', 'skipped']).optional(),
  webhookError: z.string().optional(), createdAt: timestamp,
}).strict();
export type StoredBriefing = z.infer<typeof BriefingRecordSchema>;

const secretPattern = /\$\{secret:[A-Za-z_][A-Za-z0-9_]*\}/g;
const referenceOnly = /^\$\{secret:[A-Za-z_][A-Za-z0-9_]*\}$/;
function safeWebhookUrl(value: string) {
  if (!/^https:\/\/[^/?#@$\s\\]+(?:[/?]|$)/.test(value) || /[\s\\#]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    for (const [name, token] of url.searchParams) {
      if (!/^[\w.-]+$/.test(name) || !referenceOnly.test(token) || !value.includes(token)) return false;
    }
    const path = decodeURIComponent(url.pathname);
    if (/[\\%?#@\x00-\x20]/.test(path) || (path.includes('${') && !value.includes('${secret:'))) return false;
    // Path credentials are common even when the query and headers are empty.
    const clean = path.replace(secretPattern, '@');
    if (/\/(?:hooks?|webhooks?)\//i.test(clean) && !/\/(?:hooks?|webhooks?)\/(?:\d+\/)?@\/?$/i.test(clean)) return false;
    if (/\/(?:key|token|secret|signature|api[-_]?key)\/(?!@(?:\/|$))/i.test(clean)) return false;
    if (/\/bot[^/]+/i.test(clean) && !/^\/bot@\/sendMessage$/i.test(clean)) return false;
    return clean.split('/').every(part => part === '@' || part === 'bot@' || /^\d+$/.test(part)
      || /^[a-zA-Z0-9._-]{0,24}$/.test(part) && !/^(?:sk-|gh[pousr]_|xox[baprs]-)/i.test(part));
  } catch { return false; }
}

export const BriefingWebhookConfigSchema = z.object({
  enabled: z.boolean(), kind: z.enum(['feishu', 'telegram', 'discord', 'generic']),
  url: template.refine(safeWebhookUrl, '请使用 HTTPS 地址，路径密钥和查询参数请使用 ${secret:NAME}'),
  headers: z.record(text, template).optional(), telegramChatId: text.optional(),
}).strict().superRefine((config, ctx) => {
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    const name = key.toLowerCase();
    if (seen.has(name) || !/^[a-z0-9_-]+$/.test(name) || /^(?:host|cookie|connection|content-length|transfer-encoding|constructor|prototype|__proto__)$/.test(name)
      || !(referenceOnly.test(value.replace(/^Bearer /i, '')) || (/^(accept|content-type)$/.test(name) && value === 'application/json'))) {
      ctx.addIssue({ code: 'custom', path: ['headers'], message: '请检查请求头，密钥必须使用 ${secret:NAME}' });
    }
    seen.add(name);
  }
  if (config.kind === 'telegram' && !config.telegramChatId) {
    ctx.addIssue({ code: 'custom', path: ['telegramChatId'], message: '请输入 Telegram 会话 ID' });
  }
});
export type BriefingWebhookConfig = z.infer<typeof BriefingWebhookConfigSchema>;

const telegramBotToken = z.string().trim().regex(/^\d+:[A-Za-z0-9_-]{10,}$/, 'Telegram Bot Token 格式无效（形如 123456789:ABC-DEF...）');
export const TelegramConfigSchema = z.object({
  enabled: z.boolean(),
  chatId: z.string(),
  hasBotToken: z.boolean(),
}).strict();
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>;
export const SaveTelegramConfigSchema = z.object({
  enabled: z.boolean(),
  chatId: z.string().trim(),
  botToken: telegramBotToken.optional(),
}).strict().superRefine((val, ctx) => {
  if (val.enabled && !val.chatId) {
    ctx.addIssue({ code: 'custom', path: ['chatId'], message: '启用 Telegram 推送时请填写 Chat ID' });
  }
});
export type SaveTelegramConfig = z.infer<typeof SaveTelegramConfigSchema>;
export const TestTelegramConfigSchema = z.object({
  chatId: text,
  botToken: telegramBotToken.optional(),
}).strict();
export type TestTelegramConfig = z.infer<typeof TestTelegramConfigSchema>;

export const TelemetryInsightsSchema = z.object({
  windowDays: count,
  kpis: z.object({
    totalTasks: count,
    completedTasks: count,
    archivedTasks: count,
    totalSessions: count,
    totalTokens: count,
    estimatedCostUsd: usd,
    pricedRecords: count,
    unpricedRecords: count,
    cacheHitRate: z.number().finite().min(0).max(1),
    totalToolCalls: count,
    toolErrorCount: count,
    activeDurationMs: count,
  }).strict(),
  tokenBreakdown: z.object({
    uncachedInputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    outputTokens: count,
    peakContextUsed: count,
    peakContextSize: count,
  }).strict(),
  daily: z.array(z.object({
    date: text,
    tokens: count,
    costUsd: usd,
    tasks: count,
    toolCalls: count,
  }).strict()),
  byProject: z.array(z.object({
    id: text,
    name: text,
    tasks: count,
    tokens: count,
    costUsd: usd,
  }).strict()),
  byProvider: z.array(z.object({
    id: text,
    tasks: count,
    tokens: count,
    costUsd: usd,
  }).strict()),
  byDepartment: z.array(z.object({
    id: DepartmentIdSchema,
    label: text,
    total: count,
    completed: count,
    tokens: count,
  }).strict()),
  topTools: z.array(z.object({
    name: text,
    count: count,
    errors: count,
  }).strict()),
  topCommands: z.array(z.object({
    command: text,
    count: count,
  }).strict()),
  recentTasks: z.array(z.object({
    id: text,
    title: text,
    projectId: text,
    projectName: text,
    department: DepartmentIdSchema.optional(),
    providerId: providerId.optional(),
    nodeId,
    status: TaskStatusSchema,
    updatedAt: timestamp,
    turns: count,
    toolCalls: count,
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    totalTokens: count,
    costUsd: usd,
    contextUsed: count.optional(),
    contextSize: count.optional(),
  }).strict()),
}).strict();
export type TelemetryInsights = z.infer<typeof TelemetryInsightsSchema>;

export const SessionRecordSchema = z.object({
  id: text,
  taskId: text,
  providerId,
  providerSessionId: text.optional(),
  nodeId,
  worktreePath: text,
  startedAt: timestamp,
  endedAt: timestamp.optional(),
}).strict();
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const ApprovalRecordSchema = z.object({
  request: PermissionRequestSchema,
  decision: PermissionDecisionSchema.optional(),
}).strict().refine(
  ({ request, decision }) => !decision || request.id === decision.requestId,
  { path: ['decision', 'requestId'], message: 'Decision belongs to a different request' },
);
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const UsageRecordSchema = z.object({
  id: text,
  taskId: text,
  sessionId: text,
  providerId,
  model: text.optional(),
  billingMode: BillingModeSchema,
  usage: TokenUsageSchema,
  estimatedCostUsd: usd.optional(),
  recordedAt: timestamp,
}).strict();
export type UsageRecord = z.infer<typeof UsageRecordSchema>;

const nodeDetails = {
  arch: z.enum(['x64', 'arm64']),
  capabilities: ids,
  status: z.enum(['online', 'offline', 'degraded']),
  lastHeartbeatAt: timestamp,
};
export const NodeDescriptorSchema = z.discriminatedUnion('id', [
  z.object({ ...nodeDetails, id: z.literal('local-win'), os: z.literal('win32') }).strict(),
  z.object({ ...nodeDetails, id: z.literal('oci-phoenix'), os: z.literal('linux') }).strict(),
]);
export type NodeDescriptor = z.infer<typeof NodeDescriptorSchema>;

const version = z.literal(PROTOCOL_VERSION);
export const OperationProgressSchema = z.object({
  operationId: text, status: z.enum(['running', 'completed', 'failed']), taskId: text.optional(),
}).strict();
export type OperationProgress = z.infer<typeof OperationProgressSchema>;
export const EventPushSchema = z.object({
  type: z.literal('event_push'), version, event: AgentEventSchema,
  seq: count.positive().optional(), truncated: z.literal(true).optional(),
}).strict();
const rpcResponse = z.union([
  z.object({ result: jsonValue }).strict(),
  z.object({ error: z.object({ code: z.number().int(), message: text }).strict() }).strict(),
]);
// A PWA authenticates with a token. A daemon or worker also identifies its node.
export const RelayAuthSchema = z.object({ type: z.literal('auth'), version, token: text, nodeId: nodeId.optional() }).strict();
export const RelayDecisionSchema = z.object({
  type: z.literal('approval_decision'), version, decision: PermissionDecisionSchema,
  decidedVia: z.enum(['desktop', 'mobile', 'api']).optional(),
}).strict();
export const InvalidationResourceSchema = z.enum(['schedules', 'briefings', 'assets']);
export type InvalidationResource = z.infer<typeof InvalidationResourceSchema>;

export const RelayMessageSchema = z.discriminatedUnion('type', [
  RelayAuthSchema,
  z.object({ type: z.literal('resource_invalidated'), version, resource: InvalidationResourceSchema }).strict(),
  z.object({
    type: z.literal('worker_rpc_request'), version, requestId: text, targetNodeId: nodeId, method: text,
    params: z.union([z.array(jsonValue), z.record(jsonValue)]).optional(),
  }).strict(),
  z.object({ type: z.literal('worker_rpc_response'), version, requestId: text, response: rpcResponse }).strict(),
  z.object({ type: z.literal('worker_event'), version, nodeId, event: AgentEventSchema }).strict(),
  z.object({ type: z.literal('worker_permission_request'), version, nodeId, request: PermissionRequestSchema }).strict(),
  z.object({ type: z.literal('worker_permission_decision'), version, targetNodeId: nodeId, decision: PermissionDecisionSchema }).strict(),
  z.object({ type: z.literal('heartbeat'), version, node: NodeDescriptorSchema }).strict(),
  z.object({
    type: z.literal('rpc_request'), version, requestId: text, method: text,
    params: z.union([z.array(jsonValue), z.record(jsonValue)]).optional(),
  }).strict(),
  z.object({ type: z.literal('rpc_response'), version, requestId: text, response: rpcResponse }).strict(),
  EventPushSchema,
  z.object({ type: z.literal('operation_updated'), version, operation: OperationProgressSchema }).strict(),
  z.object({ type: z.literal('task_updated'), version, task: StoredTaskSchema }).strict(),
  z.object({ type: z.literal('task_deleted'), version, taskId: text }).strict(),
  z.object({ type: z.literal('approval_request'), version, request: PermissionRequestSchema }).strict(),
  RelayDecisionSchema,
]);
export type RelayMessage = z.infer<typeof RelayMessageSchema>;
