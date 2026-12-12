import { describe, expect, it } from 'vitest';
import { isQuotaLimitMessage } from '../quota-fallback.js';

describe('provider quota detection', () => {
  it.each([
    "You've hit your usage limit", 'insufficient_quota', 'quota_exceeded', 'Quota Exhausted', 'quota-reached',
    'quota limit', 'exceeded your current quota', 'rate limit exceeded', 'rate_limited', 'rate-limit',
    'rate_limit_exceeded', 'usage_limit_reached',
    'Too many requests', 'HTTP 429', 'status code: 429', 'status=429', 'credit balance is too low',
    'credits exhausted', 'credit depleted', '5-hour limit', '5hour limit', 'spending limit',
    '额度不足', '额度耗尽', '额度已用尽', '额度已满', '额度达到上限',
  ])('matches %s', message => expect(isQuotaLimitMessage(message)).toBe(true));
  it.each([
    'TypeError: cannot read properties of undefined', 'ENOENT', 'HTTP 401', 'HTTP 4290', 'src/main.ts:429',
    'Task budget exceeded', 'request timed out', 'quota remaining 10', 'Invalid credits', 'rateLimiter is undefined',
    'Usage: cli --limit 5', '额度充足', 'permission denied', 'status 500',
  ])('ignores %s', message => expect(isQuotaLimitMessage(message)).toBe(false));
});
