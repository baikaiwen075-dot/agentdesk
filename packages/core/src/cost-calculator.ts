import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { extractUsage } from '@agentdesk/acp-runtime';
import {
  DEPARTMENT_LABELS, TelemetryInsightsSchema, type CostSummary, type DepartmentId, type ProviderManifest,
  type TelemetryInsights, type TokenUsage,
} from '@agentdesk/shared';
import type { AgentDeskStore, StoredUsageRecord } from './store.js';

export function calculateUsageCostUsd(
  usage: TokenUsage, pricing?: ProviderManifest['defaults']['pricingPer1MTokens'],
): number | undefined {
  if (usage.directCostUsd !== undefined) return usage.directCostUsd;
  if (!pricing) return undefined;
  return (usage.inputTokens * pricing.inputUsd + usage.outputTokens * pricing.outputUsd
    + (usage.cacheReadTokens ?? 0) * (pricing.cacheReadUsd ?? pricing.inputUsd)
    + (usage.cacheWriteTokens ?? 0) * (pricing.cacheWriteUsd ?? pricing.inputUsd)) / 1_000_000;
}

function zero(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function summary(): CostSummary {
  return { subscriptionUsage: zero(), apiUsage: zero(), estimatedApiCostUsd: 0, unpricedApiRecords: 0 };
}

function accumulate(total: CostSummary, record: StoredUsageRecord) {
  const api = record.billingMode === 'api';
  const usage = api ? total.apiUsage : total.subscriptionUsage;
  usage.inputTokens += record.usage.inputTokens;
  usage.outputTokens += record.usage.outputTokens;
  usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (record.usage.cacheReadTokens ?? 0);
  usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (record.usage.cacheWriteTokens ?? 0);
  if (!api) return;
  if (record.estimatedCostUsd === undefined) total.unpricedApiRecords++;
  else total.estimatedApiCostUsd += record.estimatedCostUsd;
}

export interface UsageSummary extends CostSummary {
  byProject: Record<string, CostSummary>;
  byTask: Record<string, CostSummary>;
  byProvider: Record<string, CostSummary>;
}

export function summarizeUsage(records: readonly StoredUsageRecord[]): UsageSummary {
  const result: UsageSummary = {
    ...summary(), byProject: Object.create(null), byTask: Object.create(null), byProvider: Object.create(null),
  };
  for (const record of records) {
    accumulate(result, record);
    accumulate(result.byProject[record.projectId] ??= summary(), record);
    accumulate(result.byTask[record.taskId] ??= summary(), record);
    accumulate(result.byProvider[record.providerId] ??= summary(), record);
  }
  return result;
}

export interface LocalUsageRecord {
  providerId: 'claude-code' | 'codex';
  source: 'claude-jsonl' | 'codex-jsonl';
  sessionId: string;
  model?: string;
  recordedAt?: string;
  usage: TokenUsage;
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown) { return typeof value === 'string' && value.trim() ? value : undefined; }

// Bound memory even when a transcript contains a huge tool result without a newline.
async function* lines(path: string) {
  let partial = '';
  let skip = false;
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    const parts = String(chunk).split('\n');
    for (const [index, part] of parts.entries()) {
      if (partial.length + part.length > 4_194_304) skip = true;
      if (!skip) partial += part;
      if (index === parts.length - 1) break;
      if (!skip && partial.trim()) yield partial.trim();
      partial = '';
      skip = false;
    }
  }
  if (!skip && partial.trim()) yield partial.trim();
}

