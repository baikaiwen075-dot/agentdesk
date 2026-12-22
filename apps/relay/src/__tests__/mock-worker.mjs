import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sessionId = 'worker-test';
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\r\n');
const reply = (id, result) => send({ id, result });
const message = text => send({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
const finish = id => reply(id, { stopReason: 'end_turn', usage: { input_tokens: 42, output_tokens: 8 } });
let pending;
let resumed = false;
for await (const line of createInterface({ input: process.stdin.setEncoding('utf8'), crlfDelay: Infinity })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/load') {
    if (params.sessionId !== sessionId || params.cwd !== process.cwd()) process.exit(8);
    resumed = true;
    reply(id, {});
  }
  if (method === 'session/new') reply(id, { sessionId });
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text.endsWith('hold')) { message('pid=' + process.pid); continue; }
    if (text.startsWith('只读产出物审阅')) {
      if (resumed || !text.includes('远端初稿') || existsSync('.mcp.json')) process.exit(7);
      message('未发现问题\n[VERDICT: PASS]');
      finish(id);
      continue;
    }
    if (text.endsWith('revise')) {
      if (!resumed || text !== 'revise' || readFileSync('AGENTS.md', 'utf8').includes('同一任务历史对话上下文')) process.exit(9);
      if (readFileSync('draft.md', 'utf8') !== '远端初稿' || !existsSync('large.bin')) process.exit(3);
      unlinkSync('large.bin');
      writeFileSync('draft.md', '远端初稿，已修订');
      finish(id);
      continue;
    }
    if (!readFileSync('AGENTS.md', 'utf8').includes('portable rule')
      || readFileSync('.agents/skills/demo/SKILL.md', 'utf8') !== '# demo'
      || readFileSync('.agents/skills/demo/doc/info.txt', 'utf8') !== 'portable text'
      || existsSync('.agents/skills/demo/.env') || existsSync('.agents/skills/demo/too-big.txt')
      || JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers.sample.env.KEY !== 'fixture-secret'
      || process.env.AGENTDESK_WORKER_TOKEN) process.exit(4);
    message('portable assets ready');
    pending = id;
    send({ id: 'unsafe', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'edit', title: 'Outside workspace', rawInput: { path: '../outside.txt' } },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } });
  }
  if (id === 'unsafe' && pending) {
    if (result.outcome.optionId !== 'no') process.exit(6);
    send({ id: 'edit', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'edit', title: 'Edit draft.md', rawInput: { path: 'draft.md' } },
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } });
  }
  if (id === 'edit' && pending) {
    if (result.outcome.optionId !== 'yes') process.exit(5);
    writeFileSync('draft.md', '远端初稿');
    writeFileSync('large.bin', Buffer.alloc(5 * 1024 * 1024, 0));
    writeFileSync('.env', 'never sync');
    finish(pending);
  }
}
