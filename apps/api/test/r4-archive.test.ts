// R4 reliability and continuity (docs/ARCHIVE.md, docs/CONTINUITY.md): the whole-archive export, and a full restore of
// the archive onto a NEW host from the export alone. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { PLAINTEXT_EXPORT_CONFIRMATION, type EvieArchive } from '@assistant/shared';
import { appendExchange } from '../src/assistant/conversations';
import { addPreference } from '../src/assistant/store';
import { ArchiveImportError, exportArchive, importArchive } from '../src/continuity/archive';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { FIELD_REGISTRY, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { ExportError, openExport } from '../src/crypto/export-envelope';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { createMemory } from '../src/memory/vault';
import { PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit } from './commitment-fixture';

vi.setConfig({ testTimeout: 120_000 });
const START = Date.parse('2026-12-10T09:00:00.000Z');
const PASSPHRASE = 'synthetic archive passphrase 1';

/** A host: a fresh EVIE installation with its registered owner, optionally with encrypted storage (and committed). */
async function host(options: { encrypt?: boolean; commit?: boolean } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, ...(options.encrypt ? { env: { CONTENT_WRAP_KEYS: `w1:${secret}` } } : {}) });
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  if (options.encrypt) {
    const auditKeys = app.services.config.auditKeys;
    const keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [await importServerWrappingKey('w1', secret)] }, generateRecoveryKey());
    const bctx = { db: app.db, auditKeys, userId, now: clock.now() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    expect((await verifyBackfill(bctx, keys)).ok).toBe(true);
    if (options.commit) await syntheticCommit(app.db, auditKeys, clock.now());
  }
  const ctx = () => ({ db: app.db, userId, auditKeys: app.services.config.auditKeys, now: clock.now() });
  return { ...app, clock, json, userId, ctx };
}

