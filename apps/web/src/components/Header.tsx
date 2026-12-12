import { useState } from 'react';
import { ChevronDown, FolderGit2, Monitor, Plus, RefreshCw, Settings2, Smartphone } from 'lucide-react';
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

export function Brand() {
  return <div className="brand row"><img width="31" height="31" src="/icon.svg" alt=""/>AgentDesk</div>;
}

export function Header({ register, settings, preview, toggle }: {
  register: () => void; settings: () => void; preview: boolean; toggle: () => void;
}) {
  return <header className="topbar row">
    <Brand/><div className="divider"/><ProjectPicker register={register}/>
    <div className="grow"/><ConnectionStatus/><div className="divider"/>
    <button className="phone" onClick={toggle} aria-pressed={preview}>
      {preview ? <><Monitor/>返回桌面</> : <><Smartphone/>手机预览</>}
    </button>
    <button className="icon" aria-label="连接设置" title="连接设置" onClick={settings}><Settings2/></button>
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
