import { useState } from 'react';
import { ChevronRight, Inbox, Layers3, ListFilter, Search } from 'lucide-react';
import type { Task } from '../lib/api';
import { useDesk } from '../lib/desk';
import { groupTasks, reviewSelection } from '../lib/state';
import { TaskBadges } from './TaskBadges';
import { Empty, Notice, Status } from './ui';

export function TaskQueue({ review = false, open }: { review?: boolean; open?: (task: Task, inspectReview?: boolean) => void }) {
  const { tasks, task, dispatch, state, loading, errors, refresh } = useDesk();
  const syncError = errors.tasks;
  const [query, search] = useState('');
  const [filtering, filter] = useState(false);
  const items = review ? tasks.filter(t => t.status === 'reviewing') : tasks;
  const filtered = items.filter(t => [t.title, t.providerId, t.id].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const selected = review ? reviewSelection(tasks, task).selected : task;
  function row(t: Task) {
    function select(inspectReview = false) {
      dispatch({ type: 'task', id: t.id });
      open?.(t, inspectReview);
    }
    return <div className="task-row" key={t.id}>
      <button type="button" className="task-select" aria-pressed={selected?.id === t.id} onClick={() => select()}>
        <span className="row w-full"><strong className="truncate" title={t.title}>{t.title}</strong><ChevronRight className="ml-auto"/></span>
        <span className="row w-full"><code className="truncate">{t.providerId ?? '—'}</code>
          <span className="ml-auto"/><Status status={t.status}/></span>
      </button>
      <TaskBadges task={t} compact onInspectReview={open && (() => select(true))}/>
    </div>;
  }
  return <section className="panel queue flex flex-col min-h-0">
    <div className="panel-head">
      <h2><Layers3/>{review ? '待审阅任务' : '任务队列'}<span className="count">{items.length}</span></h2>
      <button className="icon" aria-pressed={filtering} aria-label="筛选任务" onClick={() => {
        filter(!filtering);
        search('');
      }}><ListFilter/></button>
    </div>
    {filtering && <div className="row px-3 pt-3"><Search/><input autoFocus aria-label="搜索任务" placeholder="标题、Provider 或 ID" value={query}
      onChange={e => search(e.target.value)}/></div>}
    <div className="scroll grow">
      <Notice error={syncError} retry={refresh}/>
      {!filtered.length ? <Empty icon={Inbox} title={loading ? '同步任务中…' : syncError ? '无法同步任务' :
        query ? '没有匹配的任务' : review ? '暂无待审阅任务' : '队列为空'}>
        <span>{query ? '请更换关键词' : review ? '有改动的任务会在此等待审阅' :
          state.projects.length ? '派发任务后可在此跟踪' : '注册项目后即可派发任务'}</span>
      </Empty> : review ? filtered.map(row) : groupTasks(filtered).map(group => group.tasks.length > 0 &&
        <details key={group.title} open><summary className={'group-title ' + group.tone}>
          <i className="dot"/>{group.title} <span className="ml-auto">{group.tasks.length}</span>
        </summary>{group.tasks.map(row)}</details>)}
    </div>
  </section>;
}
