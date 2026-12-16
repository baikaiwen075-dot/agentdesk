import { useState } from 'react';
import { GitCompareArrows, GitMerge, Trash2 } from 'lucide-react';
import type { CostSummary } from '@agentdesk/shared';
import type { MergeOptions, Task } from '../lib/api';
import { useAction, useDesk, useResource } from '../lib/desk';
import { active, tokens } from '../lib/state';
import { Patch, useTaskDiff } from './DiffViewer';
import { TaskBadges } from './TaskBadges';
import { Field, Loading, dualMoney, Notice, number, Status } from './ui';

function Contestant({ task, selected, usage, busy, adopt, remove, cleanupLosers, selectedDiff }: {
  task: Task; selected: boolean; usage?: CostSummary; busy: boolean; cleanupLosers: boolean;
  selectedDiff?: ReturnType<typeof useTaskDiff>;
  adopt?: () => void; remove?: () => void;
}) {
  const { dispatch, state, project } = useDesk();
  const folder = project?.workspaceMode === 'folder_artifacts';
  const [expanded, expand] = useState(false);
  const local = useTaskDiff(selectedDiff ? undefined : task);
  const diff = selectedDiff ?? local;
  const files = diff.data?.files;
  const provider = state.providers.find(p => p.id === task.providerId);
  const verification = !task.verifyCommand ? '未配置' : task.verificationStatus === 'passed' ? '通过'
    : task.verificationStatus === 'failed' ? '失败' : active(task) ? '待验证' : '无结果';
  return <article className="race-card" data-selected={selected}>
    <button className="race-switch" aria-pressed={selected} disabled={busy}
      onClick={() => dispatch({ type: 'task', id: task.id })}>
      <strong className="truncate">{provider?.displayName ?? task.providerId}</strong>
      <small className="mono">{task.id.slice(0, 6)}</small>
      <span className="ml-auto">{selected ? '当前方案' : '切换查看'}</span>
    </button>
    <div className="row flex-wrap">
      <Status status={task.status}/>
      <small className={task.verificationStatus === 'passed' ? 'emerald' : task.verificationStatus === 'failed' ? 'rose' : ''}>
        验证 · {verification}
      </small>
      {task.mergedTargetCommit && <span className="pill emerald">已采纳</span>}
    </div>
    <div className="row flex-wrap">
      <TaskBadges task={task} race={false}/>
      {!task.reviewSummary && <small>{task.autoReviewProviderId && task.canPrompt === false && task.status === 'reviewing'
        ? '审阅中' : '暂无审阅结论'}</small>}
    </div>
    <div className="row"><small>变更</small>
      {files ? <><span>{files.length} 个文件</span>
        <code className="emerald">+{files.reduce((n, f) => n + f.additions, 0)}</code>
        <code className="rose">−{files.reduce((n, f) => n + f.deletions, 0)}</code>
      </> : <small>{diff.loading ? '读取中…' : '—'}</small>}
      {!!diff.data?.patch && <button className="ghost ml-auto" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? '收起' : '看 Diff'}</button>}
    </div>
    <div className="row"><small>Token 总量</small>
      <code>{usage ? number(tokens(usage.apiUsage) + tokens(usage.subscriptionUsage)) : '—'}</code>
      <small className="ml-auto">费用 · RMB/USD</small><code>{usage ? dualMoney(usage.estimatedApiCostUsd) : '—'}</code>
    </div>
    {!!usage?.unpricedApiRecords && <small className="amber">{usage.unpricedApiRecords} 条 API 用量未定价</small>}
    <Notice error={diff.error} retry={diff.reload}/>
    {expanded && diff.data && <Patch patch={diff.data.patch} snippet/>}
    {adopt && <button className="primary mt-auto" disabled={busy || task.status !== 'reviewing' || task.canPrompt === false}
      onClick={adopt}><GitMerge/>{folder ? '归档采纳' : cleanupLosers ? '采纳此方案合并并清理落选方案' : '采纳此方案合并'}</button>}
    {remove && <button className="danger mt-auto" disabled={busy} onClick={remove}><Trash2/>删除落选方案</button>}
  </article>;
}

