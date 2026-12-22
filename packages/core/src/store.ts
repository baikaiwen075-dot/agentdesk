import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import {
  BriefingRecordSchema, BriefingWebhookConfigSchema, ScheduleSchema, type StoredBriefing, type StoredSchedule,
  buildFts5MatchQuery, buildMemorySnippet, MemoryEntrySchema, MemoryQuerySchema, MemorySearchHitSchema, tokenizeForFts5,
  type CreateMemory, type MemoryEntry, type MemoryQuery, type MemorySource, type UpdateMemory,
  type BriefingWebhookConfig, type ScheduleInput,
  AgentDeskError, AgentEventSchema, ApprovalRecordSchema, NodeDescriptorSchema, PermissionDecisionSchema,
  PermissionRequestSchema, PlanSpecSchema, ProjectSchema, SessionRecordSchema,
  StoredTaskSchema as taskSchema, UsageRecordSchema, type AgentEvent, type NodeDescriptor, type PermissionDecision,
  type PermissionRequest, type PlanSpec, type Project,
} from '@agentdesk/shared';

const telemetryIndexes = `
  CREATE INDEX IF NOT EXISTS events_by_kind_seq ON task_events(kind, seq DESC);
  CREATE INDEX IF NOT EXISTS usage_by_recorded ON usage_records(recorded_at DESC, project_id, provider_id);
  CREATE INDEX IF NOT EXISTS sessions_by_started ON sessions(started_at DESC, provider_id);
`;

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -16000;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, default_branch TEXT NOT NULL,
    data_policy TEXT NOT NULL, worktree_root TEXT, hooks_json TEXT, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects ON DELETE CASCADE, name TEXT NOT NULL,
    kind TEXT NOT NULL, enabled INTEGER NOT NULL, cron_expr TEXT NOT NULL, department TEXT, provider_id TEXT,
    prompt TEXT, task_title TEXT, role_profile_id TEXT, permission_mode TEXT, write_scope_json TEXT NOT NULL, verify_command TEXT,
    budget_limit_usd REAL, auto_review_provider_id TEXT, auto_review_loop INTEGER, auto_review_max_rounds INTEGER,
    fallback_provider_ids_json TEXT, window_hours INTEGER NOT NULL, push_webhook INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_run_at TEXT, next_run_at TEXT, last_status TEXT,
    last_task_id TEXT, last_briefing_id TEXT, last_error TEXT, reuse_session INTEGER, thread_task_id TEXT,
    collector_mode TEXT, skip_llm_if_healthy INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_run_at);
  CREATE INDEX IF NOT EXISTS schedules_by_project ON schedules(project_id);
  CREATE TABLE IF NOT EXISTS briefings (
    id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects ON DELETE CASCADE, schedule_id TEXT, provider_id TEXT,
    title TEXT NOT NULL, window_hours INTEGER NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL,
    stats_json TEXT NOT NULL, highlights_json TEXT NOT NULL, anomalies_json TEXT NOT NULL,
    pending_decisions_json TEXT NOT NULL, ai_narrative TEXT, markdown TEXT NOT NULL,
    webhook_status TEXT, webhook_error TEXT, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS briefings_recent ON briefings(created_at DESC);
  CREATE INDEX IF NOT EXISTS briefings_by_project ON briefings(project_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
    objective TEXT NOT NULL, planner_provider_id TEXT, spec_json TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(id, project_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
    plan_id TEXT, parent_task_id TEXT REFERENCES tasks ON DELETE SET NULL,
    title TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, provider_id TEXT, role_profile_id TEXT,
    node_id TEXT NOT NULL, branch_name TEXT, worktree_path TEXT, write_scope_json TEXT NOT NULL,
    verify_command TEXT, budget_limit_usd REAL, review_summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    depends_on_task_ids_json TEXT NOT NULL DEFAULT '[]', merged_source_commit TEXT, merged_target_commit TEXT,
    FOREIGN KEY(plan_id, project_id) REFERENCES plans(id, project_id) ON DELETE CASCADE, UNIQUE(id, project_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_entries (
    id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects ON DELETE CASCADE, department TEXT,
    task_id TEXT REFERENCES tasks ON DELETE SET NULL, briefing_id TEXT REFERENCES briefings ON DELETE SET NULL,
    kind TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL,
    pinned INTEGER NOT NULL, archived INTEGER NOT NULL, recall_count INTEGER NOT NULL, last_recalled_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memories_by_project ON memory_entries(project_id, archived, pinned, updated_at);
  CREATE UNIQUE INDEX IF NOT EXISTS memories_by_task ON memory_entries(task_id) WHERE task_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS memories_by_briefing ON memory_entries(briefing_id) WHERE briefing_id IS NOT NULL;
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(
    memory_id UNINDEXED, title_tokens, content_tokens, tags_tokens, tokenize='unicode61'
  );
  CREATE TRIGGER IF NOT EXISTS memory_entries_ad AFTER DELETE ON memory_entries BEGIN
    DELETE FROM memory_entries_fts WHERE memory_id = OLD.id;
  END;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    provider_id TEXT NOT NULL, provider_session_id TEXT, node_id TEXT NOT NULL, worktree_path TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, UNIQUE(id, task_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, action TEXT NOT NULL, risk TEXT NOT NULL,
    description TEXT NOT NULL, request_json TEXT NOT NULL, decision_json TEXT, decided_via TEXT,
    created_at TEXT NOT NULL, decided_at TEXT,
    FOREIGN KEY(session_id, task_id) REFERENCES sessions(id, task_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS usage_records (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, session_id TEXT NOT NULL,
    provider_id TEXT NOT NULL, model TEXT, billing_mode TEXT NOT NULL, input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
    estimated_cost_usd REAL, source TEXT NOT NULL, recorded_at TEXT NOT NULL,
    FOREIGN KEY(task_id, project_id) REFERENCES tasks(id, project_id) ON DELETE CASCADE,
    FOREIGN KEY(session_id, task_id) REFERENCES sessions(id, task_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY, os TEXT NOT NULL, arch TEXT NOT NULL, capabilities_json TEXT NOT NULL,
    status TEXT NOT NULL, last_heartbeat_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS task_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    session_id TEXT, kind TEXT NOT NULL, timestamp TEXT NOT NULL, event_json TEXT NOT NULL,
    FOREIGN KEY(session_id, task_id) REFERENCES sessions(id, task_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS events_by_task ON task_events(task_id, seq);
  CREATE INDEX IF NOT EXISTS tasks_by_plan ON tasks(plan_id);
  CREATE INDEX IF NOT EXISTS sessions_by_task ON sessions(task_id);
  CREATE INDEX IF NOT EXISTS approvals_by_task ON approvals(task_id);
  CREATE INDEX IF NOT EXISTS pending_approvals ON approvals(task_id) WHERE decision_json IS NULL;
  CREATE INDEX IF NOT EXISTS usage_by_task ON usage_records(task_id);
  CREATE INDEX IF NOT EXISTS usage_by_project ON usage_records(project_id);
  ${telemetryIndexes}
`;

const timestamp = z.string().datetime({ offset: true });
const text = z.string().regex(/\S/);
export { VerifyCommandSchema } from '@agentdesk/shared';
export const NewProjectSchema = ProjectSchema.extend({
  id: text.optional(), createdAt: timestamp.optional(), defaultBranch: text.default('main'),
  dataPolicy: ProjectSchema.shape.dataPolicy.default('private'),
});
const planSchema = z.object({
  id: text, projectId: text, objective: text, plannerProviderId: text.optional(), spec: PlanSpecSchema,
  status: z.enum(['draft', 'running', 'reviewing', 'completed', 'failed', 'cancelled']),
  createdAt: timestamp, updatedAt: timestamp,
});
const sessionSchema = SessionRecordSchema.extend({ exitCode: z.number().int().optional() });
const viaSchema = z.enum(['desktop', 'mobile', 'api', 'policy']);
const approvalSchema = ApprovalRecordSchema.innerType().extend({
  decidedVia: viaSchema.optional(), createdAt: timestamp, decidedAt: timestamp.optional(),
}).refine(({ request, decision }) => !decision || decision.requestId === request.id);
const usageSchema = UsageRecordSchema.extend({
  projectId: text, source: z.enum(['acp', 'headless', 'claude-jsonl', 'codex-jsonl']),
});
export type StoredPlan = z.infer<typeof planSchema>;
export type StoredTask = z.infer<typeof taskSchema>;
export type StoredSession = z.infer<typeof sessionSchema>;
export type StoredApproval = z.infer<typeof approvalSchema>;
export type StoredUsageRecord = z.infer<typeof usageSchema>;
export type DecisionChannel = Exclude<z.infer<typeof viaSchema>, 'policy'>;
export interface StoredTaskEvent { seq: number; event: AgentEvent }
export interface UsageFilter { projectId?: string; taskId?: string; providerId?: string; since?: string; limit?: number }

// Only static SQL predicates are supplied by callers. Filter values are always bound.
function predicates(filters: Record<string, string | undefined>) {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const [clause, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    clauses.push(clause);
    params.push(value);
  }
  return { clauses, params };
}

type ToolEvent = Extract<AgentEvent, { kind: 'tool_call' | 'tool_result' }>;

// appendEvent validated the entire JSON payload. Check the envelope here without
// walking potentially large nested tool inputs and outputs again.
function toolEvent(row: Row): ToolEvent {
  const event: unknown = JSON.parse(String(row.event_json));
  if (event && typeof event === 'object' && 'kind' in event && event.kind === row.kind
    && 'taskId' in event && event.taskId === row.task_id && 'timestamp' in event && event.timestamp === row.timestamp
    && 'sessionId' in event && typeof event.sessionId === 'string' && 'callId' in event && typeof event.callId === 'string'
    && ((event.kind === 'tool_call' && 'name' in event && typeof event.name === 'string' && 'input' in event)
      || (event.kind === 'tool_result' && 'isError' in event && typeof event.isError === 'boolean' && 'output' in event))) {
    return event as ToolEvent;
  }
  throw new Error('Invalid stored tool event');
}
type TaskPatch = Partial<Pick<StoredTask, 'department' | 'permissionMode' | 'status' | 'providerId' | 'autoReviewProviderId' | 'branchName' | 'worktreePath'
  | 'title' | 'prompt' | 'useMemory' | 'roleProfileId' | 'writeScope' | 'verifyCommand' | 'budgetLimitUsd'
  | 'autoReviewLoop' | 'autoReviewMaxRounds' | 'autoReviewRound' | 'fallbackProviderIds' | 'verificationStatus'
  | 'reviewSummary' | 'reviewProviderId' | 'mergedSourceCommit' | 'mergedTargetCommit'>>;
type Generated<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type Row = Record<string, SQLOutputValue>;
const now = () => new Date().toISOString();
const sqlBoolean = (value?: boolean) => value === undefined ? undefined : Number(value);

// SQL NULL corresponds to a missing optional property. Validate decoded rows at the repository boundary.
function decode(row: Row): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(row)) {
    if (value === null) continue;
    const field = key.replace(/_json$/, '').replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    const flag = ['enabled', 'push_webhook', 'auto_review_loop', 'memory_enabled', 'use_memory',
      'reuse_session', 'skip_llm_if_healthy', 'pinned', 'archived'].includes(key);
    data[field] = flag && (value === 0 || value === 1) ? value === 1
      : key.endsWith('_json') || key === 'verify_command' ? JSON.parse(String(value)) : value;
  }
  return data;
}

export function required<T>(value: T | undefined, resource: string): T {
  if (value === undefined) throw new AgentDeskError('NOT_FOUND', resource + ' not found');
  return value;
}

export class AgentDeskStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate() {
    this.db.exec(schema);
    this.transaction(() => {
      const projects = this.migrateAutomation('projects');
      if (!projects.has('workspace_mode')) this.db.exec('ALTER TABLE projects ADD COLUMN workspace_mode TEXT');
      if (!projects.has('default_node_id')) this.db.exec('ALTER TABLE projects ADD COLUMN default_node_id TEXT');
      if (!projects.has('cloud_repo_path')) this.db.exec('ALTER TABLE projects ADD COLUMN cloud_repo_path TEXT');
      if (!this.db.prepare('PRAGMA table_info(schedules)').all().some(row => row.name === 'node_id')) {
        this.db.exec('ALTER TABLE schedules ADD COLUMN node_id TEXT');
      }
      if (!projects.has('memory_enabled')) this.db.exec('ALTER TABLE projects ADD COLUMN memory_enabled INTEGER');
      if (!projects.has('permission_mode')) this.db.exec('ALTER TABLE projects ADD COLUMN permission_mode TEXT');
      const scheduleColumns = new Set(this.db.prepare('PRAGMA table_info(schedules)').all().map(row => row.name));
      if (!scheduleColumns.has('collector_mode')) this.db.exec('ALTER TABLE schedules ADD COLUMN collector_mode TEXT');
      if (!scheduleColumns.has('skip_llm_if_healthy')) this.db.exec('ALTER TABLE schedules ADD COLUMN skip_llm_if_healthy INTEGER');
      if (!scheduleColumns.has('reuse_session')) this.db.exec('ALTER TABLE schedules ADD COLUMN reuse_session INTEGER');
      if (!scheduleColumns.has('thread_task_id')) this.db.exec('ALTER TABLE schedules ADD COLUMN thread_task_id TEXT');
      if (!scheduleColumns.has('use_memory')) {
        this.db.exec('ALTER TABLE schedules ADD COLUMN use_memory INTEGER');
      }
      if (!scheduleColumns.has('permission_mode')) {
        this.db.exec('ALTER TABLE schedules ADD COLUMN permission_mode TEXT');
      }
      this.migrateTasks();
      const columns = new Set(this.db.prepare('PRAGMA table_info(usage_records)').all().map((row) => row.name));
      if (!columns.has('context_used')) this.db.exec('ALTER TABLE usage_records ADD COLUMN context_used INTEGER');
      if (!columns.has('context_size')) this.db.exec('ALTER TABLE usage_records ADD COLUMN context_size INTEGER');
      if (!columns.has('direct_cost_usd')) this.db.exec('ALTER TABLE usage_records ADD COLUMN direct_cost_usd REAL');
      this.db.exec(telemetryIndexes);
    });
  }

  private migrateAutomation(table: 'projects' | 'tasks') {
    const columns = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    for (const definition of [
      'department TEXT', 'auto_review_provider_id TEXT', 'auto_review_loop INTEGER', 'auto_review_max_rounds INTEGER',
      'fallback_provider_ids_json TEXT',
    ]) {
      if (!columns.has(definition.split(' ')[0]!)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    }
    return columns;
  }

  private migrateTasks() {
    const columns = this.migrateAutomation('tasks');
    if (!columns.has('use_memory')) this.db.exec('ALTER TABLE tasks ADD COLUMN use_memory INTEGER');
    if (!columns.has('permission_mode')) this.db.exec('ALTER TABLE tasks ADD COLUMN permission_mode TEXT');
    if (!columns.has('race_id')) this.db.exec('ALTER TABLE tasks ADD COLUMN race_id TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS tasks_by_race ON tasks(race_id)');
    if (!columns.has('auto_review_round')) this.db.exec('ALTER TABLE tasks ADD COLUMN auto_review_round INTEGER');
    if (!columns.has('verification_status')) this.db.exec('ALTER TABLE tasks ADD COLUMN verification_status TEXT');
    if (!columns.has('review_provider_id')) this.db.exec('ALTER TABLE tasks ADD COLUMN review_provider_id TEXT');
    if (!columns.has('merged_source_commit')) this.db.exec('ALTER TABLE tasks ADD COLUMN merged_source_commit TEXT');
    if (!columns.has('merged_target_commit')) this.db.exec('ALTER TABLE tasks ADD COLUMN merged_target_commit TEXT');
    if (columns.has('depends_on_task_ids_json')) return;
    this.db.exec("ALTER TABLE tasks ADD COLUMN depends_on_task_ids_json TEXT NOT NULL DEFAULT '[]'");
    // Legacy dispatch inserted all tasks in spec order in a single transaction.
    for (const { id, spec } of this.listPlans()) {
      const tasks = this.listTasks({ planId: id });
      if (!tasks.length || !spec.subtasks.some((s) => s.dependsOn.length)) continue;
      const byId = new Map<string, string>();
      for (const [i, task] of tasks.entries()) {
        const subtask = spec.subtasks[i % spec.subtasks.length]!;
        if (subtask.title !== task.title || subtask.prompt !== task.prompt) {
          throw new AgentDeskError('INVALID_STATE', 'Cannot reconstruct dependencies for plan ' + id);
        }
        byId.set(subtask.id, task.id);
        if (byId.size !== spec.subtasks.length) continue;
        for (const s of spec.subtasks) {
          this.run('UPDATE tasks SET depends_on_task_ids_json=? WHERE id=?',
            JSON.stringify(s.dependsOn.map((key) => byId.get(key)!)), byId.get(s.id));
        }
        byId.clear();
      }
      if (byId.size) throw new AgentDeskError('INVALID_STATE', 'Incomplete legacy plan ' + id);
    }
  }

  close(): void {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }

  private prepare(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private run(sql: string, ...params: (SQLInputValue | undefined)[]) {
    try {
      return this.prepare(sql).run(...params.map((value) => value ?? null));
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
        throw new AgentDeskError('INVALID_STATE', 'Duplicate identifier', { cause: error });
      }
      if (error instanceof Error && /FOREIGN KEY constraint failed/.test(error.message)) {
        throw new AgentDeskError('INVALID_INPUT', 'Invalid record reference', { cause: error });
      }
      throw error;
    }
  }

  private one<T>(parser: { parse(input: unknown): T }, sql: string, id: string): T | undefined {
    const row = this.prepare(sql).get(id);
    return row && parser.parse(decode(row));
  }

  private many<T>(parser: { parse(input: unknown): T }, sql: string, ...params: SQLInputValue[]): T[] {
    return this.prepare(sql).all(...params).map((row) => parser.parse(decode(row)));
  }

  createProject(input: z.input<typeof NewProjectSchema>): Project {
    const data = NewProjectSchema.parse(input);
    const p = ProjectSchema.parse({ ...data, id: data.id ?? randomUUID(), createdAt: data.createdAt ?? now() });
    this.run(`INSERT INTO projects (id, name, repo_path, default_branch, data_policy, worktree_root,
      hooks_json, created_at, auto_review_provider_id, auto_review_loop, auto_review_max_rounds, fallback_provider_ids_json,
      department, workspace_mode, memory_enabled, permission_mode, default_node_id, cloud_repo_path) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      p.id, p.name, p.repoPath, p.defaultBranch, p.dataPolicy, p.worktreeRoot, JSON.stringify(p.hooks),
      p.createdAt, p.autoReviewProviderId, sqlBoolean(p.autoReviewLoop), p.autoReviewMaxRounds, JSON.stringify(p.fallbackProviderIds),
      p.department, p.workspaceMode, sqlBoolean(p.memoryEnabled), p.permissionMode, p.defaultNodeId, p.cloudRepoPath);
    return p;
  }

  updateProject(id: string, patch: Partial<Omit<Project, 'id' | 'createdAt'>>): Project {
    const p = ProjectSchema.parse({ ...this.requireProject(id), ...patch });
    this.run(`UPDATE projects SET name=?, repo_path=?, default_branch=?, data_policy=?, worktree_root=?,
      hooks_json=?, auto_review_provider_id=?, auto_review_loop=?, auto_review_max_rounds=?, fallback_provider_ids_json=?,
      department=?, workspace_mode=?, memory_enabled=?, permission_mode=?, default_node_id=?, cloud_repo_path=?
      WHERE id=?`, p.name, p.repoPath, p.defaultBranch, p.dataPolicy, p.worktreeRoot, JSON.stringify(p.hooks),
      p.autoReviewProviderId, sqlBoolean(p.autoReviewLoop), p.autoReviewMaxRounds, JSON.stringify(p.fallbackProviderIds),
      p.department, p.workspaceMode, sqlBoolean(p.memoryEnabled), p.permissionMode, p.defaultNodeId, p.cloudRepoPath, id);
    return p;
  }

  getProject(id: string) { return this.one(ProjectSchema, 'SELECT * FROM projects WHERE id=?', id); }
  requireProject(id: string) { return required(this.getProject(id), 'Project'); }
  listProjects() { return this.many(ProjectSchema, 'SELECT * FROM projects ORDER BY rowid'); }
  deleteProject(id: string) { return this.run('DELETE FROM projects WHERE id=?', id).changes === 1; }

  // Keys come only from the fixed column maps below. Explicit undefined clears an optional column.
  private writeRow(table: 'schedules' | 'briefings' | 'memory_entries', id: string, columns: Record<string, SQLInputValue | undefined>, update: boolean) {
    const keys = Object.keys(columns);
    if (update) {
      this.run('UPDATE ' + table + ' SET ' + keys.map(k => k + '=?').join(',') + ' WHERE id=?', ...Object.values(columns), id);
    } else {
      this.run('INSERT INTO ' + table + ' (id,' + keys.join(',') + ') VALUES (?' + ',?'.repeat(keys.length) + ')',
        id, ...Object.values(columns));
    }
  }

  private writeMemory(m: MemoryEntry, update: boolean) {
    const save = () => {
      this.writeRow('memory_entries', m.id, {
        project_id: m.projectId, department: m.department, task_id: m.taskId, briefing_id: m.briefingId,
        kind: m.kind, source: m.source, title: m.title, content: m.content, tags_json: JSON.stringify(m.tags),
        pinned: Number(m.pinned), archived: Number(m.archived), recall_count: m.recallCount,
        last_recalled_at: m.lastRecalledAt, created_at: m.createdAt, updated_at: m.updatedAt,
      }, update);
      if (update) this.run('DELETE FROM memory_entries_fts WHERE memory_id=?', m.id);
      this.run('INSERT INTO memory_entries_fts(memory_id,title_tokens,content_tokens,tags_tokens) VALUES (?,?,?,?)',
        m.id, tokenizeForFts5(m.title), tokenizeForFts5(m.content), tokenizeForFts5(m.tags.join(' ')));
      return m;
    };
    return this.db.isTransaction ? save() : this.transaction(save);
  }

  createMemory(input: CreateMemory & Partial<MemoryEntry>) {
    const time = now();
    return this.writeMemory(MemoryEntrySchema.parse({
      ...input, id: input.id ?? randomUUID(), source: input.source ?? 'manual', kind: input.kind ?? 'manual',
      createdAt: input.createdAt ?? time, updatedAt: input.updatedAt ?? time,
    }), false);
  }
  getMemory(id: string) { return this.one(MemoryEntrySchema, 'SELECT * FROM memory_entries WHERE id=?', id); }
  requireMemory(id: string) { return required(this.getMemory(id), 'Memory'); }
  deleteMemory(id: string) { return this.run('DELETE FROM memory_entries WHERE id=?', id).changes === 1; }

  updateMemory(id: string, patch: UpdateMemory & { source?: MemorySource }) {
    const current = this.requireMemory(id);
    const { projectId = current.projectId, department = current.department } = patch;
    // User edits take ownership. Pinning and archiving alone preserve the original source.
    const edited = Object.keys(patch).some(key => key !== 'pinned' && key !== 'archived');
    return this.writeMemory(MemoryEntrySchema.parse({
      ...current, ...patch, id, projectId: projectId ?? undefined, department: department ?? undefined,
      source: patch.source ?? (edited ? 'manual' : current.source), updatedAt: now(),
    }), true);
  }

  // Include archived and manually edited records so a later review cannot recreate them.
  findAutoMemoryByTask(taskId: string) {
    return this.one(MemoryEntrySchema, 'SELECT * FROM memory_entries WHERE task_id=?', taskId);
  }
  findAutoMemoryByBriefing(briefingId: string) {
    return this.one(MemoryEntrySchema, 'SELECT * FROM memory_entries WHERE briefing_id=?', briefingId);
  }

  searchMemories(input: MemoryQuery = {}, mode: 'search' | 'recall' = 'search') {
    const filter = MemoryQuerySchema.parse(input);
    const recall = mode === 'recall';
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    const where = (clause: string, value: SQLInputValue) => {
      conditions.push(clause);
      params.push(value);
    };
    if (recall || !filter.includeArchived) conditions.push('m.archived=0');
    if (filter.globalOnly || (recall && !filter.projectId)) conditions.push('m.project_id IS NULL');
    if (filter.projectId) where(recall ? '(m.project_id=? OR m.project_id IS NULL)' : 'm.project_id=?', filter.projectId);
    if (filter.department) where(recall ? '(m.department=? OR m.department IS NULL)' : 'm.department=?', filter.department);
    if (filter.kind) where('m.kind=?', filter.kind);
    if (filter.pinned !== undefined) where('m.pinned=?', Number(filter.pinned));
    const q = filter.q?.trim();
    if (q) {
      const match = buildFts5MatchQuery(q, recall ? 'or' : 'strict');
      if (!match) return [];
      where('memory_entries_fts MATCH ?', match);
    }
    const hits = this.many(MemorySearchHitSchema, `SELECT m.*
      ${q ? ', bm25(memory_entries_fts, 5.0, 1.5, 3.0) AS score' : ''}
      FROM memory_entries m ${q ? 'JOIN memory_entries_fts ON memory_id=m.id' : ''}
      ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
      ORDER BY m.pinned DESC, ${q ? 'score ASC,' : ''} m.updated_at DESC, m.rowid DESC LIMIT ?`,
    ...params, filter.limit ?? 50);
    return hits.map(hit => ({ ...hit, snippet: buildMemorySnippet(hit.content, q) }));
  }

  markMemoriesRecalled(ids: readonly string[], at: string) {
    if (ids.length) this.run(`UPDATE memory_entries SET recall_count=recall_count+1, last_recalled_at=?
      WHERE id IN (SELECT value FROM json_each(?))`, timestamp.parse(at), JSON.stringify(ids));
  }

  countMemories() {
    return Number(this.prepare('SELECT count(*) AS total FROM memory_entries').get()!.total);
  }

  private writeSchedule(s: StoredSchedule, update: boolean) {
    this.writeRow('schedules', s.id, {
      node_id: s.nodeId, use_memory: sqlBoolean(s.useMemory), permission_mode: s.permissionMode,
      reuse_session: sqlBoolean(s.reuseSession), thread_task_id: s.threadTaskId,
      collector_mode: s.collectorMode, skip_llm_if_healthy: sqlBoolean(s.skipLlmIfHealthy),
      project_id: s.projectId, name: s.name, kind: s.kind, enabled: Number(s.enabled), cron_expr: s.cronExpr,
      department: s.department, provider_id: s.providerId, prompt: s.prompt, task_title: s.taskTitle,
      role_profile_id: s.roleProfileId, write_scope_json: JSON.stringify(s.writeScope), verify_command: JSON.stringify(s.verifyCommand),
      budget_limit_usd: s.budgetLimitUsd, auto_review_provider_id: s.autoReviewProviderId, auto_review_loop: sqlBoolean(s.autoReviewLoop),
      auto_review_max_rounds: s.autoReviewMaxRounds, fallback_provider_ids_json: JSON.stringify(s.fallbackProviderIds),
      window_hours: s.windowHours, push_webhook: Number(s.pushWebhook), created_at: s.createdAt, updated_at: s.updatedAt,
      last_run_at: s.lastRunAt, next_run_at: s.nextRunAt, last_status: s.lastStatus, last_task_id: s.lastTaskId,
      last_briefing_id: s.lastBriefingId, last_error: s.lastError,
    }, update);
    return s;
  }
  createSchedule(input: ScheduleInput & Partial<StoredSchedule>) {
    const time = now();
    return this.writeSchedule(ScheduleSchema.parse({ enabled: true, ...input,
      id: input.id ?? randomUUID(), createdAt: input.createdAt ?? time, updatedAt: input.updatedAt ?? time }), false);
  }
  getSchedule(id: string) { return this.one(ScheduleSchema, 'SELECT * FROM schedules WHERE id=?', id); }
  requireSchedule(id: string) { return required(this.getSchedule(id), 'Schedule'); }
  updateSchedule(id: string, patch: Partial<Omit<StoredSchedule, 'id' | 'createdAt'>>) {
    const current = this.requireSchedule(id);
    return this.writeSchedule(ScheduleSchema.parse({ ...current, ...patch, id, createdAt: current.createdAt, updatedAt: now() }), true);
  }
  listSchedules(projectId?: string) {
    return this.many(ScheduleSchema, 'SELECT * FROM schedules WHERE (? IS NULL OR project_id=?) ORDER BY rowid',
      projectId ?? null, projectId ?? null);
  }
  dueSchedules(at: string) {
    return this.many(ScheduleSchema, 'SELECT * FROM schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at', at);
  }
  deleteSchedule(id: string) { return this.run('DELETE FROM schedules WHERE id=?', id).changes === 1; }

  private writeBriefing(b: StoredBriefing, update: boolean) {
    this.writeRow('briefings', b.id, {
      project_id: b.projectId, schedule_id: b.scheduleId, provider_id: b.providerId, title: b.title,
      window_hours: b.windowHours, window_start: b.windowStart, window_end: b.windowEnd, stats_json: JSON.stringify(b.stats),
      highlights_json: JSON.stringify(b.highlights), anomalies_json: JSON.stringify(b.anomalies),
      pending_decisions_json: JSON.stringify(b.pendingDecisions), ai_narrative: b.aiNarrative,
      markdown: b.markdown, webhook_status: b.webhookStatus, webhook_error: b.webhookError, created_at: b.createdAt,
    }, update);
    return b;
  }
  createBriefing(input: Generated<StoredBriefing, 'id' | 'createdAt'>) {
    return this.writeBriefing(BriefingRecordSchema.parse({ ...input, id: input.id ?? randomUUID(), createdAt: input.createdAt ?? now() }), false);
  }
  getBriefing(id: string) { return this.one(BriefingRecordSchema, 'SELECT * FROM briefings WHERE id=?', id); }
  requireBriefing(id: string) { return required(this.getBriefing(id), 'Briefing'); }
  updateBriefing(id: string, patch: Partial<Omit<StoredBriefing, 'id' | 'createdAt'>>) {
    const current = this.requireBriefing(id);
    return this.writeBriefing(BriefingRecordSchema.parse({ ...current, ...patch, id, createdAt: current.createdAt }), true);
  }
  listBriefings(projectId?: string, limit = 50) {
    return this.many(BriefingRecordSchema, `SELECT * FROM briefings WHERE (? IS NULL OR project_id=?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`, projectId ?? null, projectId ?? null, limit);
  }
  deleteBriefing(id: string) { return this.run('DELETE FROM briefings WHERE id=?', id).changes === 1; }

  getBriefingWebhook() {
    const row = this.prepare("SELECT value_json FROM system_settings WHERE key='briefingWebhook'").get();
    return row && BriefingWebhookConfigSchema.parse(JSON.parse(String(row.value_json)));
  }
  setBriefingWebhook(input: BriefingWebhookConfig) {
    const config = BriefingWebhookConfigSchema.parse(input);
    this.run(`INSERT INTO system_settings VALUES ('briefingWebhook',?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`, JSON.stringify(config));
    return config;
  }
  deleteBriefingWebhook() {
    return this.run("DELETE FROM system_settings WHERE key='briefingWebhook'").changes === 1;
  }

  quotaFallbacks(start: string, end: string, projectId?: string) {
    const scoped = projectId !== undefined;
    return new Set(this.prepare(`SELECT e.task_id FROM task_events e
      ${scoped ? 'JOIN tasks t ON e.task_id=t.id' : ''}
      WHERE e.kind='diagnostic' AND e.timestamp BETWEEN ? AND ? ${scoped ? 'AND t.project_id=?' : ''}
      AND json_extract(e.event_json, '$.message') LIKE '%触发限额%切换%'`)
      .all(start, end, ...(scoped ? [projectId] : [])).map(row => String(row.task_id)));
  }

  createPlan(input: PlanSpec, plannerProviderId?: string): StoredPlan {
    const spec = PlanSpecSchema.parse(input);
    const time = now();
    this.run('INSERT INTO plans VALUES (?,?,?,?,?,?,?,?)', spec.id, spec.projectId, spec.objective,
      plannerProviderId, JSON.stringify(spec), 'draft', time, time);
    return this.requirePlan(spec.id);
  }

  getPlan(id: string) { return this.one(planSchema, 'SELECT * FROM plans WHERE id=?', id); }
  requirePlan(id: string) { return required(this.getPlan(id), 'Plan'); }
  listPlans(projectId?: string) {
    return this.many(planSchema, 'SELECT * FROM plans WHERE (? IS NULL OR project_id=?) ORDER BY rowid',
      projectId ?? null, projectId ?? null);
  }

  updatePlanStatus(id: string, status: StoredPlan['status']): StoredPlan {
    this.run('UPDATE plans SET status=?, updated_at=? WHERE id=?', planSchema.shape.status.parse(status), now(), id);
    return this.requirePlan(id);
  }

  claimPlan(id: string) {
    const result = this.run("UPDATE plans SET status='running', updated_at=? WHERE id=? AND status='draft'", now(), id);
    if (result.changes !== 1) throw new AgentDeskError('INVALID_STATE', 'Plan already dispatched');
  }

  refreshPlan(id: string) {
    const rows = this.prepare('SELECT DISTINCT status FROM tasks WHERE plan_id=?').all(id);
    const statuses = new Set(rows.map((row) => taskSchema.shape.status.parse(row.status)));
    if (!statuses.size) return;
    const active = statuses.has('queued') || statuses.has('planning') || statuses.has('running') || statuses.has('awaiting_approval');
    const priority = ['failed', 'cancelled', 'reviewing'] as const;
    const status = active ? 'running' : priority.find((s) => statuses.has(s)) ?? 'completed';
    if (this.requirePlan(id).status !== status) this.updatePlanStatus(id, status);
  }

  createTask(input: Generated<StoredTask, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'writeScope' | 'nodeId' | 'dependsOnTaskIds'>): StoredTask {
    const time = now();
    const t = taskSchema.parse({
      ...input, id: input.id ?? randomUUID(), createdAt: input.createdAt ?? time, updatedAt: input.updatedAt ?? time,
      status: input.status ?? 'queued', nodeId: input.nodeId ?? 'local-win', writeScope: input.writeScope ?? [],
    });
    this.run(`INSERT INTO tasks (id, project_id, plan_id, parent_task_id, title, prompt, status, provider_id,
      role_profile_id, node_id, branch_name, worktree_path, write_scope_json, verify_command, budget_limit_usd,
      review_summary, created_at, updated_at, depends_on_task_ids_json, merged_source_commit, merged_target_commit,
      auto_review_provider_id, review_provider_id, race_id, auto_review_loop, auto_review_max_rounds, auto_review_round,
      fallback_provider_ids_json, verification_status, department, use_memory, permission_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      t.id, t.projectId, t.planId, t.parentTaskId, t.title, t.prompt, t.status, t.providerId, t.roleProfileId, t.nodeId,
      t.branchName, t.worktreePath, JSON.stringify(t.writeScope), JSON.stringify(t.verifyCommand),
      t.budgetLimitUsd, t.reviewSummary, t.createdAt, t.updatedAt, JSON.stringify(t.dependsOnTaskIds),
      t.mergedSourceCommit, t.mergedTargetCommit, t.autoReviewProviderId, t.reviewProviderId, t.raceId,
      sqlBoolean(t.autoReviewLoop), t.autoReviewMaxRounds, t.autoReviewRound, JSON.stringify(t.fallbackProviderIds),
      t.verificationStatus, t.department, sqlBoolean(t.useMemory), t.permissionMode);
    return t;
  }

  getTask(id: string) { return this.one(taskSchema, 'SELECT * FROM tasks WHERE id=?', id); }
  requireTask(id: string) { return required(this.getTask(id), 'Task'); }
  listTasks(filter: { projectId?: string; planId?: string; raceId?: string } = {}) {
    const { projectId = null, planId = null } = filter;
    const race = filter.raceId === undefined ? [] : [filter.raceId];
    return this.many(taskSchema, `SELECT * FROM tasks WHERE (? IS NULL OR project_id=?)
      AND (? IS NULL OR plan_id=?) ${race.length ? 'AND race_id=?' : ''} ORDER BY rowid`,
      projectId, projectId, planId, planId, ...race);
  }

  updateTask(id: string, patch: TaskPatch): StoredTask {
    const t = taskSchema.parse({ ...this.requireTask(id), ...patch, updatedAt: now() });
    this.run(`UPDATE tasks SET status=?, provider_id=?, auto_review_provider_id=?, branch_name=?, worktree_path=?,
      review_summary=?, updated_at=?, merged_source_commit=?, merged_target_commit=?, review_provider_id=?,
      auto_review_loop=?, auto_review_max_rounds=?, auto_review_round=?, fallback_provider_ids_json=?, verification_status=?, department=?, permission_mode=?,
      title=?, prompt=?, use_memory=?, role_profile_id=?, write_scope_json=?, verify_command=?, budget_limit_usd=? WHERE id=?`,
      t.status, t.providerId, t.autoReviewProviderId, t.branchName, t.worktreePath, t.reviewSummary, t.updatedAt,
      t.mergedSourceCommit, t.mergedTargetCommit, t.reviewProviderId, sqlBoolean(t.autoReviewLoop), t.autoReviewMaxRounds,
      t.autoReviewRound, JSON.stringify(t.fallbackProviderIds), t.verificationStatus, t.department, t.permissionMode,
      t.title, t.prompt, sqlBoolean(t.useMemory), t.roleProfileId, JSON.stringify(t.writeScope), JSON.stringify(t.verifyCommand), t.budgetLimitUsd, id);
    return t;
  }
  deleteTask(id: string) { return this.run('DELETE FROM tasks WHERE id=?', id).changes === 1; }

  createSession(input: Generated<StoredSession, 'id' | 'startedAt'>): StoredSession {
    const s = sessionSchema.parse({ ...input, id: input.id ?? randomUUID(), startedAt: input.startedAt ?? now() });
    this.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)', s.id, s.taskId, s.providerId, s.providerSessionId,
      s.nodeId, s.worktreePath, s.startedAt, s.endedAt, s.exitCode);
    return s;
  }

  getSession(id: string) { return this.one(sessionSchema, 'SELECT * FROM sessions WHERE id=?', id); }
  listSessions(taskId: string) {
    return this.many(sessionSchema, 'SELECT * FROM sessions WHERE task_id=? ORDER BY rowid', taskId);
  }
  listAllSessions(filter: { projectId?: string; providerId?: string; since?: string } = {}) {
    const { clauses, params } = predicates({
      't.project_id=?': filter.projectId, 's.provider_id=?': filter.providerId, 's.started_at>=?': filter.since,
    });
    return this.prepare(`SELECT s.id, s.task_id, t.project_id, s.provider_id, s.started_at, s.ended_at
      FROM sessions s ${filter.since !== undefined ? 'INDEXED BY sessions_by_started' : ''}
      JOIN tasks t ON s.task_id=t.id
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY s.rowid`).all(...params).map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      projectId: String(row.project_id),
      providerId: String(row.provider_id),
      startedAt: String(row.started_at),
      endedAt: row.ended_at === null ? undefined : String(row.ended_at),
    }));
  }
  listToolEvents(filter: { projectId?: string; providerId?: string; since?: string } = {}) {
    const { clauses, params } = predicates({
      't.project_id=?': filter.projectId, 'COALESCE(s.provider_id, t.provider_id)=?': filter.providerId,
      'e.timestamp>=?': filter.since,
    });
    // SQLite can merge two ordered index walks and stop at the global limit.
    const byKind = `SELECT e.seq, e.task_id, e.kind, e.timestamp, e.event_json
      FROM task_events e
      ${filter.projectId !== undefined || filter.providerId !== undefined ? 'JOIN tasks t ON e.task_id=t.id' : ''}
      ${filter.providerId !== undefined ? 'LEFT JOIN sessions s ON e.session_id=s.id AND e.task_id=s.task_id' : ''}
      WHERE e.kind=? ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''}`;
    return this.prepare(`${byKind} UNION ALL ${byKind} ORDER BY seq DESC LIMIT 5000`)
      .all('tool_call', ...params, 'tool_result', ...params).reverse().map(row => {
        const event = toolEvent(row);
        return { taskId: event.taskId, kind: event.kind, timestamp: event.timestamp, event };
      });
  }
  endSession(id: string, exitCode: number): StoredSession {
    this.run('UPDATE sessions SET ended_at=?, exit_code=? WHERE id=?', now(), exitCode, id);
    return required(this.getSession(id), 'Session');
  }

  createApproval(input: PermissionRequest): StoredApproval {
    const r = PermissionRequestSchema.parse(input);
    this.run(`INSERT INTO approvals (id,task_id,session_id,action,risk,description,request_json,created_at)
      VALUES (?,?,?,?,?,?,?,?)`, r.id, r.taskId, r.sessionId, r.action, r.risk, r.description, JSON.stringify(r), r.timestamp);
    return { request: r, createdAt: r.timestamp };
  }

  getApproval(id: string) {
    return this.one(approvalSchema, 'SELECT request_json,decision_json,decided_via,created_at,decided_at FROM approvals WHERE id=?', id);
  }
  listApprovals(taskId?: string, status?: 'pending') {
    return this.many(approvalSchema, `SELECT request_json,decision_json,decided_via,created_at,decided_at
      FROM approvals WHERE ${status === 'pending' ? 'decision_json IS NULL AND' : ''}
      (? IS NULL OR task_id=?) ORDER BY rowid`, taskId ?? null, taskId ?? null);
  }

  denyPendingApprovals(taskId: string | undefined, decidedBy: string, reason: string, time = now()) {
    this.run(`UPDATE approvals SET decision_json=json_object('requestId', id, 'decision', 'deny',
      'decidedBy', ?, 'reason', ?, 'decidedAt', ?), decided_via='policy', decided_at=?
      WHERE decision_json IS NULL AND (? IS NULL OR task_id=?)`, decidedBy, reason, time, time, taskId, taskId);
  }

  recoverInterruptedState() {
    this.transaction(() => {
      const time = now();
      this.run("UPDATE schedules SET last_status='failed', last_error=?, updated_at=? WHERE last_status='running'",
        'Daemon restarted during scheduled run', time);
      this.denyPendingApprovals(undefined, 'system:recovery', 'Daemon restarted before approval completed', time);
      this.run('UPDATE sessions SET ended_at=? WHERE ended_at IS NULL', time);
      const interrupted = this.many(taskSchema, `SELECT * FROM tasks
        WHERE status IN ('queued','planning','running','awaiting_approval')`);
      const plans = new Set<string>();
      for (const task of interrupted) {
        this.run('UPDATE tasks SET status=?, updated_at=? WHERE id=?',
          task.status === 'queued' ? 'cancelled' : 'failed', time, task.id);
        this.appendEvent({
          taskId: task.id, sessionId: 'orchestrator', kind: 'diagnostic', level: 'error', timestamp: time,
          message: 'Daemon restarted while task was ' + task.status + '. Execution was interrupted.',
        });
        if (task.planId) plans.add(task.planId);
      }
      // A crash can also occur between the last task update and the plan refresh.
      for (const row of this.prepare("SELECT id FROM plans WHERE status='running'").all()) plans.add(String(row.id));
      for (const id of plans) this.refreshPlan(id);
    });
  }

  decideApproval(input: PermissionDecision, via: z.infer<typeof viaSchema>): StoredApproval {
    const d = PermissionDecisionSchema.parse(input);
    const result = this.run(`UPDATE approvals SET decision_json=?, decided_via=?, decided_at=?
      WHERE id=? AND decision_json IS NULL`, JSON.stringify(d), viaSchema.parse(via), d.decidedAt, d.requestId);
    const record = required(this.getApproval(d.requestId), 'Approval');
    if (!result.changes) throw new AgentDeskError('INVALID_STATE', 'Approval already decided');
    return record;
  }

  recordUsage(input: Generated<StoredUsageRecord, 'id' | 'recordedAt' | 'source'>): StoredUsageRecord {
    const r = usageSchema.parse({
      ...input, id: input.id ?? randomUUID(), recordedAt: input.recordedAt ?? now(), source: input.source ?? 'acp',
    });
    const u = r.usage;
    this.run(`INSERT INTO usage_records (id, project_id, task_id, session_id, provider_id, model, billing_mode,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, source, recorded_at,
      context_used, context_size, direct_cost_usd) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, r.id, r.projectId, r.taskId,
      r.sessionId, r.providerId, r.model, r.billingMode, u.inputTokens, u.outputTokens, u.cacheReadTokens,
      u.cacheWriteTokens, r.estimatedCostUsd, r.source, r.recordedAt, u.contextUsed, u.contextSize, u.directCostUsd);
    return r;
  }

  taskCostUsd(taskId: string): number {
    const row = this.prepare("SELECT total(estimated_cost_usd) AS cost FROM usage_records WHERE task_id=? AND billing_mode='api'").get(taskId);
    return z.number().finite().nonnegative().parse(row?.cost);
  }

  listUsageRecords(filter: UsageFilter = {}): StoredUsageRecord[] {
    const { clauses, params } = predicates({
      'project_id=?': filter.projectId, 'task_id=?': filter.taskId, 'provider_id=?': filter.providerId,
      'recorded_at>=?': filter.since,
    });
    const { limit } = filter;
    // ORDER BY rowid otherwise makes SQLite prefer a full scan even for a short time window.
    const byTime = filter.since !== undefined && filter.taskId === undefined && filter.projectId === undefined;
    const rows = this.prepare(`SELECT * FROM usage_records ${byTime ? 'INDEXED BY usage_by_recorded' : ''}
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY ${limit === undefined ? 'rowid' : 'recorded_at DESC, rowid DESC LIMIT ?'}`)
      .all(...params, ...(limit === undefined ? [] : [limit]));
    if (limit !== undefined) rows.reverse();
    return rows.map((row) => {
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextUsed, contextSize, directCostUsd, ...rest } = decode(row);
      return usageSchema.parse({ ...rest, usage: {
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextUsed, contextSize, directCostUsd,
      } });
    });
  }

  upsertNode(input: NodeDescriptor): NodeDescriptor {
    const n = NodeDescriptorSchema.parse(input);
    this.run(`INSERT INTO nodes VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET os=excluded.os, arch=excluded.arch,
      capabilities_json=excluded.capabilities_json, status=excluded.status, last_heartbeat_at=excluded.last_heartbeat_at`,
    n.id, n.os, n.arch, JSON.stringify(n.capabilities), n.status, n.lastHeartbeatAt);
    return n;
  }
  getNode(id: string) { return this.one(NodeDescriptorSchema, 'SELECT * FROM nodes WHERE id=?', id); }
  listNodes() { return this.many(NodeDescriptorSchema, 'SELECT * FROM nodes ORDER BY id'); }
  deleteNode(id: string) { return this.run('DELETE FROM nodes WHERE id=?', id).changes === 1; }

  appendEvent(input: AgentEvent): StoredTaskEvent {
    const event = AgentEventSchema.parse(input);
    const { lastInsertRowid } = this.run(`INSERT INTO task_events (task_id,session_id,kind,timestamp,event_json)
      VALUES (?,?,?,?,?)`, event.taskId, event.sessionId === 'orchestrator' ? null : event.sessionId,
    event.kind, event.timestamp, JSON.stringify(event));
    return { seq: Number(lastInsertRowid), event };
  }
  listTaskEvents(taskId: string, afterSeq?: number, limit = 200, beforeSeq?: number): StoredTaskEvent[] {
    // Start at the newest page unless advancing a cursor. Both bounds are exclusive.
    const latest = afterSeq === undefined;
    const rows = this.many(z.object({ seq: z.number(), event: AgentEventSchema }),
      `SELECT seq,event_json FROM task_events WHERE task_id=? AND seq>? AND seq<?
        ORDER BY seq ${latest ? 'DESC' : 'ASC'} LIMIT ?`, taskId, afterSeq ?? 0, beforeSeq ?? Number.MAX_SAFE_INTEGER, limit);
    return latest ? rows.reverse() : rows;
  }
}
