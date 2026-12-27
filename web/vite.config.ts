import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api/terminal': { target: 'ws://127.0.0.1:3060', ws: true },
      '/api': 'http://127.0.0.1:3060',
    },
  },
  build: {
    outDir: path.resolve(root, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      output: { manualChunks: { 'editor-view': ['@codemirror/view'] } },
    },
  },
});
