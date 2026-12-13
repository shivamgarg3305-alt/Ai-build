// F10.6: application dual-write (migration 0021, src/crypto/dual-write.ts). Synthetic data and synthetic keys only.
// Plaintext stays the source of truth; every write keeps its encrypted copy current, in the same statement.
import { importBinaryDocument } from '../src/library/library';
import { makeDocx } from './synthetic-files';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { actionResponseSchema, operatorPrepareResponseSchema, type ActionInfo } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange, renameConversation } from '../src/assistant/conversations';
import { addPreference, savePersonalitySettings } from '../src/assistant/store';
import { issueDevice } from '../src/auth/devices';
import { createSession, rotateSession } from '../src/auth/sessions';
import { decryptField, randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { sealerFor } from '../src/crypto/dual-write';
import { encryptForField, FIELD_REGISTRY, readEncryptedField, rollbackBackfill, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, type KeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import type { Database } from '../src/db/types';
import { addVersion, createEntity, createLink, correctLink, deleteEntity, deleteLink } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory, getMemory, setStatus, type VaultContext } from '../src/memory/vault';
import { setPreferences } from '../src/notifications/service';
import { client, createTestApp, CSRF_HEADERS, MIGRATIONS_DIR, PASSWORD, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const SECRET_TEXT = 'synthetic-private-phrase';
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source note' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.6 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

/** An app with a synthetic wrapping key, an owner, and (unless `active` is false) encryption on: 'backfilling'. */
async function setup(options: { active?: boolean; configureKeys?: boolean } = {}) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, env: options.configureKeys === false ? {} : { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const wk = await importServerWrappingKey('w1', secret);
  const keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [wk] }, generateRecoveryKey());
  const bctx = (db: Database = app.db) => ({ db, auditKeys, userId, now: clock.now() });
  const vctx = (db: Database = app.db): VaultContext => ({ db, auditKeys, userId, now: clock.now() });
  const marks = new Map<string, number>();
  const activate = async () => {
    for (const t2 of new Set(FIELD_REGISTRY.map((f) => f.table))) marks.set(t2, (await app.db.first<{ m: number | null }>(`SELECT MAX(rowid) AS m FROM ${t2}`))?.m ?? 0);
    await startBackfill(bctx(), keys);
  };
  if (options.active !== false) await activate();
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const reauth = async () => expect((await api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  return { ...app, clock, userId, keys, wk, bctx, vctx, activate, marks, api, json, reauth };
}
type S = Awaited<ReturnType<typeof setup>>;

interface Problem {
  field: string;
  rowId: string;
  issue: 'missing' | 'mismatched' | 'on_empty';
}
/**
 * The F10.6 invariant: every stored copy decrypts (under its bound table, column, row, owner and version) to exactly
 * its plaintext; no copy on an empty value; and every value written while encryption was on has a copy.
 */
async function consistency(s: S, keys: KeyHierarchy = s.keys): Promise<{ problems: Problem[]; copies: Set<string> }> {
  const problems: Problem[] = [];
  const copies = new Set<string>();
  for (const f of FIELD_REGISTRY) {
    const rows = await s.db.all<{ rid: number; rowId: string; ownerId: string; v: number | null; plain: string | null; ct: string | null }>(
      `SELECT rowid AS rid, ${f.idColumn} AS rowId, ${f.ownerColumn} AS ownerId, ${f.versionColumn ?? 'NULL'} AS v, ${f.column} AS plain, ${f.ctColumn} AS ct FROM ${f.table}`,
    );
    for (const r of rows) {
      const field = `${f.table}.${f.column}`;
      const empty = r.plain === null || r.plain === '';
      if (r.ct === null) {
        if (!empty && s.marks.size > 0 && r.rid > (s.marks.get(f.table) ?? 0)) problems.push({ field, rowId: String(r.rowId), issue: 'missing' });
        continue;
      }
      if (empty) {
        problems.push({ field, rowId: String(r.rowId), issue: 'on_empty' });
        continue;
      }
      copies.add(field);
      const plain = await readEncryptedField(keys, f, { rowId: String(r.rowId), ownerId: String(r.ownerId), recordVersion: r.v }, r.ct).catch(() => null);
      if (plain !== r.plain) problems.push({ field, rowId: String(r.rowId), issue: 'mismatched' });
    }
  }
  return { problems, copies };
}
const expectConsistent = async (s: S) => {
  const { problems, copies } = await consistency(s);
  expect(problems).toEqual([]);
  return copies;
};
const interrupted = (db: Database): Database => ({ ...db, batch: (statements) => db.batch([...statements, { sql: 'INSERT INTO simulated_crash_table VALUES (1)' }]), run: db.run.bind(db), all: db.all.bind(db), first: db.first.bind(db), ping: db.ping.bind(db), driver: db.driver });
const snapshot = async (s: S, tables: string[]) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await s.db.all(`SELECT * FROM ${t} ORDER BY rowid`)])));

