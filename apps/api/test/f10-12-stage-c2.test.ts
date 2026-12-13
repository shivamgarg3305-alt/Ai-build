// F10.12 Stage C preparation part 2: verification of purged records, the authenticated external commitment marker, and
// backup/restore compatibility. SYNTHETIC DATA ONLY, in throwaway temporary databases. Every commitment here is the
// synthetic test fixture (test/commitment-fixture.ts) and every purge a raw UPDATE in a throwaway database; nothing
// here (or in src/) commits or purges a real database.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addPreference } from '../src/assistant/store';
import { verifyAuditChain, withAuditChain } from '../src/auth/audit';
import { BackupError } from '../src/crypto/backup-format';
import { createBackup, readSet, setupBackupKeys, verifyBackup, type BackupEnv } from '../src/crypto/backup';
import { assessCommitment, COMMITMENT_MARKER_EVENT, commitmentVerdict, databaseCommitmentEvidence, journalCommitmentEvidence } from '../src/crypto/commitment';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { sealerFor } from '../src/crypto/dual-write';
import { BackfillStopped, catchUpKeyedHashes, encryptForField, FIELD_REGISTRY, PURGE_REQUIRED, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import { recoverRestore, restoreBackup } from '../src/crypto/restore';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { DeletionJournal, isCommitmentMarker } from '../src/journal/deletion-journal';
import { openNodeJournal, JOURNAL_MIGRATIONS_DIR } from '../src/journal/node-journal';
import { gateCheck, parseBlocks } from '../src/journal/rebuild-blocks';
import { selectForReplay } from '../src/journal/replay';
import { addVersion, createEntity, createLink } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory } from '../src/memory/vault';
import { CSRF_HEADERS, MIGRATIONS_DIR, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';
import { recordMarkerInDatabase, syntheticCommit, writeJournalMarker } from './commitment-fixture';

// Several file-backed worlds per test: near vitest's 5s default alone, over it under a parallel full run.
vi.setConfig({ testTimeout: 120_000 });
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const START = Date.parse('2026-12-09T09:00:00.000Z');
const MIN = 60_000;
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const b64 = () => toBase64Url(randomKeyBytes());
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('these tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

/** A file-backed synthetic EVIE, encrypted and verified, with varied data, a journal and backup keys. */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'evie-c2-'));
  temps.push(dir);
  const dbPath = join(dir, 'data', 'primary.db');
  const jpath = join(dir, 'journal', 'deletion-journal.db');
  const storage = join(dir, 'storage');
  mkdirSync(storage, { recursive: true });
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const wrap = `w1:${b64()}`;
  const rk = generateRecoveryKey();
  let journal: DeletionJournal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }, clock.now()))!;
  let app = createTestApp({ dbPath, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
  let token = await registerOwner(app.app);
  const ownerId = (await app.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const auditKeys = app.services.config.auditKeys;
  const wrapKeys = await loadServerWrappingKeys(app.services.config.contentWrapKeys);
  await initialiseKeyHierarchy({ db: app.db, auditKeys, userId: ownerId, now: clock.now(), wrapKeys }, rk);
  const config = {
    ...app.services.config,
    databasePath: dbPath,
    storageDir: storage,
    deletionJournal: { keys: [J1], path: jpath },
    backup: { keys: [{ id: 'b1', secret: b64() }], dir: join(dir, 'backups', 'db'), journalDir: join(dir, 'backups', 'journal') },
  };
  const env = (over: { hook?: (p: string) => void } = {}): BackupEnv => ({ config, now: clock.now, platform: 'linux', ...(over.hook ? { hook: over.hook } : {}) });
  await setupBackupKeys(env(), rk);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json().catch(() => null)) as Record<string, any>) };
  };
  const keys = () => loadKeyHierarchy({ db: app.db, userId: ownerId, wrapKeys });
  const bctx = () => ({ db: app.db, auditKeys, userId: ownerId, now: clock.now() });
  const vctx = () => ({ db: app.db, auditKeys, userId: ownerId, now: clock.now() });
  // Varied synthetic data: memories (subject, attribute, a correction, one deleted), life entities, a version and a
  // link, a preference, imported integration records, an action approved and one awaiting approval.
  const m1 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory', subject: 'owner', attribute: 'colour', evidence, status: 'active', change: 'created' })).memory;
  await correctMemory(vctx(), m1.id, { content: 'Synthetic memory corrected', reason: 'synthetic reason', evidence });
  const m2 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory two', evidence, status: 'active', change: 'created' })).memory;
  const m3 = (await createMemory(vctx(), { category: 'fact', content: 'Synthetic memory erased', evidence, status: 'active', change: 'created' })).memory;
  const e1 = (await createEntity(vctx(), { type: 'person', title: 'Synthetic person', note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(vctx(), { type: 'place', title: 'Synthetic place', evidence })).entity;
  await addVersion(vctx(), e1.id, { change: 'corrected', title: 'Synthetic person corrected', evidence });
  await createLink(vctx(), { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  await addPreference(app.db, ownerId, 'Synthetic preference', clock.now());
  await deleteMemory(vctx(), m3.id);
  expect((await json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  for (const capability of ['prepare', 'execute']) expect((await json('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
  const a1 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic approved' } })).body!['action'];
  const s1 = (await json('POST', `/actions/${a1.id}/submit`)).body!['action'];
  expect((await json('POST', `/actions/${a1.id}/approve`, { approvalToken: s1.approvalToken })).status).toBe(200);
  const a2 = (await json('POST', '/actions', { type: 'preference.add', payload: { text: 'Synthetic waiting' } })).body!['action'];
  expect((await json('POST', `/actions/${a2.id}/submit`)).status).toBe(200);
  const k = await keys();
  await startBackfill(bctx(), k);
  await runBackfill(bctx(), k);
  expect((await verifyBackfill(bctx(), k)).ok).toBe(true);

  const stop = async () => {
    await app.db.close().catch(() => undefined);
    await (journal.db as SqliteDatabase).close().catch(() => undefined);
  };
  const start = async () => {
    journal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: jpath } }))!;
    app = createTestApp({ dbPath, migrate: false, env: { CONTENT_WRAP_KEYS: wrap }, overrides: { now: clock.now, deletionJournal: journal } });
    return app;
  };
  const login = async () => {
    const res = await app.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    if (res.status === 200) token = sessionTokenOf(res)!;
    return res.status;
  };
  return { dir, dbPath, jpath, clock, rk, ownerId, auditKeys, config, env, json, keys, bctx, vctx, m1, m2, e1, stop, start, login, get app() { return app; }, get db() { return app.db; }, get journal() { return journal; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** TEST DATABASES ONLY: the synthetic commitment, then every plaintext value that has its copy purged (raw SQL). */
async function commitAndPurge(w: World) {
  await syntheticCommit(w.db, w.auditKeys, w.clock.now());
  await purge(w.db);
}
async function purge(db: Database) {
  for (const f of FIELD_REGISTRY) await db.run(`UPDATE ${f.table} SET ${f.column} = NULL WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL`);
  await db.run('UPDATE memories SET search_text = NULL WHERE content IS NULL');
  await db.run('UPDATE life_entities SET search_text = NULL WHERE title IS NULL');
  await db.run("UPDATE integration_records SET content_hash = NULL WHERE title IS NULL AND status <> 'deleted'");
  await db.run('UPDATE action_requests SET payload_hash = NULL WHERE payload IS NULL');
  await db.run('UPDATE action_approvals SET payload_hash = NULL WHERE payload_mac IS NOT NULL');
  for (const f of FIELD_REGISTRY) expect((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${f.table} WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.column} <> '{}'`))!.n, `${f.table}.${f.column}`).toBe(0);
}

/** Simulated damage at the file level (a throwaway database): the table's rules are removed, the change made, restored. */
async function tamper(db: Database, table: string, sql: string, params: unknown[] = []) {
  const triggers = await db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", [table]);
  for (const tr of triggers) await db.run(`DROP TRIGGER ${tr.name}`);
  await db.run('PRAGMA ignore_check_constraints = ON');
  try {
    await db.run(sql, params as never);
  } finally {
    await db.run('PRAGMA ignore_check_constraints = OFF');
    for (const tr of triggers) await db.run(tr.sql);
  }
}
const problems = (v: Awaited<ReturnType<typeof verifyBackfill>>) => ({
  fields: v.fields.flatMap((f) => [...f.missing.map((id) => `missing:${f.table}.${f.column}:${id}`), ...f.mismatched.map((id) => `mismatched:${f.table}.${f.column}:${id}`), ...f.corrupt.map((id) => `corrupt:${f.table}.${f.column}:${id}`), ...f.unexpected.map((id) => `unexpected:${f.table}.${f.column}:${id}`), ...f.inconsistent.map((id) => `inconsistent:${f.table}.${f.column}:${id}`)]),
  hashes: v.hashes.flatMap((h) => [...h.missing.map((id) => `missing:${h.table}.${h.column}:${id}`), ...h.mismatched.map((id) => `mismatched:${h.table}.${h.column}:${id}`), ...h.corrupt.map((id) => `corrupt:${h.table}.${h.column}:${id}`), ...h.unexpected.map((id) => `unexpected:${h.table}.${h.column}:${id}`)]),
  searchText: v.searchText.flatMap((s) => s.rowIds.map((id) => `${s.table}:${id}`)),
});
const refusedWith = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e, code).toBeInstanceOf(BackupError);
  expect((e as BackupError).code).toBe(code);
};
const commitmentRows = async (db: Database) => (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'encryption_commitment'"))!.n === 1 ? (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM encryption_commitment'))!.n : 0;

// ---- verification of purged records ---------------------------------------------------------------------------------

describe('F10.12 Stage C prep part 2: verification of purged records', () => {
  it('PURGE_REQUIRED is exactly the set of encrypted columns that were NOT NULL before migration 0024', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-c2-m23-'));
    temps.push(dir);
    for (const f of (await import('node:fs')).readdirSync(MIGRATIONS_DIR)) if (/^00(0\d|1\d|2[0-3])_.+\.sql$/.test(f)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = SqliteDatabase.open(':memory:');
    migrateSqlite(db, dir);
    const required: string[] = [];
    // (Tables added after 0024, which were created purge-ready, are not part of this question.)
    const LATER_TABLES = new Set(['family_members', 'library_items', 'library_versions', 'goal_reviews', 'owner_reminder_versions']);
    for (const f of FIELD_REGISTRY.filter((x) => !LATER_TABLES.has(x.table))) if ((await db.all<{ name: string; notnull: number }>(`PRAGMA table_info(${f.table})`)).find((c) => c.name === f.column)!.notnull) required.push(`${f.table}.${f.column}`);
    expect(required.sort()).toEqual([...PURGE_REQUIRED].sort());
    await db.close();
  });

  it('before commitment verification is unchanged: nothing is purged, and the report is the same clean one', async () => {
    const w = await world();
    // (Before commitment a handle without the journal writes exactly as before.)
    const bare = SqliteDatabase.open(w.dbPath);
    expect((await sealerFor(bare, w.ownerId)).committed).toBe(false);
    await bare.close();
    const v = await verifyBackfill(w.bctx(), await w.keys());
    expect(v.ok).toBe(true);
    expect(v.committed).toBe(false);
    expect(v.fields.every((f) => f.purged === 0 && f.inconsistent.length === 0)).toBe(true);
    expect(problems(v)).toEqual({ fields: [], hashes: [], searchText: [] });
    expect(await commitmentRows(w.db)).toBe(0);
  });

  it('after commitment a purged database verifies clean from its copies alone: values, keyed hashes, derived search text', async () => {
    const w = await world();
    const before = await verifyBackfill(w.bctx(), await w.keys());
    await commitAndPurge(w);
    const v = await verifyBackfill(w.bctx(), await w.keys());
    expect(problems(v)).toEqual({ fields: [], hashes: [], searchText: [] });
    expect(v.ok).toBe(true);
    expect(v.committed).toBe(true);
    // Every value that was verified against its plaintext before is now verified from its copy alone.
    for (const f of v.fields) {
      const b = before.fields.find((x) => x.table === f.table && x.column === f.column)!;
      expect(f.verified, `${f.table}.${f.column}`).toBe(b.verified);
      expect(f.purged, `${f.table}.${f.column}`).toBe(b.verified);
    }
    expect(v.fields.filter((f) => f.purged > 0).length).toBeGreaterThanOrEqual(15);
    for (const h of v.hashes) expect(h.verified, `${h.table}.${h.column}`).toBe(before.hashes.find((x) => x.table === h.table && x.column === h.column)!.verified);
  });

  it('each kind of damage is reported by row id, never as purged or erased: tampered copy, lost copy, wrong keyed hash, empty copy, remnant search text', async () => {
    const w = await world();
    await commitAndPurge(w);
    const keys = await w.keys();
    const mem = (await w.db.first<Record<string, any>>('SELECT id, version, content_ct, subject_mac FROM memories WHERE id = ?', [w.m1.id]))!;
    const m2 = (await w.db.first<Record<string, any>>('SELECT id, version, content_ct FROM memories WHERE id = ?', [w.m2.id]))!;
    const pref = (await w.db.first<{ id: string; text_ct: string }>('SELECT id, text_ct FROM user_preferences LIMIT 1'))!;
    // 1. a tampered copy of a purged value: corrupt (and its keyed hash cannot be checked: corrupt too).
    const flipped = `${mem['content_ct'].slice(0, -4)}${mem['content_ct'].slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    await tamper(w.db, 'memories', 'UPDATE memories SET content_ct = ? WHERE id = ?', [flipped, w.m1.id]);
    // 2. a purged required value whose copy was lost: missing (never "erased", which writes '').
    await tamper(w.db, 'user_preferences', 'UPDATE user_preferences SET text_ct = NULL WHERE id = ?', [pref.id]);
    // 3. a wrong keyed hash on a purged row (well formed, current key version, another input).
    const other = await (await sealerFor(w.db, w.ownerId)).hash('memories', 'subject_mac', { subject: 'someone else' });
    await tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = ? WHERE id = ?', [other, w.m1.id]);
    // 4. a purged value whose copy is a valid copy of NOTHING (a copy is never made of an empty value).
    const spec = FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'content')!;
    const emptyCopy = await encryptForField(keys, spec, { rowId: w.m2.id, ownerId: w.ownerId, recordVersion: m2['version'] }, '');
    await tamper(w.db, 'memories', 'UPDATE memories SET content_ct = ? WHERE id = ?', [emptyCopy, w.m2.id]);
    // 5. remnant plaintext: a derived search text that is not the purged content's.
    await tamper(w.db, 'life_entities', "UPDATE life_entities SET search_text = 'stale remnant' WHERE id = ?", [w.e1.id]);
    const v = await verifyBackfill(w.bctx(), keys);
    expect(v.ok).toBe(false);
    const p = problems(v);
    expect(p.fields).toEqual(expect.arrayContaining([`corrupt:memories.content:${w.m1.id}`, `missing:user_preferences.text:${pref.id}`, `inconsistent:memories.content:${w.m2.id}`]));
    expect(p.hashes).toEqual(expect.arrayContaining([`corrupt:memories.content_mac:${w.m1.id}`, `mismatched:memories.subject_mac:${w.m1.id}`]));
    expect(p.searchText).toEqual(expect.arrayContaining([`memories:${w.m1.id}`, `life_entities:${w.e1.id}`]));
    // Nothing damaged was counted as purged: the purged count dropped by exactly the damaged values.
    expect(v.fields.find((f) => f.table === 'memories' && f.column === 'content')!.purged).toBe(v.fields.find((f) => f.table === 'memories' && f.column === 'content')!.verified);
  });

  it('erased and purged stay distinct: erasing a purged record verifies clean; a hash or copy left on an erased one does not', async () => {
    const w = await world();
    await commitAndPurge(w);
    await deleteMemory(w.vctx(), w.m2.id);
    expect(await w.db.first('SELECT content, content_ct, content_mac FROM memories WHERE id = ?', [w.m2.id])).toEqual({ content: '', content_ct: null, content_mac: null });
    expect((await verifyBackfill(w.bctx(), await w.keys())).ok).toBe(true);
    // An erased row that kept a keyed hash: unexpected (never "purged").
    const mac = (await w.db.first<{ content_mac: string }>('SELECT content_mac FROM memories WHERE id = ?', [w.m1.id]))!.content_mac;
    await tamper(w.db, 'memories', 'UPDATE memories SET content_mac = ? WHERE id = ?', [mac, w.m2.id]);
    // An erased value ('') that kept a copy: unexpected.
    const ct = (await w.db.first<{ text_ct: string; id: string }>('SELECT id, text_ct FROM user_preferences LIMIT 1'))!;
    const p2 = await addPreference(w.db, w.ownerId, 'Synthetic after commitment', w.clock.now());
    await tamper(w.db, 'user_preferences', "UPDATE user_preferences SET text = '', text_ct = ? WHERE id = ?", [ct.text_ct, p2.id]);
    const v = await verifyBackfill(w.bctx(), await w.keys());
    expect(problems(v).hashes).toContain(`unexpected:memories.content_mac:${w.m2.id}`);
    expect(problems(v).fields).toContain(`unexpected:user_preferences.text:${p2.id}`);
    expect(v.ok).toBe(false);
  });

  it('keyed-hash catch-up takes its input from the decrypted copy of a purged row; a damaged copy stops it', async () => {
    const w = await world();
    await commitAndPurge(w);
    const before = (await w.db.first<{ subject_mac: string }>('SELECT subject_mac FROM memories WHERE id = ?', [w.m1.id]))!.subject_mac;
    await tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = NULL WHERE id = ?', [w.m1.id]);
    expect(problems(await verifyBackfill(w.bctx(), await w.keys())).hashes).toEqual([`missing:memories.subject_mac:${w.m1.id}`]);
    const r = await catchUpKeyedHashes(w.bctx(), await w.keys());
    expect(r.columns).toEqual({ 'memories.subject_mac': 1 });
    expect((await w.db.first<{ subject_mac: string }>('SELECT subject_mac FROM memories WHERE id = ?', [w.m1.id]))!.subject_mac).toBe(before);
    expect((await verifyBackfill(w.bctx(), await w.keys())).ok).toBe(true);
    // A purged driver whose copy does not authenticate stops the catch-up (no hash is invented).
    await tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = NULL, subject_ct = ? WHERE id = ?', ['enc:v1:AAAA', w.m1.id]);
    const e = await catchUpKeyedHashes(w.bctx(), await w.keys()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(BackfillStopped);
    expect((e as BackfillStopped).code).toBe('existing_ciphertext_mismatch');
    expect((await w.db.first<{ subject_mac: string | null }>('SELECT subject_mac FROM memories WHERE id = ?', [w.m1.id]))!.subject_mac).toBeNull();
  });
});

// ---- the authenticated external commitment marker -------------------------------------------------------------------

describe('F10.12 Stage C prep part 2: the commitment marker establishes one state, or fails closed', () => {
  it('journal migration 0003 keeps every existing entry and its mac; markers are monotonic, one commitment, one owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-c2-j-'));
    temps.push(dir);
    const old = join(dir, 'old');
    mkdirSync(old);
    for (const f of ['0001_deletion_journal.sql', '0002_rebuild_format.sql']) copyFileSync(join(JOURNAL_MIGRATIONS_DIR, f), join(old, f));
    const db = SqliteDatabase.open(join(dir, 'j.db'));
    migrateSqlite(db, old);
    const j = new DeletionJournal(db, [J1]);
    await j.ensureHead(new Date(START));
    for (let i = 0; i < 3; i++) await j.append({ kind: 'memory', recordId: `m${i}`, ownerId: 'o1', phase: 'committed', deletedAt: new Date(START + i) });
    const before = await db.all('SELECT seq, mac FROM deletion_journal ORDER BY seq');
    migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
    expect(await db.all('SELECT seq, mac FROM deletion_journal ORDER BY seq')).toEqual(before);
    expect((await j.verify()).status).toBe('verified');
    const marker = (g: number, id = 'ec1:x', owner = 'o1') => ({ commitmentId: id, ownerId: owner, generation: g, recordedAt: new Date(START), marker: '{}' });
    await expect(j.appendCommitmentMarker(marker(2))).rejects.toThrow(/journal_commitment_generation/);
    await j.appendCommitmentMarker(marker(1));
    await expect(j.appendCommitmentMarker(marker(1))).rejects.toThrow(/journal_commitment_generation|UNIQUE/);
    await expect(j.appendCommitmentMarker(marker(2, 'ec1:other'))).rejects.toThrow(/journal_commitment_generation/);
    await expect(j.appendCommitmentMarker(marker(2, 'ec1:x', 'o2'))).rejects.toThrow(/journal_commitment_generation/);
    await j.appendCommitmentMarker(marker(2));
    expect((await j.verify()).status).toBe('verified');
    await expect(db.run('DELETE FROM deletion_journal WHERE generation = 2')).rejects.toThrow(/append_only/);
    await expect(db.run("UPDATE deletion_journal SET marker = '{\"x\":1}' WHERE generation = 1")).rejects.toThrow(/append_only/);
    // A marker is never a deletion: replay, rebuild blocks and evidence ignore it.
    const entries = await j.entries();
    expect(entries.filter(isCommitmentMarker).map((e) => e.generation)).toEqual([1, 2]);
    expect(selectForReplay(entries, new Date(0)).some(isCommitmentMarker)).toBe(false);
    expect(parseBlocks(entries)).toEqual({ blocks: [], stray: [] });
    // Old-format (v2) code would see a v3 entry as a broken mac: an older version fails closed, never ignores it.
    await db.close();
  });

  it('none -> committed (generation 1) -> generation 2: both sides agree at every step; writes follow the state', async () => {
    const w = await world();
    expect(await commitmentVerdict(w.db, await w.journal.entries())).toEqual({ state: 'none', generation: 0, commitmentId: null, code: null });
    const m = await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    expect(await commitmentVerdict(w.db, await w.journal.entries())).toEqual({ state: 'committed', generation: 1, commitmentId: m.commitmentId, code: null });
    expect((await gateCheck(w.journal, w.db, w.auditKeys)).code).toBeNull();
    await addPreference(w.db, w.ownerId, 'Synthetic after commitment', w.clock.now());
    await syntheticCommit(w.db, w.auditKeys, w.clock.now(), { event: 'synthetic_checkpoint' });
    expect(await commitmentVerdict(w.db, await w.journal.entries())).toMatchObject({ state: 'committed', generation: 2, code: null });
    // The same committed database through a handle WITHOUT its journal: the state cannot be established, so no write.
    const bare = SqliteDatabase.open(w.dbPath);
    await expect(sealerFor(bare, w.ownerId)).rejects.toMatchObject({ code: 'encryption_unavailable' });
    await bare.close();
    expect((await verifyAuditChain(w.db, w.auditKeys)).status).toBe('verified');
    expect((await w.journal.verify()).status).toBe('verified');
  });

  it('an interrupted marker operation (journal written, database not) is PENDING: fail closed until its database half completes', async () => {
    const w = await world();
    const m = await writeJournalMarker(w.db, w.journal, w.clock.now());
    expect(await commitmentVerdict(w.db, await w.journal.entries())).toMatchObject({ state: 'pending', code: 'commitment_marker_pending' });
    await expect(addPreference(w.db, w.ownerId, 'refused', w.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    expect((await gateCheck(w.journal, w.db, w.auditKeys)).code).toBe('commitment_marker_pending');
    expect(w.journal.health).toEqual({ ok: false, code: 'commitment_marker_pending' });
    await refusedWith(createBackupStopped(w), 'deletion_journal_commitment_marker_pending');
    await w.start();
    // Any other write to the database first: the marker no longer names its audit head -> the database is BEHIND.
    await withAuditChain(w.db, w.auditKeys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event: 'synthetic.other', entityType: 'test' }, w.clock.now())).statement], result: undefined }));
    expect(await commitmentVerdict(w.db, await w.journal.entries())).toMatchObject({ state: 'inconsistent', code: 'commitment_database_behind' });
    // (In a second throwaway world, completing the database half right after the journal half establishes it.)
    const w2 = await world();
    const m2 = await writeJournalMarker(w2.db, w2.journal, w2.clock.now());
    await recordMarkerInDatabase(w2.db, w2.auditKeys, w2.clock.now(), m2);
    expect(await commitmentVerdict(w2.db, await w2.journal.entries())).toMatchObject({ state: 'committed', generation: 1 });
    expect(m.generation).toBe(1);
  });

  it('a database-only rollback (pre-commit database, committed journal) is detected and refused: writes, gate, backup', async () => {
    const w = await world();
    await w.stop();
    copyFileSync(w.dbPath, join(w.dir, 'older.db'));
    await w.start();
    await addPreference(w.db, w.ownerId, 'Synthetic later write', w.clock.now());
    await withAuditChain(w.db, w.auditKeys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event: 'synthetic.later', entityType: 'test' }, w.clock.now())).statement], result: undefined }));
    await w.stop();
    copyFileSync(w.dbPath, join(w.dir, 'precommit.db'));
    await w.start();
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    const swapTo = async (file: string) => {
      await w.stop();
      for (const s of ['-wal', '-shm']) rmSync(`${w.dbPath}${s}`, { force: true });
      copyFileSync(join(w.dir, file), w.dbPath);
      await w.start();
    };
    // The database file swapped for EXACTLY the state the marker was written against: indistinguishable from an
    // interrupted marker operation, so PENDING (still fail closed; completing it would commit this same state again).
    await swapTo('precommit.db');
    expect(await commitRowsAndVerdict(w)).toEqual({ rows: 0, state: 'pending', code: 'commitment_marker_pending' });
    await expect(addPreference(w.db, w.ownerId, 'refused', w.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    // Swapped for an OLDER state (any audited change since): the database is BEHIND the journal.
    await swapTo('older.db');
    expect(await commitRowsAndVerdict(w)).toEqual({ rows: 0, state: 'inconsistent', code: 'commitment_database_behind' });
    await expect(addPreference(w.db, w.ownerId, 'refused', w.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    expect((await gateCheck(w.journal, w.db, w.auditKeys)).code).toBe('commitment_database_behind');
    await refusedWith(createBackupStopped(w), 'deletion_journal_commitment_database_behind');
  });

  it('a stale journal (older copy, or an older generation) and a bare commitment row are refused as missing or incomplete evidence', async () => {
    const w = await world();
    await w.stop();
    copyFileSync(w.jpath, join(w.dir, 'journal-0.db'));
    await w.start();
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    await w.stop();
    copyFileSync(w.jpath, join(w.dir, 'journal-1.db'));
    await w.start();
    await syntheticCommit(w.db, w.auditKeys, w.clock.now(), { event: 'synthetic_checkpoint' });
    // Generation 2 database with the generation-1 journal, then with the pre-commit journal.
    for (const [copy, gen] of [['journal-1.db', 1], ['journal-0.db', 0]] as const) {
      await w.stop();
      for (const s of ['-wal', '-shm']) rmSync(`${w.jpath}${s}`, { force: true });
      copyFileSync(join(w.dir, copy), w.jpath);
      await w.start();
      expect((await w.journal.commitmentMarkers()).length).toBe(gen);
      expect(await commitmentVerdict(w.db, await w.journal.entries())).toMatchObject({ state: 'inconsistent', code: 'commitment_marker_missing' });
      await expect(addPreference(w.db, w.ownerId, 'refused', w.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
      expect((await gateCheck(w.journal, w.db, w.auditKeys)).code).toBe('commitment_marker_missing');
    }
    // A bare commitment row (no recorded marker) in a fresh world: incomplete.
    const w2 = await world();
    await w2.db.run('INSERT INTO encryption_commitment (id, committed_at, dk_version) VALUES (1, ?, NULL)', [w2.clock.now().toISOString()]);
    expect(await commitmentVerdict(w2.db, await w2.journal.entries())).toMatchObject({ state: 'inconsistent', code: 'commitment_evidence_incomplete' });
    await expect(addPreference(w2.db, w2.ownerId, 'refused', w2.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
  });

  it('tampered, mismatched or forged evidence fails closed: marker text, database record, wrong mac, unauthenticated journal', async () => {
    const w = await world();
    const m = await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    const entries = await w.journal.entries();
    const d = await databaseCommitmentEvidence(w.db);
    const j = journalCommitmentEvidence(entries);
    expect(assessCommitment(d, j).state).toBe('committed');
    // The journal side altered: its mac no longer authenticates (journal verification fails before any assessment).
    const jdb = w.journal.db as SqliteDatabase;
    await tamper(jdb, 'deletion_journal', 'UPDATE deletion_journal SET marker = ? WHERE generation = 1', [entries.find(isCommitmentMarker)!.marker!.replace('"committed"', '"committedX"')]);
    expect((await gateCheck(w.journal, w.db, w.auditKeys)).journal).toBe('failed');
    // (And, read without the mac check, it no longer agrees with the database.)
    expect(assessCommitment(d, journalCommitmentEvidence(await w.journal.entries()))).toMatchObject({ state: 'inconsistent', code: 'commitment_evidence_mismatch' });
    // A malformed marker body: invalid.
    expect(assessCommitment(d, journalCommitmentEvidence(entries.map((e) => (isCommitmentMarker(e) ? { ...e, marker: 'not json' } : e))))).toMatchObject({ code: 'commitment_evidence_invalid' });
    // The database record naming another journal mac (written with the audit key: authenticated but wrong).
    expect(assessCommitment({ ...d, records: [{ ...d.records[0]!, journalMac: 'f'.repeat(64) }] }, j)).toMatchObject({ code: 'commitment_evidence_mismatch' });
    // Its identity not derived from the row (another commit time): mismatch/invalid.
    expect(assessCommitment({ ...d, committedAt: '2026-01-01T00:00:00.000Z' }, j).state).toBe('inconsistent');
    // Duplicated or skipped generations in the database's records: invalid.
    expect(assessCommitment({ ...d, records: [d.records[0]!, d.records[0]!] }, j)).toMatchObject({ code: 'commitment_evidence_invalid' });
    // The database record altered in place: the audit chain no longer verifies (the gate pauses everything).
    const w2 = await world();
    await syntheticCommit(w2.db, w2.auditKeys, w2.clock.now());
    await tamper(w2.db, 'audit_logs', "UPDATE audit_logs SET metadata = replace(metadata, '\"generation\":1', '\"generation\":2') WHERE event = ?", [COMMITMENT_MARKER_EVENT]);
    expect((await gateCheck(w2.journal, w2.db, w2.auditKeys)).code).toBe('audit_unverified');
    expect(m.generation).toBe(1);
  });
});

/** Backups run with "the server" stopped. */
async function createBackupStopped(w: World) {
  await w.stop();
  try {
    return await createBackup(w.env());
  } finally {
    await w.start();
  }
}
async function commitRowsAndVerdict(w: World) {
  const v = await commitmentVerdict(w.db, await w.journal.entries());
  return { rows: await commitmentRows(w.db), state: v.state, code: v.code };
}

// ---- backup and restore ---------------------------------------------------------------------------------------------

describe('F10.12 Stage C prep part 2: backup and restore with commitment evidence and purged records', () => {
  it('before commitment: backup and restore are unchanged, and the manifests record no commitment', async () => {
    const w = await world();
    const b0 = await createBackupStopped(w);
    expect(readSet(w.env(), 'primary', b0.primary.id).manifest['commitment']).toEqual({ committed: false, generation: 0, commitmentId: null, invalid: false, records: [] });
    expect(readSet(w.env(), 'journal', b0.journal.id).manifest['journal']['commitment']).toEqual({ generation: 0, commitmentId: null, invalid: false, markers: [] });
    expect(await verifyBackup(w.env(), 'primary', b0.primary.id)).toMatchObject({ chain: 'verified', commitmentGeneration: 0 });
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b0.primary.id });
    expect(r).toMatchObject({ encryption: 'verified', gate: null });
    await w.start();
    expect(await w.login()).toBe(200);
    expect(await commitmentRows(w.db)).toBe(0);
  });

  it('a committed, purged backup verifies and restores without plaintext; its manifest records the commitment', async () => {
    const w = await world();
    await commitAndPurge(w);
    const b1 = await createBackupStopped(w);
    const pm = readSet(w.env(), 'primary', b1.primary.id).manifest['commitment'];
    expect(pm).toMatchObject({ committed: true, generation: 1, invalid: false });
    expect(readSet(w.env(), 'journal', b1.journal.id).manifest['journal']['commitment']).toMatchObject({ generation: 1, commitmentId: pm.commitmentId });
    expect(await verifyBackup(w.env(), 'primary', b1.primary.id)).toMatchObject({ commitmentGeneration: 1 });
    expect(await verifyBackup(w.env(), 'journal', b1.journal.id)).toMatchObject({ commitmentGeneration: 1 });
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b1.primary.id });
    expect(r).toMatchObject({ encryption: 'verified', gate: null });
    await w.start();
    expect(await w.login()).toBe(200);
    expect(await commitRowsAndVerdict(w)).toEqual({ rows: 1, state: 'committed', code: null });
    expect((await verifyBackfill(w.bctx(), await w.keys())).ok).toBe(true);
    // Still ciphertext-only after the restore.
    const p = await addPreference(w.db, w.ownerId, 'Synthetic after restore', w.clock.now());
    expect(await w.db.first('SELECT text, text_ct IS NOT NULL AS ct FROM user_preferences WHERE id = ?', [p.id])).toEqual({ text: null, ct: 1 });
  });

  it('a committed backup with a tampered copy, a lost copy or a wrong keyed hash is refused by verify and by restore', async () => {
    for (const damage of ['tampered', 'lost', 'hash'] as const) {
      const w = await world();
      await commitAndPurge(w);
      if (damage === 'tampered') await tamper(w.db, 'memories', 'UPDATE memories SET content_ct = ? WHERE id = ?', ['enc:v1:AAAA', w.m1.id]);
      if (damage === 'lost') await tamper(w.db, 'memories', 'UPDATE memories SET content_ct = NULL WHERE id = ?', [w.m1.id]);
      if (damage === 'hash') await tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = ? WHERE id = ?', [`hmac:v1:${(await w.keys()).indexKeys.current}:${'0'.repeat(64)}`, w.m1.id]);
      const b = await createBackupStopped(w);
      await refusedWith(verifyBackup(w.env(), 'primary', b.primary.id), 'encrypted_records_unverified');
      await w.stop();
      const live = readFileSync(w.dbPath);
      // (A lost copy of a required value also breaks the table's own CHECK: restore's integrity check refuses it first.)
      await refusedWith(restoreBackup(w.env(), { backupId: b.primary.id }), damage === 'lost' ? 'backup_integrity_failed' : 'encrypted_records_unverified');
      expect(readFileSync(w.dbPath).equals(live), damage).toBe(true);
    }
  });

  it('a pre-commitment backup is refused once newer commitment evidence exists: live database, live journal, or other manifests', async () => {
    const w = await world();
    const b0 = await createBackupStopped(w);
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    await purge(w.db);
    await createBackupStopped(w);
    await w.stop();
    const live = readFileSync(w.dbPath);
    // (a) everything live.
    await refusedWith(restoreBackup(w.env(), { backupId: b0.primary.id }), 'backup_precedes_commitment');
    // (b) the live database lost: the live journal and the manifests still establish the commitment.
    rmSync(w.dbPath);
    for (const s of ['-wal', '-shm']) rmSync(`${w.dbPath}${s}`, { force: true });
    await refusedWith(restoreBackup(w.env(), { backupId: b0.primary.id }), 'backup_precedes_commitment');
    writeFileSync(w.dbPath, live);
    expect(existsSync(w.dbPath)).toBe(true);
  });

  it('an OLD database with an OLD journal never reverses commitment: both live ones lost, the pre-commit pair is refused', async () => {
    const w = await world();
    const b0 = await createBackupStopped(w);
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    await purge(w.db);
    await createBackupStopped(w);
    await w.stop();
    for (const p of [w.dbPath, w.jpath]) for (const s of ['', '-wal', '-shm']) rmSync(`${p}${s}`, { force: true });
    await refusedWith(restoreBackup(w.env(), { backupId: b0.primary.id, journalBackupId: b0.journal.id }), 'backup_precedes_commitment');
    expect(existsSync(w.dbPath)).toBe(false);
    // A post-commit manifest that no longer authenticates: the evidence cannot be established, still refused.
    const w2 = await world();
    const c0 = await createBackupStopped(w2);
    await syntheticCommit(w2.db, w2.auditKeys, w2.clock.now());
    await purge(w2.db);
    const c1 = await createBackupStopped(w2);
    await w2.stop();
    for (const p of [w2.dbPath, w2.jpath]) for (const s of ['', '-wal', '-shm']) rmSync(`${p}${s}`, { force: true });
    const mpath = join(w2.config.backup.dir, c1.primary.id, 'manifest.json');
    const manifest = JSON.parse(readFileSync(mpath, 'utf8'));
    manifest['mac'] = '0'.repeat(64);
    writeFileSync(mpath, JSON.stringify(manifest, null, 2));
    writeFileSync(join(w2.config.backup.dir, c1.primary.id, 'COMPLETE'), (await import('../src/crypto/backup-format')).sha256File(mpath));
    // (A manifest that claims a commitment but does not authenticate is never ignored.)
    await refusedWith(restoreBackup(w2.env(), { backupId: c0.primary.id, journalBackupId: c0.journal.id }), 'commitment_evidence_unverifiable');
    // With it gone entirely, the journal backup's manifest (which authenticates) still establishes the commitment.
    rmSync(join(w2.config.backup.dir, c1.primary.id), { recursive: true });
    await refusedWith(restoreBackup(w2.env(), { backupId: c0.primary.id, journalBackupId: c0.journal.id }), 'backup_precedes_commitment');
    expect(existsSync(w2.dbPath)).toBe(false);
  });

  it('a backup of an older generation is stale once a newer generation exists', async () => {
    const w = await world();
    await commitAndPurge(w);
    const b1 = await createBackupStopped(w);
    await syntheticCommit(w.db, w.auditKeys, w.clock.now(), { event: 'synthetic_checkpoint' });
    await createBackupStopped(w);
    await w.stop();
    await refusedWith(restoreBackup(w.env(), { backupId: b1.primary.id }), 'backup_commitment_stale');
  });

  it('an interrupted restore: recovery installs a prepared committed copy, but never once the evidence has moved past it', async () => {
    const w = await world();
    await commitAndPurge(w);
    const b1 = await createBackupStopped(w);
    await w.stop();
    const crash = (p: string) => { if (p === 'before_install') throw new Error('synthetic crash'); };
    await expect(restoreBackup(w.env({ hook: crash }), { backupId: b1.primary.id })).rejects.toThrow('synthetic crash');
    expect((await recoverRestore(w.env())).actions).toEqual(['install_resumed']);
    await w.start();
    expect(await commitRowsAndVerdict(w)).toEqual({ rows: 1, state: 'committed', code: null });
    // Again, but before recovery a newer generation is recorded: recovery refuses and installs nothing.
    const b2 = await createBackupStopped(w);
    await w.stop();
    await expect(restoreBackup(w.env({ hook: crash }), { backupId: b2.primary.id })).rejects.toThrow('synthetic crash');
    // The journal half of a newer generation (the live database is only read, so it stays the preserved original).
    const ro = SqliteDatabase.openReadOnly(w.dbPath);
    const jdb = SqliteDatabase.open(w.jpath);
    await writeJournalMarker(ro, new DeletionJournal(jdb, [J1]), w.clock.now(), 'synthetic_checkpoint');
    await ro.close();
    await jdb.close();
    const live = readFileSync(w.dbPath);
    await refusedWith(recoverRestore(w.env()), 'backup_commitment_stale');
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
  });

  it('journal replay on a purged backup erases the deleted record (erased, not purged) and keeps every other purged value', async () => {
    const w = await world();
    await commitAndPurge(w);
    const b1 = await createBackupStopped(w);
    w.clock.advance(MIN);
    expect((await w.json('DELETE', `/memories/${w.m2.id}`)).status).toBe(204);
    await w.stop();
    const r = await restoreBackup(w.env(), { backupId: b1.primary.id });
    expect(r.replay.applied).toBeGreaterThanOrEqual(1);
    await w.start();
    expect(await w.db.first('SELECT status, content, content_ct, content_mac FROM memories WHERE id = ?', [w.m2.id])).toEqual({ status: 'deleted', content: '', content_ct: null, content_mac: null });
    expect(await w.db.first('SELECT content, content_ct IS NOT NULL AS ct FROM memories WHERE id = ?', [w.m1.id])).toEqual({ content: null, ct: 1 });
    const v = await verifyBackfill(w.bctx(), await w.keys());
    expect(v.ok).toBe(true);
    expect(v.fields.find((f) => f.table === 'memories' && f.column === 'content')!.purged).toBeGreaterThan(0);
  });
});

