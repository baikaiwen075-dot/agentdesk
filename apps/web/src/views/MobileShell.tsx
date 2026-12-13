import { useRef, useState } from 'react';
import { ArrowLeft, ClipboardList, FolderPlus, Plug, Plus, Settings2, ShieldAlert } from 'lucide-react';
import { McpServers } from './AssetHubView';
import { Approvals } from '../components/ApprovalCard';
import { Brand, ConnectionStatus, ProjectPicker } from '../components/Header';
import { QuickTaskForm } from '../components/QuickTaskModal';
import { TaskInspector } from '../components/TaskInspector';
import { TaskQueue } from '../components/TaskQueue';
import { Empty } from '../components/ui';
import { useDesk } from '../lib/desk';
import { pendingCount } from '../lib/state';

export function MobileShell({ settings, register }: { settings: () => void; register: () => void }) {
  const { state, project, task } = useDesk();
  const main = useRef<HTMLElement>(null);
  const [tab, select] = useState('审批');
  const [detail, inspect] = useState<{ projectId: string; id: string; raceId?: string; report?: boolean }>();
  const showingTask = detail && task && detail.projectId === project?.id &&
    (detail.id === task.id || (detail.raceId === task.raceId && !!task.raceId && !!task.mergedTargetCommit));
  const detailTask = tab === '任务' && showingTask ? task : undefined;
  const count = pendingCount(state);
  return <div className="mobile">
    <header className="row">
      {detailTask ? <button type="button" className="ghost back" onClick={() => inspect(undefined)}>
        <ArrowLeft/>返回队列
      </button> : <Brand/>}
      <div className="grow"/><ConnectionStatus/>
      <button className="icon" aria-label="连接设置" onClick={settings}><Settings2/></button>
    </header>
    <main className="mobile-main" ref={main} key={[project?.id, tab, detailTask?.id].join('/')}>
      {tab === 'MCP' ? <section className="panel scroll"><McpServers/></section> : tab === '审批' ? <Approvals mobile/> : <>
        {detailTask ? <TaskInspector task={detailTask} mobileScroll={main} reviewRequest={detail?.report ? detail : undefined}/> : <>
          <ProjectPicker register={register}/>
          {!project ? <Empty icon={FolderPlus} title="请先选择项目">
            <button className="primary" onClick={register}>注册项目</button>
          </Empty> : tab === '任务' ? <TaskQueue open={({ id, raceId }, report) => inspect({ id, projectId: project.id, raceId, report })}/> :
            <section className="panel scroll p-4">
              <h2 className="mb-4"><Plus/>快速派单</h2>
              <QuickTaskForm done={({ id, raceId }) => { select('任务'); inspect({ id, projectId: project.id, raceId }); }}/>
            </section>}
        </>}
      </>}
    </main>
    <nav className="bottom-nav" aria-label="移动导航">
      {[{ label: '审批', Icon: ShieldAlert }, { label: '任务', Icon: ClipboardList }, { label: '派单', Icon: Plus },
        { label: 'MCP', Icon: Plug }].map(({ label, Icon }) =>
        <button key={label} aria-pressed={tab === label} onClick={() => { inspect(undefined); select(label); }}>
          <Icon/><span>{label}{label === '审批' && <b className={count ? 'amber' : ''}> ({count})</b>}</span>
        </button>)}
    </nav>
  </div>;
}
