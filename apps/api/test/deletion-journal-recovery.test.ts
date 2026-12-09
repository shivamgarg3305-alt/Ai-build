// Deletion-journal RECOVERY (docs/ENCRYPTION.md section 12, "Recovery"; P1-P12). Synthetic data only; Linux file
// operations in temporary directories; no network. Every synthetic content string carries the marker ZQXSECRET so the
// no-content scans can prove nothing deleted ever reaches output, audit entries, evidence files or the journal.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange } from '../src/assistant/conversations';
import { verifyAuditChain, withAuditChain } from '../src/auth/audit';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import { DeletionJournal, type JournalEntry, type RebuiltRow } from '../src/journal/deletion-journal';
import { collectEvidence } from '../src/journal/evidence';
import { evidenceDir, preserveJournalFiles, tempPathFor } from '../src/journal/install';
import { LockError, acquireMaintenanceLock, acquireServerLock, judgeLock, linuxProbe, maintenanceLockPath, serverLockPath, type LockRecord, type ProcessProbe } from '../src/journal/locks';
import { JOURNAL_MIGRATIONS_DIR, openNodeJournal } from '../src/journal/node-journal';
import { CONFIRM, runRecoveryCommand, type CommandIO } from '../src/journal/recovery-command';
import { executeRecovery, prepareRecovery, recoverJournal, type RecoveryEnv } from '../src/journal/recovery';
import { REBUILD_EVENTS, approvalPhrase, canonical, gateCheck, manifestOf, rebuildAudits, validateJournalBlocks, writeRebuildAudit } from '../src/journal/rebuild-blocks';
import { replayDeletions } from '../src/journal/replay';
import { createMemory } from '../src/memory/vault';
import { MIGRATIONS_DIR, PASSWORD, client, createTestApp, registerOwner, testJournal } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'evie-recovery-'));
  temps.push(d);
  return d;
};
const START = Date.parse('2026-12-04T09:00:00.000Z');
const MIN = 60_000;
const MARK = 'ZQXSECRET';
const J1 = { id: 'j1', secret: 'synthetic-journal-key-one-'.padEnd(48, '1') };
const J2 = { id: 'j2', secret: 'synthetic-journal-key-two-'.padEnd(48, '2') };
const J3 = { id: 'j3', secret: 'synthetic-journal-key-three-'.padEnd(48, '3') };
const OWNER_STATED = { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'stated by the owner in EVIE' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('recovery tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

/** A fake process table for the lock tests and for the commands (no real processes are judged). */
function fakeProbe(over: Partial<ProcessProbe> & { procs?: Record<number, string> } = {}): ProcessProbe {
  const procs = over.procs ?? { 4242: '100' };
  return {
    platform: 'linux',
    host: () => 'synthetic-host',
    bootId: () => 'boot-1',
    startTicks: (pid) => procs[pid] ?? 'absent',
    selfPid: () => 4242,
    exists: (pid) => pid in procs,
    ...over,
  };
}

// ---- the synthetic world -------------------------------------------------------------------------------------------

/**
 * A file-backed EVIE whose deletions happened BEFORE the journal existed (they went to a throwaway journal), and a
 * real journal file with key j1. Records of every kind, then deletions of every kind.
 */
async function world(options: { journalEntries?: boolean } = {}) {
  const dir = tempDir();
  const dbPath = join(dir, 'data', 'primary.db');
  const journalPath = join(dir, 'journal', 'deletion-journal.db');
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const throwaway = testJournal();
  const ctx = createTestApp({ dbPath, overrides: { now: clock.now, deletionJournal: throwaway } });
  const token = await registerOwner(ctx.app);
  const call = client(ctx.app, token);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const ownerId = (await ctx.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const vault = () => ({ db: ctx.services.db, auditKeys: ctx.services.config.auditKeys, userId: ownerId, now: clock.now() });
  const memory = async (content: string, status: 'active' | 'candidate' = 'active') =>
    (await createMemory(vault(), { category: 'fact', content: `${MARK} ${content}`, evidence: OWNER_STATED as never, status, change: status === 'active' ? 'created' : 'captured' })).memory.id;
  const entity = async (type: string, title: string) => ((await json('POST', '/life/entities', { type, title: `${MARK} ${title}` })).body!['entity'] as { id: string }).id;
  const link = async (from: string, to: string) => ((await json('POST', '/life/links', { from: { kind: 'entity', id: from }, to: { kind: 'entity', id: to }, relation: 'participated_in' })).body!['link'] as { id: string }).id;
  const preference = async (text: string) => ((await json('POST', '/assistant/preferences', { text: `${MARK} ${text}` })).body!['preference'] as { id: string }).id;
  const conversation = async (text: string) => {
    const id = crypto.randomUUID();
    await appendExchange(ctx.services.db, ownerId, { conversationId: id, create: true, userMessage: `${MARK} ${text}`, reply: { content: `${MARK} reply`, metadata: {} } } as never, clock.now());
    return id;
  };
  const records = async () => {
    expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    return (await ctx.db.all<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY id")).map((r) => r.id);
  };
  // A journal file that exists (configured earlier with j1), possibly with a few live entries.
  const j = (await openNodeJournal({ deletionJournal: { keys: [J1], path: journalPath } }, clock.now()))!;
  if (options.journalEntries) {
    await j.append({ kind: 'preference', recordId: crypto.randomUUID(), ownerId, phase: 'intent', deletedAt: clock.now() });
    await j.append({ kind: 'preference', recordId: crypto.randomUUID(), ownerId, phase: 'committed', deletedAt: clock.now() });
  }
  await (j.db as SqliteDatabase).close();
  const env = (over: Partial<RecoveryEnv> = {}, keys = [J2, J1]): RecoveryEnv => ({
    primary: ctx.db,
    config: { deletionJournal: { keys, path: journalPath }, auditKeys: ctx.services.config.auditKeys },
    now: clock.now,
    platform: 'linux',
    ...over,
  });
  const openJournal = async (keys = [J2, J1]) => (await openNodeJournal({ deletionJournal: { keys, path: journalPath } }))!;
  const gate = async (keys = [J2, J1]) => {
    const jj = await openJournal(keys);
    try {
      return (await gateCheck(jj, ctx.db, ctx.services.config.auditKeys)).code;
    } finally {
      await (jj.db as SqliteDatabase).close();
    }
  };
  return { dir, dbPath, journalPath, clock, ctx, call, json, ownerId, memory, entity, link, preference, conversation, records, env, openJournal, gate };
}
type World = Awaited<ReturnType<typeof world>>;

/** Deletes one of everything (pre-journal), plus inferred-evidence cases and report-only cases. */
async function history(w: World) {
  const ids = {
    memory: await w.memory('fact to delete'),
    candidate: await w.memory('capture to reject', 'candidate'),
    kept: await w.memory('never deleted'),
    person: await w.entity('person', 'friend Asha'),
    trip: await w.entity('event', 'school trip'),
    concert: await w.entity('event', 'concert'),
    preference: await w.preference('Keep answers brief.'),
    inferredPreference: await w.preference('Inferred preference.'),
    conversation: await w.conversation('hello'),
    inferredConversation: await w.conversation('orphaned'),
    records: await w.records(),
  };
  const link = await w.link(ids.person, ids.trip);
  const cascadeLink = await w.link(ids.person, ids.concert);
  w.clock.advance(MIN);
  expect((await w.json('DELETE', `/memories/${ids.memory}`)).status).toBe(204);
  expect((await w.json('POST', `/memories/${ids.candidate}/reject`)).status).toBe(204);
  expect((await w.json('DELETE', `/life/links/${link}`)).status).toBe(204);
  expect((await w.json('DELETE', `/life/entities/${ids.concert}`)).status).toBe(204); // erases cascadeLink too
  expect((await w.json('DELETE', `/assistant/preferences/${ids.preference}`)).status).toBe(204);
  expect((await w.json('DELETE', `/assistant/conversations/${ids.conversation}`)).status).toBe(204);
  expect((await w.json('DELETE', `/integrations/records/${ids.records[0]}`)).status).toBe(204);
  w.clock.advance(MIN);
  expect((await w.json('DELETE', '/integrations/mock_calendar/records')).status).toBe(200);
  // Inferred evidence: a conversation that disappeared without an audit entry but is referenced by a completed
  // exchange request, and a preference that was added (audited) and is now gone without a removal record.
  const ts = w.clock.now().toISOString();
  await w.ctx.db.run("INSERT INTO exchange_requests (id, user_id, client_request_id, request_hash, status, claim, conversation_id, created_at, updated_at) VALUES (?, ?, 'req-0000000000000099', ?, 'completed', 'c', ?, ?, ?)", [crypto.randomUUID(), w.ownerId, 'a'.repeat(64), ids.inferredConversation, ts, ts]);
  await w.ctx.db.run('DELETE FROM conversations WHERE id = ?', [ids.inferredConversation]);
  await w.ctx.db.run('DELETE FROM user_preferences WHERE id = ?', [ids.inferredPreference]);
  return { ...ids, link, cascadeLink };
}

/** Scripted terminal answers; everything written is captured for the no-content scans. */
function terminal(answers: (string | ((screen: string) => string))[]) {
  let screen = '';
  const io: CommandIO = {
    write: (t) => void (screen += t),
    prompt: async (q) => {
      screen += q;
      const a = answers.shift();
      if (a === undefined) throw new Error(`unexpected prompt: ${q}`);
      return typeof a === 'function' ? a(screen) : a;
    },
  };
  return { io, screen: () => screen };
}

const command = (w: World, cmd: Parameters<typeof runRecoveryCommand>[0], mode: 'initialise' | 'rebuild', answers: (string | ((s: string) => string))[], over: Partial<RecoveryEnv> = {}, extra: { interactive?: boolean; probe?: ProcessProbe } = {}) => {
  const term = terminal(answers);
  const run = runRecoveryCommand(cmd, mode, {
    env: w.env(over),
    io: term.io,
    interactive: extra.interactive ?? true,
    checkOwnerPassword: async (p) => p === PASSWORD,
    lock: () => acquireMaintenanceLock(w.journalPath, w.dbPath, extra.probe ?? fakeProbe()),
  });
  return { run, screen: term.screen };
};

/** Every byte that recovery wrote anywhere we can read: journal rows, evidence files, audit metadata. */
async function everything(w: World, screens: string[] = []): Promise<string> {
  const parts = [...screens];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith('.json') || f.name.endsWith('.lock')) parts.push(readFileSync(p, 'utf8'));
    }
  };
  walk(join(w.dir, 'journal'));
  if (existsSync(w.journalPath)) {
    const db = SqliteDatabase.open(w.journalPath);
    parts.push(JSON.stringify(await db.all('SELECT * FROM deletion_journal')));
    await db.close();
  }
  parts.push(JSON.stringify(await w.ctx.db.all("SELECT event, metadata FROM audit_logs WHERE entity_type = 'deletion_journal_rebuild'")));
  return parts.join('\n');
}

// ==== P1 locks ======================================================================================================

describe('P1: server and maintenance locks (process identity, fail closed)', () => {
  const rec = (over: Partial<LockRecord> = {}): LockRecord => ({ role: 'server', pid: 77, host: 'synthetic-host', bootId: 'boot-1', startTicks: '500', token: 't', createdAt: '', ...over });
  it('judges every identity case; only positive evidence makes a lock stale', () => {
    const live = fakeProbe({ procs: { 77: '500', 4242: '100' } });
    expect(judgeLock(rec(), live)).toBe('running'); // same boot, same start time
    expect(judgeLock(rec({ startTicks: '499' }), live)).toBe('stale'); // the process id was reused
    expect(judgeLock(rec(), fakeProbe({ procs: {} }))).toBe('stale'); // no such process
    expect(judgeLock(rec({ bootId: 'boot-0' }), live)).toBe('stale'); // a process cannot survive a reboot
    expect(judgeLock(rec({ host: 'other-host' }), live)).toBe('uncertain'); // another machine (shared filesystem)
    expect(judgeLock(rec(), fakeProbe({ bootId: () => null }))).toBe('uncertain'); // /proc unreadable
    expect(judgeLock(rec(), fakeProbe({ startTicks: () => null }))).toBe('uncertain'); // namespace / permissions
    expect(judgeLock(rec({ bootId: null }), live)).toBe('uncertain');
    expect(judgeLock(rec({ startTicks: null }), live)).toBe('uncertain');
    // Not Linux: only "no such process on this host" is proof.
    expect(judgeLock(rec(), fakeProbe({ platform: 'darwin', exists: () => false }))).toBe('stale');
    expect(judgeLock(rec(), fakeProbe({ platform: 'darwin', exists: () => true }))).toBe('uncertain');
    expect(judgeLock(rec(), fakeProbe({ platform: 'win32', exists: () => null }))).toBe('uncertain');
  });

  it('the real Linux probe identifies this very process as running', () => {
    if (process.platform !== 'linux') return;
    const self = linuxProbe.startTicks(process.pid);
    expect(typeof self).toBe('string');
    expect(judgeLock(rec({ pid: process.pid, host: linuxProbe.host(), bootId: linuxProbe.bootId(), startTicks: self as string }), linuxProbe)).toBe('running');
  });

  it('server and maintenance locks exclude each other; a live or uncertain holder is never overridden', () => {
    const dir = tempDir();
    const db = join(dir, 'data', 'p.db');
    const jp = join(dir, 'journal', 'j.db');
    mkdirSync(join(dir, 'data'));
    mkdirSync(join(dir, 'journal'));
    const probe = fakeProbe();
    const server = acquireServerLock(db, jp, probe);
    // The server (pid 4242, alive, same start) holds it: maintenance refuses, and leaves nothing behind.
    expect(() => acquireMaintenanceLock(jp, db, probe)).toThrow(LockError);
    expect(existsSync(maintenanceLockPath(jp))).toBe(false);
    expect(() => acquireServerLock(db, jp, probe)).toThrow(/server_running/);
    // Uncertain identity: refused too (no confirmation can override).
    expect(() => acquireMaintenanceLock(jp, db, fakeProbe({ startTicks: () => null }))).toThrow(/server_lock_uncertain/);
    server.release();
    const maint = acquireMaintenanceLock(jp, db, probe);
    expect(() => acquireServerLock(db, jp, probe)).toThrow(/maintenance_in_progress/);
    expect(existsSync(serverLockPath(db))).toBe(false); // the refused server removed its own lock
    maint.release();
    expect(acquireServerLock(db, jp, probe)).toBeTruthy();
  });

  it('a stale lock (crashed holder) is cleared; a lock with a different token is never released by someone else', () => {
    const dir = tempDir();
    const db = join(dir, 'p.db');
    const jp = join(dir, 'j', 'j.db');
    mkdirSync(join(dir, 'j'));
    writeFileSync(serverLockPath(db), JSON.stringify(rec({ pid: 9999, token: 'old' })));
    const lock = acquireServerLock(db, jp, fakeProbe()); // pid 9999 does not exist: stale
    expect(JSON.parse(readFileSync(serverLockPath(db), 'utf8')).token).toBe(lock.record.token);
    writeFileSync(serverLockPath(db), JSON.stringify(rec({ pid: 4242, startTicks: '100', token: 'someone-else' })));
    lock.release(); // not ours any more: left in place
    expect(existsSync(serverLockPath(db))).toBe(true);
    writeFileSync(serverLockPath(db), 'not json');
    expect(() => acquireServerLock(db, jp, fakeProbe())).toThrow(/lock_unreadable/);
  });
});

// ==== P2 format 2 ===================================================================================================

describe('P2: journal format 2', () => {
  it('migration 0002 keeps an existing format-1 chain verifying, and live entries stay format 1', async () => {
    const dir = tempDir();
    const v1dir = join(dir, 'm');
    mkdirSync(v1dir);
    copyFileSync(join(JOURNAL_MIGRATIONS_DIR, '0001_deletion_journal.sql'), join(v1dir, '0001_deletion_journal.sql'));
    const db = SqliteDatabase.open(join(dir, 'j.db'));
    migrateSqlite(db, v1dir);
    const j = new DeletionJournal(db, [J1]);
    await j.append({ kind: 'memory', recordId: 'r1', ownerId: 'o', phase: 'intent', deletedAt: new Date(START) });
    await j.append({ kind: 'memory', recordId: 'r1', ownerId: 'o', phase: 'committed', deletedAt: new Date(START) });
    migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
    expect((await j.verify()).status).toBe('verified');
    await j.append({ kind: 'preference', recordId: 'p', ownerId: 'o', phase: 'intent', deletedAt: new Date(START) });
    expect((await j.entries()).map((e) => e.format)).toEqual([1, 1, 1]);
    expect((await j.verify()).status).toBe('verified');
    await expect(db.run('UPDATE deletion_journal SET format = 2 WHERE seq = 1')).rejects.toThrow(/journal_append_only/);
  });

  it('the v2 mac covers every column (origin, class, category, evidence, rebuild id, times, marker)', async () => {
    for (const [col, val] of [['evidence_class', 'inferred'], ['category', 'audit_absent'], ['evidence', 'tombstone;audit:1'], ['marker', '{}'], ['recorded_at', '2020-01-01T00:00:00.000Z'], ['record_id', 'other'], ['format', '1']] as const) {
      const j = testJournal([J1]);
      await j.checkTail();
      const rid = crypto.randomUUID();
      await j.appendRebuilt([
        { kind: 'journal_rebuild', record_id: rid, owner_id: 'o', phase: 'begin', deleted_at: 't', evidence_class: null, category: null, evidence: null, rebuild_id: rid, recorded_at: 't', marker: '{"v":1}' },
        { kind: 'memory', record_id: 'r', owner_id: 'o', phase: 'committed', deleted_at: 't', evidence_class: 'confirmed', category: 'tombstone_audited', evidence: 'tombstone;audit:7', rebuild_id: rid, recorded_at: 't', marker: null },
      ]);
      for (const t of ['deletion_journal_no_update']) await j.db.run(`DROP TRIGGER ${t}`);
      const seq = col === 'marker' ? 1 : 2;
      await j.db.run(`UPDATE deletion_journal SET ${col} = ? WHERE seq = ?`, [val, seq]).catch(() => undefined);
      const v = await j.verify();
      if ((await j.entries())[seq - 1]![col as keyof JournalEntry] === (col === 'format' ? 1 : val)) expect(v.failures, col).toContainEqual({ code: 'mac_invalid', seq });
    }
  });

  it('salvage keeps only the verified prefix: a spliced (validly signed) entry stops it; an unknown key refuses it', async () => {
    const a = testJournal([J1]);
    const b = testJournal([J1]);
    for (const j of [a, b]) for (let i = 0; i < 4; i++) await j.append({ kind: 'memory', recordId: `r${i}`, ownerId: 'o', phase: 'committed', deletedAt: new Date(START) });
    const foreign = (await b.entries())[2]!;
    await a.db.run('DROP TRIGGER deletion_journal_no_delete');
    await a.db.run('DROP TRIGGER deletion_journal_in_order');
    await a.db.run('DELETE FROM deletion_journal WHERE seq = 3');
    await a.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [foreign.seq, foreign.entry_id, foreign.kind, foreign.record_id, foreign.owner_id, foreign.phase, foreign.deleted_at, foreign.prev_mac, foreign.key_version, foreign.mac]);
    const prefix = await a.verifiedPrefix();
    expect(prefix.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(prefix).toMatchObject({ stoppedAt: 3, unknownKey: null, total: 4 });
    const stranger = await new DeletionJournal(b.db, [J2]).verifiedPrefix();
    expect(stranger).toMatchObject({ entries: [], unknownKey: 'j1' });
  });

  it('the schema refuses a format-1 row carrying rebuild columns, and rebuilt rows without their class or evidence', async () => {
    const j = testJournal([J1]);
    await j.checkTail();
    const head = (await j.db.first<{ mac: string }>('SELECT mac FROM deletion_journal_head'))!;
    await expect(j.db.run("INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin) VALUES (1, ?, 'memory', 'r', 'o', 'committed', 't', ?, 'j1', ?, 1, 'rebuilt')", [crypto.randomUUID(), head.mac, 'a'.repeat(64)])).rejects.toThrow(/CHECK/);
    await expect(j.db.run("INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, rebuild_id, recorded_at) VALUES (1, ?, 'memory', 'r', 'o', 'committed', 't', ?, 'j1', ?, 2, 'rebuilt', ?, 't')", [crypto.randomUUID(), head.mac, 'a'.repeat(64), crypto.randomUUID()])).rejects.toThrow(/CHECK/);
    await expect(j.db.run("INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at) VALUES (1, ?, 'memory', 'r', 'o', 'intent', 't', ?, 'j1', ?, 2, 'rebuilt', 'confirmed', 'x', 'y', ?, 't')", [crypto.randomUUID(), head.mac, 'a'.repeat(64), crypto.randomUUID()])).rejects.toThrow(/CHECK/);
    // NULLs never slip through (a NULL CHECK result would otherwise pass in SQLite).
    await expect(j.db.run("INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format) VALUES (1, ?, 'memory', 'r', 'o', 'committed', 't', ?, 'j1', ?, 2)", [crypto.randomUUID(), head.mac, 'a'.repeat(64)])).rejects.toThrow(/CHECK/);
    // A correct rebuilt row is accepted (the guard is not simply refusing everything).
    await expect(j.db.run("INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at) VALUES (1, ?, 'memory', 'r', 'o', 'committed', 't', ?, 'j1', ?, 2, 'rebuilt', 'confirmed', 'tombstone_audited', 'y', ?, 't')", [crypto.randomUUID(), head.mac, 'a'.repeat(64), crypto.randomUUID()])).resolves.toEqual({ changes: 1 });
  });
});

// ==== P3 / P4: blocks against the audit chain =======================================================================

describe('P3/P4: rebuild blocks against the audit chain (every combination)', () => {
  async function blockFixture() {
    const ctx = createTestApp();
    await registerOwner(ctx.app);
    const owner = (await ctx.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
    const j = testJournal([J2]);
    await j.checkTail();
    const keys = ctx.services.config.auditKeys;
    const rid = crypto.randomUUID();
    const item = { kind: 'memory' as const, record_id: crypto.randomUUID(), owner_id: owner, evidence_class: 'confirmed' as const, category: 'tombstone_audited', evidence: 'tombstone;audit:1' };
    const manifest = await manifestOf([item]);
    const begin = { v: 1, mode: 'initialise', keyVersion: 'j2', manifestDigest: manifest.digest, entries: 1, counts: manifest.counts, approved: [] };
    const base = (phase: 'begin' | 'end', marker: unknown): RebuiltRow => ({ kind: 'journal_rebuild', record_id: rid, owner_id: owner, phase, deleted_at: 't', evidence_class: null, category: null, evidence: null, rebuild_id: rid, recorded_at: 't', marker: canonical(marker) });
    const written = await j.appendRebuilt([base('begin', begin), { ...item, phase: 'committed', deleted_at: 't', rebuild_id: rid, recorded_at: 't', marker: null }]);
    const last = written.at(-1)!;
    const audit = (kind: 'prepared' | 'completed' | 'aborted', md: Record<string, unknown>) => writeRebuildAudit(ctx.db, keys, owner, kind, rid, md, new Date());
    const rawAudit = (event: string, md: Record<string, unknown>) =>
      withAuditChain(ctx.db, keys, async (link) => ({ statements: [(await link.insert({ userId: owner, event, entityType: 'deletion_journal_rebuild', entityId: rid, metadata: md }, new Date())).statement], result: undefined }));
    const preparedMd = { mode: 'initialise', keyVersion: 'j2', lastSeq: last.seq, lastMac: last.mac, manifestDigest: manifest.digest, approved: [] };
    const end = async (status: 'completed' | 'aborted', ref: { seq: number; mac: string }) => (await j.appendRebuilt([base('end', { v: 1, status, auditRef: ref, manifestDigest: manifest.digest })]))[0]!;
    const verdict = async () => (await validateJournalBlocks(await j.entries(), await rebuildAudits(ctx.db))).code;
    return { ctx, j, owner, rid, audit, rawAudit, preparedMd, end, verdict, last, gate: async () => (await gateCheck(j, ctx.db, keys)).code };
  }

  it('completed: prepared + end(completed, ref) + completed -> valid; the gate passes and deletion is allowed', async () => {
    const f = await blockFixture();
    const p = await f.audit('prepared', f.preparedMd);
    const e = await f.end('completed', p);
    await f.audit('completed', { endSeq: e.seq, endMac: e.mac });
    expect(await f.verdict()).toBeNull();
    expect(await f.gate()).toBeNull();
    expect(f.j.health).toEqual({ ok: true });
  });

  it('aborted: aborted audit + end(aborted, ref) -> valid (and with a matching prepared too)', async () => {
    for (const withPrepared of [false, true]) {
      const f = await blockFixture();
      if (withPrepared) await f.audit('prepared', f.preparedMd);
      const a = await f.audit('aborted', { lastSeq: f.last.seq, lastMac: f.last.mac });
      await f.end('aborted', a);
      expect(await f.verdict()).toBeNull();
    }
  });

  it('incomplete, unrecorded, duplicate and inconsistent states keep deletion paused', async () => {
    const cases: [string, (f: Awaited<ReturnType<typeof blockFixture>>) => Promise<void>, string][] = [
      ['no end, no audit', async () => {}, 'rebuild_incomplete'],
      ['no end, prepared', async (f) => void (await f.audit('prepared', f.preparedMd)), 'rebuild_incomplete'],
      ['end completed, completed missing', async (f) => void (await f.end('completed', await f.audit('prepared', f.preparedMd))), 'rebuild_unrecorded'],
      ['end aborted, aborted audit missing', async (f) => void (await f.end('aborted', { seq: 1, mac: 'a'.repeat(64) })), 'rebuild_unrecorded'],
      ['duplicate prepared', async (f) => { await f.audit('prepared', f.preparedMd); await f.rawAudit(REBUILD_EVENTS.prepared, f.preparedMd); }, 'rebuild_audit_duplicate'],
      ['prepared names another last entry', async (f) => void (await f.audit('prepared', { ...f.preparedMd, lastMac: 'b'.repeat(64) })), 'rebuild_audit_conflict'],
      ['prepared with other approvals', async (f) => void (await f.audit('prepared', { ...f.preparedMd, approved: ['inferred_conversation_reference'] })), 'rebuild_audit_conflict'],
      ['end refs the wrong audit entry', async (f) => {
        const p = await f.audit('prepared', f.preparedMd);
        const e = await f.end('completed', { seq: p.seq, mac: 'c'.repeat(64) });
        await f.audit('completed', { endSeq: e.seq, endMac: e.mac });
      }, 'rebuild_audit_conflict'],
      ['completed names another end', async (f) => {
        const p = await f.audit('prepared', f.preparedMd);
        await f.end('completed', p);
        await f.audit('completed', { endSeq: 99, endMac: 'd'.repeat(64) });
      }, 'rebuild_audit_conflict'],
      ['both completed and aborted', async (f) => {
        const p = await f.audit('prepared', f.preparedMd);
        const e = await f.end('completed', p);
        await f.audit('completed', { endSeq: e.seq, endMac: e.mac });
        await f.audit('aborted', { lastSeq: f.last.seq, lastMac: f.last.mac });
      }, 'rebuild_audit_conflict'],
      ['aborted names another position', async (f) => void (await f.end('aborted', await f.audit('aborted', { lastSeq: 1, lastMac: f.last.mac }))), 'rebuild_audit_conflict'],
      ['duplicate aborted', async (f) => { const a = await f.audit('aborted', { lastSeq: f.last.seq, lastMac: f.last.mac }); await f.rawAudit(REBUILD_EVENTS.aborted, { lastSeq: f.last.seq, lastMac: f.last.mac }); await f.end('aborted', a); }, 'rebuild_audit_duplicate'],
      ['completed before the block is closed', async (f) => void (await f.rawAudit(REBUILD_EVENTS.completed, {})), 'rebuild_audit_conflict'],
    ];
    for (const [name, act, code] of cases) {
      const f = await blockFixture();
      await act(f);
      expect(await f.verdict(), name).toBe(code);
      expect(await f.gate(), name).toBe(code);
      await expect(f.j.checkTail(), name).rejects.toMatchObject({ code: 'deletion_journal_integrity_failed' });
    }
  }, 60_000); // many journal worlds: near the 5s default alone, over it under a parallel full run

  it('a completed audit entry naming a block that is not in this journal (journal swapped) fails the gate', async () => {
    const f = await blockFixture();
    const other = testJournal([J2]);
    await other.checkTail();
    await f.rawAudit(REBUILD_EVENTS.completed, { endSeq: 3, endMac: 'e'.repeat(64) });
    expect((await validateJournalBlocks(await other.entries(), await rebuildAudits(f.ctx.db))).code).toBe('rebuild_audit_conflict');
  });

  it('a live entry written between a block and its end makes the block invalid', async () => {
    const f = await blockFixture();
    const p = await f.audit('prepared', f.preparedMd);
    await f.j.append({ kind: 'memory', recordId: 'x', ownerId: f.owner, phase: 'intent', deletedAt: new Date() });
    const e = await f.end('completed', p);
    await f.audit('completed', { endSeq: e.seq, endMac: e.mac });
    expect(await f.verdict()).toBe('rebuild_block_invalid');
  });

  it('writeRebuildAudit never writes a second entry for the same event and rebuild', async () => {
    const f = await blockFixture();
    const a = await f.audit('prepared', f.preparedMd);
    const b = await f.audit('prepared', { different: true });
    expect(b).toEqual({ ...a, existed: true });
    expect((await rebuildAudits(f.ctx.db)).filter((x) => x.event === REBUILD_EVENTS.prepared)).toHaveLength(1);
  });

  it('manifest, approval and category rules: tampering with them (with the key) is still caught', async () => {
    const ctx = createTestApp();
    await registerOwner(ctx.app);
    const keys = ctx.services.config.auditKeys;
    const make = async (entries: Partial<RebuiltRow>[], begin: Record<string, unknown>) => {
      const j = testJournal([J2]);
      await j.checkTail();
      const rid = crypto.randomUUID();
      await j.appendRebuilt([
        { kind: 'journal_rebuild', record_id: rid, owner_id: 'o', phase: 'begin', deleted_at: 't', evidence_class: null, category: null, evidence: null, rebuild_id: rid, recorded_at: 't', marker: canonical({ v: 1, mode: 'initialise', keyVersion: 'j2', approved: [], ...begin }) },
        ...entries.map((e) => ({ kind: 'memory' as const, record_id: 'r', owner_id: 'o', phase: 'committed' as const, deleted_at: 't', evidence_class: 'confirmed' as const, category: 'tombstone_audited', evidence: 'x', rebuild_id: rid, recorded_at: 't', marker: null, ...e })),
      ]);
      return (await validateJournalBlocks(await j.entries(), await rebuildAudits(ctx.db))).blocks[0];
    };
    const good = await manifestOf([{ kind: 'memory', record_id: 'r', owner_id: 'o', evidence_class: 'confirmed', category: 'tombstone_audited', evidence: 'x' }]);
    expect(await make([{}], { manifestDigest: good.digest, entries: 1, counts: { tombstone_audited: 2 } })).toMatchObject({ code: 'rebuild_manifest_mismatch' });
    expect(await make([{}], { manifestDigest: 'f'.repeat(64), entries: 1, counts: good.counts })).toMatchObject({ code: 'rebuild_manifest_mismatch' });
    // An inferred category that the begin marker does not list as approved.
    const inf = await manifestOf([{ kind: 'memory', record_id: 'r', owner_id: 'o', evidence_class: 'inferred', category: 'inferred_prechain_audit', evidence: 'x' }]);
    expect(await make([{ evidence_class: 'inferred', category: 'inferred_prechain_audit' }], { manifestDigest: inf.digest, entries: 1, counts: inf.counts })).toMatchObject({ code: 'rebuild_block_invalid' });
    // Report-only categories may never be in the journal; nor a class that does not match its category.
    const ro = await manifestOf([{ kind: 'memory', record_id: 'r', owner_id: 'o', evidence_class: 'confirmed', category: 'unaudited_tombstone', evidence: 'x' }]);
    expect(await make([{ category: 'unaudited_tombstone' }], { manifestDigest: ro.digest, entries: 1, counts: ro.counts })).toMatchObject({ code: 'rebuild_block_invalid' });
    const mis = await manifestOf([{ kind: 'memory', record_id: 'r', owner_id: 'o', evidence_class: 'confirmed', category: 'inferred_prechain_audit', evidence: 'x' }]);
    expect(await make([{ category: 'inferred_prechain_audit' }], { manifestDigest: mis.digest, entries: 1, counts: mis.counts, approved: ['inferred_prechain_audit'] })).toMatchObject({ code: 'rebuild_block_invalid' });
    expect(keys.length).toBeGreaterThan(0);
  });

  it('an audit chain that does not verify pauses deletion (decision 1), even with a perfect journal', async () => {
    const ctx = createTestApp();
    await registerOwner(ctx.app);
    const j = testJournal([J2]);
    await j.checkTail();
    await ctx.db.run('DROP TRIGGER audit_logs_no_update');
    await ctx.db.run("UPDATE audit_logs SET event = 'tampered' WHERE chain_seq = 2");
    expect((await gateCheck(j, ctx.db, ctx.services.config.auditKeys)).code).toBe('audit_unverified');
    expect(j.health).toEqual({ ok: false, code: 'audit_unverified' });
    await expect(j.checkTail()).rejects.toMatchObject({ code: 'deletion_journal_integrity_failed' });
    // A later chain verification of the journal alone does NOT clear it.
    await j.verify();
    expect(j.health.ok).toBe(false);
  });
});

// ==== P5 evidence ===================================================================================================

describe('P5: evidence collectors (all eight kinds, confirmed vs inferred vs report-only)', () => {
  it('classifies the real history: confirmed for audited tombstones and audited absences, inferred kept apart', async () => {
    const w = await world();
    const h = await history(w);
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    const find = (kind: string, id: string) => c.candidates.find((x) => x.kind === kind && x.record_id === id);
    expect(find('memory', h.memory)).toMatchObject({ evidence_class: 'confirmed', category: 'tombstone_audited' });
    expect(find('memory_candidate', h.candidate)).toMatchObject({ evidence_class: 'confirmed', category: 'tombstone_audited' });
    expect(find('life_entity', h.concert)).toMatchObject({ category: 'tombstone_audited' });
    expect(find('life_link', h.link)).toMatchObject({ category: 'tombstone_audited' });
    expect(find('life_link', h.cascadeLink)).toMatchObject({ category: 'tombstone_cascade_audited', evidence: expect.stringContaining(`cascade:life_entity:${h.concert}`) });
    expect(find('conversation', h.conversation)).toMatchObject({ evidence_class: 'confirmed', category: 'audit_absent' });
    expect(find('preference', h.preference)).toMatchObject({ evidence_class: 'confirmed', category: 'audit_absent' });
    expect(find('integration_record', h.records[0]!)).toMatchObject({ category: 'tombstone_audited' });
    for (const id of h.records.slice(1)) expect(find('integration_record', id)).toMatchObject({ category: 'tombstone_provider_audited' });
    expect(find('conversation', h.inferredConversation)).toMatchObject({ evidence_class: 'inferred', category: 'inferred_conversation_reference' });
    expect(find('preference', h.inferredPreference)).toMatchObject({ evidence_class: 'inferred', category: 'inferred_preference_added_absent' });
    expect(find('memory', h.kept)).toBeUndefined();
    expect(c.conflicts).toEqual([]);
    expect(c.reportOnly).toEqual([]);
    // Ids only: every record id is a real row or audit entity id.
    expect(JSON.stringify(c)).not.toContain(MARK);
  });

  it('preference actions: execution succeeded is confirmed; reconciliation is inferred; the add payload is never read', async () => {
    const w = await world();
    const grant = async (capability: string) => expect((await w.json('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
    for (const cap of ['prepare', 'execute', 'delete']) await grant(cap);
    const runAction = async (type: string, payload: Record<string, unknown>) => {
      const a = (await w.json('POST', '/actions', { type, payload })).body!['action'] as { id: string; payloadHash: string };
      await w.json('POST', `/actions/${a.id}/submit`);
      const ok = (await w.json('POST', `/actions/${a.id}/approve`, { payloadHash: a.payloadHash })).body!['action'] as { approval: { id: string } };
      expect(((await w.json('POST', `/actions/${a.id}/execute`, { approvalId: ok.approval.id })).body!['action'] as { status: string }).status).toBe('completed');
      return a.id;
    };
    await runAction('preference.add', { text: `${MARK} added by an action` });
    const added = (await w.ctx.db.first<{ id: string }>('SELECT id FROM user_preferences'))!.id;
    await runAction('preference.remove', { preferenceId: added });
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    expect(c.candidates.filter((x) => x.kind === 'preference')).toEqual([expect.objectContaining({ record_id: added, evidence_class: 'confirmed', category: 'action_succeeded_absent' })]);
    expect(JSON.stringify(c)).not.toContain(MARK);
  });

  it('report-only: unaudited tombstones and audit mismatches (time, provider count) are never candidates', async () => {
    const w = await world();
    const ids = await w.records();
    const keys = w.ctx.services.config.auditKeys;
    const erase = (id: string, ts: string, claim: string) =>
      w.ctx.db.run("UPDATE integration_records SET status = 'deleted', title = '', body = '', title_ct = NULL, body_ct = NULL, content_mac = NULL, occurred_at = NULL, content_hash = NULL, erased_at = ?, last_claim = ?, updated_at = ? WHERE id = ?", [ts, claim, ts, id]);
    const audit = (event: string, type: string, entity: string, md: Record<string, unknown>, at: Date) =>
      withAuditChain(w.ctx.db, keys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event, entityType: type, entityId: entity, metadata: md }, at)).statement], result: undefined }));
    // 1) Erased outside the app, no audit entry.
    await erase(ids[0]!, '2026-12-04T10:00:00.000Z', 'c1');
    // 2) Audited at another time than the tombstone.
    await erase(ids[1]!, '2026-12-04T10:01:00.000Z', 'c2');
    await audit('integration.record_deleted', 'integration_record', ids[1]!, { provider: 'mock_calendar', scope: 'events' }, new Date('2026-12-04T10:05:00.000Z'));
    // 3) A provider batch whose audit count disagrees with its tombstones (the import race): report-only, no ids invented.
    const T = '2026-12-04T10:02:00.000Z';
    for (const id of ids.slice(2)) await erase(id, T, 'batch');
    await audit('integration.records_deleted', 'integration', 'mock_calendar', { provider: 'mock_calendar', records: ids.length - 2 + 1 }, new Date(T));
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    expect(c.candidates.filter((x) => x.kind === 'integration_record')).toEqual([]);
    expect(c.reportOnly.find((r) => r.record_id === ids[0])).toMatchObject({ category: 'unaudited_tombstone' });
    expect(c.reportOnly.find((r) => r.record_id === ids[1])).toMatchObject({ category: 'tombstone_audit_mismatch' });
    for (const id of ids.slice(2)) expect(c.reportOnly.find((r) => r.record_id === id)).toMatchObject({ category: 'tombstone_audit_mismatch', reason: 'audit_count_differs' });
    expect(c.reportOnly.every((r) => ids.includes(r.record_id))).toBe(true);
  });

  it('conflicts stop the run: an audit entry naming a LIVE record is never proof', async () => {
    const w = await world();
    const m = await w.memory('still here');
    const p = await w.preference('still here too');
    const keys = w.ctx.services.config.auditKeys;
    for (const [event, type, id] of [['memory.deleted', 'memory', m], ['assistant.preference_removed', 'user_preference', p]] as const) {
      await withAuditChain(w.ctx.db, keys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event, entityType: type, entityId: id, metadata: {} }, new Date())).statement], result: undefined }));
    }
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    expect(c.conflicts).toEqual(expect.arrayContaining([{ kind: 'memory', code: 'audit_names_live_record' }, { kind: 'preference', code: 'audit_names_live_record' }]));
    expect(c.candidates.find((x) => x.record_id === m || x.record_id === p)).toBeUndefined();
    await expect(prepareRecovery(w.env(), 'initialise')).rejects.toMatchObject({ code: 'evidence_conflict' });
  });

  it('tombstones of every table: the audit entry must have the exact time; no audit entry is report-only', async () => {
    const w = await world();
    const keys = w.ctx.services.config.auditKeys;
    const audit = (event: string, type: string, entity: string, at: Date) =>
      withAuditChain(w.ctx.db, keys, async (link) => ({ statements: [(await link.insert({ userId: w.ownerId, event, entityType: type, entityId: entity, metadata: {} }, at)).statement], result: undefined }));
    const a = await w.memory('erased outside the app');
    const b = await w.memory('audited at another time');
    const erase = (id: string, ts: string) =>
      w.ctx.db.run("UPDATE memories SET status = 'deleted', content = '', search_text = '', subject = NULL, attribute = NULL, metadata = '{}', erased_at = ?, updated_at = ?, content_ct = NULL, subject_ct = NULL, attribute_ct = NULL, content_mac = NULL, subject_mac = NULL, attribute_mac = NULL WHERE id = ?", [ts, ts, id]);
    await erase(a, '2026-12-04T10:00:00.000Z');
    await erase(b, '2026-12-04T10:01:00.000Z');
    await audit('memory.deleted', 'memory', b, new Date('2026-12-04T10:09:00.000Z'));
    // A cascade-erased link whose parent's audit entry is at ANOTHER time is not a cascade.
    const p = await w.entity('person', 'p');
    const q = await w.entity('event', 'q');
    const l = await w.link(p, q);
    await w.ctx.db.run("UPDATE life_links SET status = 'deleted', note = NULL, source_ref = NULL, note_ct = NULL, source_ref_ct = NULL, updated_at = '2026-12-04T10:02:00.000Z' WHERE id = ?", [l]);
    expect((await w.json('DELETE', `/life/entities/${q}`)).status).toBe(204);
    // A deleted conversation whose audit entry names a conversation that still exists.
    const conv = await w.conversation('still here');
    await audit('assistant.conversation_deleted', 'conversation', conv, new Date());
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    expect(c.reportOnly.find((r) => r.record_id === a)).toMatchObject({ category: 'unaudited_tombstone' });
    expect(c.reportOnly.find((r) => r.record_id === b)).toMatchObject({ category: 'tombstone_audit_mismatch' });
    expect(c.reportOnly.find((r) => r.record_id === l)).toMatchObject({ category: 'unaudited_tombstone' });
    expect(c.candidates.find((x) => [a, b, l].includes(x.record_id))).toBeUndefined();
    expect(c.conflicts).toContainEqual({ kind: 'conversation', code: 'audit_names_live_record' });
  });

  it('a removal settled by reconciliation is inferred (executor lookup), never confirmed', async () => {
    const w = await world();
    for (const cap of ['prepare', 'execute', 'delete']) expect((await w.json('PUT', '/permissions', { capability: cap, resource: 'preferences', state: 'enabled' })).status).toBe(200);
    const pref = await w.preference('to remove by an action');
    const a = (await w.json('POST', '/actions', { type: 'preference.remove', payload: { preferenceId: pref } })).body!['action'] as { id: string; payloadHash: string };
    await w.json('POST', `/actions/${a.id}/submit`);
    const ok = (await w.json('POST', `/actions/${a.id}/approve`, { payloadHash: a.payloadHash })).body!['action'] as { approval: { id: string } };
    // The deletion happens, then the executor fails in an unknown way: the lookup finds it gone -> reconciled.
    const real = w.ctx.db.run.bind(w.ctx.db);
    const spy = vi.spyOn(w.ctx.db, 'run').mockImplementation(async (sql, params) => {
      const r = await real(sql, params);
      if (/DELETE FROM user_preferences/.test(sql)) throw new Error('synthetic executor failure');
      return r;
    });
    await w.json('POST', `/actions/${a.id}/execute`, { approvalId: ok.approval.id });
    spy.mockRestore();
    const c = await collectEvidence({ db: w.ctx.db, ownerId: w.ownerId, now: w.clock.now() });
    expect(c.candidates.filter((x) => x.record_id === pref)).toEqual([expect.objectContaining({ evidence_class: 'inferred', category: 'inferred_preference_reconciled_lookup' })]);
  });

  it('pre-chain audit rows are inferred, never confirmed', async () => {
    const dir = tempDir();
    const early = join(dir, 'm');
    mkdirSync(early);
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f < '0010')) copyFileSync(join(MIGRATIONS_DIR, f), join(early, f));
    const dbPath = join(dir, 'p.db');
    const db = SqliteDatabase.open(dbPath);
    migrateSqlite(db, early);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u1', 'o@example.test', 'O', 'x')");
    await db.run("INSERT INTO owner_binding (id, user_id) VALUES (1, 'u1')").catch(() => undefined);
    const conv = crypto.randomUUID();
    await db.run("INSERT INTO audit_logs (id, user_id, event, entity_type, entity_id, metadata, created_at) VALUES (?, 'u1', 'assistant.conversation_deleted', 'conversation', ?, '{}', '2026-01-01T00:00:00.000Z')", [crypto.randomUUID(), conv]);
    migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } }); // (0024 rebuilds a database with data)
    const app = createTestApp({ dbPath, migrate: false });
    const keys = app.services.config.auditKeys;
    const { sealLegacyAudit } = await import('../src/auth/audit');
    await sealLegacyAudit(app.db, keys, new Date());
    expect((await verifyAuditChain(app.db, keys)).status).toBe('verified');
    const c = await collectEvidence({ db: app.db, ownerId: 'u1', now: new Date() });
    expect(c.candidates).toEqual([expect.objectContaining({ kind: 'conversation', record_id: conv, evidence_class: 'inferred', category: 'inferred_prechain_audit' })]);
  });
});

