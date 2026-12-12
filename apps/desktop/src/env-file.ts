import { readFileSync } from 'node:fs';
import { relayFromEnv, type DaemonOptions } from '@agentdesk/daemon';
import { DEFAULT_DAEMON_PORT } from '@agentdesk/shared';

const supported = /^AGENTDESK_(?:RELAY_URL|RELAY_TOKEN|CF_ACCESS_CLIENT_ID|CF_ACCESS_CLIENT_SECRET|HOST|PORT|NODE_ID|DAEMON_AUTH_TOKEN|SECRET_[a-zA-Z0-9_]+)$/;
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

export function loadDaemonConfig(path: string, overrides = process.env) {
  let file = '';
  try { file = readFileSync(path, 'utf8'); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const env = { ...parseEnvFile(file), ...explicitEnv(overrides) };
  const port = env.AGENTDESK_PORT ?? String(DEFAULT_DAEMON_PORT);
  const nodeId = env.AGENTDESK_NODE_ID;
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('AGENTDESK_PORT 必须是 0 到 65535 的整数');
  if (nodeId !== undefined && nodeId !== 'local-win' && nodeId !== 'oci-phoenix') throw new Error('AGENTDESK_NODE_ID 无效');
  return {
    host: env.AGENTDESK_HOST ?? '127.0.0.1', port: Number(port), nodeId,
    relay: relayFromEnv(env), authToken: env.AGENTDESK_DAEMON_AUTH_TOKEN,
    resolveSecret: (name: string) => env[normalize('AGENTDESK_SECRET_' + name)],
  } satisfies DaemonOptions;
}
