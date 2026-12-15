import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { JsonValueSchema, RelayMessageSchema, type RelayMessage } from '@agentdesk/shared';

export const RELAY_CLOSE_CODES = {
  UNAUTHORIZED: 4001, DAEMON_REPLACED: 4002, INVALID_FRAME: 4003,
} as const;
export const MAX_RELAY_FRAME_BYTES = 8 * 1024 * 1024;

// Budget the entire UTF-8 envelope for compatibility with 4 MiB peers.
export const RELAY_FRAME_BUDGET = Math.min(MAX_RELAY_FRAME_BYTES, 4 * 1024 * 1024) - 1024;

export function generateAccessToken(bytes = 32): string {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError('Invalid token size');
  return randomBytes(bytes).toString('base64url');
}

export function generatePairingCode(): string {
  // 32 symbols, so five bits per character without modulo bias.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from(randomBytes(8), b => alphabet[b & 31]).join('');
  return 'AD-' + code.slice(0, 4) + '-' + code.slice(4);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifyTokenHash(token: string, expectedHash: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHash)) return false;
  return timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(expectedHash, 'hex'));
}

// Check the raw target before URL normalization. Encoded IDs may contain a slash,
// but neither a second round of escapes nor a dot segment may change routing.
function isApiPath(path: string): boolean {
  if (!path.startsWith('/api/v1/') || /[\x00-\x20\x7f]/.test(path)) return false;
  try {
    const decoded = decodeURIComponent(path);
    return !/[\\%?#\x00-\x1f\x7f]/.test(decoded)
      && decoded.slice('/api/v1/'.length).split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
  } catch { return false; }
}

export const IdempotencyKeySchema = z.string().regex(/^[\x21-\x2b\x2d-\x7e]{1,200}$/);
export function prefersAsync(value?: string | string[]): boolean {
  const header = Array.isArray(value) ? value.join(',') : value;
  return !!header?.split(',').some(item => item.trim().toLowerCase() === 'respond-async');
}

export const HttpProxyRequestSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().refine(isApiPath, 'Invalid API path'),
  query: z.string().regex(/^[^\x00-\x20\x7f#]*$/).optional(),
  body: JsonValueSchema.optional(),
  idempotencyKey: IdempotencyKeySchema.optional(),
  respondAsync: z.boolean().optional(),
}).strict().refine(({ method, path }) => method !== 'PATCH' || /^\/api\/v1\/(?:projects|schedules|tasks|memories)\/[^/]+$/.test(path),
  'PATCH requires an individual project, schedule, task or memory');
export type HttpProxyRequest = z.infer<typeof HttpProxyRequestSchema>;

export const HttpProxyResponseSchema = z.object({
  status: z.number().int().min(200).max(599),
  hasMore: z.boolean().optional(),
  body: JsonValueSchema.optional(),
  contentType: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/).optional(),
}).strict();
export type HttpProxyResponse = z.infer<typeof HttpProxyResponseSchema>;

export function encodeRelayMessage(msg: RelayMessage): string {
  return JSON.stringify(RelayMessageSchema.parse(msg));
}

export function decodeRelayMessage(raw: string): RelayMessage {
  return RelayMessageSchema.parse(JSON.parse(raw));
}
