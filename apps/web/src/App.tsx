import { useEffect, useState } from 'react';
import { Activity, Boxes, CalendarClock, CheckCheck, Gauge, GitPullRequest, LayoutDashboard, Plus, Workflow } from 'lucide-react';
import { DeskContext, useDeskModel } from './lib/desk';
import { readToken, storeToken } from './lib/auth';
import { pendingCount } from './lib/state';
import { Header, SettingsModal } from './components/Header';
import { ProjectModal } from './components/ProjectModal';
import { QuickTaskModal } from './components/QuickTaskModal';
import { Notice } from './components/ui';
import { CockpitView, type CockpitProps } from './views/CockpitView';
import { AutomationBriefingView } from './views/AutomationBriefingView';
import { MissionControlView } from './views/MissionControlView';
import { PlanStudioView } from './views/PlanStudioView';
import { ReviewMergeView } from './views/ReviewMergeView';
import { AssetHubView } from './views/AssetHubView';
import { TelemetryNodesView } from './views/TelemetryNodesView';
import { MobileShell } from './views/MobileShell';

const views = [
  { label: '驾驶舱', Icon: Gauge, title: 'Cockpit' },
  { label: '任务控制台', Icon: LayoutDashboard, title: 'Mission Control' },
  { label: '计划工作室', Icon: Workflow, title: 'Plan Studio' },
  { label: '审阅与合并', Icon: GitPullRequest, title: 'Review & Merge' },
  { label: '定时与汇报', Icon: CalendarClock, title: 'Schedules & Briefings' },
  { label: '资产中心', Icon: Boxes, title: 'Asset Hub' },
  { label: '用量与节点', Icon: Activity, title: 'Telemetry & Nodes' },
];
const media = '(max-width: 767.98px)';

function Workspace({ mobile, token, save }: { mobile: boolean; token: string; save: (value: string) => void }) {
  const desk = useDeskModel(token);
  const { state, project, tasks, syncError, wsError, reconnect, toast } = desk;
  const [preview, setPreview] = useState(false);
  const [view, setView] = useState(0);
  const [modal, show] = useState<'settings' | 'project' | 'quick'>();
  const register = () => show('project');
  const settings = () => show('settings');
  const close = () => show(undefined);
  const dispatchTask = () => show(project ? 'quick' : 'project');
  const done = () => { close(); setView(1); };
  const open: CockpitProps['open'] = (tab, task, requestId) => {
    if (task) {
      desk.dispatch({ type: 'project', id: task.projectId });
      desk.dispatch({ type: 'task', id: task.id });
    }
    setView(tab === 'automation' ? 4 : tab === 'review' ? 3 : 1);
    if (requestId) requestAnimationFrame(() => document.getElementById('approval-' + requestId)?.scrollIntoView({ block: 'center' }));
  };
  const pending = pendingCount(state);
  const reviews = tasks.filter(t => t.status === 'reviewing').length;

  useEffect(() => {
    document.title = (pending ? '(' + pending + ') ' : '') + 'AgentDesk · ' +
      (mobile || preview ? '移动工作区' : views[view]?.label);
  }, [pending, mobile, preview, view]);

  return <DeskContext.Provider value={desk}>
    <div className="app">
      {!mobile && <Header {...{ register, settings, preview }} toggle={() => setPreview(!preview)}/>}
      <Notice error={syncError || wsError} retry={reconnect}/>
      <Notice error={[desk.errors.projects, desk.errors.providers, desk.errors.nodes].filter(Boolean).join(' · ')} retry={desk.refresh}/>
      {mobile || preview ? <div className={!mobile ? 'preview' : 'mobile-frame'}>
        <MobileShell {...{ register, settings }}/>
      </div> : <>
        <nav className="desktop-nav row" aria-label="主导航">
          {views.map(({ label, Icon, title }, i) => {
            const count = i === 1 ? pending : i === 3 ? reviews : 0;
            return <button key={label} title={title} aria-pressed={view === i} onClick={() => setView(i)}>
              <Icon/>{label}{count > 0 && <span className={'count ' + (i === 1 ? 'amber' : '')}>{count > 99 ? '99+' : count}</span>}
            </button>;
          })}
          <button className="primary ml-auto" title={project ? '快速派单' : '请先注册项目'} onClick={dispatchTask}>
            <Plus/>快速派单
          </button>
        </nav>
        <main className="desktop-main" key={view + '/' + (project?.id ?? '')}>
          {view === 0 && <CockpitView {...{ open, register }}/>}
          {view === 1 && <MissionControlView {...{ register, dispatchTask }} plan={() => setView(2)} review={() => setView(3)}/>}
          {view === 2 && <PlanStudioView register={register} done={done}/>}
          {view === 3 && <ReviewMergeView done={done}/>}
          {view === 4 && <AutomationBriefingView/>}
          {view === 5 && <AssetHubView/>}
          {view === 6 && <TelemetryNodesView/>}
        </main>
      </>}
      {modal === 'project' && <ProjectModal key={project?.id} close={close}/>}
      {modal === 'quick' && <QuickTaskModal close={close} done={done}/>}
      {modal === 'settings' && <SettingsModal {...{ token, save, close }}/>}
      {toast && <div className="toast row" role="status"><CheckCheck/>{toast}</div>}
    </div>
  </DeskContext.Provider>;
}

export function App({ initialMobile }: { initialMobile?: boolean }) {
  const [mobile, setMobile] = useState(() => initialMobile ?? (typeof window !== 'undefined' && !!window.matchMedia?.(media).matches));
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
    {!persisted && <div className="notice">本地存储不可用，本次设置仅在当前页面生效。</div>}
    <Workspace key={token} mobile={mobile} token={token} save={value => {
      setPersisted(storeToken(value));
      setToken(value);
    }}/>
  </>;
}

export default App;