/** A varied synthetic archive: corrections, every status, exclusion, sharing, captures, links, history, tombstones. */
async function fill(a: Awaited<ReturnType<typeof host>>) {
  const ok = (r: { status: number; body: unknown }, what: string) => expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
  // Conversations (stored as the assistant stores them) and preferences.
  const conv = crypto.randomUUID();
  const first = (await appendExchange(a.db, a.userId, { conversationId: conv, create: true, userMessage: 'Synthetic question about the garden', reply: { content: 'Synthetic answer about the garden', metadata: { complete: true } } }, a.clock.now()))!;
  a.clock.advance(1000);
  await appendExchange(a.db, a.userId, { conversationId: conv, create: false, userMessage: 'Synthetic follow-up', reply: { content: 'Synthetic cut-off reply', metadata: { complete: false, finishReason: 'length' } } }, a.clock.now());
  await appendExchange(a.db, a.userId, { conversationId: crypto.randomUUID(), create: true, userMessage: 'Synthetic second conversation', reply: { content: 'Synthetic second reply', metadata: {} } }, a.clock.now());
  ok(await a.json('PATCH', `/assistant/conversations/${conv}`, { title: 'Synthetic renamed garden talk' }), 'rename');
  await addPreference(a.db, a.userId, 'Synthetic preference: short answers', a.clock.now());
  // Memories.
  const ev = { kind: 'owner_stated', confidence: 'high' };
  const m1 = (await a.json('POST', '/memories', { category: 'fact', content: 'Synthetic lives in Pune', subject: 'home', attribute: 'city', evidence: ev, eventTime: { value: '2019', precision: 'year' } })).body!['memory'];
  a.clock.advance(1000);
  ok(await a.json('POST', `/memories/${m1.id}/corrections`, { content: 'Synthetic lives in Nagpur', reason: 'Synthetic move' }), 'correct');
  const m2 = (await a.json('POST', '/memories', { category: 'preference', content: 'Synthetic likes masala chai', evidence: { kind: 'source_documented', confidence: 'high', sourceRef: 'Synthetic recipe card' } })).body!['memory'];
  ok(await a.json('POST', `/memories/${m2.id}/status`, { status: 'outdated' }), 'outdated');
  ok(await a.json('PUT', `/memories/${m2.id}/retrieval`, { excluded: true }), 'exclude');
  ok(await a.json('PUT', `/memories/${m2.id}/sharing`, { sharing: 'family' }), 'share');
  const m3 = (await a.json('POST', '/memories', { category: 'fact', content: 'Synthetic memory to delete', evidence: ev })).body!['memory'];
  ok(await a.json('DELETE', `/memories/${m3.id}`), 'delete memory');
  await createMemory({ ...a.ctx(), auditKeys: a.services.config.auditKeys }, {
    category: 'routine', content: 'Synthetic captured candidate', subject: null, attribute: null, eventTime: null, status: 'candidate', change: 'captured',
    evidence: { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: `conversation ${conv}` }, conversationId: conv, messageId: first.userMessageId, basis: [] },
  });
  const interp = (await a.json('POST', '/memories', { category: 'lesson', content: 'Synthetic interpretation of the move', evidence: { kind: 'ai_interpretation', confidence: 'medium', basis: [m1.id] } })).body!['memory'];
  // Life records.
  const p = (await a.json('POST', '/life/entities', { type: 'person', title: 'Synthetic grandparent', note: 'Synthetic note', effectiveTime: { value: '1931', precision: 'year' }, evidence: ev })).body!['entity'];
  const g = (await a.json('POST', '/life/entities', { type: 'goal', title: 'Synthetic learn to swim', details: { horizon: 'short' }, evidence: ev })).body!['entity'];
  ok(await a.json('POST', `/life/entities/${g.id}/versions`, { change: 'progress', details: { progress: 50 }, note: 'Synthetic half way', evidence: ev }), 'progress');
  ok(await a.json('POST', `/life/entities/${g.id}/versions`, { change: 'corrected', title: 'Synthetic learn to swim well', evidence: ev }), 'correct life');
  ok(await a.json('POST', `/life/entities/${p.id}/status`, { status: 'disputed' }), 'dispute');
  ok(await a.json('PUT', `/life/entities/${p.id}/sharing`, { sharing: 'family' }), 'share life');
  const place = (await a.json('POST', '/life/entities', { type: 'place', title: 'Synthetic village', evidence: ev })).body!['entity'];
  const gone = (await a.json('POST', '/life/entities', { type: 'place', title: 'Synthetic place to delete', evidence: ev })).body!['entity'];
  const l1 = (await a.json('POST', '/life/links', { from: { kind: 'entity', id: p.id }, to: { kind: 'entity', id: place.id }, relation: 'relates_to', note: 'Synthetic link note' })).body!['link'];
  ok(await a.json('POST', `/life/links/${l1.id}/corrections`, { relation: 'influenced', evidence: ev }), 'correct link');
  const l2 = (await a.json('POST', '/life/links', { from: { kind: 'memory', id: interp.id }, to: { kind: 'entity', id: place.id }, relation: 'relates_to' })).body!['link'];
  ok(await a.json('POST', `/life/links/${l2.id}/status`, { status: 'outdated' }), 'link status');
  ok(await a.json('POST', '/life/links', { from: { kind: 'entity', id: gone.id }, to: { kind: 'entity', id: place.id }, relation: 'relates_to' }), 'link to delete');
  ok(await a.json('DELETE', `/life/entities/${gone.id}`), 'delete entity');
  // R6: owner reminders: edited, completed, cancelled, and one erased for good (never exported).
  const r1 = (await a.json('POST', '/reminders', { text: 'Synthetic reminder: water the garden', date: '2026-12-20', time: '09:00', timeZone: 'Europe/London' })).body!['reminder'];
  ok(await a.json('PATCH', `/reminders/${r1.id}`, { expectedVersion: 1, text: 'Synthetic reminder: water the garden and the pots', time: '09:30' }), 'edit reminder');
  const r2 = (await a.json('POST', '/reminders', { text: 'Synthetic reminder: renew the card', date: '2026-12-11', time: '10:00', timeZone: 'Asia/Kolkata' })).body!['reminder'];
  ok(await a.json('POST', `/reminders/${r2.id}/complete`, { expectedVersion: 1 }), 'complete reminder');
  const r3 = (await a.json('POST', '/reminders', { text: 'Synthetic reminder: cancelled call', date: '2026-12-12', time: '18:00', timeZone: 'UTC' })).body!['reminder'];
  ok(await a.json('POST', `/reminders/${r3.id}/cancel`, { expectedVersion: 1 }), 'cancel reminder');
  const r4 = (await a.json('POST', '/reminders', { text: 'Synthetic reminder: erased words', date: '2026-12-13', time: '08:00', timeZone: 'UTC' })).body!['reminder'];
  ok(await a.json('DELETE', `/reminders/${r4.id}`), 'erase reminder');
}

const live = (x: EvieArchive) => ({
  memories: x.memory.memories.filter((m) => !['deleted', 'rejected'].includes(m.status)),
  entities: x.life.entities.filter((e) => e.status !== 'deleted'),
  links: x.life.links.filter((l) => l.status !== 'deleted'),
  conversations: x.conversations,
  preferences: x.preferences,
  reminders: x.reminders ?? [],
});

