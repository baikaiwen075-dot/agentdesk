import { useEffect, useState } from 'react';
import { ChevronDown, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useDesk } from '../lib/desk';
import { pendingCount } from '../lib/state';
import { Brand, ConnectionStatus, type Navigation, Utilities, views } from './Header';

const groups = [...new Set(views.slice(1).map(item => item.group))];
const compact = '(max-width: 1180px)';

export function Sidebar({ view, navigate, ...utilities }: Navigation & { navigate: (index: number) => void }) {
  const { state, tasks, schedules } = useDesk();
  const [rail, collapse] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(compact).matches);
  const [folded, fold] = useState<string[]>([]);
  const pending = pendingCount(state);
  const reviews = tasks.filter(t => t.status === 'reviewing').length;
  const enabled = schedules.data?.filter(s => s.enabled).length ?? 0;
  const current = views[view]!.group;
  useEffect(() => {
    const query = window.matchMedia(compact);
    const resize = () => collapse(query.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  useEffect(() => { fold(prev => prev.filter(group => group !== current)); }, [current, view, utilities.preview]);

  function item({ label, Icon, title }: typeof views[number], index: number) {
    const count = index === 1 ? pending : index === 3 ? reviews : index === 4 ? enabled : 0;
    const badge = index === 4 ? count + ' 启用' : count > 99 ? '99+' : String(count);
    const tone = index === 1 ? 'amber' : index === 4 ? 'emerald' : 'violet';
    const selected = !utilities.preview && view === index;
    return <button key={label} className="nav-item" title={rail ? label + (count ? ' · ' + badge : '') : title}
      aria-label={label} aria-pressed={selected} aria-current={selected ? 'page' : undefined} onClick={() => navigate(index)}>
      <Icon/><span className="nav-label">{label}</span>
      {count > 0 && <span className={'count ' + tone}>{badge}</span>}
    </button>;
  }

  return <aside className="sidebar" data-collapsed={rail}>
    <div className="sidebar-brand row">
      <Brand/>
      <button className="icon" aria-expanded={!rail} aria-label={rail ? '展开侧栏' : '收起侧栏'}
        title={rail ? '展开侧栏' : '收起侧栏'} onClick={() => collapse(!rail)}>
        {rail ? <PanelLeftOpen/> : <PanelLeftClose/>}
      </button>
    </div>
    <nav aria-label="主导航">
      {item(views[0]!, 0)}
      {groups.map(group => {
        const expanded = rail || !folded.includes(group);
        return <div className="nav-group" key={group}>
          <button className="nav-group-toggle" aria-expanded={expanded}
            onClick={() => fold(expanded ? [...folded, group] : folded.filter(name => name !== group))}>
            {group}<ChevronDown/>
          </button>
          {expanded && views.map((entry, index) => entry.group === group && item(entry, index))}
        </div>;
      })}
    </nav>
    <div className="sidebar-status">
      <div className="row"><ConnectionStatus/><code>v0.6.0</code></div>
      <div className="row"><Utilities {...utilities} compact={rail}/></div>
    </div>
  </aside>;
}
