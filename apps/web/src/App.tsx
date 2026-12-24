import { lazy, Suspense, useEffect, useState } from 'react';
import type { DepartmentId } from '@agentdesk/shared';
import { CheckCheck } from 'lucide-react';
import { DeskContext, useDeskModel } from './lib/desk';
import { readToken, storeToken } from './lib/auth';
import { pendingCount } from './lib/state';
import { useTheme } from './lib/theme';
import { commandShortcut } from './lib/shortcuts';
import type { MemoryTarget } from './components/CommandModal';
import { Sidebar } from './components/Sidebar';
import { Header, memoryView, SettingsModal, type ThemeControls, views } from './components/Header';
import { Loading, Notice } from './components/ui';
import { CockpitView, type CockpitProps } from './views/CockpitView';
import { MobileShell } from './views/MobileShell';

const ProjectModal = lazy(() => import('./components/ProjectModal').then(m => ({ default: m.ProjectModal })));
const QuickTaskModal = lazy(() => import('./components/QuickTaskModal').then(m => ({ default: m.QuickTaskModal })));
const AutomationBriefingView = lazy(() => import('./views/AutomationBriefingView').then(m => ({ default: m.AutomationBriefingView })));
const MissionControlView = lazy(() => import('./views/MissionControlView').then(m => ({ default: m.MissionControlView })));
const PlanStudioView = lazy(() => import('./views/PlanStudioView').then(m => ({ default: m.PlanStudioView })));
const ReviewMergeView = lazy(() => import('./views/ReviewMergeView').then(m => ({ default: m.ReviewMergeView })));
const AssetHubView = lazy(() => import('./views/AssetHubView').then(m => ({ default: m.AssetHubView })));
const MemoryVaultView = lazy(() => import('./views/MemoryVaultView').then(m => ({ default: m.MemoryVaultView })));
const TelemetryNodesView = lazy(() => import('./views/TelemetryNodesView').then(m => ({ default: m.TelemetryNodesView })));
const CommandModal = lazy(() => import('./components/CommandModal').then(m => ({ default: m.CommandModal })));

const media = '(max-width: 767.98px)';

function Workspace({ mobile, token, save, ...theme }: ThemeControls & { mobile: boolean; token: string; save: (value: string) => void }) {
  const desk = useDeskModel(token);
  const { state, project, syncError, wsError, reconnect, toast } = desk;
  const [preview, setPreview] = useState(false);
  const [view, setView] = useState(0);
  const [target, setTarget] = useState<MemoryTarget & { visit: number }>();
  const memory = target?.projectId === project?.id ? target : undefined;
  const [modal, show] = useState<'settings' | 'project' | 'quick' | 'command'>();
  const [department, setDepartment] = useState<DepartmentId>();
  const register = () => { setDepartment(undefined); show('project'); };
  const createWorkspace = (id?: DepartmentId) => { setDepartment(id); show('project'); };
  const settings = () => show('settings');
  const close = () => show(undefined);
  const dispatchTask = () => project ? show('quick') : register();
  const navigate = (index: number, target?: MemoryTarget) => {
    setPreview(false);
    setView(index);
    // Reopening the same result must also clear any filters added since the last jump.
    setTarget(prev => target && { ...target, visit: (prev?.visit ?? 0) + 1 });
  };
  const done = () => { close(); navigate(1); };
  const navigation = { view, settings, preview, toggle: () => setPreview(!preview) };
  const open: CockpitProps['open'] = (tab, task, requestId) => {
    if (task) {
      desk.dispatch({ type: 'project', id: task.projectId });
      desk.dispatch({ type: 'task', id: task.id });
    }
    navigate(tab === 'automation' ? 4 : tab === 'review' ? 3 : 1);
    if (requestId) requestAnimationFrame(() => document.getElementById('approval-' + requestId)?.scrollIntoView({ block: 'center' }));
  };
  const pending = pendingCount(state);
  useEffect(() => {
    if (mobile || modal) return;
    function shortcut(event: KeyboardEvent) {
      if (!commandShortcut(event) || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      show('command');
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [mobile, modal]);
  useEffect(() => {
    document.title = (pending ? '(' + pending + ') ' : '') + 'AgentDesk · ' +
      (mobile || preview ? '移动工作区' : views[view]?.label);
  }, [pending, mobile, preview, view]);
  return <DeskContext.Provider value={desk}>
    <div className="app" data-theme={theme.theme}>
      {!mobile && <Sidebar {...navigation} navigate={navigate}/>}
      <div className="workspace">
        {!mobile && <Header {...navigation} {...theme} {...{ register, dispatchTask }} search={() => show('command')}/>}
        <Notice error={syncError || wsError} retry={reconnect}/>
        <Notice error={[desk.errors.projects, desk.errors.providers, desk.errors.nodes].filter(Boolean).join(' · ')} retry={desk.refresh}/>
        {mobile || preview ? <div className={!mobile ? 'preview' : 'mobile-frame'}>
          <MobileShell createWorkspace={createWorkspace} {...{ register, settings }} {...theme}/>
        </div> : <main className="desktop-main" key={view + '/' + (project?.id ?? '')}>
          <Suspense fallback={<Loading/>}>
            {view === 0 && <CockpitView open={open} register={createWorkspace}/>}
            {view === 1 && <MissionControlView {...{ register, dispatchTask }} plan={() => setView(2)} review={() => setView(3)}/>}
            {view === 2 && <PlanStudioView register={register} done={done}/>}
            {view === 3 && <ReviewMergeView done={done}/>}
            {view === 4 && <AutomationBriefingView/>}
            {view === 5 && <AssetHubView register={createWorkspace}/>}
            {view === memoryView && <MemoryVaultView key={memory?.visit} initialQuery={memory?.query} selectedId={memory?.id}/>}
            {view === 7 && <TelemetryNodesView/>}
          </Suspense>
        </main>}
      </div>
      <Suspense fallback={<Loading/>}>
        {modal === 'command' && !mobile && <CommandModal {...{ navigate, register, dispatchTask, close }}
          toggleTheme={theme.toggleTheme} openTask={task => open('tasks', task)}/>}

        {modal === 'project' && <ProjectModal key={project?.id} close={close} initialDepartment={department}/>}
        {modal === 'quick' && <QuickTaskModal close={close} done={done}/>}
      </Suspense>
      {modal === 'settings' && <SettingsModal {...{ token, save, close }}/>}
      {toast && <div className="toast row" role="status"><CheckCheck/>{toast}</div>}
    </div>
  </DeskContext.Provider>;
}

export function App({ initialMobile }: { initialMobile?: boolean }) {
  const [mobile, setMobile] = useState(() => initialMobile ?? (typeof window !== 'undefined' && !!window.matchMedia?.(media).matches));
  const { theme, toggleTheme, saved } = useTheme();
  const [token, setToken] = useState(readToken);
  const [persisted, setPersisted] = useState(true);
  useEffect(() => {
    const query = window.matchMedia(media);
    const resize = () => setMobile(query.matches);
    const hash = () => setToken(readToken());
    query.addEventListener('change', resize);
    window.addEventListener('hashchange', hash);
    return () => {
      query.removeEventListener('change', resize);
      window.removeEventListener('hashchange', hash);
    };
  }, []);
  return <>
    {(!persisted || !saved) && <div className="notice">本地存储不可用，本次设置仅在当前页面生效。</div>}
    <Workspace key={token} {...{ mobile, token, theme, toggleTheme }} save={value => {
      setPersisted(storeToken(value));
      setToken(value);
    }}/>
  </>;
}

export default App;
