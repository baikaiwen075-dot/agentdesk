import { useRef, useState } from 'react';
import {
  AlarmClock, CalendarClock, Copy, FileText, Pencil, Play, Plus, Radar, ScanLine, Send, Server, Sparkles, Sunrise, Trash2,
} from 'lucide-react';
import {
  COLLECTOR_MODE_META, DEPARTMENT_LABELS, describeCronZh, SchedulePatchSchema, type BriefingInput, type ScheduleInput,
  type StoredBriefing, type StoredSchedule,
} from '@agentdesk/shared';
import { BriefingFields, ScheduleModal } from '../components/ScheduleModal';
import { BriefingWebhookModal } from '../components/BriefingWebhookModal';
import { Empty, GuideCallout, HeroKpis, Loading, dualMoney, Notice, number, PageHeader } from '../components/ui';
import { useAction, useDesk } from '../lib/desk';
import { shortTime } from './CockpitView';

export const templates: ScheduleInput[] = [
  { name: '个人早间简报', kind: 'briefing', cronExpr: '30 7 * * *', pushWebhook: true },
  { name: '02 情报研究每日产线', kind: 'task', cronExpr: '0 8 * * *', department: 'intelligence', permissionMode: 'auto', pushWebhook: true, reuseSession: true,
    collectorMode: 'tech_intel', skipLlmIfHealthy: false,
    prompt: '根据采集到的 GitHub、Hacker News 和 Hugging Face 动态，精选值得关注的项目和论文，按价值排序，附来源链接、简明中文摘要与推荐理由。' },
  { name: '03 甲骨文云与服务运维巡检', kind: 'task', cronExpr: '0 9 * * *', department: 'operations', permissionMode: 'auto', pushWebhook: true, reuseSession: true,
    collectorMode: 'ops_health', skipLlmIfHealthy: true,
    prompt: '根据目标节点 CPU/内存/磁盘、agentdesk-relay 与 agentdesk-daemon 服务及监听端口状态，分析异常日志与安全风险，给出排查建议。' },
  { name: '01 夜间自动化测试与代码巡检', kind: 'task', cronExpr: '0 3 * * *', department: 'software', permissionMode: 'auto', pushWebhook: true, reuseSession: true,
    prompt: '按项目约定运行类型检查与自动化回归测试，汇总通过率、失败用例和风险点，给出复现步骤与修复建议，不修改业务代码。' },
];
const templateIcons = [Sunrise, Radar, Server, ScanLine];
const statuses = { running: '执行中', succeeded: '成功', failed: '失败' };

function ScheduleCard({ schedule: s, edit, read }: {
  schedule: StoredSchedule; edit: (data: ScheduleInput) => void; read: (id: string) => void;
}) {
  const { api, state, schedules, briefings, notify, refresh } = useDesk();
  const { busy, error, run } = useAction();
  const project = state.projects.find(p => p.id === s.projectId);
  const input = SchedulePatchSchema.strip().parse(s);
  const data: ScheduleInput = { ...input, name: s.name, kind: s.kind, cronExpr: s.cronExpr };
  const department = s.department ?? project?.department ?? 'software';
  return <article className="schedule-row">
    <div>
      <div className="row flex-wrap"><h3>{s.name}</h3><span className="pill violet">{DEPARTMENT_LABELS[department]}</span>
        {s.kind === 'task' && s.reuseSession && <span className="pill cyan">单对话续跑</span>}
        {s.kind === 'task' && s.collectorMode && s.collectorMode !== 'none' && <span className="pill emerald">
          {COLLECTOR_MODE_META[s.collectorMode].shortLabel}
          {(s.skipLlmIfHealthy ?? s.collectorMode === 'ops_health') ? ' · 零Token门控' : ' · 单轮研判'}
        </span>}
      </div>
      <small>{describeCronZh(s.cronExpr)} · {project?.name ?? '全部项目'} · {s.kind === 'task' ? s.providerId : '综合简报'}
        {s.pushWebhook && ' · Telegram 推送'}</small>
    </div>
    <div>
      <p>下次执行　<time>{s.enabled ? shortTime(s.nextRunAt) : '已暂停'}</time></p>
      <small>上次状态　<span className={s.lastStatus === 'failed' ? 'rose' : s.lastStatus === 'succeeded' ? 'emerald' : ''}>
        {s.lastStatus ? statuses[s.lastStatus] : '未执行'}</span>　{shortTime(s.lastRunAt)}</small>
      {s.lastError && <p className="rose">{s.lastError}</p>}
    </div>
    <div className="row flex-wrap">
      <button role="switch" aria-label={'启用 ' + s.name} aria-checked={s.enabled} className="schedule-switch" disabled={busy}
        onClick={() => run(async () => { await api.updateSchedule(s.id, { enabled: !s.enabled }); schedules.reload(); })}>
        <i/>{s.enabled ? '已启用' : '已暂停'}
      </button>
      <button disabled={busy || s.lastStatus === 'running'} onClick={() => run(async () => {
        try {
          const result = await api.runSchedule(s.id);
          if (result.lastBriefingId) read(result.lastBriefingId);
          notify(result.lastTaskId ? '已派发任务' : '已生成简报');
        } finally { schedules.reload(); briefings.reload(); void refresh(); }
      })}>{busy ? <Loading/> : <><Play/>立即执行</>}</button>
      <button className="icon" aria-label={'编辑 ' + s.name} onClick={() => edit(data)} disabled={busy}><Pencil/></button>
      <button className="icon rose" aria-label={'删除 ' + s.name} disabled={busy} onClick={() => {
        if (window.confirm('删除定时任务「' + s.name + '」？已派发的任务和简报将保留。')) {
          void run(async () => { await api.deleteSchedule(s.id); schedules.reload(); });
        }
      }}><Trash2/></button>
    </div>
    <Notice error={error}/>
  </article>;
}