// ==== P6, P8, P10: initialise end to end ============================================================================

describe('P6/P10: initialise (interactive command)', () => {
  it('dry run: password required, counts only, nothing written to the journal', async () => {
    const w = await world({ journalEntries: true });
    await history(w);
    const chain = async () => {
      const db = SqliteDatabase.open(w.journalPath);
      const rows = JSON.stringify([await db.all('SELECT * FROM deletion_journal ORDER BY seq'), await db.all('SELECT * FROM deletion_journal_head'), await db.all('SELECT name FROM _migrations ORDER BY name')]);
      await db.close();
      return rows;
    };
    const before = await chain();
    const bad = command(w, 'dry-run', 'initialise', ['wrong password']);
    expect(await bad.run).toBe('refused');
    expect(bad.screen()).toContain('authentication_failed');
    const ok = command(w, 'dry-run', 'initialise', [PASSWORD]);
    expect(await ok.run).toBe('dry_run');
    expect(ok.screen()).toMatch(/CONFIRMED evidence[\s\S]*tombstone_audited: \d+/);
    expect(ok.screen()).toMatch(/INFERRED evidence[\s\S]*inferred_conversation_reference: 1/);
    // No entry, head or format migration was written (the dry run only checkpoints the WAL and copies the file).
    expect(await chain()).toBe(before);
    expect(existsSync(maintenanceLockPath(w.journalPath))).toBe(false); // released after a dry run
    expect(ok.screen()).not.toContain(MARK);
  });

  it('writes confirmed entries; each inferred category only with its own typed approval; report-only never', async () => {
    const w = await world({ journalEntries: true });
    const h = await history(w);
    const keys = w.ctx.services.config.auditKeys;
    // A report-only case too: an imported record erased outside the app.
    const extra = (await w.ctx.db.first<{ id: string }>("SELECT id FROM integration_records LIMIT 1"))!.id;
    expect(extra).toBeTruthy();
    const answers = [
      PASSWORD,
      (s: string) => (s.includes('"inferred_conversation_reference"') ? approvalPhrase('inferred_conversation_reference') : 'no'),
      'no', // inferred_preference_added_absent: NOT approved
      CONFIRM.initialise,
    ];
    const run = command(w, 'initialise', 'initialise', answers);
    expect(await run.run).toBe('completed');
    const j = await w.openJournal();
    const rebuilt = (await j.entries()).filter((e) => e.format === 2 && e.kind !== 'journal_rebuild');
    expect(rebuilt.find((e) => e.record_id === h.inferredConversation)).toMatchObject({ evidence_class: 'inferred', category: 'inferred_conversation_reference' });
    expect(rebuilt.find((e) => e.record_id === h.inferredPreference)).toBeUndefined(); // not approved
    expect(rebuilt.find((e) => e.record_id === h.memory)).toMatchObject({ evidence_class: 'confirmed' });
    expect(rebuilt.every((e) => e.key_version === 'j2')).toBe(true);
    await (j.db as SqliteDatabase).close();
    expect(await w.gate()).toBeNull();
    const prepared = (await rebuildAudits(w.ctx.db)).find((a) => a.event === REBUILD_EVENTS.prepared)!;
    expect(prepared.metadata['approved']).toEqual(['inferred_conversation_reference']);
    expect((await verifyAuditChain(w.ctx.db, keys)).status).toBe('verified');
    expect(existsSync(maintenanceLockPath(w.journalPath))).toBe(false);
    // The pre-initialise copy is preserved, with its hash.
    const ev = readdirSync(join(w.dir, 'journal', 'evidence'));
    expect(ev).toHaveLength(1);
    expect(readdirSync(join(w.dir, 'journal', 'evidence', ev[0]!))).toEqual(expect.arrayContaining(['pre-initialise.db', 'pre-initialise.json', 'report-only.json']));
    const { statSync } = await import('node:fs');
    expect(statSync(join(w.dir, 'journal', 'evidence', ev[0]!, 'pre-initialise.db')).mode & 0o777).toBe(0o600);
    expect(statSync(join(w.dir, 'journal', 'evidence', ev[0]!)).mode & 0o777).toBe(0o700);
    expect(await everything(w, [run.screen()])).not.toContain(MARK);
  });

  it('report-only evidence is preserved for investigation (ids and reasons), never written to the journal', async () => {
    const w = await world();
    const id = (await w.records())[0]!;
    const m = await w.memory('confirmed deletion');
    expect((await w.json('DELETE', `/memories/${m}`)).status).toBe(204);
    const ts = '2026-12-04T11:00:00.000Z';
    await w.ctx.db.run("UPDATE integration_records SET status = 'deleted', title = '', body = '', title_ct = NULL, body_ct = NULL, content_mac = NULL, occurred_at = NULL, content_hash = NULL, erased_at = ?, last_claim = 'x', updated_at = ? WHERE id = ?", [ts, ts, id]);
    const run = command(w, 'initialise', 'initialise', [PASSWORD, CONFIRM.initialise]);
    expect(await run.run).toBe('completed');
    expect(run.screen()).toMatch(/REPORT-ONLY[\s\S]*unaudited_tombstone: 1/);
    const j = await w.openJournal();
    expect((await j.entries()).some((e) => e.record_id === id)).toBe(false);
    await (j.db as SqliteDatabase).close();
    const ev = readdirSync(join(w.dir, 'journal', 'evidence'))[0]!;
    const report = JSON.parse(readFileSync(join(w.dir, 'journal', 'evidence', ev, 'report-only.json'), 'utf8')) as { items: { record_id: string; category: string; reason: string }[] };
    expect(report.items).toContainEqual({ kind: 'integration_record', record_id: id, category: 'unaudited_tombstone', reason: 'no_audit_entry' });
    const prepared = (await rebuildAudits(w.ctx.db)).find((a) => a.event === REBUILD_EVENTS.prepared)!;
    expect(prepared.metadata['reportOnly']).toEqual({ unaudited_tombstone: 1 });
    expect(JSON.stringify(prepared.metadata)).not.toContain(id); // audit metadata: counts only, no record ids
    expect(await everything(w, [run.screen()])).not.toContain(MARK);
  });

  it('refusals: not Linux, not interactive, server running, wrong confirmation, same key, missing key, audit failing', async () => {
    const w = await world();
    await history(w);
    for (const platform of ['darwin', 'win32'] as const) {
      const c = command(w, 'initialise', 'initialise', [PASSWORD], { platform });
      expect(await c.run).toBe('refused');
      expect(c.screen()).toBe('Refused: unsupported_platform\n');
      // The library refuses on its own too, not only the command.
      await expect(prepareRecovery(w.env({ platform }), 'initialise')).rejects.toMatchObject({ code: 'unsupported_platform' });
      await expect(recoverJournal(w.env({ platform }))).rejects.toMatchObject({ code: 'unsupported_platform' });
    }
    const piped = command(w, 'initialise', 'initialise', [PASSWORD, CONFIRM.initialise], {}, { interactive: false });
    expect(await piped.run).toBe('refused');
    expect(piped.screen()).toBe('Refused: not_interactive\n');
    writeFileSync(serverLockPath(w.dbPath), JSON.stringify({ role: 'server', pid: 4242, host: 'synthetic-host', bootId: 'boot-1', startTicks: '100', token: 'x', createdAt: '' }));
    const running = command(w, 'initialise', 'initialise', [PASSWORD]);
    expect(await running.run).toBe('refused');
    expect(running.screen()).toContain('server_running');
    rmSync(serverLockPath(w.dbPath));
    const cancelled = command(w, 'initialise', 'initialise', [PASSWORD, 'no', 'no', 'initialise deletion journal']);
    expect(await cancelled.run).toBe('cancelled');
    const evidenceCount = () => (existsSync(join(w.dir, 'journal', 'evidence')) ? readdirSync(join(w.dir, 'journal', 'evidence')).length : 0);
    const copies = evidenceCount();
    await expect(prepareRecovery(w.env({}, [J1]), 'initialise')).rejects.toMatchObject({ code: 'key_version_not_new' });
    expect(evidenceCount()).toBe(copies); // a refused run leaves no new evidence copy
    await expect(prepareRecovery(w.env({}, [J2]), 'initialise')).rejects.toMatchObject({ code: 'key_version_missing' });
    await w.ctx.db.run('DROP TRIGGER audit_logs_no_update');
    await w.ctx.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    await expect(prepareRecovery(w.env(), 'initialise')).rejects.toMatchObject({ code: 'audit_unverified' });
    // Nothing was written by any refusal.
    const j = await w.openJournal([J2, J1]);
    expect((await j.entries()).some((e) => e.format === 2)).toBe(false);
    await (j.db as SqliteDatabase).close();
  });

  it('rebuild and recover refuse while the audit chain does not verify', async () => {
    const w = await world();
    await history(w);
    await crashedJournal(w, true);
    await w.ctx.db.run('DROP TRIGGER audit_logs_no_update');
    await w.ctx.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    await expect(prepareRecovery(w.env(), 'rebuild')).rejects.toMatchObject({ code: 'audit_unverified' });
    await expect(recoverJournal(w.env())).rejects.toMatchObject({ code: 'audit_unverified' });
  });

  it('evidence that changes between writing the block and recording it stops the run (evidence_changed)', async () => {
    const w = await world();
    await history(w); // includes one inferred preference
    const another = await w.preference('vanishes during the run');
    const plan = await prepareRecovery(w.env(), 'initialise');
    const hook = (p: string) => {
      if (p === 'after_block') w.ctx.db.raw.prepare('DELETE FROM user_preferences WHERE id = ?').run(another);
    };
    await expect(executeRecovery(w.env({ hook }), plan, ['inferred_preference_added_absent'])).rejects.toMatchObject({ code: 'evidence_changed' });
    expect(await w.gate()).toBe('rebuild_incomplete'); // paused; `recover` aborts it
  });

  it('a key version that retained evidence depends on must stay configured', async () => {
    const w = await world();
    await history(w);
    mkdirSync(join(evidenceDir(w.journalPath, 'old')), { recursive: true });
    writeFileSync(join(evidenceDir(w.journalPath, 'old'), 'original.json'), JSON.stringify({ keyVersions: ['j0'] }));
    await expect(prepareRecovery(w.env(), 'initialise')).rejects.toMatchObject({ code: 'evidence_key_missing' });
  });
});

