import { useEffect, useState } from 'react';
import type { NodeDescriptor, ProbeResult, TelemetryInsights } from '@agentdesk/shared';
import {
  Activity, BarChart3, Calendar, Cloud, Cpu, Database, FolderKanban, Layers3, Monitor, Radar, RefreshCw,
  Server, Terminal, Wrench,
} from 'lucide-react';
import { useAction, useDesk, useResource } from '../lib/desk';
import { active, statusText } from '../lib/state';
import { Empty, Loading, Meter, MetricTiles, money, Notice, number, PageHeader, rmb } from '../components/ui';

function compactNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2) + 'M';
  if (n >= 10_000) return (n / 1_000).toFixed(1) + 'K';
  return number(n);
}

function formatDuration(ms: number): string {
  if (!ms || ms < 1000) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h${mins}m`;
  if (mins > 0) return `${mins}m${secs}s`;
  return `${secs}s`;
}

function DonutRing({ segments, centerValue, centerLabel, size = 122, stroke = 14 }: {
  segments: { label: string; value: number; color: string }[];
  centerValue: string;
  centerLabel: string;
  size?: number;
  stroke?: number;
}) {
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return <svg className="donut-svg" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={centerLabel + ' ' + centerValue}>
    <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--track)" strokeWidth={stroke}/>
    {total > 0 && segments.filter(s => s.value > 0).map(s => {
      const length = (s.value / total) * circumference;
      const dashOffset = -offset;
      offset += length;
      return <circle key={s.label} cx={size / 2} cy={size / 2} r={radius} fill="none"
        stroke={s.color} strokeWidth={stroke} strokeDasharray={`${Math.max(0, length - 1)} ${circumference}`}
        strokeDashoffset={dashOffset} transform={`rotate(-90 ${size / 2} ${size / 2})`}>
        <title>{`${s.label}: ${number(s.value)}`}</title>
      </circle>;
    })}
    <text x="50%" y="47%" textAnchor="middle" className="donut-val">{centerValue}</text>
    <text x="50%" y="64%" textAnchor="middle" className="donut-sub">{centerLabel}</text>
  </svg>;
}

function RangeBarChart({ daily, days }: { daily: TelemetryInsights['daily']; days: number }) {
  const sliceCount = days === 1 ? 7 : Math.min(days || 30, 30);
  const points = daily.slice(-sliceCount);
  const maxTokens = Math.max(1, ...points.map(p => p.tokens));
  const maxCost = Math.max(0.0001, ...points.map(p => p.costUsd));
  const width = 480;
  const height = 160;
  const padLeft = 46;
  const padRight = 14;
  const padY = 14;
  const innerW = width - padLeft - padRight;
  const innerH = height - padY * 2 - 18;
  const slot = innerW / Math.max(1, points.length);
  const barW = Math.max(3, Math.min(10, slot * 0.34));
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));

  return <section className="panel insight-card">
    <div className="panel-head">
      <h2><BarChart3/>范围用量趋势</h2>
      <div className="row legend-mini">
        <span><i className="dot" style={{ color: 'var(--accent)' }}/>Token</span>
        <span><i className="dot" style={{ color: 'var(--green)' }}/>费用 (¥)</span>
      </div>
    </div>
    <div className="insight-body">
      <svg className="range-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="范围用量趋势图">
        {[0, 0.5, 1].map(ratio => {
          const y = padY + innerH * (1 - ratio);
          return <g key={ratio}>
            <line x1={padLeft} x2={width - padRight} y1={y} y2={y} stroke="var(--border)" strokeDasharray="3 3"/>
            <text x={padLeft - 6} y={y + 3} textAnchor="end" className="axis-label">
              {ratio === 0 ? '0' : compactNumber(Math.round(maxTokens * ratio))}
            </text>
          </g>;
        })}
        {points.map((p, i) => {
          const cx = padLeft + i * slot + slot / 2;
          const th = p.tokens > 0 ? Math.max(2, (p.tokens / maxTokens) * innerH) : 0;
          const ch = p.costUsd > 0 ? Math.max(2, (p.costUsd / maxCost) * innerH) : 0;
          return <g key={p.date}>
            {th > 0 && <rect x={cx - barW - 1} y={padY + innerH - th} width={barW} height={th} rx="2" fill="var(--accent)">
              <title>{`${p.date} · Token: ${number(p.tokens)} · 任务: ${p.tasks}`}</title>
            </rect>}
            {ch > 0 && <rect x={cx + 1} y={padY + innerH - ch} width={barW} height={ch} rx="2" fill="var(--green)">
              <title>{`${p.date} · 估算费用: ${rmb(p.costUsd)} (${money(p.costUsd)})`}</title>
            </rect>}
            {i % labelEvery === 0 && (
              <text x={cx} y={height - 4} textAnchor="middle" className="axis-label">{p.date.slice(5)}</text>
            )}
          </g>;
        })}
      </svg>
    </div>
  </section>;
}

function weekdayMon0(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return 0;
  return (new Date(y, m - 1, d).getDay() + 6) % 7;
}

function ActivityHeatmap({ daily }: { daily: TelemetryInsights['daily'] }) {
  const [metric, setMetric] = useState<'tasks' | 'tokens'>('tokens');
  const recent = daily.slice(-84);
  const startOffset = recent.length ? weekdayMon0(recent[0]!.date) : 0;
  const values = recent.map(d => metric === 'tokens' ? d.tokens : d.tasks);
  const max = Math.max(1, ...values);
  const cols = Math.max(1, Math.ceil((startOffset + recent.length) / 7));
  const cell = 13;
  const gap = 3;
  const offsetX = 44;
  const level = (val: number) => val <= 0 ? 0 : Math.min(4, Math.ceil((val / max) * 4));
  const fills = ['var(--track)', '#c7dcff', '#7aa7ff', '#3b6df6', '#1d4ed8'];
  const dayNames: [number, string][] = [[0, '星期一'], [2, '星期三'], [4, '星期五']];

  return <section className="panel insight-card">
    <div className="panel-head">
      <h2><Calendar/>活跃度</h2>
      <div className="segments">
        <button type="button" aria-pressed={metric === 'tasks'} onClick={() => setMetric('tasks')}>任务</button>
        <button type="button" aria-pressed={metric === 'tokens'} onClick={() => setMetric('tokens')}>Token</button>
      </div>
    </div>
    <div className="insight-body stack">
      <svg className="heatmap-svg" viewBox={`0 0 ${offsetX + cols * (cell + gap) + 8} ${7 * (cell + gap) + 6}`} role="img" aria-label="活跃度热力图">
        {dayNames.map(([row, label]) => (
          <text key={row} x={offsetX - 6} y={row * (cell + gap) + 11} textAnchor="end" className="axis-label">{label}</text>
        ))}
        {recent.map((d, idx) => {
          const slot = startOffset + idx;
          const col = Math.floor(slot / 7);
          const row = slot % 7;
          const val = metric === 'tokens' ? d.tokens : d.tasks;
          return <rect key={d.date} x={offsetX + col * (cell + gap)} y={row * (cell + gap) + 2}
            width={cell} height={cell} rx="3" fill={fills[level(val)]}>
            <title>{`${d.date} · ${d.tasks} 项任务 · ${number(d.tokens)} Tokens · ${rmb(d.costUsd)}`}</title>
          </rect>;
        })}
      </svg>
      <div className="row justify-end heatmap-legend">
        <small>少</small>
        {fills.map((c, i) => <span key={i} className="heat-swatch" style={{ background: c }}/>)}
        <small>多</small>
      </div>
    </div>
  </section>;
}

function RankCard({ title, Icon, summaryText, items, tone }: {
  title: string; Icon: typeof FolderKanban; summaryText: string;
  items: { key: string; label: string; value: number; display: string; sub?: string }[];
  tone: string;
}) {
  const max = Math.max(1, ...items.map(i => i.value));
  return <section className="panel rank-card">
    <div className="panel-head">
      <h2><Icon/>{title}</h2>
      <small>{summaryText}</small>
    </div>
    {items.length ? <div className="rank-list">{items.map(item => (
      <div className="rank-row" key={item.key}>
        <div className="row justify-between">
          <span className="truncate rank-label" title={item.label}>{item.label}</span>
          <code className="rank-val">{item.display}</code>
        </div>
        <div className="rank-track"><div style={{ width: Math.max(4, (item.value / max) * 100) + '%', background: tone }}/></div>
        {item.sub && <small className="muted">{item.sub}</small>}
      </div>
    ))}</div> : <Empty icon={Icon} title="暂无记录"/>}
  </section>;
}

function NodeCard({ id, node }: { id: NodeDescriptor['id']; node?: NodeDescriptor }) {
  const { api, state, refresh } = useDesk();
  const controlNode = state.health?.nodeId ?? 'local-win';
  const primary = id === controlNode;
  const { busy, error, run } = useAction();
  const [probes, setProbes] = useState<Record<string, ProbeResult>>();
  const online = node?.status === 'online';
  const tasks = state.tasks.filter(task => task.nodeId === id);
  const capabilities = [...new Set(node?.capabilities)];
  const runtime = capabilities.filter(c => !c.startsWith('provider:'));
  const providers = capabilities.filter(c => c.startsWith('provider:')).map(c => c.slice('provider:'.length)).filter(Boolean);
  return <section className="panel entity node-card" aria-label={id}>
    <div className="row"><span className="icon-badge">{id === 'local-win' ? <Monitor/> : <Cloud/>}</span>
      <div className="grow">
        <div className="row flex-wrap"><h3>{id}</h3>
          <small className="pill muted">{primary ? id === 'oci-phoenix' ? '主控节点 · 24h' : '主控节点' : '算力节点 · Worker'}</small>
        </div>
        <small>运行中 {tasks.filter(active).length} · 累计 {tasks.length} 项任务</small>
      </div>
      <span className={'pill ' + (node?.status ?? 'muted')}><i className="dot"/>{node?.status ?? '尚未连接'}</span>
    </div>
    <MetricTiles items={[['操作系统', node?.os ?? '—'], ['架构', node?.arch ?? '—'],
      ['最近心跳', node ? new Date(node.lastHeartbeatAt).toLocaleString() : '—']]}/>
    <div className="row"><small>运行能力</small>
      {runtime.length ? runtime.map(name => <span className="pill" key={name}>{name}</span>) : '—'}
    </div>
    {online && <div className="row"><small>上报模型</small>
      {providers.length ? providers.map(name => <span className="pill emerald" key={name}><i className="dot"/>{name}</span>)
        : <small>未上报，可手动探测</small>}
    </div>}
    {!primary && (!node || node.status === 'offline') && <small className="box">{id === 'local-win'
      ? 'Windows 本地算力节点当前离线（电脑关机或未启动客户端）。云端主控与手机端仍可 24 小时正常运行；开机启动 AgentDesk 桌面端后自动接入。'
      : '在云端 /opt/agentdesk 运行 bash deploy/ubuntu24/install-worker.sh 启用算力协同，或运行 bash deploy/ubuntu24/install-cloud-control.sh 切换到 24h 云端主控。'}</small>}
    <Notice error={error}/>
    {probes && <div className="row" role="status"><small>探测结果</small>
      {!Object.keys(probes).length && <small>没有已配置的模型</small>}
      {Object.entries(probes).map(([name, result]) =>
        <span key={name} className={'pill ' + (result.available ? 'emerald' : 'rose')} title={result.diagnostic}>
          {name} · {result.available ? '可用' : '不可用'}
        </span>)}
    </div>}
    <div className="entity-actions">
      {online && <button className="ghost" disabled={busy} onClick={() => run(async () => {
        setProbes(undefined);
        setProbes(await api.probe(undefined, id));
      })}>{busy ? <Loading text="探测中"/> : <><Radar/>探测节点模型</>}</button>}
      <button className="ghost" aria-label={'刷新节点 ' + id} onClick={refresh}><RefreshCw/>刷新</button>
    </div>
  </section>;
}

const deptColors: Record<string, string> = {
  software: '#3b82f6', intelligence: '#10b981', operations: '#06b6d4', content: '#f59e0b', learning: '#8b5cf6', admin: '#f43f5e',
};

export function TelemetryNodesView() {
  const { api, state, revision, refresh } = useDesk();
  const [provider, filterProvider] = useState('');
  const [projectId, filterProject] = useState('');
  const [days, setDays] = useState<number>(30);
  const [usageRevision, setUsageRevision] = useState(state.usageRevision);
  useEffect(() => {
    if (state.usageRevision === usageRevision) return;
    const timer = window.setTimeout(() => setUsageRevision(state.usageRevision), 1500);
    return () => window.clearTimeout(timer);
  }, [state.usageRevision, usageRevision]);
  const { data, error, loading } = useResource(`telemetry:${projectId}:${provider}:${days}`, async () => {
    const usageFilter = { projectId: projectId || undefined, providerId: provider || undefined };
    const since = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined;
    const [insights, records] = await Promise.all([
      api.insights({ ...usageFilter, days }),
      api.usage({ ...usageFilter, since, limit: 200 }),
    ]);
    return { insights, records };
  }, revision + usageRevision);

  const projectName = (id: string) => state.projects.find(p => p.id === id)?.name ?? id;
  const online = state.nodes.filter(n => n.status === 'online').length;
  const ins = data?.insights;
  const kpis = ins?.kpis;
  const tb = ins?.tokenBreakdown;
  const totalTok = kpis?.totalTokens ?? 0;
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : undefined;
  const visibleRecords = (data?.records ?? []).filter(r => cutoffMs === undefined || Date.parse(r.recordedAt) >= cutoffMs);

  const tokenSegments = tb ? [
    { label: '未缓存输入', value: tb.uncachedInputTokens, color: '#3b82f6' },
    { label: '缓存命中读取', value: tb.cacheReadTokens, color: '#10b981' },
    { label: '缓存写入', value: tb.cacheWriteTokens, color: '#f59e0b' },
    { label: '模型输出', value: tb.outputTokens, color: '#8b5cf6' },
  ] : [];
  const deptSegments = (ins?.byDepartment ?? []).map(d => ({
    label: d.label, value: d.tokens || d.total, color: deptColors[d.id] ?? '#64748b',
  }));

  return <div className="page stack insights-page">
    <PageHeader icon={Activity} title="上下文与产线洞察" subtitle="参考 dsh-context 透视 Token 构成、缓存命中率、工具/命令执行与双节点算力健康">
      <select aria-label="按项目筛选" className="w-auto" value={projectId} onChange={e => filterProject(e.target.value)}>
        <option value="">全部项目</option>
        {state.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <select aria-label="按 Provider 筛选" className="w-auto" value={provider} onChange={e => filterProvider(e.target.value)}>
        <option value="">全部模型</option>
        {state.providers.map(p => <option key={p.id} value={p.id}>{p.displayName}</option>)}
      </select>
      <div className="segments" role="group" aria-label="统计时间范围">
        {([[1, '今天'], [7, '近 7 天'], [30, '近 30 天'], [0, '全部']] as const).map(([val, label]) => (
          <button key={val} type="button" aria-pressed={days === val} onClick={() => setDays(val)}>{label}</button>
        ))}
      </div>
      <button className="primary" onClick={refresh} disabled={loading}><RefreshCw/>刷新</button>
    </PageHeader>
    <Notice error={error} retry={refresh}/>
    {loading && !data && <Loading/>}

    {ins && kpis && tb && <>
      <div className="insights-top">
        <div className="kpi-matrix">
          <article className="panel kpi-tile">
            <small>全部任务 / 会话</small>
            <strong>{number(kpis.totalTasks)}</strong>
            <small>已完成 {kpis.completedTasks} · 归档 {kpis.archivedTasks}</small>
          </article>
          <article className="panel kpi-tile">
            <small>Token 消耗</small>
            <strong title={number(kpis.totalTokens)}>{compactNumber(kpis.totalTokens)}</strong>
            <small>会话轮次 {number(kpis.totalSessions)}</small>
          </article>
          <article className="panel kpi-tile">
            <small>预估费用</small>
            <strong title={money(kpis.estimatedCostUsd)}>{rmb(kpis.estimatedCostUsd)}</strong>
            <small>约 {money(kpis.estimatedCostUsd)} · 已计价 {kpis.pricedRecords} 条</small>
          </article>
          <article className="panel kpi-tile">
            <small>缓存命中率</small>
            <strong className="emerald">{(kpis.cacheHitRate * 100).toFixed(1)}%</strong>
            <small>命中 {compactNumber(tb.cacheReadTokens)} Tokens</small>
          </article>
          <article className="panel kpi-tile">
            <small>工具调用</small>
            <strong>{number(kpis.totalToolCalls)}</strong>
            <small>{kpis.toolErrorCount ? `异常 ${kpis.toolErrorCount} 次` : '全部执行正常'}</small>
          </article>
          <article className="panel kpi-tile">
            <small>活跃时长</small>
            <strong>{formatDuration(kpis.activeDurationMs)}</strong>
            <small>活跃节点 {online} / 2</small>
          </article>
        </div>
        <RangeBarChart daily={ins.daily} days={days}/>
        <ActivityHeatmap daily={ins.daily}/>
      </div>

      <div className="pair">
        <section className="panel donut-card">
          <div className="panel-head">
            <h2><Layers3/>Token 构成统计</h2>
            <small>{tb.peakContextSize ? `峰值上下文 ${compactNumber(tb.peakContextUsed)} / ${compactNumber(tb.peakContextSize)}` : '输入 / 缓存 / 输出'}</small>
          </div>
          <div className="donut-layout">
            <DonutRing segments={tokenSegments} centerValue={compactNumber(totalTok)} centerLabel="Token 总量"/>
            <div className="donut-legend">
              {tokenSegments.map(s => {
                const pct = totalTok > 0 ? ((s.value / totalTok) * 100).toFixed(1) : '0.0';
                return <div className="donut-item" key={s.label}>
                  <span className="row"><i className="dot" style={{ color: s.color }}/>{s.label}</span>
                  <code className="ml-auto">{pct}%</code>
                  <small className="mono">{compactNumber(s.value)}</small>
                </div>;
              })}
            </div>
          </div>
        </section>

        <section className="panel donut-card">
          <div className="panel-head">
            <h2><Activity/>五大生产线分布</h2>
            <small>Personal AI Factory 产能概览</small>
          </div>
          <div className="donut-layout">
            <DonutRing segments={deptSegments} centerValue={String(kpis.totalTasks)} centerLabel="任务总数"/>
            <div className="donut-legend">
              {ins.byDepartment.length ? ins.byDepartment.map(d => (
                <div className="donut-item" key={d.id}>
                  <span className="row"><i className="dot" style={{ color: deptColors[d.id] ?? '#64748b' }}/>{d.label}</span>
                  <code className="ml-auto">{d.completed}/{d.total}</code>
                  <small className="mono">{compactNumber(d.tokens)}</small>
                </div>
              )) : <small className="muted">当前时间窗内暂无产线任务</small>}
            </div>
          </div>
        </section>
      </div>

      <div className="rank-grid">
        <RankCard title="项目分布" Icon={FolderKanban} summaryText={`${ins.byProject.length} 个项目`} tone="var(--cyan)"
          items={ins.byProject.map(p => ({
            key: p.id, label: p.name, value: p.tokens || p.tasks,
            display: `${compactNumber(p.tokens)}`, sub: `${p.tasks} 项任务 · ${rmb(p.costUsd)}`,
          }))}/>
        <RankCard title="模型分布" Icon={Cpu} summaryText={`${ins.byProvider.length} 个模型`} tone="var(--violet)"
          items={ins.byProvider.map(p => ({
            key: p.id, label: p.id, value: p.tokens || p.tasks,
            display: `${compactNumber(p.tokens)}`, sub: `${p.tasks} 项任务 · ${rmb(p.costUsd)}`,
          }))}/>
        <RankCard title="工具调用排行" Icon={Wrench} summaryText={`共 ${kpis.totalToolCalls} 次`} tone="var(--yellow)"
          items={ins.topTools.map(t => ({
            key: t.name, label: t.name, value: t.count, display: `×${t.count}`,
            sub: t.errors ? `错误 ${t.errors} 次` : undefined,
          }))}/>
        <RankCard title="命令执行排行" Icon={Terminal} summaryText={`${ins.topCommands.length} 类程序`} tone="var(--green)"
          items={ins.topCommands.map(c => ({
            key: c.command, label: c.command, value: c.count, display: `×${c.count}`,
          }))}/>
      </div>

      {ins.recentTasks.length > 0 && <section className="stack">
        <div className="row">
          <h2><Layers3/>最近会话与上下文卡片</h2>
          <small className="muted">共 {ins.recentTasks.length} 条</small>
        </div>
        <div className="session-cards">
          {ins.recentTasks.map(t => (
            <article className="panel session-card" key={t.id}>
              <div className="row justify-between">
                <strong className="truncate" title={t.title}>{t.title}</strong>
                <span className={'pill ' + t.status}>{statusText[t.status]}</span>
              </div>
              <div className="row flex-wrap">
                <span className="pill muted">{t.projectName}</span>
                {t.providerId && <code className="pill">{t.providerId}</code>}
                <span className="pill violet">{t.nodeId}</span>
              </div>
              <div className="row session-metrics">
                <DonutRing size={54} stroke={7} centerValue={compactNumber(t.totalTokens)} centerLabel="Tok" segments={[
                  { label: '输入', value: t.inputTokens, color: '#3b82f6' },
                  { label: '缓存', value: t.cacheReadTokens, color: '#10b981' },
                  { label: '输出', value: t.outputTokens, color: '#8b5cf6' },
                ]}/>
                <div className="stack grow" style={{ gap: 2 }}>
                  <small>{t.turns} 轮会话 · {t.toolCalls} 次工具调用</small>
                  <code className="mono">{rmb(t.costUsd)} · {number(t.totalTokens)} Tokens</code>
                  <small>{new Date(t.updatedAt).toLocaleString()}</small>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>}
    </>}

    <div className="row"><h2><Server/>节点健康</h2>
      <Meter label="在线节点占比" value={online} total={2}/><small>{online} / 2 在线</small>
    </div>
    <div className="pair">{(['local-win', 'oci-phoenix'] as const).map(id => {
      const node = state.nodes.find(n => n.id === id);
      return <NodeCard key={id + node?.status} id={id} node={node}/>;
    })}</div>

    <section className="panel">
      <div className="panel-head"><h2><Database/>用量明细</h2><small>{projectId ? projectName(projectId) : '全部项目'} · {visibleRecords.length} 条</small></div>
      {visibleRecords.length ? <div className="scroll"><table>
        <thead><tr>{['时间', '项目 / 任务', 'Provider / 模型', '来源', '计费', '输入', '输出', '缓存读', '缓存写', '估算人民币', '估算 USD']
          .map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{visibleRecords.slice().reverse().map(r => <tr key={r.id}>
          <td>{new Date(r.recordedAt).toLocaleString()}</td><td title={r.taskId}>{projectName(r.projectId)} / {r.taskId.slice(0, 8)}</td>
          <td>{r.providerId} {r.model}</td><td>{r.source}</td><td>{r.billingMode}</td>
          <td>{number(r.usage.inputTokens)}</td><td>{number(r.usage.outputTokens)}</td>
          <td>{number(r.usage.cacheReadTokens ?? 0)}</td><td>{number(r.usage.cacheWriteTokens ?? 0)}</td>
          <td>{r.estimatedCostUsd === undefined ? '—' : rmb(r.estimatedCostUsd)}</td>
          <td>{r.estimatedCostUsd === undefined ? '—' : money(r.estimatedCostUsd)}</td>
        </tr>)}</tbody>
      </table></div> : <Empty icon={Database} title="暂无记录"/>}
    </section>
  </div>;
}
