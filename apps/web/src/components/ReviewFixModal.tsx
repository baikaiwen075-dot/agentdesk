import { useState } from 'react';
import { Wrench } from 'lucide-react';
import type { Project } from '@agentdesk/shared';
import type { AutomationOptions, Task } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { dispatchReviewFix, reviewFixDraft, reviewFixScope, reviseFromReview } from '../lib/reviewFix';
import { active, blocked } from '../lib/state';
import { AutomationFields, AutoReviewSelect, paths, ProviderSelect } from './TaskFields';
import { Field, Loading, Modal, Notice } from './ui';

export function ReviewFixModal({ task, project, close, done }: {
  task: Task; project: Project; close: () => void; done: () => void;
}) {
  const { api, state, tasks, dispatch, refresh, notify } = useDesk();
  const { busy, run, error, mounted } = useAction();
  const [draft] = useState(() => reviewFixDraft(task, project, state.providers));
  const [providerId, setProvider] = useState(draft.providerId);
  const [autoReviewProviderId, setReviewer] = useState<string | null | undefined>(draft.autoReviewProviderId);
  const [automation, setAutomation] = useState<AutomationOptions>({});
  const [mode, setMode] = useState<'revise' | 'new_task'>(task.status === 'reviewing' && task.canPrompt ? 'revise' : 'new_task');
  const folder = project.workspaceMode === 'folder_artifacts';
  const racing = !!task.raceId && tasks.some(t => t.id !== task.id && t.raceId === task.raceId);
  const [mergeFirst, setMergeFirst] = useState(!racing && !folder);
  const [merged, setMerged] = useState(false);
  const [scope, setScope] = useState<string>();
  const cleaned = task.status === 'completed' && task.canOpenTerminal === false
    && (task.nodeId !== 'oci-phoenix' || !task.worktreePath);
  const fallback = useResource(mode === 'new_task' && !task.writeScope.length && !cleaned ? task.id : '', () => reviewFixScope(api, task));
  const current = tasks.find(t => t.id === task.id);
  const completed = merged || !!current?.mergedTargetCommit || task.status === 'completed';
  const stale = !completed && (!current || current.status !== 'reviewing' || current.updatedAt !== task.updatedAt
    || current.canPrompt !== task.canPrompt);
  const inPlace = mode === 'revise' && !completed && !!task.canPrompt;
  const shouldMerge = !inPlace && mergeFirst && !completed && !racing;
  const waiting = !!task.planId && tasks.some(t => t.planId === task.planId && active(t));
  const validProvider = (id: string) => state.providers.some(p => p.id === id && !blocked(project, p));
  const reviewer = autoReviewProviderId === undefined ? project.autoReviewProviderId : autoReviewProviderId;
  const backups = automation.fallbackProviderIds ?? (inPlace ? task : project).fallbackProviderIds ?? [];
  const invalid = !validProvider(providerId) || (!!reviewer && !validProvider(reviewer)) || backups.some(id => !validProvider(id));
  const disabled = stale || invalid || state.health?.ok === false
    || (!inPlace && (fallback.loading || (!!fallback.error && !scope?.trim()) || (shouldMerge && waiting)));

  return <Modal title={inPlace ? '发回原任务原地修复' : '按审阅意见派发修复'} close={close} busy={busy}>
    <form onSubmit={e => {
      e.preventDefault();
      if (busy || disabled) return;
      const data = new FormData(e.currentTarget);
      const field = (key: string) => String(data.get(key) ?? '').trim();
      void run(async () => {
        try {
          if (inPlace) {
            await reviseFromReview(api, task.id, {
              prompt: field('prompt'), providerId, autoReviewProviderId: reviewer ?? null, ...automation,
            });
            await refresh();
            if (!mounted.current) return;
            dispatch({ type: 'task', id: task.id });
            notify('已发回原任务原地修复 · ' + task.title);
            done();
            return;
          }
          const created = await dispatchReviewFix(api, {
            projectId: draft.projectId, title: field('title'), prompt: field('prompt'), providerId,
            autoReviewProviderId, ...automation, writeScope: paths(field('scope')),
          }, shouldMerge ? { taskId: task.id, onMerged: () => setMerged(true) } : undefined);
          await refresh();
          if (!mounted.current) return;
          dispatch({ type: 'task', id: created.id });
          notify('已派发修复任务 · ' + created.title);
          done();
        } catch (cause) {
          await refresh();
          throw cause;
        }
      });
    }}>
      <fieldset className="stack" disabled={busy}>
        <div className="box stack">
          {!completed && task.canPrompt && <div className="stack">
            <label className="row">
              <input className="shrink-0" type="radio" name="fixMode" checked={mode === 'revise'}
                onChange={() => setMode('revise')}/>
              <span><b>{folder ? '在原工作区修订产出物（推荐）' : '在原任务 / 当前 Worktree 原地修复（推荐）'}</b></span>
            </label>
            {folder ? <small className="emerald">保留已有产出物，修订后可重新预览与审阅。</small> :
              <small className="emerald">不提前合并半成品到 <code>{project.defaultBranch}</code>，直接复用当前分支与 Worktree 修改，改完自动更新 Diff 并可自动复审。</small>}
            <label className="row mt-1">
              <input className="shrink-0" type="radio" name="fixMode" checked={mode === 'new_task'}
                onChange={() => setMode('new_task')}/>
              <span>{folder ? '另起新任务' : racing ? '从主分支另起新任务修复' : '合并初版后另起新任务修复'}</span>
            </label>
          </div>}
          {!inPlace && (folder ? <small className="amber">新任务使用独立工作区，需根据参考资料重新生成产出物。</small>
            : completed ? <p className="emerald">{merged || current?.mergedTargetCommit ? '初版已合并' : '原任务已完成'}，可直接派发修复任务。</p>
            : racing ? <small className="amber">新任务不包含未合并的改动。请在赛马对比中采纳方案后再合并。</small> : <>
            <label className="row">
              <input className="shrink-0" type="checkbox" checked={mergeFirst} onChange={e => setMergeFirst(e.target.checked)}/>
              <span>先将当前初版 Squash 合并到 <code>{project.defaultBranch}</code>，再基于最新主分支派发修复</span>
            </label>
            <small className="amber">{!mergeFirst ? '直接从当前 ' + project.defaultBranch + ' 派发，不包含尚未合并的初版变更。'
              : waiting ? '同一计划仍有任务执行中，请稍后合并。' : '合并后会清理初版 Worktree 和任务分支。派发失败时可在此重试。'}</small>
          </>)}
        </div>
        {!inPlace && <Field label="任务标题"><input name="title" required defaultValue={draft.title}/></Field>}
        <div className="pair">
          <ProviderSelect value={providerId} change={id => {
            setProvider(id);
            if (autoReviewProviderId === id) setReviewer(undefined);
          }}/>
          <AutoReviewSelect value={autoReviewProviderId} change={setReviewer} exclude={providerId}/>
        </div>
        <AutomationFields value={automation} change={setAutomation} defaults={inPlace ? task : project}/>
        {invalid && <small className="amber">请选择符合项目数据策略的可用 Provider。</small>}
        {!inPlace && <>
          <Field label="写入范围 · 每行一个相对路径">
            <textarea name="scope" className="mono" rows={3} value={scope ?? (fallback.data ?? task.writeScope).join('\n')}
              readOnly={fallback.loading} placeholder={fallback.loading ? '正在读取变更文件…' : 'src/auth'}
              onChange={e => setScope(e.target.value)}/>
          </Field>
          {cleaned && !task.writeScope.length && <small className="amber">原工作树已清理，请核对新任务的写入范围。</small>}
          <Notice error={fallback.error} retry={fallback.reload}/>
        </>}
        <Field label={inPlace ? '发回原任务的修改指令' : '任务指令'}><textarea name="prompt" required rows={8} defaultValue={draft.prompt}/></Field>
        <Notice error={error}/>
        {stale && <small className="amber">任务已更新，请关闭并重新打开修复窗口。</small>}
        <button className="primary" disabled={busy || disabled}>
          {busy ? <Loading text="处理中…"/> : <><Wrench/>{inPlace ? '确认原地修复' : shouldMerge ? '确认合并并派发修复' : '确认派发修复'}</>}
        </button>
      </fieldset>
    </form>
  </Modal>;
}
