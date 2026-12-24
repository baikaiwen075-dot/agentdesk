import {
  AgentDeskError, CreateScheduleSchema, nextCronRunAt, SchedulePatchSchema, ScheduleSchema,
  type ScheduleInput, type StoredBriefing, type StoredSchedule,
} from '@agentdesk/shared';
import type { GenerateBriefingInput } from './briefings.js';
import type { AgentDeskStore, StoredTask } from './store.js';

interface Runner {
  onChange?: () => void;
  dispatch: (schedule: StoredSchedule) => Promise<StoredTask>;
  completion: (taskId: string) => Promise<unknown> | undefined;
  briefing: (input: GenerateBriefingInput) => Promise<StoredBriefing>;
  notifyTask?: (schedule: StoredSchedule, task: StoredTask) => Promise<void>;
}

function next(expr: string, now: Date) {
  try { return nextCronRunAt(expr, now).toISOString(); }
  catch { throw new AgentDeskError('INVALID_INPUT', '未来四年内没有可用的触发时间'); }
}

export class Scheduler {
  private readonly runningSchedules = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly timer?: NodeJS.Timeout;
  private closing = false;

  constructor(private readonly store: AgentDeskStore, private readonly runner: Runner, intervalMs = 15_000) {
    if (intervalMs > 0) this.timer = setInterval(() => {
      void this.tick().catch(() => console.warn('定时任务轮询失败，将在下个周期重试'));
    }, intervalMs).unref();
  }

  private changed() {
    // A failed notification must not alter the result of a persisted operation.
    try { this.runner.onChange?.(); } catch { /* Observer disconnected. */ }
  }

  private updateSchedule(...args: Parameters<AgentDeskStore['updateSchedule']>) {
    const value = this.store.updateSchedule(...args);
    this.changed();
    return value;
  }

  create(input: ScheduleInput) {
    const data = CreateScheduleSchema.parse(input);
    const nextRunAt = next(data.cronExpr, new Date());
    const schedule = this.store.createSchedule({ ...data, nextRunAt: data.enabled ? nextRunAt : undefined });
    this.changed();
    return schedule;
  }

  update(id: string, input: Partial<ScheduleInput>, replace = false) {
    const current = this.store.requireSchedule(id);
    const patch = SchedulePatchSchema.parse(input);
    // PUT may clear optional fields. Keep run metadata exclusively under scheduler control.
    const changes = replace ? { ...Object.fromEntries(Object.keys(SchedulePatchSchema.shape).map(key => [key, undefined])),
      ...CreateScheduleSchema.parse(patch) } : patch;
    const data = ScheduleSchema.parse({ ...current, ...changes });
    const changed = data.enabled !== current.enabled || data.cronExpr !== current.cronExpr;
    const nextRunAt = changed ? next(data.cronExpr, new Date()) : current.nextRunAt;
    const resetThread = data.projectId !== current.projectId || data.nodeId !== current.nodeId || data.reuseSession === false;
    return this.updateSchedule(id, {
      ...changes, nextRunAt: data.enabled ? nextRunAt : undefined, ...(resetThread && { threadTaskId: undefined }),
    });
  }

  delete(id: string) {
    if (!this.store.deleteSchedule(id)) throw new AgentDeskError('NOT_FOUND', 'Schedule not found');
    this.changed();
  }

  async tick(now = new Date()) {
    if (this.closing) return;
    const due = this.store.dueSchedules(now.toISOString());
    await Promise.allSettled(due.filter(s => !this.runningSchedules.has(s.id)).map(s => this.run(s.id, now)));
  }

  private track<T>(job: Promise<T>) {
    this.pending.add(job);
    const release = () => this.pending.delete(job);
    void job.then(release, release);
    return job;
  }

  run(id: string, now = new Date()) {
    return this.track(this.execute(id, now));
  }

  private async execute(id: string, now: Date) {
    if (this.closing || this.runningSchedules.has(id)) throw new AgentDeskError('INVALID_STATE', '任务正在执行或服务正在关闭');
    const s = this.store.requireSchedule(id);
    this.runningSchedules.add(id);
    let tracking = false;
    try {
      this.updateSchedule(id, {
        nextRunAt: s.enabled ? next(s.cronExpr, now) : undefined, lastRunAt: now.toISOString(),
        lastStatus: 'running', lastError: undefined, lastTaskId: undefined, lastBriefingId: undefined,
      });
      if (s.kind === 'briefing') {
        const briefing = await this.runner.briefing({
          projectId: s.projectId, providerId: s.providerId, windowHours: s.windowHours, pushWebhook: s.pushWebhook, scheduleId: id,
        });
        return this.updateSchedule(id, { lastBriefingId: briefing.id, lastStatus: 'succeeded' });
      }
      const task = await this.runner.dispatch(s);
      const result = this.updateSchedule(id, { lastTaskId: task.id, ...(s.reuseSession && { threadTaskId: task.id }) });
      // Reviewing can be transient during Auto-Loop. Wait for the entire job, not its first review event.
      tracking = true;
      this.track(this.finishTask(id, task.id));
      return result;
    } catch (error) {
      if (this.store.getSchedule(id)) this.updateSchedule(id, {
        lastStatus: 'failed', lastError: error instanceof AgentDeskError ? error.message : '定时执行失败',
      });
      throw error;
    } finally {
      if (!tracking) this.runningSchedules.delete(id);
    }
  }

  private async finishTask(id: string, taskId: string) {
    try {
      await this.runner.completion(taskId)?.catch(() => undefined);
      const schedule = this.store.getSchedule(id);
      if (!schedule) return;
      const task = this.store.getTask(taskId);
      const status = task?.status;
      const success = status === 'reviewing' || status === 'completed';
      this.updateSchedule(id, {
        lastStatus: success ? 'succeeded' : 'failed',
        lastError: success ? undefined : status === 'cancelled' ? '任务已取消' : '任务失败，请查看执行日志',
      });
      if (schedule.pushWebhook && task) {
        await this.runner.notifyTask?.(schedule, task)?.catch(() => undefined);
      }
    } finally { this.runningSchedules.delete(id); }
  }

  async close() {
    this.closing = true;
    clearInterval(this.timer);
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
