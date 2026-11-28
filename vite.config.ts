import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_BASE lets you serve the app from a sub-path (e.g. GitHub Pages: "/arcada-planner/").
// The self-hosted server serves it from the root, which is the default.
export default defineConfig({
  plugins: [react()],
  base: process.env.VITE_BASE ?? '/',
  server: {
    // `npm run dev` + `npm run dev:server` → live collaboration while developing
    proxy: {
      '/ws': { target: 'ws://localhost:8080', ws: true },
      '/api': 'http://localhost:8080',
    },
  },
});
