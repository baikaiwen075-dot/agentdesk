import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@agentdesk/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
      '@agentdesk/git-worktree': fileURLToPath(new URL('./packages/git-worktree/src/index.ts', import.meta.url)),
      '@agentdesk/config-compiler': fileURLToPath(new URL('./packages/config-compiler/src/index.ts', import.meta.url)),
      '@agentdesk/acp-runtime': fileURLToPath(new URL('./packages/acp-runtime/src/index.ts', import.meta.url)),
      '@agentdesk/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@agentdesk/relay-protocol': fileURLToPath(new URL('./packages/relay-protocol/src/index.ts', import.meta.url)),
      '@agentdesk/daemon': fileURLToPath(new URL('./apps/daemon/src/index.ts', import.meta.url)),
      '@agentdesk/relay': fileURLToPath(new URL('./apps/relay/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}', 'apps/*/src/**/*.test.{ts,tsx}'],
  },
});
