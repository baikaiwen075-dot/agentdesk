import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { resolveSecretTemplates } from '@agentdesk/config-compiler';
import {
  AgentDeskError, BriefingWebhookConfigSchema, DEPARTMENTS, DEPARTMENT_LABELS, GenerateBriefingSchema,
  pendingReviews, USD_TO_CNY, type BriefingInput, type BriefingWebhookConfig, type Project, type StoredBriefing,
  COLLECTOR_MODE_META, type CollectorMode, type PipelineSeverity, type StoredSchedule, type TokenUsage,
} from '@agentdesk/shared';
import { summarizeUsage } from './cost-calculator.js';
import { ingestBriefingMemory } from './memory.js';
import { assessReviewVerdict } from './review-verdict.js';
import type { AgentDeskStore, StoredTask } from './store.js';

type Stats = StoredBriefing['stats'];
const tokens = (u: TokenUsage) => u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
const blankStats = (): Stats => ({
  totalTasks: 0, completedTasks: 0, reviewingTasks: 0, failedTasks: 0, activeTasks: 0, pendingApprovals: 0,
  activeSchedules: 0, totalTokens: 0, estimatedApiCostUsd: 0, byDepartment: {},
});
const localStamp = (iso: string) => new Date(iso).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
type Report = Pick<StoredBriefing, 'title' | 'windowStart' | 'windowEnd' | 'stats' | 'highlights' | 'anomalies'
  | 'pendingDecisions' | 'aiNarrative'>;

function markdown(report: Report) {
  const { stats: s, windowStart, windowEnd } = report;
  const bullets = (items: string[]) => items.length ? items.map(line => '- ' + line) : ['- 暂无'];
  const progress = DEPARTMENTS.flatMap(id => {
    const d = s.byDepartment[id];
    return d ? [DEPARTMENT_LABELS[id] + ' · 共 ' + d.total + ' 项，完成 ' + d.completed + '，运行中 ' + d.active
      + '，待审阅 ' + d.reviewing + '，失败 ' + d.failed] : [];
  });
  return [
    '# ' + report.title, '', localStamp(windowStart) + ' 至 ' + localStamp(windowEnd) + '（主机时间）',
    ...(report.aiNarrative ? ['', '## AI 摘要', report.aiNarrative] : []),
    '', '## 工作概览', '共 ' + s.totalTasks + ' 项任务，完成 ' + s.completedTasks + '，运行中 ' + s.activeTasks
      + '，待审阅 ' + s.reviewingTasks + '，失败 ' + s.failedTasks + '。',
    '当前待审批 ' + s.pendingApprovals + ' 项，已启用定时任务 ' + s.activeSchedules + ' 项。',
    '用量 ' + s.totalTokens.toLocaleString('zh-CN') + ' Token，API 估算费用 ¥'
      + Number((s.estimatedApiCostUsd * USD_TO_CNY).toFixed(4)) + ' ($' + Number(s.estimatedApiCostUsd.toFixed(6)) + ')。',
    '', '## 各部门生产进度', ...bullets(progress), '', '## 成果亮点', ...bullets(report.highlights),
    '', '## 异常与风险', ...bullets(report.anomalies), '', '## 待决策事项', ...bullets(report.pendingDecisions),
  ].join('\n');
}

export interface WebhookOptions {
  resolveSecret?: (name: string) => string | undefined;
  fetchImpl?: typeof fetch;
}

