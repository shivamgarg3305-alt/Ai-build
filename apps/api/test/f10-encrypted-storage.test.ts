// F10.5: encrypted-storage foundation (migration 0020, src/crypto/encrypted-storage.ts). Synthetic rows and keys only;
// the application is not switched to the encrypted columns and no real record is migrated.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { decryptField, encryptField, randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import {
  BackfillStopped,
  contextOf,
  encryptForField,
  encryptionState,
  FIELD_REGISTRY,
  APP_KEYED_HASHES,
  DEFERRED_KEYED_HASH_COLUMNS,
  KEYED_HASH_REGISTRY,
  rollbackBackfill,
  runBackfill,
  runBackfillBatch,
  startBackfill,
  verifyBackfill,
  type BackfillContext,
} from '../src/crypto/encrypted-storage';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { normalise } from '../src/crypto/search-text';
import type { Database } from '../src/db/types';
import { createTestApp, MIGRATIONS_DIR, registerOwner } from './helpers';

const NOW = new Date('2026-12-03T12:00:00.000Z');
afterEach(() => vi.restoreAllMocks());

const SECRET_WORDS = ['synthetic-secret-alpha', 'synthetic-secret-bravo', 'synthetic-secret-charlie'];

async function setup(rows = 5) {
  const app = createTestApp();
  await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const wk = await importServerWrappingKey('w1', toBase64Url(randomKeyBytes()));
  const auditKeys = app.services.config.auditKeys;
  const keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: NOW, wrapKeys: [wk] }, generateRecoveryKey());
  await app.db.run("INSERT INTO conversations (id, user_id, title) VALUES ('c1', ?, 'Synthetic conversation')", [userId]);
  for (let i = 1; i <= rows; i++) {
    await app.db.run("INSERT INTO messages (id, conversation_id, user_id, role, content, seq) VALUES (?, 'c1', ?, 'user', ?, ?)", [`m${i}`, userId, `${SECRET_WORDS[i % 3]} message ${i}`, i]);
    // search_text as the application writes it (F10.8: verification refuses a stored search text that differs).
    const content = `${SECRET_WORDS[i % 3]} memory ${i}`;
    await app.db.run('INSERT INTO memories (id, user_id, content, subject, attribute, search_text) VALUES (?, ?, ?, ?, NULL, ?)', [`mem${i}`, userId, content, `subject ${i}`, normalise(content)]);
  }
  const ctx = (db: Database = app.db): BackfillContext => ({ db, auditKeys, userId, now: NOW });
  return { ...app, userId, keys, ctx };
}
type S = Awaited<ReturnType<typeof setup>>;