/** Every application write path that touches an encrypted field, driven through the real code (synthetic content). */
async function exerciseEveryWritePath(s: S, onStep: () => Promise<void> = async () => {}) {
  const ctx = s.vctx();
  // Conversations and messages.
  const conv = crypto.randomUUID();
  await appendExchange(s.db, s.userId, { conversationId: conv, create: true, userMessage: `${SECRET_TEXT} question`, reply: { content: `${SECRET_TEXT} answer`, metadata: {} } } as never, s.clock.now());
  await appendExchange(s.db, s.userId, { conversationId: conv, create: false, userMessage: 'second synthetic message', reply: { content: 'second synthetic reply', metadata: {} } } as never, s.clock.now());
  expect(await renameConversation(s.db, s.userId, conv, 'Renamed synthetic conversation')).toBe('renamed');
  await onStep();
  // Preferences, personality, notification preferences.
  await addPreference(s.db, s.userId, `${SECRET_TEXT} preference`, s.clock.now());
  const personality = (await (await s.json('GET', '/assistant/personality')).body) as { settings: Record<string, unknown> };
  await savePersonalitySettings(s.db, s.userId, personality.settings as never, s.clock.now());
  await savePersonalitySettings(s.db, s.userId, { ...personality.settings, proactivity: 'reserved' } as never, s.clock.now()); // the upsert's update branch, changed
  const prefs = (await s.json('GET', '/notifications/preferences')).body as { preferences: unknown };
  await setPreferences(s.db, s.services.config.auditKeys, s.userId, prefs.preferences as never, s.clock.now());
  // The update branch, with a changed value (quiet hours set).
  await setPreferences(s.db, s.services.config.auditKeys, s.userId, { ...(prefs.preferences as object), quietHours: { start: '22:00', end: '07:00', timeZone: 'UTC' } } as never, s.clock.now());
  await onStep();
  // Sessions (new, rotated) and trusted devices.
  const session = await createSession(s.db, s.services.config.sessionKeys, s.userId, s.services.config.session, s.clock.now(), { deviceLabel: 'Synthetic device label' });
  expect(await rotateSession(s.db, s.services.config.sessionKeys, { sessionId: session.sessionId, userId: s.userId }, s.clock.now())).not.toBeNull();
  await issueDevice(s.db, s.services.config.deviceKeys, s.userId, 'Synthetic trusted device', s.clock.now(), s.services.config.devices);
  await onStep();
  // Memory: create, correct (new version), status change, delete (erasure).
  const m1 = (await createMemory(ctx, { category: 'fact', content: `${SECRET_TEXT} memory`, subject: 'owner', attribute: 'favourite colour', evidence, status: 'active', change: 'created' })).memory;
  await correctMemory(ctx, m1.id, { content: `${SECRET_TEXT} memory corrected`, reason: 'synthetic reason', evidence });
  await setStatus(ctx, m1.id, 'outdated');
  const m2 = (await createMemory(ctx, { category: 'fact', content: 'synthetic memory to delete', evidence, status: 'active', change: 'created' })).memory;
  // Life graph: entities, versions, links, corrections, deletions.
  const e1 = (await createEntity(ctx, { type: 'person', title: `${SECRET_TEXT} person`, note: 'synthetic note', evidence })).entity;
  const e2 = (await createEntity(ctx, { type: 'person', title: 'Synthetic second person', evidence })).entity;
  await addVersion(ctx, e1.id, { change: 'corrected', title: 'Synthetic person corrected', note: 'synthetic correction note', evidence });
  const link = await createLink(ctx, { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  const link2 = await correctLink(ctx, link.id, { note: 'synthetic corrected link note', evidence });
  await createLink(ctx, { from: { kind: 'entity', id: e2.id }, to: { kind: 'memory', id: m2.id }, relation: 'relates_to', note: 'link to a memory', evidence });
  await onStep();
  await deleteLink(ctx, link2.id);
  await deleteMemory(ctx, m2.id); // also erases link3
  await deleteEntity(ctx, e2.id);
  // Integrations: connect, import, delete an imported record, disconnect (through the API, as the owner does).
  await s.reauth();
  expect((await s.json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
  expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  await onStep();
  const record = (await s.db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!;
  await s.reauth();
  expect((await s.json('DELETE', `/integrations/records/${record.id}`)).status).toBe(204);
  expect((await s.json('POST', '/integrations/mock_calendar/disconnect')).status).toBe(200);
  await onStep();
  // Controlled actions: propose, prepare, approve, execute (sandbox item, result).
  for (const [capability, resource] of [['prepare', 'calendar'], ['execute', 'calendar']]) expect((await s.json('PUT', '/permissions', { capability, resource, state: 'enabled' })).status).toBe(200);
  const prepared = operatorPrepareResponseSchema.parse((await s.json('POST', '/operator/prepare', { request: 'Add an event called Synthetic team lunch on 2026-12-18 at 12:30', clientRequestId: crypto.randomUUID() })).body);
  const approved = actionResponseSchema.parse((await s.json('POST', `/actions/${prepared.action!.id}/approve`, { payloadHash: prepared.action!.payloadHash })).body).action as ActionInfo;
  expect((await s.json('POST', `/actions/${approved.id}/execute`, { approvalId: approved.approval!.id })).status).toBe(200);
  await onStep();
  // Family legacy (migration 0027): a family member's label. (Through the owner's route, whose response shows the owner
  // the label, so it is not the never-shown secret text.)
  const family = await s.json('POST', '/family-members', { label: 'Synthetic relative label', grants: { memories: true, life: false } });
  expect(family.status, JSON.stringify(family.body)).toBe(201);
  await onStep();
  // F6 (migration 0028): a library document (title, text, file name) and a correction (a new version).
  const doc = await s.json('POST', '/library/documents', { fileName: 'synthetic-doc.txt', content: 'Synthetic document text' });
  expect(doc.status, JSON.stringify(doc.body)).toBe(201);
  expect((await s.json('POST', `/library/${(doc.body as { item: { id: string } }).item.id}/corrections`, { content: 'Synthetic corrected text' })).status).toBe(200);
  await onStep();
  // F6 (migration 0030): a Word document, whose original file is kept with version 1.
  await importBinaryDocument({ db: s.db, userId: s.userId, auditKeys: s.services.config.auditKeys, now: s.clock.now() }, s.services.documentExtractor, { fileName: 'synthetic.docx', bytes: makeDocx(['Synthetic Word text']) });
  await onStep();
  // Principle 16 (migration 0031): a recorded goal review with observations.
  expect((await s.json('POST', '/goals/reviews', { kind: 'lifelong', period: 'lifelong', observations: 'Synthetic review observations' })).status).toBe(201);
  await onStep();
  // R6 (migration 0034): an owner reminder and an edit (a new version with its own copy).
  const reminder = await s.json('POST', '/reminders', { text: 'Synthetic reminder text', date: '2027-06-01', time: '09:00', timeZone: 'UTC' });
  expect(reminder.status, JSON.stringify(reminder.body)).toBe(201);
  expect((await s.json('PATCH', `/reminders/${(reminder.body as { reminder: { id: string } }).reminder.id}`, { expectedVersion: 1, text: 'Synthetic reminder text, edited' })).status).toBe(200);
  await onStep();
  return { conv, m1, e1 };
}

describe('F10.6 encryption off (the default): nothing changes', () => {
  it('writes no copies and needs no keys: every path works exactly as before', async () => {
    const s = await setup({ active: false, configureKeys: false });
    await exerciseEveryWritePath(s);
    for (const f of FIELD_REGISTRY) expect(await s.db.all(`SELECT 1 FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`), f.ctColumn).toEqual([]);
    expect((await s.db.first<{ state: string }>('SELECT state FROM encryption_state'))!.state).toBe('plaintext');
  });
});

describe('F10.6 every application write path keeps plaintext and copy together', () => {
  it('writes a verified copy for every encrypted field the application writes, and leaves no value without one', async () => {
    const s = await setup();
    // Checked after every step (later steps erase or withdraw some values, which correctly clears their copies).
    const copies = new Set<string>();
    await exerciseEveryWritePath(s, async () => {
      for (const c of await expectConsistent(s)) copies.add(c);
    });
    await expectConsistent(s);
    // Every encrypted field except the owner's own users row (written only at registration, before keys can exist).
    expect([...copies].sort()).toEqual(FIELD_REGISTRY.map((f) => `${f.table}.${f.column}`).filter((f) => !f.startsWith('users.')).sort());
    // And the backfill then completes and verifies the remainder (rows written before encryption was switched on).
    await runBackfill(s.bctx(), s.keys);
    expect((await verifyBackfill(s.bctx(), s.keys)).ok).toBe(true);
  });

  it('erasure clears the copies of erased values; a tombstone default keeps a copy bound to its version', async () => {
    const s = await setup();
    const ctx = s.vctx();
    const m = (await createMemory(ctx, { category: 'fact', content: `${SECRET_TEXT} erase me`, subject: 's', attribute: 'a', evidence, status: 'active', change: 'created' })).memory;
    await correctMemory(ctx, m.id, { content: `${SECRET_TEXT} erase me v2`, reason: 'synthetic', evidence });
    await deleteMemory(ctx, m.id);
    const row = (await s.db.first<Record<string, string | null>>('SELECT content, content_ct, subject_ct, attribute_ct, metadata, metadata_ct, version FROM memories WHERE id = ?', [m.id]))!;
    expect([row['content'], row['content_ct'], row['subject_ct'], row['attribute_ct']]).toEqual(['', null, null, null]);
    expect(await decryptField(s.keys.dataKeys, { table: 'memories', column: 'metadata', rowId: m.id, ownerId: s.userId, recordVersion: 2 }, row['metadata_ct']!)).toBe('{}');
    expect(await s.db.all('SELECT content_ct, source_ref_ct, reason_ct FROM memory_versions WHERE memory_id = ? AND (content_ct IS NOT NULL OR source_ref_ct IS NOT NULL OR reason_ct IS NOT NULL)', [m.id])).toEqual([]);
    const e = (await createEntity(ctx, { type: 'person', title: 'Synthetic erased person', note: 'n', evidence })).entity;
    await addVersion(ctx, e.id, { change: 'corrected', title: 'Synthetic erased person v2', evidence });
    await deleteEntity(ctx, e.id);
    const versions = await s.db.all<{ id: string; version: number; details: string; details_ct: string; title_ct: string | null }>('SELECT id, version, details, details_ct, title_ct FROM life_entity_versions WHERE entity_id = ? ORDER BY version', [e.id]);
    expect(versions.map((v) => [v.details, v.title_ct])).toEqual([['{}', null], ['{}', null]]);
    for (const v of versions) expect(await decryptField(s.keys.dataKeys, { table: 'life_entity_versions', column: 'details', rowId: v.id, ownerId: s.userId, recordVersion: v.version }, v.details_ct)).toBe('{}');
    await expectConsistent(s);
  });
});

describe('F10.6 version binding', () => {
  it('a correction re-binds every field of the record to the new version; no copy stays bound to the old one', async () => {
    const s = await setup();
    const ctx = s.vctx();
    const m = (await createMemory(ctx, { category: 'fact', content: 'synthetic v1 content', subject: 'owner', attribute: 'synthetic attribute', evidence, status: 'active', change: 'created' })).memory;
    const before = (await s.db.first<{ subject_ct: string }>('SELECT subject_ct FROM memories WHERE id = ?', [m.id]))!;
    await correctMemory(ctx, m.id, { content: 'synthetic v2 content', reason: null, evidence });
    const after = (await s.db.first<{ version: number; subject: string; subject_ct: string; attribute_ct: string; metadata_ct: string }>('SELECT version, subject, subject_ct, attribute_ct, metadata_ct FROM memories WHERE id = ?', [m.id]))!;
    expect(after.version).toBe(2);
    expect(after.subject_ct).not.toBe(before.subject_ct);
    const bound = (version: number) => ({ table: 'memories', column: 'subject', rowId: m.id, ownerId: s.userId, recordVersion: version });
    expect(await decryptField(s.keys.dataKeys, bound(2), after.subject_ct)).toBe(after.subject);
    await expect(decryptField(s.keys.dataKeys, bound(1), after.subject_ct)).rejects.toThrow(/authentication_failed/);
    await expect(decryptField(s.keys.dataKeys, bound(2), before.subject_ct)).rejects.toThrow(/authentication_failed/);
    await expectConsistent(s);
  });

  it('the database refuses a version change, or a plaintext change, that does not bring new copies', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic content', subject: 's', evidence, status: 'active', change: 'created' })).memory;
    await expect(s.db.run('UPDATE memories SET version = 2 WHERE id = ?', [m.id])).rejects.toThrow(/dual_write_required/);
    await expect(s.db.run("UPDATE memories SET content = 'changed' WHERE id = ?", [m.id])).rejects.toThrow(/dual_write_required/);
    await expect(s.db.run("UPDATE memories SET content = 'changed', content_ct = content_ct WHERE id = ?", [m.id])).rejects.toThrow(/dual_write_required/);
    await expect(s.db.run("UPDATE memories SET content = '' WHERE id = ?", [m.id])).rejects.toThrow(/dual_write_required/); // erased, copy kept
    await expect(s.db.run("INSERT INTO user_preferences (id, user_id, text, created_at) VALUES ('p', ?, 'no copy', 'n')", [s.userId])).rejects.toThrow(/dual_write_required/);
    // users.email is NOCASE: a case-only change still needs a new copy.
    await s.db.run("UPDATE users SET email_ct = 'enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'");
    // (The keyed lookup hash is changed too, so that only the copy rule of 0021 is under test here; 0022 is tested in F10.7.)
    await expect(s.db.run("UPDATE users SET email = upper(email), email_lookup = 'hmac:v1:lk1:" + 'a'.repeat(64) + "'")).rejects.toThrow(/dual_write_required/);
    // A copy-only change with the plaintext unchanged stays possible (backfill, rollback).
    await s.db.run('UPDATE memories SET content_ct = NULL WHERE id = ?', [m.id]);
  });

  it('while encryption is off, no copy can be written at all', async () => {
    const s = await setup({ active: false });
    await expect(s.db.run("INSERT INTO user_preferences (id, user_id, text, created_at, text_ct) VALUES ('p', ?, 't', 'n', 'enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA')", [s.userId])).rejects.toThrow(/dual_write_required/);
    await expect(s.db.run("UPDATE users SET display_name_ct = 'enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'")).rejects.toThrow(/dual_write_required/);
  });

  it('migration 0021 (and 0027 for the family table added later) has an insert and an update rule for every table, naming every registered field', () => {
    const sql0021 = readFileSync(join(MIGRATIONS_DIR, '0021_dual_write_enforcement.sql'), 'utf8');
    // (0030 first: it replaces the library_versions rules of 0028, and the first match is the one checked.)
    const sql = `${readFileSync(join(MIGRATIONS_DIR, '0035_owner_reminder_erasure.sql'), 'utf8')}\n${readFileSync(join(MIGRATIONS_DIR, '0034_owner_reminders.sql'), 'utf8')}\n${readFileSync(join(MIGRATIONS_DIR, '0031_goal_reviews.sql'), 'utf8')}\n${readFileSync(join(MIGRATIONS_DIR, '0030_library_original_files.sql'), 'utf8')}\n${sql0021}\n${readFileSync(join(MIGRATIONS_DIR, '0027_family_accounts.sql'), 'utf8')}\n${readFileSync(join(MIGRATIONS_DIR, '0028_knowledge_library.sql'), 'utf8')}`;
    for (const t of new Set(FIELD_REGISTRY.map((f) => f.table))) {
      for (const kind of ['insert', 'update']) {
        const body = new RegExp(`CREATE TRIGGER ${t}_dual_write_${kind} BEFORE ${kind.toUpperCase()} ON ${t}\\n([\\s\\S]*?)BEGIN`).exec(sql)?.[1];
        expect(body, `${t} ${kind}`).toBeDefined();
        for (const f of FIELD_REGISTRY.filter((x) => x.table === t)) {
          expect(body).toContain(`NEW.${f.ctColumn}`);
          if (kind === 'update') {
            expect(body).toContain(`NEW.${f.column} IS NOT OLD.${f.column} COLLATE BINARY`);
            if (f.versionColumn) expect(body).toContain(`NEW.${f.versionColumn} IS NOT OLD.${f.versionColumn}`);
          }
        }
      }
    }
    expect(sql0021.replace(/--.*$/gm, '')).not.toMatch(/\bDROP\b|\bDELETE\s+FROM\b|\bUPDATE\s+\w+\s+SET\b|\bVACUUM\b/i);
  });
});

describe('F10.6 concurrency and the backfill', () => {
  it('a backfill racing an owner correction never seals the stale plaintext over the newer copy', async () => {
    const s = await setup({ active: false });
    const ctx = s.vctx();
    const m = (await createMemory(ctx, { category: 'fact', content: 'synthetic before the race', subject: 'race', evidence, status: 'active', change: 'created' })).memory;
    await s.activate();
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE memories SET content_ct'))) {
          raced = true;
          await correctMemory(s.vctx(), m.id, { content: 'synthetic after the race', reason: null, evidence });
        }
        return s.db.batch(statements);
      },
    };
    await runBackfill(s.bctx(racing), s.keys);
    expect(raced).toBe(true);
    const row = (await s.db.first<{ content: string; content_ct: string; version: number }>('SELECT content, content_ct, version FROM memories WHERE id = ?', [m.id]))!;
    expect(row).toMatchObject({ content: 'synthetic after the race', version: 2 });
    expect(await decryptField(s.keys.dataKeys, { table: 'memories', column: 'content', rowId: m.id, ownerId: s.userId, recordVersion: 2 }, row.content_ct)).toBe('synthetic after the race');
    await expectConsistent(s);
    expect((await verifyBackfill(s.bctx(), s.keys)).ok).toBe(true);
  });

  it('defence in depth: even without the database rule, the backfill never seals over a record version that moved', async () => {
    const s = await setup({ active: false });
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic version guard', evidence, status: 'active', change: 'created' })).memory;
    await s.activate();
    await s.db.run('DROP TRIGGER memories_dual_write_update'); // this test database only: the application-side guard alone
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE memories SET content_ct'))) {
          raced = true;
          await s.db.run('UPDATE memories SET version = 2 WHERE id = ?', [m.id]); // same plaintext, new version, no copy
        }
        return s.db.batch(statements);
      },
    };
    await runBackfill(s.bctx(racing), s.keys);
    expect(raced).toBe(true);
    // No copy bound to version 1 was written onto the version-2 row.
    expect((await s.db.first<{ content_ct: string | null }>('SELECT content_ct FROM memories WHERE id = ?', [m.id]))!.content_ct).toBeNull();
  });

  it('a deletion (erasure) during the backfill wins: no copy of the erased content is left', async () => {
    const s = await setup({ active: false });
    const ctx = s.vctx();
    const m = (await createMemory(ctx, { category: 'fact', content: `${SECRET_TEXT} deleted during backfill`, evidence, status: 'active', change: 'created' })).memory;
    await s.activate();
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE memories SET content_ct'))) {
          raced = true;
          await deleteMemory(s.vctx(), m.id);
        }
        return s.db.batch(statements);
      },
    };
    await runBackfill(s.bctx(racing), s.keys);
    expect(raced).toBe(true);
    expect(await s.db.first('SELECT content, content_ct FROM memories WHERE id = ?', [m.id])).toEqual({ content: '', content_ct: null });
    expect(await s.db.all('SELECT 1 FROM memory_versions WHERE memory_id = ? AND content_ct IS NOT NULL', [m.id])).toEqual([]);
    await expectConsistent(s);
  });

  it('a correction whose re-sealed sibling value changed meanwhile does not land (no copy of a superseded value)', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic sibling race', subject: 'sib', evidence, status: 'active', change: 'created' })).memory;
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.includes('UPDATE memories SET content'))) {
          raced = true;
          // Another writer changes the metadata (properly, with its own copy) between the read and the write.
          const metaCt = await encryptForField(s.keys, FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'metadata')!, { rowId: m.id, ownerId: s.userId, recordVersion: 1 }, '{"synthetic":true}');
          await s.db.run('UPDATE memories SET metadata = ?, metadata_ct = ? WHERE id = ?', ['{"synthetic":true}', metaCt, m.id]);
        }
        return s.db.batch(statements);
      },
    };
    await expect(correctMemory(s.vctx(racing), m.id, { content: 'synthetic sibling race v2', reason: null, evidence })).rejects.toThrow();
    expect(raced).toBe(true);
    expect((await s.db.first<{ version: number }>('SELECT version FROM memories WHERE id = ?', [m.id]))!.version).toBe(1);
    await expectConsistent(s);
  });

  it('session rotation copies the device label only if it is still the one it sealed for the new row', async () => {
    const s = await setup();
    const old = await createSession(s.db, s.services.config.sessionKeys, s.userId, s.services.config.session, s.clock.now(), { deviceLabel: 'Synthetic label before' });
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced) {
          raced = true;
          const ct = await encryptForField(s.keys, FIELD_REGISTRY.find((f) => f.table === 'sessions')!, { rowId: old.sessionId, ownerId: s.userId, recordVersion: null }, 'Synthetic label after');
          await s.db.run('UPDATE sessions SET device_label = ?, device_label_ct = ? WHERE id = ?', ['Synthetic label after', ct, old.sessionId]);
        }
        return s.db.batch(statements);
      },
    };
    expect(await rotateSession(racing, s.services.config.sessionKeys, { sessionId: old.sessionId, userId: s.userId }, s.clock.now())).toBeNull();
    expect(raced).toBe(true);
    // Fail-safe, as for a session revoked meanwhile: no new session (with a copy of the superseded label) is created,
    // and the rotated-out session is gone; the owner signs in again. (No application path changes a label.)
    expect((await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE device_label LIKE 'Synthetic label%'"))!.n).toBe(0);
    await expectConsistent(s);
  });

  it('two concurrent corrections of one record: exactly one wins, and its copies match its version', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic contested', subject: 'contest', evidence, status: 'active', change: 'created' })).memory;
    const results = await Promise.allSettled([
      correctMemory(s.vctx(), m.id, { content: 'synthetic winner A', reason: null, evidence }),
      correctMemory(s.vctx(), m.id, { content: 'synthetic winner B', reason: null, evidence }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await s.db.first<{ version: number }>('SELECT version FROM memories WHERE id = ?', [m.id]))!.version).toBe(2);
    await expectConsistent(s);
  });

  it('an import and a controlled action write their copies under encryption (and a repeated import changes nothing)', async () => {
    const s = await setup();
    await exerciseEveryWritePath(s);
    expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await s.json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    const before = await snapshot(s, ['integration_records']);
    expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    expect(await snapshot(s, ['integration_records'])).toEqual(before);
    expect((await s.db.all("SELECT result_ct FROM action_requests WHERE status = 'completed' AND result_ct IS NOT NULL")).length).toBeGreaterThan(0);
    expect((await s.db.all('SELECT title_ct FROM operator_sandbox_items WHERE title_ct IS NOT NULL')).length).toBeGreaterThan(0);
    await expectConsistent(s);
  });

  it('encryption switched on or off in the middle of a write: the write is refused whole, and a retry is consistent', async () => {
    const s = await setup({ active: false });
    // The sealer saw 'plaintext'; the backfill starts before the write lands.
    let flipped = false;
    const flipOn: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!flipped) {
          flipped = true;
          await s.activate();
        }
        return s.db.batch(statements);
      },
    };
    const before = await snapshot(s, ['memories', 'memory_versions']);
    // (Refused by 0021 or, since F10.7, first by 0022: neither the copies nor the keyed hashes were written.)
    await expect(createMemory(s.vctx(flipOn), { category: 'fact', content: 'synthetic flip on', evidence, status: 'active', change: 'created' })).rejects.toThrow(/dual_write_required|keyed_hash_required/);
    expect(await snapshot(s, ['memories', 'memory_versions'])).toEqual(before);
    await createMemory(s.vctx(), { category: 'fact', content: 'synthetic flip on', evidence, status: 'active', change: 'created' });
    await expectConsistent(s);
    // The sealer saw 'backfilling'; the owner rolls back before the write lands.
    let rolled = false;
    const flipOff: Database = {
      ...interrupted(s.db),
      run: async (sql, params) => {
        if (!rolled) {
          rolled = true;
          await rollbackBackfill(s.bctx());
        }
        return s.db.run(sql, params);
      },
    };
    await expect(addPreference(flipOff, s.userId, 'synthetic flip off', s.clock.now())).rejects.toThrow(/dual_write_required/);
    expect(await s.db.all("SELECT 1 FROM user_preferences WHERE text = 'synthetic flip off'")).toEqual([]);
    for (const f of FIELD_REGISTRY) expect(await s.db.all(`SELECT 1 FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`)).toEqual([]);
  });

  it('through the API, such a refusal is a clean 409 that says nothing was saved', async () => {
    const s = await setup({ active: false });
    const realFirst = s.db.first.bind(s.db);
    let flipped = false;
    vi.spyOn(s.db, 'first').mockImplementation(async (sql: string, params?: unknown[]) => {
      const out = await realFirst(sql, params as never);
      if (!flipped && sql.startsWith('SELECT state FROM encryption_state')) {
        flipped = true;
        await s.activate(); // switched on right after the request read the state
      }
      return out as never;
    });
    const res = await s.json('POST', '/assistant/preferences', { text: 'synthetic preference during the switch' });
    expect(res.status).toBe(409);
    expect((res.body as { error: { code: string } }).error.code).toBe('encryption_state_changed');
    expect(JSON.stringify(res.body)).not.toContain('synthetic preference');
    vi.restoreAllMocks();
    expect((await s.json('POST', '/assistant/preferences', { text: 'synthetic preference during the switch' })).status).toBe(201);
    await expectConsistent(s);
  });
});

