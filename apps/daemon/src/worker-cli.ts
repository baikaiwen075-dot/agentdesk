#!/usr/bin/env node
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadProviderManifests } from '@agentdesk/acp-runtime';
import { relayConfig } from './relay-bridge.js';
import { loadWorkerConfig } from './worker-env.js';
import { createWorkerClient } from './worker.js';

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  // Linux retains the PID of an exited process until its parent reaps it.
  if (process.platform === 'linux') {
    try { return !/\) Z /.test(readFileSync('/proc/' + pid + '/stat', 'utf8')); }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  }
  return true;
}

function claim(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, 'worker.pid');
  const own = String(process.pid);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(path, own, { flag: 'wx', mode: 0o600 });
      process.once('exit', () => {
        try {
          if (readFileSync(path, 'utf8') === own) unlinkSync(path);
        } catch { /* The lock was already removed. */ }
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      const previous = readFileSync(path, 'utf8');
      if (alive(Number(previous))) return false;
      if (readFileSync(path, 'utf8') === previous) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'env-file': { type: 'string' }, 'node-id': { type: 'string' }, 'data-dir': { type: 'string' },
      'providers-dir': { type: 'string' }, 'relay-url': { type: 'string' }, check: { type: 'boolean' },
    },
  });
  const env = { ...process.env };
  if (values['relay-url'] !== undefined) env.AGENTDESK_RELAY_URL = values['relay-url'];
  if (values['node-id'] !== undefined) env.AGENTDESK_NODE_ID = values['node-id'];
  if (values['data-dir'] !== undefined) env.AGENTDESK_WORKER_DATA_DIR = values['data-dir'];
  let config;
  try { config = loadWorkerConfig(values['env-file'], env); }
  catch (error) {
    console.error('配置有误，' + (error instanceof Error ? error.message : '请检查配置文件'));
    process.exitCode = 1;
    return;
  }
  const { nodeId, dataDir, relay, remoteConsoleUrl } = config;
  const { url, headers } = relayConfig(relay);
  const providersDir = values['providers-dir'] ?? process.env.AGENTDESK_PROVIDERS_DIR;
  if (values.check) {
    if (providersDir !== undefined) await loadProviderManifests(providersDir);
    console.log('配置检查通过，节点 ' + nodeId);
    console.log('目标 WebSocket ' + url.origin + url.pathname);
    console.log('PWA 控制台 ' + remoteConsoleUrl);
    console.log('Cloudflare Access ' + (headers ? '已启用' : '未启用'));
    console.log('数据目录 ' + dataDir);
    return;
  }
  if (!claim(dataDir)) {
    console.error('此数据目录已有 Worker 正在运行，请先停止旧实例。');
    process.exitCode = 1;
    return;
  }
  const starting = createWorkerClient({ nodeId, relay, dataDir, providersDir });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try { await (await starting).close(); }
    catch { process.exitCode = 1; }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await starting;
  if (!closing) console.log('Worker 已启动，正在连接主控，节点 ' + nodeId);
  process.once('exit', () => console.log('Worker 已退出，节点 ' + nodeId));
}

// Never echo command arguments, provider errors or configuration contents.
main().catch(() => {
  console.error('Worker 启动失败，请检查参数、数据目录权限和提供方配置。');
  process.exitCode = 1;
});
