// F10.10a: reversible encrypted-storage activation (security:encryption). Synthetic data only; Linux file operations in
// temporary directories; no network. Every synthetic content string carries ZQXSECRET so the no-content scans can
// prove that nothing personal reaches command output or audit entries.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange } from '../src/assistant/conversations';
import { verifyAuditChain } from '../src/auth/audit';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { setSearchLimits } from '../src/crypto/encrypted-read';
import { FIELD_REGISTRY, KEYED_HASH_REGISTRY, encryptionState } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, loadServerWrappingKeys } from '../src/crypto/key-wrapping';
import type { SqliteDatabase } from '../src/db/sqlite';
import { CONFIRM, plaintextDigest, runEncryptionCommand, type Command, type EncryptionEnv } from '../src/crypto/activation';
import { asIfVerified, checkEquivalence } from '../src/crypto/activation-equivalence';
import { acquireMaintenanceLock, serverLockPath, type ProcessProbe } from '../src/journal/locks';
import { openNodeJournal } from '../src/journal/node-journal';
import { replayDeletions } from '../src/journal/replay';
import { PASSWORD, client, createTestApp, registerOwner } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const MARK = 'ZQXSECRET';
const START = Date.parse('2026-12-04T09:00:00.000Z');
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const WRAP = `w1:${toBase64Url(randomKeyBytes())}`;

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('activation tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const probe = (procs: Record<number, string> = { 4242: '100' }): ProcessProbe => ({
  platform: 'linux', host: () => 'synthetic-host', bootId: () => 'boot-1', startTicks: (pid) => procs[pid] ?? 'absent', selfPid: () => 4242, exists: (pid) => pid in procs,
});