describe('F10.6 failure: never a plaintext-only write', () => {
  it('an interrupted write (restart mid-update) leaves plaintext, version and copies unchanged; the retry succeeds', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic before restart', subject: 'r', evidence, status: 'active', change: 'created' })).memory;
    const tables = ['memories', 'memory_versions', 'messages', 'conversations'];
    const before = await snapshot(s, tables);
    await expect(correctMemory(s.vctx(interrupted(s.db)), m.id, { content: 'synthetic after restart', reason: null, evidence })).rejects.toThrow();
    await expect(appendExchange(interrupted(s.db), s.userId, { conversationId: crypto.randomUUID(), create: true, userMessage: 'synthetic lost', reply: { content: 'synthetic lost reply', metadata: {} } } as never, s.clock.now())).rejects.toThrow();
    expect(await snapshot(s, tables)).toEqual(before);
    await correctMemory(s.vctx(), m.id, { content: 'synthetic after restart', reason: null, evidence });
    await expectConsistent(s);
  });

  it('keys that cannot be loaded refuse the write with nothing saved (no plaintext-only fallback)', async () => {
    const s = await setup({ configureKeys: false });
    const before = await snapshot(s, ['user_preferences', 'memories']);
    const res = await s.json('POST', '/assistant/preferences', { text: `${SECRET_TEXT} no keys` });
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe('encryption_unavailable');
    await expect(createMemory(s.vctx(), { category: 'fact', content: 'synthetic no keys', evidence, status: 'active', change: 'created' })).rejects.toMatchObject({ code: 'encryption_unavailable' });
    expect(await snapshot(s, ['user_preferences', 'memories'])).toEqual(before);
    expect(JSON.stringify(res.body)).not.toContain(SECRET_TEXT);
  });

  it('a copy that does not decrypt back to the value is never written', async () => {
    const s = await setup();
    const real = crypto.subtle.encrypt.bind(crypto.subtle);
    const target = new TextEncoder().encode('synthetic damaged copy');
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
      const out = new Uint8Array(await real(algorithm as Parameters<typeof real>[0], key, data as Uint8Array));
      if (Buffer.from(data as Uint8Array).equals(Buffer.from(target))) out[0]! ^= 0x01;
      return out.buffer;
    });
    await expect(addPreference(s.db, s.userId, 'synthetic damaged copy', s.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    vi.restoreAllMocks();
    expect(await s.db.all("SELECT 1 FROM user_preferences WHERE text = 'synthetic damaged copy'")).toEqual([]);
  });

  it('registration while encryption is on (no keys can exist for a new owner) is refused whole', async () => {
    const app = createTestApp({ env: { CONTENT_WRAP_KEYS: `w1:${toBase64Url(randomKeyBytes())}` } });
    await app.db.run("UPDATE encryption_state SET state = 'backfilling'");
    const res = await app.app.request('/api/v1/auth/register', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', displayName: 'Owner', password: PASSWORD, bootstrapToken: 'test-bootstrap-token-'.padEnd(48, 'b') }) });
    expect(res.status).toBe(503);
    expect(await app.db.all('SELECT id FROM users')).toEqual([]);
    expect(await app.db.all('SELECT * FROM owner_binding')).toEqual([]);
  });
});

