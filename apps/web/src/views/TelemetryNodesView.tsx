import { useState } from 'react';
import type { CostSummary } from '@agentdesk/shared';
import { Activity, BarChart3, CircleDollarSign, Cloud, Coins, Database, Layers3, Monitor, RefreshCw, Server } from 'lucide-react';
import { useDesk, useResource } from '../lib/desk';
import { tokens } from '../lib/state';
import { Empty, HeroKpis, Loading, Meter, MetricTiles, money, Notice, number, PageHeader } from '../components/ui';

function Chart({ label, data, cost, name }: {
  label: string; data: Record<string, CostSummary>; cost: boolean; name?: (id: string) => string;
}) {
  const entries = Object.entries(data).map(([id, s]) => ({
    id, value: cost ? s.estimatedApiCostUsd : tokens(s.apiUsage) + tokens(s.subscriptionUsage),
  })).sort((a, b) => b.value - a.value);
  const max = entries[0]?.value || 1;
  return <section className="panel">
    <div className="panel-head"><h2><BarChart3/>{label}</h2><small>{cost ? 'API · USD' : 'Token'}</small></div>
    {!entries.length ? <Empty icon={BarChart3} title="暂无用量数据"/> :
      <div className="stack p-5">{entries.map(({ id, value }) => <div className="bar" key={id}>
        <span className="truncate" title={id}>{name?.(id) ?? id}</span>
        <svg width="100%" height="10" role="img" aria-label={id + ' ' + value}>
          <rect width="100%" height="10" rx="4" fill="var(--track)"/>
          <rect width={value / max * 100 + '%'} height="10" rx="4" fill={cost ? 'var(--accent)' : 'var(--cyan)'}/>
        </svg>
        <code>{cost ? money(value) : number(value)}</code>
      </div>)}</div>}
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
      { label: 'API 费用 · USD', Icon: CircleDollarSign, value: summary ? money(summary.estimatedApiCostUsd) : '—',
        note: summary ? '按定价估算 · ' + summary.unpricedApiRecords + ' 条未定价' : '按定价估算' },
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
    <div className="pair">{['local-win', 'oci-phoenix'].map(id => {
      const node = state.nodes.find(n => n.id === id);
      return <section className="panel entity" key={id}>
        <div className="row"><span className="icon-badge">{id === 'local-win' ? <Monitor/> : <Cloud/>}</span>
          <h3>{id}</h3>
          <span className={'pill ml-auto ' + (node?.status ?? 'muted')}><i className="dot"/>{node?.status ?? '尚未连接'}</span>
        </div>
        <MetricTiles items={[['操作系统', node?.os ?? '—'], ['架构', node?.arch ?? '—'],
          ['节点能力', node?.capabilities.join(' / ') || '—']]}/>
        <div className="entity-actions">
          <small>最近心跳　{node ? new Date(node.lastHeartbeatAt).toLocaleString() : '—'}</small>
          <button className="ghost" disabled={loading} aria-label={'刷新节点 ' + id} onClick={refresh}><RefreshCw/>刷新</button>
        </div>
      </section>;
    })}</div>
    <section className="panel">
      <div className="panel-head"><h2><Database/>用量明细</h2><small>全部项目 · {data?.records.length ?? 0} 条</small></div>
      {data?.records.length ? <div className="scroll"><table>
        <thead><tr>{['时间', '项目 / 任务', 'Provider / 模型', '来源', '计费', '输入', '输出', '缓存读', '缓存写', '估算 USD']
          .map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{data.records.slice().reverse().map(r => <tr key={r.id}>
          <td>{new Date(r.recordedAt).toLocaleString()}</td><td title={r.taskId}>{project(r.projectId)} / {r.taskId.slice(0, 8)}</td>
          <td>{r.providerId} {r.model}</td><td>{r.source}</td><td>{r.billingMode}</td>
          <td>{number(r.usage.inputTokens)}</td><td>{number(r.usage.outputTokens)}</td>
          <td>{number(r.usage.cacheReadTokens ?? 0)}</td><td>{number(r.usage.cacheWriteTokens ?? 0)}</td>
          <td>{r.estimatedCostUsd === undefined ? '—' : money(r.estimatedCostUsd)}</td>
        </tr>)}</tbody>
      </table></div> : <Empty icon={Database} title="暂无记录"/>}
    </section>
  </div>;
}
