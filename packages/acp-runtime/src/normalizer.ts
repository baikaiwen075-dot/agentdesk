import { randomUUID } from 'node:crypto';
import {
  AgentEventSchema, PermissionRequestSchema, TokenUsageSchema, USD_TO_CNY,
  type AgentEvent, type PermissionActionType, type PermissionRequest, type RiskLevel, type TokenUsage,
} from '@agentdesk/shared';
import { fields, text, type Fields } from './wire.js';

export type EventContext = Pick<AgentEvent, 'taskId' | 'sessionId'>;

export function agentEvent(context: EventContext, data: Fields): AgentEvent {
  return AgentEventSchema.parse({ ...context, timestamp: new Date().toISOString(), ...data });
}

export interface UsageCursor {
  cumulativeUsd: number;
  messages?: Map<string, TokenUsage>;
}

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/gu;

export function estimateTextTokens(value: string): number {
  if (!value) return 0;
  let cjk = 0;
  for (const _ of value.matchAll(CJK_CHAR)) cjk++;
  const other = Math.max(0, value.length - cjk);
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

export function extractUsage(value: unknown, cursor?: UsageCursor): TokenUsage | undefined {
  const data = fields(value);
  const meta = fields(data._meta);
  const response = fields(data.response);
  const u = fields(
    data.usage ?? data.stats ?? data.tokenUsage ?? data.token_usage
    ?? meta.usage ?? meta.rawUsage ?? meta.billingUsage ?? meta.tokenUsage ?? meta.token_usage
    ?? response.usage ?? data,
  );
  const inputDetails = fields(u.prompt_tokens_details ?? u.inputTokensDetails ?? u.input_token_details);
  const deepseekSplit = typeof u.prompt_cache_miss_tokens === 'number' || typeof u.prompt_cache_hit_tokens === 'number'
    ? Number(u.prompt_cache_miss_tokens ?? 0) + Number(u.prompt_cache_hit_tokens ?? 0) : undefined;
  const inputTokens = u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens
    ?? u.input ?? u.promptTokenCount ?? deepseekSplit;
  const outputTokens = u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens
    ?? u.output ?? u.candidatesTokenCount;
  const nestedCached = inputDetails.cached_tokens ?? inputDetails.cachedTokens;
  const cacheReadTokens = u.cacheReadTokens ?? u.cachedReadTokens ?? u.cache_read_tokens ?? u.cached_read_tokens
    ?? u.cache_read_input_tokens ?? u.cached_input_tokens ?? u.cached ?? u.cachedContentTokenCount
    ?? u.prompt_cache_hit_tokens ?? nestedCached;
  const cacheWriteTokens = u.cacheWriteTokens ?? u.cachedWriteTokens ?? u.cache_write_tokens
    ?? u.cached_write_tokens ?? u.cache_creation_input_tokens;
  const cost = fields(u.cost ?? data.cost);
  const currency = text(cost.currency)?.toUpperCase();
  const rawAmount = typeof cost.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0 ? cost.amount : undefined;
  const usd = rawAmount === undefined ? undefined
    : currency === 'USD' ? rawAmount
    : currency === 'CNY' || currency === 'RMB' ? rawAmount / USD_TO_CNY : undefined;
  const previous = cursor?.cumulativeUsd ?? 0;
  // Context occupancy is a gauge. A growing window does not imply billable input.
  const contextUsed = u.used ?? data.used;
  const contextSize = u.size ?? data.size;
  if ([inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextUsed, contextSize, usd]
    .every((n) => n === undefined)) return;
  const result = TokenUsageSchema.safeParse({
    inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(contextUsed !== undefined && { contextUsed }),
    ...(contextSize !== undefined && { contextSize }),
    ...(usd !== undefined && { directCostUsd: Math.max(0, usd - previous) }),
  });
  if (!result.success) return;
  // Both live and JSONL consumers charge uncached input separately. Codex, OpenAI/Cordis
  // prompt_tokens_details, and DeepSeek prompt_cache_hit_tokens include cached tokens in total input.
  const includesCachedInInput = (u.cached_input_tokens !== undefined && u.input_tokens !== undefined)
    || (u.prompt_cache_hit_tokens !== undefined && (u.prompt_tokens !== undefined || deepseekSplit !== undefined))
    || (nestedCached !== undefined && (u.prompt_tokens !== undefined || u.inputTokens !== undefined || u.input_tokens !== undefined));
  if (includesCachedInInput) {
    result.data.inputTokens = Math.max(0, result.data.inputTokens - (result.data.cacheReadTokens ?? 0));
  }
  const messageId = text(meta.messageId ?? meta['codebuddy.ai/messageId'] ?? data.messageId ?? u.messageId);
  const hasTokenCounts = result.data.inputTokens > 0 || result.data.outputTokens > 0
    || (result.data.cacheReadTokens ?? 0) > 0 || (result.data.cacheWriteTokens ?? 0) > 0;
  if (cursor && messageId && hasTokenCounts) {
    cursor.messages ??= new Map();
    const seen = cursor.messages.get(messageId);
    const next: TokenUsage = {
      inputTokens: Math.max(seen?.inputTokens ?? 0, result.data.inputTokens),
      outputTokens: Math.max(seen?.outputTokens ?? 0, result.data.outputTokens),
      cacheReadTokens: Math.max(seen?.cacheReadTokens ?? 0, result.data.cacheReadTokens ?? 0),
      cacheWriteTokens: Math.max(seen?.cacheWriteTokens ?? 0, result.data.cacheWriteTokens ?? 0),
    };
    cursor.messages.set(messageId, next);
    if (seen) {
      result.data.inputTokens = Math.max(0, result.data.inputTokens - seen.inputTokens);
      result.data.outputTokens = Math.max(0, result.data.outputTokens - seen.outputTokens);
      if (result.data.cacheReadTokens !== undefined) {
        result.data.cacheReadTokens = Math.max(0, result.data.cacheReadTokens - (seen.cacheReadTokens ?? 0));
      }
      if (result.data.cacheWriteTokens !== undefined) {
        result.data.cacheWriteTokens = Math.max(0, result.data.cacheWriteTokens - (seen.cacheWriteTokens ?? 0));
      }
    }
  }
  if (cursor && usd !== undefined) cursor.cumulativeUsd = Math.max(previous, usd);
  return result.data;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
  const block = fields(value);
  return typeof block.text === 'string' ? block.text : text(block.content) ?? '';
}

function message(value: unknown, channel: 'output' | 'thought' | 'plan' = 'output'): Fields[] {
  const body = contentText(value);
  return body ? [{ kind: 'message', text: body, channel }] : [];
}

function call(id: unknown, name: unknown, input: unknown): Fields {
  return { kind: 'tool_call', callId: text(id) ?? 'unknown', name: text(name) ?? 'tool', input: input ?? null };
}

function result(id: unknown, output: unknown, failed: boolean): Fields {
  return { kind: 'tool_result', callId: text(id) ?? 'unknown', output: output ?? null, isError: failed };
}

export function normalizeAcpUpdate(payload: unknown, context: EventContext, cursor?: UsageCursor): AgentEvent[] {
  const params = fields(payload);
  const update = fields(params.update ?? params);
  const { sessionUpdate, toolCallId, status, content } = update;
  const events: Fields[] = [];
  switch (sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      events.push(...message(content ?? update.text, sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'output'));
      break;
    case 'plan':
      if (Array.isArray(update.entries)) events.push(...message(update.entries, 'plan'));
      break;
    case 'tool_call':
      events.push(call(toolCallId, update.title ?? update.kind, update.rawInput));
      break;
    case 'tool_call_update':
    case 'tool_result':
      if (sessionUpdate === 'tool_result' || status === 'completed' || status === 'failed'
        || update.rawOutput !== undefined || update.output !== undefined) {
        events.push(result(toolCallId, update.rawOutput ?? update.output ?? content, status === 'failed' || update.isError === true));
      }
      break;
  }
  const usage = extractUsage(sessionUpdate === 'usage_update' || sessionUpdate === 'usage' ? update : update.usage, cursor);
  if (usage) events.push({ kind: 'usage', usage });
  return events.map((event) => agentEvent(context, event));
}

function headlessBlock(block: Fields): Fields[] {
  switch (block.type) {
    case 'text':
    case 'text_delta':
    case 'agent_message':
      return message(block.text);
    case 'reasoning':
      return message(block.text, 'thought');
    case 'thinking':
      return message(block.thinking, 'thought');
    case 'tool_use':
      return [call(block.id ?? block.tool_id, block.name ?? block.tool_name, block.input ?? block.parameters)];
    case 'tool_result':
      return [result(block.tool_use_id ?? block.tool_id, block.content ?? block.output,
        block.is_error === true || block.status === 'error' || block.status === 'failed')];
    default:
      return [];
  }
}

export function normalizeHeadlessLine(line: string, context: EventContext): AgentEvent[] {
  let data: Fields;
  try {
    data = fields(JSON.parse(line));
  } catch {
    return line.trim() ? [agentEvent(context, { kind: 'diagnostic', level: 'warning', message: line })] : [];
  }
  const events: Fields[] = [];
  const msg = fields(data.message);
  const item = fields(data.item);
  switch (data.type) {
    case 'assistant':
    case 'user':
      if (Array.isArray(msg.content)) {
        for (const value of msg.content) {
          const block = fields(value);
          if (data.type === 'assistant' || block.type === 'tool_result') events.push(...headlessBlock(block));
        }
      } else if (data.type === 'assistant') events.push(...message(msg.content));
      break;
    case 'stream_event':
      events.push(...headlessBlock(fields(fields(data.event).delta)));
      break;
    case 'item.started':
    case 'item.completed':
      if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(String(item.type))) {
        events.push(data.type === 'item.started'
          ? call(item.id, item.tool ?? item.type, item.command ?? item.arguments ?? item.changes ?? item.query)
          : result(item.id, item.aggregated_output ?? item.result ?? item.changes ?? item,
            item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)));
      } else if (data.type === 'item.completed') events.push(...headlessBlock(item));
      break;
    case 'message':
      if (data.role !== 'user') events.push(...message(data.content ?? data.text));
      break;
    default:
      events.push(...headlessBlock(data));
  }
  // Tool failures are recoverable by the agent. Only top-level terminal frames end the turn.
  if (data.type !== 'tool_result' && (data.is_error === true || data.type === 'error' || data.type === 'turn.failed'
    || data.subtype === 'error' || data.status === 'failed' || data.status === 'error')) {
    events.push({ kind: 'diagnostic', level: 'error',
      message: text(data.message) ?? text(fields(data.error).message) ?? text(data.result) ?? line });
  }
  const usage = extractUsage(data.usage ?? data.stats ?? (data.type === 'usage' ? data : undefined))
    ?? extractUsage(msg.usage) ?? extractUsage(fields(data.event).usage);
  if (usage) events.push({ kind: 'usage', usage });
  return events.map((event) => agentEvent(context, event));
}

