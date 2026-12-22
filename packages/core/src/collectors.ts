import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import * as os from 'node:os';
import {
  inheritedEnvironment, UTF8_PROCESS_ENV, type CollectedPipelineResult, type PipelineSeverity,
} from '@agentdesk/shared';

interface ProbeResult { stdout: string; stderr: string; code: number }
export interface OpsHealthDeps {
  now?: () => Date;
  platform?: NodeJS.Platform;
  hostname?: () => string;
  arch?: () => string;
  cpus?: () => number;
  totalmem?: () => number;
  freemem?: () => number;
  loadavg?: () => number[];
  uptime?: () => number;
  statfs?: (targetPath: string) => { blocks: number; bavail: number; bsize: number; files: number; ffree: number };
  diskPath?: string;
  exec?: (cmd: string, args: readonly string[]) => Promise<ProbeResult>;
}

export interface TechIntelDeps {
  now?: () => Date;
  fetchImpl?: typeof fetch;
  recentMemoryTexts?: readonly string[];
  timeoutMs?: number;
}
export interface CollectorDeps { ops?: OpsHealthDeps; intel?: TechIntelDeps }
export type { CollectedPipelineResult } from '@agentdesk/shared';

function execProbe(cmd: string, args: readonly string[]): Promise<ProbeResult> {
  return new Promise(resolve => {
    execFile(cmd, args, {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024,
      env: { ...inheritedEnvironment(process.env), ...UTF8_PROCESS_ENV },
    }, (error, stdout, stderr) => resolve({
      stdout, stderr: stderr || error?.message || '', code: error ? Number(error.code) || 1 : 0,
    }));
  });
}

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
const markdown = (s: string) => s.replace(/[<>&]/g, c => c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;')
  .replace(/[\\|[\]*_]/g, '\\$&');

// Never truncate before masking. Strip the short-iso envelope so timestamps and PIDs do not affect grouping.
function journalErrors(stdout: string) {
  const counts = new Map<string, number>();
  for (const line of stdout.split(/\r?\n/).slice(-21)) {
    const message = clean(line)
      .replace(/\b(?:bearer|basic)\s+["']?[^\s"',;]+/gi, '[REDACTED]')
      .replace(/\b[\w.-]{0,64}(?:token|password|passwd|secret|key|authorization|cookie)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/gi, '[REDACTED]')
      .replace(/(?:sk-|gh[pousr]_|github_pat_|bot\d+:)[\w-]+/gi, '[REDACTED]')
      .replace(/^\d{4}-\d\d-\d\dT\S+\s+\S+\s+(?:\S+?:\s*)?/, '');
    if (!message || message.startsWith('-- ') || counts.size >= 20 && !counts.has(message)) continue;
    counts.set(message, (counts.get(message) ?? 0) + 1);
  }
  return Array.from(counts, ([message, count]) => ({ message: clip(message, 240), count }));
}

function listeningPorts(stdout: string) {
  const ports = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const port = Number(line.trim().split(/\s+/)[4]?.match(/:(\d+)$/)?.[1]);
    if (port > 0 && port <= 65535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b).slice(0, 40);
}

const units = ['agentdesk-daemon', 'agentdesk-relay'] as const;
const unavailable = '不可用';
function serviceState(output?: string) {
  const values = output?.trim().split(/\r?\n/).map(s => s.trim().replace(/^(ActiveState|LoadState)=/, '')) ?? [];
  if (values.includes('not-found')) return '未安装';
  // systemctl may return the properties in either order.
  return values.includes('loaded') ? values.find(s => s !== 'loaded' && /^[a-z-]+$/.test(s)) ?? unavailable : unavailable;
}

async function linuxHealth(exec: NonNullable<OpsHealthDeps['exec']>) {
  async function probe(cmd: string, ...args: string[]) {
    try {
      const result = await exec(cmd, args);
      // A timeout, permission failure or maxBuffer overflow does not yield a reliable partial count.
      if (result.code === 0 && !/permission denied|not seeing messages/i.test(result.stderr)) return result.stdout;
    } catch { /* Missing optional system tools are reported as unavailable. */ }
  }
  const since = ['--since', '24 hours ago'];
  const show = (unit: string) => probe('systemctl', 'show', '-p', 'LoadState,ActiveState', '--value', unit);
  const [failed, daemon, relay, logs, sockets, ssh] = await Promise.all([
    probe('systemctl', '--no-pager', '--plain', '--failed', '--no-legend'),
    show(units[0]), show(units[1]),
    probe('journalctl', '-u', units[0], '-u', units[1], ...since, '-p', 'err..emerg', '--no-pager', '-n', '20', '-o', 'short-iso'),
    probe('ss', '-tuln'),
    probe('journalctl', '-u', 'ssh', '-u', 'sshd', ...since, '--no-pager', '-q'),
  ]);
  return {
    failedUnits: failed?.split(/\r?\n/).map(s => s.trim().replace(/^●\s*/, '').split(/\s+/)[0]!)
      .filter(name => name.includes('.')).slice(0, 12).map(name => clip(name, 72)),
    states: [serviceState(daemon), serviceState(relay)],
    errors: logs === undefined ? undefined : journalErrors(logs),
    ports: sockets === undefined ? undefined : listeningPorts(sockets),
    sshFailures: ssh?.split(/\r?\n/).filter(s => /Failed password|Invalid user/i.test(s)).length,
  };
}

const percent = (total: number, free: number) => total > 0 ? 100 * (total - free) / total : undefined;
const pct = (value?: number) => value === undefined ? unavailable : value.toFixed(1) + '%';
const level = { ok: '正常', warn: '预警', alert: '告警' };

export async function collectOpsHealth(deps: OpsHealthDeps = {}): Promise<CollectedPipelineResult> {
  const now = deps.now ?? (() => new Date());
  const start = now();
  const platform = deps.platform ?? process.platform;
  const hostname = clip(clean((deps.hostname ?? os.hostname)()), 128);
  const arch = (deps.arch ?? os.arch)();
  const cpuCount = deps.cpus?.() ?? os.cpus().length;
  const [load1m = 0, load5m = 0, load15m = 0] = (deps.loadavg ?? os.loadavg)();
  const uptimeSeconds = Math.floor((deps.uptime ?? os.uptime)());
  const memUsedPct = percent((deps.totalmem ?? os.totalmem)(), (deps.freemem ?? os.freemem)());
  const diskPath = deps.diskPath ?? (platform === 'win32' ? process.cwd() : '/');
  let diskUsedPct, inodeUsedPct;
  try {
    const disk = (deps.statfs ?? statfsSync)(diskPath);
    diskUsedPct = percent(disk.blocks, disk.bavail);
    inodeUsedPct = percent(disk.files, disk.ffree);
  } catch { /* A missing mount must not prevent the other probes. */ }
  const linux = platform === 'linux' ? await linuxHealth(deps.exec ?? execProbe) : undefined;
  const errors = linux?.errors ?? [];
  const failedUnits = linux?.failedUnits ?? [];
  const alerts: string[] = [];
  const warnings: string[] = [];
  const threshold = (name: string, value: number | undefined, warn: number, alert: number) => {
    if (value !== undefined && value >= warn) (value >= alert ? alerts : warnings).push(name + '使用率 ' + pct(value));
  };
  threshold('内存', memUsedPct, 85, 92);
  threshold('磁盘', diskUsedPct, 80, 90);
  threshold('inode', inodeUsedPct, 80, 90);
  if (cpuCount > 0 && load15m > cpuCount * 1.2) {
    (load15m > cpuCount * 2 ? alerts : warnings).push('15 分钟负载 ' + load15m + '（' + cpuCount + ' 核）');
  }
  linux?.states.forEach((state, i) => {
    if (!['active', '未安装', unavailable].includes(state)) alerts.push(units[i] + ' 状态为 ' + state);
  });
  if (failedUnits.length) alerts.push('systemd 失败单元：' + failedUnits.join('、'));
  if (errors.length) warnings.push('AgentDesk 错误日志 ' + errors.length + ' 类');
  if (linux?.sshFailures !== undefined && linux.sshFailures >= 50) warnings.push('SSH 登录失败 ' + linux.sshFailures + ' 次');
  const anomalies = [...alerts, ...warnings];
  const severity: PipelineSeverity = alerts.length ? 'alert' : warnings.length ? 'warn' : 'ok';
  const headline = hostname + ' 运维巡检 · ' + level[severity] + ' · ' + anomalies.length + ' 项异常';
  const stats = {
    hostname, platform, arch, cpuCount, load1m, load5m, load15m, uptimeSeconds, memUsedPct: memUsedPct ?? unavailable,
    diskUsedPct: diskUsedPct ?? unavailable, inodeUsedPct: inodeUsedPct ?? unavailable,
    failedUnits: linux?.failedUnits?.length ?? unavailable, sshFailures: linux?.sshFailures ?? unavailable,
    errorLogCount: linux?.errors?.length ?? unavailable, listeningPorts: linux?.ports?.join(', ') ?? unavailable,
    daemon: linux?.states[0] ?? unavailable, relay: linux?.states[1] ?? unavailable,
  };
  const collectedAt = start.toISOString();
  const rows = [
    ['平台', platform + ' / ' + arch], ['运行时间', uptimeSeconds + ' 秒'], ['CPU 核数', String(cpuCount)],
    ['负载（1 / 5 / 15 分钟）', [load1m, load5m, load15m].join(' / ')],
    ['内存使用率', pct(memUsedPct)], ['磁盘使用率', pct(diskUsedPct)], ['inode 使用率', pct(inodeUsedPct)],
    [units[0], stats.daemon], [units[1], stats.relay], ['systemd 失败单元', linux?.failedUnits?.join('、') ?? unavailable],
    ['监听端口', stats.listeningPorts], ['24 小时 SSH 登录失败', String(stats.sshFailures)],
  ];
  const deterministicMarkdown = [
    '# ' + markdown(headline), '', '采集时间（UTC） ' + collectedAt, '', '| 指标 | 结果 |', '| --- | --- |',
    ...rows.map(([name, value]) => '| ' + name + ' | ' + markdown(value || '无') + ' |'),
    '', '## 异常摘要', '', ...anomalies.map(s => '- ' + markdown(s)), ...(!anomalies.length ? ['可用指标均未触发阈值。'] : []),
    '', '## AgentDesk 近 24 小时错误日志', '',
    ...errors.map(e => '- ' + e.count + ' 次 · ' + markdown(e.message).replaceAll('\\[REDACTED\\]', '[REDACTED]')),
    ...(!errors.length ? [linux?.errors ? '无错误记录。' : unavailable] : []),
  ].join('\n');
  const compactContext = boundedContext({ stats, anomalies }, 'errors', errors, 4000);
  return { mode: 'ops_health', reportFileName: 'ops-health-report.md', collectedAt, severity, headline, stats,
    anomalies, compactContext, deterministicMarkdown, durationMs: Math.max(0, +now() - +start) };
}

// Drop whole records, never split a JSON string or a link at the context boundary.
function boundedContext(summary: object, key: string, items: readonly unknown[], limit: number) {
  const kept: unknown[] = [];
  let result = JSON.stringify({ ...summary, [key]: kept });
  for (const item of items) {
    kept.push(item);
    const next = JSON.stringify({ ...summary, [key]: kept });
    if (next.length > limit) break;
    result = next;
  }
  return result.length <= limit ? result : JSON.stringify({ truncated: true, [key]: [] });
}

type Feed = { source: string; title: string; url: string; description: string; score: number; repo?: string };
const repoName = /^[\w.-]+\/[\w.-]+$/;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const score = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
function external(value: unknown, limit = 200) {
  if (typeof value !== 'string') return '';
  return clip(clean(value.replace(/<[^<>]*>/g, ' ').replace(/[<>]/g, ' ')), limit);
}

function publicLink(value: unknown) {
  if (typeof value !== 'string' || value.length > 512 || /[<>\p{Cc}]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Fall back to the public discussion page. */ }
}

function repositories(json: unknown, source: string) {
  if (!object(json) || !Array.isArray(json.items)) throw new Error('GitHub 响应无效');
  return json.items.slice(0, 10).flatMap((row: unknown): Feed[] => {
    if (!object(row) || typeof row.full_name !== 'string' || !repoName.test(row.full_name) || row.full_name.length > 160) return [];
    const repo = row.full_name;
    return [{ source, repo, title: repo, url: 'https://github.com/' + repo,
      description: external(row.description), score: score(row.stargazers_count) }];
  });
}

function papers(json: unknown) {
  if (!Array.isArray(json)) throw new Error('Hugging Face 响应无效');
  return json.slice(0, 10).flatMap((row: unknown): Feed[] => {
    if (!object(row) || !object(row.paper)) return [];
    const p = row.paper;
    const title = external(p.title ?? row.title);
    if (!title || typeof p.id !== 'string' || !/^[\w.-]{1,100}$/.test(p.id)) return [];
    return [{ source: 'Hugging Face', title, url: 'https://huggingface.co/papers/' + p.id,
      description: external(p.summary ?? row.summary), score: score(p.upvotes ?? row.upvotes) }];
  });
}

const hn = 'https://hacker-news.firebaseio.com/v0/';
async function stories(get: (url: string) => Promise<unknown>) {
  const ids = await get(hn + 'topstories.json');
  if (!Array.isArray(ids)) throw new Error('Hacker News 响应无效');
  const items: Feed[] = [];
  let failed = false;
  const top = ids.slice(0, 18).filter((id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
  for (let i = 0; i < top.length; i += 6) {
    const batch = await Promise.allSettled(top.slice(i, i + 6).map(async id => {
      const row = await get(hn + 'item/' + id + '.json');
      if (!object(row)) return;
      const title = external(row.title);
      if (!title) return;
      return { source: 'Hacker News', title, url: publicLink(row.url) ?? 'https://news.ycombinator.com/item?id=' + id,
        description: external(row.text), score: score(row.score) };
    }));
    for (const result of batch) {
      if (result.status === 'rejected') failed = true;
      else if (result.value) items.push(result.value);
    }
  }
  return { items, failed };
}

function deduplicate(feeds: Feed[], memories: readonly string[]) {
  const urls = new Set<string>();
  const repos = new Set<string>();
  const titles = new Set<string>();
  const normalizeUrl = (url: string) => url.toLowerCase().replace(/\/+$/, '');
  const history = memories.map(text => text.toLowerCase().replace(/\s+/g, ' ').replace(/\\([_*])/g, '$1'));
  for (const text of history) {
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>"'()[\]，。；、]+/g)) urls.add(normalizeUrl(url.replace(/[.,;]+$/, '')));
    const slugs = text.replace(/https?:\/\/github\.com\//g, ' ');
    for (const [, name] of slugs.matchAll(/(?:^|[^\w.-])([\w.-]+\/[\w.-]+)/g)) repos.add(name!.replace(/\.$/, ''));
  }
  return feeds.filter(item => {
    const url = normalizeUrl(item.url);
    const title = item.title.toLowerCase();
    const repo = item.repo?.toLowerCase();
    if (urls.has(url) || titles.has(title) || (repo && repos.has(repo))) return false;
    if (!repo && history.some(text => {
      const at = text.indexOf(title);
      return at >= 0 && !/\w/.test(text[at - 1] ?? '') && !/\w/.test(text[at + title.length] ?? '');
    })) return false;
    urls.add(url);
    titles.add(title);
    if (repo) repos.add(repo);
    return true;
  });
}

export async function collectTechIntel(deps: TechIntelDeps = {}): Promise<CollectedPipelineResult> {
  const now = deps.now ?? (() => new Date());
  const start = now();
  const day = (ago: number) => new Date(+start - ago * 86_400_000).toISOString().slice(0, 10);
  const gh = 'https://api.github.com/search/repositories?q=';
  const sources = [
    { name: 'GitHub 新项目', url: gh + 'created:>=' + day(7) + '+stars:>=50&sort=stars&order=desc&per_page=10' },
    { name: 'GitHub AI', url: gh + '(ai+OR+llm+OR+agent)+pushed:>=' + day(2) + '+stars:>=200&sort=updated&order=desc&per_page=10' },
    { name: 'Hacker News', url: hn + 'topstories.json' },
    { name: 'Hugging Face', url: 'https://huggingface.co/api/daily_papers' },
  ];
  // Each source has its own deadline, including all batches of HN item requests.
  const results = await Promise.allSettled(sources.map(async ({ name, url }) => {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? 10_000);
    const get = async (endpoint: string): Promise<unknown> => {
      if (endpoint !== url && !(url.startsWith(hn) && /^https:\/\/hacker-news\.firebaseio\.com\/v0\/item\/\d+\.json$/.test(endpoint))) {
        throw new Error('非许可采集地址');
      }
      signal.throwIfAborted();
      const response = await (deps.fetchImpl ?? fetch)(endpoint, {
        method: 'GET', signal, redirect: 'error', credentials: 'omit',
        headers: { 'User-Agent': 'AgentDesk-Collector/1.0', Accept: url.startsWith(gh) ? 'application/vnd.github+json' : 'application/json' },
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    };
    if (url.startsWith(hn)) return stories(get);
    const json = await get(url);
    return { items: url.startsWith(gh) ? repositories(json, name) : papers(json), failed: false };
  }));
  const feeds: Feed[] = [];
  const failed: string[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') feeds.push(...result.value.items);
    if (result.status === 'rejected' || result.value.failed) failed.push(sources[i]!.name);
  });
  const items = deduplicate(feeds, deps.recentMemoryTexts ?? []);
  const stats = { itemCount: items.length, dedupedCount: feeds.length - items.length, failedSources: failed.length };
  const severity = failed.length ? 'warn' : 'ok';
  const anomalies = failed.length === sources.length && !feeds.length
    ? ['全部情报来源采集失败：' + failed.join('、')] : failed.map(name => name + ' 采集失败或部分请求不可用');
  const collectedAt = start.toISOString();
  const headline = '技术情报 · 新增 ' + items.length + ' 条 · 去重 ' + stats.dedupedCount + ' 条';
  const deterministicMarkdown = [
    '# ' + headline, '', '采集时间（UTC） ' + collectedAt, '',
    ...anomalies.map(a => '> ' + a), '', '## 公开动态', '',
    ...items.map(item => {
      const metric = item.repo ? '星标' : item.source === 'Hacker News' ? '积分' : '赞同';
      return '- [' + markdown(item.title) + '](<' + item.url + '>) · ' + item.source + ' · ' + metric + ' ' + item.score
        + (item.description ? '\n  ' + markdown(item.description) : '');
    }),
    ...(!items.length ? ['本次没有可展示的新条目。'] : []),
  ].join('\n');
  const compactContext = boundedContext({ stats, anomalies }, 'items', items, 10_000);
  return { mode: 'tech_intel', reportFileName: 'tech-intelligence-brief.md', collectedAt, severity, headline, stats,
    anomalies, compactContext, deterministicMarkdown, durationMs: Math.max(0, +now() - +start) };
}