export function RaceComparePanel({ selected, tasks, selectedDiff }: {
  selected: Task; tasks: Task[]; selectedDiff?: ReturnType<typeof useTaskDiff>;
}) {
  const { api, revision, project, notify, refresh, dispatch } = useDesk();
  const { run, busy, error } = useAction();
  const folder = project?.workspaceMode === 'folder_artifacts';
  const [cleanupLosers, setCleanupLosers] = useState(true);
  const [cleanup, setCleanup] = useState(false);
  const [strategy, setStrategy] = useState<MergeOptions['strategy']>('squash');
  const [message, setMessage] = useState('');
  const raceId = selected.raceId;
  // One project summary per interval, with a final refresh when the last job settles.
  const running = tasks.some(t => active(t) || (t.status === 'reviewing' && t.canPrompt === false && t.canOpenTerminal));
  const costs = useResource(tasks.length > 1 ? raceId ?? '' : '', () => api.summary({ projectId: selected.projectId }),
    revision, running ? 5000 : 0);
  if (!raceId || tasks.length < 2) return null;
  const winner = tasks.find(t => t.mergedTargetCommit);
  function adopt(task: Task) {
    const warning = cleanupLosers ? '将取消其他执行并清理落选工作区和任务记录。' : '将取消其他执行并保留落选方案。';
    if (!confirm('确认采纳 ' + task.providerId + '（' + task.id.slice(0, 6) + '）' + (folder ? '并归档产出物到项目目录' : '并合并到 ' + project?.defaultBranch) + '？' +
      warning + (cleanup ? '获选方案的 Worktree 和分支也将清理。' : ''))) return;
    void run(async () => {
      dispatch({ type: 'task', id: task.id });
      try {
        const result = await api.adoptRace(task.raceId!, {
          winnerTaskId: task.id, strategy, commitMessage: message.trim() || undefined, cleanup, cleanupLosers,
        });
        notify('已采纳 ' + task.providerId + ' · ' + (folder ? '已归档' : result.commit.slice(0, 10)) + ' · 已清理 ' + result.cleanedTaskIds.length + ' 个方案');
      } catch (cause) {
        notify('请检查采纳与清理结果，并查看任务诊断');
        throw cause;
      } finally { await refresh(); }
    });
  }
  function remove(task: Task) {
    if (!confirm('确认删除 ' + task.providerId + ' 的落选记录并丢弃其临时工作区和关联分支？')) return;
    void run(async () => {
      await api.deleteTask(task.id, true);
      await refresh();
      notify('已删除落选方案');
    });
  }
  return <section className="panel race-panel">
    <div className="panel-head flex-wrap">
      <h2><GitCompareArrows/>同场赛马对比<span className="count">{tasks.length}</span></h2>
      {busy && <Loading text="处理中…"/>}
      {!winner && <label className="row"><input type="checkbox" checked={cleanupLosers} disabled={busy}
        onChange={e => setCleanupLosers(e.target.checked)}/>{folder ? '归档后自动清理落选方案工作区与记录' : '合并后自动清理落选方案 Worktree 与记录'}</label>}
    </div>
    <Notice error={error}/>
    <Notice error={costs.error} retry={costs.reload}/>
    <div className="race-cards">
      {tasks.map(t => <Contestant key={t.id} task={t} selected={t.id === selected.id} busy={busy}
        selectedDiff={t.id === selected.id ? selectedDiff : undefined}
        usage={costs.data?.byTask[t.id]} cleanupLosers={cleanupLosers}
        adopt={!winner ? () => adopt(t) : undefined}
        remove={winner && !t.mergedTargetCommit && !active(t) ? () => remove(t) : undefined}/>)}
    </div>
    {!winner && <details className="px-4 pb-2">
      <summary>{folder ? '归档产出物到项目目录' : '合并设置 · ' + strategy + ' → ' + project?.defaultBranch}</summary>
      <div className="row flex-wrap">
        {!folder && <Field label="合并策略"><select disabled={busy} value={strategy} onChange={e => setStrategy(e.target.value as MergeOptions['strategy'])}>
          <option value="squash">压缩提交 · squash</option><option value="merge">保留提交 · merge</option>
        </select></Field>}
        <Field label={folder ? '归档备注（可选）' : '提交信息'}><input disabled={busy} value={message} placeholder={selected.title} onChange={e => setMessage(e.target.value)}/></Field>
        {!folder && <label className="row"><input type="checkbox" disabled={busy} checked={cleanup} onChange={e => setCleanup(e.target.checked)}/>
          清理获选 Worktree 与任务分支</label>}
      </div>
    </details>}
  </section>;
}
