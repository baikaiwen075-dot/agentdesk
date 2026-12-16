import { useState } from 'react';
import { DEPARTMENT_PACKS, type PermissionMode } from '@agentdesk/shared';
import { Send, Sparkles } from 'lucide-react';
import type { AutomationOptions, Task } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import { blocked } from '../lib/state';
import {
  AutomationFields, AutoReviewSelect, DepartmentSelect, emptyExecution, executionOptions, ExecutionSettings, paths,
  PermissionModeBar, PrivacyHint, ProfileSelect, ProviderChoices, ProviderSelect,
} from './TaskFields';
import { Field, Loading, Modal, Notice, Tabs } from './ui';

const modes = ['单模型派单', '多模型赛马'] as const;
type QuickTaskProps = { done: (created: Task) => void; close?: () => void; initialMode?: typeof modes[number]; mobile?: boolean };

export function QuickTaskForm({ done, close, initialMode = modes[0], mobile }: QuickTaskProps) {
  const { project, state, api, dispatch, refresh, notify, library, assets } = useDesk();
  const [mode, setMode] = useState<typeof modes[number]>(initialMode);
  const racing = mode === modes[1];
  const eligible = state.providers.filter(p => !blocked(project, p)).map(p => p.id);
  const [provider, setProvider] = useState<string>();
  const providerId = provider ?? eligible[0] ?? '';
  const [selected, setSelected] = useState<string[]>();
  const providerIds = selected ?? (eligible.length >= 2 ? eligible.slice(0, 3) : []);
  const invalid = racing ? providerIds.length < 2 || providerIds.some(id => !eligible.includes(id)) : !eligible.includes(providerId);
  const [automation, setAutomation] = useState<AutomationOptions>({});
  const [autoReviewProviderId, setReviewer] = useState<string | null>();
  const [department, setDepartment] = useState<Task['department']>();
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const pack = DEPARTMENT_PACKS.find(p => p.id === (department ?? project?.department ?? 'software'));
  const [profile, setProfile] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode | undefined>(project?.permissionMode);
  const [execution, setExecution] = useState(emptyExecution);
  const { run, busy, error, mounted } = useAction();
  const reviewer = autoReviewProviderId === undefined ? project?.autoReviewProviderId : autoReviewProviderId;
  const invalidAutomation = (!!reviewer && !eligible.includes(reviewer))
    || (automation.fallbackProviderIds ?? project?.fallbackProviderIds ?? []).some(id => !eligible.includes(id));

  const form = <form className="stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    void run(async () => {
      if (!project || !state.health?.ok) throw new Error('请先连接可用的 daemon 并选择项目');
      if (invalid || invalidAutomation) throw new Error('请选择符合数据策略的可用模型');
      if (!field('title') || !field('prompt')) throw new Error('请填写任务标题和指令');
      const shared = {
        projectId: project.id, department, title: field('title'), prompt: field('prompt'), autoReviewProviderId, ...automation,
        roleProfileId: profile || undefined, writeScope: paths(field('scope')),
        ...executionOptions(execution), ...(permissionMode && { permissionMode }),
      };
      const tasks = racing ? (await api.dispatchRace({ ...shared, providerIds })).tasks
        : [await api.dispatchTask({ ...shared, providerId })];
      await refresh();
      notify((racing ? '已发起 ' + tasks.length + ' 路赛马' : '已派发任务') + ' · ' + shared.title);
      if (!mounted.current) return;
      dispatch({ type: 'task', id: tasks[0]!.id });
      done(tasks[0]!);
    });
  }}>
    <fieldset className="stack" disabled={busy}>
    <Tabs tabs={modes} current={mode} onChange={next => {
      if (next === modes[0] && providerId === autoReviewProviderId) setReviewer(undefined);
      setMode(next);
    }}/>
    <p className="muted">目标项目　<b>{project?.name}</b></p>
    <DepartmentSelect value={department} change={setDepartment} fallback={project?.department ?? 'software'}/>
    {pack && <section className="templates">
      <h3 className="row"><Sparkles/>场景模板一键填入</h3>
      {pack.taskTemplates.map(template => <button key={template.title} type="button" aria-pressed={title === template.title}
        onClick={() => {
          setTitle(template.title);
          setPrompt(template.prompt);
          setDepartment(pack.id);
          setProfile(assets.profiles.some(p => p.id === pack.profile.id) ? pack.profile.id : '');
        }}>{template.title}</button>)}
    </section>}
    <Field label="任务标题"><input name="title" required value={title} onChange={e => setTitle(e.target.value)} placeholder="例如，补全登录页测试"/></Field>
    <Field label="任务指令"><textarea name="prompt" required rows={4} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="说明目标、约束与验收条件…"/></Field>
    {racing && <fieldset>
      <legend>参赛模型 · 已选 {providerIds.length} 个</legend>
      <ProviderChoices value={providerIds} change={setSelected}/>
      <small className={invalid ? 'amber' : ''}>{invalid ? '请至少选择两个可用模型。'
        : '每个模型使用独立工作区和单独预算。与审阅方相同的模型会跳过自动审阅。'}</small>
    </fieldset>}
    <div className={racing ? '' : 'pair'}>
      {!racing && <ProviderSelect value={providerId} change={id => {
        setProvider(id);
        if (autoReviewProviderId === id) setReviewer(undefined);
      }}/>}
      <ProfileSelect value={profile} change={setProfile}/>
    </div>
    <PermissionModeBar value={permissionMode ?? project?.permissionMode ?? 'review'} change={setPermissionMode}/>
    <AutoReviewSelect value={autoReviewProviderId} change={setReviewer} exclude={racing ? undefined : providerId}/>
    <AutomationFields value={automation} change={setAutomation} defaults={project}/>
    <PrivacyHint/>
    <Notice error={library.error} retry={library.reload}/>
    <Field label="写入范围 · 每行一个相对路径"><textarea name="scope" className="mono" rows={2} placeholder="src/auth"/></Field>
    <ExecutionSettings value={execution} change={setExecution} mobile={mobile}/>
    </fieldset>
    {invalidAutomation && <small className="amber">审阅或备选模型已不可用，请重新选择或清空备选。</small>}
    {state.health?.ok === false && <small className="amber">主控服务暂不可用，恢复后可继续派单。</small>}
    <Notice error={error}/>
    <button className="primary" disabled={busy || invalid || invalidAutomation || !project || !state.health?.ok}>
      {busy ? <Loading text="派发中"/> : <><Send/>{racing ? '发起多模型赛马' : '派发任务'}</>}
    </button>
  </form>;
  return close ? <Modal title="快速派单" close={close} busy={busy}>{form}</Modal> : form;
}

export function QuickTaskModal(props: QuickTaskProps & { close: () => void }) {
  const { project } = useDesk();
  return <QuickTaskForm key={project?.id} {...props}/>;
}
