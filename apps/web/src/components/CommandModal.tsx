import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, BrainCircuit, FileText, FolderGit2, FolderPlus, ListTodo, Moon, Plus, Search, type LucideIcon } from 'lucide-react';
import type { Task } from '../lib/api';
import { useAction, useDebouncedQuery, useDesk, useResource } from '../lib/desk';
import { memoryView, views } from './Header';
import { Loading, Modal, Notice } from './ui';

export function commandShortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'isComposing'>) {
  return !event.isComposing && !event.altKey && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
}

interface Command {
  label: string;
  group: string;
  Icon: LucideIcon;
  execute: () => void;
  detail?: string;
  keywords?: string;
}

export interface MemoryTarget { id: string; query: string; projectId?: string }

export function CommandModal({ navigate, openTask, dispatchTask, register, toggleTheme, close }: {
  navigate: (index: number, target?: MemoryTarget) => void; openTask: (task: Task) => void;
  dispatchTask: () => void; register: () => void; toggleTheme: () => void; close: () => void;
}) {
  const { state, dispatch, api, briefings, notify, project } = useDesk();
  const { busy, error, run } = useAction();
  const [query, search] = useState('');
  const q = useDebouncedQuery(query, 180);
  const projectId = project?.id;
  const key = q.length >= 2 && q === query.trim() ? JSON.stringify([projectId, q]) : '';
  const memories = useResource(key, () => api.memories({ q, projectId, globalOnly: !projectId || undefined, limit: 5 }));
  const [index, highlight] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const projects = new Map(state.projects.map(p => [p.id, p.name]));
  const commands: Command[] = [
    { group: '操作', label: '快速派单', Icon: Plus, execute: dispatchTask },
    { group: '操作', label: '新建 / 查看长期记忆', Icon: BrainCircuit, execute: () => { navigate(memoryView); close(); } },
    { group: '操作', label: '生成今日简报', Icon: FileText, execute: () => run(async () => {
      await api.generateBriefing();
      briefings.reload();
      notify('已生成最近 24 小时简报');
      close();
    }) },
    { group: '操作', label: '注册项目', Icon: FolderPlus, execute: register },
    { group: '操作', label: '切换主题', Icon: Moon, execute: () => { toggleTheme(); close(); } },
    ...views.map(({ label, Icon, title, group }, i) => ({
      group: '视图', label, Icon, keywords: title, detail: group, execute: () => { navigate(i); close(); },
    })),
    ...state.projects.map(p => ({
      group: '项目', label: p.name, Icon: FolderGit2, detail: p.id,
      execute: () => { dispatch({ type: 'project', id: p.id }); close(); },
    })),
    ...state.tasks.map(task => ({
      group: '任务', label: task.title, Icon: ListTodo, keywords: task.id,
      detail: [projects.get(task.projectId), task.providerId].filter(Boolean).join(' · '),
      execute: () => { openTask(task); close(); },
    })),
  ];
  const term = query.trim().toLowerCase();
  const results = commands.filter(c => [c.label, c.detail, c.keywords, c.group].join(' ').toLowerCase().includes(term));
  for (const hit of memories.data ?? []) {
    results.push({
      group: '记忆', label: hit.title, Icon: BrainCircuit, detail: hit.projectId ? project?.name : '全局共享',
      execute: () => { navigate(memoryView, { id: hit.id, query: q, projectId }); close(); },
    });
  }
  const cursor = Math.min(index, results.length - 1);
  const current = results[cursor];
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [cursor, term]);

  return <Modal title="快捷命令" close={close} busy={busy}>
    <div className="commands">
      <label className="command-input row"><Search/>
        <input ref={input} type="search" aria-label="搜索功能或任务" placeholder="搜索功能、项目、任务或记忆…"
          readOnly={busy} value={query} onChange={e => { search(e.target.value); highlight(0); }}
          onKeyDown={e => {
            if (busy || e.nativeEvent.isComposing || !results.length) return;
            if (e.key === 'Enter') current?.execute();
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              highlight((cursor + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
            }
          }}/>
        <kbd>Esc</kbd>
      </label>
      <span className="sr-only" role="status">
        {current ? [current.group, current.label, current.detail, (cursor + 1) + ' / ' + results.length].join(' ') : '没有匹配结果'}
      </span>
      <Notice error={error}/>
      <Notice error={memories.error} retry={memories.reload}/>
      {busy && <Loading text="正在生成简报"/>}
      <div className="command-results scroll">
        {!results.length && !memories.loading && <p className="empty">没有匹配的功能、项目、任务或记忆</p>}
        {results.map(({ group, Icon, label, detail, execute }, i) =>
          <button key={i} disabled={busy} ref={i === cursor ? selected : undefined} data-current={i === cursor}
            onFocus={() => highlight(i)} onClick={execute}>
            <Icon/><span className="truncate">{label}</span><small className="truncate ml-auto">{detail}</small>
            <small>{group}</small><ArrowUpRight/>
          </button>)}
        {memories.loading && <Loading text="正在搜索记忆"/>}
      </div>
    </div>
  </Modal>;
}