function delta(current: TokenUsage, last: TokenUsage): TokenUsage {
  return {
    inputTokens: Math.max(0, current.inputTokens - last.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - last.outputTokens),
    cacheReadTokens: Math.max(0, (current.cacheReadTokens ?? 0) - (last.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, (current.cacheWriteTokens ?? 0) - (last.cacheWriteTokens ?? 0)),
  };
}

interface ScanState {
  records: LocalUsageRecord[];
  messages: Map<string, number>;
  totals: Map<string, TokenUsage>;
  models: Map<string, string>;
}

async function scanFile(path: string, providerId: LocalUsageRecord['providerId'], state: ScanState) {
  const { records, messages, totals, models } = state;
  let sessionId = basename(path, '.jsonl');
  for await (const line of lines(path)) {
    let row: Record<string, unknown>;
    try { row = fields(JSON.parse(line)); } catch { continue; }
    const payload = fields(row.payload);
    const message = fields(row.message);
    sessionId = text(row.sessionId ?? row.session_id ?? payload.sessionId ?? payload.session_id)
      ?? (row.type === 'session_meta' ? text(payload.id) : undefined) ?? sessionId;
    const session = JSON.stringify([providerId, sessionId]);
    const model = text(message.model ?? row.model ?? payload.model) ?? models.get(session);
    if (model) models.set(session, model);
    const recordedAt = text(row.timestamp);
    let usage: TokenUsage | undefined;
    let key: string | undefined;
    if (providerId === 'claude-code') {
      usage = extractUsage(message.usage ?? row.usage);
      const id = text(message.id ?? row.messageId ?? row.message_id)
        ?? text(row.requestId ?? row.request_id ?? message.requestId ?? message.request_id);
      if (id) key = JSON.stringify([providerId, sessionId, id]);
    } else {
      const info = fields(payload.info ?? row.info);
      const total = extractUsage(info.total_token_usage);
      if (total) {
        // Rotated files can replay older counters. Never move a watermark backwards.
        const previous = totals.get(sessionId);
        const last = previous ?? zero();
        usage = previous ? delta(total, previous) : total;
        totals.set(sessionId, {
          inputTokens: Math.max(last.inputTokens, total.inputTokens),
          outputTokens: Math.max(last.outputTokens, total.outputTokens),
          cacheReadTokens: Math.max(last.cacheReadTokens ?? 0, total.cacheReadTokens ?? 0),
          cacheWriteTokens: Math.max(last.cacheWriteTokens ?? 0, total.cacheWriteTokens ?? 0),
        });
        if (!Object.values(usage).some(Boolean)) continue;
      } else {
        usage = extractUsage(info.last_token_usage ?? payload.usage ?? row.usage);
        const id = text(row.requestId ?? row.request_id ?? payload.request_id) ?? recordedAt;
        if (id) key = JSON.stringify([providerId, sessionId, id]);
      }
    }
    if (!usage) continue;
    const index = (key ? messages.get(key) : undefined) ?? records.length;
    if (key) messages.set(key, index);
    records[index] = {
      providerId, source: providerId === 'codex' ? 'codex-jsonl' : 'claude-jsonl', sessionId, model, recordedAt, usage,
    };
  }
}

export async function scanLocalUsageLogs(opts: { claudeDir?: string; codexDir?: string }): Promise<LocalUsageRecord[]> {
  const records: LocalUsageRecord[] = [];
  const state: ScanState = { records, messages: new Map(), totals: new Map(), models: new Map() };
  async function visit(dir: string, provider: LocalUsageRecord['providerId']) {
    try {
      if (!(await lstat(dir)).isDirectory()) return;
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await visit(path, provider);
        if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
          // Session logs may be rotated or become inaccessible while being read.
          await scanFile(path, provider, state).catch(() => undefined);
        }
      }
    } catch { /* Missing or inaccessible log directory. Never follow directory links. */ }
  }
  if (opts.claudeDir) await visit(opts.claudeDir, 'claude-code');
  if (opts.codexDir) await visit(opts.codexDir, 'codex');
  return records;
}

function dayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function extractCommandName(input: unknown): string | undefined {
  let raw: string | undefined;
  if (typeof input === 'string') raw = input;
  else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if (typeof obj.command === 'string') raw = obj.command;
    else if (Array.isArray(obj.command) && typeof obj.command[0] === 'string') raw = obj.command[0];
    else if (typeof obj.cmd === 'string') raw = obj.cmd;
    else if (Array.isArray(obj.cmd) && typeof obj.cmd[0] === 'string') raw = obj.cmd[0];
  }
  if (!raw?.trim()) return undefined;
  // Split compound shell commands and pick the first meaningful executable (skip cd/export/set/env assignments).
  const segments = raw.split(/(?:&&|\|\||;|\r?\n|\|)/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!) || ['sudo', 'env', 'nohup', 'time'].includes(tokens[idx]!))) {
      idx++;
    }
    const token = tokens[idx]?.replace(/^["'&]+|["']+$/g, '');
    if (!token || ['cd', 'Set-Location', 'pushd', 'popd', 'export', 'set', 'echo', 'true'].includes(token)) continue;
    const base = token.split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
    if (base && /^[a-z0-9._-]{1,32}$/.test(base)) return base;
  }
  return undefined;
}

