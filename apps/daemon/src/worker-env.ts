import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { NodeIdSchema } from '@agentdesk/shared';
import { relayConfig, relayFromEnv } from './relay-bridge.js';

const supported = /^AGENTDESK_(?:RELAY_URL|RELAY_TOKEN|WORKER_TOKEN|CF_ACCESS_CLIENT_ID|CF_ACCESS_CLIENT_SECRET|NODE_ID|WORKER_DATA_DIR)$/;
const normalize = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;

export function parseWorkerEnv(text: string): NodeJS.ProcessEnv {
  const values: NodeJS.ProcessEnv = {};
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const assignment = /^\s*(?:export\s+)?(\w+)\s*=\s*(.*)$/.exec(line);
    if (!assignment) continue;
    const key = normalize(assignment[1]!);
    if (!supported.test(key)) continue;
    const raw = assignment[2]!.trim();
    if (/^['"]/.test(raw)) {
      const quoted = /^(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*(?:#.*)?$/.exec(raw);
      if (quoted) values[key] = quoted[2] ?? quoted[1]!.replace(/\\(["\\])/g, '$1');
    } else {
      const value = raw.replace(/(?:^|\s+)#.*$/, '');
      if (!/[$\x60;|<>]|&&/.test(value)) values[key] = value;
    }
  }
  return values;
}

export function loadWorkerConfig(envFilePath?: string, overrides: NodeJS.ProcessEnv = process.env) {
  const base = join(homedir(), '.agentdesk');
  let file = '';
  try { file = readFileSync(envFilePath ?? join(base, 'relay.env'), 'utf8'); }
  catch (error) {
    if (envFilePath !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法读取 Worker 配置文件，请检查路径与权限');
    }
  }
  const env = parseWorkerEnv(file);
  for (const [name, value] of Object.entries(overrides)) {
    const key = normalize(name);
    if (value !== undefined && supported.test(key)) env[key] = value;
  }
  const id = NodeIdSchema.safeParse(env.AGENTDESK_NODE_ID ?? (process.platform === 'win32' ? 'local-win' : 'oci-phoenix'));
  if (!id.success) throw new Error('节点 ID 必须为 local-win 或 oci-phoenix');
  const directory = env.AGENTDESK_WORKER_DATA_DIR ?? join(base, 'worker');
  if (!directory.trim() || /[\x00-\x1f]/.test(directory)) throw new Error('Worker 数据目录无效');
  const url = env.AGENTDESK_RELAY_URL;
  if (!url || /[?#\s]/.test(url)) throw new Error('请填写有效的主控地址，不含查询参数或片段');
  const token = env.AGENTDESK_WORKER_TOKEN || env.AGENTDESK_RELAY_TOKEN;
  if (!token || !/^[\x21-\x7e]+$/.test(token) || token.includes(',')) {
    throw new Error('请配置有效的 Worker 令牌，不能包含空白或逗号');
  }
  let relay;
  try { relay = relayFromEnv({ ...env, AGENTDESK_RELAY_TOKEN: token })!; }
  catch { throw new Error('Cloudflare Access 的客户端 ID 和密钥必须成对填写且格式有效'); }
  try {
    const target = relayConfig(relay);
    const remoteConsoleUrl = target.url.origin.replace(/^ws/, 'http');
    return { relay, nodeId: id.data, dataDir: resolve(directory), remoteConsoleUrl };
  } catch {
    throw new Error('远程主控地址需使用 wss:// 或 https://，地址中不能包含凭据');
  }
}