const specOf = (table: string, column: string): (typeof FIELD_REGISTRY)[number] => FIELD_REGISTRY.find((f) => f.table === table && f.column === column)!;
const plaintextSnapshot = async (s: S) => {
  const out: Record<string, unknown[]> = {};
  for (const table of new Set(FIELD_REGISTRY.map((f) => f.table))) {
    const cols = (await s.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name).filter((c) => !/(_ct|_mac|_lookup)$/.test(c));
    out[table] = await s.db.all(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY rowid`);
  }
  return out;
};
const auditCount = async (s: S) => (await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n;
/** A database whose batches fail after their statements ran: the batch must roll back as a whole. */
const interrupted = (db: Database): Database => ({
  ...db,
  driver: db.driver,
  all: db.all.bind(db),
  first: db.first.bind(db),
  run: db.run.bind(db),
  ping: db.ping.bind(db),
  batch: (statements) => db.batch([...statements, { sql: 'INSERT INTO simulated_crash_table VALUES (1)' }]),
});

describe('F10.5 migration 0020: additive schema', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, '0020_encrypted_storage_foundation.sql'), 'utf8');

  it('is additive: no DELETE, no plaintext UPDATE, no DROP TABLE/COLUMN, no VACUUM or WAL statements', () => {
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/i);
    expect(code).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(code).not.toMatch(/\bVACUUM\b|\bjournal_mode\b|\bwal_checkpoint\b/i);
    // The only DROPs are of the six triggers it recreates.
    expect([...code.matchAll(/DROP TRIGGER (\w+)/g)].map((m) => m[1]).sort()).toEqual(
      ['action_approvals_consume_once', 'action_requests_transition', 'exchange_requests_completed_final', 'integration_connections_change', 'life_versions_append_only', 'operator_sandbox_items_change'],
    );
  });

  it('adds a *_ct column for every registered field, and every keyed-hash column, with format constraints', async () => {
    const s = await setup(0);
    for (const f of FIELD_REGISTRY) {
      const cols = (await s.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${f.table}')`)).map((c) => c.name);
      expect(cols, `${f.table}.${f.ctColumn}`).toContain(f.ctColumn);
      expect(cols).toContain(f.column);
      expect(cols).toContain(f.idColumn);
      expect(cols).toContain(f.ownerColumn);
      if (f.versionColumn) expect(cols).toContain(f.versionColumn);
    }
    for (const k of [...KEYED_HASH_REGISTRY, ...APP_KEYED_HASHES, ...DEFERRED_KEYED_HASH_COLUMNS]) expect((await s.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${k.table}')`)).map((c) => c.name)).toContain(k.column);
    // Every *_ct column in the schema is registered (no unexplained encrypted column).
    const allCt: string[] = [];
    for (const t of await s.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")) {
      for (const c of await s.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t.name}')`)) if (c.name.endsWith('_ct')) allCt.push(`${t.name}.${c.name}`);
    }
    expect(allCt.sort()).toEqual(FIELD_REGISTRY.map((f) => `${f.table}.${f.ctColumn}`).sort());
    // 32 from F10.5; 33 with the family member label (migration 0027); 36 with the knowledge library (migration 0028).
    expect(FIELD_REGISTRY).toHaveLength(39); // 37 with the library original file (migration 0030); 38 with goal review observations (0031); 39 with reminder text (0034)
    // F10.7: 6 maintained, 3 deferred; F10.12: 7 row-derived (+ action_requests.payload_mac), 2 application-maintained, none deferred.
    expect(KEYED_HASH_REGISTRY.length + APP_KEYED_HASHES.length + DEFERRED_KEYED_HASH_COLUMNS.length).toBe(9);
    expect(DEFERRED_KEYED_HASH_COLUMNS).toEqual([]);
  });

  it('constraints refuse a malformed ciphertext or keyed hash, and a duplicate email lookup', async () => {
    const s = await setup(1);
    // (F10.6: an encrypted copy can only be written while encryption is on.)
    await expect(s.db.run("UPDATE messages SET content_ct = 'enc:v1:dk1:x:y' WHERE id = 'm1'")).rejects.toThrow(/dual_write_required/);
    await s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u2', 'synthetic2@example.test', 'Second', 'x')");
    await s.db.run("UPDATE encryption_state SET state = 'backfilling'");
    await expect(s.db.run("UPDATE messages SET content_ct = 'plain text' WHERE id = 'm1'")).rejects.toThrow(/CHECK/);
    await expect(s.db.run("UPDATE memories SET subject_mac = 'abc' WHERE id = 'mem1'")).rejects.toThrow(/CHECK/);
    await s.db.run("UPDATE messages SET content_ct = 'enc:v1:dk1:x:y' WHERE id = 'm1'");
    await s.db.run("UPDATE users SET email_lookup = 'hmac:v1:lk1:aa' WHERE id = ?", [s.userId]);
    await expect(s.db.run("UPDATE users SET email_lookup = 'hmac:v1:lk1:aa' WHERE id = 'u2'")).rejects.toThrow(/UNIQUE/);
  });

  it('leaves existing data unchanged and the state at plaintext with no checkpoints', async () => {
    const s = await setup(3);
    expect(await encryptionState(s.db)).toEqual({ state: 'plaintext', dkVersion: null });
    expect((await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM encryption_backfill_progress'))!.n).toBe(0);
    expect(await s.db.all("SELECT content_ct FROM messages WHERE content_ct IS NOT NULL")).toEqual([]);
  });

  it('each recreated trigger exempts exactly an update of only the new columns, listing every original column', async () => {
    const s = await setup(0);
    const triggers = ['action_requests_transition', 'action_approvals_consume_once', 'operator_sandbox_items_change', 'integration_connections_change', 'exchange_requests_completed_final', 'life_versions_append_only',
      // F10.7 (migration 0022): three final-state rules that refused even a copy-only update of a tombstone.
      'memories_valid_update', 'life_links_change', 'integration_records_change'];
    for (const name of triggers) {
      const row = (await s.db.first<{ tbl_name: string; sql: string }>("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", [name]))!;
      // (F10.12 approval_token is governed by its own rule, migration 0023 action_requests_token_update.)
      // (F10.12 Stage B, migration 0024: request_hash_cleared_at likewise, exchange_requests_hash_retention.)
      // (Family legacy, migration 0026: sharing likewise, *_sharing_tombstone and *_sharing_insert.)
      const original = (await s.db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${row.tbl_name}')`)).map((c) => c.name).filter((c) => !/(_ct|_mac|_lookup)$/.test(c) && c !== 'approval_token' && c !== 'request_hash_cleared_at' && c !== 'sharing');
      // F10.12 Stage B (0024) wraps the comparison of an encrypted or derived column in its purge-tolerant form (inert
      // until encryption_commitment holds a row); every original column is still listed exactly once.
      const exemption = /WHEN NOT \(([\s\S]*?)\)\n  AND \(/.exec(row.sql)![1]!;
      const listed = [...new Set([...exemption.matchAll(/NEW\.(\w+) IS OLD\.(\w+)/g)].map((m) => {
        expect(m[1]).toBe(m[2]);
        return m[1]!;
      }))].filter((c) => !/(_ct|_mac)$/.test(c));
      expect(listed.sort(), name).toEqual(original.sort());
    }
  });

  it('the original rules still refuse: an append-only version row accepts only its *_ct columns', async () => {
    const s = await setup(0);
    await s.db.run("INSERT INTO life_entities (id, user_id, type, title, search_text, status, version, created_at, updated_at) VALUES ('e1', ?, 'goal', 'Synthetic goal', 'synthetic goal', 'active', 1, ?, ?)", [s.userId, NOW.toISOString(), NOW.toISOString()]);
    await s.db.run("INSERT INTO life_entity_versions (id, entity_id, user_id, version, title, evidence_kind, confidence, recorded_at, change, created_at) VALUES ('v1', 'e1', ?, 1, 'Synthetic goal', 'owner_stated', 'high', ?, 'created', ?)", [s.userId, NOW.toISOString(), NOW.toISOString()]);
    await s.db.run("UPDATE encryption_state SET state = 'backfilling'"); // (F10.6: copies are written only while encryption is on)
    await expect(s.db.run("UPDATE life_entity_versions SET title = 'Changed' WHERE id = 'v1'")).rejects.toThrow();
    await expect(s.db.run("UPDATE life_entity_versions SET title = 'Changed', title_ct = 'enc:v1:dk1:a:b' WHERE id = 'v1'")).rejects.toThrow();
    await s.db.run("UPDATE life_entity_versions SET title_ct = 'enc:v1:dk1:a:b' WHERE id = 'v1'");
    expect((await s.db.first<{ title: string }>("SELECT title FROM life_entity_versions WHERE id = 'v1'"))!.title).toBe('Synthetic goal');
  });

  it('encryption_state is a single row whose transitions are restricted; there is no commit state', async () => {
    const s = await setup(0);
    await expect(s.db.run("INSERT INTO encryption_state (id, state, updated_at) VALUES (2, 'plaintext', 'x')")).rejects.toThrow();
    await expect(s.db.run('DELETE FROM encryption_state')).rejects.toThrow(/encryption_state_protected/);
    await expect(s.db.run("UPDATE encryption_state SET state = 'verified'")).rejects.toThrow(/invalid_encryption_state/);
    await expect(s.db.run("UPDATE encryption_state SET state = 'committed'")).rejects.toThrow();
    await s.db.run("UPDATE encryption_state SET state = 'backfilling'");
    await expect(s.db.run("UPDATE encryption_state SET state = 'committed'")).rejects.toThrow();
  });
});

describe('F10.5 storage-layer encryption', () => {
  it('binds table, column, row id, owner and record version into the associated data', async () => {
    const s = await setup(1);
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    const mem = (await s.db.first<{ content_ct: string }>("SELECT content_ct FROM memories WHERE id = 'mem1'"))!;
    const ctx = contextOf(specOf('memories', 'content'), { rowId: 'mem1', ownerId: s.userId, recordVersion: 1 });
    expect(ctx).toEqual({ table: 'memories', column: 'content', rowId: 'mem1', ownerId: s.userId, recordVersion: 1 });
    expect(await decryptField(s.keys.dataKeys, ctx, mem.content_ct)).toBe(`${SECRET_WORDS[1]} memory 1`);
    for (const wrong of [{ ...ctx, column: 'subject' }, { ...ctx, rowId: 'mem2' }, { ...ctx, ownerId: 'other-owner' }, { ...ctx, recordVersion: 2 }, { ...ctx, table: 'memory_versions' }]) {
      await expect(decryptField(s.keys.dataKeys, wrong, mem.content_ct)).rejects.toThrow(/authentication_failed/);
    }
    // Unversioned rows bind no version; users bind their own id as both row and owner.
    const msg = (await s.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm1'"))!;
    expect(await decryptField(s.keys.dataKeys, { table: 'messages', column: 'content', rowId: 'm1', ownerId: s.userId, recordVersion: null }, msg.content_ct)).toBe(`${SECRET_WORDS[1]} message 1`);
    const user = (await s.db.first<{ email: string; email_ct: string }>('SELECT email, email_ct FROM users'))!;
    expect(await decryptField(s.keys.dataKeys, { table: 'users', column: 'email', rowId: s.userId, ownerId: s.userId, recordVersion: null }, user.email_ct)).toBe(user.email);
    expect(msg.content_ct).toMatch(/^enc:v1:dk1:/);
  });
});

describe('F10.5 backfill: checkpoints, resumption, interruption', () => {
  it('starts in one audited step, with a pending checkpoint per field; starting again is idempotent', async () => {
    const s = await setup(2);
    const before = await auditCount(s);
    await startBackfill(s.ctx(), s.keys);
    expect(await encryptionState(s.db)).toEqual({ state: 'backfilling', dkVersion: 'dk1' });
    expect((await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status = 'pending' AND last_rowid = 0"))!.n).toBe(FIELD_REGISTRY.length + KEYED_HASH_REGISTRY.length);
    await startBackfill(s.ctx(), s.keys);
    expect(await auditCount(s)).toBe(before + 1);
    expect((await s.db.first<{ event: string }>('SELECT event FROM audit_logs ORDER BY rowid DESC LIMIT 1'))!.event).toBe('encryption.backfill_started');
  });

  it('refuses to run before it is started', async () => {
    const s = await setup(1);
    await expect(runBackfillBatch(s.ctx(), s.keys)).rejects.toMatchObject({ code: 'not_backfilling' });
  });

  it('processes rows in rowid order in batches with deterministic checkpoints, and resumes from them', async () => {
    const s = await setup(5);
    await startBackfill(s.ctx(), s.keys);
    // Run until the messages field is reached, then step through it two rows at a time.
    let r = await runBackfillBatch(s.ctx(), s.keys, 2);
    while (r && r.table !== 'messages') r = await runBackfillBatch(s.ctx(), s.keys, 2);
    const progress = async () => (await s.db.first<{ last_rowid: number; encrypted: number; status: string }>("SELECT last_rowid, encrypted, status FROM encryption_backfill_progress WHERE table_name = 'messages'"))!;
    const rid = async (id: string) => (await s.db.first<{ rid: number }>('SELECT rowid AS rid FROM messages WHERE id = ?', [id]))!.rid;
    expect(r).toMatchObject({ table: 'messages', encrypted: 2 });
    expect(await progress()).toEqual({ last_rowid: await rid('m2'), encrypted: 2, status: 'pending' });
    expect(await s.db.all('SELECT id FROM messages WHERE content_ct IS NOT NULL ORDER BY rowid')).toEqual([{ id: 'm1' }, { id: 'm2' }]);
    await runBackfillBatch(s.ctx(), s.keys, 2);
    expect(await progress()).toEqual({ last_rowid: await rid('m4'), encrypted: 4, status: 'pending' });
    await runBackfillBatch(s.ctx(), s.keys, 2);
    await runBackfillBatch(s.ctx(), s.keys, 2);
    expect(await progress()).toEqual({ last_rowid: await rid('m5'), encrypted: 5, status: 'done' });
    expect(await runBackfill(s.ctx(), s.keys, { batchSize: 2 })).toMatchObject({ finished: true });
    expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
  });

  it('an interrupted batch writes nothing: no ciphertext and no checkpoint; the retry completes', async () => {
    const s = await setup(3);
    await startBackfill(s.ctx(), s.keys);
    const progressBefore = await s.db.all('SELECT * FROM encryption_backfill_progress ORDER BY table_name, column_name');
    await expect(runBackfillBatch(s.ctx(interrupted(s.db)), s.keys)).rejects.toThrow();
    expect(await s.db.all('SELECT * FROM encryption_backfill_progress ORDER BY table_name, column_name')).toEqual(progressBefore);
    expect(await s.db.all('SELECT email_ct FROM users WHERE email_ct IS NOT NULL')).toEqual([]);
    expect(await runBackfill(s.ctx(), s.keys)).toMatchObject({ finished: true });
    expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
  });

  it('a crash at any batch never leaves a ciphertext beyond its checkpoint (writes and checkpoint are one atomic batch)', async () => {
    const s = await setup(5);
    await startBackfill(s.ctx(), s.keys);
    let calls = 0;
    // Every second database batch crashes after its statements ran (and so rolls back as a whole).
    const flaky: Database = { ...interrupted(s.db), batch: (statements) => (++calls % 2 === 0 ? interrupted(s.db) : s.db).batch(statements) };
    const beyondCheckpoint = async () => {
      let n = 0;
      for (const p of await s.db.all<{ table_name: string; column_name: string; last_rowid: number }>('SELECT * FROM encryption_backfill_progress')) {
        // An encrypted field's copy column, or (F10.7) a keyed hash's own column.
        const written = FIELD_REGISTRY.find((f) => f.table === p.table_name && f.column === p.column_name)?.ctColumn ?? p.column_name;
        n += (await s.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${p.table_name} WHERE rowid > ? AND ${written} IS NOT NULL`, [p.last_rowid]))!.n;
      }
      return n;
    };
    let failures = 0;
    for (let i = 0; i < 500; i++) {
      const r = await runBackfillBatch(s.ctx(flaky), s.keys, 2).catch(() => (failures++, 'crashed' as const));
      expect(await beyondCheckpoint()).toBe(0);
      if (r === null) break;
    }
    expect(failures).toBeGreaterThan(0);
    const counts = (await s.db.first<{ e: number; k: number }>("SELECT encrypted AS e, skipped AS k FROM encryption_backfill_progress WHERE table_name = 'messages'"))!;
    expect(counts).toEqual({ e: 5, k: 0 });
    expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
  });

  it('concurrent runs: a value written meanwhile is never overwritten, and the checkpoint advances (and counts) once', async () => {
    const s = await setup(2);
    await startBackfill(s.ctx(), s.keys);
    let r = await runBackfillBatch(s.ctx(), s.keys);
    while (r && !(r.table === 'conversations' && r.done)) r = await runBackfillBatch(s.ctx(), s.keys);
    let raced = false;
    const racing: Database = {
      ...interrupted(s.db),
      batch: async (statements) => {
        if (!raced && statements.some((st) => st.sql.startsWith('UPDATE messages'))) {
          raced = true;
          await runBackfillBatch(s.ctx(), s.keys); // another run completes the same batch first
          await s.db.run("UPDATE messages SET content_ct = 'enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA' WHERE id = 'm1'");
        }
        return s.db.batch(statements);
      },
    };
    await runBackfillBatch(s.ctx(racing), s.keys);
    expect(raced).toBe(true);
    expect((await s.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm1'"))!.content_ct).toBe('enc:v1:dk1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA');
    expect((await s.db.first<{ encrypted: number }>("SELECT encrypted FROM encryption_backfill_progress WHERE table_name = 'messages'"))!.encrypted).toBe(2);
    await runBackfill(s.ctx(), s.keys);
    expect((await verifyBackfill(s.ctx(), s.keys)).fields.find((f) => f.table === 'messages')!.corrupt).toEqual(['m1']);
  });

  it('a ciphertext that does not decrypt back to the original is never written (verified before the write)', async () => {
    const s = await setup(2);
    await startBackfill(s.ctx(), s.keys);
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const target = new TextEncoder().encode(`${SECRET_WORDS[1]} message 1`);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
      const out = new Uint8Array(await realEncrypt(algorithm as Parameters<typeof realEncrypt>[0], key, data as Uint8Array));
      if (Buffer.from(data as Uint8Array).equals(Buffer.from(target))) out[0]! ^= 0x01;
      return out.buffer;
    });
    await expect(runBackfill(s.ctx(), s.keys)).rejects.toMatchObject({ code: 'authentication_failed' });
    vi.restoreAllMocks();
    expect(await s.db.all('SELECT id FROM messages WHERE content_ct IS NOT NULL')).toEqual([]);
    expect((await s.db.first<{ last_rowid: number }>("SELECT last_rowid FROM encryption_backfill_progress WHERE table_name = 'messages'"))!.last_rowid).toBe(0);
    expect((await runBackfill(s.ctx(), s.keys)).finished).toBe(true);
    expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
  });

  it('is never verified while a checkpoint is still pending, even if every existing value checks out', async () => {
    const s = await setup(2);
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    await s.db.run("UPDATE encryption_backfill_progress SET status = 'pending' WHERE table_name = 'messages'");
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(v.fields.every((f) => f.missing.length + f.mismatched.length + f.corrupt.length === 0)).toBe(true);
    expect(v.ok).toBe(false);
    expect((await encryptionState(s.db)).state).toBe('backfilling');
  });

  it('stopping after any number of batches and resuming gives the same result as one run', async () => {
    const s = await setup(4);
    await startBackfill(s.ctx(), s.keys);
    let total = 0;
    for (;;) {
      const r = await runBackfill(s.ctx(), s.keys, { batchSize: 3, maxBatches: 2 });
      total += r.batches;
      if (r.finished) break;
    }
    expect(total).toBeGreaterThan(FIELD_REGISTRY.length);
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(v.ok).toBe(true);
    expect(v.fields.find((f) => f.table === 'messages' && f.column === 'content')!.verified).toBe(4);
    expect(v.fields.find((f) => f.table === 'memories' && f.column === 'subject')!.verified).toBe(4);
  });

  it('a repeated attempt (checkpoint reset) re-verifies existing ciphertexts and never rewrites them', async () => {
    const s = await setup(3);
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    const before = await s.db.all('SELECT id, content_ct FROM messages ORDER BY rowid');
    await s.db.run("UPDATE encryption_backfill_progress SET last_rowid = 0, status = 'pending'");
    expect(await runBackfill(s.ctx(), s.keys)).toMatchObject({ finished: true });
    expect(await s.db.all('SELECT id, content_ct FROM messages ORDER BY rowid')).toEqual(before);
    const p = (await s.db.first<{ encrypted: number; skipped: number }>("SELECT encrypted, skipped FROM encryption_backfill_progress WHERE table_name = 'messages'"))!;
    expect(p).toEqual({ encrypted: 3, skipped: 3 });
  });

  it('skips NULL and empty (erased) values; verification flags a ciphertext where there should be none', async () => {
    const s = await setup(2);
    await s.db.run("UPDATE memories SET content = '', search_text = '' WHERE id = 'mem1'");
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    const rows = await s.db.all<{ id: string; content_ct: string | null; attribute_ct: string | null }>('SELECT id, content_ct, attribute_ct FROM memories ORDER BY rowid');
    expect(rows.map((r) => [r.id, r.content_ct !== null, r.attribute_ct])).toEqual([['mem1', false, null], ['mem2', true, null]]);
    expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
    // F10.6: the database refuses a copy on an erased value (migration 0021), so none can appear there.
    await expect(s.db.run("UPDATE memories SET content_ct = (SELECT content_ct FROM memories WHERE id = 'mem2') WHERE id = 'mem1'")).rejects.toThrow(/dual_write_required/);
    expect((await verifyBackfill(s.ctx(), s.keys)).fields.find((f) => f.table === 'memories' && f.column === 'content')!.unexpected).toEqual([]);
  });

  it('a write only lands if the plaintext is unchanged and the column still empty (concurrent change)', async () => {
    const s = await setup(1);
    await startBackfill(s.ctx(), s.keys);
    // Change the plaintext between the batch's read and its write, as the application does (F10.6: with its copy).
    let n = 0;
    let lastCt = '';
    const racing: Database = {
      ...s.db,
      driver: s.db.driver,
      all: s.db.all.bind(s.db),
      first: s.db.first.bind(s.db),
      run: s.db.run.bind(s.db),
      ping: s.db.ping.bind(s.db),
      batch: async (statements) => {
        const name = `Changed synthetic name ${++n}`;
        lastCt = await encryptForField(s.keys, specOf('users', 'display_name'), { rowId: s.userId, ownerId: s.userId, recordVersion: null }, name);
        await s.db.run('UPDATE users SET display_name = ?, display_name_ct = ? WHERE id = ?', [name, lastCt, s.userId]);
        return s.db.batch(statements);
      },
    };
    let r = await runBackfillBatch(s.ctx(racing), s.keys);
    expect((await s.db.first<{ email_ct: string | null }>('SELECT email_ct FROM users'))!.email_ct).toMatch(/^enc:v1:/);
    while (r && !(r.column === 'display_name' && !r.done)) r = await runBackfillBatch(s.ctx(racing), s.keys);
    // The display name changed under the batch: the backfill's copy (of the stale name) did not land; the newer
    // application copy stands, and the field verifies.
    expect((await s.db.first<{ display_name_ct: string | null }>('SELECT display_name_ct FROM users'))!.display_name_ct).toBe(lastCt);
    await runBackfill(s.ctx(), s.keys);
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(v.fields.find((f) => f.table === 'users' && f.column === 'display_name')).toMatchObject({ verified: 1, missing: [], mismatched: [], corrupt: [] });
  });
});

describe('F10.5 detection of damaged, moved, stale or foreign values', () => {
  async function backfilled(rows = 3) {
    const s = await setup(rows);
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    return s;
  }
  const field = (v: Awaited<ReturnType<typeof verifyBackfill>>, table: string, column: string) => v.fields.find((f) => f.table === table && f.column === column)!;

  it('verification against the original plaintext passes, then moves the state to verified (audited)', async () => {
    const s = await backfilled();
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(v.ok).toBe(true);
    expect(field(v, 'messages', 'content')).toMatchObject({ rows: 3, verified: 3, missing: [], mismatched: [], corrupt: [] });
    expect((await encryptionState(s.db)).state).toBe('verified');
    expect((await s.db.first<{ event: string }>('SELECT event FROM audit_logs ORDER BY rowid DESC LIMIT 1'))!.event).toBe('encryption.backfill_verified');
    expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
  });

  it('detects a corrupted ciphertext', async () => {
    const s = await backfilled();
    const ct = (await s.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm2'"))!.content_ct;
    const flipped = ct.slice(0, -2) + (ct.at(-2) === 'A' ? 'B' : 'A') + ct.at(-1);
    await s.db.run("UPDATE messages SET content_ct = ? WHERE id = 'm2'", [flipped]);
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(v.ok).toBe(false);
    expect(field(v, 'messages', 'content').corrupt).toEqual(['m2']);
    expect((await encryptionState(s.db)).state).toBe('backfilling');
  });

  it('detects a malformed ciphertext that passes the column constraint', async () => {
    const s = await backfilled();
    await s.db.run("UPDATE messages SET content_ct = 'enc:v1:dk1:!!:??' WHERE id = 'm1'");
    expect(field(await verifyBackfill(s.ctx(), s.keys), 'messages', 'content').corrupt).toEqual(['m1']);
  });

  it('detects ciphertexts swapped between rows, between columns and between owners', async () => {
    const s = await backfilled();
    await s.db.run("UPDATE messages SET content_ct = (SELECT content_ct FROM messages WHERE id = 'm3') WHERE id = 'm1'");
    await s.db.run("UPDATE memories SET subject_ct = (SELECT content_ct FROM memories WHERE id = 'mem1') WHERE id = 'mem1'");
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(field(v, 'messages', 'content').corrupt).toEqual(['m1']);
    expect(field(v, 'memories', 'subject').corrupt).toEqual(['mem1']);
  });

  it('detects a stale ciphertext after the plaintext changed (the risk dual-write must close)', async () => {
    const s = await backfilled();
    // F10.6: a plaintext change without a new copy is refused by the database (migration 0021) ...
    await expect(s.db.run("UPDATE messages SET content = 'synthetic edited content' WHERE id = 'm2'")).rejects.toThrow(/dual_write_required/);
    // ... so a stale copy needs a copy of some other value written in its place, which verification still catches.
    const other = await encryptForField(s.keys, specOf('messages', 'content'), { rowId: 'm2', ownerId: s.userId, recordVersion: null }, 'synthetic other content');
    await s.db.run("UPDATE messages SET content_ct = ? WHERE id = 'm2'", [other]);
    const v = await verifyBackfill(s.ctx(), s.keys);
    expect(field(v, 'messages', 'content').mismatched).toEqual(['m2']);
    expect(v.ok).toBe(false);
  });

  it('detects a missing ciphertext, and an incomplete backfill is never verified', async () => {
    const s = await backfilled();
    await s.db.run("UPDATE messages SET content_ct = NULL WHERE id = 'm3'");
    expect(field(await verifyBackfill(s.ctx(), s.keys), 'messages', 'content').missing).toEqual(['m3']);
    const t = await setup(1);
    await startBackfill(t.ctx(), t.keys);
    await runBackfillBatch(t.ctx(), t.keys);
    expect((await verifyBackfill(t.ctx(), t.keys)).ok).toBe(false);
    expect((await encryptionState(t.db)).state).toBe('backfilling');
  });

  it('a repeated attempt stops on an existing ciphertext that does not match, and never overwrites it', async () => {
    const s = await backfilled();
    await s.db.run("UPDATE messages SET content_ct = (SELECT content_ct FROM messages WHERE id = 'm3') WHERE id = 'm1'");
    const bad = (await s.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm1'"))!.content_ct;
    await s.db.run("UPDATE encryption_backfill_progress SET last_rowid = 0, status = 'pending' WHERE table_name = 'messages'");
    const error = await runBackfill(s.ctx(), s.keys).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackfillStopped);
    expect(error).toMatchObject({ code: 'existing_ciphertext_mismatch', table: 'messages', column: 'content', rowIds: ['m1'] });
    expect((await s.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm1'"))!.content_ct).toBe(bad);
    expect((await s.db.first<{ last_rowid: number }>("SELECT last_rowid FROM encryption_backfill_progress WHERE table_name = 'messages'"))!.last_rowid).toBe(0);
  });

  it('owner isolation: another owner’s rows are never encrypted under this hierarchy, and another hierarchy reads nothing', async () => {
    const s = await setup(1);
    await s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u-other', 'other@example.test', 'Other synthetic', 'x')");
    await s.db.run("INSERT INTO conversations (id, user_id, title) VALUES ('c-other', 'u-other', 'Other conversation')");
    await startBackfill(s.ctx(), s.keys);
    const error = await runBackfill(s.ctx(), s.keys).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'foreign_owner', table: 'users', column: 'email', rowIds: ['u-other'] });
    expect(await s.db.all("SELECT id FROM users WHERE email_ct IS NOT NULL")).toEqual([]);
    expect(field(await verifyBackfill(s.ctx(), s.keys), 'conversations', 'title').foreignOwner).toEqual(['c-other']);

    // A different owner's hierarchy cannot read this owner's ciphertexts.
    const a = await setup(1);
    await startBackfill(a.ctx(), a.keys);
    await runBackfill(a.ctx(), a.keys);
    const b = await setup(0);
    const ct = (await a.db.first<{ content_ct: string }>("SELECT content_ct FROM messages WHERE id = 'm1'"))!.content_ct;
    await expect(decryptField(b.keys.dataKeys, { table: 'messages', column: 'content', rowId: 'm1', ownerId: a.userId, recordVersion: null }, ct)).rejects.toThrow(/authentication_failed|unknown_key_version/);
  });
});

describe('F10.5 plaintext safety, rollback and leakage', () => {
  it('backfill, verification and rollback never change a plaintext or structural column', async () => {
    const s = await setup(4);
    const before = await plaintextSnapshot(s);
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys, { batchSize: 3 });
    expect(await plaintextSnapshot(s)).toEqual(before);
    await verifyBackfill(s.ctx(), s.keys);
    expect(await plaintextSnapshot(s)).toEqual(before);
    await rollbackBackfill(s.ctx());
    expect(await plaintextSnapshot(s)).toEqual(before);
  });

  it('rollback (from backfilling or verified) clears every ciphertext and checkpoint in one audited step', async () => {
    for (const verify of [false, true]) {
      const s = await setup(2);
      await startBackfill(s.ctx(), s.keys);
      await runBackfill(s.ctx(), s.keys);
      if (verify) expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
      // An interrupted rollback changes nothing.
      await expect(rollbackBackfill(s.ctx(interrupted(s.db)))).rejects.toThrow();
      expect((await encryptionState(s.db)).state).toBe(verify ? 'verified' : 'backfilling');
      expect(await s.db.all('SELECT id FROM messages WHERE content_ct IS NOT NULL')).toHaveLength(2);
      await rollbackBackfill(s.ctx());
      expect(await encryptionState(s.db)).toEqual({ state: 'plaintext', dkVersion: null });
      for (const f of FIELD_REGISTRY) expect(await s.db.all(`SELECT 1 FROM ${f.table} WHERE ${f.ctColumn} IS NOT NULL`), f.ctColumn).toEqual([]);
      expect(await s.db.all('SELECT * FROM encryption_backfill_progress')).toEqual([]);
      expect((await s.db.first<{ event: string }>('SELECT event FROM audit_logs ORDER BY rowid DESC LIMIT 1'))!.event).toBe('encryption.backfill_rolled_back');
      expect((await verifyAuditChain(s.db, s.services.config.auditKeys)).status).toBe('verified');
      // And the backfill can start again afterwards.
      await startBackfill(s.ctx(), s.keys);
      expect((await runBackfill(s.ctx(), s.keys)).finished).toBe(true);
      expect((await verifyBackfill(s.ctx(), s.keys)).ok).toBe(true);
    }
  });

  it('does not change existing audit entries', async () => {
    const s = await setup(2);
    const before = await s.db.all('SELECT * FROM audit_logs ORDER BY rowid');
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    await verifyBackfill(s.ctx(), s.keys);
    await rollbackBackfill(s.ctx());
    expect((await s.db.all('SELECT * FROM audit_logs ORDER BY rowid')).slice(0, before.length)).toEqual(before);
  });

  it('no plaintext, ciphertext or key material in audit entries, checkpoints, reports, errors or logs', async () => {
    const s = await setup(3);
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    await startBackfill(s.ctx(), s.keys);
    await runBackfill(s.ctx(), s.keys);
    await s.db.run("UPDATE messages SET content_ct = (SELECT content_ct FROM messages WHERE id = 'm3') WHERE id = 'm1'");
    const report = await verifyBackfill(s.ctx(), s.keys);
    await s.db.run("UPDATE encryption_backfill_progress SET last_rowid = 0, status = 'pending' WHERE table_name = 'messages'");
    const error = await runBackfill(s.ctx(), s.keys).catch((e: unknown) => e);
    const cts = (await s.db.all<{ content_ct: string }>('SELECT content_ct FROM messages')).map((r) => r.content_ct);
    const user = (await s.db.first<{ email: string }>('SELECT email FROM users'))!;
    const haystack = JSON.stringify([
      await s.db.all("SELECT * FROM audit_logs WHERE event LIKE 'encryption.backfill%'"),
      await s.db.all('SELECT * FROM encryption_backfill_progress'),
      await s.db.all('SELECT * FROM encryption_state'),
      report,
      String(error),
      (error as Error).stack,
      JSON.stringify(error),
      logs,
    ]);
    for (const secret of [...SECRET_WORDS, user.email, 'Synthetic conversation', ...cts.map((c) => c.split(':').at(-1)!)]) expect(haystack, secret).not.toContain(secret);
  });

  it('uses the existing F10.1 implementation: ciphertexts round-trip through encryptField/decryptField', async () => {
    const s = await setup(0);
    const ctx = contextOf(specOf('messages', 'content'), { rowId: 'r1', ownerId: s.userId, recordVersion: null });
    const ct = await encryptField(s.keys.dataKeys, ctx, 'synthetic');
    expect(await decryptField(s.keys.dataKeys, ctx, ct)).toBe('synthetic');
    const src = readFileSync(new URL('../src/crypto/encrypted-storage.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/crypto\.subtle|createCipheriv|getRandomValues/);
  });

  it('outside src/crypto, the application only writes copies (F10.6 dual-write): it never reads or decrypts them', () => {
    const { execSync } = require('node:child_process') as typeof import('node:child_process');
    const grep = (pattern: string) => execSync(`grep -rlE "${pattern}" src --include=*.ts || true`, { cwd: join(MIGRATIONS_DIR, '..') }).toString().trim().split('\n').filter(Boolean);
    expect(grep('encrypted-storage|encryption_backfill').filter((f) => !f.startsWith('src/crypto/'))).toEqual([]);
    // F10.7: the keyed lookup hashes are written by exactly the three paths that maintain them (never selected or returned:
    // see the F10.7 leakage tests); the deferred ones by none.
    // F10.12: plus the deletion-journal evidence, which groups tombstones by the keyed external id (never returned).
    // R4: plus the archive import, which writes the memory hashes through the sealer exactly as vault.ts does (never reads them).
    expect(grep('email_lookup|(subject|attribute|content|external_id)_mac').filter((f) => !f.startsWith('src/crypto/')).sort()).toEqual(['src/auth/users.ts', 'src/continuity/archive.ts', 'src/integrations/service.ts', 'src/journal/evidence.ts', 'src/memory/vault.ts']);
    // F10.12: the approval binding and the idempotency hash, each by its one maintaining path (never returned).
    expect(grep('payload_mac|request_mac').filter((f) => !f.startsWith('src/crypto/')).sort()).toEqual(['src/assistant/exchange-requests.ts', 'src/control/actions.ts']);
    expect(grep('decryptField|readEncryptedField').filter((f) => !f.startsWith('src/crypto/'))).toEqual([]);
    expect(grep('encryption_state\\b').filter((f) => !f.startsWith('src/crypto/'))).toEqual([]);
  });
});