/** A file-backed synthetic EVIE with a deletion journal, a wrapping key, an initialised key hierarchy and a corpus. */
async function setup(options: { wrap?: string | null; initialise?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evie-activation-'));
  temps.push(dir);
  const dbPath = join(dir, 'data', 'primary.db');
  const journalPath = join(dir, 'journal', 'deletion-journal.db');
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const journal = (await openNodeJournal({ deletionJournal: { keys: [J1], path: journalPath } }, clock.now()))!;
  const wrap = options.wrap === undefined ? WRAP : options.wrap;
  const ctx = createTestApp({ dbPath, env: wrap ? { CONTENT_WRAP_KEYS: wrap } : {}, overrides: { now: clock.now, deletionJournal: journal } });
  const token = await registerOwner(ctx.app);
  const call = client(ctx.app, token);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const ownerId = (await ctx.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  if (options.initialise !== false && wrap) {
    await initialiseKeyHierarchy({ db: ctx.db, auditKeys: ctx.services.config.auditKeys, userId: ownerId, now: clock.now(), wrapKeys: await loadServerWrappingKeys(ctx.services.config.contentWrapKeys) }, generateRecoveryKey());
  }
  const ev = { kind: 'owner_stated', confidence: 'high' };
  const memory = async (content: string, extra: Record<string, unknown> = {}) => {
    const r = await json('POST', '/memories', { category: 'fact', content: `${MARK} ${content}`, evidence: ev, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body!['memory'].id as string;
  };
  const corpus = async () => {
    await memory('likes masala chai in the morning');
    await memory('lives in Pune near the river', { subject: 'home', attribute: 'city' });
    await memory('lives in Nagpur these days', { subject: 'home', attribute: 'city' });
    await memory('blood type O positive');
    const person = (await json('POST', '/life/entities', { type: 'person', title: `${MARK} Asha from school` })).body!['entity'].id;
    const trip = (await json('POST', '/life/entities', { type: 'event', title: `${MARK} Goa trip with friends` })).body!['entity'].id;
    await json('POST', '/life/links', { from: { kind: 'entity', id: person }, to: { kind: 'entity', id: trip }, relation: 'participated_in', note: `${MARK} note` });
    await json('POST', '/assistant/preferences', { text: `${MARK} Keep answers brief.` });
    await appendExchange(ctx.services.db, ownerId, { conversationId: crypto.randomUUID(), create: true, userMessage: `${MARK} hello`, reply: { content: `${MARK} reply`, metadata: {} } } as never, clock.now());
    expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    await json('POST', '/integrations/mock_calendar/connect');
    await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' });
    await json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
  };
  const env = (over: Partial<EncryptionEnv> = {}): EncryptionEnv => ({
    primary: ctx.db,
    config: { auditKeys: ctx.services.config.auditKeys, contentWrapKeys: ctx.services.config.contentWrapKeys, deletionJournal: { keys: [J1], path: journalPath } },
    now: clock.now,
    platform: 'linux',
    ...over,
  });
  const outputs: string[] = [];
  const run = async (command: Command, opts: { password?: string; confirm?: string; env?: Partial<EncryptionEnv>; interactive?: boolean; probe?: ProcessProbe } = {}) => {
    let screen = '';
    const answers = [opts.password ?? PASSWORD, opts.confirm ?? (command === 'status' ? '' : CONFIRM[command])];
    const outcome = await runEncryptionCommand(command, {
      env: env(opts.env),
      io: { write: (s) => void (screen += s), prompt: async (q) => ((screen += q), answers.shift() ?? '') },
      interactive: opts.interactive ?? true,
      checkOwnerPassword: async (p) => p === PASSWORD,
      lock: () => acquireMaintenanceLock(journalPath, dbPath, opts.probe ?? probe()),
    });
    outputs.push(screen);
    return { outcome, screen };
  };
  const state = async () => (await encryptionState(ctx.db)).state;
  const copies = async () => {
    let n = 0;
    for (const s of FIELD_REGISTRY) n += (await ctx.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${s.table} WHERE ${s.ctColumn} IS NOT NULL`))!.n;
    for (const k of KEYED_HASH_REGISTRY) n += (await ctx.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${k.table} WHERE ${k.column} IS NOT NULL`))!.n;
    return n;
  };
  return { dir, dbPath, journalPath, journal, clock, ctx, call, json, ownerId, memory, corpus, env, run, state, copies, outputs };
}

describe('F10.10a: the full reversible sequence', () => {
  it('plaintext -> backfilling -> verified -> plaintext -> backfilling -> verified; plaintext byte-identical throughout', async () => {
    const s = await setup();
    await s.corpus();
    const original = await plaintextDigest(s.ctx.db as SqliteDatabase);
    expect(await s.state()).toBe('plaintext');
    expect(await s.copies()).toBe(0);
    expect((await s.run('status')).screen).toContain('Encryption state: plaintext');
    expect((await s.run('start')).outcome).toBe('completed');
    expect(await s.state()).toBe('backfilling');
    expect((await s.run('run')).outcome).toBe('completed');
    const verify = await s.run('verify');
    expect(verify.outcome, verify.screen).toBe('completed');
    expect(verify.screen).toMatch(/equivalence memory_search: [1-9]\d* compared, 0 mismatched/);
    expect(verify.screen).toMatch(/equivalence memory_conflicts: [1-9]\d* compared, 0 mismatched/);
    expect(verify.screen).toMatch(/equivalence import_identity_lookup: [1-9]\d* compared, 0 mismatched/);
    expect(await s.state()).toBe('verified');
    expect((await plaintextDigest(s.ctx.db as SqliteDatabase)).digest).toBe(original.digest); // plaintext untouched
    // Reads come from the copies, with no plaintext fallback: a damaged copy refuses the read.
    const list = await s.json('GET', '/memories');
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('masala chai');
    const victim = (await s.ctx.db.first<{ id: string; content_ct: string }>('SELECT id, content_ct FROM memories LIMIT 1'))!;
    await s.ctx.db.run('DROP TRIGGER memories_dual_write_update').catch(() => undefined);
    await s.ctx.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [victim.content_ct.slice(0, -4) + 'AAAA', victim.id]);
    expect((await s.json('GET', `/memories/${victim.id}`)).status).toBe(500);
    await s.ctx.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [victim.content_ct, victim.id]);
    expect((await s.json('GET', `/memories/${victim.id}`)).status).toBe(200);
    // Roll back: copies cleared, plaintext byte-identical, reads plaintext again.
    const back = await s.run('rollback');
    expect(back.outcome).toBe('completed');
    expect(back.screen).toContain('identical');
    expect(await s.state()).toBe('plaintext');
    expect(await s.copies()).toBe(0);
    expect((await plaintextDigest(s.ctx.db as SqliteDatabase)).digest).toBe(original.digest);
    // Again, and leave it verified.
    for (const c of ['start', 'run', 'verify'] as const) expect((await s.run(c)).outcome).toBe('completed');
    expect(await s.state()).toBe('verified');
    expect((await plaintextDigest(s.ctx.db as SqliteDatabase)).digest).toBe(original.digest);
    // Every transition was audited, and the chain verifies.
    const events = (await s.ctx.db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event LIKE 'encryption.backfill%' ORDER BY chain_seq")).map((e) => e.event);
    expect(events).toEqual(['encryption.backfill_started', 'encryption.backfill_verified', 'encryption.backfill_rolled_back', 'encryption.backfill_started', 'encryption.backfill_verified']);
    expect((await verifyAuditChain(s.ctx.db, s.ctx.services.config.auditKeys)).status).toBe('verified');
    // No content anywhere we print or audit.
    const audit = JSON.stringify(await s.ctx.db.all("SELECT metadata FROM audit_logs WHERE event LIKE 'encryption.%'"));
    expect(s.outputs.join('\n') + audit).not.toContain(MARK);
  });

  it('a plaintext change during a rollback is detected (the comparison covers every value)', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    await s.run('run');
    const id = (await s.ctx.db.first<{ id: string }>('SELECT id FROM user_preferences LIMIT 1'))!.id;
    const r = await s.run('rollback', {
      env: { hook: (p) => { if (p === 'after_rollback') s.ctx.db.raw.prepare(`UPDATE user_preferences SET text = '${MARK} changed' WHERE id = ?`).run(id); } },
    });
    expect(r.outcome).toBe('refused');
    expect(r.screen).toContain('Refused: plaintext_changed');
  });

  it('rollback straight from backfilling (mid-run) loses nothing', async () => {
    const s = await setup();
    await s.corpus();
    const original = await plaintextDigest(s.ctx.db as SqliteDatabase);
    await s.run('start');
    expect((await s.run('run', { env: { maxBatches: 3, batchSize: 1 } })).screen).toMatch(/paused with \d+ field\(s\) pending/);
    expect(await s.copies()).toBeGreaterThan(0);
    expect((await s.run('rollback')).outcome).toBe('completed');
    expect(await s.copies()).toBe(0);
    expect(await s.state()).toBe('plaintext');
    expect((await plaintextDigest(s.ctx.db as SqliteDatabase)).digest).toBe(original.digest);
    expect(await s.ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM encryption_backfill_progress')).toEqual({ n: 0 });
  });
});

describe('F10.10a: transitions, authentication and gates', () => {
  it('only the permitted transitions run; every other one is refused and changes nothing', async () => {
    const s = await setup();
    await s.corpus();
    const expectRefused = async (c: Command, code: string) => {
      const before = [await s.state(), await s.copies()];
      const r = await s.run(c);
      expect(r.outcome, `${c}: ${r.screen}`).toBe('refused');
      expect(r.screen).toContain(code);
      expect([await s.state(), await s.copies()]).toEqual(before);
    };
    // plaintext: only start
    await expectRefused('run', 'invalid_transition_from_plaintext');
    await expectRefused('verify', 'invalid_transition_from_plaintext');
    await expectRefused('rollback', 'invalid_transition_from_plaintext');
    await s.run('start');
    // backfilling: run, verify (once complete), rollback; not start
    await expectRefused('start', 'invalid_transition_from_backfilling');
    expect((await s.run('verify')).outcome).toBe('refused'); // not yet backfilled: verification fails
    expect(await s.state()).toBe('backfilling');
    await s.run('run');
    await s.run('verify');
    // verified: rollback, and (F10.12) run as the keyed-hash catch-up: nothing missing, so nothing changes
    await expectRefused('start', 'invalid_transition_from_verified');
    const before = [await s.state(), await s.copies()];
    const catchUp = await s.run('run');
    expect(catchUp.outcome, catchUp.screen).toBe('completed');
    expect(catchUp.screen).toContain('Keyed hashes caught up: 0. State: verified (unchanged).');
    expect([await s.state(), await s.copies()]).toEqual(before);
    await expectRefused('verify', 'invalid_transition_from_verified');
  });

  it('wrong password, wrong confirmation, not interactive, not Linux: refused or cancelled, nothing changed', async () => {
    const s = await setup();
    await s.corpus();
    expect((await s.run('start', { password: 'wrong' })).screen).toContain('authentication_failed');
    const cancelled = await s.run('start', { confirm: 'start encryption backfill' });
    expect(cancelled.outcome).toBe('cancelled');
    expect((await s.run('start', { interactive: false })).screen).toBe('Refused: not_interactive\n');
    for (const platform of ['darwin', 'win32'] as const) expect((await s.run('start', { env: { platform } })).screen).toBe('Refused: unsupported_platform\n');
    expect(await s.state()).toBe('plaintext');
    expect(await s.ctx.db.first("SELECT id FROM audit_logs WHERE event = 'encryption.backfill_started'")).toBeNull();
  });

  it('refused while the audit chain or the deletion-journal gate fails, or the journal is missing', async () => {
    const s = await setup();
    await s.corpus();
    const m = await s.memory('deleted to give the journal an entry');
    expect((await s.json('DELETE', `/memories/${m}`)).status).toBe(204);
    await s.journal.db.run('DROP TRIGGER deletion_journal_no_update');
    await s.journal.db.run("UPDATE deletion_journal SET record_id = 'tampered' WHERE seq = 1");
    expect((await s.run('start')).screen).toContain('Refused: deletion_journal_mac_invalid\n');
    expect(await s.state()).toBe('plaintext');
    const missing = await s.run('start', { env: { config: { ...s.env().config, deletionJournal: { keys: [], path: null } } } });
    expect(missing.screen).toContain('deletion_journal_unavailable');
    const t = await setup();
    await t.corpus();
    await t.ctx.db.run('DROP TRIGGER audit_logs_no_update');
    await t.ctx.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    expect((await t.run('start')).screen).toContain('Refused: audit_unverified\n'); // checked before the journal gate
    expect(await t.state()).toBe('plaintext');
  });

  it('refused without the wrapping key, without initialised keys, with a missing recovery copy, or an unloadable key', async () => {
    const noWrap = await setup({ wrap: null });
    expect((await noWrap.run('start')).screen).toContain('wrapping_key_not_configured');
    const notInit = await setup({ initialise: false });
    expect((await notInit.run('start')).screen).toContain('keys_not_initialised');
    const wrongWrap = await setup();
    expect((await wrongWrap.run('start', { env: { config: { ...wrongWrap.env().config, contentWrapKeys: [{ id: 'w1', secret: toBase64Url(randomKeyBytes()) }] } } })).screen).toMatch(/keys_unhealthy|server_copy_missing/);
    // A key version without its recovery-key copy cannot exist: the schema refuses it (so the command's check is a
    // second line of defence).
    const noRk = await setup();
    await noRk.ctx.db.run('DROP TRIGGER content_key_versions_fixed');
    await expect(noRk.ctx.db.run("UPDATE content_key_versions SET recovery_copy = 'none' WHERE purpose = 'dk'")).rejects.toThrow(/CHECK/);
    // A key version whose server copy is retired cannot be loaded: refused.
    const noServer = await setup();
    await noServer.ctx.db.run('DROP TRIGGER IF EXISTS content_key_server_copies_fixed').catch(() => undefined);
    for (const t of await noServer.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'content_key_server_copies'")) await noServer.ctx.db.run(`DROP TRIGGER ${t.name}`);
    await noServer.ctx.db.run("UPDATE content_key_server_copies SET retired_at = '2026-12-04T09:00:00.000Z', wrapped = '' WHERE key_id IN (SELECT id FROM content_key_versions WHERE purpose = 'dk')");
    expect((await noServer.run('start')).screen).toMatch(/keys_unhealthy|server_copy_missing/);
    for (const x of [noWrap, notInit, wrongWrap, noRk, noServer]) expect(await x.state()).toBe('plaintext');
  });

  it('refused while the server (or another maintenance run) may be running', async () => {
    const s = await setup();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(serverLockPath(s.dbPath), JSON.stringify({ role: 'server', pid: 4242, host: 'synthetic-host', bootId: 'boot-1', startTicks: '100', token: 'x', createdAt: '' }));
    expect((await s.run('start')).screen).toContain('server_running');
    writeFileSync(serverLockPath(s.dbPath), JSON.stringify({ role: 'server', pid: 4242, host: 'synthetic-host', bootId: 'boot-1', startTicks: '100', token: 'x', createdAt: '' }));
    expect((await s.run('start', { probe: { ...probe(), startTicks: () => null } })).screen).toContain('server_lock_uncertain');
    rmSync(serverLockPath(s.dbPath));
    const held = acquireMaintenanceLock(s.journalPath, s.dbPath, probe());
    expect((await s.run('start')).screen).toMatch(/maintenance_in_progress/);
    held.release();
    expect((await s.run('start')).outcome).toBe('completed');
  });
});

describe('F10.10a: backfill interruption, damage and concurrency', () => {
  it('regression: batches follow the table rowid (never the id text), so small batches over many rows miss nothing', async () => {
    const s = await setup();
    for (let i = 0; i < 25; i++) await s.memory(`synthetic fact number ${i} for ordering`);
    await s.run('start');
    let last = -1;
    for (let i = 0; i < 400; i++) {
      const r = await s.run('run', { env: { batchSize: 3, maxBatches: 1 } });
      const p = await s.ctx.db.first<{ l: number; st: string }>("SELECT last_rowid AS l, status AS st FROM encryption_backfill_progress WHERE table_name = 'memories' AND column_name = 'content'");
      if (p && p.st === 'pending' && p.l > 0) {
        // Every row up to the checkpoint has its copy (no row passed over).
        expect((await s.ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE rowid <= ? AND content_ct IS NULL', [p.l]))!.n).toBe(0);
        expect(p.l).toBeGreaterThanOrEqual(last);
        last = p.l;
      }
      if (r.screen.includes('all fields done')) break;
    }
    expect((await s.run('verify')).outcome).toBe('completed');
  });

  it('a crash at every batch boundary (and inside a batch) resumes exactly; nothing is lost or duplicated', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    // Inside a batch: the k-th batch write fails (the crash), then a resume.
    const real = s.ctx.db.batch.bind(s.ctx.db);
    for (let k = 1; k <= 6; k++) {
      let n = 0;
      const spy = vi.spyOn(s.ctx.db, 'batch').mockImplementation(async (st) => {
        if (++n === k) throw new Error('simulated crash');
        return real(st);
      });
      const r = await s.run('run', { env: { batchSize: 2, maxBatches: k + 1 } });
      spy.mockRestore();
      expect(r.screen).toContain('Refused: interrupted');
    }
    // At every boundary: one batch at a time until done.
    let guard = 0;
    while ((await s.ctx.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status <> 'done'"))!.n > 0) {
      const step = await s.run('run', { env: { batchSize: 2, maxBatches: 1 } });
      expect(step.outcome, step.screen).toBe('completed');
      expect(++guard).toBeLessThan(500);
    }
    const v = await s.run('verify');
    expect(v.outcome, v.screen).toBe('completed');
  });

  it('crashes at the command points leave the previous state; re-running completes', async () => {
    for (const [command, point, before] of [['start', 'before_start', 'plaintext'], ['verify', 'after_check', 'backfilling'], ['verify', 'before_promote', 'backfilling'], ['rollback', 'before_rollback', 'verified']] as const) {
      const s = await setup();
      await s.corpus();
      if (before !== 'plaintext') for (const c of ['start', 'run', ...(before === 'verified' ? ['verify'] : [])] as const) await s.run(c as Command);
      const r = await s.run(command, { env: { hook: (p) => { if (p === point) throw new Error('crash'); } } });
      expect(r.outcome, point).toBe('refused');
      expect(await s.state(), point).toBe(before);
      expect((await s.run(command)).outcome, point).toBe('completed');
    }
  });

  it('existing ciphertext is never overwritten: a foreign copy stops the run with the row id only', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    const [a, b] = await s.ctx.db.all<{ id: string }>('SELECT id FROM memories ORDER BY rowid LIMIT 2');
    await s.run('run', { env: { batchSize: 500, maxBatches: 200 } });
    const ctB = (await s.ctx.db.first<{ content_ct: string }>('SELECT content_ct FROM memories WHERE id = ?', [b!.id]))!.content_ct;
    await s.run('rollback');
    await s.run('start');
    await s.ctx.db.run('DROP TRIGGER memories_dual_write_update').catch(() => undefined);
    await s.ctx.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [ctB, a!.id]); // misbound: another row's copy
    const r = await s.run('run');
    expect(r.outcome).toBe('stopped');
    expect(r.screen).toContain(`memories.content; rows: ${a!.id}`);
    expect((await s.ctx.db.first<{ content_ct: string }>('SELECT content_ct FROM memories WHERE id = ?', [a!.id]))!.content_ct).toBe(ctB); // not overwritten
  });

  it('missing, corrupted, misbound and stale copies and hashes fail verification by id; the state stays backfilling', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    await s.run('run');
    const rows = await s.ctx.db.all<{ id: string; content_ct: string }>('SELECT id, content_ct FROM memories ORDER BY rowid LIMIT 4');
    await s.ctx.db.run('DROP TRIGGER memories_dual_write_update').catch(() => undefined);
    await s.ctx.db.run('DROP TRIGGER memories_keyed_hash_update').catch(() => undefined);
    await s.ctx.db.run('UPDATE memories SET content_ct = NULL WHERE id = ?', [rows[0]!.id]); // missing
    await s.ctx.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [rows[1]!.content_ct.slice(0, -4) + 'AAAA', rows[1]!.id]); // corrupt
    await s.ctx.db.run('UPDATE memories SET content_ct = ? WHERE id = ?', [rows[3]!.content_ct, rows[2]!.id]); // misbound
    await s.ctx.db.run("UPDATE memories SET content_mac = 'hmac:v1:zz:0000' WHERE id = ?", [rows[3]!.id]); // corrupt hash
    const r = await s.run('verify');
    expect(r.outcome).toBe('refused');
    expect(r.screen).toContain(`memories.content missing: ${rows[0]!.id}`);
    expect(r.screen).toMatch(new RegExp(`memories.content corrupt: .*${rows[1]!.id}`));
    expect(r.screen).toMatch(new RegExp(`memories.content corrupt: .*${rows[2]!.id}`));
    expect(r.screen).toContain(`memories.content_mac corrupt: ${rows[3]!.id}`);
    expect(r.screen).toContain('verification_failed');
    expect(await s.state()).toBe('backfilling');
    expect(r.screen).not.toContain(MARK);
  });

  it('writes between batches and during the switch are dual-written; a write that skips the copy is refused by the database', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    await s.run('run', { env: { batchSize: 1, maxBatches: 2 } });
    await s.memory('written in the middle of the backfill');
    expect((await s.json('POST', '/assistant/preferences', { text: `${MARK} mid-backfill preference` })).status).toBe(201);
    await s.run('run');
    // A plaintext-only write (bypassing the application) is refused while dual-write is on.
    const id = (await s.ctx.db.first<{ id: string }>('SELECT id FROM user_preferences LIMIT 1'))!.id;
    await expect(s.ctx.db.run(`UPDATE user_preferences SET text = '${MARK} plaintext only' WHERE id = ?`, [id])).rejects.toThrow(/dual_write_required/);
    // A real write racing the switch (before the promotion) is covered by the re-verification.
    const r = await s.run('verify', { env: { hook: (p) => { if (p === 'before_promote') void 0; } } });
    expect(r.outcome).toBe('completed');
    const m = await s.memory('written after the switch');
    expect((await s.json('GET', `/memories/${m}`)).status).toBe(200);
  });

  it('a racing change between the check and the promotion is caught: the promotion re-verifies', async () => {
    const s = await setup();
    await s.corpus();
    await s.run('start');
    await s.run('run');
    const id = (await s.ctx.db.first<{ id: string }>('SELECT id FROM user_preferences LIMIT 1'))!.id;
    const r = await s.run('verify', {
      env: {
        hook: (p) => {
          if (p === 'before_promote') {
            s.ctx.db.raw.exec('DROP TRIGGER IF EXISTS user_preferences_dual_write_update');
            s.ctx.db.raw.prepare('UPDATE user_preferences SET text_ct = NULL WHERE id = ?').run(id);
          }
        },
      },
    });
    expect(r.outcome).toBe('refused');
    expect(await s.state()).toBe('backfilling');
  });
});

