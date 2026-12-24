import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const daemon = 'http://127.0.0.1:4789';
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@agentdesk/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)) },
  },
  server: {
    // Keep Origin and Host paired for the daemon's same-origin guard.
    proxy: {
      '/api': { target: daemon, changeOrigin: false },
      '/ws': { target: daemon, changeOrigin: false, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
          if (id.includes('/node_modules/zod/')) return 'vendor-zod';
          if (id.includes('/node_modules/lucide-react/')) return 'vendor-icons';
        },
      },
    },
  },
});
