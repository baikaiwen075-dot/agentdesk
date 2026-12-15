import { useRef, useState } from 'react';
import { ArrowLeft, ClipboardList, Gauge, FolderPlus, Plug, Plus, Settings2, ShieldAlert } from 'lucide-react';
import { CockpitView, type CockpitProps } from './CockpitView';
import { AutomationBriefingView } from './AutomationBriefingView';
import { DepartmentPacks, McpServers } from './AssetHubView';
import { Approvals } from '../components/ApprovalCard';
import { Brand, ConnectionStatus, ProjectPicker, ThemeButton, type ThemeControls } from '../components/Header';
import { QuickTaskForm } from '../components/QuickTaskModal';
import { ReviewPanel } from './ReviewMergeView';
import { RaceComparePanel } from '../components/RaceComparePanel';
import { ReviewFixModal } from '../components/ReviewFixModal';
import { TaskInspector } from '../components/TaskInspector';
import { TaskQueue } from '../components/TaskQueue';
import { Empty, Tabs } from '../components/ui';
import { useDesk } from '../lib/desk';
import { pendingCount, reviewSelection } from '../lib/state';

export function MobileShell({ settings, register, createWorkspace = register, theme, toggleTheme }: Partial<ThemeControls> & { createWorkspace?: CockpitProps['register']; settings: () => void; register: () => void }) {
  const { state, project, task, tasks, dispatch } = useDesk();
  const main = useRef<HTMLElement>(null);
  const [tab, select] = useState('驾驶舱');
  const [assetTab, setAssetTab] = useState<'数字部门包' | 'MCP Servers'>('数字部门包');
  const [detail, inspect] = useState<{ projectId: string; id: string; raceId?: string; report?: boolean }>();
  const showingTask = detail && task && detail.projectId === project?.id &&
    (detail.id === task.id || (detail.raceId === task.raceId && !!task.raceId && (!!task.mergedTargetCommit || project?.workspaceMode === 'folder_artifacts')));
  const detailTask = tab === '任务' && showingTask ? task : undefined;
  const [fixing, setFixing] = useState<string>();
  const { contestants } = reviewSelection(tasks, detailTask);
  const count = pendingCount(state);
  const open: CockpitProps['open'] = (target, selected, requestId) => {
    if (target === 'automation') return select('定时与汇报');
    if (target === 'approval') {
      select('审批');
      requestAnimationFrame(() => document.getElementById('approval-' + requestId)?.scrollIntoView({ block: 'center' }));
      return;
    }
    select('任务');
    if (!selected) return;
    const { id, projectId, raceId } = selected;
    dispatch({ type: 'project', id: projectId });
    dispatch({ type: 'task', id });
    inspect({ id, projectId, raceId, report: target === 'review' && !!selected.reviewSummary });
  };
  return <div className="mobile">
    <header className="row">
      {detailTask ? <button type="button" className="ghost back" onClick={() => inspect(undefined)}>
        <ArrowLeft/>返回队列
      </button> : <Brand/>}
      <div className="grow"/><ConnectionStatus/>
      {theme && toggleTheme && <ThemeButton {...{ theme, toggleTheme }}/>}
      <button className="icon" aria-label="连接设置" onClick={settings}><Settings2/></button>
    </header>
    <main className="mobile-main" ref={main} key={[project?.id, tab, detailTask?.id].join('/')}>
      {tab === '驾驶舱' ? <CockpitView open={open} register={createWorkspace}/> : tab === '定时与汇报' ? <>
        <button className="ghost" onClick={() => select('驾驶舱')}><ArrowLeft/>返回驾驶舱</button>
        <AutomationBriefingView/>
      </> : tab === 'MCP' ? <section className="panel scroll">
        <Tabs tabs={['数字部门包', 'MCP Servers'] as const} current={assetTab} onChange={setAssetTab}/>
        {assetTab === '数字部门包' ? <DepartmentPacks register={createWorkspace}/> : <McpServers/>}
      </section> : tab === '审批' ? <Approvals mobile/> : <>
        {detailTask ? <>
          <TaskInspector task={detailTask} mobileScroll={main} reviewRequest={detail?.report ? detail : undefined}/>
          {project?.workspaceMode === 'folder_artifacts' && detailTask.status === 'reviewing' &&
            <div className="stack mobile-archive">
              {contestants.length > 1 && <RaceComparePanel selected={detailTask} tasks={contestants}/>}
              <ReviewPanel key={detailTask.id} task={detailTask} racing={contestants.length > 1} fix={() => setFixing(detailTask.id)}/>
              {fixing === detailTask.id && <ReviewFixModal task={detailTask} project={project} close={() => setFixing(undefined)} done={() => setFixing(undefined)}/>}
            </div>}
        </> : <>
          <ProjectPicker register={register}/>
          {!project ? <Empty icon={FolderPlus} title="请先选择项目">
            <button className="primary" onClick={register}>注册项目</button>
          </Empty> : tab === '任务' ? <TaskQueue open={({ id, raceId }, report) => inspect({ id, projectId: project.id, raceId, report })}/> :
            <section className="panel scroll p-4">
              <h2 className="mb-4"><Plus/>快速派单</h2>
              <QuickTaskForm mobile done={({ id, raceId }) => { select('任务'); inspect({ id, projectId: project.id, raceId }); }}/>
            </section>}
        </>}
      </>}
    </main>
    <nav className="bottom-nav" aria-label="移动导航">
      {[{ label: '驾驶舱', Icon: Gauge }, { label: '审批', Icon: ShieldAlert }, { label: '任务', Icon: ClipboardList }, { label: '派单', Icon: Plus },
        { label: 'MCP', Icon: Plug }].map(({ label, Icon }) =>
        <button key={label} aria-pressed={tab === label || (label === '驾驶舱' && tab === '定时与汇报')} onClick={() => { inspect(undefined); select(label); }}>
          <Icon/><span>{label}{label === '审批' && <b className={count ? 'amber' : ''}> ({count > 99 ? '99+' : count})</b>}</span>
        </button>)}
    </nav>
  </div>;
}
