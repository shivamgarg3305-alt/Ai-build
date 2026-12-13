// R6 (docs/NOTIFICATIONS.md, "Owner reminders"; docs/ARCHIVE.md): permanent erasure of owner reminders under the
// deletion journal, recovery (interruption, restore from an older backup), and reminders in the archive (validation,
// duplicates, delivery carried over, erasures honoured). Synthetic data only; the network is blocked.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reminderSchema, type EvieArchive, type Reminder } from '@assistant/shared';
import { exportArchive, importArchive } from '../src/continuity/archive';
import { migrateSqlite, RebuildRefused } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import { checksummed } from '../src/crypto/export-envelope';
import { loadConfig } from '../src/env';
import { journaledDeletion } from '../src/journal/deletion-journal';
import { openNodeJournal } from '../src/journal/node-journal';
import { replayDeletions } from '../src/journal/replay';
import { backgroundTick } from '../src/notifications/background';
import { listNotifications } from '../src/notifications/service';
import { JOURNAL_SECRET, MIGRATIONS_DIR, PASSWORD, SECRET, client, createTestApp, registerOwner } from './helpers';
import { reasoningSetup } from './reasoning-setup';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('R6 must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});
const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const MIN = 60_000;
const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
const SECRET_WORDS = 'Synthetic secret erasure words';

async function setup(options: { encrypt?: boolean } = {}) {
  const s = await reasoningSetup(options);
  const create = async (text: string, date: string, time: string, timeZone = 'UTC'): Promise<Reminder> => {
    const r = await s.json('POST', '/reminders', { text, date, time, timeZone });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return reminderSchema.parse(r.body!['reminder']);
  };
  const tick = (iso: string) => backgroundTick({ db: s.db, auditKeys: s.services.config.auditKeys, forcedOff: s.services.config.emergencyDisabled }, new Date(iso));
  const ctx = () => ({ db: s.db, userId: s.userId, auditKeys: s.services.config.auditKeys, now: s.clock.now() });
  /** Every row of every table, as text: erased content must appear nowhere. */
  const everything = async () => {
    const tables = await s.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    return (await Promise.all(tables.map(async (t) => JSON.stringify(await s.db.all(`SELECT * FROM "${t.name}"`))))).join('\n');
  };
  return { ...s, create, tick, ctx, everything };
}

const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');
/** A changed archive with valid checksums (so the import's own validation is what is tested). */
async function reseal(x: EvieArchive): Promise<EvieArchive> {
  const { sha256: _old, ...body } = x;
  return { ...body, sha256: await sha256(checksummed('evie-archive', body as Record<string, unknown>)) } as EvieArchive;
}

describe('R6 reminders: permanent erasure', () => {
  it('needs a recent password; erases every version everywhere; nothing lists, sends, changes or exports it again; journaled once', async () => {
    const s = await setup();
    const r = await s.create(SECRET_WORDS, '2026-12-10', '10:00');
    ok(await s.json('PATCH', `/reminders/${r.id}`, { expectedVersion: 1, text: `${SECRET_WORDS}, edited` }));
    const later = await s.create('Synthetic later reminder, erased before its time', '2026-12-10', '12:00');
    const kept = await s.create('Synthetic kept reminder', '2026-12-10', '12:00');
    await s.tick('2026-12-10T10:00:00Z');
    // A password within the last 10 minutes is required.
    s.clock.advance(11 * MIN);
    expect((await s.json('DELETE', `/reminders/${r.id}`)).body).toMatchObject({ error: { code: 'reauth_required' } });
    expect((await s.json('GET', `/reminders/${r.id}`)).status).toBe(200); // unchanged
    expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.json('DELETE', `/reminders/${r.id}`)).status).toBe(204);
    expect((await s.json('DELETE', `/reminders/${later.id}`)).status).toBe(204);

    // Gone from every view; a second erasure (or any change) finds nothing.
    expect(((await s.json('GET', '/reminders')).body!['reminders'] as Reminder[]).map((x) => x.id)).toEqual([kept.id]);
    for (const [method, path, body] of [['GET', `/reminders/${r.id}`], ['PATCH', `/reminders/${r.id}`, { expectedVersion: 2, text: 'Synthetic again' }], ['POST', `/reminders/${r.id}/complete`, { expectedVersion: 2 }], ['DELETE', `/reminders/${r.id}`]] as const) {
      expect((await s.json(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    // The tombstone: id, version, schedule and erasure time; every version's text and copy cleared.
    expect(await s.db.first('SELECT status, version, due_date, due_time, erased_at IS NOT NULL AS erased FROM owner_reminders WHERE id = ?', [r.id])).toEqual({ status: 'deleted', version: 2, due_date: '2026-12-10', due_time: '10:00', erased: 1 });
    expect(await s.db.all('SELECT version, text, text_ct, erased_at IS NOT NULL AS erased FROM owner_reminder_versions WHERE reminder_id = ? ORDER BY version', [r.id])).toEqual([
      { version: 1, text: null, text_ct: null, erased: 1 },
      { version: 2, text: null, text_ct: null, erased: 1 },
    ]);
    // Nowhere in the database: not in a notification, a ledger key, an audit entry or the journal.
    expect(await s.everything()).not.toContain('secret erasure words');
    expect(JSON.stringify(await s.services.deletionJournal!.entries())).not.toContain('secret erasure words');
    // The notification sent before the erasure stays in history, but has nothing to show about the reminder.
    const sent = (await listNotifications({ db: s.db, userId: s.userId, now: new Date('2026-12-10T10:30:00Z') }, 'history')).notifications.filter((n) => n.source.signal === 'reminder.due');
    expect(sent.map((n) => n.about)).toEqual([{ kind: 'reminder', id: r.id, title: null }]);
    // Background work never sends an erased reminder; the kept one is sent at its time.
    await s.tick('2026-12-10T12:00:00Z');
    expect((await listNotifications({ db: s.db, userId: s.userId, now: new Date('2026-12-10T12:01:00Z') }, 'history')).notifications.filter((n) => n.source.signal === 'reminder.due').map((n) => n.about?.id)).toEqual([kept.id, r.id]);
    // Not in an archive.
    const x = await exportArchive(s.ctx());
    expect(x.reminders!.map((a) => a.id)).toEqual([kept.id]);
    // Journaled: intent then committed, ids only; audited with no text.
    const entries = (await s.services.deletionJournal!.entries()).filter((e) => e.kind === 'reminder');
    expect(entries.map((e) => [e.record_id, e.phase])).toEqual([[r.id, 'intent'], [r.id, 'committed'], [later.id, 'intent'], [later.id, 'committed']]);
    const audit = await s.db.all<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'reminder.deleted' ORDER BY rowid");
    expect(audit.map((a) => JSON.parse(a.metadata))).toEqual([{ from: 'scheduled', versionsErased: 2 }, { from: 'scheduled', versionsErased: 1 }]);

    // The database itself keeps it erased: no text back, no state back, no erasure of a live reminder's history.
    await expect(s.db.run("UPDATE owner_reminder_versions SET text = 'Synthetic back' WHERE reminder_id = ?", [r.id])).rejects.toThrow(/append_only|dual_write_required|CHECK/);
    await expect(s.db.run("UPDATE owner_reminders SET status = 'scheduled', erased_at = NULL WHERE id = ?", [r.id])).rejects.toThrow(/reminder_history_required|CHECK/);
    await expect(s.db.run("UPDATE owner_reminder_versions SET text = NULL, text_ct = NULL, erased_at = 'x' WHERE reminder_id = ?", [kept.id])).rejects.toThrow(/append_only/);
    await expect(s.db.run("UPDATE owner_reminders SET status = 'deleted' WHERE id = ?", [kept.id])).rejects.toThrow(/CHECK|reminder_history_required/);
    await expect(s.db.run('DELETE FROM owner_reminders WHERE id = ?', [r.id])).rejects.toThrow(/append_only/);
  });

  it('with encrypted storage, the encrypted copies are cleared too (completed and cancelled reminders can be erased)', async () => {
    const s = await setup({ encrypt: true });
    const done = await s.create('Synthetic encrypted, completed', '2026-12-12', '10:00');
    ok(await s.json('POST', `/reminders/${done.id}/complete`, { expectedVersion: 1 }));
    expect((await s.db.all<{ text_ct: string | null }>('SELECT text_ct FROM owner_reminder_versions WHERE reminder_id = ?', [done.id])).every((v) => v.text_ct?.startsWith('enc:v1:'))).toBe(true);
    expect((await s.json('DELETE', `/reminders/${done.id}`)).status).toBe(204);
    expect(await s.db.all('SELECT text, text_ct FROM owner_reminder_versions WHERE reminder_id = ?', [done.id])).toEqual([
      { text: null, text_ct: null },
      { text: null, text_ct: null },
    ]);
    expect(await s.everything()).not.toContain('Synthetic encrypted, completed');
  });
});

describe('R6 reminders: interrupted erasure and recovery', () => {
  it('an interruption after the intent leaves the reminder whole; the retry completes it; repeating changes nothing', async () => {
    const s = await setup();
    const r = await s.create(SECRET_WORDS, '2026-12-12', '10:00');
    await expect(
      journaledDeletion(s.db, { kind: 'reminder', recordId: r.id, ownerId: s.userId }, s.clock.now(), async () => {
        throw new Error('process stopped');
      }),
    ).rejects.toThrow('process stopped');
    expect((await s.services.deletionJournal!.entries()).map((e) => [e.kind, e.phase])).toEqual([['reminder', 'intent']]);
    expect((await s.json('GET', `/reminders/${r.id}`)).body!['reminder'].text).toBe(SECRET_WORDS);
    expect((await s.json('DELETE', `/reminders/${r.id}`)).status).toBe(204);
    expect((await s.services.deletionJournal!.entries()).map((e) => e.phase)).toEqual(['intent', 'intent', 'committed']);
    expect((await s.json('DELETE', `/reminders/${r.id}`)).status).toBe(404); // duplicate processing: nothing more
    expect((await s.services.deletionJournal!.entries()).length).toBe(3);
    expect((await s.services.deletionJournal!.verify()).status).toBe('verified');
  });

  it('a backup from before the erasure brings the text back; re-applying the journal erases it again (and only it), idempotently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-r6-erasure-'));
    temps.push(dir);
    const live = join(dir, 'live.db');
    const backup = join(dir, 'backup.db');
    let t = Date.parse('2026-12-10T09:00:00.000Z');
    const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
    const config = loadConfig({ NODE_ENV: 'test', SESSION_SECRET: SECRET, DELETION_JOURNAL_KEYS: `j1:${JOURNAL_SECRET}`, DELETION_JOURNAL_PATH: join(dir, 'journal', 'deletion-journal.db'), DATABASE_PATH: live });
    const journal = (await openNodeJournal(config, clock.now()))!;
    const app = createTestApp({ dbPath: live, overrides: { now: clock.now, deletionJournal: journal } });
    const call = client(app.app, await registerOwner(app.app));
    const make = async (text: string) => ((await (await call('POST', '/reminders', { text, date: '2026-12-20', time: '09:00', timeZone: 'UTC' })).json()) as { reminder: Reminder }).reminder;
    const erased = await make(SECRET_WORDS);
    expect((await call('PATCH', `/reminders/${erased.id}`, { expectedVersion: 1, time: '10:00' })).status).toBe(200);
    const kept = await make('Synthetic kept after restore');
    const ownerId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
    clock.advance(MIN);
    await app.db.run(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    const backupAt = clock.now();
    clock.advance(MIN);
    expect((await call('DELETE', `/reminders/${erased.id}`)).status).toBe(204);

    const r = createTestApp({ dbPath: backup, migrate: false, overrides: { deletionJournal: null } });
    // The backup alone resurrects it:
    expect(await r.db.first('SELECT status FROM owner_reminders WHERE id = ?', [erased.id])).toEqual({ status: 'scheduled' });
    expect((await r.db.all<{ text: string }>('SELECT text FROM owner_reminder_versions WHERE reminder_id = ?', [erased.id])).map((v) => v.text)).toEqual([SECRET_WORDS, SECRET_WORDS]);
    const target = { db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId };
    const first = await replayDeletions(target, journal, backupAt);
    expect(first).toMatchObject({ status: 'completed', applied: 1 });
    expect(await r.db.first('SELECT status FROM owner_reminders WHERE id = ?', [erased.id])).toEqual({ status: 'deleted' });
    expect(await r.db.all('SELECT text, text_ct FROM owner_reminder_versions WHERE reminder_id = ?', [erased.id])).toEqual([
      { text: null, text_ct: null },
      { text: null, text_ct: null },
    ]);
    expect(await r.db.first('SELECT status FROM owner_reminders WHERE id = ?', [kept.id])).toEqual({ status: 'scheduled' });
    // Idempotent: a second run applies nothing.
    expect(await replayDeletions(target, journal, backupAt)).toMatchObject({ status: 'completed', applied: 0 });
    // Background work on the restored database never sends it.
    await backgroundTick({ db: r.db, auditKeys: r.services.config.auditKeys, forcedOff: [] }, new Date('2026-12-20T10:00:00Z'));
    expect((await r.db.all<{ source_ref: string }>("SELECT source_ref FROM notifications WHERE signal = 'reminder.due'")).map((n) => n.source_ref)).toEqual([kept.id]);
  });
});

describe('R6 reminders: archive', () => {
  it('export -> import on a new (encrypted) host: versions, times, zones, states and provenance kept; a sent reminder is not sent again', async () => {
    const a = await setup();
    const sent = await a.create('Synthetic sent before the move', '2026-12-10', '10:00', 'Europe/London');
    ok(await a.json('PATCH', `/reminders/${sent.id}`, { expectedVersion: 1, text: 'Synthetic sent before the move, edited' }));
    const future = await a.create('Synthetic still to come', '2026-12-20', '09:00', 'Asia/Kolkata');
    await a.tick('2026-12-10T10:00:00Z');
    const x = await exportArchive(a.ctx());
    expect(x.reminders!.map((r) => [r.id, r.source, r.status, r.timeZone, r.versions.length, r.delivery?.outcome ?? null])).toEqual([
      [sent.id, 'owner', 'scheduled', 'Europe/London', 2, 'sent'],
      [future.id, 'owner', 'scheduled', 'Asia/Kolkata', 1, null],
    ]);

    const b = await setup({ encrypt: true });
    const report = await importArchive(b.ctx(), JSON.parse(JSON.stringify(x)));
    expect(report).toMatchObject({ reminders: 2, skipped: { erasedReminders: 0 } });
    const y = await exportArchive(b.ctx());
    expect(y.reminders).toEqual(x.reminders);
    // Sealed under the new host's keys.
    expect((await b.db.all<{ text_ct: string | null }>('SELECT text_ct FROM owner_reminder_versions')).every((v) => v.text_ct?.startsWith('enc:v1:'))).toBe(true);
    // Not sent a second time on the new host; the future one is sent at its time, once.
    await b.tick('2026-12-10T10:05:00Z');
    await b.tick('2026-12-20T03:30:00Z'); // 09:00 in Kolkata
    await b.tick('2026-12-20T03:35:00Z');
    const notes = (await listNotifications({ db: b.db, userId: b.userId, now: new Date('2026-12-20T04:00:00Z') }, 'history')).notifications.filter((n) => n.source.signal === 'reminder.due');
    expect(notes.map((n) => n.about?.id)).toEqual([future.id]);
    expect((await b.json('GET', `/reminders/${sent.id}`)).body!['reminder'].delivery).toMatchObject({ state: 'sent', notificationId: null });
    // An archive cannot be imported twice: the host is no longer empty.
    await expect(importArchive(b.ctx(), JSON.parse(JSON.stringify(x)))).rejects.toMatchObject({ code: 'target_not_empty' });
  });

  it('refuses duplicated ids, broken histories, impossible states and tampering, atomically', async () => {
    const a = await setup();
    const r = await a.create('Synthetic archived reminder', '2026-12-20', '09:00');
    ok(await a.json('POST', `/reminders/${r.id}/complete`, { expectedVersion: 1 }));
    await a.create('Synthetic second archived reminder', '2026-12-21', '09:00');
    const x = await exportArchive(a.ctx());
    const variants: [string, (c: EvieArchive) => void][] = [
      ['duplicated id', (c) => (c.reminders![1]!.id = c.reminders![0]!.id)],
      ['gap in versions', (c) => (c.reminders![0]!.versions[1]!.version = 3)],
      ['a change after completion', (c) => c.reminders![0]!.versions.push({ ...c.reminders![0]!.versions[0]!, version: 3, change: 'edited', status: 'scheduled' })],
      ['current state differs', (c) => (c.reminders![0]!.status = 'cancelled')],
      ['unknown time zone', (c) => (c.reminders![1]!.versions[0]!.timeZone = c.reminders![1]!.timeZone = 'Mars/Olympus_Mons')],
      ['impossible date', (c) => (c.reminders![1]!.versions[0]!.date = c.reminders![1]!.date = '2027-02-30')],
    ];
    for (const [what, change] of variants) {
      const b = await setup();
      const broken = structuredClone(x);
      change(broken);
      await expect(importArchive(b.ctx(), await reseal(broken)), what).rejects.toMatchObject({ code: 'unsupported_record' });
      for (const table of ['owner_reminders', 'owner_reminder_versions', 'reminder_deliveries', 'memories', 'conversations']) expect((await b.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n, `${what}: ${table}`).toBe(0);
    }
    // Tampered text without new checksums.
    const tampered = structuredClone(x);
    tampered.reminders![0]!.versions[0]!.text = 'Synthetic altered';
    const b = await setup();
    await expect(importArchive(b.ctx(), tampered)).rejects.toMatchObject({ code: 'checksum_mismatch' });
    // A host that already has a reminder is not empty.
    await b.create('Synthetic existing reminder', '2026-12-22', '09:00');
    await expect(importArchive(b.ctx(), x)).rejects.toMatchObject({ code: 'target_not_empty' });
  });

  it('an archive made before an erasure never restores the erased reminder on a host whose journal records the erasure', async () => {
    const a = await setup();
    const gone = await a.create(SECRET_WORDS, '2026-12-20', '09:00');
    const stays = await a.create('Synthetic reminder that stays', '2026-12-21', '09:00');
    const x = await exportArchive(a.ctx()); // made before the erasure: it still holds the text
    expect(JSON.stringify(x)).toContain(SECRET_WORDS);
    // A host whose deletion journal (kept in its own file, e.g. through a database rebuild) records that erasure.
    const b = await setup();
    await b.services.deletionJournal!.append({ kind: 'reminder', recordId: gone.id, ownerId: a.userId, phase: 'committed', deletedAt: b.clock.now() });
    const report = await importArchive(b.ctx(), JSON.parse(JSON.stringify(x)));
    expect(report).toMatchObject({ reminders: 1, skipped: { erasedReminders: 1 } });
    expect(((await b.json('GET', '/reminders')).body!['reminders'] as Reminder[]).map((r) => r.id)).toEqual([stays.id]);
    expect(await b.everything()).not.toContain('secret erasure words');
  });
});

describe('R6 reminders: migration 0035 on an existing database', () => {
  it('the ordinary migration refuses it; the guarded path applies it keeping every reminder row; reminders then work and erase', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evie-r6-0035-'));
    temps.push(dir);
    const upTo0034 = join(dir, 'migrations-0034');
    mkdirSync(upTo0034);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (/^\d{4}_.+\.sql$/.test(f) && f < '0035') copyFileSync(join(MIGRATIONS_DIR, f), join(upTo0034, f));
    const path = join(dir, 'evie.db');
    const pre = SqliteDatabase.open(path);
    migrateSqlite(pre, upTo0034);
    await pre.close();
    // Reminders written by the application on the 0034 schema (no erased_at, no previous_host yet).
    let t = Date.parse('2026-12-10T09:00:00.000Z');
    const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
    const old = createTestApp({ dbPath: path, migrate: false, overrides: { now: clock.now } });
    const call = client(old.app, await registerOwner(old.app));
    const made = ((await (await call('POST', '/reminders', { text: 'Synthetic written before 0035', date: '2026-12-10', time: '10:00', timeZone: 'UTC' })).json()) as { reminder: Reminder }).reminder;
    expect((await call('PATCH', `/reminders/${made.id}`, { expectedVersion: 1, text: 'Synthetic written before 0035, edited' })).status).toBe(200);
    await backgroundTick({ db: old.db, auditKeys: old.services.config.auditKeys, forcedOff: [] }, new Date('2026-12-10T10:00:00Z'));
    const rowsBefore = JSON.stringify([
      await old.db.all('SELECT rowid, * FROM owner_reminders ORDER BY rowid'),
      await old.db.all('SELECT rowid, * FROM owner_reminder_versions ORDER BY rowid'),
      await old.db.all('SELECT rowid, * FROM reminder_deliveries ORDER BY rowid'),
    ]);
    await old.db.close();

    const db = SqliteDatabase.open(path);
    expect(() => migrateSqlite(db, MIGRATIONS_DIR)).toThrow(RebuildRefused); // db:migrate never rebuilds a table with data
    expect(migrateSqlite(db, MIGRATIONS_DIR, { rebuild: { authorised: 'host_command' } }).applied).toEqual(['0035_owner_reminder_erasure.sql']);
    const strip = (rows: Record<string, unknown>[]) => rows.map(({ erased_at: _e, ...rest }) => rest);
    expect(JSON.stringify([
      strip(await db.all('SELECT rowid, * FROM owner_reminders ORDER BY rowid')),
      strip(await db.all('SELECT rowid, * FROM owner_reminder_versions ORDER BY rowid')),
      await db.all('SELECT rowid, * FROM reminder_deliveries ORDER BY rowid'),
    ])).toBe(rowsBefore);
    expect((await db.all<{ erased_at: string | null }>('SELECT erased_at FROM owner_reminders UNION ALL SELECT erased_at FROM owner_reminder_versions')).every((r) => r.erased_at === null)).toBe(true);
    await db.close();

    const after = createTestApp({ dbPath: path, migrate: false, overrides: { now: clock.now } });
    const again = client(after.app, await (await import('./helpers')).loginOwner(after.app));
    const got = ((await (await again('GET', `/reminders/${made.id}`)).json()) as { reminder: Reminder }).reminder;
    expect(got).toMatchObject({ text: 'Synthetic written before 0035, edited', version: 2, delivery: { state: 'sent' } });
    expect((await again('DELETE', `/reminders/${made.id}`)).status).toBe(204);
    expect(await after.db.all('SELECT text, text_ct FROM owner_reminder_versions WHERE reminder_id = ?', [made.id])).toEqual([
      { text: null, text_ct: null },
      { text: null, text_ct: null },
    ]);
  });
});

