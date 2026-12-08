import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { fileURLToPath } from 'node:url';

/**
 * Vývoj IDE: UI na 127.0.0.1:5173, /api a /ws proxy na backend 127.0.0.1:4171.
 * Host i Origin zůstávají localhost:5173 (changeOrigin: false) – backend je v dev režimu povoluje.
 */
const backendPort = Number(process.env.WSL_STUDIO_PORT || 4171);
const vitePort = Number(process.env.WSL_STUDIO_VITE_PORT || 5173);

export default defineConfig({
  plugins: [preact()],
  resolve: {
    alias: {
      '@wsls/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: vitePort,
    strictPort: true,
    proxy: {
      '/api': { target: `http://127.0.0.1:${backendPort}`, changeOrigin: false },
      '/ws': { target: `ws://127.0.0.1:${backendPort}`, ws: true, changeOrigin: false },
    },
  },
  preview: { host: '127.0.0.1', port: vitePort, strictPort: true },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    // Monaco (~4,1 MB) je samostatný, líně načítaný chunk – lokální IDE, ne veřejný web.
    chunkSizeWarningLimit: 4500,
  },
});
