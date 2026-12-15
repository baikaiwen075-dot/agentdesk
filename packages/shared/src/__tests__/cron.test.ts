import { describe, expect, it } from 'vitest';
import {
  BriefingRecordSchema, BriefingWebhookConfigSchema, describeCronZh, isValidCronExpression,
  nextCronRunAt, parseCronExpression, ScheduleSchema,
} from '../index.js';

describe('local cron calendar', () => {
  it.each([
    ['30 7 * * *', '2026-12-15T07:30:00', '2026-12-16T07:30:00'],
    ['0 9 * * 1-5', '2026-12-18T09:00:10', '2026-12-21T09:00:00'],
    ['*/15 8-20/2 * * *', '2026-12-15T08:45:20', '2026-12-15T10:00:00'],
    ['1,3,5 * * * *', '2026-12-15T23:01:59', '2026-12-15T23:03:00'],
    ['0 0 1 * *', '2026-12-31T23:59:59', '2027-01-01T00:00:00'],
    ['0 0 29 2 *', '2024-02-29T00:00:00', '2028-02-29T00:00:00'],
    ['0 0 15 * 7', '2026-12-16T00:00:00', '2026-12-20T00:00:00'],
    ['0 0 15 * 0', '2026-12-14T00:00:00', '2026-12-15T00:00:00'],
    ['0 0 */2 * 0', '2026-12-14T00:00:00', '2026-12-27T00:00:00'],
  ])('%s after %s', (expr, time, result) => {
    const date = new Date(time);
    expect(nextCronRunAt(expr, date)).toEqual(new Date(result));
    expect(date).toEqual(new Date(time));
  });
  it.each(['', '1 2 3', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *',
    '* * * * 8', '5-2 * * * *', '*/0 * * * *', '*/x * * * *', '1,,2 * * * *', '* * * * -1', '* * * * mon'])(
    'rejects %s', expr => {
      expect(isValidCronExpression(expr)).toBe(false);
      expect(() => parseCronExpression(expr)).toThrow(/[一-龥]/);
    });
  it('describes common schedules and bounds impossible dates', () => {
    expect(() => nextCronRunAt('0 0 31 4 *', new Date())).toThrow('四年');
    expect(['30 7 * * *', '0 22 * * *', '0 9 * * 1-5', '0 */4 * * *', '5 * * * *'].map(describeCronZh))
      .toEqual(['每天 07:30', '每天 22:00', '工作日 09:00', '每 4 小时整点', 'Cron · 5 * * * *']);
  });
});

describe('automation schemas', () => {
  const now = new Date().toISOString();
  const schedule = { id: 's', name: '早报', cronExpr: '0 9 * * *', enabled: true, createdAt: now, updatedAt: now };
  it('validates per-kind requirements and report counters', () => {
    expect(ScheduleSchema.parse({ ...schedule, kind: 'briefing' })).toMatchObject({ windowHours: 24, pushWebhook: false });
    const task = { ...schedule, kind: 'task', prompt: '检查', providerId: 'mock', projectId: 'p' };
    expect(ScheduleSchema.parse(task).writeScope).toEqual([]);
    for (const patch of [{ projectId: undefined }, { prompt: '' }, { providerId: undefined }, { cronExpr: '*' },
      { writeScope: ['../secret'] }, { windowHours: 169 }]) expect(ScheduleSchema.safeParse({ ...task, ...patch }).success).toBe(false);
    const record = { id: 'b', title: '测试', markdown: '# 测试', createdAt: now, windowStart: now, windowEnd: now,
      windowHours: 24, highlights: [], anomalies: [], pendingDecisions: [], stats: {
        totalTasks: 1, completedTasks: 0, reviewingTasks: 0, failedTasks: 0, activeTasks: 1, pendingApprovals: 0,
        activeSchedules: 1, totalTokens: 0, estimatedApiCostUsd: 0, byDepartment: {},
      } };
    expect(BriefingRecordSchema.parse(record)).toEqual(record);
    record.stats.totalTokens = -1;
    expect(BriefingRecordSchema.safeParse(record).success).toBe(false);
  });
  it('keeps plaintext credentials out of stored templates', () => {
    const config = { enabled: true, kind: 'generic', url: 'https://example.test/notify' };
    for (const url of ['http://example.test', 'https://user:password@example.test', 'https://example.test/?token=raw',
      'https://open.feishu.cn/open-apis/bot/v2/hook/raw', 'https://discord.com/api/webhooks/123/raw',
      'https://api.telegram.org/bot123:raw/sendMessage', 'https://example.test/${secret:2}']) {
      expect(BriefingWebhookConfigSchema.safeParse({ ...config, url }).success, url).toBe(false);
    }
    for (const url of ['https://open.feishu.cn/open-apis/bot/v2/hook/${secret:KEY}',
      'https://discord.com/api/webhooks/123/${secret:KEY}', 'https://api.telegram.org/bot${secret:TOKEN}/sendMessage']) {
      expect(BriefingWebhookConfigSchema.safeParse({ ...config, url }).success).toBe(true);
    }
    expect(BriefingWebhookConfigSchema.safeParse({ ...config, headers: { Authorization: 'Bearer raw' } }).success).toBe(false);
    expect(BriefingWebhookConfigSchema.parse({ ...config, headers: { Authorization: 'Bearer ${secret:AUTH}' } }).enabled).toBe(true);
  });
});