const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['169.254.0.0', 16], ['100.64.0.0', 10], ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(ip, bits);
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('::', 96, 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addSubnet('ff00::', 8, 'ipv6');

function unwrapMappedIpv4(address: string): string | undefined {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) return undefined;
  const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function privateAddress(address: string) {
  const mapped = unwrapMappedIpv4(address);
  if (mapped) return blocked.check(mapped, 'ipv4');
  const family = isIP(address);
  if (!family) return true;
  return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

type Delivery = Pick<StoredBriefing, 'webhookStatus' | 'webhookError'>;
type Message = Pick<StoredBriefing, 'title' | 'markdown' | 'stats' | 'createdAt'>;
export const webhookTestMessage = (): Message => ({
  title: 'AgentDesk 测试推送', markdown: 'AgentDesk 测试推送 · Telegram / 简报通道已连接', stats: blankStats(), createdAt: new Date().toISOString(),
});

export function formatScheduledTaskPushMessage(
  schedule: StoredSchedule, task: StoredTask, project: Project, assistantReply?: string,
  pipeline?: { mode: CollectorMode; severity: PipelineSeverity; skippedLlm: boolean; durationMs?: number },
): Message {
  const dept = DEPARTMENT_LABELS[task.department ?? project.department ?? 'software'];
  const statusLabel = task.status === 'completed' ? '已完成'
    : task.status === 'reviewing' ? '待审阅'
    : task.status === 'cancelled' ? '已取消' : '执行失败';
  const badge = pipeline?.skippedLlm && pipeline.severity === 'ok' ? '【产线绿灯 · 0 Token】'
    : pipeline?.severity === 'alert' ? '【产线告警】'
    : pipeline?.severity === 'warn' ? '【产线预警】'
    : task.status === 'completed' || task.status === 'reviewing' ? '【产线完成】' : '【产线异常】';
  const lines = [
    `${badge} ${schedule.name}`,
    `部门/项目：${dept} · ${project.name}`,
    `任务：${task.title}`,
    `状态：${statusLabel} · 节点 ${task.nodeId} · 模型 ${task.providerId ?? '未记录'}`,
  ];
  if (pipeline) {
    const durationSec = pipeline.durationMs === undefined ? '' : (pipeline.durationMs / 1000).toFixed(2);
    lines.push(`采集引擎：${COLLECTOR_MODE_META[pipeline.mode].label}${durationSec ? ` · ${durationSec}s` : ''}`
      + (pipeline.skippedLlm ? ' · 0 Token 绿灯直出' : ' · 单轮 1-shot 研判'));
  }
  if (task.verificationStatus) lines.push(`自动验证：${task.verificationStatus === 'passed' ? '通过' : '未通过'}`);
  if (task.reviewSummary) {
    const verdict = assessReviewVerdict(task.reviewSummary);
    lines.push(`交叉审阅：${verdict.passed ? '绿灯通过' : verdict.severity === 'high_or_medium' ? '发现中高危问题' : '已完成'}`);
  }
  const summary = assistantReply?.trim();
  if (summary) {
    const clipped = summary.length > 2600 ? summary.slice(0, 2600) + '\n…（已截断）' : summary;
    lines.push('', '执行摘要：', clipped);
  }
  return {
    title: `${badge} ${schedule.name}`,
    markdown: lines.join('\n'),
    stats: blankStats(),
    createdAt: new Date().toISOString(),
  };
}

export async function deliverBriefingWebhook(config: BriefingWebhookConfig | undefined, briefing: Message,
  { resolveSecret = () => undefined, fetchImpl }: WebhookOptions = {}): Promise<Delivery> {
  if (!config?.enabled) return { webhookStatus: 'skipped' };
  const failed = (webhookError: string): Delivery => ({ webhookStatus: 'failed', webhookError });
  try {
    BriefingWebhookConfigSchema.parse(config);
    const endpoint = new URL(config.url);
    const host = endpoint.hostname.replace(/^\[|\]$|\.$/g, '');
    if (/(^|\.)(localhost|local)$/.test(host) || (isIP(host) && privateAddress(host))) {
      return failed('禁止向本机或内网地址发送 Webhook');
    }
    const resolve = (name: string) => resolveSecret(name) || undefined;
    const url = resolveSecretTemplates(config.url, resolve);
    if (new URL(url).origin !== endpoint.origin) return failed('Webhook 地址无效');
    const headers = new Headers({ 'Content-Type': 'application/json' });
    for (const [key, value] of Object.entries(config.headers ?? {})) headers.set(key, resolveSecretTemplates(value, resolve));
    const { title, markdown: text, stats, createdAt } = briefing;
    const tgText = text.length > 4000 ? text.slice(0, 3970) + '\n\n…（完整内容请在 AgentDesk 查看）' : text;
    const payload = {
      feishu: { msg_type: 'text', content: { text } }, telegram: { chat_id: config.telegramChatId, text: tgText },
      discord: { content: text.slice(0, 1950) }, generic: { title, markdown: text, stats, createdAt },
    }[config.kind];
    const signal = AbortSignal.timeout(10_000);
    if (!fetchImpl && !isIP(host)) {
      const records = await lookup(host, { all: true });
      if (!records.length || records.some(r => privateAddress(r.address))) return failed('禁止向内网地址发送 Webhook');
    }
    const response = await (fetchImpl ?? fetch)(url, {
      method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error',
    });
    if (!response.ok) return failed('Webhook 返回 HTTP ' + response.status);
    if (config.kind === 'feishu' || config.kind === 'telegram') {
      const result: unknown = await response.json().catch(() => null);
      if (result && typeof result === 'object' && (('code' in result && result.code !== 0)
        || ('ok' in result && result.ok === false))) return failed('推送平台拒绝了消息，请检查配置');
    } else await response.body?.cancel();
    return { webhookStatus: 'sent' };
  } catch (error) {
    // Never reflect fetch errors, response bodies or expanded secrets into a record or a relay frame.
    return failed(error instanceof AgentDeskError && error.code === 'SECRET_NOT_FOUND'
      ? 'SECRET_NOT_FOUND · 未配置推送密钥' : 'Webhook 推送失败，请检查地址、网络和密钥引用');
  }
}

export type GenerateBriefingInput = BriefingInput & { scheduleId?: string };
export async function buildBriefing(store: AgentDeskStore, input: GenerateBriefingInput,
  narrate: (project: Project, providerId: string, report: string) => Promise<string>, options: WebhookOptions) {
  const { scheduleId, ...params } = input;
  const { projectId, providerId, windowHours, pushWebhook } = GenerateBriefingSchema.parse(params);
  const destination = pushWebhook ? store.getBriefingWebhook() : undefined;
  const projects = projectId ? [store.requireProject(projectId)] : store.listProjects();
  const byId = new Map(projects.map(p => [p.id, p]));
  const end = Date.now(), start = end - windowHours * 3_600_000;
  const within = (iso: string) => Date.parse(iso) >= start && Date.parse(iso) <= end;
  const windowStart = new Date(start).toISOString(), windowEnd = new Date(end).toISOString();
  const name = scheduleId && store.getSchedule(scheduleId)?.name;
  const title = (name || (projectId ? projects[0]!.name : '个人') + '综合简报') + ' · ' + localStamp(windowEnd);
  const stats = blankStats();
  const report: Report = { title, windowStart, windowEnd, stats, highlights: [], anomalies: [], pendingDecisions: [] };
  const tasks = store.listTasks({ projectId });
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const fallbacks = store.quotaFallbacks(windowStart, windowEnd, projectId);
  for (const task of tasks) {
    const project = byId.get(task.projectId)!;
    const label = project.name + ' / ' + task.title;
    if (fallbacks.has(task.id)) report.anomalies.push('模型限额，已切换备选 · ' + label);
    if (!within(task.updatedAt)) continue;
    const department = project.department ?? task.department ?? 'software';
    const d = stats.byDepartment[department] ??= { total: 0, completed: 0, reviewing: 0, active: 0, failed: 0 };
    stats.totalTasks++;
    d.total++;
    if (task.status === 'completed') {
      d.completed++;
      stats.completedTasks++;
      report.highlights.push((task.mergedTargetCommit ? '已合并' : '已完成') + ' · ' + label);
    } else if (task.status === 'reviewing') {
      d.reviewing++;
      stats.reviewingTasks++;
    } else if (task.status === 'failed') {
      d.failed++;
      stats.failedTasks++;
      report.anomalies.push('执行失败 · ' + label);
    } else if (task.status !== 'cancelled') {
      d.active++;
      stats.activeTasks++;
    }
    const verdict = task.reviewSummary && assessReviewVerdict(task.reviewSummary);
    if (verdict && verdict.severity === 'high_or_medium') report.anomalies.push('审阅发现中高危问题 · ' + label);
    if (task.autoReviewLoop && verdict && verdict.passed) report.highlights.push('Auto-Loop 绿灯 · ' + label);
  }
  // Pending actions remain actionable even if their last change predates this window.
  for (const { request } of store.listApprovals(undefined, 'pending')) {
    const task = taskById.get(request.taskId);
    if (!task) continue;
    stats.pendingApprovals++;
    report.pendingDecisions.push('待审批 · ' + task.title + ' · ' + request.description);
  }
  for (const task of pendingReviews(tasks)) {
    report.pendingDecisions.push((task.raceId ? '赛马待采纳' : '待审阅与合并') + ' · ' + task.title);
  }
  stats.activeSchedules = store.listSchedules(projectId).filter(s => s.enabled).length;
  const usage = summarizeUsage(store.listUsageRecords({ projectId }).filter(r => within(r.recordedAt)));
  stats.totalTokens = tokens(usage.apiUsage) + tokens(usage.subscriptionUsage);
  stats.estimatedApiCostUsd = usage.estimatedApiCostUsd;
  if (usage.unpricedApiRecords) report.anomalies.push(usage.unpricedApiRecords + ' 条 API 用量尚未定价');
  if (providerId) {
    try {
      const owner = projects.find(p => p.dataPolicy === 'private') ?? projects[0];
      if (!owner) throw new Error('尚无项目');
      const narrative = (await narrate(owner, providerId, markdown(report))).trim();
      if (!narrative) throw new Error('未返回摘要');
      report.aiNarrative = narrative;
    } catch (error) {
      report.anomalies.push(error instanceof AgentDeskError && error.code === 'PRIVACY_POLICY_VIOLATION'
        ? '隐私策略不允许使用所选模型，已跳过 AI 摘要。' : '本次 AI 摘要暂不可用，已保留完整统计。');
    }
  }
  const record = { ...report, projectId, providerId, scheduleId, windowHours, markdown: markdown(report), createdAt: windowEnd };
  const delivery = await deliverBriefingWebhook(destination, record, options);
  const briefing = store.createBriefing({ ...record, ...delivery });
  try { ingestBriefingMemory(store, briefing); }
  catch { console.warn('简报已保存，长期记忆索引失败'); }
  return briefing;
}