describe('R4: the whole-archive export', () => {
  it('holds memories, life records, links, conversations and preferences; encrypted by default; plaintext only deliberately', async () => {
    const a = await host();
    await fill(a);
    // A recent password is needed; the default is encrypted and opens with the passphrase alone.
    a.clock.advance(11 * 60_000);
    expect((await a.json('POST', '/archive/export', { passphrase: PASSPHRASE })).status).toBe(403);
    expect((await a.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    const sealed = await a.json('POST', '/archive/export', { passphrase: PASSPHRASE });
    expect(sealed.status).toBe(200);
    expect(sealed.body).toMatchObject({ format: 'evie-encrypted-export', content: 'evie-archive', kdf: 'PBKDF2-SHA256' });
    expect(JSON.stringify(sealed.body)).not.toContain('Synthetic');
    const { archive } = await openExport(sealed.body, PASSPHRASE);
    const x = archive as unknown as EvieArchive;
    expect(x.conversations.map((c) => c.messages.length)).toEqual([4, 2]);
    expect(x.conversations[0]!.title).toBe('Synthetic renamed garden talk');
    expect(x.conversations[0]!.messages[3]).toMatchObject({ seq: 4, role: 'assistant', content: 'Synthetic cut-off reply', metadata: { complete: false } });
    expect(x.preferences.map((p) => p.text)).toEqual(['Synthetic preference: short answers']);
    expect(x.memory.memories).toHaveLength(5);
    expect(x.life.entities).toHaveLength(4);
    await expect(openExport(sealed.body, 'wrong passphrase entirely')).rejects.toThrow(ExportError);
    // A tampered inner archive fails its checksum.
    const tampered = { ...x, preferences: [{ ...x.preferences[0]!, text: 'Synthetic altered' }] };
    await expect(importArchive(a.ctx(), tampered)).rejects.toMatchObject({ code: 'checksum_mismatch' });
    // Plaintext needs the typed phrase.
    expect((await a.json('POST', '/archive/export/plaintext', {})).status).toBe(400);
    const plain = await a.json('POST', '/archive/export/plaintext', { confirmation: PLAINTEXT_EXPORT_CONFIRMATION });
    expect(plain.body).toMatchObject({ format: 'evie-archive', formatVersion: 1 });
    // Audited with format and counts only.
    const audit = await a.db.all<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'archive.exported' ORDER BY chain_seq");
    expect(audit.map((r) => JSON.parse(r.metadata).format)).toEqual(['encrypted', 'plaintext']);
    expect(JSON.parse(audit[0]!.metadata)).toMatchObject({ conversations: 2, messages: 6, memories: 5, lifeRecords: 4, preferences: 1 });
    expect(audit.map((r) => r.metadata).join('')).not.toContain('Synthetic');
  });
});

describe('R4: a full restore onto a new host from the export alone', () => {
  for (const target of [{ encrypt: false }, { encrypt: true, commit: true }] as const) {
    it(`export -> import on a new host (${target.encrypt ? 'encrypted, committed' : 'plaintext'}) -> export: every live record identical`, async () => {
      const a = await host({ encrypt: true });
      await fill(a);
      const exported = await exportArchive(a.ctx());
      const sealed = (await a.json('POST', '/archive/export', { passphrase: PASSPHRASE })).body!;
      // The new host knows nothing of the old one: a different owner id, keys and database.
      const b = await host(target);
      expect(b.userId).not.toBe(a.userId);
      const { archive } = await openExport(sealed, PASSPHRASE);
      const report = await importArchive(b.ctx(), archive);
      expect(report).toMatchObject({ memories: 4, lifeRecords: 3, conversations: 2, messages: 6, preferences: 1, reminders: 3, skipped: { deletedMemories: 1, deletedLifeRecords: 1, deletedLinks: 1, linksWithoutEnds: 0, supersedesTrimmed: 0, erasedReminders: 0 } });
      // R6: every live reminder, with every version, state, zone and time; the erased one is in no archive.
      expect(exported.reminders!.map((r) => [r.status, r.versions.map((v) => v.change)])).toEqual([['scheduled', ['created', 'edited']], ['completed', ['created', 'completed']], ['cancelled', ['created', 'cancelled']]]);
      expect(JSON.stringify(exported)).not.toContain('erased words');
      const again = await exportArchive(b.ctx());
      expect(live(again)).toEqual(live(exported));
      // The new host's copy is checksummed afresh, and is its own owner's.
      expect(again.ownerId).toBe(b.userId);
      // It works as a normal archive there: search, correction history, the timeline, the conversation sync cursor.
      expect((await b.json('GET', '/memories?q=nagpur')).body!['memories'].map((m: { content: string }) => m.content)).toEqual(['Synthetic lives in Nagpur']);
      const conv = again.conversations[0]!;
      expect((await b.json('GET', `/assistant/conversations/${conv.id}/messages?after=2`)).body).toMatchObject({ lastSeq: 4 });
      expect((await b.json('GET', '/life/timeline')).status).toBe(200);
      if (target.encrypt) {
        // Under the new host's keys: the import wrote no plaintext into any encrypted field of the archive tables.
        const ARCHIVE_TABLES = ['memories', 'memory_versions', 'life_entities', 'life_entity_versions', 'life_links', 'conversations', 'messages', 'user_preferences', 'owner_reminder_versions'];
        for (const f of FIELD_REGISTRY.filter((x) => ARCHIVE_TABLES.includes(x.table))) {
          expect((await b.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${f.table} WHERE ${f.column} IS NOT NULL AND ${f.column} NOT IN ('', '{}')`))!.n, `${f.table}.${f.column}`).toBe(0);
        }
      }
      // Recorded with counts only.
      const audit = await b.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'archive.imported'");
      expect(JSON.parse(audit!.metadata)).toMatchObject({ memories: 4, messages: 6 });
      expect(audit!.metadata).not.toContain('Synthetic');
    });
  }

  it('refuses a host that already holds data, and changes nothing when refused or interrupted', async () => {
    const a = await host();
    await fill(a);
    const x = await exportArchive(a.ctx());
    // The source host itself is not empty.
    await expect(importArchive(a.ctx(), x)).rejects.toMatchObject({ code: 'target_not_empty' });
    // An archive whose record breaks a database rule is refused as a whole: nothing at all is written.
    const b = await host();
    const before = await b.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs');
    const broken = structuredClone(x);
    broken.life.links[0]!.from = { ...broken.life.links[0]!.from, id: broken.life.links[0]!.to.id, kind: broken.life.links[0]!.to.kind };
    const { sha256: _l, ...lifeBody } = broken.life;
    broken.life.sha256 = await sha256(JSON.stringify({ entities: lifeBody.entities, links: lifeBody.links }));
    const { sha256: _a, ...body } = broken;
    broken.sha256 = await sha256(JSON.stringify({ memory: body.memory.sha256, life: body.life.sha256, conversations: body.conversations, preferences: body.preferences }));
    await expect(importArchive(b.ctx(), broken)).rejects.toThrow();
    for (const t of ['memories', 'memory_versions', 'life_entities', 'life_entity_versions', 'life_links', 'conversations', 'messages', 'user_preferences']) {
      expect((await b.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n, t).toBe(0);
    }
    expect(await b.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs')).toEqual(before);
    // Not an archive at all.
    await expect(importArchive(b.ctx(), { format: 'evie-archive' })).rejects.toBeInstanceOf(ArchiveImportError);
    // And then the intact archive imports.
    expect((await importArchive(b.ctx(), x)).memories).toBe(4);
  });
});

async function sha256(text: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('R4: the archive command (verify, import onto a new host)', () => {
  it('verifies with the passphrase alone; imports only interactively, with the password, the lock and the typed phrase', async () => {
    const { runArchiveCommand, IMPORT_CONFIRM } = await import('../src/continuity/archive-command');
    const a = await host();
    await fill(a);
    const sealed = JSON.stringify((await a.json('POST', '/archive/export', { passphrase: PASSPHRASE })).body);
    const b = await host();
    let released = 0;
    const run = async (args: string[], answers: string[], over: Partial<Parameters<typeof runArchiveCommand>[1]> = {}) => {
      const out: string[] = [];
      const queue = [...answers];
      const outcome = await runArchiveCommand(args, {
        io: { write: (t) => void out.push(t), prompt: async () => queue.shift() ?? '' },
        interactive: true,
        readFile: () => sealed,
        ownerId: async () => b.userId,
        checkOwnerPassword: async (pw) => pw === PASSWORD,
        lock: () => ({ path: 'x', record: {} as never, release: () => void released++, update: () => undefined }),
        context: (ownerId) => ({ db: b.db, userId: ownerId, auditKeys: b.services.config.auditKeys, now: b.clock.now() }),
        ...over,
      });
      return { outcome, out: out.join('') };
    };
    const empty = async () => (await b.db.first<{ n: number }>('SELECT (SELECT COUNT(*) FROM memories) + (SELECT COUNT(*) FROM conversations) AS n'))!.n === 0;
    // verify: counts only, nothing written.
    const v = await run(['verify', 'f.json'], [PASSPHRASE]);
    expect(v.outcome).toBe('completed');
    expect(v.out).toMatch(/Verified: evie-archive .*5 memories, 4 lifeRecords, 4 links, 2 conversations, 6 messages, 1 preferences/);
    expect(v.out).not.toContain('Synthetic');
    expect((await run(['verify', 'f.json'], ['wrong passphrase'])).out).toMatch(/Refused: cannot_open_export/);
    expect(await empty()).toBe(true);
    // import: every refusal leaves the new host untouched.
    expect((await run(['import', 'f.json'], [PASSPHRASE], { interactive: false })).out).toMatch(/not_interactive/);
    expect((await run(['import', 'f.json'], [PASSPHRASE, 'wrong password'])).out).toMatch(/authentication_failed/);
    expect((await run(['import', 'f.json'], [PASSPHRASE, PASSWORD, 'yes'])).outcome).toBe('cancelled');
    expect((await run(['import', 'f.json'], [PASSPHRASE], { lock: () => { throw Object.assign(new Error('x'), { code: 'server_running' }); } })).out).toMatch(/Refused: server_running/);
    expect((await run(['import', 'f.json'], [PASSPHRASE], { ownerId: async () => null })).out).toMatch(/no_owner/);
    expect(await empty()).toBe(true);
    const ok = await run(['import', 'f.json'], [PASSPHRASE, PASSWORD, IMPORT_CONFIRM]);
    expect(ok.outcome).toBe('completed');
    expect(ok.out).toMatch(/Imported: 4 memories \(5 versions\), 3 life records \(5 versions\), 3 links, 2 conversations \(6 messages\), 1 preferences/);
    expect(ok.out).not.toContain('Synthetic');
    // A second import into the now non-empty host is refused.
    expect((await run(['import', 'f.json'], [PASSPHRASE, PASSWORD, IMPORT_CONFIRM])).out).toMatch(/Refused: target_not_empty/);
    expect(released).toBe(5); // the lock is released whatever the outcome (every import that took it)
  });
});

describe('R4: the archive is independent of EVIE (docs/ARCHIVE.md)', () => {
  it('a standalone script using only Node built-ins opens, verifies and writes it; a wrong passphrase or tampering fails', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const a = await host();
    await fill(a);
    const sealed = (await a.json('POST', '/archive/export', { passphrase: PASSPHRASE })).body!;
    const dir = mkdtempSync(join(tmpdir(), 'evie-r4-reader-'));
    try {
      const script = join(__dirname, '..', '..', '..', 'scripts', 'read-evie-archive.mjs');
      // The script imports nothing from EVIE.
      expect(readFileSync(script, 'utf8').match(/from '([^']+)'/g)).toEqual(["from 'node:crypto'", "from 'node:fs'", "from 'node:readline'"]);
      writeFileSync(join(dir, 'in.json'), JSON.stringify(sealed));
      const run = (pass: string, input = 'in.json', out = 'out.json') => {
        try {
          return { code: 0, text: execFileSync(process.execPath, [script, join(dir, input), join(dir, out)], { env: { ...process.env, EVIE_EXPORT_PASSPHRASE: pass }, encoding: 'utf8' }) };
        } catch (error) {
          return { code: (error as { status: number }).status, text: String((error as { stderr: string }).stderr) };
        }
      };
      const ok = run(PASSPHRASE);
      expect(ok.text).toMatch(/Read: evie-archive exported .*: 5 memories, 4 life records, 4 links, 2 conversations, 6 messages, 1 preferences, 0 library items, 3 reminders\. Checksums verified/);
      expect(JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'))).toEqual(await (async () => (await openExport(sealed, PASSPHRASE)).archive)());
      expect(run(PASSPHRASE).text).toMatch(/already exists/); // never overwrites
      expect(run('wrong passphrase', 'in.json', 'out2.json')).toMatchObject({ code: 1 });
      const tampered = { ...sealed, iterations: sealed['iterations'] + 1 };
      writeFileSync(join(dir, 'bad.json'), JSON.stringify(tampered));
      expect(run(PASSPHRASE, 'bad.json', 'out3.json').text).toMatch(/wrong passphrase, or the file was changed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
