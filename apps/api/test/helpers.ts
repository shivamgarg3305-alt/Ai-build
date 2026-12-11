import { nodeDocumentExtractor } from '../src/library/node-extractor';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { FIELD_REGISTRY, readEncryptedField, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import type { Database } from '../src/db/types';
import { CSRF_HEADER, CSRF_HEADER_VALUE, SESSION_COOKIE } from '@assistant/shared';
import { AiProviderRegistry } from '../src/ai/registry';
import type { AiGenerateRequest, AiGenerateResult, AiProvider } from '../src/ai/types';
import { createApp } from '../src/app';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import { loadConfig } from '../src/env';
import { InProcessJobRunner } from '../src/jobs/in-process';
import { createLogger } from '../src/logger';
import type { Services } from '../src/services';
import { DeletionJournal } from '../src/journal/deletion-journal';
import { JOURNAL_MIGRATIONS_DIR } from '../src/journal/node-journal';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const SECRET = 'test-secret-'.padEnd(48, 'x');
export const PASSWORD = 'correct horse battery staple';
/** Synthetic one-time setup token for tests (not a real credential). */
export const BOOTSTRAP = 'test-bootstrap-token-'.padEnd(48, 'b');
/** Tests run the real approved policy: 600,000 iterations is both the default and the enforced minimum. */
export const TEST_ITERATIONS = '600000';
export const TEST_IP = '198.51.100.7';
/** Synthetic throttle key (not a real credential), configured like production rather than the ephemeral fallback. */
export const THROTTLE_SECRET = 'test-throttle-key-'.padEnd(48, 't');
/** Synthetic trusted-device key (not a real credential). */
export const DEVICE_SECRET = 'test-device-key-'.padEnd(48, 'd');
/** F2.5 audit-chain key (its own secret, never shared with the others). */
export const AUDIT_SECRET = 'test-audit-key-'.padEnd(48, 'a');
/** Deletion-journal key (its own secret). Every test app has a journal (in memory) unless a test passes deletionJournal. */
export const JOURNAL_SECRET = 'test-journal-key-'.padEnd(48, 'j');

/** A fresh, migrated in-memory deletion journal (its own database, as in production). */
export function testJournal(keys = [{ id: 'j1', secret: JOURNAL_SECRET }]): DeletionJournal {
  const jdb = SqliteDatabase.open(':memory:');
  migrateSqlite(jdb, JOURNAL_MIGRATIONS_DIR);
  return new DeletionJournal(jdb, keys);
}
/** The app origin in tests (the development default). */
export const APP_ORIGIN = 'http://localhost:5173';
/** What the PAPPU web client sends on every state-changing request (F2.2 CSRF defence). */
export const CSRF_HEADERS: Record<string, string> = { origin: APP_ORIGIN, [CSRF_HEADER]: CSRF_HEADER_VALUE };

/** The session token from a response's Set-Cookie header (null when the response set no session cookie). */
export function sessionTokenOf(res: Response): string | null {
  for (const cookie of res.headers.getSetCookie()) {
    if (cookie.startsWith(`${SESSION_COOKIE}=`)) return cookie.slice(SESSION_COOKIE.length + 1).split(';')[0] || null;
  }
  return null;
}

/** The Cookie request header that carries a session token. */
export const sessionCookieHeader = (token: string): Record<string, string> => ({ cookie: `${SESSION_COOKIE}=${token}` });

export function createTestApp(options: { migrate?: boolean; dbPath?: string; env?: Record<string, string>; provider?: AiProvider; overrides?: Partial<Services> } = {}) {
  const created = createTestAppInner(SWEEP ? { ...options, env: { CONTENT_WRAP_KEYS: `sweep:${SWEEP_WRAP_SECRET}`, ...options.env } } : options);
  if (SWEEP) sweepApps.set(created.app, { db: created.services.db, services: created.services });
  return created;
}

function createTestAppInner(options: { migrate?: boolean; dbPath?: string; env?: Record<string, string>; provider?: AiProvider; overrides?: Partial<Services> } = {}) {
  const db = SqliteDatabase.open(options.dbPath ?? ':memory:');
  if (options.migrate !== false) migrateSqlite(db, MIGRATIONS_DIR);
  const logger = createLogger({ level: 'silent' });
  const ai = new AiProviderRegistry();
  if (options.provider) ai.register(options.provider);
  const services: Services = {
    config: loadConfig({ NODE_ENV: 'test', SESSION_SECRET: SECRET, BOOTSTRAP_TOKEN: BOOTSTRAP, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}`, DELETION_JOURNAL_KEYS: `j1:${JOURNAL_SECRET}`, DELETION_JOURNAL_PATH: ':memory:', PASSWORD_PBKDF2_ITERATIONS: TEST_ITERATIONS, APP_ORIGIN, ...options.env }),
    logger,
    db,
    ai,
    jobs: new InProcessJobRunner(logger, () => 1),
    // Tests choose the client address with a header; production entry points never read this header.
    clientIp: (c) => c.req.header('x-test-ip') ?? TEST_IP,
    deletionJournal: testJournal(),
    documentExtractor: nodeDocumentExtractor({ workerUrl: new URL('../src/library/extract-worker.ts', import.meta.url) }),
    ...options.overrides,
  };
  return { app: createApp(services), db, services };
}

/** A POST as the PAPPU web client sends it (with the CSRF headers). Pass `csrf: false` to send it without them. */
export function postJson(path: string, body: unknown, headers: Record<string, string> = {}, options: { csrf?: boolean } = {}) {
  return new Request(`http://test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(options.csrf === false ? {} : CSRF_HEADERS), ...headers },
    body: JSON.stringify(body),
  });
}

type Requester = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

function requireToken(res: Response): string {
  const token = sessionTokenOf(res);
  if (!token) throw new Error(`expected a session cookie (status ${res.status})`);
  return token;
}

/** Registers the owner account on a fresh app and returns its session token (from the HttpOnly cookie). */
export async function registerOwner(app: Requester): Promise<string> {
  const res = await app.request('/api/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...CSRF_HEADERS },
    body: JSON.stringify({ email: 'owner@example.test', displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP }),
  });
  const token = requireToken(res);
  if (SWEEP) await activateSweep(app);
  return token;
}

