// F10.12 Stage B: purge-ready schema (migration 0024) on the guarded rebuild path. Synthetic data and synthetic keys
// only; no network. Nothing here commits encryption or purges plaintext in any real database: commitment and purges
// happen only inside throwaway test databases, to prove the rules that a later stage will rely on.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionResponseSchema, operatorPrepareResponseSchema, type ActionInfo } from '@assistant/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange, renameConversation } from '../src/assistant/conversations';
import { claimRequest, clearExpiredRequestHashes, requestHash, requestInput } from '../src/assistant/exchange-requests';
import { addPreference, savePersonalitySettings } from '../src/assistant/store';
import { verifyAuditChain } from '../src/auth/audit';
import { issueDevice } from '../src/auth/devices';
import { createSession } from '../src/auth/sessions';
import { claimExecution } from '../src/control/actions';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { createBackup, setupBackupKeys, type BackupEnv } from '../src/crypto/backup';
import { FIELD_REGISTRY, rollbackBackfill, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import { restoreBackup } from '../src/crypto/restore';
import { runSchemaMigrate, SCHEMA_CONFIRM } from '../src/crypto/schema-migrate';
import { migrateSqlite, RebuildRefused } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { SessionKey } from '../src/env';
import type { Database } from '../src/db/types';
import type { DeletionJournal } from '../src/journal/deletion-journal';
import { collectEvidence } from '../src/journal/evidence';
import { acquireMaintenanceLock } from '../src/journal/locks';
import { openNodeJournal } from '../src/journal/node-journal';
import { addVersion, createEntity, createLink, deleteEntity } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory, type VaultContext } from '../src/memory/vault';
import { setPreferences } from '../src/notifications/service';
import { client, createTestApp, CSRF_HEADERS, MIGRATIONS_DIR, PASSWORD, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit } from './commitment-fixture';

const START = Date.parse('2026-12-04T12:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const M24 = '0024_purge_ready_rebuild.sql';
const SHARING_TABLES = ['memories', 'life_entities'];
const SQL24 = readFileSync(join(MIGRATIONS_DIR, M24), 'utf8');
const directive = (key: string) => (SQL24.split('\n').find((l) => l.startsWith(`-- evie:${key} `)) ?? '').slice(`-- evie:${key} `.length).split(',').filter(Boolean);
const REBUILT = directive('tables');
const REPLACED = directive('replace');
const ADDED = directive('add');
// Objects added by later migrations (applied after 0024 in the same run): 0025's insert-time derived-value rules.
const LATER_ADDED = ['life_entities_commitment_derived_insert', 'memories_commitment_derived_insert', 'memories_sharing_tombstone', 'life_entities_sharing_tombstone', 'memories_sharing_insert', 'life_entities_sharing_insert'];
/** Migration 0027 (family accounts): new tables and their indexes and triggers, after the rebuild. */
const LATER_TABLES = ['family_members', 'family_sessions', 'library_items', 'library_versions', 'goal_reviews', 'proactive_events', 'proactive_runs', 'owner_reminders', 'owner_reminder_versions', 'reminder_deliveries'];
const LATER_TABLE_OBJECTS = [
  ...LATER_TABLES, 'sqlite_autoindex_family_members_1', 'sqlite_autoindex_family_members_2', 'sqlite_autoindex_family_members_3', 'idx_family_members_user', 'family_members_owner_only', 'family_members_no_delete',
  'family_members_change', 'family_members_dual_write_insert', 'family_members_dual_write_update', 'family_members_end_sessions', 'sqlite_autoindex_family_sessions_1', 'sqlite_autoindex_family_sessions_2',
  'idx_family_sessions_member', 'family_sessions_insert', 'family_sessions_change',
  // Migration 0028 (knowledge library).
  'sqlite_autoindex_library_items_1', 'idx_library_items_user', 'library_items_owner_only', 'library_items_no_delete', 'library_items_change', 'library_items_dual_write_insert', 'library_items_dual_write_update',
  'sqlite_autoindex_library_versions_1', 'sqlite_autoindex_library_versions_2', 'library_versions_insert', 'library_versions_no_delete', 'library_versions_append_only', 'library_versions_dual_write_insert', 'library_versions_dual_write_update',
  // Migration 0030 (library original files).
  'library_versions_original_insert', 'library_versions_original_erased',
  // Migration 0031 (goal reviews).
  // Migration 0033 (proactive notifications).
  'sqlite_autoindex_proactive_events_1', 'sqlite_autoindex_proactive_events_2', 'proactive_events_owner_only', 'proactive_events_no_delete', 'proactive_events_final', 'sqlite_autoindex_proactive_runs_1',
  'sqlite_autoindex_owner_reminders_1', 'idx_owner_reminders_due', 'owner_reminders_owner_only', 'owner_reminders_no_delete', 'owner_reminders_history',
  'sqlite_autoindex_owner_reminder_versions_1', 'sqlite_autoindex_owner_reminder_versions_2', 'idx_owner_reminder_versions_user', 'owner_reminder_versions_sequence', 'owner_reminder_versions_no_delete',
  'owner_reminder_versions_append_only', 'owner_reminder_versions_dual_write_insert', 'owner_reminder_versions_dual_write_update',
  'sqlite_autoindex_reminder_deliveries_1', 'sqlite_autoindex_reminder_deliveries_2', 'idx_reminder_deliveries_reminder', 'reminder_deliveries_owner_only', 'reminder_deliveries_no_delete', 'reminder_deliveries_final',
  'sqlite_autoindex_goal_reviews_1', 'idx_goal_reviews_user', 'goal_reviews_owner_only', 'goal_reviews_new', 'goal_reviews_no_delete', 'goal_reviews_append_only', 'goal_reviews_dual_write_insert', 'goal_reviews_dual_write_update',
];
/** Rows of a rebuilt table without the columns later migrations add (0026 sharing: always 'private' on existing rows). */
const withoutLaterColumns = (t: string, rows: unknown[]) =>
  SHARING_TABLES.includes(t)
    ? rows.map((r) => { const { sharing, ...rest } = r as Record<string, unknown>; expect(sharing).toBe('private'); return rest; })
    : t === 'integration_connections'
      ? rows.map((r) => { const { failure_code, last_failure_at, consecutive_failures, ...rest } = r as Record<string, unknown>; expect([failure_code, last_failure_at, consecutive_failures]).toEqual([null, null, 0]); return rest; })
      : rows;
/** Migration 0029 (integration health): columns added to integration_connections after the rebuild. */
const HEALTH_COLUMNS = ['failure_code TEXT', 'last_failure_at TEXT', 'consecutive_failures INTEGER NOT NULL DEFAULT 0'];
const CROSS_TABLE = ['attachments_same_owner_insert', 'attachments_same_owner_update', 'sessions_same_owner_insert', 'sessions_same_owner_update', 'memory_versions_source_conversation_deleted', 'life_links_insert', 'action_executions_new'];
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source' } };
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'evie-f1012b-'));
  temps.push(d);
  return d;
};

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.12 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

/** A migrations directory with every migration before `before` (a database as it was before 0024). */
function migrationsBefore(before: string) {
  const dir = tempDir();
  for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith('.sql') && f < before) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  return { dir, add: (file: string) => copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file)) };
}

