import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

// The UI is a plain web app. The hub serves the built files from dist/ui, so the same
// bundle is used by the desktop widget today and by the phone web app later.
export default defineConfig({
  root: path.join(root, 'src/ui'),
  base: './',
  plugins: [react()],
  build: {
    outDir: path.join(root, 'dist/ui'),
    emptyOutDir: true,
  },
  server: {
    port: 5183,
    // `npm run dev:ui` talks to a hub that is already running on its default port.
    proxy: { '/api': 'http://127.0.0.1:47615' },
  },
});