describe('F10.6 owner isolation, reads and leakage', () => {
  it('copies are bound to the owner; another account has no keys and its writes are refused, not written in plaintext', async () => {
    const s = await setup({ active: false });
    await s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'Other', 'x')");
    await s.activate();
    await expect(sealerFor(s.db, 'other').then((x) => x.seal('user_preferences', 'text', { rowId: 'p' }, 'synthetic'))).rejects.toMatchObject({ code: 'encryption_unavailable' });
    await expect(addPreference(s.db, 'other', 'synthetic other preference', s.clock.now())).rejects.toMatchObject({ code: 'encryption_unavailable' });
    expect(await s.db.all("SELECT 1 FROM user_preferences WHERE user_id = 'other'")).toEqual([]);
    const p = await addPreference(s.db, s.userId, 'synthetic owner preference', s.clock.now());
    const ct = (await s.db.first<{ text_ct: string }>('SELECT text_ct FROM user_preferences WHERE id = ?', [p.id]))!.text_ct;
    await expect(decryptField(s.keys.dataKeys, { table: 'user_preferences', column: 'text', rowId: p.id, ownerId: 'other', recordVersion: null }, ct)).rejects.toThrow(/authentication_failed/);
  });

  it('reads are not switched: the application returns the plaintext even when a copy is wrong', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic plaintext truth', evidence, status: 'active', change: 'created' })).memory;
    const wrong = await encryptForField(s.keys, FIELD_REGISTRY.find((f) => f.table === 'memories' && f.column === 'content')!, { rowId: m.id, ownerId: s.userId, recordVersion: 1 }, 'synthetic wrong copy');
    await s.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [wrong, m.id]);
    expect((await getMemory(s.vctx(), m.id)).content).toBe('synthetic plaintext truth');
    expect((await consistency(s)).problems).toEqual([{ field: 'memories.content', rowId: m.id, issue: 'mismatched' }]);
  });

  it('never advances the encryption state, and never writes a checkpoint', async () => {
    const s = await setup();
    const progress = await s.db.all('SELECT * FROM encryption_backfill_progress ORDER BY table_name, column_name');
    await exerciseEveryWritePath(s);
    expect((await s.db.first<{ state: string }>('SELECT state FROM encryption_state'))!.state).toBe('backfilling');
    expect(await s.db.all('SELECT * FROM encryption_backfill_progress ORDER BY table_name, column_name')).toEqual(progress);
  });

  it('no plaintext, copy or key material in audit entries, logs or responses', async () => {
    const s = await setup();
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    const auditBefore = (await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n;
    const responses: string[] = [];
    const realJson = s.json;
    const { conv } = await exerciseEveryWritePath({ ...s, json: async (m: string, p: string, b?: unknown) => { const r = await realJson(m, p, b); responses.push(JSON.stringify(r.body)); return r; } });
    const copies: string[] = [];
    for (const f of FIELD_REGISTRY) for (const r of await s.db.all<{ ct: string }>(`SELECT ${f.ctColumn} AS ct FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`)) copies.push(r.ct.split(':').at(-1)!);
    expect(copies.length).toBeGreaterThan(20);
    const audit = JSON.stringify(await s.db.all('SELECT * FROM audit_logs WHERE rowid > ?', [auditBefore]));
    const haystack = [audit, logs.join('\n'), responses.join('\n')].join('\n');
    for (const secret of [SECRET_TEXT, ...copies]) expect(haystack, secret.slice(0, 12)).not.toContain(secret);
    expect(conv).toBeTruthy();
  });

  it('does not change existing audit entries', async () => {
    const s = await setup();
    const before = await s.db.all('SELECT * FROM audit_logs ORDER BY rowid');
    await exerciseEveryWritePath(s);
    expect((await s.db.all('SELECT * FROM audit_logs ORDER BY rowid')).slice(0, before.length)).toEqual(before);
  });
});

