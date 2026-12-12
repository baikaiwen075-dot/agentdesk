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
const sensitive = /auth|token|key|secret|password|passwd|cookie|credential|signature|session/i;
const credentialValue = /(?:^|[\s=/])(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{12,}/i;
const headerName = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/;

export function mcpSecretName(name: string) {
  return name.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^[0-9]/, '_$&');
}

export function secretReference(name: string) {
  return '${secret:' + name + '}';
}

function needsReference(key: string, value: string) {
  return sensitive.test(key) || /^\s*(?:bearer|basic)\s+/i.test(value) || credentialValue.test(value);
}

// Don't forward credentials embedded in a URL or supplied via CLI flags.
// These fields have no key/value editor in which to review a conversion.
function unsafeLocation(value: string) {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { decoded = value; }
  if (credentialValue.test(decoded) || /:\/\/[^/?#\s]*@|(?:^|\s)(?:bearer|basic)\s+/i.test(decoded)) return true;
  for (const match of decoded.matchAll(/(?:^|\s|[?&#])(-{0,2}[\w.-]+)(?=$|[=:\s])/g)) {
    const name = match[1]!;
    if (/^--?headers?$|^-H$/.test(name)) return true;
    if ((name.startsWith('-') || /[=:]/.test(decoded[match.index + match[0].length] ?? '')) && sensitive.test(name)) return true;
  }
  return false;
}

// Keep existing read/compile schemas compatible with older libraries. Enforce
// the credential policy on new writes as well as both import paths.
export const McpAssetSchema = McpServerConfigSchema.superRefine((config, ctx) => {
  const local = config.transport === 'stdio';
  const locations = local ? [config.command, ...config.args] : [config.url];
  if (locations.some(value => /[\r\n\0]/.test(value) || unsafeLocation(value))) {
    ctx.addIssue({ code: 'custom', message: '请移除网址或命令中的凭据和换行，改用环境变量或请求头引用密钥' });
  }
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(local ? config.env : config.headers ?? {})) {
    const normalized = key.toLowerCase();
    if (seen.has(normalized) || normalized === '__proto__' || (!local && (!headerName.test(key) || /[\r\n]/.test(value)))) {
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
const inputSchema = z.object({
  command: z.string().optional(), args: z.array(z.string()).optional(), env: map.optional(),
  url: z.string().optional(), serverUrl: z.string().optional(), httpUrl: z.string().optional(),
  headers: map.optional(), http_headers: map.optional(),
  type: z.string().optional(), transport: z.string().optional(),
});

// Whitelist portable fields only. Never include input, parser errors or
// provider-specific metadata in a discovery result or validation error.
export function parseMcpImport(id: string, raw: unknown): McpImport {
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
  const safe = Object.fromEntries(Object.entries(entries ?? {}).map(([key, value]) => {
    if (reference.test(value) || (!local && !needsReference(key, value))) return [key, value];
    const base = mcpSecretName(local ? key : id + '_' + key);
    let name = base;
    for (let i = 2; used.has(name); i++) name = base + '_' + i;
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
