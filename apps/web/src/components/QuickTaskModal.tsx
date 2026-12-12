import { useState } from 'react';
import { Send } from 'lucide-react';
import { useAction, useDesk } from '../lib/desk';
import { blocked } from '../lib/state';
import { AutoReviewSelect, emptyExecution, executionOptions, ExecutionSettings, paths, PrivacyHint, ProfileSelect, ProviderSelect } from './TaskFields';
import { Field, Loading, Modal, Notice } from './ui';

export function QuickTaskForm({ done, close }: { done: () => void; close?: () => void }) {
  const { project, state, api, dispatch, refresh, notify, library } = useDesk();
  const [providerId, setProvider] = useState(state.providers.find(p => !blocked(project, p))?.id ?? '');
  const [autoReviewProviderId, setReviewer] = useState<string | null>();
  const [profile, setProfile] = useState('');
  const [execution, setExecution] = useState(emptyExecution);
  const { run, busy, error } = useAction();

  const form = <form className="stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    void run(async () => {
      if (!project || !state.health) throw new Error('请先连接 daemon 并选择项目');
      const task = await api.dispatchTask({
        projectId: project.id, title: field('title'), prompt: field('prompt'), providerId, autoReviewProviderId,
        roleProfileId: profile || undefined, writeScope: paths(field('scope')), ...executionOptions(execution),
      });
      dispatch({ type: 'task', id: task.id });
      await refresh();
      notify('已派发任务 · ' + task.title);
      done();
    });
  }}>
    <p className="muted">目标项目　<b>{project?.name}</b></p>
    <Field label="任务标题"><input name="title" required placeholder="例如，补全登录页测试"/></Field>
    <Field label="任务指令"><textarea name="prompt" required rows={4} placeholder="说明目标、约束与验收条件…"/></Field>
    <div className="pair">
      <ProviderSelect value={providerId} change={id => {
        setProvider(id);
        if (autoReviewProviderId === id) setReviewer(undefined);
      }}/>
      <ProfileSelect value={profile} change={setProfile}/>
    </div>
    <AutoReviewSelect value={autoReviewProviderId} change={setReviewer} exclude={providerId}/>
    <PrivacyHint/>
    <Notice error={library.error} retry={library.reload}/>
    <Field label="写入范围 · 每行一个相对路径"><textarea name="scope" className="mono" rows={2} placeholder="src/auth"/></Field>
    <ExecutionSettings value={execution} change={setExecution}/>
    <Notice error={error}/>
    <button className="primary" disabled={busy || !providerId || !project || !state.health}>
      {busy ? <Loading text="派发中"/> : <><Send/>派发任务</>}
    </button>
  </form>;
  return close ? <Modal title="快速派单" close={close} busy={busy}>{form}</Modal> : form;
}

export function QuickTaskModal({ done, close }: { done: () => void; close: () => void }) {
  return <QuickTaskForm done={done} close={close}/>;
}
