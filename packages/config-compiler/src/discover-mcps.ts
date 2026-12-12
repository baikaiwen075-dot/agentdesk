import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  parseMcpImport, secretName, secretReference, type DiscoveredMcpServer,
} from '@agentdesk/shared';
import { validateComponent } from './projection.js';

const files = [
  ['claude-code', '.claude.json'],
  ['codex', '.codex/config.toml'],
  ['gemini-cli', '.gemini/settings.json'],
  ['antigravity-cli', '.agents/mcp_config.json'],
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Read only Codex MCP tables, quoted strings, string arrays and inline
// string maps. Tokenize before stripping comments or splitting on commas.
// Stop at the first broken quote. Searching for the next possible opening
// quote on a long malformed line would repeatedly scan the same suffix.
function tokenize(line: string) {
  const token = /\s+|"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+|[^\s'"]/y;
  const tokens: string[] = [];
  while (token.lastIndex < line.length) {
    const part = token.exec(line)?.[0];
    if (!part || tokens.length >= 16384) throw new Error('Invalid TOML line');
    if (part === '#') break;
    if (!/^\s/.test(part)) tokens.push(part);
  }
  return tokens;
}
function stringValue(value: string | undefined): string {
  if (value?.startsWith("'") && value.length > 1) return value.slice(1, -1);
  if (value?.startsWith('"') && value.length > 1) return JSON.parse(value) as string;
  throw new Error('Expected TOML string');
}

function keyName(value?: string) {
  return value && /^[A-Za-z0-9_-]+$/.test(value) ? value : stringValue(value);
}

function assign(table: Record<string, unknown>, key: string, value: unknown) {
  if (Object.hasOwn(table, key)) throw new Error('Duplicate TOML key');
  table[key] = value;
}

function literal(tokens: string[]) {
  const [start] = tokens;
  if (tokens.length === 1) return stringValue(start);
  if (start === '[' && tokens.at(-1) === ']') {
    const args: string[] = [];
    for (let i = 1; i < tokens.length - 1; i += 2) {
      args.push(stringValue(tokens[i]));
      if (i + 2 < tokens.length && tokens[i + 1] !== ',') throw new Error('Invalid TOML array');
    }
    return args;
  }
  if (start === '{' && tokens.at(-1) === '}') {
    const map: Record<string, unknown> = Object.create(null);
    for (let i = 1; i < tokens.length - 1; i += 4) {
      if (tokens[i + 1] !== '=' || (i + 4 < tokens.length && tokens[i + 3] !== ',')) throw new Error('Invalid TOML map');
      assign(map, keyName(tokens[i]), stringValue(tokens[i + 2]));
    }
    return map;
  }
  throw new Error('Unsupported TOML value');
}

