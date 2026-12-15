import { useMemo } from 'react';
import type { NodeId, Task } from '../lib/api';
import { summarizeReviewFindings } from '../lib/reviewFix';

export function NodeBadge({ id }: { id: NodeId }) {
  return <span className={'pill ' + (id === 'oci-phoenix' ? 'violet' : 'cyan')}>{id}</span>;
}

type BadgeProps = {
  task: Task; compact?: boolean; race?: boolean;
  findings?: ReturnType<typeof summarizeReviewFindings>; onInspectReview?: () => void;
};

export function TaskBadges({ task, compact = false, race = true, findings, onInspectReview }: BadgeProps) {
  const report = useMemo(() => findings ?? summarizeReviewFindings(task.reviewSummary, task.reviewSeverity),
    [findings, task.reviewSummary, task.reviewSeverity]);
  if (!compact && !(race && task.raceId) && !task.autoReviewLoop && !task.reviewSummary) return null;
  const pass = report.verdict === 'PASS';
  const flagged = report.verdict === 'NEEDS_FIX';
  const tone = pass ? 'emerald' : flagged ? 'rose' : 'amber';
  const short = pass ? '绿灯' : !flagged ? '结论待确认' : task.status === 'reviewing' ? '待修复'
    : report.high ? '有高危项' : report.medium ? '有中危项' : '审阅有问题';
  return <span className="task-badges row flex-wrap">
    {compact && <NodeBadge id={task.nodeId}/>}
    {race && task.raceId && <span className="pill cyan">赛马</span>}
    {task.autoReviewLoop && <span className="pill violet">Auto-Loop 第 {task.autoReviewRound ?? 0} 轮</span>}
    {task.reviewSummary && (onInspectReview
      ? <button type="button" className={'pill badge-btn ' + tone} onClick={onInspectReview} title="查看审阅报告"
        aria-label={compact ? short + ' · 查看「' + task.title + '」的审阅报告' : undefined}>
        {compact ? short : report.label}</button>
      : <span className={'pill ' + tone}>{compact ? short : report.headline}</span>)}
  </span>;
}
