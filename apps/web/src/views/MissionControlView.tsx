import { useState } from 'react';
import { Box, ChartNoAxesCombined, FolderPlus, GitBranch, Plus, Workflow } from 'lucide-react';
import { Approvals } from '../components/ApprovalCard';
import { TaskQueue } from '../components/TaskQueue';
import { TaskInspector } from '../components/TaskInspector';
import { dualMoney, Loading, Notice, number } from '../components/ui';
import { useDesk, useResource } from '../lib/desk';
import { tokens } from '../lib/state';

function Budget() {
  const { api, task, state, revision } = useDesk();
  const { data, error, loading, reload } = useResource(task?.id ?? '', () => api.summary({ taskId: task?.id }),
    state.usageRevision + revision);
  const cost = data?.estimatedApiCostUsd ?? 0;
  const limit = task?.budgetLimitUsd;
  const ratio = limit ? Math.min(100, cost * 100 / limit) : limit === 0 && cost > 0 ? 100 : 0;
  return <section className="panel budget">
    <div className="panel-head"><h2><ChartNoAxesCombined/>Token 与预算</h2><small>当前任务</small></div>
    <div className="stack p-4">
      <Notice error={error} retry={reload}/>
      <div className="row muted">Token 总量<b className="ml-auto mono">{data ?
        number(tokens(data.subscriptionUsage) + tokens(data.apiUsage)) : loading ? <Loading/> : '—'}</b></div>
      <div className="row muted">API 估算费用<code className="ml-auto">{data ? dualMoney(cost) : '—'}</code></div>
      <div className="meter"><div style={{ width: ratio + '%' }}/></div>
      <div className="row justify-between"><small>{limit === undefined ? '未设置预算' : '预算 ' + dualMoney(limit)}</small>
        <small>{limit === undefined ? '—' : Math.round(ratio) + '%'}</small></div>
      {!!data?.unpricedApiRecords && <small className="amber">{data.unpricedApiRecords} 条 API 用量未定价</small>}
    </div>
  </section>;
}

function Topology() {
  return <svg className="topology" viewBox="0 0 380 164" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="trace" x1="0" x2="1"><stop stopColor="#3bcceb"/><stop offset="1" stopColor="#9882ff"/></linearGradient>
      <pattern id="dots" width="14" height="14" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#435376"/></pattern>
    </defs>
    <rect width="380" height="164" fill="url(#dots)" opacity=".48"/>
    <g stroke="url(#trace)" strokeWidth="1.4">
      <path d="M59 82h15q12 0 12-12V53q0-12 12-12h34l41 33M59 82h15q12 0 12 12v17q0 12 12 12h34l41-33M206 82h53q13 0 13-13V55q0-14 14-14h35M206 82h53q13 0 13 13v14q0 14 14 14h35" opacity=".72"/>
      <path d="M190 17 247 49v66l-57 32-57-32V49z" strokeDasharray="4 5" opacity=".46"/>
      <path d="m190 31 45 25v52l-45 25-45-25V56z" fill="#172349"/>
      <path d="m190 45 33 18v38l-33 18-33-18V63z" fill="#344193"/>
      <path d="m157 63 33 18 33-18m-33 18v38" stroke="#a1dfff"/>
      <path d="m190 45 33 18-33 18-33-18z" fill="#6876e8" stroke="#a9eaff"/>
    </g>
    <g fill="#101c32" stroke="#44ccec">
      <rect x="26" y="64" width="36" height="36" rx="10"/><path d="m36 77 5 5-5 5m8 0h8" strokeWidth="2"/>
      <circle cx="108" cy="41" r="3"/><circle cx="108" cy="123" r="3"/>
    </g>
    {[41,123].map((y,i) => <g key={y} transform={'translate(321 ' + y + ')'} stroke="#a192ff" fill="#1a1e3b">
      <rect x="-17" y="-17" width="34" height="34" rx="10"/>
      {i ? <GitBranch x="-9" y="-9" size={18}/> : <Box x="-9" y="-9" size={18}/>}
    </g>)}
  </svg>;
}

export function MissionControlView({ register, dispatchTask, plan, review }: {
  register: () => void; dispatchTask: () => void; plan: () => void; review: () => void;
}) {
  const { task, project, loading, state, syncError, refresh } = useDesk();
  const [retry, setRetry] = useState(false);
  const [reviewRequest, requestReview] = useState<{ id: string }>();
  return <div className="workbench">
    <TaskQueue open={(t, report) => requestReview(report ? { id: t.id } : undefined)}/>
    {task ? <TaskInspector key={task.id} task={task} review={review} reviewRequest={reviewRequest}/> :
      <section className="panel flex flex-col min-h-0">
        <div className="panel-head"><h2><Workflow/>任务工作台</h2>{project && <span className="pill">{project.workspaceMode === 'folder_artifacts' ? '知识库 / 产出物' : <><GitBranch/>{project.defaultBranch}</>}</span>}</div>
        <div className="welcome scroll">
          <Topology/>
          <h1>{loading ? '正在同步工作区' : syncError ? '等待连接 daemon' : project ? '派发第一个任务' : '注册第一个项目'}</h1>
          <p>{syncError ? '请检查 daemon 服务与访问令牌' : project ? '直接派发任务，或用 AI 将目标拆分为并行子任务。' :
            '连接 Git 仓库或本地资料文件夹，让多个 Agent 在独立工作区中协作。'}</p>
          <div className="row justify-center flex-wrap">
            {loading || retry ? <Loading/> : syncError ? <button onClick={async () => {
              setRetry(true); await refresh(); setRetry(false);
            }}>重新连接</button> : project ? <>
              <button className="primary" onClick={dispatchTask}><Plus/>快速派单</button>
              <button onClick={plan}><Workflow/>创建计划</button>
            </> : <button className="primary" onClick={register}><FolderPlus/>注册项目</button>}
          </div>
        </div>
        {state.providers.length > 0 && <div className="providers-line">
          <small>已配置的 Provider</small>
          <div className="row flex-wrap justify-center">{state.providers.map(p => <code key={p.id}>{p.id}</code>)}</div>
        </div>}
      </section>}
    <aside className="side-stack"><Approvals/><Budget/></aside>
  </div>;
}
