import { useMemo } from 'react';
import { Languages } from 'lucide-react';
import type { Task } from '../lib/api';
import { useDesk, type useAction } from '../lib/desk';
import { needsChineseTranslation } from '../lib/reviewFix';

export function ReviewTranslation({ task, action }: { task: Task; action: ReturnType<typeof useAction> }) {
  const { api, state, refresh, notify } = useDesk();
  const needed = useMemo(() => needsChineseTranslation(task.reviewSummary), [task.reviewSummary]);
  if (!needed) return null;
  return <div className="row flex-wrap justify-between review-translation">
    <span>检测到该审阅报告为英文 · 点击一键翻译为中文</span>
    <button type="button" className="primary" disabled={action.busy || !state.health?.ok}
      onClick={() => action.run(async () => {
        await api.translateReview(task.id);
        await refresh();
        notify('已将审阅报告翻译为中文');
      })}><Languages/>翻译为中文</button>
  </div>;
}