const fields = new Set([
  'type', 'transport', 'url', 'command', 'args', 'env', 'headers', 'http_headers',
  'bearer_token_env_var', 'env_http_headers', 'env_vars',
]);
function codexServers(text: string) {
  const servers = new Map<string, Record<string, unknown>>();
  const invalid = new Set<string>();
  let id = '';
  let section = '';
  let pending: string[] = [];
  let multiline = '';
  for (const line of text.split(/\r?\n/)) {
    // Never interpret examples inside a multiline instructions string as tables.
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    const triple = /^[^#=]+=\s*("""|''')/.exec(line)?.[1];
    if (triple) {
      if (id) invalid.add(id);
      if (line.indexOf(triple) === line.lastIndexOf(triple)) multiline = triple;
      continue;
    }
    try {
      const tokens = tokenize(line);
      if (!tokens.length) continue;
      if (tokens[0] === '[') {
        if (pending.length) invalid.add(id);
        pending = [];
        id = section = '';
        if (tokens[1] !== 'mcp_servers' || tokens[2] !== '.' || tokens.at(-1) !== ']') continue;
        if (tokens.length === 7 && tokens[4] === '.') section = keyName(tokens[5]);
        else if (tokens.length !== 5) continue;
        id = keyName(tokens[3]);
        if (!servers.has(id)) servers.set(id, Object.create(null));
        continue;
      }
      if (!id || invalid.has(id)) continue;
      if (pending.length + tokens.length > 16384) throw new Error('Oversized TOML entry');
      pending.push(...tokens);
      const eq = pending.indexOf('=');
      const start = pending[eq + 1];
      if ((start === '[' && pending.at(-1) !== ']') || (start === '{' && pending.at(-1) !== '}')) continue;
      const parts = pending;
      pending = [];
      const parent = section || keyName(parts[0]);
      if (!fields.has(parent)) continue;
      const server = servers.get(id)!;
      if (section || (eq === 3 && parts[1] === '.')) {
        const nested: unknown = server[parent] ??= Object.create(null);
        if (!record(nested) || eq !== (section ? 1 : 3)) throw new Error('Invalid TOML table');
        assign(nested, keyName(parts[eq - 1]), literal(parts.slice(eq + 1)));
      } else {
        if (eq !== 1) throw new Error('Invalid TOML assignment');
        assign(server, parent, literal(parts.slice(2)));
      }
    } catch {
      invalid.add(id);
      pending = [];
    }
  }
  if (pending.length) invalid.add(id);
  for (const key of invalid) servers.delete(key);
  return servers;
}

// Codex can name environment variables directly. Never resolve them here.
function codexReferences(server: Record<string, unknown>) {
  function ref(name: unknown) {
    if (typeof name !== 'string' || !secretName.test(name)) throw new Error('Invalid variable name');
    return secretReference(name);
  }
  if (server.bearer_token_env_var !== undefined || server.env_http_headers !== undefined) {
    const headers: unknown = server.http_headers ??= Object.create(null);
    if (!record(headers)) throw new Error('Invalid HTTP headers');
    if (server.bearer_token_env_var !== undefined) assign(headers, 'Authorization', 'Bearer ' + ref(server.bearer_token_env_var));
    if (server.env_http_headers !== undefined) {
      if (!record(server.env_http_headers)) throw new Error('Invalid environment headers');
      for (const [key, name] of Object.entries(server.env_http_headers)) assign(headers, key, ref(name));
    }
  }
  if (server.env_vars !== undefined) {
    const env: unknown = server.env ??= Object.create(null);
    if (!record(env) || !Array.isArray(server.env_vars)) throw new Error('Invalid environment');
    for (const name of server.env_vars as unknown[]) {
      if (typeof name !== 'string') throw new Error('Invalid environment key');
      assign(env, name, ref(name));
    }
  }
}

function readConfig(homeDir: string, file: string) {
  const path = resolve(homeDir, file);
  if (!lstatSync(homeDir).isDirectory()) return;
  if (file.includes('/') && !lstatSync(join(homeDir, file.split('/')[0]!)).isDirectory()) return;
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4 * 1024 * 1024 || relative(path, realpathSync.native(path))) return;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.size !== opened.size || !opened.isFile()
      || relative(path, realpathSync.native(path))) return;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) return;
      offset += count;
    }
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  } finally { closeSync(fd); }
}

export function discoverLocalMcpServers({ homeDir = homedir() }: { homeDir?: string } = {}): DiscoveredMcpServer[] {
  const discovered: DiscoveredMcpServer[] = [];
  for (const [source, relative] of files) {
    try {
      const text = readConfig(homeDir, relative);
      if (!text) continue;
      let servers: Iterable<[string, unknown]>;
      if (source === 'codex') servers = codexServers(text);
      else {
        const config: unknown = JSON.parse(text);
        if (!record(config) || !Object.hasOwn(config, 'mcpServers') || !record(config.mcpServers)) continue;
        servers = Object.entries(config.mcpServers);
      }
      for (const [id, raw] of servers) {
        try {
          validateComponent(id);
          if (source === 'codex' && record(raw)) codexReferences(raw);
          discovered.push({ source, ...parseMcpImport(id, raw) });
        } catch { /* Skip one malformed entry without exposing parser diagnostics. */ }
      }
    } catch { /* CLI not installed, unreadable or malformed config. */ }
  }
  return discovered;
}
