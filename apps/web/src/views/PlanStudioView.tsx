import { useState } from 'react';
import { FolderPlus, GitFork, Play, Plus, Save, Sparkles, Trash2, Workflow } from 'lucide-react';
import { PlanSpecSchema, type SubTaskSpec } from '@agentdesk/shared';
import {
  AutomationFields, AutoReviewSelect, emptyExecution, executionOptions, ExecutionSettings, paths, PermissionModeBar, PrivacyHint, ProfileSelect, ProviderSelect,
} from '../components/TaskFields';
import { Empty, Field, Loading, Notice, PageHeader } from '../components/ui';
import type { AutomationOptions, Plan } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { blocked, detectScopeConflicts } from '../lib/state';

type Draft = Omit<SubTaskSpec, 'writeScope'> & { scope: string };
function blank(id: string, providerId: string): Draft {
  return { id, title: '', prompt: '', scope: '', dependsOn: [], providerId };
}

function Subtask({ draft, index, drafts, patch, remove }: {
  draft: Draft; index: number; drafts: Draft[]; patch: (edit: Partial<Draft>) => void; remove: () => void;
}) {
  return <article className="panel p-5 stack">
    <div className="row">
      <span className="pill violet">#{String(index + 1).padStart(2, '0')}</span><code>{draft.id}</code>
      <button type="button" className="icon rose ml-auto" aria-label="移除子任务" disabled={drafts.length === 1}
        onClick={remove}><Trash2/></button>
    </div>
    <Field label="子任务标题"><input value={draft.title} placeholder="简述交付内容" onChange={e => patch({ title: e.target.value })}/></Field>
    <Field label="任务指令"><textarea rows={3} value={draft.prompt} placeholder="目标、限制与验收标准"
      onChange={e => patch({ prompt: e.target.value })}/></Field>
    <div className="pair">
      <ProviderSelect value={draft.providerId ?? ''} change={providerId => patch({ providerId })}/>
      <ProfileSelect value={draft.roleProfileId} change={id => patch({ roleProfileId: id || undefined })}/>
    </div>
    <Field label="写入范围 · 每行一个相对路径"><textarea rows={2} className="mono" value={draft.scope}
      placeholder="src/auth" onChange={e => patch({ scope: e.target.value })}/></Field>
    <div className="stack">
      <small>前置依赖 · {draft.dependsOn.length ? draft.dependsOn.join(', ') : '无'}</small>
      {drafts.length > 1 && <div className="row flex-wrap">
        {drafts.filter(d => d.id !== draft.id).map(d => <label key={d.id} className="row pill">
          <input type="checkbox" checked={draft.dependsOn.includes(d.id)}
            onChange={e => patch({ dependsOn: e.target.checked ? [...draft.dependsOn, d.id] : draft.dependsOn.filter(i => i !== d.id) })}/>
          {d.id} {d.title}</label>)}
      </div>}
    </div>
  </article>;
}

