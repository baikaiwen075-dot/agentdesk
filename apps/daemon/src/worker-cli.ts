#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createWorkerClient } from './worker.js';

const { values } = parseArgs({
  options: {
    'node-id': { type: 'string' }, 'data-dir': { type: 'string' },
    'providers-dir': { type: 'string' }, 'relay-url': { type: 'string' },
  },
});
if (values['relay-url']) process.env.AGENTDESK_RELAY_URL = values['relay-url'];
const client = await createWorkerClient({
  nodeId: values['node-id'], dataDir: values['data-dir'], providersDir: values['providers-dir'],
});
const shutdown = () => { void client.close().catch(() => { process.exitCode = 1; }); };
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