// ---- targeted cases (each safeguard on its own) ---------------------------------------------------------------------

describe('F10.12 Stage C prep part 2: each safeguard on its own', () => {
  it('an empty copy alone makes verification fail (inconsistent blocks ok)', async () => {
    const w = await world();
    await commitAndPurge(w);
    const m2 = (await w.db.first<{ version: number }>('SELECT version FROM memories WHERE id = ?', [w.m2.id]))!;
    const spec = FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'content')!;
    const emptyCopy = await encryptForField(await w.keys(), spec, { rowId: w.m2.id, ownerId: w.ownerId, recordVersion: m2.version }, '');
    await tamper(w.db, 'memories', 'UPDATE memories SET content_ct = ?, content_mac = NULL WHERE id = ?', [emptyCopy, w.m2.id]);
    const v = await verifyBackfill(w.bctx(), await w.keys());
    // (Its keyed hash went with it: the empty value hashes to nothing, so no hash problem; only the copy is reported.)
    expect(problems(v)).toEqual({ fields: [`inconsistent:memories.content:${w.m2.id}`], hashes: [], searchText: [] });
    expect(v.ok).toBe(false);
  });

  it('before commitment a purged-looking row is NOT read from its copy: its keyed hash is reported as before', async () => {
    const w = await world();
    await tamper(w.db, 'memories', 'UPDATE memories SET subject = NULL WHERE id = ?', [w.m1.id]);
    const p = problems(await verifyBackfill(w.bctx(), await w.keys()));
    expect(p.fields).toEqual([`unexpected:memories.subject:${w.m1.id}`]);
    expect(p.hashes).toEqual([`unexpected:memories.subject_mac:${w.m1.id}`]);
  });

  it('a purged memory with a stale remnant search text (its copy intact) is reported', async () => {
    const w = await world();
    await commitAndPurge(w);
    await tamper(w.db, 'memories', "UPDATE memories SET search_text = 'stale remnant' WHERE id = ?", [w.m1.id]);
    expect(problems(await verifyBackfill(w.bctx(), await w.keys())).searchText).toEqual([`memories:${w.m1.id}`]);
  });

  it('a hash write for a purged row lands only if the copy it was computed from is unchanged', async () => {
    const w = await world();
    await commitAndPurge(w);
    await tamper(w.db, 'memories', 'UPDATE memories SET subject_mac = NULL WHERE id = ?', [w.m1.id]);
    const keys = await w.keys();
    const row = (await w.db.first<{ version: number }>('SELECT version FROM memories WHERE id = ?', [w.m1.id]))!;
    const other = await encryptForField(keys, FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'subject')!, { rowId: w.m1.id, ownerId: w.ownerId, recordVersion: row.version }, 'someone else');
    // The copy changes between the read and the write (a concurrent change): the write must not land.
    const db = w.db;
    const racing = Object.create(db) as Database;
    racing.batch = async (stmts) => {
      await tamper(db, 'memories', 'UPDATE memories SET subject_ct = ? WHERE id = ?', [other, w.m1.id]);
      return db.batch(stmts);
    };
    await catchUpKeyedHashes({ ...w.bctx(), db: racing }, keys);
    expect((await db.first<{ subject_mac: string | null }>('SELECT subject_mac FROM memories WHERE id = ?', [w.m1.id]))!.subject_mac).toBeNull();
  });

  it('classification: same audit position but another mac is BEHIND, and a journal two generations ahead is BEHIND, not pending', async () => {
    const w = await world();
    const m = await writeJournalMarker(w.db, w.journal, w.clock.now());
    const d = await databaseCommitmentEvidence(w.db);
    const j = journalCommitmentEvidence(await w.journal.entries());
    expect(assessCommitment(d, j).state).toBe('pending');
    expect(assessCommitment({ ...d, head: { seq: d.head!.seq, mac: 'f'.repeat(64) } }, j)).toMatchObject({ state: 'inconsistent', code: 'commitment_database_behind' });
    // A second marker on the journal alone (generation 2 of the same commitment).
    await w.journal.appendCommitmentMarker({ commitmentId: m.commitmentId, ownerId: w.ownerId, generation: 2, recordedAt: w.clock.now(), marker: JSON.parse(JSON.stringify(m.entry.marker)).replace('"generation":1', '"generation":2').replace('"event":"committed"', '"event":"synthetic_checkpoint"') });
    expect(assessCommitment(d, journalCommitmentEvidence(await w.journal.entries()))).toMatchObject({ state: 'inconsistent', code: 'commitment_database_behind' });
  });

  it('journal markers out of order, of another commitment, or whose body names another generation are invalid', async () => {
    const w = await world();
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    const d = await databaseCommitmentEvidence(w.db);
    const entries = await w.journal.entries();
    const first = entries.find(isCommitmentMarker)!;
    const as = (g: number, id = first.record_id) => ({ ...first, seq: first.seq + g, generation: g, record_id: id, marker: first.marker!.replace('"generation":1', `"generation":${g}`).replace(first.record_id, id) });
    expect(assessCommitment(d, journalCommitmentEvidence([...entries, as(3)]))).toMatchObject({ code: 'commitment_evidence_invalid' }); // skipped generation 2
    expect(assessCommitment(d, journalCommitmentEvidence([...entries, as(2, 'ec1:another')]))).toMatchObject({ code: 'commitment_evidence_invalid' }); // another commitment
    expect(assessCommitment(d, journalCommitmentEvidence(entries.map((e) => (isCommitmentMarker(e) ? { ...e, generation: 2 } : e))))).toMatchObject({ code: 'commitment_evidence_invalid' }); // body says 1
    expect(assessCommitment(d, journalCommitmentEvidence(entries.map((e) => (isCommitmentMarker(e) ? { ...e, marker: e.marker!.replace('"generation":1', '"generation":2') } : e))))).toMatchObject({ code: 'commitment_evidence_invalid' }); // column 1, body 2
  });

  it('the journal authenticates a marker\'s generation (mac v3), and its rules refuse a skipped generation', async () => {
    const w = await world();
    const m = await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    const jdb = w.journal.db as SqliteDatabase;
    await expect(w.journal.appendCommitmentMarker({ commitmentId: m.commitmentId, ownerId: w.ownerId, generation: 3, recordedAt: w.clock.now(), marker: '{}' })).rejects.toThrow(/journal_commitment_generation/);
    await tamper(jdb, 'deletion_journal', 'UPDATE deletion_journal SET generation = 7 WHERE generation = 1');
    const v = await w.journal.verify();
    expect(v.status).toBe('failed');
    expect(v.failures[0]!.code).toBe('mac_invalid');
  });

  it('restore: the live journal ALONE establishes the commitment (no backup taken after it, live database lost)', async () => {
    const w = await world();
    const b0 = await createBackupStopped(w);
    await addPreference(w.db, w.ownerId, 'Synthetic later write', w.clock.now()); // (so the marker names a newer audit head than B0's)
    await withAuditChain(w.db, w.auditKeys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event: 'synthetic.later', entityType: 'test' }, w.clock.now())).statement], result: undefined }));
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    await w.stop();
    for (const s of ['', '-wal', '-shm']) rmSync(`${w.dbPath}${s}`, { force: true });
    await refusedWith(restoreBackup(w.env(), { backupId: b0.primary.id }), 'backup_precedes_commitment');
  });

  it('restore: the live database ALONE establishes the commitment (journal lost, only pre-commit backups exist)', async () => {
    const w = await world();
    const b0 = await createBackupStopped(w);
    await syntheticCommit(w.db, w.auditKeys, w.clock.now());
    await w.stop();
    for (const s of ['', '-wal', '-shm']) rmSync(`${w.jpath}${s}`, { force: true });
    const live = readFileSync(w.dbPath);
    await refusedWith(restoreBackup(w.env(), { backupId: b0.primary.id, journalBackupId: b0.journal.id, journalGapApproved: true }), 'backup_precedes_commitment');
    expect(readFileSync(w.dbPath).equals(live)).toBe(true);
  });
});