export function PlanStudioView({ register, done }: { register: () => void; done: () => void }) {
  const { api, project, state, assets, refresh, dispatch, notify, revision } = useDesk();
  const initial = state.providers.find(p => !blocked(project, p))?.id ?? '';
  const [planner, setPlanner] = useState(initial);
  const [goal, setGoal] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([blank('task-1', initial)]);
  const [saved, setSaved] = useState<Plan>();
  const [dirty, setDirty] = useState(false);
  const [execution, setExecution] = useState(emptyExecution);
  const [automation, setAutomation] = useState<AutomationOptions>({});
  const [autoReviewProviderId, setReviewer] = useState<string | null>();
  const plans = useResource(project?.id ?? '', () => api.plans(project?.id), revision);
  const { run, busy, error, mounted } = useAction();
  if (!project) return <section className="panel h-full"><Empty icon={Workflow} title="请先注册项目">
    <button className="primary" onClick={register}><FolderPlus/>注册项目</button>
  </Empty></section>;
  const projectId = project.id;
  const subtasks = drafts.map(({ scope, ...d }) => ({ ...d, writeScope: paths(scope) }));
  const conflicts = detectScopeConflicts(subtasks);
  const invalid = drafts.filter(t => {
    const p = state.providers.find(p => p.id === t.providerId);
    return !p || blocked(project, p) || (t.roleProfileId && !assets.profiles.some(a => a.id === t.roleProfileId));
  });
  const plannerBlocked = !state.providers.some(p => p.id === planner && !blocked(project, p)) || !state.health?.ok;
  const input = { projectId, objective: goal.trim(), subtasks, sharedContracts: saved?.spec.sharedContracts ?? [] };
  const validation = PlanSpecSchema.safeParse({ ...input, id: 'preview' });
  const cyclic = validation.error?.issues.some(i => i.message.includes('Cyclic'));
  const complete = validation.success && !invalid.length;

  function load(plan: Plan) {
    const provider = plan.plannerProviderId ?? initial;
    setSaved(plan);
    setPlanner(provider);
    setGoal(plan.objective);
    setDrafts(plan.spec.subtasks.map(({ writeScope, ...d }) =>
      ({ ...d, scope: writeScope.join('\n'), providerId: d.providerId ?? provider })));
    setDirty(false);
  }
  function edit(next: Draft[]) {
    setDrafts(next);
    setDirty(true);
  }
  function add() {
    let i = drafts.length + 1;
    while (drafts.some(d => d.id === 'task-' + i)) i++;
    edit([...drafts, blank('task-' + i, planner)]);
  }
  async function save() {
    if (saved && !dirty) return saved;
    const plan = await api.createPlan({ ...input, plannerProviderId: planner || undefined });
    load(plan);
    plans.reload();
    return plan;
  }
  return <fieldset disabled={busy} className="page grid gap-4 plan-layout">
    <PageHeader icon={Workflow} title="计划工作室" subtitle="将项目目标拆分为子任务，指定执行方与写入范围">
      <select className="w-auto max-w-64" aria-label="打开草稿" value={saved?.id ?? ''} onChange={e => {
        if (dirty && !confirm('放弃未保存的编辑？')) return;
        const plan = plans.data?.find(p => p.id === e.target.value);
        if (plan) load(plan);
        else {
          setSaved(undefined);
          setGoal('');
          setPlanner(initial);
          setDrafts([blank('task-1', initial)]);
          setDirty(false);
        }
        setExecution(emptyExecution);
        setAutomation({});
        setReviewer(undefined);
      }}>
        <option value="">新计划</option>
        {plans.data?.filter(p => p.status === 'draft').reverse().map(p =>
          <option key={p.id} value={p.id}>{p.objective} · {p.id.slice(0, 6)}</option>)}
      </select>
      <button className="primary" onClick={add}><Plus/>添加子任务</button>
    </PageHeader>
    <div className="stack">
      <section className="panel stack p-5">
        <Notice error={plans.error} retry={plans.reload}/>
        <Field label="计划目标"><textarea rows={3} placeholder="描述要实现的功能和验收条件…" value={goal}
          onChange={e => { setGoal(e.target.value); setDirty(true); }}/></Field>
        <div className="row items-end flex-wrap">
          <div className="grow"><ProviderSelect value={planner} label="Planner" change={id => { setPlanner(id); setDirty(true); }}/></div>
          <button disabled={!goal.trim() || plannerBlocked} onClick={() => {
            if (drafts.some(d => d.title || d.prompt || d.scope) && !confirm('使用 AI 生成结果替换当前子任务？')) return;
            void run(async () => {
              try {
                load(await api.generatePlan({ projectId, objective: goal.trim(), plannerProviderId: planner, useMemory: execution.useMemory }));
                notify('AI 规划已保存为草稿');
              } finally { await refresh(); }
            });
          }}><Sparkles className="violet"/>AI 生成规划</button>
        </div>
        <PrivacyHint/>
      </section>
      <h2><GitFork/>子任务 <span className="count">{drafts.length}</span></h2>
      {drafts.map((draft, index) => <Subtask key={draft.id} {...{ draft, drafts, index }}
        patch={part => edit(drafts.with(index, { ...draft, ...part }))}
        remove={() => edit(drafts.filter(d => d !== draft).map(d =>
          ({ ...d, dependsOn: d.dependsOn.filter(id => id !== draft.id) })))}/>)}
    </div>
    <div className="stack sticky top-0">
      <section className="panel stack p-5">
        <h2>执行设置</h2>
        <small>所有子任务共用下列设置，不随草稿保存。记忆开关也适用于 AI 生成规划。</small>
        <PermissionModeBar value={execution.permissionMode ?? project.permissionMode ?? 'review'}
          change={permissionMode => setExecution({ ...execution, permissionMode })}/>
        <ExecutionSettings value={execution} change={setExecution}/>
        <AutoReviewSelect value={autoReviewProviderId} change={setReviewer}/>
        <AutomationFields value={automation} change={setAutomation} defaults={project}/>
        <small>执行方与审阅方相同的子任务会跳过自动审阅。</small>
        {input.sharedContracts.map(c => <div className="box" key={c.id}>
          <strong>共享契约 · {c.id}</strong><p>{c.description}</p><code>{c.paths.join(', ')}</code>
        </div>)}
        <div className="box stack">
          {cyclic && <p className="rose">依赖关系存在循环，请调整前置任务。</p>}
          {invalid.length > 0 && <p className="rose">请检查 Provider、隐私策略与角色包 · {invalid.map(t => t.id).join(', ')}</p>}
          {!conflicts.length ? <p className="emerald">未发现写入范围冲突</p> :
            <div className="amber"><b>Scope 冲突 · 请缩小范围或添加依赖</b>
              {conflicts.map((c, i) => <p key={i}>{c.subtaskIds.join(' ↔ ')} · <code>{c.path}</code></p>)}</div>}
          {!validation.success && !cyclic && <small>请填写目标、子任务标题与指令，并检查相对路径。</small>}
        </div>
        {saved && <small>{dirty ? '修改将另存为新草稿' : '已保存'} · {saved.id.slice(0, 8)}</small>}
        <button disabled={!complete || (!!saved && !dirty)} onClick={() => run(async () => {
          await save();
          notify('已保存计划');
        })}><Save/>保存计划</button>
        <button className="primary" disabled={!complete || !!conflicts.length || !state.health?.ok} onClick={() => run(async () => {
          const options = { ...executionOptions(execution), ...automation };
          const plan = await save();
          const { tasks } = await api.dispatchPlan(plan.id, { ...options, defaultProviderId: planner || undefined, autoReviewProviderId });
          await refresh();
          notify('已派发 ' + tasks.length + ' 个子任务');
          if (!mounted.current) return;
          if (tasks[0]) dispatch({ type: 'task', id: tasks[0].id });
          done();
        })}><Play/>一键并发开工</button>
        {busy && <Loading text="正在处理计划…"/>}
        <Notice error={error}/>
      </section>
    </div>
  </fieldset>;
}
