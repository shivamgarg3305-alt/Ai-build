// F2.5: tamper-evident audit history (HMAC chain, protected head, legacy sealing, key versions).
//
// Tampering is simulated as an attacker with direct database write access but WITHOUT the audit key: they must first
// drop the append-only triggers (as such an attacker could), then change rows. Verification must report every change,
// and must never report an incomplete or damaged history as verified.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { healthResponseSchema } from '@assistant/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureInstructionRevisions } from '../src/assistant/ledger';
import { AUDIT_GENESIS, LEGACY_SEAL_EVENT, canonicalEntry, entryMac, recordAudit, sealLegacyAudit, verifyAuditChain } from '../src/auth/audit';
import { createSession } from '../src/auth/sessions';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { loadConfig } from '../src/env';
import { AUDIT_SECRET, DEVICE_SECRET, MIGRATIONS_DIR, PASSWORD, SECRET, THROTTLE_SECRET, client, createTestApp, loginOwner, registerOwner } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const KEY_A1 = { id: 'a1', secret: AUDIT_SECRET };
const KEY_A2 = { id: 'a2', secret: 'second-audit-key-'.padEnd(48, 'z') };
const NEW_PASSWORD = 'a brand new passphrase';

/** Drops the database protections, as an attacker with raw write access would. */
async function unprotect(db: Database) {
  for (const t of ['audit_logs_no_update', 'audit_logs_no_delete', 'audit_chain_head_forward_only', 'audit_chain_head_no_delete', 'audit_logs_chain_insert', 'audit_logs_chain_advance', 'audit_logs_owner_immutable']) {
    await db.run(`DROP TRIGGER IF EXISTS ${t}`);
  }
}

/** An app with an owner and a few real audit entries: seal(1), register(2), device(3), login(4), and 3 more. */
async function populated() {
  const ctx = createTestApp();
  const token = await registerOwner(ctx.app);
  const call = client(ctx.app, token);
  for (const text of ['One.', 'Two.', 'Three.']) expect((await call('POST', '/assistant/preferences', { text })).status).toBe(201);
  return { ...ctx, token, call, keys: ctx.services.config.auditKeys };
}

const codes = (r: Awaited<ReturnType<typeof verifyAuditChain>>) => r.failures.map((f) => f.code);
const health = async (call: ReturnType<typeof client>) => {
  const res = await call('GET', '/health/details');
  return { status: res.status, text: await res.clone().text(), body: healthResponseSchema.parse(await res.json()) };
};

describe('F2.5 1. a valid chain verifies', () => {
  it('links every entry to the one before it, starting from the legacy seal, and the head names the last entry', async () => {
    const { db, keys, call } = await populated();
    const result = await verifyAuditChain(db, keys);
    expect(result).toMatchObject({ status: 'verified', failures: [], failureCount: 0, legacy: { count: 0, sealed: true } });
    const rows = await db.all<{ chain_seq: number; event: string; prev_hash: string; mac: string; key_version: string }>('SELECT chain_seq, event, prev_hash, mac, key_version FROM audit_logs ORDER BY chain_seq');
    expect(rows[0]).toMatchObject({ chain_seq: 1, event: LEGACY_SEAL_EVENT, prev_hash: AUDIT_GENESIS, key_version: 'a1' });
    rows.forEach((r, i) => {
      expect(r.chain_seq).toBe(i + 1);
      if (i > 0) expect(r.prev_hash).toBe(rows[i - 1]!.mac);
    });
    expect(await db.first('SELECT seq, mac FROM audit_chain_head')).toEqual({ seq: rows.length, mac: rows.at(-1)!.mac });
    const h = await health(call);
    expect(h.status).toBe(200);
    expect(h.body.checks.audit).toMatchObject({ status: 'verified', entries: rows.length, failureCount: 0 });
  });

  it('uses an unambiguous canonical form: every field, in a fixed order, domain-separated', () => {
    const base = { seq: 7, id: 'i', userId: null, event: 'e', entityType: 'a,b', entityId: null, metadata: '{}', createdAt: 't', prevHash: 'p', keyVersion: 'a1' };
    const text = canonicalEntry(base);
    expect(text.startsWith('pappu.audit-entry.v1\n')).toBe(true);
    // Moving a separator between fields changes the serialisation (no concatenation ambiguity).
    expect(canonicalEntry({ ...base, entityType: 'a', entityId: 'b' })).not.toBe(text);
    expect(canonicalEntry({ ...base, userId: 'null' })).not.toBe(text);
    for (const field of Object.keys(base) as (keyof typeof base)[]) {
      const changed = { ...base, [field]: field === 'seq' ? 8 : 'x' };
      expect(canonicalEntry(changed), field).not.toBe(text);
    }
  });
});

