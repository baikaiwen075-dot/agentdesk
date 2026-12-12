import { useEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import type { AutomationOptions } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import { blocked } from '../lib/state';
import {
  AutomationFields, AutoReviewSelect, emptyExecution, executionOptions, ExecutionSettings, paths, PrivacyHint,
  ProfileSelect, ProviderChoices, ProviderSelect,
} from './TaskFields';
import { Field, Loading, Modal, Notice, Tabs } from './ui';

const modes = ['单模型派单', '多模型赛马'] as const;
type QuickTaskProps = { done: () => void; close?: () => void; initialMode?: typeof modes[number] };

export function QuickTaskForm({ done, close, initialMode = modes[0] }: QuickTaskProps) {
  const { project, state, api, dispatch, refresh, notify, library } = useDesk();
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
  const [profile, setProfile] = useState('');
  const [execution, setExecution] = useState(emptyExecution);
  const { run, busy, error } = useAction();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const form = <form className="stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    void run(async () => {
      if (!project || !state.health) throw new Error('请先连接 daemon 并选择项目');
      if (invalid) throw new Error('请选择符合数据策略的执行方');
      const shared = {
        projectId: project.id, title: field('title'), prompt: field('prompt'), autoReviewProviderId, ...automation,
        roleProfileId: profile || undefined, writeScope: paths(field('scope')), ...executionOptions(execution),
      };
      const tasks = racing ? (await api.dispatchRace({ ...shared, providerIds })).tasks
        : [await api.dispatchTask({ ...shared, providerId })];
      await refresh();
      notify((racing ? '已发起 ' + tasks.length + ' 路赛马' : '已派发任务') + ' · ' + shared.title);
      if (!mounted.current) return;
      dispatch({ type: 'task', id: tasks[0]!.id });
      done();
    });
  }}>
    <Tabs tabs={modes} current={mode} onChange={next => {
      if (next === modes[0] && providerId === autoReviewProviderId) setReviewer(undefined);
      setMode(next);
    }}/>
    <p className="muted">目标项目　<b>{project?.name}</b></p>
    <Field label="任务标题"><input name="title" required placeholder="例如，补全登录页测试"/></Field>
    <Field label="任务指令"><textarea name="prompt" required rows={4} placeholder="说明目标、约束与验收条件…"/></Field>
    {racing && <fieldset>
      <legend>参赛模型 · 已选 {providerIds.length} 个</legend>
      <ProviderChoices value={providerIds} change={setSelected}/>
      <small className={invalid ? 'amber' : ''}>{invalid ? '请至少选择两个可用模型。'
        : '每个模型使用独立 Worktree 和单独预算。与审阅方相同的模型会跳过自动审阅。'}</small>
    </fieldset>}
    <div className={racing ? '' : 'pair'}>
      {!racing && <ProviderSelect value={providerId} change={id => {
        setProvider(id);
        if (autoReviewProviderId === id) setReviewer(undefined);
      }}/>}
      <ProfileSelect value={profile} change={setProfile}/>
    </div>
    <AutoReviewSelect value={autoReviewProviderId} change={setReviewer} exclude={racing ? undefined : providerId}/>
    <AutomationFields value={automation} change={setAutomation} defaults={project}/>
    <PrivacyHint/>
    <Notice error={library.error} retry={library.reload}/>
    <Field label="写入范围 · 每行一个相对路径"><textarea name="scope" className="mono" rows={2} placeholder="src/auth"/></Field>
    <ExecutionSettings value={execution} change={setExecution}/>
    <Notice error={error}/>
    <button className="primary" disabled={busy || invalid || !project || !state.health}>
      {busy ? <Loading text="派发中"/> : <><Send/>{racing ? '发起多模型赛马' : '派发任务'}</>}
    </button>
  </form>;
  return close ? <Modal title="快速派单" close={close} busy={busy}>{form}</Modal> : form;
}

export function QuickTaskModal(props: QuickTaskProps & { close: () => void }) {
  const { project } = useDesk();
  return <QuickTaskForm key={project?.id} {...props}/>;
}