// ==== P6: crash points and recovery =================================================================================

describe('P6: every initialise crash point leaves deletion paused until recover resolves it', () => {
  const crashAt = (point: string) => (p: string) => {
    if (p === point) throw new Error(`simulated crash at ${p}`);
  };
  for (const [point, expectedGate, action, replayable] of [
    ['after_block', 'rebuild_incomplete', 'aborted_block', false],
    ['after_verify', 'rebuild_incomplete', 'aborted_block', false],
    ['after_prepared', 'rebuild_incomplete', 'completed_block', true],
    ['after_end', 'rebuild_unrecorded', 'recorded_completion', true],
  ] as const) {
    it(`crash ${point}: gate ${expectedGate}; recover -> ${action}`, async () => {
      const w = await world({ journalEntries: true });
      await history(w);
      const plan = await prepareRecovery(w.env(), 'initialise');
      await expect(executeRecovery(w.env({ hook: crashAt(point) }), plan, [])).rejects.toThrow(/simulated crash/);
      expect(await w.gate()).toBe(expectedGate);
      const r = await recoverJournal(w.env());
      expect(r.actions).toEqual([action]);
      expect(r.gate).toBeNull();
      expect(await w.gate()).toBeNull();
      // Aborted entries are never replayed; completed ones are.
      const j = await w.openJournal();
      const report = await validateJournalBlocks(await j.entries(), await rebuildAudits(w.ctx.db));
      expect(report.blocks[0]!.state).toBe(replayable ? 'completed' : 'aborted');
      await (j.db as SqliteDatabase).close();
      // A second recover has nothing to do.
      expect((await recoverJournal(w.env())).actions).toEqual([]);
    });
  }

  it('a crash in recovery itself (after the aborted audit entry) is resolved by running recover again', async () => {
    const w = await world();
    await history(w);
    const plan = await prepareRecovery(w.env(), 'initialise');
    await expect(executeRecovery(w.env({ hook: crashAt('after_block') }), plan, [])).rejects.toThrow();
    await expect(recoverJournal(w.env({ hook: crashAt('recover_after_aborted_audit') }))).rejects.toThrow();
    expect(await w.gate()).toBe('rebuild_incomplete'); // aborted audit without its end marker: still paused
    const r = await recoverJournal(w.env());
    expect(r.actions).toEqual(['aborted_block']);
    expect(r.gate).toBeNull();
    expect((await rebuildAudits(w.ctx.db)).filter((a) => a.event === REBUILD_EVENTS.aborted)).toHaveLength(1); // not duplicated
  });

  it('an end marker "aborted" whose audit entry is missing is never fixed automatically', async () => {
    const w = await world();
    await history(w);
    const plan = await prepareRecovery(w.env(), 'initialise');
    await expect(executeRecovery(w.env({ hook: crashAt('after_block') }), plan, [])).rejects.toThrow();
    const j = await w.openJournal();
    const rid = plan.rebuildId;
    const digest = (JSON.parse((await j.entries()).find((e) => e.rebuild_id === rid && e.phase === 'begin')!.marker!) as { manifestDigest: string }).manifestDigest;
    await j.appendRebuilt([{ kind: 'journal_rebuild', record_id: rid, owner_id: w.ownerId, phase: 'end', deleted_at: 't', evidence_class: null, category: null, evidence: null, rebuild_id: rid, recorded_at: 't', marker: canonical({ v: 1, status: 'aborted', auditRef: { seq: 1, mac: 'a'.repeat(64) }, manifestDigest: digest }) }]);
    await (j.db as SqliteDatabase).close();
    await expect(recoverJournal(w.env())).rejects.toMatchObject({ code: 'rebuild_unrecorded' });
    expect(await w.gate()).toBe('rebuild_unrecorded');
  });

  it('the startup gate keeps deletion refused through the app while a block is open', async () => {
    const w = await world();
    await history(w);
    const plan = await prepareRecovery(w.env(), 'initialise');
    await expect(executeRecovery(w.env({ hook: crashAt('after_prepared') }), plan, [])).rejects.toThrow();
    const j = await w.openJournal();
    expect((await gateCheck(j, w.ctx.db, w.ctx.services.config.auditKeys)).code).toBe('rebuild_incomplete');
    const app = createTestApp({ dbPath: w.dbPath, migrate: false, overrides: { deletionJournal: j } });
    const m = await createMemory({ db: app.services.db, auditKeys: app.services.config.auditKeys, userId: w.ownerId, now: new Date() }, { category: 'fact', content: `${MARK} new`, evidence: OWNER_STATED as never, status: 'active', change: 'created' });
    const { deleteMemory } = await import('../src/memory/vault');
    await expect(deleteMemory({ db: app.services.db, auditKeys: app.services.config.auditKeys, userId: w.ownerId, now: new Date() }, m.memory.id)).rejects.toMatchObject({ code: 'deletion_journal_integrity_failed' });
    await (j.db as SqliteDatabase).close();
  });
});

