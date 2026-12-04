import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// F2.2 production-browser security tests (F2 v2.1 §4 test 2, v2.2 §2). Run with `npm run test:browser` from the repo
// root, which builds the PWA first (and runs the production asset check).
//
// The server is the REAL Node entry point (apps/api/src/node.ts) serving the PRODUCTION build (apps/web/dist) and the
// API from one origin with the exact production headers, on a throwaway database with synthetic secrets. No personal
// data, no network beyond loopback, AI disabled.
export const PORT = 4317;
export const APP_ORIGIN = `http://localhost:${PORT}`;
/** The same server under another hostname: a DIFFERENT origin (and site), used as the cross-site attacker page. */
export const OTHER_ORIGIN = `http://127.0.0.1:${PORT}`;
export const BOOTSTRAP_TOKEN = 'e2e-synthetic-bootstrap-token-'.padEnd(48, 'b');
export const DB_DIR = process.env.PAPPU_E2E_DB_DIR ?? mkdtempSync(join(tmpdir(), 'pappu-e2e-'));
process.env.PAPPU_E2E_DB_DIR = DB_DIR; // the config is evaluated again in each worker: keep one directory
export const DATABASE_PATH = join(DB_DIR, 'e2e.db');

const serverEnv: Record<string, string> = {
  NODE_ENV: 'development', // plain http is allowed only on loopback outside production; headers are identical
  LOG_LEVEL: 'error',
  API_HOST: '127.0.0.1',
  API_PORT: String(PORT),
  APP_ORIGIN,
  WEB_DIST_DIR: '../web/dist',
  DATABASE_PATH,
  STORAGE_DIR: join(DB_DIR, 'storage'),
  SESSION_SECRET: 'e2e-synthetic-session-secret-'.padEnd(48, 's'),
  THROTTLE_KEYS: `t1:${'e2e-synthetic-throttle-key-'.padEnd(48, 't')}`,
  DEVICE_KEYS: `d1:${'e2e-synthetic-device-key-'.padEnd(48, 'd')}`,
  AUDIT_KEYS: `a1:${'e2e-synthetic-audit-key-'.padEnd(48, 'a')}`,
  // The deletion journal: its own key and its own file, in a different directory from the database (section 12).
  DELETION_JOURNAL_KEYS: `j1:${'e2e-synthetic-journal-key-'.padEnd(48, 'j')}`,
  DELETION_JOURNAL_PATH: join(DB_DIR, 'journal', 'deletion-journal.db'),
  BOOTSTRAP_TOKEN,
  AI_ENABLED: 'false',
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  timeout: 60_000,
  use: {
    baseURL: APP_ORIGIN,
    trace: 'off',
    // localhost always resolves to the IPv4 loopback the server listens on. Fake media devices let the
    // Permissions-Policy test tell "refused by policy" apart from "no microphone attached".
    launchOptions: { args: ['--host-resolver-rules=MAP localhost 127.0.0.1', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: /mobile\.spec\.ts/ },
    // F7 phone layouts. EMULATED in Chromium (viewport, touch, device scale, user agent): not real devices. Android
    // Chrome is Chromium, so this is close; iPhone Safari is WebKit, which is not installed here, so the iPhone project
    // checks layout at iPhone size only, not Safari's engine. Real-device checks are still required (docs/CROSS_DEVICE.md).
    { name: 'android-emulated', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec\.ts/, dependencies: ['chromium'] },
    {
      name: 'iphone-size-emulated-in-chromium',
      use: { ...devices['iPhone 13'], browserName: 'chromium', defaultBrowserType: 'chromium' },
      testMatch: /mobile\.spec\.ts/,
      dependencies: ['chromium'],
    },
  ],
  webServer: {
    command: 'npx tsx src/db/migrate-cli.ts && npx tsx src/node.ts',
    cwd: '../api',
    url: `${OTHER_ORIGIN}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: serverEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