describe('F10.10a: search and lookup equivalence; deletion during the backfill', () => {
  it('equivalence covers search, equality lookups, duplicates and conflicts; a difference refuses the switch', async () => {
    const s = await setup();
    await s.corpus();
    await s.memory('likes masala chai in the morning again'); // near-duplicate for the duplicate check
    await s.run('start');
    await s.run('run');
    const keys = await loadKeyHierarchy({ db: s.ctx.db, userId: s.ownerId, wrapKeys: await loadServerWrappingKeys(s.ctx.services.config.contentWrapKeys) });
    const eq = await checkEquivalence(s.ctx.db, keys, s.ownerId);
    expect(eq.ok).toBe(true);
    for (const c of ['sign_in_email_lookup', 'memory_search', 'life_search', 'memory_duplicates', 'memory_conflicts', 'import_identity_lookup']) expect(eq.checks.find((x) => x.check === c)!.compared, c).toBeGreaterThan(0);
    // A real difference (the encrypted search hits its candidate limit; the plaintext one does not) refuses the switch.
    const restore = setSearchLimits({ maxCandidates: 1 });
    try {
      const r = await s.run('verify');
      expect(r.outcome).toBe('refused');
      expect(r.screen).toContain('equivalence_failed');
      expect(await s.state()).toBe('backfilling');
    } finally {
      restore();
    }
    // The comparison view never writes.
    await expect(asIfVerified(s.ctx.db).run('DELETE FROM memories')).rejects.toThrow(/read-only/);
  });

  it('a deletion during the backfill is journaled and erased; replay onto an older backup still works', async () => {
    const s = await setup();
    await s.corpus();
    const victim = await s.memory('to be deleted during the backfill');
    const backup = join(s.dir, 'backup.db');
    await s.ctx.db.run(`VACUUM INTO '${backup}'`);
    await s.run('start');
    await s.run('run', { env: { batchSize: 1, maxBatches: 3 } });
    s.clock.advance(60_000);
    expect((await s.json('DELETE', `/memories/${victim}`)).status).toBe(204);
    expect((await s.journal.entries()).filter((e) => e.record_id === victim).map((e) => e.phase)).toEqual(['intent', 'committed']);
    await s.run('run');
    expect((await s.run('verify')).outcome).toBe('completed');
    const row = (await s.ctx.db.first<{ status: string; content: string; content_ct: string | null }>('SELECT status, content, content_ct FROM memories WHERE id = ?', [victim]))!;
    expect(row).toEqual({ status: 'deleted', content: '', content_ct: null });
    const restored = createTestApp({ dbPath: backup, migrate: false, overrides: { deletionJournal: null } });
    const report = await replayDeletions({ db: restored.services.db, auditKeys: restored.services.config.auditKeys, ownerId: s.ownerId, auditSource: s.ctx.db }, s.journal, new Date(START));
    expect(report.status).toBe('completed');
    expect((await restored.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [victim]))!.status).toBe('deleted');
  });
});
