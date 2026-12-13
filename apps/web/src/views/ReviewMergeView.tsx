import { useState } from 'react';
import { FileSearch, GitMerge, GitPullRequest, ScanEye, Wrench } from 'lucide-react';
import { ReviewFixModal } from '../components/ReviewFixModal';
import { ReviewTranslation } from '../components/ReviewTranslation';
import { DiffViewer, useTaskDiff } from '../components/DiffViewer';
import { TaskQueue } from '../components/TaskQueue';
import { RaceComparePanel } from '../components/RaceComparePanel';
import { TaskBadges } from '../components/TaskBadges';
import { PrivacyHint, ProviderSelect } from '../components/TaskFields';
import { Empty, Field, Loading, Notice } from '../components/ui';
import type { MergeOptions, Task } from '../lib/api';
import { useAction, useDesk } from '../lib/desk';
import { active, blocked, reviewSelection, statusText } from '../lib/state';

function ReviewPanel({ task, fix, racing }: { task: Task; fix: () => void; racing: boolean }) {
  const { api, project, state, tasks, refresh, notify } = useDesk();
  const action = useAction();
  const { busy, run, error } = action;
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
          <ReviewTranslation task={task} action={action}/>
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