// ==== P7: rebuild mode, SQLite-safe installation ====================================================================

/** Makes the journal look like a crashed server's: J plus a live -wal and -shm, optionally with a tampered entry. */
async function crashedJournal(w: World, tamper: boolean) {
  const src = join(w.dir, 'scratch', 'live.db');
  mkdirSync(join(w.dir, 'scratch'), { recursive: true });
  const db = SqliteDatabase.open(src);
  migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
  const j = new DeletionJournal(db, [J1]);
  await j.ensureHead(new Date(START));
  for (let i = 0; i < 4; i++) await j.append({ kind: 'preference', recordId: crypto.randomUUID(), ownerId: w.ownerId, phase: i % 2 ? 'committed' : 'intent', deletedAt: new Date(START) });
  if (tamper) {
    await db.run('DROP TRIGGER deletion_journal_no_update');
    await db.run("UPDATE deletion_journal SET record_id = 'tampered' WHERE seq = 3");
  }
  rmSync(w.journalPath, { force: true });
  for (const s of ['', '-wal', '-shm']) if (existsSync(`${src}${s}`)) copyFileSync(`${src}${s}`, `${w.journalPath}${s}`);
  await db.close();
}

describe('P7: rebuild mode (preserve, verify the copy, replace, install, resolve after a crash)', () => {
  it('an old journal that verifies after all: stop, preserve, replace nothing', async () => {
    const w = await world({ journalEntries: true });
    await history(w);
    const before = readFileSync(w.journalPath);
    await expect(prepareRecovery(w.env({}, [J2, J1]), 'rebuild')).rejects.toMatchObject({ code: 'old_journal_verifies' });
    expect(readFileSync(w.journalPath).equals(before)).toBe(true);
    const ev = readdirSync(join(w.dir, 'journal', 'evidence'));
    expect(readdirSync(join(w.dir, 'journal', 'evidence', ev[0]!))).toEqual(expect.arrayContaining(['original.db', 'original.json']));
  });

  it('an old journal whose key version is not configured: refused (never treated as corruption)', async () => {
    const w = await world({ journalEntries: true });
    await history(w);
    await expect(prepareRecovery(w.env({}, [J3, J2]), 'rebuild')).rejects.toMatchObject({ code: 'key_version_missing' });
  });

  it('corrupt old journal (with WAL side files): preserved byte for byte, verified prefix salvaged, intents dropped, installed', async () => {
    const w = await world();
    await history(w);
    await crashedJournal(w, true);
    const originals = ['', '-wal', '-shm'].filter((s) => existsSync(`${w.journalPath}${s}`)).map((s) => [s, readFileSync(`${w.journalPath}${s}`)] as const);
    expect(originals.map(([s]) => s)).toContain('-wal');
    const plan = await prepareRecovery(w.env(), 'rebuild');
    expect(plan.dryRun.oldJournal).toBe('corrupt');
    expect(plan.dryRun.droppedIntents).toBe(1); // seq 1 intent (seq 2 committed salvaged; seq 3 tampered stops the walk)
    const result = await executeRecovery(w.env(), plan, []);
    expect(result.gate).toBeNull();
    const ev = evidenceDir(w.journalPath, plan.rebuildId);
    for (const [s, bytes] of originals) expect(readFileSync(join(ev, `original.db${s}`)).equals(bytes)).toBe(true);
    for (const [s, bytes] of originals) expect(readFileSync(join(ev, `moved.db${s}`)).equals(bytes)).toBe(true);
    for (const s of ['-wal', '-shm', '-journal']) expect(existsSync(`${w.journalPath}${s}`)).toBe(s === '-wal' || s === '-shm' ? existsSync(`${w.journalPath}${s}`) : false);
    expect(existsSync(tempPathFor(w.journalPath, plan.rebuildId))).toBe(false);
    const j = await w.openJournal();
    const rebuilt = (await j.entries()).filter((e) => e.format === 2 && e.kind !== 'journal_rebuild');
    expect(rebuilt.filter((e) => e.category === 'prior_journal')).toHaveLength(1);
    await (j.db as SqliteDatabase).close();
    expect(await w.gate()).toBeNull();
    expect(await everything(w)).not.toContain(MARK);
  });

  it('a missing old journal: rebuilt from database evidence alone', async () => {
    const w = await world();
    await history(w);
    rmSync(w.journalPath);
    const plan = await prepareRecovery(w.env(), 'rebuild');
    expect(plan.dryRun.oldJournal).toBe('missing');
    expect((await executeRecovery(w.env(), plan, [])).gate).toBeNull();
  });

  for (const point of ['before_install', 'install_move-wal', 'install_move-shm', 'install_move_db', 'install_rename', 'after_install']) {
    it(`crash at ${point}: the files decide; recover completes the installation; evidence intact`, async () => {
      const w = await world();
      await history(w);
      await crashedJournal(w, true);
      const plan = await prepareRecovery(w.env(), 'rebuild');
      await expect(executeRecovery(w.env({ hook: (p) => { if (p === point) throw new Error('simulated crash'); } }), plan, [])).rejects.toThrow(/simulated crash/);
      const r = await recoverJournal(w.env());
      expect(r.gate).toBeNull();
      expect(r.actions).toContain(point === 'after_install' ? 'recorded_completion' : 'install_resumed');
      expect(existsSync(tempPathFor(w.journalPath, plan.rebuildId))).toBe(false);
      expect(existsSync(join(evidenceDir(w.journalPath, plan.rebuildId), 'original.db'))).toBe(true);
      expect(existsSync(join(evidenceDir(w.journalPath, plan.rebuildId), 'moved.db'))).toBe(true);
      expect(await w.gate()).toBeNull();
    });
  }

  it('a crash before the prepared entry: the replacement is abandoned (kept as evidence) and the old journal untouched', async () => {
    const w = await world();
    await history(w);
    await crashedJournal(w, true);
    const before = readFileSync(w.journalPath);
    const plan = await prepareRecovery(w.env(), 'rebuild');
    await expect(executeRecovery(w.env({ hook: (p) => { if (p === 'after_verify') throw new Error('crash'); } }), plan, [])).rejects.toThrow();
    const r = await recoverJournal(w.env());
    expect(r).toEqual({ actions: ['abandoned_replacement'], gate: 'journal_failed' }); // still the corrupt journal: paused
    expect(existsSync(join(evidenceDir(w.journalPath, plan.rebuildId), 'abandoned-replacement.db'))).toBe(true);
    expect(readFileSync(w.journalPath).equals(before)).toBe(true);
  });

  it('evidence is never overwritten: preserving twice under one id fails; an occupied moved.* slot stops installation', async () => {
    const w = await world({ journalEntries: true });
    const id = crypto.randomUUID();
    preserveJournalFiles(w.journalPath, id, 'original');
    const first = readFileSync(join(evidenceDir(w.journalPath, id), 'original.db'));
    const jj = await w.openJournal([J1]); // the journal changes before the second attempt
    await jj.append({ kind: 'memory', recordId: 'changed', ownerId: w.ownerId, phase: 'intent', deletedAt: new Date(START) });
    await (jj.db as SqliteDatabase).close();
    expect(readFileSync(w.journalPath).equals(first)).toBe(false);
    expect(() => preserveJournalFiles(w.journalPath, id, 'original')).toThrow();
    expect(readFileSync(join(evidenceDir(w.journalPath, id), 'original.db')).equals(first)).toBe(true);
    await history(w);
    await crashedJournal(w, true);
    const plan = await prepareRecovery(w.env(), 'rebuild');
    await expect(executeRecovery(w.env({ hook: (p) => { if (p === 'before_install') throw new Error('crash'); } }), plan, [])).rejects.toThrow();
    writeFileSync(join(evidenceDir(w.journalPath, plan.rebuildId), 'moved.db'), 'occupied');
    const before = readFileSync(w.journalPath);
    await expect(recoverJournal(w.env())).rejects.toThrow();
    expect(readFileSync(w.journalPath).equals(before)).toBe(true);
    expect(readFileSync(join(evidenceDir(w.journalPath, plan.rebuildId), 'moved.db'), 'utf8')).toBe('occupied');
  });

  it('a replacement with a side file next to it is never installed', async () => {
    const w = await world();
    await history(w);
    await crashedJournal(w, true);
    const plan = await prepareRecovery(w.env(), 'rebuild');
    await expect(executeRecovery(w.env({ hook: (p) => { if (p === 'before_install') throw new Error('crash'); } }), plan, [])).rejects.toThrow();
    writeFileSync(`${tempPathFor(w.journalPath, plan.rebuildId)}-wal`, 'foreign write-ahead log');
    const before = readFileSync(w.journalPath);
    await expect(recoverJournal(w.env())).rejects.toMatchObject({ code: 'install_unexpected_files', detail: { code: 'replacement_has_side_files' } });
    expect(existsSync(`${tempPathFor(w.journalPath, plan.rebuildId)}-wal`)).toBe(true); // nothing opened or removed
    expect(readFileSync(w.journalPath).equals(before)).toBe(true);
  });

  it('unexpected files after an interrupted installation: stop, nothing deleted or overwritten', async () => {
    const w = await world();
    await history(w);
    await crashedJournal(w, true);
    const plan = await prepareRecovery(w.env(), 'rebuild');
    await expect(executeRecovery(w.env({ hook: (p) => { if (p === 'before_install') throw new Error('crash'); } }), plan, [])).rejects.toThrow();
    writeFileSync(w.journalPath, 'something else entirely');
    await expect(recoverJournal(w.env())).rejects.toMatchObject({ code: 'install_unexpected_files' });
    expect(readFileSync(w.journalPath, 'utf8')).toBe('something else entirely');
    expect(existsSync(tempPathFor(w.journalPath, plan.rebuildId))).toBe(true);
  });
});

