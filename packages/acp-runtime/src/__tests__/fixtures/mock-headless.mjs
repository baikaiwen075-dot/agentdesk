const send = (body) => process.stdout.write(JSON.stringify(body) + '\r\n', 'utf8');
const { PYTHONUTF8, FORCE_COLOR, NO_COLOR, LANG, TEST_CONFIG } = process.env;
process.stderr.write('headless stderr\r\n');
process.stdout.write('headless noise\r\n');
send({ type: 'assistant', message: { usage: { input_tokens: 3, output_tokens: 1 }, content: [
  { type: 'text', text: JSON.stringify(process.argv.slice(2)) },
  { type: 'tool_use', id: 'env', name: 'env', input: { PYTHONUTF8, FORCE_COLOR, NO_COLOR, LANG, TEST_CONFIG, DSH_HOME: process.env.DSH_HOME } },
] } });
send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'env', content: 'ok' }] } });
send({ type: 'result', usage: { input_tokens: 3, output_tokens: 8, cache_read_input_tokens: 2 } });
