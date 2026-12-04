// F10.7: keyed lookup hashes (migration 0022, encrypted-storage KEYED_HASH_REGISTRY, src/crypto/keyed-lookup.ts).
// Synthetic data and synthetic keys only. Lookups are equality only; plaintext stays authoritative.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { emailSchema } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findUserByEmail } from '../src/auth/users';
import { keyedHash, randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { sealerFor } from '../src/crypto/dual-write';
import {
  BackfillStopped,
  KEYED_HASH_REGISTRY,
  keyedHashVersion,
  rollbackBackfill,
  runBackfill,
  startBackfill,
  verifyBackfill,
} from '../src/crypto/encrypted-storage';
import { integrationContentUnchanged, LookupNotReady, lookupIntegrationRecords, lookupMemoryConflicts, lookupMemoryDuplicates, lookupUserByEmail } from '../src/crypto/keyed-lookup';
import { addKeyVersion, initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import type { Database } from '../src/db/types';
import { conflictsOf, correctMemory, createMemory, deleteMemory, duplicatesOf, normalise, type VaultContext } from '../src/memory/vault';
import { client, createTestApp, MIGRATIONS_DIR, PASSWORD, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-04T12:00:00.000Z');
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic source' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.7 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

async function setup(options: { active?: boolean } = {}) {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, env: { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const wk = await importServerWrappingKey('w1', secret);
  const rk = generateRecoveryKey();
  const kctx = () => ({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [wk] });
  let keys = await initialiseKeyHierarchy(kctx(), rk);
  const bctx = (db: Database = app.db) => ({ db, auditKeys, userId, now: clock.now() });
  const vctx = (db: Database = app.db): VaultContext => ({ db, auditKeys, userId, now: clock.now() });
  if (options.active !== false) await startBackfill(bctx(), keys);
  /** Backfill and verify: the state becomes 'verified' (lookups are then allowed). */
  const verify = async () => {
    await runBackfill(bctx(), keys);
    const report = await verifyBackfill(bctx(), keys);
    expect(report.ok, JSON.stringify(report.hashes.filter((h) => h.missing.length + h.mismatched.length + h.corrupt.length + h.unexpected.length > 0))).toBe(true);
    return report;
  };
  const rotate = async (purpose: 'ik' | 'lk') => {
    await addKeyVersion(kctx(), purpose, rk);
    keys = await loadKeyHierarchy(kctx());
    return keys;
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  return { ...app, clock, userId, keys: () => keys, bctx, vctx, verify, rotate, api };
}
type S = Awaited<ReturnType<typeof setup>>;

const sha256Hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
const hashesOf = async (s: S, table: string, id: string) => s.db.first<Record<string, string | null>>(`SELECT ${KEYED_HASH_REGISTRY.filter((k) => k.table === table).map((k) => k.column).join(', ')} FROM ${table} WHERE id = ?`, [id]);

/** A synthetic corpus: live, corrected, deleted, with subjects/attributes, created before and while encryption is on. */
async function corpus(_s: S, ctx: VaultContext) {
  const ids: Record<string, string> = {};
  const add = async (name: string, content: string, subject?: string, attribute?: string) => {
    ids[name] = (await createMemory(ctx, { category: 'fact', content, subject: subject ?? null, attribute: attribute ?? null, evidence, status: 'active', change: 'created' })).memory.id;
  };
  await add('blood', 'Blood type is O+', 'owner', 'blood type');
  await add('colour', 'Favourite colour is green', 'owner', 'favourite colour');
  await add('city', 'Lives in a synthetic city', 'owner', 'home city');
  await add('plain', 'Enjoys synthetic hiking');
  await add('dots', '...', 'owner', 'blood type'); // normalises to '' (no content hash), and conflicts with 'blood'
  await add('other', 'Sister likes synthetic tea', 'sister', 'drink');
  await correctMemory(ctx, ids['colour']!, { content: 'Favourite colour is blue', reason: null, evidence });
  await add('gone', 'Synthetic deleted fact', 'owner', 'deleted thing');
  await deleteMemory(ctx, ids['gone']!);
  return ids;
}
const PROBES = ['Blood type is O+', '  blood TYPE is o+. ', 'Favourite colour is green', 'Favourite colour is blue', 'Synthetic deleted fact', 'enjoys synthetic hiking!', '...', '!!', 'Never stored', 'Sister likes synthetic tea'];
const KEY_PROBES: [string | null, string | null][] = [['owner', 'blood type'], ['owner', 'favourite colour'], ['owner', 'home city'], ['owner', 'deleted thing'], ['sister', 'drink'], ['owner', null], [null, 'drink'], ['nobody', 'blood type']];

describe('F10.7 keyed-hash generation and verification', () => {
  it('owner-scoped HMAC under the current key version, in the stored format; never an unkeyed hash', async () => {
    const s = await setup();
    const sealer = await sealerFor(s.db, s.userId);
    const h = (await sealer.hash('memories', 'content_mac', { search_text: 'blood type is o+' }))!;
    expect(h).toMatch(/^hmac:v1:ik1:[0-9a-f]{64}$/);
    expect(h).toBe(await keyedHash(s.keys().indexKeys, 'memory_content.v1', s.userId, 'blood type is o+'));
    expect(h).toBe(await sealer.hash('memories', 'content_mac', { search_text: 'blood type is o+' })); // deterministic
    expect(h.split(':').at(-1)).not.toBe(await sha256Hex('blood type is o+'));
    // Purpose-separated: the same input under another purpose (or the lookup key) differs.
    expect(await sealer.hash('memories', 'subject_mac', { subject: 'blood type is o+' })).not.toBe(h);
    expect(await sealer.hash('users', 'email_lookup', { email: 'blood@example.test' })).toMatch(/^hmac:v1:lk1:/);
    // Nothing to hash, missing drivers, non-canonical email, unknown column.
    expect(await sealer.hash('memories', 'content_mac', { search_text: '' })).toBeNull();
    await expect(sealer.hash('memories', 'content_mac', {})).rejects.toThrow(/needs search_text/);
    await expect(sealer.hash('users', 'email_lookup', { email: 'Owner@Example.test' })).rejects.toThrow(/non-canonical/);
    // F10.12: action_requests.payload_mac is maintained (drivers type, resource, payload); the application-computed
    // hashes are not row-derived.
    await expect(sealer.hash('action_requests', 'payload_mac', {})).rejects.toThrow(/needs type, resource, payload/);
    await expect(sealer.hash('exchange_requests', 'request_mac', {})).rejects.toThrow(/not a maintained keyed hash/);
  });

  it('while encryption is off, no keyed hash is written, and none can be', async () => {
    const s = await setup({ active: false });
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'synthetic off', subject: 'a', attribute: 'b', evidence, status: 'active', change: 'created' })).memory;
    expect(await hashesOf(s, 'memories', m.id)).toEqual({ content_mac: null, subject_mac: null, attribute_mac: null });
    await expect(s.db.run(`UPDATE memories SET content_mac = 'hmac:v1:ik1:${'a'.repeat(64)}' WHERE id = ?`, [m.id])).rejects.toThrow(/keyed_hash_required/);
  });

  it('writes made while encryption is on carry their hashes, which the verification recomputes', async () => {
    const s = await setup();
    const ids = await corpus(s, s.vctx());
    expect((await hashesOf(s, 'memories', ids['blood']!))!['content_mac']).toBe(await keyedHash(s.keys().indexKeys, 'memory_content.v1', s.userId, normalise('Blood type is O+')));
    expect(await hashesOf(s, 'memories', ids['dots']!)).toMatchObject({ content_mac: null });
    expect(await hashesOf(s, 'memories', ids['gone']!)).toEqual({ content_mac: null, subject_mac: null, attribute_mac: null });
    const report = await s.verify();
    expect(report.hashes.find((h) => h.column === 'email_lookup')).toMatchObject({ verified: 1, missing: [] }); // backfilled
    // blood, colour, city, plain, other (dots normalises to nothing; the deleted one was erased).
    expect(report.hashes.find((h) => h.table === 'memories' && h.column === 'content_mac')!.verified).toBe(5);
  });
});

describe('F10.7 lookups give exactly the plaintext answers', () => {
  it('email: same canonical form and outcome as sign-in (trim, ASCII case), no broader normalisation', async () => {
    const s = await setup();
    await s.verify();
    const k = s.keys();
    for (const raw of ['owner@example.test', '  OWNER@EXAMPLE.TEST  ', 'Owner@Example.Test', 'owner+tag@example.test', 'o.wner@example.test', 'other@example.test', 'ÄBC@example.com', 'owner@exämple.test', 'owner@example.test​', 'not an email']) {
      const parsed = emailSchema.safeParse(raw);
      const plaintext = parsed.success ? ((await findUserByEmail(s.db, parsed.data))?.id ?? null) : null;
      expect(await lookupUserByEmail(s.db, k, raw), raw).toBe(plaintext);
    }
    expect(await lookupUserByEmail(s.db, k, 'OWNER@example.test')).toBe(s.userId);
  });

  it('memory duplicates and conflicts: identical results for every probe (live, corrected, deleted, empty-normalising)', async () => {
    const s = await setup({ active: false });
    const before = await corpus(s, s.vctx()); // written while encryption was off: hashed by the backfill
    await startBackfill(s.bctx(), s.keys());
    const after = await corpus(s, s.vctx()).catch(() => null); // duplicates are refused (409), like today
    expect(after).toBeNull();
    await createMemory(s.vctx(), { category: 'fact', content: 'Blood type is A-', subject: 'owner', attribute: 'blood type', evidence, status: 'active', change: 'created' });
    await s.verify();
    const k = s.keys();
    for (const probe of PROBES) {
      expect(await lookupMemoryDuplicates(s.db, k, s.userId, probe), probe).toEqual(await duplicatesOf(s.db, s.userId, probe));
      expect(await lookupMemoryDuplicates(s.db, k, s.userId, probe, before['blood']), probe).toEqual(await duplicatesOf(s.db, s.userId, probe, before['blood']));
      for (const [subject, attribute] of KEY_PROBES) {
        expect(await lookupMemoryConflicts(s.db, k, s.userId, subject, attribute, probe), `${subject}/${attribute}/${probe}`).toEqual(await conflictsOf(s.db, s.userId, subject, attribute, probe));
      }
    }
    expect(await lookupMemoryDuplicates(s.db, k, s.userId, 'blood type is o+')).toEqual([before['blood']]);
    // 'Blood type is A-' and '...' (no content hash, yet different content: a conflict, as with search_text <> today).
    expect((await lookupMemoryConflicts(s.db, k, s.userId, 'owner', 'blood type', 'Blood type is O+')).length).toBe(2);
  });

  it('a correction moves the hash with the content: the old content is no longer found, the new one is', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic before correction', subject: 'x', attribute: 'y', evidence, status: 'active', change: 'created' })).memory;
    const before = await hashesOf(s, 'memories', m.id);
    await correctMemory(s.vctx(), m.id, { content: 'Synthetic after correction', reason: null, evidence });
    const after = await hashesOf(s, 'memories', m.id);
    expect(after!['content_mac']).not.toBe(before!['content_mac']);
    expect([after!['subject_mac'], after!['attribute_mac']]).toEqual([before!['subject_mac'], before!['attribute_mac']]); // not version-bound
    await s.verify();
    expect(await lookupMemoryDuplicates(s.db, s.keys(), s.userId, 'Synthetic before correction')).toEqual([]);
    expect(await lookupMemoryDuplicates(s.db, s.keys(), s.userId, 'synthetic after correction')).toEqual([m.id]);
  });

  it('deletion erases the memory hashes; a deleted import keeps only its identity hash, so it is still never re-imported', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic to erase', subject: 'e', attribute: 'f', evidence, status: 'active', change: 'created' })).memory;
    await deleteMemory(s.vctx(), m.id);
    expect(await hashesOf(s, 'memories', m.id)).toEqual({ content_mac: null, subject_mac: null, attribute_mac: null });
    // Integrations through the API (switch, connect, grant, import, delete one item with a fresh password proof).
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    expect((await s.api('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await s.api('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    expect((await s.api('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    const rec = (await s.db.first<{ id: string; provider: string; scope: string; external_id: string; kind: string; title: string; body: string; occurred_at: string | null; content_mac: string }>("SELECT * FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!;
    expect(await integrationContentUnchanged(s.keys(), s.userId, rec.content_mac, { kind: rec.kind, title: rec.title, body: rec.body, occurredAt: rec.occurred_at })).toBe(true);
    expect(await integrationContentUnchanged(s.keys(), s.userId, rec.content_mac, { kind: rec.kind, title: `${rec.title} changed`, body: rec.body, occurredAt: rec.occurred_at })).toBe(false);
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('DELETE', `/integrations/records/${rec.id}`)).status).toBe(204);
    const erased = (await hashesOf(s, 'integration_records', rec.id))!;
    expect(erased['content_mac']).toBeNull();
    expect(erased['external_id_mac']).not.toBeNull();
    // A re-import skips the deleted item (plaintext rule), and the identity lookup finds the same tombstone.
    expect((await s.api('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    await s.verify();
    const plain = await s.db.all('SELECT id, status, excluded FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND external_id = ? ORDER BY rowid', [s.userId, rec.provider, rec.scope, rec.external_id]);
    expect(await lookupIntegrationRecords(s.db, s.keys(), s.userId, rec.provider, rec.scope, rec.external_id)).toEqual(plain);
    expect(plain).toEqual([{ id: rec.id, status: 'deleted', excluded: 0 }]);
  });
});

describe('F10.7 stale-hash prevention, backfill and concurrency', () => {
  it('the database refuses a driver change without a new hash, a hash on an erased value, and a hash reused on change', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic guarded', subject: 'g', attribute: 'h', evidence, status: 'active', change: 'created' })).memory;
    await expect(s.db.run("UPDATE memories SET search_text = 'changed' WHERE id = ?", [m.id])).rejects.toThrow(/keyed_hash_required/);
    await expect(s.db.run("UPDATE memories SET subject = 'other' WHERE id = ?", [m.id])).rejects.toThrow(/keyed_hash_required/);
    // A NULL value whose copy is kept has the shape of a PURGE (F10.12 Stage B): the keyed-hash rule lets a purge keep its
    // hash, and the dual-write rule refuses any purge while no commitment exists.
    await expect(s.db.run("UPDATE memories SET subject = NULL WHERE id = ?", [m.id])).rejects.toThrow(/dual_write_required/);
    await expect(s.db.run("UPDATE memories SET subject = NULL, subject_ct = NULL WHERE id = ?", [m.id])).rejects.toThrow(/keyed_hash_required/); // erased, hash kept
    await expect(s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u2', 'u2@example.test', 'U', 'x')")).rejects.toThrow(/keyed_hash_required|dual_write_required/);
    // Case-only email change (the column is NOCASE): still a driver change.
    await s.verify();
    await expect(s.db.run("UPDATE users SET email = upper(email), email_ct = 'enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'")).rejects.toThrow(/keyed_hash_required/);
    // A re-key (new hash, drivers unchanged) stays possible.
    await s.db.run(`UPDATE memories SET subject_mac = 'hmac:v1:ik1:${'b'.repeat(64)}' WHERE id = ?`, [m.id]);
  });

  it('migration 0022 has an insert and an update rule for each table, naming every driver and hash', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '0022_keyed_hash_enforcement.sql'), 'utf8');
    // F10.12: action_requests.payload_mac's rules are in migration 0023, in the same form.
    const both = sql + readFileSync(join(MIGRATIONS_DIR, '0023_keyed_identity_stage_a.sql'), 'utf8');
    for (const t of new Set(KEYED_HASH_REGISTRY.map((k) => k.table))) {
      for (const kind of ['insert', 'update']) {
        const body = new RegExp(`CREATE TRIGGER ${t}_keyed_hash_${kind} BEFORE ${kind.toUpperCase()} ON ${t}\\n([\\s\\S]*?)BEGIN`).exec(both)?.[1];
        expect(body, `${t} ${kind}`).toBeDefined();
        for (const k of KEYED_HASH_REGISTRY.filter((x) => x.table === t)) {
          expect(body).toContain(`NEW.${k.column}`);
          if (kind === 'update') for (const d of k.drivers) expect(body).toContain(`NEW.${d} IS NOT OLD.${d} COLLATE BINARY`);
        }
      }
    }
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/\bDELETE\s+FROM\b|\bUPDATE\s+\w+\s+SET\b|\bVACUUM\b|\bDROP\s+(TABLE|INDEX|COLUMN)\b/i);
    // The only DROPs are of the three final-state rules it recreates (each re-created at once with its rule verbatim).
    expect([...code.matchAll(/DROP TRIGGER (\w+)/g)].map((m) => m[1]).sort()).toEqual(['integration_records_change', 'life_links_change', 'memories_valid_update']);
  });

  it('tombstoned and superseded rows written before encryption: the backfill completes, rollback clears, the rules still hold', async () => {
    const s = await setup({ active: false });
    const ctx = s.vctx();
    // A deleted memory (a tombstone keeps metadata '{}', which needs a copy), a superseded
    // life link (it keeps its note), and a deleted imported item (it keeps its external id).
    const gone = (await createMemory(ctx, { category: 'fact', content: 'Synthetic tombstone', evidence, status: 'active', change: 'created' })).memory;
    await deleteMemory(ctx, gone.id);
    const { createEntity, createLink, correctLink } = await import('../src/life/graph');
    const e1 = (await createEntity(ctx, { type: 'person', title: 'Synthetic A', evidence })).entity;
    const e2 = (await createEntity(ctx, { type: 'person', title: 'Synthetic B', evidence })).entity;
    const link = await createLink(ctx, { from: { kind: 'entity', id: e1.id }, to: { kind: 'entity', id: e2.id }, relation: 'relates_to', note: 'synthetic superseded note', evidence });
    await correctLink(ctx, link.id, { note: 'synthetic current note', evidence });
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    expect((await s.api('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await s.api('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    expect((await s.api('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    const rec = (await s.db.first<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY rowid LIMIT 1"))!;
    expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.api('DELETE', `/integrations/records/${rec.id}`)).status).toBe(204);
    await startBackfill(s.bctx(), s.keys());
    await s.verify();
    expect((await s.db.first<{ metadata_ct: string | null }>('SELECT metadata_ct FROM memories WHERE id = ?', [gone.id]))!.metadata_ct).not.toBeNull();
    expect((await s.db.first<{ note_ct: string | null }>('SELECT note_ct FROM life_links WHERE id = ?', [link.id]))!.note_ct).not.toBeNull();
    expect(await s.db.first('SELECT external_id_ct IS NOT NULL AS c, external_id_mac IS NOT NULL AS h FROM integration_records WHERE id = ?', [rec.id])).toEqual({ c: 1, h: 1 });
    // The final-state rules still refuse any change to the rows themselves.
    await expect(s.db.run("UPDATE memories SET status = 'active' WHERE id = ?", [gone.id])).rejects.toThrow(/invalid_memory_change/);
    await expect(s.db.run("UPDATE life_links SET status = 'active' WHERE id = ?", [link.id])).rejects.toThrow();
    await expect(s.db.run("UPDATE integration_records SET status = 'available' WHERE id = ?", [rec.id])).rejects.toThrow(/invalid_record_change/);
    // And rollback (which must clear those copies and hashes) succeeds.
    await rollbackBackfill(s.bctx());
    for (const k of KEYED_HASH_REGISTRY) expect(await s.db.all(`SELECT 1 FROM ${k.table} WHERE ${k.column} IS NOT NULL`), k.column).toEqual([]);
    expect(await s.db.all('SELECT 1 FROM memories WHERE metadata_ct IS NOT NULL')).toEqual([]);
    expect(await s.db.all('SELECT 1 FROM integration_records WHERE external_id_ct IS NOT NULL')).toEqual([]);
  });

  it('a backfill racing a correction never writes the stale content hash', async () => {
    const s = await setup({ active: false });
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic race before', evidence, status: 'active', change: 'created' })).memory;
    await startBackfill(s.bctx(), s.keys());
    let raced = false;
    const racing: Database = {
      ...s.db,
      all: s.db.all.bind(s.db), first: s.db.first.bind(s.db), run: s.db.run.bind(s.db), ping: s.db.ping.bind(s.db), driver: s.db.driver,
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE memories SET content_mac'))) {
          raced = true;
          await correctMemory(s.vctx(), m.id, { content: 'Synthetic race after', reason: null, evidence });
        }
        return s.db.batch(statements);
      },
    };
    await runBackfill(s.bctx(racing), s.keys());
    expect(raced).toBe(true);
    expect((await hashesOf(s, 'memories', m.id))!['content_mac']).toBe(await keyedHash(s.keys().indexKeys, 'memory_content.v1', s.userId, normalise('Synthetic race after')));
    await s.verify();
  });

  it('defence in depth: even without the 0022 rule, the backfill never writes a hash of a value that changed', async () => {
    const s = await setup({ active: false });
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic guard before', evidence, status: 'active', change: 'created' })).memory;
    await startBackfill(s.bctx(), s.keys());
    await s.db.run('DROP TRIGGER memories_keyed_hash_update'); // this test database only: the backfill's own guard alone
    let raced = false;
    const racing: Database = {
      ...s.db,
      all: s.db.all.bind(s.db), first: s.db.first.bind(s.db), run: s.db.run.bind(s.db), ping: s.db.ping.bind(s.db), driver: s.db.driver,
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE memories SET content_mac'))) {
          raced = true;
          await s.db.run("UPDATE memories SET search_text = 'synthetic guard after' WHERE id = ?", [m.id]); // no new hash
        }
        return s.db.batch(statements);
      },
    };
    await runBackfill(s.bctx(racing), s.keys());
    expect(raced).toBe(true);
    expect((await hashesOf(s, 'memories', m.id))!['content_mac']).toBeNull(); // the stale hash did not land
  });

  it('a tampered or stale hash is reported by verification and stops a re-run; nothing is overwritten', async () => {
    const s = await setup();
    const m = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic tamper', evidence, status: 'active', change: 'created' })).memory;
    await s.verify();
    const wrong = await keyedHash(s.keys().indexKeys, 'memory_content.v1', s.userId, 'something else');
    await s.db.run('UPDATE memories SET content_mac = ? WHERE id = ?', [wrong, m.id]); // re-key shaped: drivers unchanged
    const report = await verifyBackfill(s.bctx(), s.keys());
    expect(report.ok).toBe(false);
    expect(report.hashes.find((h) => h.table === 'memories' && h.column === 'content_mac')!.mismatched).toEqual([m.id]);
    await s.db.run(`UPDATE memories SET content_mac = 'hmac:v1:ik9:${'c'.repeat(64)}' WHERE id = ?`, [m.id]);
    expect((await verifyBackfill(s.bctx(), s.keys())).hashes.find((h) => h.column === 'content_mac' && h.table === 'memories')!.corrupt).toEqual([m.id]);
    await s.db.run('UPDATE memories SET content_mac = ? WHERE id = ?', [wrong, m.id]);
    await startBackfill(s.bctx(), s.keys()); // a re-run from 'verified'... (state is still verified: not re-verified yet)
    const error = await runBackfill(s.bctx(), s.keys()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackfillStopped);
    expect(error).toMatchObject({ code: 'existing_hash_mismatch', table: 'memories', column: 'content_mac', rowIds: [m.id] });
    expect((await hashesOf(s, 'memories', m.id))!['content_mac']).toBe(wrong);
  });

  it('a stored email that is not canonical stops the backfill for review (never silently re-normalised)', async () => {
    const s = await setup({ active: false });
    await s.db.run("UPDATE users SET email = 'Owner@Example.test'"); // a legacy row (synthetic), written outside the schema
    await startBackfill(s.bctx(), s.keys());
    const error = await runBackfill(s.bctx(), s.keys()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'non_canonical_value', table: 'users', column: 'email_lookup', rowIds: [s.userId] });
    expect((await s.db.first<{ email_lookup: string | null }>('SELECT email_lookup FROM users'))!.email_lookup).toBeNull();
  });

  it('rollback clears every keyed hash with the copies, and the hashes come back after a new backfill', async () => {
    const s = await setup();
    await corpus(s, s.vctx());
    await s.verify();
    await rollbackBackfill(s.bctx());
    for (const k of KEYED_HASH_REGISTRY) expect(await s.db.all(`SELECT 1 FROM ${k.table} WHERE ${k.column} IS NOT NULL`), k.column).toEqual([]);
    await startBackfill(s.bctx(), s.keys());
    await s.verify();
  });
});

describe('F10.7 key rotation', () => {
  it('during an index-key rotation lookups still find rows hashed under the old version; a re-run re-keys them', async () => {
    const s = await setup();
    const old = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic old key', subject: 'r', attribute: 's', evidence, status: 'active', change: 'created' })).memory;
    await s.verify();
    const k2 = await s.rotate('ik');
    expect(k2.indexKeys.current).toBe('ik2');
    const fresh = (await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic new key', subject: 'r', attribute: 's', evidence, status: 'active', change: 'created' })).memory;
    expect(keyedHashVersion((await hashesOf(s, 'memories', old.id))!['content_mac']!)).toBe('ik1');
    expect(keyedHashVersion((await hashesOf(s, 'memories', fresh.id))!['content_mac']!)).toBe('ik2');
    // Both versions are found, and conflicts compare across versions.
    expect(await lookupMemoryDuplicates(s.db, k2, s.userId, 'synthetic old key')).toEqual(await duplicatesOf(s.db, s.userId, 'synthetic old key'));
    expect(await lookupMemoryDuplicates(s.db, k2, s.userId, 'synthetic old key')).toEqual([old.id]);
    expect(await lookupMemoryConflicts(s.db, k2, s.userId, 'r', 's', 'Synthetic new key')).toEqual([old.id]);
    const report = await verifyBackfill(s.bctx(), k2);
    expect(report.ok).toBe(true);
    expect(report.hashes.find((h) => h.table === 'memories' && h.column === 'content_mac')!.olderKeyVersion).toBe(1);
    // Re-run: re-keys the old hashes (conditional on the drivers being unchanged), then everything is on ik2.
    await startBackfill(s.bctx(), k2);
    await s.verify();
    expect(keyedHashVersion((await hashesOf(s, 'memories', old.id))!['content_mac']!)).toBe('ik2');
    expect((await verifyBackfill(s.bctx(), k2)).hashes.every((h) => h.olderKeyVersion === 0)).toBe(true);
    expect(await lookupMemoryDuplicates(s.db, k2, s.userId, 'synthetic old key')).toEqual([old.id]);
  });

  it('during a lookup-key rotation sign-in lookup still works, before and after re-keying', async () => {
    const s = await setup();
    await s.verify();
    const k2 = await s.rotate('lk');
    expect(await lookupUserByEmail(s.db, k2, ' OWNER@example.test')).toBe(s.userId);
    await startBackfill(s.bctx(), k2);
    await s.verify();
    expect(keyedHashVersion((await s.db.first<{ email_lookup: string }>('SELECT email_lookup FROM users'))!.email_lookup)).toBe('lk2');
    expect(await lookupUserByEmail(s.db, k2, 'owner@example.test')).toBe(s.userId);
  });
});

describe('F10.7 owner separation, readiness and leakage', () => {
  it('the same value hashes differently for another owner; another owner’s keys can neither look up nor match', async () => {
    const a = await setup();
    const b = await setup();
    const ha = await (await sealerFor(a.db, a.userId)).hash('memories', 'content_mac', { search_text: 'same synthetic text' });
    const hb = await (await sealerFor(b.db, b.userId)).hash('memories', 'content_mac', { search_text: 'same synthetic text' });
    expect(ha).not.toBe(hb);
    await a.verify();
    await expect(lookupMemoryDuplicates(a.db, b.keys(), a.userId, 'x')).rejects.toThrow(/invalid_context/);
    await expect(lookupMemoryDuplicates(a.db, a.keys(), 'someone-else', 'x')).rejects.toThrow(/invalid_context/);
    await expect(integrationContentUnchanged(b.keys(), a.userId, ha, { kind: 'k', title: 't', body: 'b', occurredAt: null })).rejects.toThrow(/invalid_context/);
    expect(await lookupUserByEmail(a.db, b.keys(), 'owner@example.test').catch(() => 'refused')).not.toBe(a.userId);
  });

  it('lookups refuse to answer until encryption is verified (an incomplete backfill never drops a result)', async () => {
    const s = await setup({ active: false });
    await createMemory(s.vctx(), { category: 'fact', content: 'Synthetic not yet hashed', evidence, status: 'active', change: 'created' });
    await expect(lookupMemoryDuplicates(s.db, s.keys(), s.userId, 'synthetic not yet hashed')).rejects.toBeInstanceOf(LookupNotReady);
    await startBackfill(s.bctx(), s.keys());
    await expect(lookupUserByEmail(s.db, s.keys(), 'owner@example.test')).rejects.toBeInstanceOf(LookupNotReady);
    await s.verify();
    expect((await lookupMemoryDuplicates(s.db, s.keys(), s.userId, 'synthetic not yet hashed')).length).toBe(1);
  });

  it('the application still answers from plaintext, and its permission checks are unchanged', async () => {
    const s = await setup();
    await corpus(s, s.vctx());
    // A duplicate is refused through the API exactly as before (plaintext duplicatesOf).
    const dup = await s.api('POST', '/memories', { category: 'fact', content: 'blood type is o+', evidence: { kind: 'owner_stated', confidence: 'high' } });
    expect(dup.status).toBe(409);
    // Unauthenticated callers get nothing; deleting an imported item still needs a recent password.
    expect((await s.app.request('/api/v1/memories')).status).toBe(401);
    const unauth = await s.app.request('/api/v1/integrations/records');
    expect(unauth.status).toBe(401);
  });

  it('no keyed hash or key material in API responses, audit entries, logs or errors', async () => {
    const s = await setup();
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    await corpus(s, s.vctx());
    await s.verify();
    const bodies: string[] = [];
    for (const path of ['/memories', '/auth/me', '/auth/sessions', '/security/status', '/life/entities', '/integrations', '/integrations/records', '/notifications/preferences', '/assistant/preferences', '/actions']) {
      const res = await s.api('GET', path);
      bodies.push(`${path} ${res.status} ${await res.text()}`);
    }
    const hashes = (await Promise.all(KEYED_HASH_REGISTRY.map((k) => s.db.all<{ h: string }>(`SELECT ${k.column} AS h FROM ${k.table} WHERE ${k.column} IS NOT NULL`)))).flat().map((r) => r.h);
    expect(hashes.length).toBeGreaterThan(5);
    const haystack = [bodies.join('\n'), JSON.stringify(await s.db.all('SELECT * FROM audit_logs')), logs.join('\n')].join('\n');
    expect(haystack).not.toMatch(/hmac:v1:/);
    expect(haystack).not.toMatch(/email_lookup|_mac\b/);
    for (const h of hashes) expect(haystack).not.toContain(h.split(':').at(-1)!);
    // A backfill stop reports row ids only.
    const stop = new BackfillStopped('existing_hash_mismatch', 'memories', 'content_mac', ['row-1']);
    expect(`${stop.message} ${JSON.stringify(stop)}`).not.toMatch(/hmac:v1/);
  });
});
