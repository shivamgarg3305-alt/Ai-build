// Deletion journal (docs/ENCRYPTION.md section 12, decision 5; section 14 step 3). Synthetic data only.
// Covers: creation and verification; tampered, missing, reordered, duplicated and truncated entries; ordering under
// concurrency; refusal (fail closed) with no partial mutation; retry and interruption; owner isolation; re-applying
// deletions to an OLDER BACKUP FILE (resurrection prevention); key-version compatibility; audit consistency; no content
// in the journal; configuration rules.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorResponseSchema, securityStatusSchema } from '@assistant/shared';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendExchange } from '../src/assistant/conversations';
import { verifyAuditChain } from '../src/auth/audit';
import type { Database } from '../src/db/types';
import { loadConfig } from '../src/env';
import { DeletionJournal, JOURNAL_KINDS, attachDeletionJournal, entryMac, journaledDeletion, type JournalEntry } from '../src/journal/deletion-journal';
import { openNodeJournal } from '../src/journal/node-journal';
import { JournalReplayRefused, replayDeletions, selectForReplay } from '../src/journal/replay';
import { createMemory } from '../src/memory/vault';
import { JOURNAL_SECRET, SECRET, client, createTestApp, registerOwner, testJournal } from './helpers';

const temps: string[] = [];
afterAll(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'evie-journal-'));
  temps.push(d);
  return d;
};
const START = Date.parse('2026-12-04T09:00:00.000Z');
const MIN = 60_000;
const OWNER_STATED = { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'stated by the owner in EVIE' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('journal tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

async function setup(options: { dbPath?: string; journal?: DeletionJournal | null } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const journal = options.journal === undefined ? testJournal() : options.journal;
  const ctx = createTestApp({ ...(options.dbPath ? { dbPath: options.dbPath } : {}), overrides: { now: clock.now, deletionJournal: journal } });
  const token = await registerOwner(ctx.app);
  const call = client(ctx.app, token);
  const userId = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const vault = () => ({ db: ctx.services.db, auditKeys: ctx.services.config.auditKeys, userId, now: clock.now() });
  const memory = async (content: string, status: 'active' | 'candidate' = 'active') =>
    (await createMemory(vault(), { category: 'fact', content, evidence: OWNER_STATED as never, status, change: status === 'active' ? 'created' : 'captured' })).memory.id;
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const entity = async (type: string, title: string) => {
    const r = await json('POST', '/life/entities', { type, title });
    expect(r.status).toBe(201);
    return (r.body!['entity'] as { id: string }).id;
  };
  const link = async (from: string, to: string) => {
    const r = await json('POST', '/life/links', { from: { kind: 'entity', id: from }, to: { kind: 'entity', id: to }, relation: 'participated_in' });
    expect(r.status).toBe(201);
    return (r.body!['link'] as { id: string }).id;
  };
  const preference = async (text: string) => {
    const r = await json('POST', '/assistant/preferences', { text });
    expect(r.status).toBe(201);
    return (r.body!['preference'] as { id: string }).id;
  };
  const conversation = async (text: string) => {
    const id = crypto.randomUUID();
    await appendExchange(ctx.services.db, userId, { conversationId: id, create: true, userMessage: text, reply: { content: `Reply to ${text}`, metadata: {} } } as never, clock.now());
    return id;
  };
  const records = async () => {
    expect((await json('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(200);
    expect((await json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'read', state: 'enabled' })).status).toBe(200);
    expect((await json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
    return (await ctx.db.all<{ id: string }>("SELECT id FROM integration_records WHERE status = 'available' ORDER BY id")).map((r) => r.id);
  };
  const statusOf = async (table: string, id: string) => (await ctx.db.first<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, [id]))?.status ?? null;
  return { ...ctx, clock, call, json, userId, journal, vault, memory, entity, link, preference, conversation, records, statusOf };
}

const codeOf = (body: unknown) => errorResponseSchema.parse(body).error.code;
/** Simulates an attacker (or a fault) with direct write access to the journal file: the guard triggers are dropped. */
const unguard = async (j: DeletionJournal) => {
  for (const t of ['deletion_journal_no_update', 'deletion_journal_no_delete', 'deletion_journal_in_order', 'deletion_journal_head_forward', 'deletion_journal_head_no_delete']) await j.db.run(`DROP TRIGGER IF EXISTS ${t}`);
};
const journalOfLength = async (n: number) => {
  const j = testJournal();
  for (let i = 0; i < n; i++) await j.append({ kind: 'memory', recordId: `rec-${i}`, ownerId: 'owner-1', phase: i % 2 ? 'committed' : 'intent', deletedAt: new Date(START + i * MIN) });
  return j;
};

describe('deletion journal: creation and verification', () => {
  it('a deletion appends intent then committed, chained and signed, with ids and times only (no content)', async () => {
    const s = await setup();
    const id = await s.memory('Synthetic secret recipe for masala chai');
    expect((await s.json('DELETE', `/memories/${id}`)).status).toBe(204);
    const entries = await s.journal!.entries();
    expect(entries.map((e) => [e.seq, e.kind, e.record_id, e.owner_id, e.phase])).toEqual([
      [1, 'memory', id, s.userId, 'intent'],
      [2, 'memory', id, s.userId, 'committed'],
    ]);
    expect(entries[0]!.prev_mac).toBe('');
    expect(entries[1]!.prev_mac).toBe(entries[0]!.mac);
    expect(entries.every((e) => /^[0-9a-f]{64}$/.test(e.mac) && e.key_version === 'j1' && e.deleted_at === new Date(START).toISOString())).toBe(true);
    expect(Object.keys(entries[0]!).sort()).toEqual(['category', 'deleted_at', 'entry_id', 'evidence', 'evidence_class', 'format', 'generation', 'key_version', 'kind', 'mac', 'marker', 'origin', 'owner_id', 'phase', 'prev_mac', 'rebuild_id', 'record_id', 'recorded_at', 'seq']);
    // (generation: journal migration 0003, set on commitment markers only.)
    // Live entries are format 1: none of the rebuild columns is set.
    expect(entries.every((e) => e.format === 1 && e.generation === null && e.origin === null && e.evidence === null && e.rebuild_id === null && e.marker === null)).toBe(true);
    expect(await s.journal!.verify()).toEqual({ status: 'verified', entries: 2, failures: [] });
    // Nothing of the content reaches the journal's database.
    const dump = JSON.stringify(await s.journal!.db.all('SELECT * FROM deletion_journal')) + JSON.stringify(await s.journal!.db.all('SELECT * FROM deletion_journal_head'));
    expect(dump).not.toMatch(/masala|recipe|chai/i);
  });

  it('every deletion kind is journaled, through every route that deletes', async () => {
    const s = await setup();
    const m = await s.memory('Synthetic fact to delete');
    const c = await s.memory('Synthetic capture to reject', 'candidate');
    const person = await s.entity('person', 'Synthetic friend Asha');
    const trip = await s.entity('event', 'Synthetic school trip');
    const l = await s.link(person, trip);
    const other = await s.entity('event', 'Synthetic concert');
    const p = await s.preference('Keep answers brief.');
    const conv = await s.conversation('Synthetic hello');
    const [r1] = await s.records();
    expect((await s.json('DELETE', `/memories/${m}`)).status).toBe(204);
    expect((await s.json('POST', `/memories/${c}/reject`)).status).toBe(204);
    expect((await s.json('DELETE', `/life/links/${l}`)).status).toBe(204);
    expect((await s.json('DELETE', `/life/entities/${other}`)).status).toBe(204);
    expect((await s.json('DELETE', `/assistant/preferences/${p}`)).status).toBe(204);
    expect((await s.json('DELETE', `/assistant/conversations/${conv}`)).status).toBe(204);
    expect((await s.json('DELETE', `/integrations/records/${r1}`)).status).toBe(204);
    expect((await s.json('DELETE', '/integrations/mock_calendar/records')).status).toBe(200);
    // F6: a knowledge-library item.
    const item = ((await s.json('POST', '/library/notes', { title: 'Synthetic note', content: 'Synthetic note to delete' })).body as { item: { id: string } }).item;
    expect((await s.json('DELETE', `/library/${item.id}`)).status).toBe(204);
    // Principle 16: a recorded goal review.
    const review = ((await s.json('POST', '/goals/reviews', { kind: 'lifelong', period: 'lifelong', observations: 'Synthetic review' })).body as { review: { id: string } }).review;
    expect((await s.json('DELETE', `/goals/reviews/${review.id}`)).status).toBe(204);
    // R6: an owner reminder (erased for good).
    const reminder = ((await s.json('POST', '/reminders', { text: 'Synthetic reminder', date: '2030-01-01', time: '09:00', timeZone: 'UTC' })).body as { reminder: { id: string } }).reminder;
    expect((await s.json('DELETE', `/reminders/${reminder.id}`)).status).toBe(204);
    const committed = (await s.journal!.entries()).filter((e) => e.phase === 'committed');
    expect(new Set(committed.map((e) => e.kind))).toEqual(new Set(JOURNAL_KINDS));
    expect(committed.find((e) => e.kind === 'integration_records_provider')!.record_id).toBe('mock_calendar');
    expect((await s.journal!.verify()).status).toBe('verified');
  });

  it('nothing is journaled for a refused or absent deletion (not found, another owner, wrong state)', async () => {
    const s = await setup();
    expect((await s.json('DELETE', `/memories/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await s.json('DELETE', `/assistant/conversations/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await s.json('DELETE', `/assistant/preferences/${crypto.randomUUID()}`)).status).toBe(404);
    const m = await s.memory('Synthetic active memory');
    expect((await s.json('POST', `/memories/${m}/reject`)).status).toBe(409); // not a candidate
    expect(await s.journal!.entries()).toEqual([]);
  });

  it('a journal that was never written verifies empty, and its head is created on first use', async () => {
    const j = testJournal();
    await j.checkTail(); // creates the genesis head
    expect(await j.verify()).toEqual({ status: 'verified', entries: 0, failures: [] });
    // Verified BEFORE any use, a journal without a head is reported (startup creates the head first).
    expect(await testJournal().verify()).toEqual({ status: 'failed', entries: 0, failures: [{ code: 'head_mismatch' }] });
  });
});

describe('deletion journal: tamper evidence (verification never skips an entry)', () => {
  it('a modified entry (any field) is mac_invalid at its position', async () => {
    for (const [field, value] of [['record_id', 'another-record'], ['owner_id', 'another-owner'], ['kind', 'preference'], ['phase', 'committed'], ['deleted_at', '2020-01-01T00:00:00.000Z'], ['entry_id', crypto.randomUUID()]] as const) {
      const j = await journalOfLength(4);
      await unguard(j);
      await j.db.run(`UPDATE deletion_journal SET ${field} = ? WHERE seq = 3`, [value]);
      const v = await j.verify();
      expect(v.status, field).toBe('failed');
      expect(v.failures, field).toContainEqual({ code: 'mac_invalid', seq: 3 });
    }
  });

  it('a removed entry in the middle is a sequence_gap; removed at the end (truncation) is a head_mismatch', async () => {
    const middle = await journalOfLength(5);
    await unguard(middle);
    await middle.db.run('DELETE FROM deletion_journal WHERE seq = 2');
    // Reported once, where the gap is (positions after it cannot be trusted), and the head no longer matches.
    expect((await middle.verify()).failures).toEqual([{ code: 'sequence_gap', seq: 3 }, { code: 'head_mismatch' }]);
    const tail = await journalOfLength(5);
    await unguard(tail);
    await tail.db.run('DELETE FROM deletion_journal WHERE seq = 5');
    expect((await tail.verify()).failures).toEqual([{ code: 'head_mismatch' }]);
    // Moving the head back too (without the key) is still detected: its mac no longer matches.
    const both = await journalOfLength(5);
    await unguard(both);
    const prev = (await both.entries())[3]!;
    await both.db.run('DELETE FROM deletion_journal WHERE seq = 5');
    await both.db.run('UPDATE deletion_journal_head SET seq = 4, mac = ? WHERE id = 1', [prev.mac]);
    expect((await both.verify()).failures).toEqual([{ code: 'head_mismatch' }]);
  });

  it('the mac covers every field of the entry (and the domain), so no field can change unnoticed', async () => {
    const key = { id: 'j1', secret: JOURNAL_SECRET };
    const base = { seq: 3, entry_id: crypto.randomUUID(), kind: 'memory' as const, record_id: 'r', owner_id: 'o', phase: 'intent' as const, deleted_at: new Date(START).toISOString(), prev_mac: 'a'.repeat(64), key_version: 'j1' };
    const mac = await entryMac(key, base);
    for (const [field, value] of [['seq', 4], ['entry_id', crypto.randomUUID()], ['kind', 'preference'], ['record_id', 'r2'], ['owner_id', 'o2'], ['phase', 'committed'], ['deleted_at', new Date(START + 1).toISOString()], ['prev_mac', 'b'.repeat(64)], ['key_version', 'j2']] as const) {
      expect(await entryMac(key, { ...base, [field]: value }), field).not.toBe(mac);
    }
    expect(await entryMac(key, base)).toBe(mac);
  });

  it('a validly signed entry spliced in from another journal (same key) breaks the link (mac_invalid at that position)', async () => {
    const a = await journalOfLength(3);
    const b = await journalOfLength(3); // same key, different entries
    const foreign = (await b.entries())[2]!;
    await unguard(a);
    await a.db.run('DELETE FROM deletion_journal WHERE seq = 3');
    await a.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [foreign.seq, foreign.entry_id, foreign.kind, foreign.record_id, foreign.owner_id, foreign.phase, foreign.deleted_at, foreign.prev_mac, foreign.key_version, foreign.mac]);
    await a.db.run('UPDATE deletion_journal_head SET seq = ?, mac = ?, key_version = ?, head_mac = ? WHERE id = 1', ...[await b.db.first<{ seq: number; mac: string; key_version: string; head_mac: string }>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head')].map((h) => [h!.seq, h!.mac, h!.key_version, h!.head_mac]));
    expect((await a.verify()).failures).toEqual([{ code: 'mac_invalid', seq: 3 }]);
  });

  it('reordered entries break the chain (mac_invalid)', async () => {
    const j = await journalOfLength(4);
    await unguard(j);
    await j.db.run('UPDATE deletion_journal SET seq = 1000 WHERE seq = 2');
    await j.db.run('UPDATE deletion_journal SET seq = 2 WHERE seq = 3');
    await j.db.run('UPDATE deletion_journal SET seq = 3 WHERE seq = 1000');
    const v = await j.verify();
    expect(v.status).toBe('failed');
    expect(v.failures.map((f) => f.code)).toEqual(expect.arrayContaining(['mac_invalid']));
    expect(v.failures.some((f) => f.seq === 2)).toBe(true);
  });

  it('a duplicated (replayed) entry is detected: at a new position its mac fails, and the schema refuses an exact copy', async () => {
    const j = await journalOfLength(3);
    const first = (await j.entries())[0]!;
    // With the guards: an exact copy collides (seq / entry_id) and an out-of-order insert is refused.
    await expect(j.db.run('INSERT INTO deletion_journal SELECT * FROM deletion_journal WHERE seq = 1')).rejects.toThrow();
    await expect(j.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (4, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), first.kind, first.record_id, first.owner_id, first.phase, first.deleted_at, first.prev_mac, first.key_version, first.mac])).rejects.toThrow(/journal_out_of_order/);
    // Without the guards: the copy appended as entry 4 (head moved too) does not verify.
    await unguard(j);
    const head = (await j.entries())[2]!;
    await j.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (4, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), first.kind, first.record_id, first.owner_id, first.phase, first.deleted_at, head.mac, first.key_version, first.mac]);
    const v = await j.verify();
    expect(v.failures).toContainEqual({ code: 'mac_invalid', seq: 4 });
  });

  it('the schema keeps the journal append-only and the head forward-only', async () => {
    const j = await journalOfLength(2);
    await expect(j.db.run("UPDATE deletion_journal SET phase = 'committed' WHERE seq = 1")).rejects.toThrow(/journal_append_only/);
    await expect(j.db.run('DELETE FROM deletion_journal WHERE seq = 2')).rejects.toThrow(/journal_append_only/);
    await expect(j.db.run('DELETE FROM deletion_journal_head')).rejects.toThrow(/journal_append_only/);
    await expect(j.db.run('UPDATE deletion_journal_head SET seq = 1')).rejects.toThrow(/journal_head_forward_only/);
    await expect(j.db.run('UPDATE deletion_journal_head SET seq = 3')).rejects.toThrow(/journal_head_forward_only/); // no entry 3
    const head = (await j.db.first<{ mac: string }>('SELECT mac FROM deletion_journal_head'))!;
    // An entry must be the NEXT position and chained to the head (a skipped position is refused).
    await expect(j.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (4, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), 'memory', 'r', 'o', 'intent', new Date(START).toISOString(), head.mac, 'j1', 'c'.repeat(64)])).rejects.toThrow(/journal_out_of_order/);
    await expect(j.db.run('INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (3, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), 'memory', 'r', 'o', 'intent', new Date(START).toISOString(), 'd'.repeat(64), 'j1', 'c'.repeat(64)])).rejects.toThrow(/journal_out_of_order/);
    expect((await j.verify()).status).toBe('verified');
  });

  it('an entry signed by an unknown key version is reported as such, never skipped', async () => {
    const j = await journalOfLength(2);
    const stranger = new DeletionJournal(j.db, [{ id: 'j9', secret: 'another-journal-key-'.padEnd(48, '9') }]);
    const v = await stranger.verify();
    expect(v.status).toBe('failed');
    expect(v.failures).toEqual([{ code: 'unknown_key_version', seq: 1 }, { code: 'unknown_key_version', seq: 2 }, { code: 'unknown_key_version' }]);
  });

  it('a forged entry with the right shape but no key is mac_invalid', async () => {
    const j = await journalOfLength(2);
    const forger = new DeletionJournal(j.db, [{ id: 'j1', secret: 'not-the-journal-key-'.padEnd(48, 'f') }]);
    await expect(forger.append({ kind: 'memory', recordId: 'x', ownerId: 'owner-1', phase: 'intent', deletedAt: new Date(START) })).resolves.toBeTruthy(); // the schema cannot know the key
    const v = await j.verify();
    expect(v.failures).toContainEqual({ code: 'mac_invalid', seq: 3 });
  });
});

describe('deletion journal: refusal (fail closed, no partial mutation)', () => {
  it('no journal configured: 503 deletion_journal_unavailable for every deletion; the record is unchanged; excluding, reading and exporting still work', async () => {
    const s = await setup({ journal: null });
    const m = await s.memory('Synthetic kept memory');
    const p = await s.preference('Keep answers brief.');
    const before = await s.db.first('SELECT * FROM memories WHERE id = ?', [m]);
    const auditBefore = (await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n;
    for (const [method, path] of [['DELETE', `/memories/${m}`], ['DELETE', `/assistant/preferences/${p}`]] as const) {
      const r = await s.json(method, path);
      expect(r.status).toBe(503);
      expect(codeOf(r.body)).toBe('deletion_journal_unavailable');
    }
    expect(await s.db.first('SELECT * FROM memories WHERE id = ?', [m])).toEqual(before);
    expect(await s.statusOf('memories', m)).toBe('active');
    expect(await s.db.first('SELECT id FROM user_preferences WHERE id = ?', [p])).toBeTruthy();
    expect((await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n).toBe(auditBefore);
    expect((await s.json('PUT', `/memories/${m}/retrieval`, { excluded: true })).status).toBe(200);
    expect((await s.json('GET', `/memories/${m}`)).status).toBe(200);
    expect((await s.json('POST', '/memories/export/plaintext', { confirmation: 'EXPORT WITHOUT ENCRYPTION' })).status).toBe(200);
    const status = securityStatusSchema.parse((await s.json('GET', '/security/status')).body);
    expect(status.warnings.map((w) => w.code)).toContain('deletion_journal_unavailable');
  });

  it('a journal that fails integrity refuses every deletion (503 deletion_journal_integrity_failed) until it verifies again', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic memory A');
    const b = await s.memory('Synthetic memory B');
    expect((await s.json('DELETE', `/memories/${a}`)).status).toBe(204);
    await unguard(s.journal!);
    await s.journal!.db.run("UPDATE deletion_journal SET record_id = 'tampered' WHERE seq = 2");
    const r = await s.json('DELETE', `/memories/${b}`);
    expect(r.status).toBe(503);
    expect(codeOf(r.body)).toBe('deletion_journal_integrity_failed');
    expect(await s.statusOf('memories', b)).toBe('active');
    expect((await s.journal!.entries()).length).toBe(2); // no intent was appended
    // Sticky: even another kind is refused, and the security status says why (code only).
    const p = await s.preference('Keep answers brief.');
    expect(codeOf((await s.json('DELETE', `/assistant/preferences/${p}`)).body)).toBe('deletion_journal_integrity_failed');
    const status = securityStatusSchema.parse((await s.json('GET', '/security/status')).body);
    expect(status.warnings.find((w) => w.code === 'deletion_journal_integrity_failed')?.message).toMatch(/mac_invalid/);
    expect(JSON.stringify(status)).not.toContain(a);
  });

  it('a truncated tail (newest entry removed, head untouched) is caught by the tail check before the deletion', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic memory A');
    const b = await s.memory('Synthetic memory B');
    expect((await s.json('DELETE', `/memories/${a}`)).status).toBe(204);
    await unguard(s.journal!);
    await s.journal!.db.run('DELETE FROM deletion_journal WHERE seq = 2');
    expect(codeOf((await s.json('DELETE', `/memories/${b}`)).body)).toBe('deletion_journal_integrity_failed');
    expect(await s.statusOf('memories', b)).toBe('active');
  });

  it('a tampered head alone is caught by the tail check before the deletion', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic memory A');
    await unguard(s.journal!);
    await s.journal!.ensureHead(new Date(START));
    await s.journal!.db.run("UPDATE deletion_journal_head SET head_mac = ? WHERE id = 1", ['0'.repeat(64)]);
    expect(codeOf((await s.json('DELETE', `/memories/${a}`)).body)).toBe('deletion_journal_integrity_failed');
    expect(await s.statusOf('memories', a)).toBe('active');
  });

  it('an unwritable journal (its database fails) refuses the deletion with nothing deleted', async () => {
    const j = testJournal();
    const s = await setup({ journal: j });
    const a = await s.memory('Synthetic memory A');
    await j.checkTail();
    vi.spyOn(j.db, 'batch').mockRejectedValue(new Error('disk I/O error'));
    const r = await s.json('DELETE', `/memories/${a}`);
    expect(r.status).toBe(503);
    expect(codeOf(r.body)).toBe('deletion_journal_unavailable');
    expect(await s.statusOf('memories', a)).toBe('active');
  });

  it('an unreadable journal refuses the deletion (unavailable), with nothing deleted', async () => {
    const j = testJournal();
    const s = await setup({ journal: j });
    const a = await s.memory('Synthetic memory A');
    vi.spyOn(j.db, 'first').mockRejectedValue(new Error('database is locked'));
    expect(codeOf((await s.json('DELETE', `/memories/${a}`)).body)).toBe('deletion_journal_unavailable');
    expect(await s.statusOf('memories', a)).toBe('active');
  });
});

describe('deletion journal: ordering, retry and interruption', () => {
  it('concurrent deletions get distinct, contiguous positions and the chain verifies', async () => {
    const s = await setup();
    const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => s.memory(`Synthetic concurrent memory ${i}`)));
    const results = await Promise.all(ids.map((id) => s.json('DELETE', `/memories/${id}`)));
    expect(results.map((r) => r.status)).toEqual(ids.map(() => 204));
    const entries = await s.journal!.entries();
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    expect(entries.length).toBe(12);
    for (const id of ids) {
      const mine = entries.filter((e) => e.record_id === id);
      expect(mine.map((e) => e.phase)).toEqual(['intent', 'committed']); // intent always before committed
    }
    expect((await s.journal!.verify()).status).toBe('verified');
  });

  it('append retries when another append took the position, and gives up as unavailable (never out of order)', async () => {
    const j = testJournal();
    await j.checkTail();
    const real = j.db.batch.bind(j.db);
    let failures = 2;
    vi.spyOn(j.db, 'batch').mockImplementation(async (statements) => {
      if (failures-- > 0) throw new Error('journal_out_of_order');
      return real(statements);
    });
    const e = await j.append({ kind: 'memory', recordId: 'r', ownerId: 'o', phase: 'intent', deletedAt: new Date(START) });
    expect(e.seq).toBe(1);
    failures = 99;
    await expect(j.append({ kind: 'memory', recordId: 'r', ownerId: 'o', phase: 'committed', deletedAt: new Date(START) })).rejects.toMatchObject({ code: 'deletion_journal_unavailable' });
    expect((await j.verify()).status).toBe('verified');
  });

  it('an interruption after the intent leaves the intent (the record unchanged); a retry completes it', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic memory A');
    // The primary deletion fails after the intent was written (for example the server stopped).
    await expect(journaledDeletion(s.services.db, { kind: 'memory', recordId: a, ownerId: s.userId }, s.clock.now(), async () => {
      throw new Error('process stopped');
    })).rejects.toThrow('process stopped');
    expect((await s.journal!.entries()).map((e) => e.phase)).toEqual(['intent']);
    expect(await s.statusOf('memories', a)).toBe('active');
    expect((await s.json('DELETE', `/memories/${a}`)).status).toBe(204);
    expect((await s.journal!.entries()).map((e) => e.phase)).toEqual(['intent', 'intent', 'committed']);
    expect((await s.journal!.verify()).status).toBe('verified');
  });

  it('a lost committed append keeps the deletion (it happened) and its intent, which a restore re-applies', async () => {
    const j = testJournal();
    const s = await setup({ journal: j });
    const a = await s.memory('Synthetic memory A');
    const real = j.append.bind(j);
    vi.spyOn(j, 'append').mockImplementation(async (entry) => {
      if (entry.phase === 'committed') throw new Error('journal disk full');
      return real(entry);
    });
    expect((await s.json('DELETE', `/memories/${a}`)).status).toBe(204);
    expect(await s.statusOf('memories', a)).toBe('deleted');
    expect((await j.entries()).map((e) => e.phase)).toEqual(['intent']);
    expect(selectForReplay(await j.entries(), new Date(START + 60 * MIN)).map((e) => e.record_id)).toEqual([a]);
  });

  it('a conflicting (not applied) deletion records the intent only', async () => {
    const s = await setup();
    const m = await s.memory('Synthetic memory');
    const conv = await s.conversation('Synthetic hello');
    const done = await journaledDeletion(s.services.db, { kind: 'conversation', recordId: conv, ownerId: s.userId }, s.clock.now(), async () => false, (r) => r);
    expect(done).toBe(false);
    expect((await s.journal!.entries()).map((e) => e.phase)).toEqual(['intent']);
    expect(await s.statusOf('memories', m)).toBe('active');
  });
});

