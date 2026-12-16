import { useState } from 'react';
import {
  Activity, ArrowUpRight, BookOpen, CalendarClock, CheckCheck, CircleCheck,
  CodeXml, Cpu, FileText, FolderKanban, Gauge, Layers3, PenLine, Play, Radar, Server, ShieldCheck, Sparkles, Split,
} from 'lucide-react';
import {
  DEPARTMENTS, DEPARTMENT_LABELS, type DepartmentId, parseReviewVerdictTag, pendingReviews, type StoredSchedule, type ProbeResult,
} from '@agentdesk/shared';
import { NodeBadge, TaskBadges } from '../components/TaskBadges';
import { GuideCallout, HeroKpis, Loading, Meter, dualMoney, Notice, number, PageHeader } from '../components/ui';
import type { Task } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import { active, type State } from '../lib/state';

const icons = { software: CodeXml, intelligence: Radar, learning: BookOpen, content: PenLine, operations: Server, admin: FolderKanban };
const colors = { software: 'var(--accent)', intelligence: 'var(--green)', learning: 'var(--violet)',
  content: 'var(--yellow)', operations: 'var(--cyan)', admin: 'var(--red)' };
const green = (t: Task) => t.status === 'completed' || (t.status === 'reviewing' && t.autoReviewLoop
  && (t.reviewSeverity === 'pass' || parseReviewVerdictTag(t.reviewSummary) === 'PASS'));

export function departmentProgress(state: State, schedules: StoredSchedule[]) {
  const projects = new Map(state.projects.map(p => [p.id, p]));
  return DEPARTMENTS.flatMap((id, index) => {
    const project = state.projects.find(p => (p.department ?? 'software') === id);
    const tasks = state.tasks.filter(t => (projects.get(t.projectId)?.department ?? t.department ?? 'software') === id)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const schedule = schedules.find(s => (s.department ?? projects.get(s.projectId ?? '')?.department ?? 'software') === id);
    if (index >= 5 && !project && !tasks.length && !schedule) return [];
    const task = tasks.find(active) ?? tasks[0];
    const completed = tasks.filter(green).length;
    const percent = tasks.length ? Math.round(completed * 100 / tasks.length) : 0;
    return [{ id, project, task, schedule, completed, total: tasks.length, percent }];
  });
}

export function shortTime(iso?: string) {
  return iso ? new Date(iso).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }) : '—';
}

export interface CockpitProps {
  open: (tab: 'tasks' | 'approval' | 'review' | 'automation', task?: Task, requestId?: string) => void;
  register: (department?: DepartmentId) => void;
}

function ModelPool() {
  const { api, state } = useDesk();
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});
  const action = useAction();
  const configured = state.providers.length;
  const inUse = state.providers.filter(p => state.tasks.some(t => t.providerId === p.id && active(t))).length;
  return <section className="panel entity model-pool">
    <div className="row justify-between"><h2><Cpu/>模型资源池</h2><small>{inUse} / {configured} 个模型运行中</small></div>
    <Meter label="运行中的模型占比" value={inUse} total={configured}/>
    <div className="pool-grid">
      {state.providers.map(p => {
        const used = state.tasks.filter(t => t.providerId === p.id && active(t)).length;
        const probe = probes[p.id];
        const status = used ? used + ' 运行中' : !probe ? '已配置' : probe.available ? '可用' : '不可用';
        return <span className="pool-item row" key={p.id}>
          <i className={'dot ' + (used ? 'cyan' : !probe ? 'muted' : probe.available ? 'emerald' : 'rose')}/>
          <b className="truncate" title={p.displayName}>{p.displayName}</b><small>{status}</small>
        </span>;
      })}
      {!state.providers.length && <small>暂无已配置模型</small>}
    </div>
    <div className="entity-actions">
      <button className="ghost" disabled={action.busy} onClick={() => action.run(async () => setProbes(await api.probe()))}>
        {action.busy ? <Loading text="检测中"/> : <><Radar/>检测模型</>}
      </button>
    </div>
    <Notice error={action.error}/>
  </section>;
}