/**
 * The owner's synthetic world on a FILE database migrated only up to 0023 (pre-Stage-B), with the deletion journal,
 * content keys and backup keys configured as in production, and data in every one of the 16 tables 0024 rebuilds.
 */
async function preWorld(options: { encrypt?: boolean } = {}) {
  const dir = tempDir();
  const dbPath = join(dir, 'data', 'primary.db');
  const jpath = join(dir, 'journal', 'deletion-journal.db');
  const storage = join(dir, 'storage');
  mkdirSync(join(dir, 'data'), { recursive: true });
  mkdirSync(storage, { recursive: true });
  const m = migrationsBefore('0024');
  const pre = SqliteDatabase.open(dbPath);
  migrateSqlite(pre, m.dir);
  // (Fixture shim: today's application code reads the family-sharing column of migration 0026. While this pre-0024
  // world is filled through that code the column exists; it is dropped again below, before anything is measured, so
  // the database is exactly the 0023 schema the rebuild is tested on.)
  for (const t of SHARING_TABLES) await pre.run(`ALTER TABLE ${t} ADD COLUMN sharing TEXT NOT NULL DEFAULT 'private'`);
  // (Likewise the family-members table of migration 0027, which today's backfill and verification read: an empty
  // stand-in while the world is filled, dropped again below.)
  await pre.run('CREATE TABLE family_members (id TEXT PRIMARY KEY, user_id TEXT, label TEXT, label_ct TEXT)');
  // (And the knowledge library of migration 0028, read by the same code: empty stand-ins, dropped below.)
  await pre.run("CREATE TABLE library_items (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, title_ct TEXT, status TEXT, erased_at TEXT)");
  await pre.run('CREATE TABLE library_versions (id TEXT PRIMARY KEY, user_id TEXT, version INTEGER, content TEXT, content_ct TEXT, source_name TEXT, source_name_ct TEXT, original TEXT, original_ct TEXT, original_type TEXT, original_image_type TEXT)');
  // (And the goal reviews of migration 0031: an empty stand-in, dropped below.)
  await pre.run('CREATE TABLE goal_reviews (id TEXT PRIMARY KEY, user_id TEXT, observations TEXT, observations_ct TEXT, status TEXT, erased_at TEXT)');
  // (And the owner reminder versions of migration 0034: an empty stand-in, dropped below.)
  await pre.run('CREATE TABLE owner_reminder_versions (id TEXT PRIMARY KEY, user_id TEXT, text TEXT, text_ct TEXT)');
  // (And the integration health columns of migration 0029, read by the same code; dropped below.)
  for (const c of HEALTH_COLUMNS) await pre.run(`ALTER TABLE integration_connections ADD COLUMN ${c}`);
  await pre.close();
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const wrap = `w1:${toBase64Url(randomKeyBytes())}`;
  const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
  const backupKey = { id: 'b1', secret: toBase64Url(randomKeyBytes()) };
  const rk = generateRecoveryKey();
  let journal: DeletionJournal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }, clock.now()))!;
  let app = createTestApp({ dbPath, migrate: false, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
  let token = await registerOwner(app.app);
  const ownerId = (await app.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const wrapKeys = await loadServerWrappingKeys(app.services.config.contentWrapKeys);
  await initialiseKeyHierarchy({ db: app.db, auditKeys: app.services.config.auditKeys, userId: ownerId, now: clock.now(), wrapKeys }, rk);
  const config = { ...app.services.config, databasePath: dbPath, storageDir: storage, deletionJournal: { keys: [J1], path: jpath }, backup: { keys: [backupKey], dir: join(dir, 'backups', 'db'), journalDir: join(dir, 'backups', 'journal') } };
  const env = (over: { hook?: (p: string) => void } = {}): BackupEnv => ({ config, now: clock.now, platform: 'linux', ...(over.hook ? { hook: over.hook } : {}) });
  await setupBackupKeys(env(), rk);
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const reauth = async () => expect((await api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  const bctx = () => ({ db: app.db, auditKeys: app.services.config.auditKeys, userId: ownerId, now: clock.now() });
  const keys = () => loadKeyHierarchy({ db: app.db, userId: ownerId, wrapKeys });
  if (options.encrypt) {
    await startBackfill(bctx(), await keys());
  }
  // ---- data in all 16 tables (through the application wherever it can write them) ----
  const ctx: VaultContext = { db: app.db, auditKeys: app.services.config.auditKeys, userId: ownerId, now: clock.now() };
  const conv = crypto.randomUUID();
  await appendExchange(app.db, ownerId, { conversationId: conv, create: true, userMessage: 'Synthetic question', reply: { content: 'Synthetic answer', metadata: {} } } as never, clock.now());
  await renameConversation(app.db, ownerId, conv, 'Synthetic conversation');
  await addPreference(app.db, ownerId, 'Synthetic preference', clock.now());
  const personality = (await json('GET', '/assistant/personality')).body as { settings: Record<string, unknown> };
  await savePersonalitySettings(app.db, ownerId, personality.settings as never, clock.now());
  const prefs = (await json('GET', '/notifications/preferences')).body as { preferences: unknown };
  await setPreferences(app.db, app.services.config.auditKeys, ownerId, prefs.preferences as never, clock.now());
  await createSession(app.db, app.services.config.sessionKeys, ownerId, app.services.config.session, clock.now(), { deviceLabel: 'Synthetic device label' });
  await issueDevice(app.db, app.services.config.deviceKeys, ownerId, 'Synthetic trusted device', clock.now(), app.services.config.devices);
  const m1 = (await createMemory(ctx, { category: 'fact', content: 'Synthetic memory', subject: 'owner', attribute: 'colour', evidence, status: 'active', change: 'created' })).memory;
  // The memory that points at a message: the silent ON DELETE SET NULL a naive rebuild of `messages` would apply.
  const msg = (await app.db.first<{ id: string }>('SELECT id FROM messages WHERE user_id = ? ORDER BY rowid LIMIT 1', [ownerId]))!.id;
  await app.db.run('UPDATE memories SET source_message_id = ? WHERE id = ?', [msg, m1.id]);
  await correctMemory(ctx, m1.id, { content: 'Synthetic memory corrected', reason: 'synthetic reason', evidence });
  const m2 = (await createMemory(ctx, { category: 'fact', content: 'Synthetic memory to delete', evidence, status: 'active', change: 'created' })).memory;
  const e1 = (await createEntity(ctx, { type: 'person', title: 'Synthetic person', note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(ctx, { type: 'person', title: 'Synthetic second person', evidence })).entity;
  await addVersion(ctx, e1.id, { change: 'corrected', title: 'Synthetic person corrected', evidence });
  await createLink(ctx, { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  await deleteMemory(ctx, m2.id);
  await deleteEntity(ctx, e2.id);
  await reauth();
  expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  const record = (await app.db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!;
  await reauth();
  expect((await json('DELETE', `/integrations/records/${record.id}`)).status).toBe(204);
  for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar'], ['prepare', 'preferences'], ['execute', 'preferences']]) expect((await json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const prepared = operatorPrepareResponseSchema.parse((await json('POST', '/operator/prepare', { request: 'Add an event called Synthetic team lunch on 2026-12-18 at 12:30', clientRequestId: crypto.randomUUID() })).body);
  const approved = actionResponseSchema.parse((await json('POST', `/actions/${prepared.action!.id}/approve`, { approvalToken: prepared.action!.approvalToken })).body).action as ActionInfo;
  expect((await json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id })).status).toBe(200);
  // One action left awaiting approval (its token must survive), one approved and not executed.
  const waiting = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic waiting' } })).body!['action'];
  const waitingSubmitted = (await json('POST', `/actions/${waiting.id}/submit`)).body!['action'] as ActionInfo;
  // exchange_requests (raw, as the pre-0024 claim wrote them).
  await app.db.run(
    "INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, request_mac, status, claim, created_at, updated_at) VALUES ('x1', ?, 'req-preworld1', ?, ?, 'failed', 'c', ?, ?)",
    [ownerId, 'e'.repeat(64), options.encrypt ? `hmac:v1:ik1:${'f'.repeat(64)}` : null, clock.now().toISOString(), clock.now().toISOString()],
  );
  // Rowid gaps and an explicit high rowid: a rebuild that renumbered rows would be caught.
  await addPreference(app.db, ownerId, 'Synthetic preference two', clock.now());
  await app.db.run('DELETE FROM user_preferences WHERE rowid = (SELECT MIN(rowid) FROM user_preferences)');
  if (!options.encrypt) await app.db.run("INSERT INTO user_preferences (rowid, id, user_id, text, created_at) VALUES (9000, 'pref-high', ?, 'Synthetic high rowid', ?)", [ownerId, clock.now().toISOString()]);
  if (options.encrypt) {
    await runBackfill(bctx(), await keys());
    expect((await verifyBackfill(bctx(), await keys())).ok).toBe(true);
  }
  for (const t of REBUILT) expect((await app.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n, t).toBeGreaterThan(0);
  for (const t of SHARING_TABLES) await app.db.run(`ALTER TABLE ${t} DROP COLUMN sharing`);
  await app.db.run('DROP TABLE family_members');
  await app.db.run('DROP TABLE library_items');
  await app.db.run('DROP TABLE library_versions');
  await app.db.run('DROP TABLE goal_reviews');
  await app.db.run('DROP TABLE owner_reminder_versions');
  for (const c of HEALTH_COLUMNS) await app.db.run(`ALTER TABLE integration_connections DROP COLUMN ${c.split(' ')[0]}`);
  const stop = async () => {
    await app.db.close().catch(() => undefined);
    await (journal.db as SqliteDatabase).close().catch(() => undefined);
  };
  const start = async () => {
    journal = (await openNodeJournal({ deletionJournal: { keys: config.deletionJournal.keys, path: jpath } }))!;
    app = createTestApp({ dbPath, migrate: false, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
    return app;
  };
  const signIn = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    if (res.status === 200) token = sessionTokenOf(res)!;
    return res.status;
  };
  return { dir, dbPath, jpath, clock, rk, wrap, ownerId, config, env, json, api, reauth, stop, start, signIn, keys, bctx, msg, m1, waiting: waitingSubmitted, migrations: m, get app() { return app; } };
}

/** Everything, independently of the runner's own check: every object's SQL, and every row with its rowid. */
async function fullSnapshot(db: Database) {
  const objects = new Map((await db.all<{ type: string; name: string; tbl_name: string; sql: string | null }>("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '_migrations'")).map((o) => [o.name, o]));
  const data: Record<string, unknown[]> = {};
  for (const t of [...objects.values()].filter((o) => o.type === 'table' && !o.name.startsWith('sqlite_'))) data[t.name] = await db.all(`SELECT rowid AS __rowid, * FROM "${t.name}" ORDER BY rowid`);
  return { objects, data };
}

// ---- the guarded runner -------------------------------------------------------------------------------------------

describe('F10.12 Stage B runner: a rebuild runs only on the guarded path', () => {
  it('a fresh database gets 0024 directly; a database with data is refused without the maintenance authorisation, unchanged', async () => {
    const fresh = SqliteDatabase.open(':memory:');
    expect(migrateSqlite(fresh, MIGRATIONS_DIR).applied).toContain(M24);
    const w = await preWorld();
    await w.stop();
    const db = SqliteDatabase.open(w.dbPath);
    const before = await fullSnapshot(db);
    let error: unknown;
    try {
      migrateSqlite(db, MIGRATIONS_DIR);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RebuildRefused);
    expect((error as RebuildRefused).code).toBe('rebuild_requires_maintenance_command');
    expect(await fullSnapshot(db)).toEqual(before);
    expect(await db.all('SELECT name FROM _migrations WHERE name = ?', [M24])).toEqual([]);
  });

  for (const encrypt of [false, true]) {
    it(`rebuilds all 16 tables preserving every row, rowid, foreign key and unchanged object byte for byte (${encrypt ? 'encrypted, verified' : 'plaintext'})`, async () => {
      const w = await preWorld({ encrypt });
      await w.stop();
      const db = SqliteDatabase.open(w.dbPath);
      const before = await fullSnapshot(db);
      const memoryLink = await db.first('SELECT id, source_message_id FROM memories WHERE source_message_id IS NOT NULL');
      expect(memoryLink).not.toBeNull();
      expect(migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } }).applied[0]).toBe(M24); // (then any later migration)
      const after = await fullSnapshot(db);
      // Data: every table, every row, every rowid, every value: identical (exchange_requests gains one empty column).
      for (const [t, rows] of Object.entries(before.data)) {
        const now = after.data[t]!;
        if (t === 'exchange_requests') expect(now.map((r) => { const { request_hash_cleared_at, ...rest } = r as Record<string, unknown>; expect(request_hash_cleared_at).toBeNull(); return rest; })).toEqual(rows);
        else expect(withoutLaterColumns(t, now), t).toEqual(rows);
      }
      expect(Object.keys(after.data).sort()).toEqual([...Object.keys(before.data), 'encryption_commitment', ...LATER_TABLES].sort());
      for (const t of LATER_TABLES) expect(after.data[t], t).toEqual([]);
      expect(await db.first('SELECT id, source_message_id FROM memories WHERE source_message_id IS NOT NULL')).toEqual(memoryLink);
      if (!encrypt) expect(after.data['user_preferences']!.some((r) => (r as { __rowid: number }).__rowid === 9000)).toBe(true);
      // Schema: exactly the declared differences.
      const changed = [...before.objects.values()].filter((o) => after.objects.get(o.name)?.sql !== o.sql).map((o) => o.name).sort();
      expect(changed).toEqual([...REBUILT, ...REPLACED, 'sqlite_autoindex_users_2'].sort());
      expect([...after.objects.keys()].filter((n) => !before.objects.has(n)).sort()).toEqual([...ADDED, ...LATER_ADDED, ...LATER_TABLE_OBJECTS].sort());
      for (const name of CROSS_TABLE) expect(after.objects.get(name), name).toEqual(before.objects.get(name));
      expect(REPLACED.filter((n) => CROSS_TABLE.includes(n))).toEqual([]);
      // Every trigger and index of every rebuilt table is back (same names), plus the declared new ones.
      for (const t of REBUILT) {
        const names = (m: typeof before.objects) => [...m.values()].filter((o) => o.tbl_name === t && o.type !== 'table').map((o) => o.name).sort();
        expect(names(after.objects).filter((n) => !ADDED.includes(n) && !LATER_ADDED.includes(n)), t).toEqual(names(before.objects).filter((n) => n !== 'sqlite_autoindex_users_2'));
      }
      // Integrity, foreign keys, pragmas back on, audit chain, encrypted storage.
      expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(await db.first('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
      expect(await db.first('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
      expect(await db.first('PRAGMA legacy_alter_table')).toEqual({ legacy_alter_table: 0 });
      expect((await verifyAuditChain(db, w.config.auditKeys)).status).toBe('verified');
      if (encrypt) {
        const keys = await loadKeyHierarchy({ db, userId: w.ownerId, wrapKeys: await loadServerWrappingKeys(w.config.contentWrapKeys) });
        expect((await verifyBackfill({ db, auditKeys: w.config.auditKeys, userId: w.ownerId, now: w.clock.now() }, keys, { promote: false })).ok).toBe(true);
      }
      expect(await db.all('SELECT * FROM encryption_commitment')).toEqual([]);
      await db.close();
      // The application works on the rebuilt database: sign in, read, the waiting action is approved by its token.
      await w.start();
      expect(await w.signIn()).toBe(200);
      expect(JSON.stringify((await w.json('GET', '/memories')).body)).toContain('Synthetic memory corrected');
      await w.reauth();
      expect((await w.json('POST', `/actions/${w.waiting.id}/approve`, { approvalToken: w.waiting.approvalToken })).status).toBe(200);
    });
  }

  /** A deliberately wrong rebuild migration in a copy of the migrations (the runner must refuse and roll back). */
  async function tampered(edit: (sql: string) => string) {
    const w = await preWorld();
    await w.stop();
    w.migrations.add(M24);
    writeFileSync(join(w.migrations.dir, M24), edit(SQL24));
    const db = SqliteDatabase.open(w.dbPath);
    const before = await fullSnapshot(db);
    let error: RebuildRefused | null = null;
    try {
      migrateSqlite(db, w.migrations.dir, { rebuild: { authorised: 'host_command' } });
    } catch (e) {
      error = e as RebuildRefused;
    }
    expect(await fullSnapshot(db)).toEqual(before);
    expect(await db.first('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
    expect(await db.all('SELECT name FROM sqlite_temp_master')).toEqual([]);
    await db.close();
    return error;
  }

  it('the verifier refuses an undeclared change, a lost trigger, a changed value and renumbered rowids, and rolls everything back', async () => {
    expect((await tampered((s) => s.replace(/CREATE TRIGGER memories_no_delete[\s\S]*?END;/, '')))!.message).toMatch(/rebuild_verification_failed: .*missing trigger memories_no_delete/);
    expect((await tampered((s) => `${s}\nUPDATE user_preferences SET created_at = 'x' WHERE rowid = (SELECT MIN(rowid) FROM user_preferences);\n`))!.message).toMatch(/data of user_preferences\.created_at/);
    expect((await tampered((s) => s.replace("CREATE INDEX idx_memories_key ON memories(user_id, subject, attribute);", 'CREATE INDEX idx_memories_key ON memories(user_id, subject);')))!.message).toMatch(/changed index idx_memories_key/);
    expect((await tampered((s) => `${s}\nCREATE INDEX idx_undeclared ON memories(created_at);\n`))!.message).toMatch(/unexpected new object idx_undeclared/);
  });

  it('rowids: a copy without the explicit rowid is refused when rows have gaps', async () => {
    const error = await tampered((s) => s.replace(/INSERT INTO user_preferences \(rowid, ([^)]*)\) SELECT rowid, /, 'INSERT INTO user_preferences ($1) SELECT '));
    expect(error!.message).toMatch(/data of user_preferences\.\w+ \(or its rowids\) differs/);
  });

  it('interruption at the start, between any two steps, or just before COMMIT leaves the database exactly as it was', async () => {
    const steps = SQL24.split('\n').filter((l) => l.startsWith('-- evie:step ')).length + 1;
    for (const point of ['begin', ...Array.from({ length: steps }, (_, i) => `step${i}`), 'before_commit']) {
      const w = await preWorld();
      await w.stop();
      const db = SqliteDatabase.open(w.dbPath);
      const before = await fullSnapshot(db);
      let n = 0;
      const hook = (p: string) => {
        const name = p === 'step' ? `step${n++}` : p;
        if (name === point) throw new Error(`simulated interruption at ${point}`);
      };
      expect(() => migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command', hook } }), point).toThrow(/rebuild_failed: .*simulated interruption/);
      expect(await fullSnapshot(db), point).toEqual(before);
      expect(await db.first('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
      // And it can then run to completion.
      expect(migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } }).applied[0]).toBe(M24); // (then any later migration)
      await db.close();
    }
  }, 300_000);

  it('a real crash (the process killed mid-transaction) leaves the database as it was, and the rebuild then completes', async () => {
    const w = await preWorld();
    await w.stop();
    const db0 = SqliteDatabase.open(w.dbPath);
    const before = await fullSnapshot(db0);
    await db0.close();
    const script = join(tempDir(), 'crash.mts');
    writeFileSync(script, `
import { SqliteDatabase } from '${join(MIGRATIONS_DIR, '../src/db/sqlite')}';
import { migrateSqlite } from '${join(MIGRATIONS_DIR, '../src/db/migrate-node')}';
const db = SqliteDatabase.open(process.argv[2]);
let n = 0;
migrateSqlite(db, '${MIGRATIONS_DIR}', { rebuild: { authorised: 'host_command', hook: (p) => { if (p === 'step' && ++n === 9) process.kill(process.pid, 'SIGKILL'); } } });
console.log('NOT CRASHED');
`);
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, w.dbPath], { cwd: join(MIGRATIONS_DIR, '..'), encoding: 'utf8', timeout: 120_000 });
    expect(r.signal).toBe('SIGKILL');
    expect(r.stdout).not.toContain('NOT CRASHED');
    const db = SqliteDatabase.open(w.dbPath);
    expect(await db.first('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
    expect(await fullSnapshot(db)).toEqual(before);
    expect(migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } }).applied[0]).toBe(M24); // (then any later migration)
    expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    await db.close();
  }, 180_000);
});

describe('F10.12 Stage B: each of the 16 rebuilt tables, one by one (encrypted, verified, data in every table)', () => {
  let before: Awaited<ReturnType<typeof fullSnapshot>>;
  let after: Awaited<ReturnType<typeof fullSnapshot>>;
  let fk: unknown[] = [];
  beforeAll(async () => {
    const w = await preWorld({ encrypt: true });
    await w.stop();
    const db = SqliteDatabase.open(w.dbPath);
    before = await fullSnapshot(db);
    migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } });
    after = await fullSnapshot(db);
    fk = await db.all('PRAGMA foreign_key_check');
    await db.close();
  }, 120_000);
  for (const t of REBUILT) {
    it(`${t}: every row and rowid kept; every index and trigger back; only the declared rules changed`, () => {
      expect(before.data[t]!.length, t).toBeGreaterThan(0);
      const strip = (rows: unknown[]) => withoutLaterColumns(t, t === 'exchange_requests' ? rows.map((r) => { const { request_hash_cleared_at: _c, ...rest } = r as Record<string, unknown>; return rest; }) : rows);
      expect(strip(after.data[t]!)).toEqual(before.data[t]);
      expect(after.objects.get(t)!.sql).not.toEqual(before.objects.get(t)!.sql);
      const own = (m: typeof before.objects) => [...m.values()].filter((o) => o.tbl_name === t && o.type !== 'table');
      for (const o of own(before.objects)) {
        if (o.name === 'sqlite_autoindex_users_2') continue; // the inline UNIQUE moved to idx_users_email
        const now = after.objects.get(o.name);
        expect(now, o.name).toBeDefined();
        if (!REPLACED.includes(o.name)) expect(now!.sql, o.name).toBe(o.sql);
        else expect(now!.sql, o.name).not.toBe(o.sql);
      }
      expect(fk).toEqual([]);
    });
  }
});

// ---- commitment, purge and erasure rules ---------------------------------------------------------------------------

/** Upgraded world (pre-0024 data, encrypted and verified, migrated by the maintenance path), running. */
async function upgraded() {
  const w = await preWorld({ encrypt: true });
  await w.stop();
  const db = SqliteDatabase.open(w.dbPath);
  migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } });
  await db.close();
  await w.start();
  expect(await w.signIn()).toBe(200);
  return w;
}
/** TEST DATABASES ONLY: commit, then purge every plaintext value that has its copy (as a later stage would). */
async function commitAndPurge(db: Database, now: Date, commit = true, auditKeys: readonly SessionKey[] = []) {
  // (Stage C preparation part 2: commitment with its synthetic journal marker and audit record; a bare row fails closed.)
  if (commit) await syntheticCommit(db, auditKeys, now);
  for (const f of FIELD_REGISTRY) await db.run(`UPDATE ${f.table} SET ${f.column} = NULL WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL`);
  await db.run('UPDATE memories SET search_text = NULL WHERE content IS NULL');
  await db.run('UPDATE life_entities SET search_text = NULL WHERE title IS NULL');
  await db.run("UPDATE integration_records SET content_hash = NULL WHERE title IS NULL AND status <> 'deleted'");
  await db.run('UPDATE action_requests SET payload_hash = NULL WHERE payload IS NULL');
  await db.run('UPDATE action_approvals SET payload_hash = NULL WHERE payload_mac IS NOT NULL');
  for (const f of FIELD_REGISTRY) expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${f.table} WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.column} <> '{}'`))!.n, `${f.table}.${f.column}`).toBe(0);
}

describe('F10.12 Stage B rules: commitment is required, final, and purged values are never confused with erased ones', () => {
  it('commitment: only from verified; never changed or removed; afterwards the state stays verified (no rollback)', async () => {
    const w = await upgraded();
    const db = w.app.db;
    await rollbackBackfill(w.bctx());
    const insert = () => db.run("INSERT INTO encryption_commitment (id, committed_at) VALUES (1, 'now')");
    await expect(insert()).rejects.toThrow(/commitment_requires_verified/);
    await startBackfill(w.bctx(), await w.keys());
    await expect(insert()).rejects.toThrow(/commitment_requires_verified/);
    // Before commitment a purge is refused everywhere.
    await runBackfill(w.bctx(), await w.keys());
    expect((await verifyBackfill(w.bctx(), await w.keys())).ok).toBe(true);
    await expect(db.run('UPDATE memories SET content = NULL WHERE id = ?', [w.m1.id])).rejects.toThrow(/dual_write_required/);
    await expect(db.run('UPDATE users SET email = NULL')).rejects.toThrow(/dual_write_required/);
    await expect(db.run("UPDATE action_requests SET payload_hash = NULL WHERE id = ?", [w.waiting.id])).rejects.toThrow(/CHECK|invalid_transition|invalid_approval_token/);
    await insert();
    await expect(db.run("UPDATE encryption_commitment SET committed_at = 'x'")).rejects.toThrow(/commitment_final/);
    await expect(db.run('DELETE FROM encryption_commitment')).rejects.toThrow(/commitment_final/);
    await expect(rollbackBackfill(w.bctx())).rejects.toThrow(/commitment_final/);
    await expect(startBackfill(w.bctx(), await w.keys())).rejects.toThrow(/commitment_final/);
    expect(await db.first('SELECT state FROM encryption_state')).toEqual({ state: 'verified' });
  });

  it('before commitment, a purge of ANY encrypted field is refused (every table)', async () => {
    const w = await upgraded();
    const db = w.app.db;
    let tried = 0;
    for (const f of FIELD_REGISTRY) {
      const row = await db.first<{ rid: number }>(`SELECT rowid AS rid FROM ${f.table} WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL LIMIT 1`);
      if (!row) continue;
      tried++;
      await expect(db.run(`UPDATE ${f.table} SET ${f.column} = NULL WHERE rowid = ?`, [row.rid]), `${f.table}.${f.column}`).rejects.toThrow(/dual_write_required|CHECK|keyed_hash_required|invalid_|append_only/);
      expect((await db.first<{ v: string | null }>(`SELECT ${f.column} AS v FROM ${f.table} WHERE rowid = ?`, [row.rid]))!.v, `${f.table}.${f.column}`).not.toBeNull();
    }
    expect(tried).toBeGreaterThanOrEqual(20);
  });

  it('after commitment: a purged value keeps its record-version binding, and no updated plaintext is accepted', async () => {
    const w = await upgraded();
    const db = w.app.db;
    // A memory whose ONLY versioned value is its content (no subject, attribute or metadata value).
    await db.run("UPDATE memories SET metadata = '', metadata_ct = NULL WHERE id = ?", [w.m1.id]);
    await db.run('UPDATE memories SET subject = NULL, subject_ct = NULL, subject_mac = NULL, attribute = NULL, attribute_ct = NULL, attribute_mac = NULL WHERE id = ?', [w.m1.id]);
    await db.run("INSERT INTO encryption_commitment (id, committed_at) VALUES (1, 'now')");
    await db.run('UPDATE memories SET content = NULL, search_text = NULL WHERE id = ?', [w.m1.id]);
    await expect(db.run('UPDATE memories SET version = version + 1 WHERE id = ?', [w.m1.id])).rejects.toThrow(/dual_write_required/);
    // An existing (unpurged) value cannot be replaced by new plaintext, even with a new copy.
    const pref = (await db.first<{ id: string; text_ct: string }>('SELECT id, text_ct FROM user_preferences WHERE text_ct IS NOT NULL AND text IS NOT NULL LIMIT 1'))!;
    await expect(db.run("UPDATE user_preferences SET text = 'new plaintext', text_ct = ? WHERE id = ?", [`${pref.text_ct}x`, pref.id])).rejects.toThrow(/dual_write_required/);
  });

  it('after commitment: a purge keeps copy and keyed hashes; nothing clears, changes or replaces a purged value except erasure', async () => {
    const w = await upgraded();
    const db = w.app.db;
    const before = await db.first<Record<string, string>>('SELECT content_ct, subject_ct, content_mac, subject_mac, version FROM memories WHERE id = ?', [w.m1.id]);
    // (Re-authentication rotates the session, which writes plaintext: application writes become ciphertext-only in a
    // later stage, so the 10-minute window is opened BEFORE commitment.)
    await w.reauth();
    await syntheticCommit(db, w.config.auditKeys, w.clock.now());
    // A purge that changes the copy, or drops the keyed hash, is refused.
    await expect(db.run("UPDATE memories SET content = NULL, content_ct = ? WHERE id = ?", [`${before!.content_ct}x`, w.m1.id])).rejects.toThrow(/dual_write_required|CHECK/);
    await expect(db.run('UPDATE memories SET subject = NULL, subject_mac = NULL WHERE id = ?', [w.m1.id])).rejects.toThrow(/keyed_hash_required/);
    await commitAndPurge(db, w.clock.now(), false);
    const after = await db.first<Record<string, string | null>>('SELECT content, search_text, content_ct, subject_ct, content_mac, subject_mac, version FROM memories WHERE id = ?', [w.m1.id]);
    expect(after).toEqual({ content: null, search_text: null, content_ct: before!.content_ct, subject_ct: before!.subject_ct, content_mac: before!.content_mac, subject_mac: before!.subject_mac, version: before!.version });
    // Never cleared without erasure; never given plaintext back; never NULL with no copy.
    await expect(db.run('UPDATE memories SET content_ct = NULL WHERE id = ?', [w.m1.id])).rejects.toThrow(/dual_write_required|CHECK/);
    await expect(db.run('UPDATE memories SET subject_ct = NULL WHERE id = ?', [w.m1.id])).rejects.toThrow(/dual_write_required/);
    await expect(db.run("UPDATE memories SET content = 'back again' WHERE id = ?", [w.m1.id])).rejects.toThrow(/dual_write_required/);
    await expect(db.run('UPDATE memories SET version = version + 1 WHERE id = ?', [w.m1.id])).rejects.toThrow(/dual_write_required/); // version binding
    await expect(rollbackBackfill(w.bctx())).rejects.toThrow(/commitment_final|dual_write_required|CHECK/);
    // Append-only and tombstone rules still hold on purged rows.
    const v = await db.first<{ id: string; content_ct: string }>('SELECT id, content_ct FROM memory_versions WHERE memory_id = ? AND content_ct IS NOT NULL ORDER BY version LIMIT 1', [w.m1.id]);
    await expect(db.run('UPDATE memory_versions SET content_ct = ? WHERE id = ?', [`${v!.content_ct}x`, v!.id])).rejects.toThrow(/append_only|dual_write_required/);
    const tomb = (await db.first<{ id: string }>("SELECT id FROM memories WHERE status = 'deleted'"))!;
    await expect(db.run("UPDATE memories SET status = 'active' WHERE id = ?", [tomb.id])).rejects.toThrow(/invalid_memory_change/);
    const record = (await db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'deleted'"))!;
    await expect(db.run("UPDATE integration_records SET status = 'available' WHERE id = ?", [record.id])).rejects.toThrow(/invalid_record_change|CHECK/);
    // After commitment the application stores NO plaintext (Stage C preparation part 1): a new preference has only its copy.
    const added = await addPreference(db, w.ownerId, 'New after commitment', w.clock.now());
    expect(await db.first('SELECT text, text_ct IS NOT NULL AS ct FROM user_preferences WHERE id = ?', [added.id])).toEqual({ text: null, ct: 1 });
    // Erasure of a purged memory: allowed, and ERASED (no copy, no hash) is distinct from PURGED (copy, hash).
    { const d = await w.json('DELETE', `/memories/${w.m1.id}`); expect(d.status, JSON.stringify(d.body)).toBe(204); }
    expect(await db.first('SELECT content, content_ct, content_mac, subject, subject_ct, subject_mac FROM memories WHERE id = ?', [w.m1.id])).toEqual({ content: '', content_ct: null, content_mac: null, subject: null, subject_ct: null, subject_mac: null });
    await expect(db.run("UPDATE trusted_devices SET label = NULL, label_ct = NULL")).rejects.toThrow(/CHECK|dual_write_required/);
  });

  it('approvals: the keyed hash alone binds a purged payload; a forged or missing one never authenticates', async () => {
    const w = await upgraded();
    const db = w.app.db;
    await w.reauth(); // (before commitment: re-authentication writes plaintext; see above)
    await commitAndPurge(db, w.clock.now(), true, w.config.auditKeys);
    const row = (await db.first<{ payload: string | null; payload_hash: string | null; payload_mac: string }>('SELECT payload, payload_hash, payload_mac FROM action_requests WHERE id = ?', [w.waiting.id]))!;
    expect(row).toMatchObject({ payload: null, payload_hash: null });
    // A forged keyed hash (rules allow a re-key) makes it unapprovable: recomputed from the decrypted payload.
    await db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [`hmac:v1:ik1:${'0'.repeat(64)}`, w.waiting.id]);
    const forged = await w.json('POST', `/actions/${w.waiting.id}/approve`, { approvalToken: w.waiting.approvalToken });
    expect(forged.status).toBe(409);
    expect(forged.body!['error'].code).toBe('action_not_approvable');
    // The transition-release hash path cannot match a purged hash.
    expect((await w.json('POST', `/actions/${w.waiting.id}/approve`, { payloadHash: 'a'.repeat(64) })).status).toBe(409);
    await db.run('UPDATE action_requests SET payload_mac = ? WHERE id = ?', [row.payload_mac, w.waiting.id]);
    const ok = await w.json('POST', `/actions/${w.waiting.id}/approve`, { approvalToken: w.waiting.approvalToken });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const approval = (await db.first<{ id: string; payload_hash: string | null; payload_mac: string; session_lineage: string }>('SELECT id, payload_hash, payload_mac, session_lineage FROM action_approvals WHERE action_id = ?', [w.waiting.id]))!;
    expect(approval).toMatchObject({ payload_hash: null, payload_mac: row.payload_mac });
    // The claim binds on the keyed hash (the effect itself writes plaintext and belongs to a later stage).
    const ctx = { db, auditKeys: w.config.auditKeys, userId: w.ownerId, now: w.clock.now(), policy: w.app.services.config.actions };
    await claimExecution(ctx, w.waiting.id, { approvalId: approval.id, sessionLineage: approval.session_lineage });
    expect(await db.first('SELECT status FROM action_requests WHERE id = ?', [w.waiting.id])).toEqual({ status: 'executing' });
    // In SQL: an approval with neither hash, or a NULL hash before commitment, is impossible.
    await expect(db.run("INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, payload_mac, permissions, created_at, expires_at) VALUES ('p9', ?, ?, 'l', NULL, NULL, '[]', 't', 't')", [w.waiting.id, w.ownerId])).rejects.toThrow(/CHECK|invalid_approval/);
  });

  it('the application on a purged database: sign-in, search, import identity, rename guard, deletion', async () => {
    const w = await upgraded();
    const db = w.app.db;
    await w.reauth(); // (before commitment: re-authentication writes plaintext; see above)
    await commitAndPurge(db, w.clock.now(), true, w.config.auditKeys);
    expect(await db.first('SELECT email, display_name FROM users')).toEqual({ email: null, display_name: null });
    // Sign-in's account lookup and password check need no plaintext: the keyed email lookup (any case), the password
    // hash, and the decrypted address. (Creating the NEW session still writes its device label as plaintext, which
    // commitment refuses: application writes become ciphertext-only in a later stage.)
    const { findUserByEmail, findPasswordHash } = await import('../src/auth/users');
    for (const variant of ['owner@example.test', 'OWNER@Example.test', ' owner@example.TEST ']) {
      expect((await findUserByEmail(db, variant))?.id, variant).toBe(w.ownerId);
    }
    expect(await findUserByEmail(db, 'someone@example.test')).toBeNull();
    const account = (await findPasswordHash(db, w.ownerId))!;
    expect(account.email).toBe('owner@example.test');
    const { verifyPassword } = await import('../src/auth/password');
    expect((await verifyPassword(PASSWORD, account.passwordHash, w.config.password.iterations)).ok).toBe(true);
    const login = await w.app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(login.status).toBe(200); // (Stage C preparation part 1: the new session is stored without its plaintext label)
    expect(await db.first("SELECT COUNT(*) AS n FROM sessions WHERE device_label IS NOT NULL AND device_label <> ''")).toEqual({ n: 0 });
    // Search and reads come from the copies.
    expect(JSON.stringify((await w.json('GET', '/memories?q=corrected')).body)).toContain('Synthetic memory corrected');
    expect(JSON.stringify((await w.json('GET', '/life/entities')).body)).toContain('Synthetic person corrected');
    // Import identity and change detection through the keyed hashes: nothing new, the deleted item stays deleted.
    expect((await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ imported: 0, updated: 0, skippedDeleted: 1 });
    // Rename: the guard compares the decrypted title (stale is still detected); the new title is stored as its copy only.
    const conv = (await db.first<{ id: string }>('SELECT id FROM conversations'))!.id;
    expect(await renameConversation(db, w.ownerId, conv, 'New title', 'Not the title')).toBe('stale');
    expect(await renameConversation(db, w.ownerId, conv, 'New title', 'Synthetic conversation')).toBe('renamed');
    expect(await db.first('SELECT title, title_ct IS NOT NULL AS ct FROM conversations WHERE id = ?', [conv])).toEqual({ title: null, ct: 1 });
    expect(await renameConversation(db, w.ownerId, conv, 'Newer title', 'New title')).toBe('renamed'); // decrypted guard
    // Deleting a purged imported record erases every version by keyed identity; it is never imported again.
    const rec = (await db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!;
    expect((await w.json('DELETE', `/integrations/records/${rec.id}`)).status).toBe(204);
    expect(await db.first('SELECT status, title, title_ct, external_id, external_id_ct IS NOT NULL AS kept, external_id_mac IS NOT NULL AS mac FROM integration_records WHERE id = ?', [rec.id])).toEqual({ status: 'deleted', title: '', title_ct: null, external_id: null, kept: 1, mac: 1 });
    expect((await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ imported: 0, skippedDeleted: 2 });
    // Deletion evidence: each tombstone of a purged item is grouped by its keyed identity (no plaintext id needed).
    const ev = await collectEvidence({ db, ownerId: w.ownerId, now: w.clock.now() });
    expect(ev.reportOnly.filter((r) => r.kind === 'integration_record')).toEqual([]);
    expect((await verifyAuditChain(db, w.config.auditKeys)).status).toBe('verified');
  });

  it('deletion evidence: a purged (NULL) external id is unknown and never matches another, even another NULL', async () => {
    const w = await upgraded();
    const db = w.app.db;
    // Two versions of one item under different index-key versions (a rotation not yet re-keyed), then purge and delete.
    await (await import('../src/crypto/key-store')).addKeyVersion({ db, auditKeys: w.config.auditKeys, userId: w.ownerId, now: w.clock.now(), wrapKeys: await loadServerWrappingKeys(w.config.contentWrapKeys) }, 'ik', w.rk);
    w.clock.advance(8 * DAY);
    expect(await w.signIn()).toBe(200);
    await w.reauth();
    expect((await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ updated: 1 });
    await w.reauth();
    await commitAndPurge(db, w.clock.now(), true, w.config.auditKeys);
    const versions = await db.all<{ id: string }>("SELECT id FROM integration_records WHERE supersedes IS NOT NULL OR id IN (SELECT supersedes FROM integration_records WHERE supersedes IS NOT NULL) ORDER BY rowid");
    expect(versions).toHaveLength(2);
    expect((await w.json('DELETE', `/integrations/records/${versions[1]!.id}`)).status).toBe(204);
    const ev = await collectEvidence({ db, ownerId: w.ownerId, now: w.clock.now() });
    // Not assumed to be the same item (keyed hashes of different versions, ids unknown): reported, never silently grouped.
    expect(ev.reportOnly.filter((r) => r.kind === 'integration_record').map((r) => r.record_id)).toEqual([versions[0]!.id]);
  });
});

// ---- exchange request hash retention (decision D3) -----------------------------------------------------------------

describe('F10.12 Stage B: request hashes are cleared only after 7 days; completed requests stay final', () => {
  for (const encrypted of [false, true]) {
    it(`clears after the retention period only; retries then ${encrypted ? 'still match by the keyed hash' : 'are refused (never NULL = NULL)'}`, async () => {
      const w = await preWorld({ encrypt: encrypted });
      await w.stop();
      const db0 = SqliteDatabase.open(w.dbPath);
      migrateSqlite(db0, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } });
      await db0.close();
      const app = await w.start();
      const db = app.db;
      const STALE = 5 * MIN;
      const input = requestInput(undefined, 'Synthetic retention question');
      const hash = await requestHash(undefined, 'Synthetic retention question');
      const first = await claimRequest(db, w.ownerId, 'req-retain01', hash, w.clock.now(), STALE, input);
      if (!('claimed' in first)) throw new Error('not claimed');
      const conv = crypto.randomUUID();
      await appendExchange(db, w.ownerId, { conversationId: conv, create: true, userMessage: 'Synthetic retention question', reply: { content: 'Synthetic retention answer', metadata: {} }, request: { ...first.claimed, context: { received: 1, sent: 1, dropped: 0 } } }, w.clock.now());
      const completed = await db.first<Record<string, string | null>>("SELECT * FROM exchange_requests WHERE client_request_id = 'req-retain01'");
      expect(completed).toMatchObject({ status: 'completed', request_hash: hash, request_hash_cleared_at: null });
      // In the database: no clearing before 7 days, no other change of a completed request, never a hash back.
      await expect(db.run("UPDATE exchange_requests SET request_hash = NULL, request_hash_cleared_at = ? WHERE id = ?", [new Date(START + 6 * DAY).toISOString(), (completed!["id"] as string)])).rejects.toThrow(/request_hash_retention|owner_immutable/);
      await expect(db.run('UPDATE exchange_requests SET request_hash_cleared_at = ? WHERE id = ?', [new Date(START + 8 * DAY).toISOString(), (completed!["id"] as string)])).rejects.toThrow(/request_hash_retention|CHECK/);
      // Six days: nothing cleared; a retry replays.
      w.clock.advance(6 * DAY);
      expect(await clearExpiredRequestHashes(db, w.ownerId, w.clock.now())).toBe(0);
      expect('completed' in (await claimRequest(db, w.ownerId, 'req-retain01', hash, w.clock.now(), STALE, input))).toBe(true);
      // Seven days: cleared, and only that changed.
      w.clock.advance(DAY + MIN);
      expect(await clearExpiredRequestHashes(db, w.ownerId, w.clock.now())).toBeGreaterThanOrEqual(1); // (and the pre-0024 synthetic row)
      const cleared = await db.first<Record<string, string | null>>('SELECT * FROM exchange_requests WHERE id = ?', [(completed!["id"] as string)]);
      expect(cleared).toEqual({ ...completed, request_hash: null, request_hash_cleared_at: w.clock.now().toISOString() });
      await expect(db.run("UPDATE exchange_requests SET status = 'failed' WHERE id = ?", [(completed!["id"] as string)])).rejects.toThrow(/request_completed/);
      await expect(db.run('UPDATE exchange_requests SET request_hash = ?, request_hash_cleared_at = NULL WHERE id = ?', [hash, (completed!["id"] as string)])).rejects.toThrow(/request_hash_retention|owner_immutable/);
      await expect(db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, status, claim, created_at, updated_at) VALUES ('x9', ?, 'req-nohash01', NULL, 'pending', 'c', 't', 't')", [w.ownerId])).rejects.toThrow(/request_hash_required/);
      // A retry of the same request now: matched by the keyed hash, or refused (never treated as new, never replayed blindly).
      const retry = claimRequest(db, w.ownerId, 'req-retain01', hash, w.clock.now(), STALE, input);
      if (encrypted) expect('completed' in (await retry)).toBe(true);
      else await expect(retry).rejects.toMatchObject({ code: 'request_id_reused' });
      expect((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", [conv]))!.n).toBe(2);
    });
  }
});

// ---- backup and restore across 0024 -------------------------------------------------------------------------------

describe('F10.12 Stage B backup and restore', () => {
  it('a backup from before 0024 restores with the current code: staging migrated on the guarded path, verified, usable', async () => {
    const w = await preWorld({ encrypt: true });
    const memoriesBefore = await w.app.db.all('SELECT rowid, * FROM memories ORDER BY rowid');
    const b = await createBackup(w.env());
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r).toMatchObject({ mode: 'normal', encryption: 'verified', gate: null, migrationsApplied: 12 }); // 0024 (guarded), 0025, 0026, 0027, 0028, 0029, 0030, 0031, 0032, 0033, 0034, 0035 (guarded)
    const app = await w.start();
    expect(await app.db.all('SELECT name FROM _migrations WHERE name = ?', [M24])).toHaveLength(1);
    expect(withoutLaterColumns('memories', await app.db.all('SELECT rowid, * FROM memories ORDER BY rowid'))).toEqual(memoriesBefore);
    expect(await app.db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(await w.signIn()).toBe(200);
  });

  it('an interrupted staging migration during restore leaves the live database untouched', async () => {
    const w = await preWorld({ encrypt: true });
    const b = await createBackup(w.env());
    await w.stop();
    const live = readFileSync(w.dbPath);
    await expect(restoreBackup(w.env({ hook: (p) => { if (p === 'migrate_before_commit') throw new Error('simulated'); } }), { backupId: b.primary.id })).rejects.toThrow();
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
  });

  it('encrypted restore after 0024 replays an imported-record deletion (all versions, by keyed identity)', async () => {
    const w = await upgraded();
    w.clock.advance(8 * DAY);
    expect(await w.signIn()).toBe(200);
    await w.reauth();
    expect((await w.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body).toMatchObject({ updated: 1 });
    const b = await createBackup(w.env());
    w.clock.advance(MIN);
    const current = (await w.app.db.first<{ id: string; supersedes: string }>('SELECT id, supersedes FROM integration_records WHERE supersedes IS NOT NULL'))!;
    await w.reauth();
    expect((await w.json('DELETE', `/integrations/records/${current.id}`)).status).toBe(204);
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b.primary.id });
    expect(r.replay.applied).toBeGreaterThanOrEqual(1);
    const app = await w.start();
    expect(await app.db.all('SELECT status FROM integration_records WHERE id IN (?, ?)', [current.id, current.supersedes])).toEqual([{ status: 'deleted' }, { status: 'deleted' }]);
  });
});

// ---- the maintenance command --------------------------------------------------------------------------------------

describe('F10.12 Stage B maintenance command (security:schema-migrate)', () => {
  const deps = (w: Awaited<ReturnType<typeof preWorld>>, answers: string[], over: { interactive?: boolean; password?: boolean; hook?: (p: string) => void; freeBytes?: number } = {}) => {
    const out: string[] = [];
    const queue = [...answers];
    return {
      out,
      deps: {
        env: { ...w.env(over.hook ? { hook: over.hook } : {}), ...(over.freeBytes !== undefined ? { freeBytes: () => over.freeBytes! } : {}) },
        interactive: over.interactive ?? true,
        io: { write: (t: string) => void out.push(t), prompt: async () => queue.shift() ?? '' },
        checkOwnerPassword: async () => over.password ?? true,
        lock: () => acquireMaintenanceLock(w.jpath, w.dbPath),
      },
    };
  };
  it('refuses without an interactive terminal, the password, the confirmation, free space or the lock; nothing changes', async () => {
    const w = await preWorld();
    await w.stop();
    const before = readFileSync(w.dbPath);
    for (const [over, expected] of [[{ interactive: false }, 'Refused: not_interactive'], [{ password: false }, 'Refused: authentication_failed'], [{ freeBytes: 0 }, 'Refused: insufficient_disk_space']] as const) {
      const d = deps(w, ['pw', SCHEMA_CONFIRM], over);
      expect(await runSchemaMigrate(d.deps)).toBe('refused');
      expect(d.out.join('')).toContain(expected);
    }
    const cancelled = deps(w, ['pw', 'no']);
    expect(await runSchemaMigrate(cancelled.deps)).toBe('cancelled');
    const held = acquireMaintenanceLock(w.jpath, w.dbPath);
    const locked = deps(w, ['pw', SCHEMA_CONFIRM]);
    expect(await runSchemaMigrate(locked.deps)).toBe('refused');
    held.release();
    expect(readFileSync(w.dbPath).equals(before)).toBe(true);
    expect(readdirSync(w.config.backup.dir!).filter((f) => !f.startsWith('.') && f !== 'backup-keys.json')).toEqual([]); // no backup taken
  });

  it('takes and verifies a backup, then migrates; a failure before COMMIT changes nothing and names the backup', async () => {
    const w = await preWorld({ encrypt: true });
    await w.stop();
    const before = await (async () => {
      const db = SqliteDatabase.open(w.dbPath);
      try {
        return await fullSnapshot(db);
      } finally {
        await db.close();
      }
    })();
    const failing = deps(w, ['pw', SCHEMA_CONFIRM], { hook: (p) => { if (p === 'before_commit') throw new Error('simulated'); } });
    expect(await runSchemaMigrate(failing.deps)).toBe('refused');
    expect(failing.out.join('')).toMatch(/Refused: rebuild_failed\. Nothing was committed; the database is as it was\. Backup [\w-]+ is available\./);
    const db = SqliteDatabase.open(w.dbPath);
    expect(await fullSnapshot(db)).toEqual(before);
    await db.close();
    const ok = deps(w, ['pw', SCHEMA_CONFIRM]);
    expect(await runSchemaMigrate(ok.deps)).toBe('completed');
    expect(ok.out.join('')).toMatch(/Backup [\w-]+: verified .*Applied: 0024_purge_ready_rebuild\.sql, 0025_committed_keyed_request_hash\.sql, 0026_family_sharing\.sql, 0027_family_accounts\.sql, 0028_knowledge_library\.sql, 0029_integration_health\.sql, 0030_library_original_files\.sql, 0031_goal_reviews\.sql, 0032_library_images\.sql, 0033_proactive\.sql, 0034_owner_reminders\.sql, 0035_owner_reminder_erasure\.sql\. Verified before and after commit\. Rollback backup: [\w-]+\./s);
    const again = deps(w, ['pw']);
    expect(await runSchemaMigrate(again.deps)).toBe('completed');
    expect(again.out.join('')).toContain('No pending migrations.');
  });
});
