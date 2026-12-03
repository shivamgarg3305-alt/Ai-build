import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { COMMON_SECURITY_HEADERS, HTML_CSP } from '../api/src/http/security-headers';

// F2.2 one origin. In development the browser talks only to Vite, which forwards /api to the local API, so the page
// and the API share one origin and the HttpOnly session cookie works with no CORS. In production the same origin
// serves both: the Worker (static assets + API) or the Node server with WEB_DIST_DIR.
// changeOrigin stays false: the API checks the browser's Origin header against APP_ORIGIN.
const api = { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } };

/**
 * F7: emits dist/sw.js from pwa/sw.js with a build id that changes whenever the app or a precached public file
 * changes, so the browser sees a new worker (and offers the update) after every new build. Production builds only:
 * the development server never registers a worker.
 */
function evieServiceWorker(): Plugin {
  const template = fileURLToPath(new URL('./pwa/sw.js', import.meta.url));
  const publicDir = fileURLToPath(new URL('./public', import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir).sort().flatMap((entry) => (statSync(join(dir, entry)).isDirectory() ? files(join(dir, entry)) : [join(dir, entry)]));
  return {
    name: 'evie-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const source = readFileSync(template, 'utf8');
      const hash = createHash('sha256').update(source);
      for (const name of Object.keys(bundle).sort()) hash.update(name);
      for (const file of files(publicDir)) hash.update(file.slice(publicDir.length)).update(readFileSync(file));
      const build = hash.digest('hex').slice(0, 16);
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: source.replaceAll('__EVIE_BUILD__', build) });
    },
  };
}

export default defineConfig({
  plugins: [react(), evieServiceWorker()],
  build: {
    // Never inline assets as data: URIs (the production CSP has no data:). Files are emitted and loaded from 'self'.
    assetsInlineLimit: 0,
  },
  server: { port: 5173, proxy: api },
  // `vite preview` serves the production build with the production headers (the dev server cannot: it needs HMR).
  preview: { port: 4173, proxy: api, headers: { ...COMMON_SECURITY_HEADERS, 'Content-Security-Policy': HTML_CSP } },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], setupFiles: ['src/test/setup.ts'] },
});