export function CockpitView({ open, register }: CockpitProps) {
  const { state, schedules, briefings, errors, api, notify, dispatch, refresh } = useDesk();
  const runs = schedules.data ?? [];
  const enabled = runs.filter(s => s.enabled);
  const next = enabled.map(s => s.nextRunAt).filter(t => t !== undefined).sort()[0];
  const online = state.nodes.filter(n => n.status === 'online').length;
  const latest = briefings.data?.[0];
  const reviews = pendingReviews(state.tasks);
  const pending = state.pending.length + reviews.length;
  const now = new Date();
  const done = state.tasks.filter(t => green(t) && Date.parse(t.updatedAt) >= +now - 86_400_000).length;
  const action = useAction();
  const automate = () => open('automation');
  const read = () => {
    automate();
    requestAnimationFrame(() => document.getElementById('briefing-center')?.scrollIntoView());
  };
  const kpis = [
    { label: '运行中任务', Icon: Activity, value: state.tasks.filter(active).length, unit: '项',
      note: runs.filter(s => s.lastStatus === 'running').length + ' 个定时任务执行中' },
    { label: '今日已完成', Icon: CheckCheck, value: done, unit: '项', note: '近 24 小时 · 含审阅绿灯' },
    { label: '待人工决策', Icon: ShieldCheck, value: pending, unit: '项',
      note: state.pending.length + ' 待审批 · ' + reviews.length + ' 待审阅' },
    { label: '定时与节点', Icon: CalendarClock, value: online, unit: '在线 · ' + enabled.length + ' 定时',
      note: next ? '下次 ' + shortTime(next) : '暂无下次执行' },
  ];
  return <div className="page cockpit stack">
    <PageHeader icon={Gauge} title="个人驾驶舱"
      subtitle={now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }) + ' · 全部项目'}>
      <button onClick={() => register()}><FolderKanban/>项目管理</button>
      <button className="primary" onClick={automate}><CalendarClock/>定时与汇报</button>
    </PageHeader>
    <Notice error={errors.tasks || errors.pending} retry={refresh}/>
    <Notice error={schedules.error} retry={schedules.reload}/>
    <HeroKpis items={kpis}/>
    <GuideCallout title="Personal AI Factory · 个人自动化生产线驾驶舱" tips={[
      '围绕五大核心生产线运转：01 软件研发（P0）、02 情报研究（P0）、03 基础设施运维（P1）、04 自媒体内容（P1）、05 学习与个人事务（P1）。',
      '点击任意部门卡片直接进入对应产线任务；在「待你决策」中统一审批或采纳成果，已配置定时产线将自动推送至 Telegram。',
    ]}/>
    <div className="deck-columns">
      <section className="panel departments">
        <div className="panel-head"><h2><Layers3/>各部门生产进度</h2><small>完成 / 总任务</small></div>
        <div className="department-grid">
          {departmentProgress(state, runs).map(({ id, project, task, schedule, completed, total, percent }) => {
            const Icon = icons[id];
            return <button key={id} className="department" onClick={() => {
              if (task) return open('tasks', task);
              if (schedule) return automate();
              if (!project) return register(id);
              dispatch({ type: 'project', id: project.id });
              open('tasks');
            }}>
              <span className="dept-icon" style={{ color: colors[id] }}><Icon/></span>
              <span className="dept-info"><b>{DEPARTMENT_LABELS[id]}</b><small className="truncate">
                {task?.title ?? schedule?.name ?? project?.name ?? '尚未分配项目'}
              </small></span>
              <span className="dept-meter" role="progressbar" aria-label={DEPARTMENT_LABELS[id]} aria-valuenow={percent}>
                <span style={{ width: percent + '%', background: colors[id] }}/>
              </span>
              <span className="mono">{percent}%<small>{completed} / {total}</small></span>
            </button>;
          })}
        </div>
        <div className="entity-actions"><button className="ghost" onClick={() => open('tasks')}>查看任务队列<ArrowUpRight/></button></div>
      </section>
      <section className="panel decisions">
        <div className="panel-head"><h2><ShieldCheck/>待你决策</h2><span className={'count ' + (pending ? 'amber' : '')}>{pending}</span></div>
        {!pending && <div className="empty"><CircleCheck/><strong>当前没有待办决策</strong>新审批与待合并任务会显示在这里</div>}
        <div className="scroll">
          {state.pending.map(request => {
            const task = state.tasks.find(t => t.id === request.taskId);
            return <div className="decision row" key={request.id}>
              <ShieldCheck className="amber"/><div className="grow"><h3 className="truncate">{task?.title ?? request.action}</h3>
                <small className="block truncate">{request.description}</small>
                {task && <NodeBadge id={task.nodeId}/>}</div>
              <button onClick={() => open('approval', task, request.id)}>去审批<ArrowUpRight/></button>
            </div>;
          })}
          {reviews.map(task => <div className="decision row" key={task.id}>
            {task.raceId ? <Split className="cyan"/> : <FileText className="violet"/>}
            <div className="grow"><h3 className="truncate">{task.title}</h3><TaskBadges task={task} compact/></div>
            <button onClick={() => open('review', task)}>{task.raceId ? '采纳方案' : state.projects.find(p => p.id === task.projectId)?.workspaceMode === 'folder_artifacts' ? '审阅与归档' : '审阅与合并'}<ArrowUpRight/></button>
          </div>)}
        </div>
      </section>
    </div>
    <section className="panel digest">
      <div className="row justify-between"><h2><Sparkles/>最新简报</h2>
        <button className="ghost" onClick={automate}>定时与汇报<ArrowUpRight/></button></div>
      <Notice error={briefings.error} retry={briefings.reload}/>
      {latest ? <div className="digest-info">
        <h3>{latest.title}</h3>
        <p>{latest.aiNarrative || latest.highlights[0] || latest.anomalies[0] || '本期没有新增成果或异常。'}</p>
        <small>完成 {latest.stats.completedTasks} 项　·　{number(latest.stats.totalTokens)} Token　·　API {dualMoney(latest.stats.estimatedApiCostUsd)}</small>
      </div> : <p>汇总最近 24 小时的成果、风险、待决策事项和模型用量。</p>}
      <div className="row flex-wrap">
        <button className="primary" disabled={action.busy} onClick={() => action.run(async () => {
          await api.generateBriefing();
          briefings.reload();
          notify('已生成最近 24 小时简报');
        })}>{action.busy ? <Loading/> : latest ? '立即生成简报' : '立即生成首份简报'}</button>
        <button onClick={latest ? read : automate}>{latest ? '查看完整简报' : '配置定时早晚报'}</button>
      </div>
      <Notice error={action.error}/>
      {!!runs.length && <div className="mobile-runs">{runs.map(s =>
        <div className="row" key={s.id}><span className="grow truncate">{s.name}</span>
          <button disabled={action.busy || s.lastStatus === 'running'} onClick={() => action.run(async () => {
            try { await api.runSchedule(s.id); notify('已执行 · ' + s.name); }
            finally { schedules.reload(); briefings.reload(); }
          })}><Play/>立即执行</button>
        </div>)}</div>}
    </section>
    <ModelPool/>
  </div>;
}