describe('F2.5 2-7. tampering is detected and never reported as success', () => {
  it('2. a modified payload (metadata, event, owner or time) fails the HMAC at that position', async () => {
    for (const column of ['metadata', 'event', 'user_id', 'created_at', 'entity_id']) {
      const { db, keys } = await populated();
      await unprotect(db);
      await db.run(`UPDATE audit_logs SET ${column} = ? WHERE chain_seq = 3`, [column === 'metadata' ? '{"forged":true}' : column === 'user_id' ? null : 'forged']);
      const result = await verifyAuditChain(db, keys);
      expect(result.status, column).toBe('failed');
      expect(result.failures, column).toContainEqual({ code: 'mac_invalid', seq: 3 });
    }
  });

  it('2b. the owner sees "failed" (503, degraded) with codes only, never the audit content or the key', async () => {
    const { db, call } = await populated();
    await unprotect(db);
    await db.run("UPDATE audit_logs SET metadata = '{\"secret\":\"hidden-value-123\"}' WHERE chain_seq = 3");
    const h = await health(call);
    expect(h.status).toBe(503);
    expect(h.body.status).toBe('degraded');
    expect(h.body.checks.audit).toMatchObject({ status: 'failed', failures: [{ code: 'mac_invalid', seq: 3 }] });
    for (const forbidden of ['hidden-value-123', AUDIT_SECRET, 'auth.register', 'owner@example.test']) expect(h.text).not.toContain(forbidden);
  });

  it('3. a deleted record in the middle breaks the sequence and the next link', async () => {
    const { db, keys } = await populated();
    await unprotect(db);
    await db.run('DELETE FROM audit_logs WHERE chain_seq = 4');
    const result = await verifyAuditChain(db, keys);
    expect(result.status).toBe('failed');
    expect(result.failures).toEqual(expect.arrayContaining([{ code: 'sequence_gap', seq: 5 }, { code: 'prev_hash_mismatch', seq: 5 }]));
  });

  it('3b. deleting the newest records (truncation) leaves the head ahead, and further audit writes are refused (fail closed)', async () => {
    const { db, keys, call } = await populated();
    await unprotect(db);
    const max = (await db.first<{ n: number }>('SELECT MAX(chain_seq) AS n FROM audit_logs'))!.n;
    await db.run('DELETE FROM audit_logs WHERE chain_seq >= ?', [max - 1]);
    expect(codes(await verifyAuditChain(db, keys))).toContain('head_ahead');
    const res = await call('POST', '/assistant/preferences', { text: 'Four.' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('audit_integrity_failed');
  });

  it('4. reordered entries are detected (the position is authenticated)', async () => {
    const { db, keys } = await populated();
    await unprotect(db);
    await db.batch([
      { sql: 'UPDATE audit_logs SET chain_seq = -1 WHERE chain_seq = 3' },
      { sql: 'UPDATE audit_logs SET chain_seq = 3 WHERE chain_seq = 4' },
      { sql: 'UPDATE audit_logs SET chain_seq = 4 WHERE chain_seq = -1' },
    ]);
    const result = await verifyAuditChain(db, keys);
    expect(result.status).toBe('failed');
    expect(result.failures).toEqual(expect.arrayContaining([{ code: 'mac_invalid', seq: 3 }, { code: 'mac_invalid', seq: 4 }, { code: 'prev_hash_mismatch', seq: 3 }]));
  });

  it('5. an incorrect previous hash is detected', async () => {
    const { db, keys } = await populated();
    await unprotect(db);
    await db.run('UPDATE audit_logs SET prev_hash = ? WHERE chain_seq = 5', ['f'.repeat(64)]);
    expect((await verifyAuditChain(db, keys)).failures).toEqual(expect.arrayContaining([{ code: 'prev_hash_mismatch', seq: 5 }, { code: 'mac_invalid', seq: 5 }]));
  });

  it('6. an entry forged without the key is accepted by the linkage triggers but fails verification, and blocks further writes', async () => {
    const { db, keys, call } = await populated();
    const head = (await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head'))!;
    // The attacker can satisfy the compare-and-swap (seq and prev_hash are visible), but cannot compute the HMAC.
    await db.run(
      "INSERT INTO audit_logs (id, user_id, event, metadata, created_at, chain_seq, prev_hash, mac, key_version) VALUES ('forged', NULL, 'auth.login', '{}', '2026-01-01T00:00:00.000Z', ?, ?, ?, 'a1')",
      [head.seq + 1, head.mac, 'e'.repeat(64)],
    );
    expect((await verifyAuditChain(db, keys)).failures).toContainEqual({ code: 'mac_invalid', seq: head.seq + 1 });
    const res = await call('POST', '/assistant/preferences', { text: 'Four.' });
    expect(res.status).toBe(503);
  });

  it('7. a rolled-back head (chain-head mismatch) is detected, and further writes are refused', async () => {
    const { db, keys, call } = await populated();
    await unprotect(db);
    const prior = (await db.first<{ mac: string }>('SELECT mac FROM audit_logs WHERE chain_seq = 2'))!;
    await db.run('UPDATE audit_chain_head SET seq = 2, mac = ?', [prior.mac]);
    expect(codes(await verifyAuditChain(db, keys))).toContain('head_behind');
    expect((await call('POST', '/assistant/preferences', { text: 'Four.' })).status).toBe(503);
  });

  it('7b. a head pointing at a forged mac is a mismatch', async () => {
    const { db, keys } = await populated();
    await unprotect(db);
    await db.run('UPDATE audit_chain_head SET mac = ?', ['1'.repeat(64)]);
    expect(codes(await verifyAuditChain(db, keys))).toContain('head_mismatch');
  });

  it('the database itself refuses changes, deletions, head rollback and out-of-order inserts', async () => {
    const { db } = await populated();
    await expect(db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2")).rejects.toThrow(/append_only/);
    await expect(db.run('DELETE FROM audit_logs WHERE chain_seq = 2')).rejects.toThrow(/append_only/);
    await expect(db.run('UPDATE audit_chain_head SET seq = seq - 1')).rejects.toThrow(/audit_head_protected/);
    // A CONSISTENT rollback (an older entry's own position and mac) is refused too: the head only moves forward by one.
    await expect(db.run('UPDATE audit_chain_head SET seq = 2, mac = (SELECT mac FROM audit_logs WHERE chain_seq = 2)')).rejects.toThrow(/audit_head_protected/);
    await expect(db.run('UPDATE audit_chain_head SET seq = seq + 1')).rejects.toThrow(/audit_head_protected/);
    await expect(db.run('DELETE FROM audit_chain_head')).rejects.toThrow(/audit_head_protected/);
    await expect(db.run("INSERT INTO audit_logs (id, event, created_at) VALUES ('plain', 'x', 'now')")).rejects.toThrow(/audit_chain_required/);
    await expect(
      db.run("INSERT INTO audit_logs (id, event, created_at, chain_seq, prev_hash, mac, key_version) VALUES ('skip', 'x', 'now', 99, ?, ?, 'a1')", [AUDIT_GENESIS, 'a'.repeat(64)]),
    ).rejects.toThrow(/audit_chain_conflict/);
  });
});

describe('F2.5 8-9. legacy records and sealing', () => {
  async function legacyDatabase() {
    const dir = mkdtempSync(join(tmpdir(), 'pappu-0010-'));
    temps.push(dir);
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const f of all.filter((f) => f < '0010')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    const db = SqliteDatabase.open(join(dir, 'legacy.db'));
    migrateSqlite(db, dir);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u', 'u@example.test', 'U', 'x')");
    await db.run("INSERT INTO owner_binding (id, user_id, bound_at) VALUES (1, 'u', 'now')");
    await db.run(`INSERT INTO audit_logs (id, user_id, event, metadata, created_at) VALUES
      ('l1', 'u', 'auth.register', '{"ownerBound":true}', '2026-01-01T00:00:00.000Z'),
      ('l2', 'u', 'auth.login', '{"priorFailures":0}', '2026-01-02T00:00:00.000Z'),
      ('l3', NULL, 'auth.throttle_engaged', '{"kind":"ip"}', '2026-01-02T00:00:00.000Z')`);
    const before = await db.all('SELECT * FROM audit_logs ORDER BY id');
    copyFileSync(join(MIGRATIONS_DIR, '0010_audit_chain.sql'), join(dir, '0010_audit_chain.sql'));
    expect(migrateSqlite(db, dir).applied).toEqual(['0010_audit_chain.sql']);
    return { db, before };
  }

  it('8. the migration preserves legacy rows and ids; before sealing nothing is reported as verified', async () => {
    const { db, before } = await legacyDatabase();
    const after = await db.all<Record<string, unknown>>('SELECT id, user_id, event, entity_type, entity_id, metadata, created_at, chain_seq FROM audit_logs ORDER BY id');
    expect(after.map(({ chain_seq: _c, ...rest }) => rest)).toEqual(before);
    expect(after.every((r) => r.chain_seq === null)).toBe(true);
    expect(await db.first('SELECT seq, mac, legacy_count FROM audit_chain_head')).toEqual({ seq: 0, mac: AUDIT_GENESIS, legacy_count: 3 });
    const unsealed = await verifyAuditChain(db, [KEY_A1]);
    expect(unsealed).toMatchObject({ status: 'unsealed', entries: 0, legacy: { count: 3, sealed: false } });
    expect(unsealed.status).not.toBe('verified');
  });

  it('8b. sealing covers the legacy rows; later changes to them are detected; legacy rows stay distinguishable', async () => {
    const { db } = await legacyDatabase();
    expect(await sealLegacyAudit(db, [KEY_A1], new Date())).toBe(true);
    expect(await sealLegacyAudit(db, [KEY_A1], new Date())).toBe(false); // once only
    const seal = (await db.first<{ event: string; metadata: string; chain_seq: number }>('SELECT event, metadata, chain_seq FROM audit_logs WHERE chain_seq = 1'))!;
    expect(seal.event).toBe(LEGACY_SEAL_EVENT);
    expect(JSON.parse(seal.metadata)).toMatchObject({ legacyCount: 3, legacyDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await recordAudit(db, [KEY_A1], { userId: 'u', event: 'auth.login' }, new Date());
    expect(await verifyAuditChain(db, [KEY_A1])).toMatchObject({ status: 'verified', entries: 2, legacy: { count: 3, sealed: true } });
    expect((await db.all('SELECT id FROM audit_logs WHERE chain_seq IS NULL ORDER BY id')).map((r) => (r as { id: string }).id)).toEqual(['l1', 'l2', 'l3']);

    await unprotect(db);
    await db.run("UPDATE audit_logs SET event = 'auth.nothing_happened' WHERE id = 'l2'");
    expect((await verifyAuditChain(db, [KEY_A1])).failures).toContainEqual({ code: 'legacy_seal_mismatch', seq: 1 });
    await db.run("DELETE FROM audit_logs WHERE id = 'l3'");
    expect(codes(await verifyAuditChain(db, [KEY_A1]))).toEqual(expect.arrayContaining(['legacy_count_mismatch', 'legacy_seal_mismatch']));
  });

  it('8c. a legacy row changed BEFORE sealing makes sealing refuse (the frozen count no longer matches)', async () => {
    const { db } = await legacyDatabase();
    await unprotect(db);
    await db.run("DELETE FROM audit_logs WHERE id = 'l1'");
    await expect(sealLegacyAudit(db, [KEY_A1], new Date())).rejects.toThrow(/integrity check/);
  });

  it('9. an interrupted seal leaves nothing behind and the history is still "unsealed", not verified; a retry then seals', async () => {
    const { db } = await legacyDatabase();
    const original = db.batch.bind(db);
    db.batch = async () => {
      throw new Error('process killed mid-seal');
    };
    await expect(sealLegacyAudit(db, [KEY_A1], new Date())).rejects.toThrow(/killed/);
    db.batch = original;
    expect(await db.first('SELECT seq FROM audit_chain_head')).toEqual({ seq: 0 });
    expect((await verifyAuditChain(db, [KEY_A1])).status).toBe('unsealed');
    expect(await sealLegacyAudit(db, [KEY_A1], new Date())).toBe(true);
    expect((await verifyAuditChain(db, [KEY_A1])).status).toBe('verified');
  });

  it('9b. concurrent sealers produce exactly one seal', async () => {
    const { db } = await legacyDatabase();
    const results = await Promise.all(Array.from({ length: 8 }, () => sealLegacyAudit(db, [KEY_A1], new Date())));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await db.all(`SELECT chain_seq FROM audit_logs WHERE event = '${LEGACY_SEAL_EVENT}'`)).toEqual([{ chain_seq: 1 }]);
    expect((await verifyAuditChain(db, [KEY_A1])).status).toBe('verified');
  });

  it('a chain whose first entry is not the seal is reported as missing its seal', async () => {
    const { db } = await legacyDatabase();
    // Simulates code that skipped sealing: a plain entry at position 1, correctly linked and signed.
    const fields = { seq: 1, id: 'x1', userId: null, event: 'auth.login', entityType: null, entityId: null, metadata: '{}', createdAt: 'now', prevHash: AUDIT_GENESIS, keyVersion: 'a1' };
    await db.run('INSERT INTO audit_logs (id, event, metadata, created_at, chain_seq, prev_hash, mac, key_version) VALUES (?, ?, ?, ?, 1, ?, ?, ?)', [
      fields.id, fields.event, fields.metadata, fields.createdAt, AUDIT_GENESIS, await entryMac(AUDIT_SECRET, fields), 'a1',
    ]);
    expect(codes(await verifyAuditChain(db, [KEY_A1]))).toContain('legacy_seal_missing');
  });
});

describe('F2.5 10-11. concurrency', () => {
  const withLatency = (db: Database): Database => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    return {
      driver: db.driver,
      all: async (sql, params) => (await pause(), db.all(sql, params)),
      first: async (sql, params) => (await pause(), db.first(sql, params)),
      run: async (sql, params) => (await pause(), db.run(sql, params)),
      batch: async (statements) => (await pause(), db.batch(statements)),
      ping: () => db.ping(),
    };
  };

  it('10. 40 parallel audit writes against a slow database all commit, contiguously, and verify', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const db = withLatency(raw);
    await raw.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u', 'u@example.test', 'U', 'x')");
    await Promise.all(Array.from({ length: 40 }, (_, i) => recordAudit(db, [KEY_A1], { userId: 'u', event: 'test.write', metadata: { i } }, new Date())));
    const result = await verifyAuditChain(raw, [KEY_A1]);
    expect(result).toMatchObject({ status: 'verified', entries: 41 }); // the seal plus 40
    const written = (await raw.all<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'test.write'")).map((r) => (JSON.parse(r.metadata) as { i: number }).i).sort((a, b) => a - b);
    expect(written).toEqual(Array.from({ length: 40 }, (_, i) => i)); // none lost, none duplicated
  });

  it('11. concurrent password changes amid other audit writes: exactly one change, with exactly one audit entry, and the chain verifies', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const { app, services } = createTestApp({ migrate: false, overrides: { db: withLatency(raw) } });
    const first = await registerOwner(app);
    const second = await loginOwner(app);
    const owner = (await raw.first<{ id: string }>('SELECT id FROM users'))!.id;
    const results = await Promise.all([
      client(app, first)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      client(app, second)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: `${NEW_PASSWORD} 2` }),
      ...Array.from({ length: 12 }, (_, i) => recordAudit(withLatency(raw), services.config.auditKeys, { userId: owner, event: 'test.noise', metadata: { i } }, new Date())),
    ]);
    const statuses = (results.slice(0, 2) as Response[]).map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 204)).toHaveLength(1);
    expect(statuses.every((s) => s === 204 || s === 401 || s === 409)).toBe(true);
    expect(await raw.all("SELECT id FROM audit_logs WHERE event = 'auth.password_changed'")).toHaveLength(1);
    expect(await raw.all("SELECT id FROM audit_logs WHERE event = 'test.noise'")).toHaveLength(12);
    expect(await verifyAuditChain(raw, services.config.auditKeys)).toMatchObject({ status: 'verified', failureCount: 0 });
  });
});

