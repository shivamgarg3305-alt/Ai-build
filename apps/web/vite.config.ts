import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { COMMON_SECURITY_HEADERS, HTML_CSP } from '../api/src/http/security-headers';

// F2.2 one origin. In development the browser talks only to Vite, which forwards /api to the local API, so the page
// and the API share one origin and the HttpOnly session cookie works with no CORS. In production the same origin
// serves both: the Worker (static assets + API) or the Node server with WEB_DIST_DIR.
// changeOrigin stays false: the API checks the browser's Origin header against APP_ORIGIN.
const api = { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } };

export default defineConfig({
  plugins: [react()],
  build: {
    // Never inline assets as data: URIs (the production CSP has no data:). Files are emitted and loaded from 'self'.
    assetsInlineLimit: 0,
  },
  server: { port: 5173, proxy: api },
  // `vite preview` serves the production build with the production headers (the dev server cannot: it needs HMR).
  preview: { port: 4173, proxy: api, headers: { ...COMMON_SECURITY_HEADERS, 'Content-Security-Policy': HTML_CSP } },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], setupFiles: ['src/test/setup.ts'] },
});
