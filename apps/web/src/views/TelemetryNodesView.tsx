import { useState } from 'react';
import type { CostSummary, NodeDescriptor, ProbeResult } from '@agentdesk/shared';
import { Activity, BarChart3, CircleDollarSign, Cloud, Coins, Database, Layers3, Monitor, Radar, RefreshCw, Server } from 'lucide-react';
import { useAction, useDesk, useResource } from '../lib/desk';
import { active, tokens } from '../lib/state';
import { Empty, HeroKpis, Loading, Meter, MetricTiles, money, Notice, number, PageHeader, rmb } from '../components/ui';

function Chart({ label, data, cost, name }: {
  label: string; data: Record<string, CostSummary>; cost: boolean; name?: (id: string) => string;
}) {
  const entries = Object.entries(data).map(([id, s]) => ({
    id, value: cost ? s.estimatedApiCostUsd : tokens(s.apiUsage) + tokens(s.subscriptionUsage),
  })).sort((a, b) => b.value - a.value);
  const max = entries[0]?.value || 1;
  return <section className="panel">
    <div className="panel-head"><h2><BarChart3/>{label}</h2><small>{cost ? 'API · RMB (¥)' : 'Token'}</small></div>
    {!entries.length ? <Empty icon={BarChart3} title="暂无用量数据"/> :
      <div className="stack p-5">{entries.map(({ id, value }) => <div className="bar" key={id}>
        <span className="truncate" title={id}>{name?.(id) ?? id}</span>
        <svg width="100%" height="10" role="img" aria-label={id + ' ' + value}>
          <rect width="100%" height="10" rx="4" fill="var(--track)"/>
          <rect width={value / max * 100 + '%'} height="10" rx="4" fill={cost ? 'var(--accent)' : 'var(--cyan)'}/>
        </svg>
        <code title={cost ? money(value) : undefined}>{cost ? rmb(value) : number(value)}</code>
      </div>)}</div>}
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

export function TelemetryNodesView() {
  const { api, state, revision, refresh, connection } = useDesk();
  const [cost, setCost] = useState(true);
  const [provider, filter] = useState('');
  const { data, error, loading } = useResource('telemetry:' + provider, async () => {
    const filter = { providerId: provider || undefined };
    const [summary, records] = await Promise.all([api.summary(filter), api.usage(filter)]);
    return { summary, records };
  }, revision + state.usageRevision);
  const project = (id: string) => state.projects.find(p => p.id === id)?.name ?? id;
  const online = state.nodes.filter(n => n.status === 'online').length;
  const summary = data?.summary;
  return <div className="page stack">
    <PageHeader icon={Activity} title="用量与节点" subtitle="查看各项目的 Token 消耗、API 费用与节点状态">
      <select aria-label="按 Provider 筛选" className="w-auto" value={provider} onChange={e => filter(e.target.value)}>
        <option value="">全部 Provider</option>
        {state.providers.map(p => <option key={p.id} value={p.id}>{p.displayName}</option>)}
      </select>
      <button className="primary" onClick={refresh} disabled={loading}><RefreshCw/>刷新</button>
    </PageHeader>
    <Notice error={error} retry={refresh}/>
    {loading && !data && <Loading/>}
    <HeroKpis items={[
      { label: '订阅 Token', Icon: Layers3, value: summary ? number(tokens(summary.subscriptionUsage)) : '—', note: '含缓存读写' },
      { label: 'API 费用 · 人民币', Icon: CircleDollarSign, value: summary ? rmb(summary.estimatedApiCostUsd) : '—',
        note: summary ? '约 ' + money(summary.estimatedApiCostUsd) + ' · ' + summary.unpricedApiRecords + ' 条未定价' : '按定价估算（含 USD 折算）' },
      { label: 'API Token', Icon: Coins, value: summary ? number(tokens(summary.apiUsage)) : '—',
        note: summary ? '缓存读 ' + number(summary.apiUsage.cacheReadTokens ?? 0)
          + ' / 写 ' + number(summary.apiUsage.cacheWriteTokens ?? 0) : '缓存读写' },
      { label: '活跃节点', Icon: Server, value: online, unit: '/ 2', note: connection === 'online' ? '按最近心跳统计' : '连接中断 · 上次状态' },
    ]}/>
    {summary && <>
      <div className="row"><h2 className="mr-auto">用量分布</h2>
        <button aria-pressed={cost} onClick={() => setCost(true)}>费用</button>
        <button aria-pressed={!cost} onClick={() => setCost(false)}>Token</button>
      </div>
      <div className="pair"><Chart label="按 Provider" data={summary.byProvider} cost={cost}/>
        <Chart label="按项目" name={project} data={summary.byProject} cost={cost}/></div>
    </>}
    <div className="row"><h2><Server/>节点健康</h2>
      <Meter label="在线节点占比" value={online} total={2}/><small>{online} / 2 在线</small>
    </div>
    <div className="pair">{(['local-win', 'oci-phoenix'] as const).map(id => {
      const node = state.nodes.find(n => n.id === id);
      return <NodeCard key={id + node?.status} id={id} node={node}/>;
    })}</div>
    <section className="panel">
      <div className="panel-head"><h2><Database/>用量明细</h2><small>全部项目 · {data?.records.length ?? 0} 条</small></div>
      {data?.records.length ? <div className="scroll"><table>
        <thead><tr>{['时间', '项目 / 任务', 'Provider / 模型', '来源', '计费', '输入', '输出', '缓存读', '缓存写', '估算人民币', '估算 USD']
          .map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{data.records.slice().reverse().map(r => <tr key={r.id}>
          <td>{new Date(r.recordedAt).toLocaleString()}</td><td title={r.taskId}>{project(r.projectId)} / {r.taskId.slice(0, 8)}</td>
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