describe('F2.5 12. existing audit-producing routes write chained entries', () => {
  it('sign-in, sign-out, preferences, session and device revocation, recovery generation and use: all in the chain', async () => {
    const { app, db, services } = createTestApp();
    const token = await registerOwner(app);
    const call = client(app, token);
    await call('POST', '/assistant/preferences', { text: 'Be brief.' });
    const codesRes = (await (await call('POST', '/auth/recovery-codes')).json()) as { codes: string[] };
    const second = await loginOwner(app);
    const list = (await (await call('GET', '/auth/sessions')).json()) as { sessions: { id: string; current: boolean }[] };
    expect((await call('DELETE', `/auth/sessions/${list.sessions.find((s) => !s.current)!.id}`)).status).toBe(204);
    await client(app, second)('POST', '/auth/logout');
    const recover = await app.request('/api/v1/auth/recover', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173', 'x-pappu-request': '1' },
      body: JSON.stringify({ email: 'owner@example.test', code: codesRes.codes[0], newPassword: NEW_PASSWORD }),
    });
    expect(recover.status).toBe(200);
    const events = (await db.all<{ event: string; chain_seq: number | null }>('SELECT event, chain_seq FROM audit_logs ORDER BY chain_seq')).map((r) => {
      expect(r.chain_seq).not.toBeNull();
      return r.event;
    });
    for (const e of ['auth.register', 'auth.login', 'assistant.preference_added', 'auth.recovery_generated', 'auth.session_revoked', 'auth.recovery_used']) expect(events, e).toContain(e);
    expect(await verifyAuditChain(db, services.config.auditKeys)).toMatchObject({ status: 'verified' });
  });
});

