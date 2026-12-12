import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sessionId = 'mock-provider-session';
const git = (...args) => execFileSync('git', args, {
  encoding: 'utf8', shell: false, windowsHide: true,
  env: { ...process.env, LANG: 'en_US.UTF-8', PYTHONUTF8: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
});
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\r\n');
const reply = (id, result) => send({ id, result });
const message = (text) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const finish = (id) => reply(id, { stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 10 } });
let pending;
let first = true;
for await (const line of createInterface({ input: process.stdin.setEncoding('utf8'), crlfDelay: Infinity })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') reply(id, { sessionId });
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text.startsWith('Read-only planning')) {
      const spec = { projectId: 'untrusted', subtasks: ['a', 'b'].map((name) => ({
        id: name, title: name, prompt: name, providerId: 'mock', writeScope: ['same'],
      })) };
      message('```json\n' + JSON.stringify(spec) + '\n```');
      finish(id);
      continue;
    }
    if (text.startsWith('Read-only code review')) {
      if (!text.includes('diff --git') || !text.includes('+written')) process.exit(4);
      message('Reviewed the unified diff');
      finish(id);
      continue;
    }
    if (first) {
      const status = git('status', '--porcelain');
      if (status || !existsSync(process.env.CODEX_CONFIG) || !readFileSync('AGENTS.md', 'utf8').includes('Task contract')) {
        process.exit(5);
      }
      message('clean checkout');
      first = false;
    }
    if (text === 'no changes') { finish(id); continue; }
    if (text === 'broken') process.exit(3);
    if (text === 'dependent' && !existsSync('parent.txt')) process.exit(7);
    if (!/^[a-z]+$/.test(text)) process.exit(6);
    const path = text + '.txt';
    pending = { id, path };
    send({ id: 'tool', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'edit', title: 'Edit ' + path, rawInput: { path } },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } });
  }
  if (id === 'tool' && pending) {
    if (result.outcome.optionId === 'yes') writeFileSync(pending.path, 'written\n');
    if (pending.path === 'committed.txt') {
      git('add', '--', pending.path);
      git('commit', '-qm', 'agent commit');
    }
    message('finished ' + pending.path);
    finish(pending.id);
    pending = undefined;
  }
}