function Report({ value: b }: { value: StoredBriefing }) {
  const { api, briefings, notify } = useDesk();
  const { busy, error, run } = useAction();
  const stats = b.stats;
  return <article className="report stack">
    <div><h2>{b.title}</h2><small>{shortTime(b.windowStart)} — {shortTime(b.windowEnd)} · {b.windowHours} 小时</small></div>
    <div className="row flex-wrap">
      <span className="pill emerald">完成 {stats.completedTasks} / {stats.totalTasks}</span>
      <span className="pill violet">待审阅 {stats.reviewingTasks}</span>
      <span className="pill amber">待审批 {stats.pendingApprovals}</span>
      <span className="pill cyan">{number(stats.totalTokens)} Token</span>
      <span className="pill">API {dualMoney(stats.estimatedApiCostUsd)}</span>
    </div>
    {b.webhookStatus && <small className={b.webhookError ? 'rose' : ''}>
      Telegram 推送 · {b.webhookError ?? (b.webhookStatus === 'sent' ? '已发送' : '未推送')}</small>}
    {b.aiNarrative && <p className="box">{b.aiNarrative}</p>}
    {([['成果亮点', b.highlights, 'emerald'], ['异常与风险', b.anomalies, 'rose'],
      ['待决策事项', b.pendingDecisions, 'amber']] as const).map(([title, items, color]) =>
      <section key={title}><h3 className={color}>{title}</h3>
        {items.length ? <ul>{items.map((line, i) => <li key={i}>{line}</li>)}</ul> : <small>暂无</small>}
      </section>)}
    <details><summary>查看完整简报 Markdown</summary><pre className="box">{b.markdown}</pre></details>
    <Notice error={error}/>
    <div className="row flex-wrap">
      <button disabled={busy} onClick={() => run(async () => {
        await navigator.clipboard.writeText(b.markdown);
        notify('简报已复制');
      })}><Copy/>复制简报 Markdown</button>
      <button className="ghost rose" disabled={busy} onClick={() => {
        if (window.confirm('永久删除这份简报？')) void run(async () => {
          await api.deleteBriefing(b.id); briefings.reload();
        });
      }}><Trash2/>删除简报</button>
    </div>
  </article>;
}

