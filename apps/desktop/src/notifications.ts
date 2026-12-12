import type { DesktopEvent } from './daemon-host.js';

export class DesktopNotifications {
  private readonly announced = new Map<string, string>();

  next(event: DesktopEvent, focused: boolean) {
    if (event.type === 'approval_request') {
      return { title: 'AgentDesk 需要审批', body: event.request.action + ' · ' + event.request.description };
    }
    if (event.type !== 'task_updated') return;
    const { id, title, status, reviewSummary } = event.task;
    const ready = status === 'reviewing' && reviewSummary?.trim();
    if (!ready && status !== 'failed') {
      this.announced.delete(id);
      return;
    }
    if (this.announced.get(id) === status) return;
    this.announced.set(id, status);
    if (this.announced.size > 1000) this.announced.delete(this.announced.keys().next().value!);
    if (!focused) return { title: ready ? 'AgentDesk 交叉审阅已完成' : 'AgentDesk 任务失败', body: title };
  }
}
