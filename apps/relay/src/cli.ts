#!/usr/bin/env node
import { createRelayServer } from './server.js';

try {
  const app = await createRelayServer();
  try {
    const address = await app.start();
    console.log('AgentDesk 中继已启动 ' + address);
    const shutdown = () => { void app.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    await app.close();
    throw error;
  }
} catch {
  console.error('AgentDesk 中继启动失败，请检查监听地址、端口和 RELAY_* 凭据配置。');
  process.exitCode = 1;
}
