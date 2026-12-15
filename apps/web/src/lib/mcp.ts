import {
  DEPARTMENT_MCPS, McpAssetSchema, parseMcpImport, secretName, secretReference, type McpImport, type McpServerConfig,
} from '@agentdesk/shared';

export const MCP_CATEGORIES = ['文档与搜索', '开发与代码', '浏览器与工具', '协作与云服务'] as const;
export interface McpPreset {
  id: string;
  name: string;
  description: string;
  category: typeof MCP_CATEGORIES[number];
  requiresSetup: boolean;
  config: McpServerConfig;
  hint?: string;
}

function remote(id: string, name: string, description: string, category: McpPreset['category'], url: string,
  hint?: string, headers?: Record<string, string>): McpPreset {
  return { id, name, description, category, hint, requiresSetup: !!headers,
    config: { id, transport: 'streamable_http', url, ...(headers && { headers }) } };
}
function local(id: string, name: string, description: string, pkg: string, hint?: string): McpPreset {
  return { id, name, description, category: '浏览器与工具', hint, requiresSetup: !!hint,
    config: { id, transport: 'stdio', command: 'npx', args: ['-y', pkg], env: {} } };
}

function preset(id: keyof typeof DEPARTMENT_MCPS, name: string, description: string,
  category: McpPreset['category'] = '浏览器与工具'): McpPreset {
  return { id, name, description, category, requiresSetup: false, config: DEPARTMENT_MCPS[id] };
}

const optionalAuth = '可选认证，可在「其他设置」中添加请求头。';
export const MCP_PRESETS: readonly McpPreset[] = [
  preset('context7', 'Context7', '实时检索最新框架与库的官方文档', '文档与搜索'),
  preset('deepwiki', 'DeepWiki', '直接问答 GitHub 开源仓库架构与源码', '开发与代码'),
  remote('github', 'GitHub', '读写 Issue、PR 与检索代码', '开发与代码', 'https://api.githubcopilot.com/mcp/',
    '请确认 GitHub 令牌的密钥变量名，并仅授予所需权限。', { Authorization: 'Bearer ' + secretReference('GITHUB_TOKEN') }),
  remote('notion', 'Notion', '搜索与编辑 Notion 文档与知识库', '协作与云服务', 'https://mcp.notion.com/mcp', optionalAuth),
  remote('linear', 'Linear', '同步 Issue、项目与冲刺进度', '协作与云服务', 'https://mcp.linear.app/mcp', optionalAuth),
  preset('cloudflare-docs', 'Cloudflare Docs', '实时检索 Workers、Tunnel、Access 官方文档', '文档与搜索'),
  remote('supabase', 'Supabase', '管理数据库表、SQL 与认证配置', '协作与云服务', 'https://mcp.supabase.com/mcp', optionalAuth),
  preset('playwright', 'Playwright', '官方浏览器自动化、截图与页面调试'),
  preset('sequential-thinking', 'Sequential Thinking', '官方结构化分步深度推理工具'),
  preset('memory', 'Memory', '本地持久化知识图谱记忆'),
  local('filesystem', 'Filesystem', '受控本地目录文件读写', '@modelcontextprotocol/server-filesystem',
    '请在启动命令末尾添加允许访问的目录，含空格时请使用引号，例如 "D:\\My Docs"。'),
];

const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function slug(text: string) {
  const id = text.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32).replace(/^-+|-+$/g, '');
  return reserved.test(id) ? 'mcp-' + id : id || 'mcp';
}

export function deriveMcpIdFromUrl(input: string): string {
  try {
    const { hostname, protocol } = new URL(input);
    if (!/^https?:$/.test(protocol)) return '';
    if (/^[\d.]+$/.test(hostname) || hostname.startsWith('[')) return slug(hostname);
    const parts = hostname.split('.').filter(Boolean);
    const suffix = /^(co|com|net|org|gov)$/.test(parts.at(-2) ?? '') && parts.at(-1)?.length === 2;
    return slug(parts.at(suffix ? -3 : -2) ?? parts[0] ?? '');
  } catch { return ''; }
}

// Parse argv only. Backslashes in Windows paths are literal except where
// they quote a double quote. No substitution, expansion or shell commands.
export function splitCommandLine(input: string) {
  if (/[\r\n\0]/.test(input.trim())) throw new Error('启动命令只能有一行');
  const tokens: string[] = [];
  let token = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (!quote && /\s/.test(c)) {
      if (started) tokens.push(token);
      started = false;
      token = '';
      continue;
    }
    started = true;
    if (c === '\\' && quote !== "'") {
      const start = i;
      while (input[i + 1] === '\\') i++;
      const count = i - start + 1;
      if (input[i + 1] !== '"') token += '\\'.repeat(count);
      else {
        token += '\\'.repeat(Math.floor(count / 2));
        if (count % 2) { token += '"'; i++; }
      }
    } else if (quote && c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else token += c;
  }
  if (quote) throw new Error('启动命令的引号未闭合，请补全引号');
  if (started) tokens.push(token);
  const [command, ...args] = tokens;
  if (!command?.trim()) throw new Error('请填写启动命令');
  return { command, args };
}

