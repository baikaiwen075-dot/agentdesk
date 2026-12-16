import { useState } from 'react';
import { Check, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { PROTOCOL_VERSION, type PermissionRequest } from '@agentdesk/shared';
import { useAction, useDesk, useResource } from '../lib/desk';
import { Patch } from './DiffViewer';
import { NodeBadge } from './TaskBadges';
import { clock, Empty, Loading, Notice } from './ui';

export function ApprovalCard({ request, mobile = false }: { request: PermissionRequest; mobile?: boolean }) {
  const { api, state, push, notify, refresh } = useDesk();
  const { busy, run, error } = useAction();
  const [reason, setReason] = useState('');
  const [expanded, setExpanded] = useState(false);
  const task = state.tasks.find(t => t.id === request.taskId);
  const project = state.projects.find(p => p.id === task?.projectId);
  const diff = useResource(expanded ? request.id : '', () => api.diff(request.taskId));
  function decide(decision: 'allow' | 'deny') {
    void run(async () => {
      try {
        const saved = await api.decide(request.id, {
          decision, reason: reason.trim() || undefined, decidedVia: mobile ? 'mobile' : 'desktop',
        });
        if (saved.decision) push({ type: 'approval_decision', version: PROTOCOL_VERSION, decision: saved.decision });
        notify((decision === 'allow' ? '已批准' : '已拒绝') + ' · ' + request.action);
      } catch (e) {
        void refresh();
        throw e;
      }
    });
  }
  function approveAndAuto() {
    void run(async () => {
      try {
        const saved = await api.decide(request.id, {
          decision: 'allow', reason: reason.trim() || '批准并切换至智能自动模式', decidedVia: mobile ? 'mobile' : 'desktop',
        });
        if (saved.decision) push({ type: 'approval_decision', version: PROTOCOL_VERSION, decision: saved.decision });
        if (task) await api.updateTask(task.id, { permissionMode: 'auto' });
        await refresh();
        notify('已批准并切换本任务为「智能自动」模式');
      } catch (e) {
        void refresh();
        throw e;
      }
    });
  }
  return <article id={'approval-' + request.id} className="approval stack">
    <div className="row">
      <span className={'pill ' + request.risk}>{({ low: '低', medium: '中', high: '高' })[request.risk]}风险</span>
      <code>{request.action}</code><time className="ml-auto">{clock(request.timestamp)}</time>
    </div>
    <div><h3>{task?.title ?? request.taskId}</h3>
      {task && <small className="row">{project?.name} · {task.providerId} <NodeBadge id={task.nodeId}/></small>}
    </div>
    <p>{request.description}</p>
    {(request.command || request.targetPath || request.additionalPaths?.length) ?
      <pre className="code-box amber">{[request.command, request.targetPath, ...(request.additionalPaths ?? [])].filter(Boolean).join('\n')}</pre> : null}
    {task?.worktreePath && <details onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>查看当前 Worktree Diff</summary>
      {expanded && <><small>仅显示已写入的变更</small><Notice error={diff.error} retry={diff.reload}/>
        {diff.loading ? <Loading/> : diff.data?.patch ? <Patch patch={diff.data.patch} snippet/> : '暂无改动'}</>}
    </details>}
    <input placeholder="审批备注（可选）" aria-label="审批备注" value={reason} onChange={e => setReason(e.target.value)}/>
    <Notice error={error}/>
    <div className="grid grid-cols-2 gap-2">
      <button disabled={busy} className="danger" onClick={() => decide('deny')}><X/>拒绝</button>
      <button disabled={busy} className="approve" onClick={() => decide('allow')}>{busy ? <Loading/> : <><Check/>批准</>}</button>
    </div>
    {task && task.permissionMode !== 'auto' && task.permissionMode !== 'full_access' && (
      <button type="button" disabled={busy} onClick={approveAndAuto}>
        <ShieldCheck/>批准并切换本任务为「智能自动」
      </button>
    )}
  </article>;
}

export function Approvals({ mobile = false }: { mobile?: boolean }) {
  const { state, loading, errors, refresh } = useDesk();
  const syncError = errors.pending;
  return <section className="panel approvals flex flex-col min-h-0">
    <div className="panel-head"><h2><ShieldAlert/>待审批<span className={'count ' + (state.pending.length ? 'amber' : '')}>{state.pending.length}</span></h2>
      <small>全部项目</small>
    </div>
    <div className="scroll grow">
      <Notice error={syncError} retry={refresh}/>
      {state.pending.length ? state.pending.map(r => <ApprovalCard key={r.id} request={r} mobile={mobile}/>) :
        <Empty icon={ShieldCheck} title={loading ? '同步审批中…' : syncError ? '无法同步审批' : '暂无待审批请求'}>
          <span>{syncError ? '请检查连接状态' : '需要授权的操作会出现在这里'}</span>
        </Empty>}
    </div>
  </section>;
}
