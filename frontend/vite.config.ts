import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const hubProxyTarget =
  process.env.VITE_HUB_PROXY_TARGET ?? 'http://127.0.0.1:4318';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5179,
    strictPort: false,
    proxy: {
      '/api': {
        target: hubProxyTarget,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            if (proxyReq.getHeader('origin')) {
              proxyReq.setHeader('origin', hubProxyTarget);
            }
          });
        },
      },
      '/open': {
        target: hubProxyTarget,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: true,
  },
});
