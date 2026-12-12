import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { extractUsage } from '@agentdesk/acp-runtime';
import type { CostSummary, ProviderManifest, TokenUsage } from '@agentdesk/shared';
import type { StoredUsageRecord } from './store.js';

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