// ---- F10.6 dual-write sweep (opt-in: npm run test:dual-write-sweep -w @assistant/api) ------------------------------
// Runs the WHOLE existing suite with encrypted storage switched on: when a test registers the owner, synthetic keys are
// initialised and the state moves to 'backfilling', so every application write path then runs under dual-write and
// the database's dual_write_required rules. After each test every stored copy is decrypted and compared with its
// plaintext, and every value written after activation must have one. Synthetic keys only, generated per run.
// EVIE_DUAL_WRITE_SWEEP=verified (F10.8) goes on to backfill and verify, so every read is also served from the copies.
const SWEEP = process.env['EVIE_DUAL_WRITE_SWEEP'] === '1' || process.env['EVIE_DUAL_WRITE_SWEEP'] === 'verified';
const SWEEP_VERIFIED = process.env['EVIE_DUAL_WRITE_SWEEP'] === 'verified';
const SWEEP_WRAP_SECRET = toBase64Url(randomKeyBytes());
const covered = new Set<string>();
const sweepApps = new Map<unknown, { db: Database; services: Services; ownerId?: string; marks?: Map<string, number> }>();

async function activateSweep(app: Requester): Promise<void> {
  const entry = sweepApps.get(app);
  const binding = entry ? await entry.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1') : null;
  if (!entry || !binding || entry.ownerId) return;
  const { db, services } = entry;
  const wrapKeys = await loadServerWrappingKeys(services.config.contentWrapKeys);
  await initialiseKeyHierarchy({ db, auditKeys: services.config.auditKeys, userId: binding.user_id, now: new Date(), wrapKeys }, generateRecoveryKey());
  const marks = new Map<string, number>();
  for (const t of new Set(FIELD_REGISTRY.map((f) => f.table))) marks.set(t, (await db.first<{ m: number | null }>(`SELECT MAX(rowid) AS m FROM ${t}`))?.m ?? 0);
  await db.run("UPDATE encryption_state SET state = 'backfilling' WHERE id = 1 AND state = 'plaintext'");
  if (SWEEP_VERIFIED) {
    const keys = await loadKeyHierarchy({ db, userId: binding.user_id, wrapKeys });
    const bctx = { db, auditKeys: services.config.auditKeys, userId: binding.user_id, now: new Date() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    if (!(await verifyBackfill(bctx, keys)).ok) throw new Error('dual-write sweep: the fresh database did not verify');
  }
  entry.ownerId = binding.user_id;
  entry.marks = marks;
}

if (SWEEP) {
  afterEach(async () => {
    const problems: string[] = [];
    for (const { db, services, ownerId, marks } of sweepApps.values()) {
      if (!ownerId || !marks) continue;
      let keys;
      try {
        keys = await loadKeyHierarchy({ db, userId: ownerId, wrapKeys: await loadServerWrappingKeys(services.config.contentWrapKeys) });
      } catch {
        continue; // the database was closed or replaced by the test
      }
      for (const f of FIELD_REGISTRY) {
        const version = f.versionColumn ?? 'NULL';
        const rows = await db
          .all<{ rid: number; rowId: string; ownerId: string; v: number | null; plain: string | null; ct: string | null }>(
            `SELECT rowid AS rid, ${f.idColumn} AS rowId, ${f.ownerColumn} AS ownerId, ${version} AS v, ${f.column} AS plain, ${f.ctColumn} AS ct FROM ${f.table}`,
          )
          .catch(() => []);
        for (const row of rows) {
          const where = `${f.table}.${f.column} rowid ${row.rid}`;
          const empty = row.plain === null || row.plain === '';
          if (row.ct !== null && row.rid > (marks.get(f.table) ?? 0)) covered.add(`${f.table}.${f.column}`);
          if (row.ct === null) {
            if (!empty && row.rid > (marks.get(f.table) ?? 0) && row.ownerId === ownerId) problems.push(`${where}: written after activation without a copy`);
            continue;
          }
          if (empty) {
            problems.push(`${where}: copy on an empty value`);
            continue;
          }
          const plain = await readEncryptedField(keys, f, { rowId: String(row.rowId), ownerId: String(row.ownerId), recordVersion: row.v }, row.ct).catch(() => null);
          if (plain !== row.plain) problems.push(`${where}: copy does not decrypt to the plaintext`);
        }
      }
    }
    sweepApps.clear();
    const report = process.env['EVIE_DUAL_WRITE_SWEEP_REPORT'];
    if (report && covered.size > 0) appendFileSync(report, `${[...covered].join('\n')}\n`);
    covered.clear();
    if (problems.length > 0) throw new Error(`dual-write sweep: ${problems.join('; ')}`);
  });
}

export async function loginOwner(app: Requester): Promise<string> {
  const res = await app.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...CSRF_HEADERS },
    body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }),
  });
  return requireToken(res);
}

