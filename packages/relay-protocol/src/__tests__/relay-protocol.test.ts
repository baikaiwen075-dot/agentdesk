import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION as version, type RelayMessage } from '@agentdesk/shared';
import {
  decodeRelayMessage, encodeRelayMessage, generateAccessToken, generatePairingCode, hashToken,
  HttpProxyRequestSchema, HttpProxyResponseSchema, RELAY_CLOSE_CODES, verifyTokenHash,
} from '../index.js';

describe('relay credentials', () => {
  it('uses 256-bit base64url defaults and unambiguous random pairing codes', () => {
    const tokens = Array.from({ length: 128 }, () => generateAccessToken());
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(tokens.every(token => /^[A-Za-z0-9_-]{43}$/.test(token) && Buffer.from(token, 'base64url').length === 32)).toBe(true);
    expect(Buffer.from(generateAccessToken(48), 'base64url')).toHaveLength(48);
    expect(() => generateAccessToken(0)).toThrow();
    const codes = Array.from({ length: 32 }, generatePairingCode);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.every(code => /^AD-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code))).toBe(true);
  });

  it('verifies a fixed-size SHA-256 digest and fails closed on malformed hashes', () => {
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(hashToken('abc')).toBe(expected);
    expect(verifyTokenHash('abc', expected)).toBe(true);
    expect(verifyTokenHash('abc', expected.toUpperCase())).toBe(true);
    expect(verifyTokenHash('abd', expected)).toBe(false);
    for (const invalid of ['', expected.slice(1), expected + '00', expected + 'xx', 'z'.repeat(64)]) {
      expect(verifyTokenHash('abc', invalid)).toBe(false);
    }
  });
});

describe('relay frames and HTTP tunnel', () => {
  const message = { type: 'rpc_request', version, method: 'http_proxy', requestId: '1',
    params: { method: 'GET', path: '/api/v1/tasks' } } satisfies RelayMessage;

  it('validates both directions including nested JSON and protocol versions', () => {
    expect(decodeRelayMessage(encodeRelayMessage(message))).toEqual(message);
    for (const invalid of [{ ...message, version: '2' }, { ...message, secret: 'unexpected' },
      { ...message, type: 'task_updated' }, { type: 'auth', version, token: ' ' }]) {
      expect(() => decodeRelayMessage(JSON.stringify(invalid))).toThrow();
      expect(() => encodeRelayMessage(invalid as RelayMessage)).toThrow();
    }
    expect(() => encodeRelayMessage({ ...message, params: { n: NaN } })).toThrow();
    expect(() => decodeRelayMessage('{')).toThrow();
    expect(RELAY_CLOSE_CODES).toEqual({ UNAUTHORIZED: 4001, DAEMON_REPLACED: 4002, INVALID_FRAME: 4003 });
  });

  it.each([
    '/', '/api/v1/', '/api/v10/tasks', '/relay/health', 'https://example.com/api/v1/tasks',
    '/api/v1/../ws', '/api/v1/foo/./bar', '/api/v1/%2e%2E', '/api/v1/%252e%252E%252fws',
    '/api/v1/a%2F..%2fb', '/api/v1/..\\ws', '/api/v1/a%5Cb', '/api/v1//x', '/api/v1/%',
    '/api/v1/a?b', '/api/v1/a#b', '/api/v1/a%00b', '/api/v1/a%3Fb',
  ])('rejects an unsafe proxy path %s', path => {
    expect(HttpProxyRequestSchema.safeParse({ method: 'GET', path }).success).toBe(false);
  });

  it('preserves race dispatch, async adoption and project automation resets', () => {
    const path = '/api/v1/races';
    const requests = [
      { method: 'GET', path: '/api/v1/assets/mcps/discover' },
      { method: 'POST', path: '/api/v1/tasks/a%2Fb/prompt', body: { prompt: '继续', autoReviewProviderId: null } },
      { method: 'PATCH', path: '/api/v1/projects/%E9%A1%B9%20a..b', body: { autoReviewProviderId: null } },
      { method: 'POST', path, idempotencyKey: 'dispatch',
        body: { projectId: 'p', title: 'race', prompt: 'edit', providerIds: ['codex', 'claude-code'] } },
      { method: 'POST', path: path + '/r/adopt', idempotencyKey: 'adopt', respondAsync: true,
        body: { winnerTaskId: 'winner', strategy: 'squash', cleanupLosers: false } },
      { method: 'PATCH', path: '/api/v1/schedules/s', body: { enabled: false } },
      { method: 'PATCH', path: '/api/v1/tasks/t', body: { department: 'learning' } },
      { method: 'PATCH', path: '/api/v1/memories/m', body: { pinned: true } },
      { method: 'PATCH', path: '/api/v1/projects/p',
        body: { autoReviewLoop: false, autoReviewMaxRounds: null, fallbackProviderIds: [] } },
    ];
    for (const request of requests) expect(HttpProxyRequestSchema.parse(request)).toEqual(request);
    expect(HttpProxyRequestSchema.safeParse({ method: 'PATCH', path: path + '/r/adopt' }).success).toBe(false);
  });

  it('preserves JSON, encoded identifiers and query strings, but never proxies arbitrary headers', () => {
    const request = { method: 'PUT', path: '/api/v1/tasks/task%2Fa', query: 'limit=1&name=%E9%A1%B9',
      body: { value: [1, false, null, '项目'] } };
    expect(HttpProxyRequestSchema.parse(request)).toEqual(request);
    expect(HttpProxyRequestSchema.parse({ ...request, method: 'PATCH' }).method).toBe('PATCH');
    for (const extra of [{ method: 'PATCH', path: '/api/v1/tasks/t/events' }, { headers: {} }, { query: 'a\r\n' }, { body: [undefined] }]) {
      expect(HttpProxyRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    }
    expect(HttpProxyResponseSchema.parse({ status: 204 })).toEqual({ status: 204 });
    for (const invalid of [{ status: 600 }, { status: 200.1 }, { status: 200, headers: {} },
      { status: 400, body: Infinity }, { status: 200, contentType: 'text/html\r\nx: 1' }]) {
      expect(HttpProxyResponseSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