describe('deletion journal: re-applying deletions to an older backup (resurrection prevention)', () => {
  /** A file-backed EVIE with one of everything, a backup taken, then deletions after the backup. */
  async function scenario() {
    const dir = tempDir();
    const live = join(dir, 'live.db');
    const backup = join(dir, 'backup.db');
    const journalDir = join(tempDir(), 'journal');
    const config = loadConfig({ NODE_ENV: 'test', SESSION_SECRET: SECRET, DELETION_JOURNAL_KEYS: `j1:${JOURNAL_SECRET}`, DELETION_JOURNAL_PATH: join(journalDir, 'deletion-journal.db'), DATABASE_PATH: live });
    const journal = (await openNodeJournal(config, new Date(START)))!;
    const s = await setup({ dbPath: live, journal });
    const deletedBeforeBackup = await s.memory('Synthetic memory deleted BEFORE the backup');
    expect((await s.json('DELETE', `/memories/${deletedBeforeBackup}`)).status).toBe(204);
    const ids = {
      memory: await s.memory('Synthetic memory deleted after the backup'),
      kept: await s.memory('Synthetic memory never deleted'),
      candidate: await s.memory('Synthetic capture rejected after the backup', 'candidate'),
      person: await s.entity('person', 'Synthetic friend Asha'),
      trip: await s.entity('event', 'Synthetic school trip'),
      concert: await s.entity('event', 'Synthetic concert'),
      preference: await s.preference('Keep answers brief.'),
      conversation: await s.conversation('Synthetic hello'),
      records: await s.records(),
    };
    const link = await s.link(ids.person, ids.trip);
    s.clock.advance(MIN);
    // The backup (a consistent copy of the primary database ONLY; the journal is a separate file elsewhere).
    await s.db.run(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    const backupAt = s.clock.now();
    s.clock.advance(MIN);
    expect((await s.json('DELETE', `/memories/${ids.memory}`)).status).toBe(204);
    expect((await s.json('POST', `/memories/${ids.candidate}/reject`)).status).toBe(204);
    expect((await s.json('DELETE', `/life/links/${link}`)).status).toBe(204);
    expect((await s.json('DELETE', `/life/entities/${ids.concert}`)).status).toBe(204);
    expect((await s.json('DELETE', `/assistant/preferences/${ids.preference}`)).status).toBe(204);
    expect((await s.json('DELETE', `/assistant/conversations/${ids.conversation}`)).status).toBe(204);
    expect((await s.json('DELETE', `/integrations/records/${ids.records[0]}`)).status).toBe(204);
    return { s, dir, live, backup, backupAt, journal, ids, link, deletedBeforeBackup, journalPath: config.deletionJournal.path! };
  }

  /** The restored database, opened the way the app opens one (content keys attached), with NO journal of its own. */
  function restored(path: string) {
    const r = createTestApp({ dbPath: path, migrate: false, overrides: { deletionJournal: null } });
    return r;
  }

  it('the backup alone resurrects deleted records; re-applying the journal erases them again, and only them', async () => {
    const { s, backup, backupAt, journal, ids, link } = await scenario();
    const r = restored(backup);
    const at = async (table: string, id: string) => (await r.db.first<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, [id]))?.status ?? null;
    // Without the journal the deletions are lost:
    expect(await at('memories', ids.memory)).toBe('active');
    expect((await r.db.first<{ content: string }>('SELECT content FROM memories WHERE id = ?', [ids.memory]))!.content).toContain('deleted after the backup');
    expect(await r.db.first('SELECT id FROM conversations WHERE id = ?', [ids.conversation])).toBeTruthy();
    const report = await replayDeletions({ db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId }, journal, backupAt);
    expect(report).toMatchObject({ status: 'completed', otherOwner: 0 });
    expect(report.applied).toBe(7);
    expect(await at('memories', ids.memory)).toBe('deleted');
    expect((await r.db.first<{ content: string }>('SELECT content FROM memories WHERE id = ?', [ids.memory]))!.content).toBe('');
    expect(await r.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM memory_versions WHERE memory_id = ? AND content <> ''", [ids.memory])).toEqual({ n: 0 });
    expect(await at('memories', ids.candidate)).toBe('rejected');
    expect(await at('life_links', link)).toBe('deleted');
    expect(await at('life_entities', ids.concert)).toBe('deleted');
    expect(await r.db.first('SELECT id FROM user_preferences WHERE id = ?', [ids.preference])).toBeNull();
    expect(await r.db.first('SELECT id FROM conversations WHERE id = ?', [ids.conversation])).toBeNull();
    expect(await r.db.first('SELECT id FROM messages WHERE conversation_id = ?', [ids.conversation])).toBeNull();
    expect(await at('integration_records', ids.records[0]!)).toBe('deleted');
    // Untouched: what the owner never deleted.
    expect(await at('memories', ids.kept)).toBe('active');
    expect(await at('life_entities', ids.person)).toBe('active');
    expect(await at('life_entities', ids.trip)).toBe('active');
    for (const id of ids.records.slice(1)) expect(await at('integration_records', id)).toBe('available');
    // Re-applying wrote no journal entries of its own.
    expect((await journal.entries()).length).toBe(16);
    // The restored database's audit chain records each re-applied deletion and still verifies.
    expect((await verifyAuditChain(r.db, r.services.config.auditKeys)).status).toBe('verified');
    expect((await r.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'memory.deleted'"))!.n).toBe(2); // the pre-backup one, and the replay
  });

  it('idempotent: a second run (or a run resumed after an interruption) applies nothing new', async () => {
    const { s, backup, backupAt, journal } = await scenario();
    const r = restored(backup);
    const target = { db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId };
    const first = await replayDeletions(target, journal, backupAt);
    expect(first.applied).toBe(7);
    const auditAfterFirst = (await r.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n;
    const second = await replayDeletions(target, journal, backupAt);
    expect(second).toMatchObject({ status: 'completed', applied: 0 });
    expect(second.alreadyApplied + second.notPresent).toBe(second.selected);
    expect((await r.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs'))!.n).toBe(auditAfterFirst);
  });

  it('an interrupted run stops at the failing entry (reported, not skipped) and a re-run completes', async () => {
    const { s, backup, backupAt, journal } = await scenario();
    const r = restored(backup);
    const target = { db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId };
    const realRun = r.db.run.bind(r.db);
    let fail = true;
    vi.spyOn(r.db, 'run').mockImplementation(async (sql, params) => {
      if (fail && /DELETE FROM user_preferences/.test(sql)) throw Object.assign(new Error('database is locked'), {});
      return realRun(sql, params);
    });
    const first = await replayDeletions(target, journal, backupAt);
    expect(first.status).toBe('failed');
    expect(first.failure).toMatchObject({ code: 'replay_error' });
    expect(typeof first.failure!.seq).toBe('number');
    expect(first.applied).toBeLessThan(7);
    fail = false;
    const second = await replayDeletions(target, journal, backupAt);
    expect(second.status).toBe('completed');
    expect(first.applied + second.applied).toBe(7);
  });

  it('a journal that does not verify re-applies NOTHING (fail closed)', async () => {
    const { s, backup, backupAt, journal, ids, journalPath } = await scenario();
    await unguard(journal);
    await journal.db.run('DELETE FROM deletion_journal WHERE seq = (SELECT MAX(seq) FROM deletion_journal)'); // drop the newest entry
    const r = restored(backup);
    const before = await r.db.all('SELECT id, status FROM memories ORDER BY id');
    await expect(replayDeletions({ db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId }, journal, backupAt)).rejects.toBeInstanceOf(JournalReplayRefused);
    expect(await r.db.all('SELECT id, status FROM memories ORDER BY id')).toEqual(before);
    expect((await r.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [ids.memory]))!.status).toBe('active');
    expect(readFileSync(journalPath).length).toBeGreaterThan(0);
  });

  it('owner isolation: another owner\'s journaled deletions are counted and never applied', async () => {
    const { s, backup, backupAt, journal, ids } = await scenario();
    // A journaled deletion that names the same record but another owner (e.g. a journal shared by mistake).
    await journal.append({ kind: 'memory', recordId: ids.kept, ownerId: 'another-owner', phase: 'committed', deletedAt: new Date(backupAt.getTime() + 5 * MIN) });
    const r = restored(backup);
    const report = await replayDeletions({ db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId }, journal, backupAt);
    expect(report.otherOwner).toBe(1);
    expect((await r.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [ids.kept]))!.status).toBe('active');
    // And bound to another owner, nothing of this owner is applied.
    const second = join(tempDir(), 'second-restore.db');
    copyFileSync(backup, second); // a fresh restore of the same backup
    const r2 = restored(second);
    const other = await replayDeletions({ db: r2.services.db, auditKeys: r2.services.config.auditKeys, ownerId: 'another-owner' }, journal, backupAt);
    expect(other.applied).toBe(0);
    expect((await r2.db.first<{ status: string }>('SELECT status FROM memories WHERE id = ?', [ids.memory]))!.status).toBe('active');
  });

  it('a provider-wide deletion re-applied erases only records that existed when the owner deleted them', async () => {
    const { s, backup, backupAt, journal } = await scenario();
    s.clock.advance(MIN);
    expect((await s.json('DELETE', '/integrations/mock_calendar/records')).status).toBe(200);
    const r = restored(backup);
    // A record created (in the restored database) after that deletion is not the owner's deleted data.
    const later = new Date(s.clock.now().getTime() + 10 * MIN).toISOString();
    const template = (await r.db.first<Record<string, unknown>>("SELECT * FROM integration_records WHERE status = 'available' LIMIT 1"))!;
    const fresh = { ...template, id: crypto.randomUUID(), external_id: 'synthetic-later', created_at: later, updated_at: later };
    await r.db.run(`INSERT INTO integration_records (${Object.keys(fresh).join(', ')}) VALUES (${Object.keys(fresh).map(() => '?').join(', ')})`, Object.values(fresh) as never);
    await replayDeletions({ db: r.services.db, auditKeys: r.services.config.auditKeys, ownerId: s.userId }, journal, backupAt);
    const rows = await r.db.all<{ id: string; status: string }>('SELECT id, status FROM integration_records');
    expect(rows.find((x) => x.id === fresh.id)!.status).toBe('available');
    expect(rows.filter((x) => x.id !== fresh.id).every((x) => x.status === 'deleted')).toBe(true);
  });

  it('selection: committed at or after the backup, and every intent, once per deletion, in journal order', () => {
    const at = (min: number) => new Date(START + min * MIN).toISOString();
    const e = (seq: number, record: string, phase: 'intent' | 'committed', min: number): JournalEntry => ({ seq, entry_id: `e${seq}`, kind: 'memory', record_id: record, owner_id: 'o', phase, deleted_at: at(min), prev_mac: '', key_version: 'j1', mac: '' });
    const entries = [e(1, 'old', 'intent', 0), e(2, 'old', 'committed', 0), e(3, 'stuck', 'intent', 1), e(4, 'edge', 'intent', 10), e(5, 'edge', 'committed', 10), e(6, 'new', 'intent', 20), e(7, 'new', 'committed', 20)];
    expect(selectForReplay(entries, new Date(START + 10 * MIN)).map((x) => [x.seq, x.record_id])).toEqual([[1, 'old'], [3, 'stuck'], [4, 'edge'], [6, 'new']]);
    expect(selectForReplay(entries.filter((x) => x.phase === 'committed'), new Date(START + 10 * MIN)).map((x) => x.record_id)).toEqual(['edge', 'new']);
  });
});

describe('deletion journal: keys, configuration and status', () => {
  it('key rotation: new entries use the first key; older entries verify with the retained key; removing it is reported', async () => {
    const old = { id: 'j1', secret: JOURNAL_SECRET };
    const next = { id: 'j2', secret: 'test-journal-key-two-'.padEnd(48, '2') };
    const j = testJournal([old]);
    await j.append({ kind: 'memory', recordId: 'a', ownerId: 'o', phase: 'intent', deletedAt: new Date(START) });
    const rotated = new DeletionJournal(j.db, [next, old]);
    await rotated.checkTail();
    const e = await rotated.append({ kind: 'memory', recordId: 'a', ownerId: 'o', phase: 'committed', deletedAt: new Date(START) });
    expect(e.key_version).toBe('j2');
    expect((await rotated.verify()).status).toBe('verified');
    const retiredTooSoon = new DeletionJournal(j.db, [next]);
    await expect(retiredTooSoon.checkTail()).resolves.toBeUndefined(); // the tail (newest entry, head) is j2...
    expect((await retiredTooSoon.verify()).failures).toEqual([{ code: 'unknown_key_version', seq: 1 }]); // ...the full walk is not
    await expect(retiredTooSoon.checkTail()).rejects.toMatchObject({ code: 'deletion_journal_integrity_failed' }); // and deleting pauses
  });

  it('the status reports the journal key versions and the entries they signed; a missing version is critical', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic memory A');
    expect((await s.json('DELETE', `/memories/${a}`)).status).toBe(204);
    const status = securityStatusSchema.parse((await s.json('GET', '/security/status')).body);
    const row = status.keys.find((k) => k.name === 'DELETION_JOURNAL_KEYS')!;
    expect(row).toMatchObject({ configured: true, versions: [{ id: 'j1', current: true, inUse: 2 }], missingVersions: [] });
    expect(status.warnings.some((w) => w.code.startsWith('deletion_journal'))).toBe(false);
    expect(JSON.stringify(status)).not.toContain(JOURNAL_SECRET);
  });

  it('configuration: its own keys (reuse refused) and its own directory (the database directory refused)', () => {
    const base = { NODE_ENV: 'test', SESSION_SECRET: SECRET };
    const fails = (env: Record<string, string>, pattern: RegExp) => expect(() => loadConfig({ ...base, ...env })).toThrow(pattern);
    fails({ DELETION_JOURNAL_KEYS: `j1:${SECRET}` }, /DELETION_JOURNAL_KEYS/);
    fails({ DELETION_JOURNAL_KEYS: `j1:${JOURNAL_SECRET}`, AUDIT_KEYS: `a1:${JOURNAL_SECRET}` }, /DELETION_JOURNAL_KEYS|AUDIT_KEYS/);
    fails({ DELETION_JOURNAL_PATH: './data/assistant.db', DATABASE_PATH: 'data/assistant.db' }, /must not be the database file/);
    fails({ DELETION_JOURNAL_PATH: 'data/journal.db', DATABASE_PATH: './data/assistant.db' }, /different directory/);
    const ok = loadConfig({ ...base, DELETION_JOURNAL_KEYS: `j1:${JOURNAL_SECRET}`, DELETION_JOURNAL_PATH: './journal/deletion-journal.db', DATABASE_PATH: './data/assistant.db' });
    expect(ok.deletionJournal).toEqual({ keys: [{ id: 'j1', secret: JOURNAL_SECRET }], path: './journal/deletion-journal.db' });
    expect(loadConfig(base).deletionJournal).toEqual({ keys: [], path: null });
  });

  it('the Node journal: not configured is null (deletion refused); configured opens its own file and survives a restart', async () => {
    expect(await openNodeJournal({ deletionJournal: { keys: [], path: '/x/j.db' } })).toBeNull();
    expect(await openNodeJournal({ deletionJournal: { keys: [{ id: 'j1', secret: JOURNAL_SECRET }], path: null } })).toBeNull();
    const path = join(tempDir(), 'nested', 'deletion-journal.db');
    const cfg = { deletionJournal: { keys: [{ id: 'j1', secret: JOURNAL_SECRET }], path } };
    const first = (await openNodeJournal(cfg))!;
    await first.append({ kind: 'preference', recordId: 'p', ownerId: 'o', phase: 'intent', deletedAt: new Date(START) });
    const reopened = (await openNodeJournal(cfg))!;
    expect(await reopened.verify()).toEqual({ status: 'verified', entries: 1, failures: [] });
  });

  it('the journal travels with database handles copied by spreading (like the content keys)', () => {
    const j = testJournal();
    const db = { driver: 'sqlite' } as unknown as Database;
    attachDeletionJournal(db, j);
    const copy = { ...db };
    return expect(journaledDeletion(copy, { kind: 'memory', recordId: 'r', ownerId: 'o' }, new Date(START), async () => 'ran')).resolves.toBe('ran');
  });
});

// The temp database copy is only ever read through the app's own code; this guards the helper itself.
it('backup copies are separate files (the journal is never inside them)', async () => {
  const dir = tempDir();
  const a = join(dir, 'a.db');
  const s = await setup({ dbPath: a });
  await s.db.run(`VACUUM INTO '${join(dir, 'b.db')}'`);
  copyFileSync(join(dir, 'b.db'), join(dir, 'c.db'));
  const tables = await createTestApp({ dbPath: join(dir, 'c.db'), migrate: false }).db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'deletion_journal%'");
  expect(tables).toEqual([]);
});
