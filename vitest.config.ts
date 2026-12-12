import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@agentdesk/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
      '@agentdesk/git-worktree': fileURLToPath(new URL('./packages/git-worktree/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
  },
});
