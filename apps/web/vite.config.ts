import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rawCdnBase = process.env.VITE_CDN_BASE?.trim();
const base = rawCdnBase ? (rawCdnBase.endsWith('/') ? rawCdnBase : `${rawCdnBase}/`) : '/';

export default defineConfig({
  base,
  plugins: [react(), tailwindcss()],
  build: {
    sourcemap: 'hidden',
  },
  server: {
    port: 5173,
    host: true,
  },
});
