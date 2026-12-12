#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createDaemonServer } from './server.js';
import { relayFromEnv } from './relay-bridge.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: process.env.AGENTDESK_HOST },
    port: { type: 'string', default: process.env.AGENTDESK_PORT },
    'data-dir': { type: 'string', default: process.env.AGENTDESK_DATA_DIR },
    'web-dist': { type: 'string', default: process.env.AGENTDESK_WEB_DIST },
  },
});

const relay = relayFromEnv();
// Providers, Git hooks and verification commands inherit the daemon environment.
delete process.env.AGENTDESK_RELAY_TOKEN;
delete process.env.AGENTDESK_CF_ACCESS_CLIENT_ID;
delete process.env.AGENTDESK_CF_ACCESS_CLIENT_SECRET;
const app = await createDaemonServer({
  relay,
  host: values.host, port: values.port === undefined ? undefined : Number(values.port),
  dataDir: values['data-dir'], webDistDir: values['web-dist'] ?? fileURLToPath(new URL('../../web/dist/', import.meta.url)),
  resolveSecret: (name) => process.env['AGENTDESK_SECRET_' + name],
});

try {
  const address = await app.start();
  console.log('AgentDesk 服务已启动 ' + address);
  const shutdown = () => { void app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  await app.close();
  throw error;
}