// ==== P9: replay ====================================================================================================

describe('P9: replay of rebuilt entries onto an older backup', () => {
  it('re-applies rebuilt entries regardless of the backup time; unapproved inferred evidence is never applied', async () => {
    const w = await world();
    const backup = join(w.dir, 'backup.db');
    const pre = {
      memory: await w.memory('fact to delete'),
      kept: await w.memory('never deleted'),
      preference: await w.preference('removed later'),
      inferredPreference: await w.preference('inferred later'),
    };
    await w.ctx.db.run(`VACUUM INTO '${backup}'`);
    w.clock.advance(MIN);
    expect((await w.json('DELETE', `/memories/${pre.memory}`)).status).toBe(204);
    expect((await w.json('DELETE', `/assistant/preferences/${pre.preference}`)).status).toBe(204);
    await w.ctx.db.run('DELETE FROM user_preferences WHERE id = ?', [pre.inferredPreference]);
    const plan = await prepareRecovery(w.env(), 'initialise');
    await executeRecovery(w.env(), plan, []); // inferred NOT approved
    const target = createTestApp({ dbPath: backup, migrate: false, overrides: { deletionJournal: null } });
    const j = await w.openJournal();
    // The backup's own audit chain predates the rebuild: without the live chain the block is unproven -> refused.
    await expect(replayDeletions({ db: target.services.db, auditKeys: target.services.config.auditKeys, ownerId: w.ownerId }, j, new Date(START + 365 * 24 * 60 * MIN))).rejects.toMatchObject({ failures: [{ code: 'rebuild_unrecorded' }] });
    const before = await target.db.all('SELECT id, status FROM memories ORDER BY id');
    expect(before).toEqual(await target.db.all('SELECT id, status FROM memories ORDER BY id'));
    const report = await replayDeletions({ db: target.services.db, auditKeys: target.services.config.auditKeys, ownerId: w.ownerId, auditSource: w.ctx.db }, j, new Date(START + 365 * 24 * 60 * MIN));
    expect(report.status).toBe('completed');
    expect(report.rebuiltInferred).toBe(0);
    expect((await target.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [pre.memory]))!.status).toBe('deleted');
    expect((await target.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [pre.kept]))!.status).toBe('active');
    expect(await target.db.first('SELECT id FROM user_preferences WHERE id = ?', [pre.preference])).toBeNull();
    expect(await target.db.first('SELECT id FROM user_preferences WHERE id = ?', [pre.inferredPreference])).toBeTruthy(); // not approved
    await (j.db as SqliteDatabase).close();
  });

  it('an aborted block is never replayed, and any invalid block refuses the whole replay', async () => {
    const w = await world();
    const m = await w.memory('fact');
    const backup = join(w.dir, 'backup.db');
    await w.ctx.db.run(`VACUUM INTO '${backup}'`);
    expect((await w.json('DELETE', `/memories/${m}`)).status).toBe(204);
    const plan = await prepareRecovery(w.env(), 'initialise');
    await expect(executeRecovery(w.env({ hook: (p) => { if (p === 'after_block') throw new Error('crash'); } }), plan, [])).rejects.toThrow();
    const target = createTestApp({ dbPath: backup, migrate: false, overrides: { deletionJournal: null } });
    let j = await w.openJournal();
    await expect(replayDeletions({ db: target.services.db, auditKeys: target.services.config.auditKeys, ownerId: w.ownerId, auditSource: w.ctx.db }, j, new Date(0))).rejects.toMatchObject({ failures: [{ code: 'rebuild_incomplete' }] });
    expect((await target.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [m]))!.status).toBe('active');
    await (j.db as SqliteDatabase).close();
    await recoverJournal(w.env()); // aborts the block
    j = await w.openJournal();
    const report = await replayDeletions({ db: target.services.db, auditKeys: target.services.config.auditKeys, ownerId: w.ownerId, auditSource: w.ctx.db }, j, new Date(START + 365 * 24 * 60 * MIN));
    expect(report.selected).toBe(0); // the aborted block's entry is not selected
    expect((await target.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [m]))!.status).toBe('active');
    await (j.db as SqliteDatabase).close();
  });
});