const actions: Record<string, [PermissionActionType, RiskLevel]> = {
  read: ['read_file', 'low'], search: ['read_file', 'low'], read_file: ['read_file', 'low'],
  edit: ['write_file', 'low'], write: ['write_file', 'low'], write_file: ['write_file', 'low'],
  move: ['write_file', 'medium'], delete: ['delete_file', 'high'], delete_file: ['delete_file', 'high'],
  execute: ['run_command', 'medium'], run_command: ['run_command', 'medium'],
  fetch: ['network', 'medium'], git_commit: ['git_commit', 'medium'], git_push: ['git_push', 'high'],
};

function inferKind(title: string): string {
  if (/^(?:read|view)(?:[ _-]?file)?\b/i.test(title)) return 'read';
  if (/^(?:delete|remove)(?:[ _-]?file)?\b/i.test(title)) return 'delete';
  if (/^(?:write|edit|create|update)(?:[ _-]?file)?\b/i.test(title)) return 'edit';
  if (/^(?:bash|shell|execute|run|git|rm|format|del)\b/i.test(title)) return 'execute';
  return 'other';
}

export function normalizePermissionRequest(payload: unknown, context: EventContext): PermissionRequest {
  const tool = fields(fields(payload).toolCall);
  const input = fields(tool.rawInput);
  const kind = text(tool.kind) ?? inferKind(text(tool.title) ?? '');
  const fileTool = /^(?:edit|move|read|write|delete|read_file|write_file|delete_file)$/.test(kind);
  const locations = Array.isArray(tool.locations) ? tool.locations.map((loc) => fields(loc).path) : [];
  const paths = [...new Set([
    input.path, input.file_path, input.filePath, input.targetPath, input.target_path,
    input.source, input.destination, input.oldPath, input.newPath,
    fileTool ? text(tool.rawInput) : undefined,
    ...(Array.isArray(input.paths) ? input.paths : []), ...locations,
  ].map(text).filter((path): path is string => path !== undefined))];
  const cmd = input.command ?? input.cmd ?? (kind === 'execute' || kind === 'run_command' ? tool.rawInput : undefined);
  const args = Array.isArray(input.args) ? input.args : [];
  const argv = Array.isArray(cmd) ? cmd : text(cmd) ? [cmd] : [];
  const command = argv.length ? text([...argv, ...args].filter((c) => typeof c === 'string').join(' ')) : undefined;
  const fallback: PermissionActionType = command ? 'run_command' : paths.length ? 'write_file' : 'mcp_call';
  const [action, risk] = Object.hasOwn(actions, kind) ? actions[kind]! : [fallback, 'medium'];
  return PermissionRequestSchema.parse({
    ...context, timestamp: new Date().toISOString(), id: randomUUID(), action, risk,
    description: text(tool.title) ?? command ?? (kind || 'Tool permission'),
    ...(paths.length && { targetPath: paths[0] }),
    ...(paths.length > 1 && { additionalPaths: paths.slice(1) }),
    ...(command && { command }),
  });
}
