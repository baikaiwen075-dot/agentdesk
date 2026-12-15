import { useState } from 'react';
import {
  Activity, Boxes, BrainCircuit, CalendarClock, ChevronDown, FolderGit2, Gauge, GitPullRequest, LayoutDashboard,
  Monitor, Moon, Plus, RefreshCw, Search, Settings2, Smartphone, Sun, Workflow,
} from 'lucide-react';
import { pendingReviews } from '@agentdesk/shared';
import { active } from '../lib/state';
import type { Theme } from '../lib/theme';
import { useDesk } from '../lib/desk';
import { Field, Modal, Notice } from './ui';

export function ConnectionStatus() {
  const { state, connection, syncError } = useDesk();
  const status = syncError ? 'offline' : connection;
  return <span className={'row connection ' + status} title={'WebSocket · ' + status}>
    <i className="dot"/>{status === 'online' ? state.health?.nodeId ?? '已连接' : status === 'offline' ? '重新连接中' : '连接中'}
  </span>;
}

export function ProjectPicker({ register }: { register: () => void }) {
  const { state, dispatch, project } = useDesk();
  return <div className="row picker">
    <label className="row"><FolderGit2/>
      <select value={project?.id ?? ''} aria-label="当前项目" disabled={!state.projects.length}
        onChange={e => dispatch({ type: 'project', id: e.target.value })}>
        {!project && <option value="">未选择项目</option>}
        {state.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <ChevronDown/>
    </label>
    <button className="icon" aria-label="项目管理与注册" title="项目管理与注册" onClick={register}><Plus/></button>
  </div>;
}

export const views = [
  { group: '工作空间', label: '驾驶舱', Icon: Gauge, title: 'Cockpit' },
  { group: '核心生产', label: '任务控制台', Icon: LayoutDashboard, title: 'Mission Control' },
  { group: '核心生产', label: '计划工作室', Icon: Workflow, title: 'Plan Studio' },
  { group: '核心生产', label: '审阅与合并', Icon: GitPullRequest, title: 'Review & Merge' },
  { group: '自动化调度', label: '定时与汇报', Icon: CalendarClock, title: 'Schedules & Briefings' },
  { group: '模型与资产', label: '资产中心', Icon: Boxes, title: 'Asset Hub' },
  { group: '模型与资产', label: '长期记忆库', Icon: BrainCircuit, title: 'Memory Vault' },
  { group: '运维管理', label: '用量与节点', Icon: Activity, title: 'Telemetry & Nodes' },
];
export const memoryView = views.findIndex(view => view.title === 'Memory Vault');

export function Brand() {
  return <div className="brand row"><img width="32" height="32" src="/icon.svg" alt=""/><span>AgentDesk</span></div>;
}

export interface ThemeControls {
  theme: Theme;
  toggleTheme: () => void;
}

export function ThemeButton({ theme, toggleTheme }: ThemeControls) {
  return <button className="icon" aria-label="切换主题" title={theme === 'dark' ? '星穹浅色' : '深色夜航'}
    aria-pressed={theme === 'dark'} onClick={toggleTheme}>{theme === 'dark' ? <Sun/> : <Moon/>}</button>;
}

export interface Navigation {
  view: number;
  settings: () => void;
  preview: boolean;
  toggle: () => void;
}

export function Utilities({ settings, preview, toggle, compact }: Omit<Navigation, 'view'> & { compact?: boolean }) {
  const label = preview ? '返回桌面' : '手机预览';
  return <>
    <button className={compact ? 'icon' : undefined} onClick={toggle} title={label} aria-label={label} aria-pressed={preview}>
      {preview ? <Monitor/> : <Smartphone/>}{!compact && label}
    </button>
    <button className={compact ? 'icon' : undefined} aria-label="连接设置" title="连接设置" onClick={settings}>
      <Settings2/>{!compact && '连接设置'}
    </button>
  </>;
}

export function Header({ register, search, dispatchTask, view, theme, toggleTheme, ...utilities }: Navigation & ThemeControls & {
  register: () => void; search: () => void; dispatchTask: () => void;
}) {
  const { state, project, refresh } = useDesk();
  const { group, label, Icon } = views[view]!;
  const node = state.nodes.find(n => n.id === state.health?.nodeId);
  const pending = state.pending.length + pendingReviews(state.tasks).length;
  return <header className="topbar row">
    <div className="breadcrumb row">
      <span className="icon-badge">{utilities.preview ? <Smartphone/> : <Icon/>}</span>
      <span className="crumb-group">{group}　/</span>
      <strong>{utilities.preview ? '移动工作区' : label}</strong>
      <span className="os-tag">{node?.os === 'win32' ? 'Windows' : node?.os ?? 'OS'}</span>
    </div>
    <ProjectPicker register={register}/>
    <span className="live-summary row ml-auto">
      <Activity/>{state.tasks.filter(active).length} 运行中 · {pending} 待决策
    </span>
    <button className="search-trigger" aria-keyshortcuts="Control+k Meta+k" aria-label="搜索功能或任务" onClick={search}>
      <Search/><span className="truncate">搜索任务或记忆…</span><kbd>Ctrl+K</kbd>
    </button>
    <div className="tools row">
      <button className="icon" aria-label="刷新" title="刷新" onClick={refresh}><RefreshCw/></button>
      <ThemeButton {...{ theme, toggleTheme }}/>
      <Utilities {...utilities} compact/>
    </div>
    <button className="primary" title={project ? '快速派单' : '请先注册项目'} onClick={dispatchTask}><Plus/>快速派单</button>
  </header>;
}

export function SettingsModal({ token, save, close }: { token: string; save: (value: string) => void; close: () => void }) {
  const [value, setValue] = useState(token);
  const { state, refresh, syncError } = useDesk();
  return <Modal title="连接设置" close={close}>
    <form className="stack" onSubmit={e => { e.preventDefault(); save(value.trim()); close(); }}>
      <div className="row"><ConnectionStatus/><code>v{state.health?.version ?? '—'}</code>
        <button className="icon ml-auto" type="button" aria-label="刷新连接状态" onClick={refresh}><RefreshCw/></button>
      </div>
      <Notice error={syncError}/>
      <Field label="Relay 访问令牌"><input type="password" autoComplete="off" value={value} placeholder="本地连接请留空"
        onChange={e => setValue(e.target.value)}/></Field>
      <small>远程访问请使用 HTTPS。令牌会保存在本机浏览器中，用于同源 REST 和 WebSocket 认证。清空后保存即可移除。</small>
      <button className="primary">保存连接设置</button>
    </form>
  </Modal>;
}
