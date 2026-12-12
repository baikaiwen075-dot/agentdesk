import { useState } from 'react';
import { FileSearch, GitMerge, GitPullRequest, ScanEye, Wrench } from 'lucide-react';
import type { Project } from '@agentdesk/shared';
import { DiffViewer, useTaskDiff } from '../components/DiffViewer';
import { TaskQueue } from '../components/TaskQueue';
import { RaceComparePanel } from '../components/RaceComparePanel';
import { TaskBadges } from '../components/TaskBadges';
import { AutomationFields, AutoReviewSelect, paths, PrivacyHint, ProviderSelect } from '../components/TaskFields';
import { Empty, Field, Loading, Modal, Notice } from '../components/ui';
import type { AutomationOptions, MergeOptions, Task } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { dispatchReviewFix, reviewFixDraft, reviewFixScope, reviseFromReview } from '../lib/reviewFix';
import { active, blocked, reviewSelection, statusText } from '../lib/state';

export function ReviewFixModal({ task, project, close, done }: {
  task: Task; project: Project; close: () => void; done: () => void;
}) {
  const { api, state, tasks, dispatch, refresh, notify } = useDesk();
  const { busy, run, error, mounted } = useAction();
  const [draft] = useState(() => reviewFixDraft(task, project, state.providers));
  const [providerId, setProvider] = useState(draft.providerId);
  const [autoReviewProviderId, setReviewer] = useState<string | null | undefined>(draft.autoReviewProviderId);
  const [automation, setAutomation] = useState<AutomationOptions>({});
  const [mode, setMode] = useState<'revise' | 'new_task'>(task.canPrompt ? 'revise' : 'new_task');
  const racing = !!task.raceId && tasks.some(t => t.id !== task.id && t.raceId === task.raceId);
  const [mergeFirst, setMergeFirst] = useState(!racing);
  const [merged, setMerged] = useState(false);
  const [scope, setScope] = useState<string>();
  const fallback = useResource(mode === 'new_task' && !task.writeScope.length ? task.id : '', () => reviewFixScope(api, task));
  const current = tasks.find(t => t.id === task.id);
  const completed = merged || !!current?.mergedTargetCommit;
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
              <span><b>在原任务 / 当前 Worktree 原地修复（推荐）</b></span>
            </label>
            <small className="emerald">不提前合并半成品到 <code>{project.defaultBranch}</code>，直接复用当前分支与 Worktree 修改，改完自动更新 Diff 并可自动复审。</small>
            <label className="row mt-1">
              <input className="shrink-0" type="radio" name="fixMode" checked={mode === 'new_task'}
                onChange={() => setMode('new_task')}/>
              <span>{racing ? '从主分支另起新任务修复' : '合并初版后另起新任务修复'}</span>
            </label>
          </div>}
          {!inPlace && (completed ? <p className="emerald">初版已合并，可直接派发修复任务。</p>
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

function ReviewPanel({ task, fix, racing }: { task: Task; fix: () => void; racing: boolean }) {
  const { api, project, state, tasks, refresh, notify } = useDesk();
  const { busy, run, error } = useAction();
  const [choice, select] = useState<string>();
  const eligible = state.providers.filter(p => p.id !== task.providerId && !blocked(project, p));
  const providerId = eligible.find(p => p.id === choice)?.id ?? eligible[0]?.id ?? '';
  const [strategy, setStrategy] = useState<MergeOptions['strategy']>('squash');
  const [message, setMessage] = useState(task.title);
  const [cleanup, setCleanup] = useState(false);
  const waiting = !!task.planId && tasks.some(t => t.planId === task.planId && active(t));
  const processing = !task.planId && task.canPrompt === false;
  return <aside className="scroll side-stack">
    <section className="panel">
      <div className="panel-head"><h2><FileSearch/>交叉审阅</h2><small>只读</small></div>
      <div className="stack p-4">
        <TaskBadges task={task}/>
        {task.status === 'reviewing' ? <>
          <ProviderSelect value={providerId} label="审阅 Provider" change={select} exclude={task.providerId}/>
          <PrivacyHint/>
          {!providerId && <small>需要一个与执行方不同且符合数据策略的 Provider。</small>}
          <button disabled={busy || !providerId || processing || state.health?.ok === false} onClick={() => run(async () => {
            await api.review(task.id, providerId);
            await refresh();
            notify('交叉审阅已完成');
          })}><ScanEye/>{task.reviewSummary ? '重新审阅' : '开始交叉审阅'}</button>
        </> : <p className="muted">当前方案{statusText[task.status]}，可切换查看其他参赛方案。</p>}
        {task.reviewSummary && <>
          <pre className="code-box">{task.reviewSummary}</pre>
          {task.status === 'reviewing' && <button disabled={busy || processing} onClick={fix}>
            <Wrench/>{task.canPrompt ? '一键发回原任务原地修复' : '按审阅意见一键派发修复'}</button>}
        </>}
      </div>
    </section>
    {!racing && <section className="panel">
      <div className="panel-head"><h2><GitMerge/>合并变更</h2><code>→ {project?.defaultBranch}</code></div>
      <form className="stack p-4" onSubmit={e => {
        e.preventDefault();
        if (busy || waiting || processing) return;
        if (!confirm('确认合并「' + task.title + '」至 ' + project?.defaultBranch + '？' +
          (cleanup ? '合并后将删除 Worktree 和任务分支。' : ''))) return;
        void run(async () => {
          try {
            const result = await api.merge(task.id, { strategy, commitMessage: message.trim() || undefined, cleanup });
            notify('已合并 · ' + result.commit.slice(0, 10));
          } catch (e) {
            notify('请检查合并与清理结果，并查看任务诊断');
            throw e;
          } finally { await refresh(); }
        });
      }}>
        <Field label="合并策略"><select value={strategy} onChange={e => setStrategy(e.target.value as MergeOptions['strategy'])}>
          <option value="squash">压缩提交 · squash</option><option value="merge">保留提交 · merge</option>
        </select></Field>
        <Field label="提交信息"><textarea rows={3} value={message} onChange={e => setMessage(e.target.value)}/></Field>
        <label className="row"><input type="checkbox" checked={cleanup} onChange={e => setCleanup(e.target.checked)}/>
          清理 Worktree 与任务分支</label>
        {waiting && <small className="amber">同一计划仍有任务执行中，请稍后合并。</small>}
        <button className="primary" disabled={busy || waiting || processing}><GitMerge/>合并到 {project?.defaultBranch}</button>
      </form>
    </section>}
    {busy && <Loading text="处理中，请稍候…"/>}
    <Notice error={error}/>
  </aside>;
}

export function ReviewMergeView({ done }: { done?: () => void }) {
  const { task, tasks, project } = useDesk();
  // The selected review disappears as soon as the merge is broadcast. Keep the form alive for dispatch and retry.
  const [fixing, setFixing] = useState<Task>();
  const { selected, contestants } = reviewSelection(tasks, task);
  const racing = contestants.length > 1;
  const diff = useTaskDiff(selected);
  return <div className={'workbench review' + (racing ? ' racing' : '')}>
    <TaskQueue review/>
    {selected ? <>
      {racing && <RaceComparePanel key={selected.raceId} selected={selected} tasks={contestants} selectedDiff={diff}/>}
      <section className="panel flex flex-col min-h-0">
        <div className="panel-head"><h2 className="min-w-0"><GitPullRequest/><span className="truncate">{selected.title}</span></h2>
          <code>{selected.providerId}</code></div>
        {selected.canOpenTerminal === false && selected.mergedTargetCommit
          ? <Empty icon={GitMerge} title="已合并并清理 Worktree">{selected.mergedTargetCommit}</Empty>
          : <DiffViewer key={selected.id} task={selected} resource={diff}/>}
      </section>
      <ReviewPanel key={selected.id} task={selected} racing={racing} fix={() => setFixing(selected)}/>
    </> : <section className="panel col-span-2">
      <Empty icon={GitPullRequest} title="没有等待合并的改动">执行结束且包含变更的任务会出现在这里。</Empty>
    </section>}
    {fixing && project && <ReviewFixModal task={fixing} project={project} close={() => setFixing(undefined)}
      done={() => { setFixing(undefined); done?.(); }}/>}
  </div>;
}
