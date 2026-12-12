import { z } from 'zod';
import { McpServerConfigSchema, type McpServerConfig } from './schemas.js';

export interface McpImport {
  config: McpServerConfig;
  redactedSecrets: string[];
}
export interface DiscoveredMcpServer extends McpImport {
  source: 'claude-code' | 'codex' | 'gemini-cli' | 'antigravity-cli';
}

export const secretName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reference = /^(?:Bearer[ \t]+)?\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const sensitive = /auth|token|key|secret|password|passwd|cookie|credential|signature|session|(?:^|[-_])(?:pwd|sig|jwt|pat|access)$/i;
const credentialValue = /(?:^|[^a-z0-9])(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|eyJ[\w-]{1,256}\.)[\w-]{12,}/i;
const headerName = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/;
const reserved = /^(?:__proto__|prototype|constructor)$/i;

// Validate before Zod's record conversion, which can drop __proto__ or copy inherited values.
function safeObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && Object.keys(value).every(k => !reserved.test(k));
}

const safeInput = z.custom<Record<string, unknown>>(value => safeObject(value)
  && ['env', 'headers', 'http_headers'].every(k => !Object.hasOwn(value, k) || value[k] === undefined || safeObject(value[k])),
  '请检查 MCP 配置及字段名称');

export function mcpSecretName(name: string) {
  return name.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^[0-9]/, '_$&');
}

export function secretReference(name: string) {
  return '${secret:' + name + '}';
}

function needsReference(key: string, value: string) {
  // Custom headers often carry opaque credentials under vendor-specific names.
  return !/^(?:accept|content-type)$/i.test(key) || credentialValue.test(value)
    || /(?:bearer|basic)\s+|(?:token|secret|key|password)\s*=/i.test(value)
    || (!value.includes('/') && !value.includes(','));
}

// Don't forward credentials embedded in a URL or supplied via CLI flags.
// These fields have no key/value editor in which to review a conversion.
function unsafeLocation(value: string) {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { return true; }
  if (/%[\da-f]{2}|[\x00-\x1f\x7f]/i.test(decoded) || credentialValue.test(decoded)
    || /:[\\/]{2,}[^\\/?#]*@|(?:^|[\s=:])(?:bearer|basic)(?:\s|\+)|^-H\S|^-u[^-]/i.test(decoded)) return true;
  for (const match of decoded.matchAll(/(?:^|[\s?&#;,{"'])(-{0,2}[\w.-]+)["']?(?=$|[=:\s])/g)) {
    const name = match[1]!;
    if (/^--?(?:headers?|http[-_]headers?|user|password|[hu]|env|bearer)$/i.test(name)) return true;
    if ((name.startsWith('-') || /[=:]/.test(decoded[match.index + match[0].length] ?? '')) && sensitive.test(name)) return true;
  }
  const query = decoded.indexOf('?');
  if (query >= 0 && decoded.slice(query + 1).split(/[&#;]/).some(pair => {
    const name = pair.split('=', 1)[0]!.replace(/[\s+[\]]/g, '');
    return sensitive.test(name) || /^(?:code|apikey|sas|credential|pass|bearer)$/i.test(name);
  })) return true;
  return false;
}

// Keep existing read/compile schemas compatible with older libraries. Enforce
// the credential policy on new writes as well as both import paths.
export const McpAssetSchema = safeInput.pipe(McpServerConfigSchema).superRefine((config, ctx) => {
  const local = config.transport === 'stdio';
  const locations = local ? [config.command, ...config.args] : [config.url];
  if (config.id.length > 255 || reserved.test(config.id) || credentialValue.test(config.id) || locations.some(unsafeLocation)) {
    ctx.addIssue({ code: 'custom', message: '请移除网址或命令中的凭据和换行，改用环境变量或请求头引用密钥' });
  }
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(local ? config.env : config.headers ?? {})) {
    const normalized = key.toLowerCase();
    if (seen.has(normalized) || credentialValue.test(key) || (!local && (!headerName.test(key) || /[\r\n]/.test(value)))) {
      ctx.addIssue({ code: 'custom', message: '请检查重复或无效的环境变量名、请求头名称及内容' });
    }
    seen.add(normalized);
    const name = reference.exec(value)?.[1];
    if (name && credentialValue.test(name)) {
      ctx.addIssue({ code: 'custom', message: '请填写变量名，避免使用实际令牌' });
    } else if (!name && (local || needsReference(key, value))) {
      ctx.addIssue({ code: 'custom', message: local ? '环境变量请使用密钥引用，可点击行末的密钥按钮生成'
        : '敏感字段只能使用密钥引用，例如 ' + secretReference('API_KEY') });
    }
  }
});

const map = z.record(z.string());
const inputSchema = safeInput.pipe(z.object({
  command: z.string().optional(), args: z.array(z.string()).optional(), env: map.optional(),
  url: z.string().optional(), serverUrl: z.string().optional(), httpUrl: z.string().optional(),
  headers: map.optional(), http_headers: map.optional(),
  type: z.string().optional(), transport: z.string().optional(),
}));

// Whitelist portable fields only. Never include input, parser errors or
// provider-specific metadata in a discovery result or validation error.
export function parseMcpImport(id: string, raw: unknown): McpImport {
  if (id.length > 255) throw new Error('MCP 资产 ID 过长');
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw new Error('请检查 MCP 配置，参数应为字符串数组，环境变量和请求头应为字符串映射');
  const data = parsed.data;
  const local = data.command !== undefined;
  const urls = [data.url, data.serverUrl, data.httpUrl].filter(url => url !== undefined);
  const types = local ? ['stdio'] : ['http', 'streamable-http', 'streamable_http'];
  if ([data.type, data.transport].some(type => type !== undefined && !types.includes(type))
    || (local ? urls.length || data.headers || data.http_headers
      : urls.length !== 1 || data.env || data.args || (data.headers && data.http_headers))) {
    throw new Error('请为每个 MCP 提供一种传输方式和对应的网址或命令');
  }
  const redactedSecrets: string[] = [];
  const entries = local ? data.env : data.headers ?? data.http_headers;
  const used = new Set(Object.values(entries ?? {}).map(value => reference.exec(value)?.[1]?.toUpperCase()));
  const suffixes = new Map<string, number>();
  const safe = Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => {
    if (reference.test(value) || (!local && !needsReference(key, value))) return [key, value];
    const base = mcpSecretName(local ? key : id + '_' + key);
    let name = base;
    let suffix = suffixes.get(base) ?? 2;
    while (used.has(name)) name = base + '_' + suffix++;
    suffixes.set(base, suffix);
    used.add(name);
    redactedSecrets.push(name);
    const prefix = /^\s*bearer\s+/i.test(value) ? 'Bearer ' : '';
    return [key, prefix + secretReference(name)];
  }));
  const result = McpAssetSchema.safeParse(local
    ? { id, transport: 'stdio', command: data.command, args: data.args, env: safe }
    : { id, transport: 'streamable_http', url: urls[0], ...(entries && { headers: safe }) });
  if (!result.success) throw new Error('MCP 字段无效，请检查 ID、网址、命令和密钥引用，并移除内嵌凭据');
  return { config: result.data, redactedSecrets };
}
