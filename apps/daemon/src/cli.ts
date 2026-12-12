#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createDaemonServer } from './server.js';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: process.env.AGENTDESK_HOST },
    port: { type: 'string', default: process.env.AGENTDESK_PORT },
    'data-dir': { type: 'string', default: process.env.AGENTDESK_DATA_DIR },
    'web-dist': { type: 'string', default: process.env.AGENTDESK_WEB_DIST },
  },
});

// The server captures the relay credentials and MCP secrets and scrubs the startup environment.
const app = await createDaemonServer({
  authToken: process.env.AGENTDESK_DAEMON_AUTH_TOKEN,
  host: values.host, port: values.port === undefined ? undefined : Number(values.port),
  dataDir: values['data-dir'], webDistDir: values['web-dist'] ?? fileURLToPath(new URL('../../web/dist/', import.meta.url)),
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