export function buildTelemetryInsights(
  store: AgentDeskStore,
  filter: { projectId?: string; providerId?: string; days?: number } = {},
): TelemetryInsights {
  const windowDays = filter.days ?? 30;
  const nowMs = Date.now();
  const sinceMs = windowDays > 0 ? nowMs - windowDays * 86_400_000 : undefined;
  const sinceIso = sinceMs !== undefined ? new Date(sinceMs).toISOString() : undefined;
  // Prepare daily buckets: at least 84 days for calendar heatmap, or windowDays if larger (capped at 90).
  const heatmapDays = Math.min(90, Math.max(windowDays || 30, 84));
  const querySinceMs = windowDays > 0 ? Math.min(sinceMs!, nowMs - heatmapDays * 86_400_000) : undefined;
  const querySinceIso = querySinceMs !== undefined ? new Date(querySinceMs).toISOString() : undefined;
  const inWindow = (iso: string) => sinceMs === undefined || Date.parse(iso) >= sinceMs;

  const projects = store.listProjects();
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const rawTasks = store.listTasks({ projectId: filter.projectId });
  const taskMap = new Map(rawTasks.map(t => [t.id, t]));
  const heatmapTasks = rawTasks.filter(t => {
    if (filter.providerId && t.providerId !== filter.providerId) return false;
    if (querySinceMs !== undefined && Date.parse(t.updatedAt) < querySinceMs) return false;
    return true;
  });
  const allTasks = heatmapTasks.filter(t => inWindow(t.updatedAt));
  const heatmapUsage = store.listUsageRecords({ projectId: filter.projectId, providerId: filter.providerId }).filter(r => {
    if (querySinceMs !== undefined && Date.parse(r.recordedAt) < querySinceMs) return false;
    return true;
  });
  const sessions = store.listAllSessions({ projectId: filter.projectId, providerId: filter.providerId, since: sinceIso });
  const heatmapToolEvents = store.listToolEvents({ projectId: filter.projectId, providerId: filter.providerId, since: querySinceIso });

  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let peakContextUsed = 0;
  let peakContextSize = 0;
  let estimatedCostUsd = 0;
  let pricedRecords = 0;
  let unpricedRecords = 0;

  const perTaskUsage = new Map<string, {
    input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number; contextUsed?: number; contextSize?: number;
  }>();
  const perProject = new Map<string, { id: string; name: string; tasks: Set<string>; tokens: number; costUsd: number }>();
  const perProvider = new Map<string, { id: string; tasks: Set<string>; tokens: number; costUsd: number }>();
  const perDepartment = new Map<DepartmentId, { id: DepartmentId; label: string; total: number; completed: number; tokens: number }>();

  const dailyMap = new Map<string, { date: string; tokens: number; costUsd: number; tasks: Set<string>; toolCalls: number }>();
  for (let i = heatmapDays - 1; i >= 0; i--) {
    const key = dayKey(new Date(nowMs - i * 86_400_000).toISOString());
    dailyMap.set(key, { date: key, tokens: 0, costUsd: 0, tasks: new Set(), toolCalls: 0 });
  }
  const ensureDay = (iso: string) => {
    const key = dayKey(iso);
    let bucket = dailyMap.get(key);
    if (!bucket) {
      bucket = { date: key, tokens: 0, costUsd: 0, tasks: new Set(), toolCalls: 0 };
      dailyMap.set(key, bucket);
    }
    return bucket;
  };

  for (const task of heatmapTasks) {
    ensureDay(task.updatedAt).tasks.add(task.id);
    if (!inWindow(task.updatedAt)) continue;
    const project = projectMap.get(task.projectId);
    const dept: DepartmentId = task.department ?? project?.department ?? 'software';
    const dEntry = perDepartment.get(dept) ?? { id: dept, label: DEPARTMENT_LABELS[dept], total: 0, completed: 0, tokens: 0 };
    dEntry.total++;
    if (task.status === 'completed') dEntry.completed++;
    perDepartment.set(dept, dEntry);

    const pEntry = perProject.get(task.projectId) ?? {
      id: task.projectId, name: project?.name ?? task.projectId, tasks: new Set(), tokens: 0, costUsd: 0,
    };
    pEntry.tasks.add(task.id);
    perProject.set(task.projectId, pEntry);

    if (task.providerId) {
      const provEntry = perProvider.get(task.providerId) ?? { id: task.providerId, tasks: new Set(), tokens: 0, costUsd: 0 };
      provEntry.tasks.add(task.id);
      perProvider.set(task.providerId, provEntry);
    }
  }

  for (const record of heatmapUsage) {
    const u = record.usage;
    const rowTokens = u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    const cost = record.billingMode === 'api' ? (record.estimatedCostUsd ?? 0) : 0;
    const bucket = ensureDay(record.recordedAt);
    bucket.tokens += rowTokens;
    bucket.costUsd += cost;
    bucket.tasks.add(record.taskId);

    if (!inWindow(record.recordedAt)) continue;
    uncachedInputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    cacheReadTokens += u.cacheReadTokens ?? 0;
    cacheWriteTokens += u.cacheWriteTokens ?? 0;
    if ((u.contextUsed ?? 0) > peakContextUsed) {
      peakContextUsed = u.contextUsed ?? 0;
      peakContextSize = Math.max(peakContextSize, u.contextSize ?? 0);
    }
    if (record.billingMode === 'api') {
      if (record.estimatedCostUsd === undefined) unpricedRecords++;
      else {
        pricedRecords++;
        estimatedCostUsd += record.estimatedCostUsd;
      }
    }

    const tStats = perTaskUsage.get(record.taskId) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    tStats.input += u.inputTokens;
    tStats.output += u.outputTokens;
    tStats.cacheRead += u.cacheReadTokens ?? 0;
    tStats.cacheWrite += u.cacheWriteTokens ?? 0;
    tStats.costUsd += cost;
    if (u.contextUsed !== undefined) tStats.contextUsed = Math.max(tStats.contextUsed ?? 0, u.contextUsed);
    if (u.contextSize !== undefined) tStats.contextSize = Math.max(tStats.contextSize ?? 0, u.contextSize);
    perTaskUsage.set(record.taskId, tStats);

    const project = projectMap.get(record.projectId);
    const pEntry = perProject.get(record.projectId) ?? {
      id: record.projectId, name: project?.name ?? record.projectId, tasks: new Set(), tokens: 0, costUsd: 0,
    };
    pEntry.tasks.add(record.taskId);
    pEntry.tokens += rowTokens;
    pEntry.costUsd += cost;
    perProject.set(record.projectId, pEntry);

    const provEntry = perProvider.get(record.providerId) ?? { id: record.providerId, tasks: new Set(), tokens: 0, costUsd: 0 };
    provEntry.tasks.add(record.taskId);
    provEntry.tokens += rowTokens;
    provEntry.costUsd += cost;
    perProvider.set(record.providerId, provEntry);

    const task = taskMap.get(record.taskId);
    const dept: DepartmentId = task?.department ?? project?.department ?? 'software';
    const dEntry = perDepartment.get(dept) ?? { id: dept, label: DEPARTMENT_LABELS[dept], total: 0, completed: 0, tokens: 0 };
    dEntry.tokens += rowTokens;
    perDepartment.set(dept, dEntry);
  }

  const turnsByTask = new Map<string, number>();
  let activeDurationMs = 0;
  for (const s of sessions) {
    turnsByTask.set(s.taskId, (turnsByTask.get(s.taskId) ?? 0) + 1);
    const startMs = Date.parse(s.startedAt);
    const endMs = s.endedAt ? Date.parse(s.endedAt) : nowMs;
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs) {
      // Cap a single unclosed stale session at 2 hours to avoid skewed metrics.
      activeDurationMs += Math.min(endMs - startMs, s.endedAt ? 12 * 3_600_000 : 2 * 3_600_000);
    }
  }

  let totalToolCalls = 0;
  let toolErrorCount = 0;
  const toolCounts = new Map<string, { name: string; count: number; errors: number }>();
  const callIdToTool = new Map<string, string>();
  const commandCounts = new Map<string, number>();
  const toolCallsByTask = new Map<string, number>();

  for (const row of heatmapToolEvents) {
    if (row.event.kind === 'tool_call') {
      ensureDay(row.timestamp).toolCalls++;
      const name = row.event.name.trim() || 'tool';
      callIdToTool.set(row.event.callId, name);
      if (!inWindow(row.timestamp)) continue;
      totalToolCalls++;
      toolCallsByTask.set(row.taskId, (toolCallsByTask.get(row.taskId) ?? 0) + 1);
      const entry = toolCounts.get(name) ?? { name, count: 0, errors: 0 };
      entry.count++;
      toolCounts.set(name, entry);
      const cmd = extractCommandName(row.event.input);
      if (cmd) commandCounts.set(cmd, (commandCounts.get(cmd) ?? 0) + 1);
    } else if (row.event.kind === 'tool_result' && row.event.isError) {
      if (!inWindow(row.timestamp)) continue;
      toolErrorCount++;
      const name = callIdToTool.get(row.event.callId);
      if (name && toolCounts.has(name)) toolCounts.get(name)!.errors++;
    }
  }

  const totalTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const inputDenominator = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate = inputDenominator > 0 ? Math.min(1, cacheReadTokens / inputDenominator) : 0;

  const recentTasks = allTasks
    .slice()
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 12)
    .map(task => {
      const u = perTaskUsage.get(task.id);
      const project = projectMap.get(task.projectId);
      const tInput = u?.input ?? 0;
      const tOutput = u?.output ?? 0;
      const tCache = u?.cacheRead ?? 0;
      const tTotal = tInput + tOutput + tCache + (u?.cacheWrite ?? 0);
      return {
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        projectName: project?.name ?? task.projectId,
        department: task.department ?? project?.department,
        providerId: task.providerId,
        nodeId: task.nodeId,
        status: task.status,
        updatedAt: task.updatedAt,
        turns: turnsByTask.get(task.id) ?? 0,
        toolCalls: toolCallsByTask.get(task.id) ?? 0,
        inputTokens: tInput,
        outputTokens: tOutput,
        cacheReadTokens: tCache,
        totalTokens: tTotal,
        costUsd: u?.costUsd ?? 0,
        ...(u?.contextUsed !== undefined && { contextUsed: u.contextUsed }),
        ...(u?.contextSize !== undefined && { contextSize: u.contextSize }),
      };
    });

  return TelemetryInsightsSchema.parse({
    windowDays,
    kpis: {
      totalTasks: allTasks.length,
      completedTasks: allTasks.filter(t => t.status === 'completed').length,
      archivedTasks: allTasks.filter(t => !!t.mergedTargetCommit).length,
      totalSessions: sessions.length,
      totalTokens,
      estimatedCostUsd,
      pricedRecords,
      unpricedRecords,
      cacheHitRate,
      totalToolCalls,
      toolErrorCount,
      activeDurationMs: Math.round(activeDurationMs),
    },
    tokenBreakdown: {
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      peakContextUsed,
      peakContextSize,
    },
    daily: [...dailyMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-heatmapDays)
      .map(d => ({ date: d.date, tokens: d.tokens, costUsd: d.costUsd, tasks: d.tasks.size, toolCalls: d.toolCalls })),
    byProject: [...perProject.values()]
      .map(p => ({ id: p.id, name: p.name, tasks: p.tasks.size, tokens: p.tokens, costUsd: p.costUsd }))
      .sort((a, b) => b.tokens - a.tokens || b.tasks - a.tasks)
      .slice(0, 8),
    byProvider: [...perProvider.values()]
      .map(p => ({ id: p.id, tasks: p.tasks.size, tokens: p.tokens, costUsd: p.costUsd }))
      .sort((a, b) => b.tokens - a.tokens || b.tasks - a.tasks)
      .slice(0, 8),
    byDepartment: [...perDepartment.values()]
      .sort((a, b) => b.total - a.total || b.tokens - a.tokens),
    topTools: [...toolCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
    topCommands: [...commandCounts.entries()]
      .map(([command, count]) => ({ command, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
    recentTasks,
  });
}
