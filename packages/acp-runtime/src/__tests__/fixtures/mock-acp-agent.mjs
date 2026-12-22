import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

let sessionId = 'provider-session';
const supportsLoad = process.argv.includes('--supports-load');
const supportsResume = process.argv.includes('--supports-resume');
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\r\n', 'utf8');
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, details) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...details } },
});
const usage = { input_tokens: 23, output_tokens: 7, cache_read_tokens: 4, cachedWriteTokens: 2 };
const lines = createInterface({ input: process.stdin.setEncoding('utf8'), crlfDelay: Infinity });
const toolCallId = 'tool-1';
let pending;
let grandchild;

function prompt(id, params) {
  const value = params.prompt[0]?.text;
  if (value === 'hang') return;
  if (value.startsWith('stop:')) return reply(id, { stopReason: value.slice(5) });
  if (value === 'patch') {
    update('agent_message_chunk', { text: JSON.stringify([process.env.DSH_HOME, ...process.argv.slice(2)]) });
    return reply(id, {});
  }
  if (value === 'meter') {
    for (const amount of [0.25, 0.25, 0.125, 0.75]) {
      update('usage_update', { size: 8192, used: 123, cost: { currency: 'USD', amount } });
    }
    return reply(id, { stopReason: 'end_turn' });
  }
  if (params.prompt[0]?.type !== 'text' || typeof value !== 'string') throw new Error('Expected text prompt');
  process.stderr.write('诊断 stderr\r\n', 'utf8');
  process.stdout.write('noise on stdout\r\n', 'utf8');
  if (process.argv.includes('--tree') && !grandchild) {
    grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      shell: false, windowsHide: true, stdio: 'ignore', env: process.env,
    });
    process.stderr.write('tree ' + process.pid + ' ' + grandchild.pid + '\r\n');
  }
  update('agent_message_chunk', { content: { type: 'text', text: value } });
  update('agent_thought_chunk', { content: { type: 'text', text: '思考' } });
  update('plan', { entries: [{ content: '计划', status: 'in_progress' }] });
  const tool = { toolCallId, title: 'Edit file', kind: 'edit', rawInput: { file_path: 'src/app.ts' } };
  if (value === 'outside') {
    tool.locations = [{ path: 'docs/other.ts' }];
  } else if (value === 'danger') {
    Object.assign(tool, { title: 'Run', kind: 'execute', rawInput: { command: ['git', 'push', '--force'] } });
  }
  update('tool_call', tool);
  pending = id;
  send({
    id: 'permission-1', method: 'session/request_permission',
    params: {
      sessionId, toolCall: tool,
      options: process.argv.includes('--allow-always') ? [
        { optionId: 'persist', name: 'Always', kind: 'allow_always' },
      ] : process.argv.includes('--reject-always') ? [
        { optionId: 'never', name: 'Never', kind: 'reject_always' },
      ] : [
        { optionId: 'persist', name: 'Always', kind: 'allow_always' },
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  update('agent_message_chunk', { content: { type: 'text', text: 'waiting' } });
}

for await (const line of lines) {
  const { jsonrpc, id, method, params, result } = JSON.parse(line);
  if (jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC');
  if (method === 'initialize') {
    const { fs, terminal } = params.clientCapabilities;
    if (params.protocolVersion !== 1 || fs?.readTextFile || fs?.writeTextFile || terminal) {
      throw new Error('Invalid capabilities');
    }
    const inherited = Object.keys(process.env).filter((key) =>
      /^AGENTDESK_(?:SECRET_|RELAY_TOKEN|CF_ACCESS_CLIENT_|DAEMON_AUTH_TOKEN)/i.test(key));
    const agentCapabilities = {
      ...(supportsLoad && { loadSession: true }),
      ...(supportsResume && { sessionCapabilities: { resume: {} } }),
    };
    reply(id, { protocolVersion: 1, agentCapabilities, received: params.clientCapabilities, inherited });
  } else if (method === 'session/load' || method === 'session/resume') {
    if (method !== (supportsLoad ? 'session/load' : 'session/resume') || !supportsLoad && !supportsResume
      || params.cwd !== process.cwd() || !Array.isArray(params.mcpServers) || params.mcpServers.length) {
      throw new Error('Invalid restore request');
    }
    if (process.argv.includes('--fail-load')) {
      send({ id, error: { code: -32000, message: 'Unknown session' } });
      continue;
    }
    sessionId = params.sessionId;
    if (method === 'session/load') {
      update('agent_message_chunk', { content: { type: 'text', text: 'historical output' } });
      update('usage_update', { size: 8192, used: 512, cost: { currency: 'USD', amount: 9 } });
    }
    reply(id, {});
  } else if (method === 'session/new') {
    if (process.cwd() !== params.cwd || !Array.isArray(params.mcpServers)) throw new Error('Invalid new session');
    reply(id, { sessionId });
  } else if (method === 'session/prompt' && params.sessionId === sessionId) {
    if (params.prompt[0].text === 'exit') process.exit(3);
    prompt(id, params);
  } else if (method === 'session/cancel' && params.sessionId === sessionId) {
    if (pending) reply(pending, { stopReason: 'cancelled' });
    pending = undefined;
  } else if (id === 'permission-1' && pending) {
    const { outcome, optionId } = result.outcome;
    const output = process.argv.some((arg) => arg.endsWith('-always')) ? result
      : outcome === 'selected' ? optionId : 'cancelled';
    update('tool_call_update', { toolCallId, rawOutput: output, status: output === 'yes' ? 'completed' : 'failed' });
    if (!process.argv.includes('--final-only')) update('usage_update', { usage });
    reply(pending, { stopReason: 'end_turn', usage: { inputTokens: 23, outputTokens: 7, cachedReadTokens: 4, cacheWriteTokens: 2 } });
    pending = undefined;
  } else {
    send({ id, error: { code: -32601, message: 'Invalid method' } });
  }
}