describe('F2.5 13. owner isolation of the verification report', () => {
  it('only the owner sees it; another account and anonymous callers get nothing about the audit log', async () => {
    const { app, db, services, call } = await populated();
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'O', 'x')");
    const { token } = await createSession(db, services.config.sessionKeys, 'other', services.config.session, new Date(), { deviceLabel: 'O' });
    const other = await client(app, token)('GET', '/health/details');
    expect(other.status).toBe(403);
    expect(await other.text()).not.toContain('audit');
    const anonymous = await app.request('/api/v1/health');
    expect(await anonymous.json()).toEqual({ status: 'ok' });
    expect((await health(call)).body.checks.audit.status).toBe('verified');
  });
});

describe('F2.5 14. key versions', () => {
  it('rotation: new entries use the new key, history signed by the old key still verifies while it is listed', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const before = createTestApp({ migrate: false, overrides: { db: raw }, env: { AUDIT_KEYS: `a1:${KEY_A1.secret}` } });
    await registerOwner(before.app);
    const rotated = createTestApp({ migrate: false, overrides: { db: raw }, env: { AUDIT_KEYS: `a2:${KEY_A2.secret},a1:${KEY_A1.secret}` } });
    const token = await loginOwner(rotated.app);
    await client(rotated.app, token)('POST', '/assistant/preferences', { text: 'After rotation.' });
    const versions = (await raw.all<{ key_version: string }>('SELECT key_version FROM audit_logs ORDER BY chain_seq')).map((r) => r.key_version);
    expect(versions[0]).toBe('a1');
    expect(versions.at(-1)).toBe('a2');
    expect(await verifyAuditChain(raw, rotated.services.config.auditKeys)).toMatchObject({ status: 'verified' });

    // Removing a key that signed history NEVER verifies silently: it fails, naming the positions it cannot check.
    const dropped = await verifyAuditChain(raw, [KEY_A2]);
    expect(dropped.status).toBe('failed');
    expect(codes(dropped)).toContain('unknown_key_version');
    // Removing ONLY the newer key: the entries it signed (after the seal) are each reported, not skipped.
    const newer = await verifyAuditChain(raw, [KEY_A1]);
    const a2Positions = (await raw.all<{ chain_seq: number }>("SELECT chain_seq FROM audit_logs WHERE key_version = 'a2' ORDER BY chain_seq")).map((r) => r.chain_seq);
    expect(a2Positions.length).toBeGreaterThan(0);
    expect(newer.status).toBe('failed');
    expect(newer.failures.filter((f) => f.code === 'unknown_key_version').map((f) => f.seq)).toEqual(a2Positions.slice(0, 20));
    // And a wrong secret under the same id fails the HMAC.
    expect(codes(await verifyAuditChain(raw, [{ id: 'a1', secret: 'x'.repeat(48) }, KEY_A2]))).toContain('mac_invalid');
  });

  it('configuration: required outside tests, versioned ids, and never a reused secret', () => {
    const base = { NODE_ENV: 'production', APP_ORIGIN: 'https://pappu.example.test', SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}` };
    expect(() => loadConfig(base)).toThrow(/AUDIT_KEYS: required/);
    expect(() => loadConfig({ ...base, AUDIT_KEYS: `a1:${SECRET}` })).toThrow(/AUDIT_KEYS: must not reuse/);
    expect(() => loadConfig({ ...base, AUDIT_KEYS: `a1:${DEVICE_SECRET}` })).toThrow(/AUDIT_KEYS: must not reuse/);
    expect(() => loadConfig({ ...base, AUDIT_KEYS: 'a1:short' })).toThrow(/at least 32/);
    expect(loadConfig({ ...base, AUDIT_KEYS: `a2:${KEY_A2.secret},a1:${AUDIT_SECRET}` }).auditKeys.map((k) => k.id)).toEqual(['a2', 'a1']);
    // The error never echoes the secret.
    try {
      loadConfig({ ...base, AUDIT_KEYS: `a1:${SECRET}` });
    } catch (error) {
      expect(String(error)).not.toContain(SECRET);
    }
  });
});

describe('F2.5 15. the instruction ledger is unaffected', () => {
  it('still verifies, is still append-only, and health reports both checks', async () => {
    const { db, call } = await populated();
    await expect(ensureInstructionRevisions(db)).resolves.toBeUndefined();
    await expect(db.run("UPDATE instruction_revisions SET content_hash = 'x'")).rejects.toThrow(/append_only/);
    const h = await health(call);
    expect(h.body.checks.instructions.status).toBe('ok');
    expect(h.body.checks.audit.status).toBe('verified');
  });
});
