import { readFileSync } from 'node:fs';
import { relayConfig, relayFromEnv, type DaemonOptions } from '@agentdesk/daemon';
import { DEFAULT_DAEMON_PORT } from '@agentdesk/shared';

const supported = /^AGENTDESK_(?:MODE|RELAY_URL|RELAY_TOKEN|WORKER_TOKEN|CLIENT_TOKEN|CF_ACCESS_CLIENT_ID|CF_ACCESS_CLIENT_SECRET|HOST|PORT|NODE_ID|DAEMON_AUTH_TOKEN|SECRET_[a-zA-Z0-9_]+)$/;
const normalize = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;

export function parseEnvFile(text: string): NodeJS.ProcessEnv {
  const values: NodeJS.ProcessEnv = {};
  for (const line of text.split(/\r?\n/)) {
    const assignment = /^\s*(?:export\s+)?(\w+)\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const key = normalize(assignment[1]!);
    if (!supported.test(key)) continue;
    const raw = assignment[2]!.trim();
    if (/^['"]/.test(raw)) {
      const quoted = /^(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*(?:#.*)?$/.exec(raw);
      if (quoted) values[key] = quoted[2] ?? quoted[1]!.replace(/\\(["\\])/g, '$1');
    } else {
      values[key] = raw.replace(/(?:^|\s+)#.*$/, '');
    }
  }
  return values;
}

export function explicitEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    const key = normalize(name);
    if (value !== undefined && supported.test(key)) result[key] = value;
  }
  return result;
}

function requiredToken(name: string, value?: string) {
  if (!value || !/^[\x21-\x7e]+$/.test(value) || value.includes(',')) {
    throw new Error(name + ' 必须填写单个有效令牌，不能包含空白或逗号');
  }
  return value;
}

function cloudConfig(env: NodeJS.ProcessEnv) {
  const url = env.AGENTDESK_RELAY_URL;
  if (!url) throw new Error('AGENTDESK_RELAY_URL 不能为空');
  const token = requiredToken('AGENTDESK_WORKER_TOKEN 或 AGENTDESK_RELAY_TOKEN',
    env.AGENTDESK_WORKER_TOKEN || env.AGENTDESK_RELAY_TOKEN);
  const clientToken = requiredToken('AGENTDESK_CLIENT_TOKEN', env.AGENTDESK_CLIENT_TOKEN);
  let relay;
  try {
    // Both required relay values are present, so this only checks the Access pair.
    relay = relayFromEnv({ ...env, AGENTDESK_RELAY_TOKEN: token })!;
  } catch {
    throw new Error('AGENTDESK_CF_ACCESS_CLIENT_ID 和 AGENTDESK_CF_ACCESS_CLIENT_SECRET 必须同时填写有效值');
  }
  try {
    // Use the worker's URL and Access validation for the console too.
    if (/[?#\s]/.test(url)) throw new Error('Invalid relay URL');
    const config = relayConfig(relay);
    const remoteUrl = config.url.origin.replace(/^ws/, 'http');
    return { mode: 'cloud-worker' as const, relay, clientToken, remoteUrl, accessHeaders: config.headers };
  } catch {
    throw new Error('AGENTDESK_RELAY_URL 远程需使用 wss:// 或 https://，不能包含凭据、查询参数或片段');
  }
}

export function loadDaemonConfig(path: string, overrides = process.env) {
  let file = '';
  try { file = readFileSync(path, 'utf8'); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const env = { ...parseEnvFile(file), ...explicitEnv(overrides) };
  const mode = env.AGENTDESK_MODE ?? 'local';
  if (mode !== 'local' && mode !== 'cloud-worker') throw new Error('AGENTDESK_MODE 必须是 local 或 cloud-worker');
  const port = env.AGENTDESK_PORT ?? String(DEFAULT_DAEMON_PORT);
  const nodeId = env.AGENTDESK_NODE_ID;
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('AGENTDESK_PORT 必须是 0 到 65535 的整数');
  if (nodeId !== undefined && nodeId !== 'local-win' && nodeId !== 'oci-phoenix') throw new Error('AGENTDESK_NODE_ID 无效');
  const options = {
    host: env.AGENTDESK_HOST ?? '127.0.0.1', port: Number(port), nodeId,
    authToken: env.AGENTDESK_DAEMON_AUTH_TOKEN,
    resolveSecret: (name: string) => env[normalize('AGENTDESK_SECRET_' + name)],
  } satisfies DaemonOptions;
  if (mode === 'cloud-worker') return { ...options, ...cloudConfig(env) };
  return { ...options, mode: 'local' as const, relay: relayFromEnv(env) };
}
