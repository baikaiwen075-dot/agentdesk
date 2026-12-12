import type { Task } from '../lib/api';
import { parseReviewVerdictTag } from '../lib/reviewFix';

export function TaskBadges({ task, compact = false, race = true }: { task: Task; compact?: boolean; race?: boolean }) {
  const tag = parseReviewVerdictTag(task.reviewSummary);
  const pass = tag ? tag === 'PASS' : task.reviewSeverity === 'pass';
  const flagged = tag ? tag === 'NEEDS_FIX' : task.reviewSeverity === 'high_or_medium';
  if (!(race && task.raceId) && !task.autoReviewLoop && !task.reviewSummary) return null;
  return <span className="task-badges row flex-wrap">
    {race && task.raceId && <span className="pill cyan">赛马</span>}
    {task.autoReviewLoop && <span className="pill violet">Auto-Loop 第 {task.autoReviewRound ?? 0} 轮</span>}
    {task.reviewSummary && (pass ? <span className="pill emerald">{compact ? '绿灯' : '绿灯 PASS'}</span>
      : flagged ? <span className="pill rose">{compact ? '待修复' : '发现中高危 · 需修复'}</span>
      : <span className="pill amber">结论待确认</span>)}
  </span>;
}
