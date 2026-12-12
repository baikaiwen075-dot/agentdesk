import type { McpServerConfig } from '@agentdesk/shared';

function quoted(value: string): string {
  if (/[\uD800-\uDFFF]/u.test(value)) throw new TypeError('Invalid Unicode in TOML string');
  return JSON.stringify(value).replaceAll('\x7f', '\\u007F');
}

function key(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : quoted(value);
}

function table(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function literal(value: unknown): string {
  if (typeof value === 'string') return quoted(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) {
    const number = String(value);
    return Number.isInteger(value) && !Number.isSafeInteger(value) && !number.includes('e') ? number + '.0' : number;
  }
  if (Array.isArray(value)) return '[' + Array.from(value, literal).join(', ') + ']';
  if (table(value)) return '{ ' + Object.entries(value).map(([k, v]) => key(k) + ' = ' + literal(v)).join(', ') + ' }';
  throw new TypeError('Expected a TOML string, finite number, boolean, array, or table');
}

export function codexServerFields(server: McpServerConfig) {
  return server.transport === 'stdio'
    ? { command: server.command, args: server.args, env: server.env }
    : { url: server.url, ...(server.headers && { http_headers: server.headers }) };
}

export function serializeCodexToml(mcpServers: readonly McpServerConfig[], extraConfig: Record<string, unknown> = {}): string {
  if (Object.hasOwn(extraConfig, 'mcp_servers')) throw new TypeError('mcp_servers is generated from the server list');
  const sections: string[] = [];
  const globals = Object.entries(extraConfig).map(([k, v]) => key(k) + ' = ' + literal(v));
  if (globals.length) sections.push(globals.join('\n'));
  const seen = new Set<string>();
  for (const server of mcpServers) {
    if (seen.has(server.id)) throw new TypeError('Duplicate MCP server ID: ' + server.id);
    seen.add(server.id);
    const fields = codexServerFields(server);
    sections.push([`[mcp_servers.${key(server.id)}]`, ...Object.entries(fields).map(([k, v]) => k + ' = ' + literal(v))].join('\n'));
  }
  return sections.join('\n\n') + '\n';
}