/** A small authenticated API caller, sending the session cookie and the CSRF headers like the web client. */
export function client(app: Requester, token: string) {
  return (method: string, path: string, body?: unknown) =>
    app.request(`/api/v1${path}`, {
      method,
      headers: {
        ...sessionCookieHeader(token),
        ...(method === 'GET' || method === 'HEAD' ? {} : CSRF_HEADERS),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

export const AI_KEY = 'test-key-not-a-real-credential-0123456789';

/** Live AI switched on, with limits and backoff relaxed so tests can focus on one behaviour at a time. */
export const AI_ACTIVE_ENV: Record<string, string> = {
  AI_ENABLED: 'true',
  GEMINI_API_KEY: AI_KEY,
  GEMINI_TERMS_REVIEWED: 'true',
  AI_RETRY_BACKOFF_MS: '1',
  AI_REQUESTS_PER_MINUTE: '1000',
  AI_REQUESTS_PER_DAY: '100000',
  AI_TOKENS_PER_DAY: '100000000',
};

type Handler = (request: AiGenerateRequest, call: number) => Promise<AiGenerateResult> | AiGenerateResult;

/** A scripted stand-in for the Gemini provider that records exactly what it was sent. */
export function fakeProvider(handler?: Handler) {
  const requests: AiGenerateRequest[] = [];
  const provider: AiProvider = {
    name: 'gemini',
    async generate(request) {
      requests.push(request);
      return (handler ?? (() => ({ text: 'Understood, Sir.', model: 'gemini-test-1', usage: { inputTokens: 120, outputTokens: 30 }, finishReason: 'stop' as const })))(request, requests.length);
    },
  };
  return { provider, requests };
}