export function formatCommandLine({ command, args }: { command: string; args: string[] }) {
  return [command, ...args].map(arg => {
    if (arg && !/[\s"']/.test(arg)) return arg;
    const escaped = arg.replace(/\\+|"/g, (part, index: number) => {
      if (part === '"') return '\\"';
      const next = arg[index + part.length];
      return next === '"' || next === undefined ? part.repeat(2) : part;
    });
    return '"' + escaped + '"';
  }).join(' ');
}

export function deriveMcpIdFromCommand(command: string, args?: string[]): string {
  if (!args) {
    try {
      const parsed = splitCommandLine(command);
      return deriveMcpIdFromCommand(parsed.command, parsed.args);
    } catch { return ''; }
  }
  const base = (path: string) => path.split(/[\\/]/).at(-1)!.replace(/\.(cmd|ps1|exe|js|mjs|cjs|py)$/i, '');
  const program = base(command);
  const target = /^(npx|uvx|node|python3?|bunx|pnpm|npm|uv)$/i.test(program)
    ? args.find(arg => !['-y', '--yes', '--', 'dlx', 'run', 'exec', 'tool'].includes(arg)) : undefined;
  // An unknown switch may take a secret as its next argument. Never use that value as a suggested ID.
  if (target?.startsWith('-')) return slug(program);
  const version = target?.indexOf('@', 1) ?? -1;
  const pkg = target && version > target.lastIndexOf('/') ? target.slice(0, version) : target ?? program;
  const scoped = /^@([^/]+)\/mcp$/.exec(pkg);
  return slug(scoped?.[1] ?? base(pkg).replace(/^(?:mcp-server-|server-|mcp-)/i, ''));
}

export interface KeyValue { key: string; value: string }
export function recordToRows(record: Record<string, string> = {}): KeyValue[] {
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

export function rowsToRecord(rows: KeyValue[], kind: 'env' | 'headers') {
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) throw new Error('请填写键名');
    if (kind === 'env' && !secretName.test(key)) throw new Error('环境变量名只能使用字母、数字和下划线，且不能以数字开头');
    if (seen.has(key.toLowerCase()) || /^(?:__proto__|constructor|prototype)$/i.test(key)) throw new Error('请检查重复或无效的键名');
    seen.add(key.toLowerCase());
    if (row.value.replace(/\$\{secret:[A-Za-z_][A-Za-z0-9_]*\}/g, '').includes('${')) {
      throw new Error('密钥引用格式应为 ' + secretReference('NAME'));
    }
    entries.push([key, row.value]);
  }
  return Object.fromEntries(entries);
}

export function validateMcp(config: McpServerConfig) {
  const parsed = McpAssetSchema.safeParse(config);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(issue?.code === 'custom' ? issue.message : '请检查网址、命令、环境变量和请求头的格式');
  }
  if (config.transport === 'stdio') {
    const index = config.args.indexOf('@modelcontextprotocol/server-filesystem');
    if (index >= 0 && !config.args.slice(index + 1).some(arg => arg.trim() && !arg.startsWith('-'))) {
      throw new Error('请在启动命令末尾填写允许访问的目录');
    }
  }
  return parsed.data;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseMcpJsonSnippet(input: string): McpImport[] {
  let raw: unknown;
  try { raw = JSON.parse(input.trim()); }
  catch { throw new Error('JSON 格式有误，请检查双引号、逗号和括号'); }
  if (!record(raw)) throw new Error('请粘贴 MCP 配置对象');
  const url = raw.url ?? raw.httpUrl ?? raw.serverUrl;
  let servers: unknown = raw;
  if (Object.hasOwn(raw, 'mcpServers')) servers = raw.mcpServers;
  else if (typeof url === 'string' || typeof raw.command === 'string') {
    const id = raw.id ?? (typeof url === 'string' ? deriveMcpIdFromUrl(url)
      : typeof raw.command === 'string' ? deriveMcpIdFromCommand(raw.command,
        Array.isArray(raw.args) && raw.args.every(arg => typeof arg === 'string') ? raw.args : []) : '');
    if (typeof id !== 'string') throw new Error('资产 ID 必须是字符串');
    servers = { [id]: raw };
  }
  if (!record(servers) || !Object.keys(servers).length) throw new Error('未找到 MCP 服务器配置');
  return Object.entries(servers).map(([id, value]) => {
    if (!id.trim() || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(id) || reserved.test(id)) throw new Error('请检查 MCP 资产 ID');
    const item = parseMcpImport(id, value);
    validateMcp(item.config);
    return item;
  });
}

function referencedSecrets(config: McpServerConfig) {
  const fields = config.transport === 'stdio'
    ? [config.command, ...config.args, ...Object.values(config.env)]
    : [config.url, ...Object.values(config.headers ?? {})];
  const names = new Set<string>();
  for (const field of fields) {
    for (const match of field.matchAll(/\$\{secret:([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.add(match[1]!);
  }
  return [...names];
}

export function planMcpImports(items: McpImport[], installed: McpServerConfig[], excluded = new Set<number>()) {
  const ids = new Set(installed.map(c => c.id.toLowerCase()));
  return items.map((item, index) => {
    const id = item.config.id.toLowerCase();
    const duplicate = ids.has(id);
    const selected = !duplicate && !excluded.has(index);
    if (selected) ids.add(id);
    return { ...item, duplicate, selected, references: referencedSecrets(item.config) };
  });
}
