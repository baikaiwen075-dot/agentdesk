import { useMemo, useState } from 'react';
import { FileCode2, Files, GitCompareArrows, RefreshCw, WrapText } from 'lucide-react';
import type { Task } from '../lib/api';
import { useDesk, useResource } from '../lib/desk';
import { active, parseDiff } from '../lib/state';
import { Empty, Loading, Notice } from './ui';

export function Patch({ patch, snippet = false, wrap = false }: { patch: string; snippet?: boolean; wrap?: boolean }) {
  const lines = useMemo(() => parseDiff(patch), [patch]);
  const [limit, setLimit] = useState(snippet ? 14 : 1500);
  return <div className={wrap ? 'patch mono wrap' : 'patch mono'}>
    {lines.slice(0, limit).map((line, i) => <div className={'diff-line ' + line.kind} key={i}>
      {!snippet && <><span>{line.old}</span><span>{line.next}</span></>}{line.text}
    </div>)}
    {lines.length > limit && <button onClick={() => setLimit(limit + 1500)}>继续显示 · 剩余 {lines.length - limit} 行</button>}
  </div>;
}

export function useTaskDiff(task?: Task) {
  const { api, revision } = useDesk();
  const id = task?.worktreePath && (task.nodeId === 'oci-phoenix' || task.canOpenTerminal !== false) ? task.id : '';
  const polling = task && active(task);
  const key = id && JSON.stringify([id, task?.worktreePath, polling ? 'active' : task?.updatedAt]);
  return useResource(key, () => api.diff(id), revision, polling ? 4000 : 0);
}

export function DiffViewer({ task, resource, mobile = false }: {
  task: Task; resource?: ReturnType<typeof useTaskDiff>; mobile?: boolean;
}) {
  const [file, select] = useState('');
  const [wrap, setWrap] = useState(mobile);
  const local = useTaskDiff(resource ? undefined : task);
  const { data, error, loading, reload } = resource ?? local;
  const index = data?.files.findIndex(f => f.path === file) ?? -1;
  const patch = data?.patch ?? '';
  const selected = useMemo(() => index < 0 ? patch : patch.split(/(?=^diff --git )/m)[index] ?? patch, [patch, index]);
  if (!task.worktreePath || (task.nodeId !== 'oci-phoenix' && task.canOpenTerminal === false)) return <Empty icon={GitCompareArrows} title="暂无 Worktree"/>;
  return <div className="diff-view">
    <div className="diff-toolbar row px-4 py-2 border-b">
      <Files/>{data ? data.files.length + ' 个文件' : 'Worktree Diff'}
      <div className="grow"/>
      {loading && <Loading text={mobile ? '' : undefined}/>}
      {mobile && <button type="button" className="wrap-toggle" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
        <WrapText/>自动换行
      </button>}
      <button type="button" className="icon" disabled={loading} aria-label="刷新 Diff" onClick={reload}><RefreshCw/></button>
    </div>
    <Notice error={error} retry={reload}/>
    {data && (data.isClean ? <Empty icon={GitCompareArrows} title="工作区没有改动"/> :
      <>
        <div className="file-list">
          <button aria-pressed={index < 0} onClick={() => select('')}>全部变更</button>
          {data.files.map(f => <button key={f.path} aria-pressed={file === f.path} onClick={() => select(f.path)} title={f.path}>
            <FileCode2/><code className="truncate">{f.path}</code>
            <span className="ml-auto emerald">+{f.additions}</span><span className="rose">−{f.deletions}</span>
          </button>)}
        </div>
        <Patch key={file} patch={selected} wrap={wrap}/>
      </>)}
  </div>;
}
