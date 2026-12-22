import { useMemo, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import {
  COLLECTOR_MODE_META, COLLECTOR_MODES, type CollectorMode,
  CreateScheduleSchema, describeCronZh, nextCronRunAt, type BriefingInput, type DepartmentId, type PermissionMode, type ScheduleInput,
} from '@agentdesk/shared';
import { useAction, useDesk } from '../lib/desk';
import type { AutomationOptions } from '../lib/api';
import { blocked } from '../lib/state';
import {
  AutomationFields, DepartmentSelect, executionOptions, ExecutionSettings, paths, PermissionModeBar, ProfileSelect,
  type ExecutionFields,
} from './TaskFields';
import { Field, Loading, Modal, Notice } from './ui';

const frequencyLabels = ['每天固定时间', '工作日固定时间', '每隔 N 小时', '自定义 Cron'] as const;
export function cronPreview(expr: string, after = new Date()) {
  const dates: Date[] = [];
  try {
    for (let i = 0; i < 3; i++) dates.push(nextCronRunAt(expr, dates.at(-1) ?? after));
    return { dates };
  } catch (e) {
    return { dates: [], error: e instanceof Error ? e.message : '请检查 Cron 表达式' };
  }
}

export function BriefingFields({ value, change, schedule = false }: {
  value: BriefingInput; change: (v: BriefingInput) => void; schedule?: boolean;
}) {
  const { state } = useDesk();
  const policy = state.projects.find(p => value.projectId ? p.id === value.projectId : p.dataPolicy === 'private');
  return <>
    <div className="pair">
      <Field label="汇报范围"><select value={value.projectId ?? ''} onChange={e =>
        change({ ...value, projectId: e.target.value || undefined, providerId: undefined })}>
        <option value="">全部项目</option>
        {state.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></Field>
      <Field label="统计时间窗">{schedule ? <input type="number" required min={1} max={168} value={value.windowHours ?? 24}
        onChange={e => change({ ...value, windowHours: Number(e.target.value) })} aria-label="最近几小时"/> :
        <select value={value.windowHours ?? 24} onChange={e => change({ ...value, windowHours: Number(e.target.value) })}>
          <option value={24}>最近 24 小时</option><option value={168}>最近 7 天</option>
        </select>}
        {schedule && <small>最近 1 至 168 小时</small>}
      </Field>
    </div>
    <Field label="AI 总结模型（可选）"><select value={value.providerId ?? ''}
      onChange={e => change({ ...value, providerId: e.target.value || undefined })}>
      <option value="">仅生成本地统计</option>
      {state.providers.map(p => <option key={p.id} value={p.id} disabled={blocked(policy, p)}>
        {p.displayName}{blocked(policy, p) ? '（隐私限制）' : ''}
      </option>)}
    </select></Field>
    <label className="row"><input type="checkbox" checked={value.pushWebhook ?? false}
      onChange={e => change({ ...value, pushWebhook: e.target.checked })}/>同时推送到 Telegram</label>
    {value.pushWebhook && <small className="amber">将把所选范围的简报推送到已绑定的 Telegram 机器人（需先在汇报中心配置）。</small>}
  </>;
}

export function ScheduleModal({ close, value, id }: { close: () => void; value?: ScheduleInput; id?: string }) {
  const { api, state, project, notify, schedules } = useDesk();
  const action = useAction();
  const [kind, setKind] = useState(value?.kind ?? 'briefing');
  const [collectorMode, setCollectorMode] = useState<CollectorMode>(value?.kind === 'task' ? value.collectorMode ?? 'none' : 'none');
  const [skipLlmIfHealthy, setSkipLlmIfHealthy] = useState(value?.kind === 'task'
    ? value.skipLlmIfHealthy ?? value.collectorMode === 'ops_health' : false);
  const [department, setDepartment] = useState<DepartmentId | undefined>(value?.department);
  const [brief, setBrief] = useState<BriefingInput>(value?.kind === 'briefing' ? {
    projectId: value.projectId, providerId: value.providerId, pushWebhook: value.pushWebhook, windowHours: value.windowHours,
  } : {});
  const [projectId, setProject] = useState(value?.projectId ?? project?.id ?? '');
  const target = state.projects.find(p => p.id === projectId);
  const [providerId, setProvider] = useState(value?.kind === 'task' ? value.providerId : '');
  const [reviewer, setReviewer] = useState(value?.autoReviewProviderId);
  const [profile, setProfile] = useState(value?.roleProfileId);
  const [permissionMode, setPermissionMode] = useState<PermissionMode | undefined>(value?.permissionMode);
  const [pushTaskTelegram, setPushTaskTelegram] = useState(value?.kind === 'task' ? (value.pushWebhook ?? false) : false);
  const [reuseSession, setReuseSession] = useState(value?.kind === 'task' ? (value.reuseSession ?? false) : true);
  const [automation, setAutomation] = useState<AutomationOptions>({
    autoReviewLoop: value?.autoReviewLoop, autoReviewMaxRounds: value?.autoReviewMaxRounds,
    fallbackProviderIds: value?.fallbackProviderIds,
  });
  const [execution, setExecution] = useState<ExecutionFields>({
    nodeId: value?.nodeId, useMemory: value?.useMemory ?? true,
    budget: String(value?.budgetLimitUsd ?? ''), command: value?.verifyCommand ? JSON.stringify(value.verifyCommand) : '',
  });
  const initial = value?.cronExpr ?? '30 7 * * *';
  const fixed = /^(\d+) (\d+) \* \* (\*|1-5)$/.exec(initial);
  const period = /^0 \*\/(\d+) \* \* \*$/.exec(initial);
  const [mode, setMode] = useState(fixed ? fixed[3] === '*' ? 0 : 1 : period ? 2 : 3);
  const [time, setTime] = useState(fixed ? fixed[2]!.padStart(2, '0') + ':' + fixed[1]!.padStart(2, '0') : '07:30');
  const [interval, setIntervalHours] = useState(period?.[1] ?? '4');
  const [custom, setCustom] = useState(initial);
  const [hour, minute] = time.split(':').map(Number);
  const cronExpr = mode === 3 ? custom.trim() : mode === 2 ? '0 */' + interval + ' * * *'
    : minute + ' ' + hour + ' * * ' + (mode === 1 ? '1-5' : '*');
  const preview = useMemo(() => cronPreview(cronExpr), [cronExpr]);
  return <Modal title={id ? '编辑定时任务' : '新建定时任务'} close={close} busy={action.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const field = (key: string) => String(form.get(key) ?? '').trim();
      void action.run(async () => {
        const parsed = CreateScheduleSchema.safeParse({
          kind, department, name: field('name'), enabled: form.has('enabled'), cronExpr,
          ...(kind === 'briefing' ? brief : {
            projectId, providerId, prompt: field('prompt'), taskTitle: field('title') || undefined,
            ...(collectorMode !== 'none' || value?.collectorMode ? { collectorMode, skipLlmIfHealthy } : {}),
            roleProfileId: profile || undefined, writeScope: paths(field('scope')), ...automation,
            autoReviewProviderId: reviewer, ...executionOptions(execution),
            permissionMode: permissionMode ?? target?.permissionMode ?? 'auto', pushWebhook: pushTaskTelegram, reuseSession,
          }),
        });
        if (!parsed.success) throw new Error('请检查名称、指令、时间和写入范围');
        if (id) await api.updateSchedule(id, parsed.data);
        else await api.createSchedule(parsed.data);
        schedules.reload();
        notify(id ? '定时任务已更新' : '定时任务已创建');
        close();
      });
    }}>
      <fieldset className="stack" disabled={action.busy}>
        <Field label="定时任务名称"><input name="name" defaultValue={value?.name} required placeholder="例如，个人早间简报"/></Field>
        <Field label="任务类型"><select value={kind} onChange={e => setKind(e.target.value === 'task' ? 'task' : 'briefing')}>
          <option value="briefing">生成综合汇报简报</option><option value="task">自动派发项目 AI 任务</option>
        </select></Field>
        <div className="pair">
          <Field label="执行频率"><select value={mode} onChange={e => {
            if (e.target.value === '3') setCustom(cronExpr);
            setMode(Number(e.target.value));
          }}>{frequencyLabels.map((label, i) => <option key={label} value={i}>{label}</option>)}</select></Field>
          {mode < 2 ? <Field label="执行时间"><input type="time" value={time} required onChange={e => setTime(e.target.value)}/></Field>
            : mode === 2 ? <Field label="间隔小时数"><input type="number" required min={1} max={24} value={interval}
              onChange={e => setIntervalHours(e.target.value)}/></Field>
              : <Field label="Cron 表达式"><input className="mono" value={custom} onChange={e => setCustom(e.target.value)}/></Field>}
        </div>
        <div className="box cron-preview" aria-live="polite">
          <div className="row"><CalendarClock/>{describeCronZh(cronExpr)}{mode !== 3 && <code className="ml-auto">{cronExpr}</code>}</div>
          <small>接下来 3 次触发时间 · 按本地时区预览，以 daemon 主机时区为准</small>
          <div className="row flex-wrap">{preview.dates.map(date =>
            <time key={date.toISOString()}>{date.toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' })}</time>)}</div>
          <Notice error={preview.error}/>
        </div>
        <DepartmentSelect value={department} change={setDepartment} fallback={kind === 'task' ? target?.department : undefined}/>
        {kind === 'briefing' ? <BriefingFields value={brief} change={setBrief} schedule/> : <>
          <div className="pair">
            <Field label="目标项目"><select required value={projectId} onChange={e => {
              setProject(e.target.value); setProvider(''); setReviewer(undefined); setAutomation({});
            }}>
              <option value="">选择项目</option>{state.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></Field>
            <Field label="执行模型"><select required value={providerId} onChange={e => setProvider(e.target.value)}>
              <option value="">选择模型</option>{state.providers.map(p =>
                <option key={p.id} value={p.id} disabled={blocked(target, p)}>{p.displayName}</option>)}
            </select></Field>
          </div>
          <Field label="采集与执行引擎">
            <select value={collectorMode} onChange={e => {
              const next = e.target.value as CollectorMode;
              setCollectorMode(next);
              setSkipLlmIfHealthy(next === 'ops_health');
            }}>
              {COLLECTOR_MODES.map(m => <option key={m} value={m}>{COLLECTOR_MODE_META[m].label}</option>)}
            </select>
            <small>{COLLECTOR_MODE_META[collectorMode].description}</small>
          </Field>
          {collectorMode !== 'none' && <label className="row"><input type="checkbox" checked={skipLlmIfHealthy}
            onChange={e => setSkipLlmIfHealthy(e.target.checked)}/>无异常时跳过 AI 调用（绿灯 0 Token 直出并自动归档）</label>}
          {target && target.workspaceMode !== 'folder_artifacts' && (collectorMode !== 'none' || (department && department !== 'software')) &&
            <small className="amber">当前项目为 Git 工作树模式；建议为非代码产线新建「产出物工作区（folder_artifacts）」项目以自动归档报告（启用确定性采集时会自动跳过 Git 分支创建）。</small>}
          <Field label="任务标题"><input name="title" defaultValue={value?.taskTitle} placeholder="默认使用定时任务名称"/></Field>
          <Field label="任务指令"><textarea rows={3} name="prompt" defaultValue={value?.prompt} required/></Field>
          <PermissionModeBar value={permissionMode ?? target?.permissionMode ?? 'auto'} change={setPermissionMode}
            label="定时执行审批模式（无人值守产线推荐「智能自动」或「完全访问」）"/>
          <label className="row"><input type="checkbox" checked={pushTaskTelegram}
            onChange={e => setPushTaskTelegram(e.target.checked)}/>完成后推送结果摘要到 Telegram</label>
          <label className="row"><input type="checkbox" checked={reuseSession}
            onChange={e => setReuseSession(e.target.checked)}/>在同一个对话线程中持续运行（推荐：复用历史上下文与提示词缓存，避免任务与审阅列表刷屏）</label>
          <details>
            <summary>执行节点、记忆、写入范围、角色、自动审阅与预算</summary>
            <div className="stack mt-3">
              <Field label="写入范围 · 每行一个相对路径"><textarea name="scope" defaultValue={value?.writeScope?.join('\n')}/></Field>
              <ProfileSelect value={profile} change={setProfile}/>
              <Field label="自动交叉审阅"><select value={reviewer ?? ''} onChange={e => setReviewer(e.target.value || undefined)}>
                <option value="">跟随项目默认</option>{state.providers.filter(p => !blocked(target, p)).map(p =>
                  <option key={p.id} value={p.id}>{p.displayName}{p.id === providerId ? '（同模型跳过）' : ''}</option>)}
              </select></Field>
              <AutomationFields value={automation} change={setAutomation} defaults={target} policy={target?.dataPolicy}/>
              <ExecutionSettings target={target} value={execution} change={setExecution}/>
            </div>
          </details>
        </>}
        <label className="row"><input name="enabled" type="checkbox" defaultChecked={value?.enabled ?? true}/>启用定时执行</label>
      </fieldset>
      <Notice error={action.error}/>
      <button className="primary" disabled={action.busy || !!preview.error}>{action.busy ? <Loading/> : '保存定时任务'}</button>
    </form>
  </Modal>;
}