export function AutomationBriefingView() {
  const { api, schedules, briefings, notify } = useDesk();
  const [editor, setEditor] = useState<{ id?: string; value?: ScheduleInput }>();
  const [showWebhook, setWebhook] = useState(false);
  const [params, setParams] = useState<BriefingInput>({});
  const [selected, select] = useState<string>();
  const active = briefings.data?.find(b => b.id === selected) ?? briefings.data?.[0];
  const center = useRef<HTMLElement>(null);
  const action = useAction(), generate = useAction();
  function read(id: string) {
    select(id);
    center.current?.scrollIntoView({ block: 'start' });
  }
  const enabled = schedules.data?.filter(s => s.enabled);
  const next = enabled?.filter(s => s.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];
  const count = briefings.data?.length;
  return <div className="page auto-center stack">
    <PageHeader icon={CalendarClock} title="定时自动任务" subtitle="安排周期任务，汇总项目成果与模型用量">
      <button onClick={() => center.current?.scrollIntoView()}><FileText/>前往汇报中心 ↓</button>
      <button className="primary" onClick={() => setEditor({})}><Plus/>新建定时任务</button>
    </PageHeader>
    <HeroKpis items={[
      { label: '启用中定时任务', Icon: CalendarClock, value: enabled?.length ?? '—', unit: '个',
        note: schedules.data ? '共 ' + schedules.data.length + ' 个定时任务' : '等待同步' },
      { label: '累计简报份数', Icon: FileText, value: count === 30 ? '30+' : count ?? '—', unit: '份',
        note: count === 30 ? '列表仅显示最近 30 份' : briefings.data?.[0] ? '最新 ' + shortTime(briefings.data[0].windowEnd) : '每日综合汇报中心' },
      { label: '下次自动执行', Icon: AlarmClock, value: shortTime(next?.nextRunAt), note: next?.name ?? '暂无下次执行' },
    ]}/>
    <GuideCallout title="自动化生产线与 Telegram 推送" tips={[
      '优先落地「01 软件研发」「02 情报研究」「03 基础设施运维」等定时生产线，建议设为「智能自动」审批模式以无人值守运行。',
      '点击下方「Telegram 推送设置」绑定 Bot Token 与 Chat ID 后，简报与定时产线成果都会自动直达你的 Telegram。',
    ]}/>
    <h2><Sparkles/>精选产线与简报模板</h2>
    <div className="schedule-templates">
      {templates.map((item, i) => {
        const Icon = templateIcons[i] ?? AlarmClock;
        const exists = item.kind === 'briefing' && schedules.data?.some(s =>
          s.kind === item.kind && s.cronExpr === item.cronExpr && !s.projectId && s.name === item.name);
        return <button key={item.name} disabled={action.busy || exists} onClick={() => {
          if (item.kind === 'task') return setEditor({ value: item });
          void action.run(async () => { await api.createSchedule(item); schedules.reload(); notify('已创建 · ' + item.name); });
        }}>
          <span className="row"><Icon/>{describeCronZh(item.cronExpr)}</span>
          <strong>{item.name}</strong>
          <small>{exists ? '已创建' : item.kind === 'task' ? '绑定项目和模型（含 Telegram 推送）→' : item.pushWebhook ? '一键创建 · 含 Telegram 推送' : '一键创建 +'}</small>
        </button>;
      })}
    </div>
    <Notice error={action.error || schedules.error} retry={schedules.reload}/>
    <section className="panel">
      {schedules.data?.length ? schedules.data.map(s => <ScheduleCard key={s.id} schedule={s} read={read}
        edit={value => setEditor({ value, id: s.id })}/>) :
        <p className="muted p-4">{schedules.loading ? '同步定时任务中…' : '还没有定时任务。选择上方模板，或自定义执行时间。'}</p>}
    </section>
    <section id="briefing-center" ref={center} className="panel">
      <div className="panel-head flex-wrap">
        <h2><FileText/>每日综合汇报中心</h2>
        <button onClick={() => setWebhook(true)}><Send/>Telegram 推送设置</button>
      </div>
      <div className="generate-row">
        <BriefingFields value={params} change={setParams}/>
        <button className="primary" disabled={generate.busy} onClick={() => generate.run(async () => {
          const briefing = await api.generateBriefing(params);
          select(briefing.id); briefings.reload();
          notify(params.pushWebhook && briefing.webhookStatus === 'skipped' ? '已生成，Telegram 推送尚未启用' : '已生成简报');
        })}>{generate.busy ? <Loading text="生成中"/> : <><Sparkles/>立即生成简报</>}</button>
      </div>
      <Notice error={generate.error || briefings.error} retry={briefings.reload}/>
      {active ? <div className="report-layout">
        <div className="report-list scroll">
          {briefings.data?.map(b => <button key={b.id} aria-pressed={b === active} onClick={() => select(b.id)}>
            <b>{b.title}</b><small>{b.windowHours} 小时 · 完成 {b.stats.completedTasks} 项</small>
          </button>)}
        </div>
        <Report key={active.id} value={active}/>
      </div> : <Empty icon={FileText} title={briefings.loading ? '同步简报中…' : '暂无简报'}>选择时间窗，生成本地统计或加上 AI 摘要。</Empty>}
    </section>
    {editor && <ScheduleModal {...editor} close={() => setEditor(undefined)}/>}
    {showWebhook && <BriefingWebhookModal close={() => setWebhook(false)}/>}
  </div>;
}