describe('F10.6 sealer', () => {
  it('binds exactly the registry fields and refuses a wrong version binding', async () => {
    const s = await setup();
    const sealer = await sealerFor(s.db, s.userId);
    expect(sealer.active).toBe(true);
    await expect(sealer.seal('memories', 'search_text', { rowId: 'x', recordVersion: 1 }, 'x')).rejects.toThrow(/not an encrypted field/);
    await expect(sealer.seal('memories', 'content', { rowId: 'x' }, 'x')).rejects.toThrow(/record version binding/);
    await expect(sealer.seal('messages', 'content', { rowId: 'x', recordVersion: 3 }, 'x')).rejects.toThrow(/record version binding/);
    expect(await sealer.seal('messages', 'content', { rowId: 'x' }, '')).toBeNull();
    expect(await sealer.seal('messages', 'content', { rowId: 'x' }, null)).toBeNull();
    const ct = (await sealer.seal('messages', 'content', { rowId: 'x' }, 'synthetic'))!;
    expect(await decryptField(s.keys.dataKeys, { table: 'messages', column: 'content', rowId: 'x', ownerId: s.userId, recordVersion: null }, ct)).toBe('synthetic');
    // A fresh nonce every time: the same value never gives the same copy.
    expect(await sealer.seal('messages', 'content', { rowId: 'x' }, 'synthetic')).not.toBe(ct);
  });
});
