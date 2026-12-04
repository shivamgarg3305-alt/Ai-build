// F10.9: the encrypted export (docs/ENCRYPTION.md section 11, decision 9). Synthetic data and synthetic keys only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encryptedExportSchema, lifeExportSchema, memoryExportSchema } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession } from '../src/auth/sessions';
import { fromBase64Url, randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { EXPORT_MIN_ITERATIONS, ExportError, openExport, sealExport, summarizeArchive, type EncryptedExport } from '../src/crypto/export-envelope';
import { initialiseKeyHierarchy, loadKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { addVersion, createEntity, createLink, deleteEntity } from '../src/life/graph';
import { correctMemory, createMemory, deleteMemory, setExcluded, setStatus, type VaultContext } from '../src/memory/vault';
import { client, createTestApp, CSRF_HEADERS, PASSWORD, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-04T12:00:00.000Z');
const MIN = 60_000;
const PASS = 'synthetic export passphrase';
const CONFIRM = { confirmation: 'EXPORT WITHOUT ENCRYPTION' };
const evidence = { kind: 'owner_stated' as const, confidence: 'high' as const, source: { type: 'owner' as const, ref: 'synthetic provenance note' } };

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F10.9 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

async function setup() {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, env: { CONTENT_WRAP_KEYS: `w1:${secret}` } });
  let token = await registerOwner(app.app);
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  const auditKeys = app.services.config.auditKeys;
  const vctx = (): VaultContext => ({ db: app.db, auditKeys, userId, now: clock.now() });
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  return { ...app, clock, secret, userId, auditKeys, vctx, api, token: () => token };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Every state an archive must carry: corrections, deletion (tombstone), disputed, excluded, interpretation, life history. */
async function corpus(s: S) {
  const ctx = s.vctx();
  const m = async (content: string, extra: Record<string, unknown> = {}) => (await createMemory(ctx, { category: 'fact', content, evidence, status: 'active', change: 'created', ...extra })).memory.id;
  const blood = await m('Synthetic blood type is O+', { subject: 'owner', attribute: 'blood type' });
  await correctMemory(ctx, blood, { content: 'Synthetic blood type is A-', reason: 'synthetic lab result', evidence });
  const disputed = await m('Synthetic disputed memory');
  await setStatus(ctx, disputed, 'disputed');
  const excluded = await m('Synthetic excluded memory');
  await setExcluded(ctx, excluded, true);
  const gone = await m('Synthetic deleted memory');
  await deleteMemory(ctx, gone);
  await createMemory(ctx, { category: 'fact', content: 'Synthetic interpretation', evidence: { kind: 'ai_interpretation', confidence: 'medium', source: null, basis: [blood] }, status: 'active', change: 'created' });
  const a = (await createEntity(ctx, { type: 'person', title: 'Synthetic gardener', note: 'synthetic note', evidence })).entity;
  const b = (await createEntity(ctx, { type: 'project', title: 'Synthetic garden project', evidence })).entity;
  await addVersion(ctx, b.id, { change: 'corrected', title: 'Synthetic garden project renamed', evidence });
  await createLink(ctx, { from: { kind: 'entity', id: a.id }, to: { kind: 'entity', id: b.id }, relation: 'relates_to', note: 'synthetic link note', evidence });
  const c = (await createEntity(ctx, { type: 'person', title: 'Synthetic erased person', evidence })).entity;
  await deleteEntity(ctx, c.id);
  return { blood, disputed, excluded, gone };
}
const reauth = async (s: S) => expect((await s.api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
const exportFile = async (s: S, what: 'memories' | 'life', passphrase = PASS) => {
  const res = await s.api('POST', `/${what}/export`, { passphrase });
  expect(res.status).toBe(200);
  return res.text();
};

describe('F10.9 the default export is encrypted, and complete', () => {
  it('memories: the approved envelope; opened with the passphrase, the archive is complete with every version and its provenance', async () => {
    const s = await setup();
    const ids = await corpus(s);
    const res = await s.api('POST', '/memories/export', { passphrase: PASS });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="evie-memories-\d{4}-\d{2}-\d{2}\.encrypted\.json"$/);
    const text = await res.text();
    const env = encryptedExportSchema.parse(JSON.parse(text));
    expect(env).toMatchObject({ format: 'evie-encrypted-export', formatVersion: 1, content: 'evie-memory-export', kdf: 'PBKDF2-SHA256' });
    expect(env.iterations).toBeGreaterThanOrEqual(600_000);
    expect([fromBase64Url(env.salt)!.length, fromBase64Url(env.nonce)!.length]).toEqual([16, 12]);
    expect(text).not.toMatch(/Synthetic|blood|provenance/i); // nothing readable
    const archive = memoryExportSchema.parse((await openExport(text, PASS)).archive);
    // Every memory row of the owner (all statuses, tombstones included) and every version.
    const rows = await s.db.all<{ id: string }>('SELECT id FROM memories WHERE user_id = ? ORDER BY created_at, rowid', [s.userId]);
    expect(archive.memories.map((m) => m.id)).toEqual(rows.map((r) => r.id));
    const versionCount = (await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM memory_versions WHERE user_id = ?', [s.userId]))!.n;
    expect(archive.memories.reduce((n, m) => n + m.versions.length, 0)).toBe(versionCount);
    const blood = archive.memories.find((m) => m.id === ids.blood)!;
    expect(blood.versions.map((v) => [v.version, v.content, v.change, v.reason])).toEqual([[1, 'Synthetic blood type is O+', 'created', null], [2, 'Synthetic blood type is A-', 'corrected', 'synthetic lab result']]);
    expect(blood.versions[0]!.evidence).toMatchObject({ kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'synthetic provenance note' } });
    expect(blood.versions.every((v) => typeof v.recordedAt === 'string')).toBe(true);
    expect(archive.memories.find((m) => m.id === ids.disputed)!.status).toBe('disputed');
    expect(archive.memories.find((m) => m.id === ids.excluded)!.excludedFromRetrieval).toBe(true);
    const gone = archive.memories.find((m) => m.id === ids.gone)!;
    expect([gone.status, gone.content, gone.erasedAt !== null, gone.versions.every((v) => v.erased && v.content === '')]).toEqual(['deleted', '', true, true]);
    expect(archive.memories.some((m) => m.current?.evidence.kind === 'ai_interpretation' && m.current.evidence.basis.includes(ids.blood))).toBe(true);
    expect(createHash('sha256').update(JSON.stringify(archive.memories)).digest('hex')).toBe(archive.sha256);
  });

  it('life: entities with every version, relationships and the deleted record, inside the same envelope', async () => {
    const s = await setup();
    await corpus(s);
    const text = await exportFile(s, 'life');
    expect(JSON.parse(text).content).toBe('evie-life-export');
    expect(text).not.toMatch(/Synthetic|garden/i);
    const archive = lifeExportSchema.parse((await openExport(text, PASS)).archive);
    expect(archive.entities.map((e) => [e.title, e.status, e.versions.length])).toEqual([
      ['Synthetic gardener', 'active', 1],
      ['Synthetic garden project renamed', 'active', 2],
      ['', 'deleted', 1],
    ]);
    expect(archive.links).toHaveLength(1);
    expect(archive.links[0]!.note).toBe('synthetic link note');
    expect(summarizeArchive('evie-life-export', archive as never).counts).toEqual({ entities: 3, versions: 4, links: 1 });
  });

  it('the inside is exactly the readable export (unchanged format), and each export has a fresh salt and nonce', async () => {
    const s = await setup();
    await corpus(s);
    const plain = await (await s.api('POST', '/memories/export/plaintext', CONFIRM)).json();
    const one = JSON.parse(await exportFile(s, 'memories')) as EncryptedExport;
    const two = JSON.parse(await exportFile(s, 'memories')) as EncryptedExport;
    expect((await openExport(one, PASS)).archive).toEqual(plain);
    expect((await openExport(two, PASS)).archive).toEqual(plain);
    expect([one.salt === two.salt, one.nonce === two.nonce, one.ciphertext === two.ciphertext]).toEqual([false, false, false]);
  });
});

describe('F10.9 integrity: tampering, corruption and incompleteness are rejected', () => {
  const codeOf = async (p: Promise<unknown>) => p.then(() => 'opened', (e: unknown) => (e instanceof ExportError ? e.code : `other: ${String(e)}`));

  it('a wrong passphrase, or any change to the ciphertext or an authenticated header field, does not open', async () => {
    const s = await setup();
    await corpus(s);
    const env = JSON.parse(await exportFile(s, 'memories')) as EncryptedExport;
    const ct = fromBase64Url(env.ciphertext)!;
    const flip = (i: number) => {
      const c = ct.slice();
      c[i]! ^= 0x01;
      return toBase64Url(c);
    };
    expect(await codeOf(openExport(env, `${PASS}!`))).toBe('cannot_open_export');
    expect(await codeOf(openExport(env, PASS.toUpperCase()))).toBe('cannot_open_export');
    expect(await codeOf(openExport({ ...env, ciphertext: flip(0) }, PASS))).toBe('cannot_open_export');
    expect(await codeOf(openExport({ ...env, ciphertext: flip(ct.length - 1) }, PASS))).toBe('cannot_open_export'); // the tag
    expect(await codeOf(openExport({ ...env, nonce: toBase64Url(new Uint8Array(12)) }, PASS))).toBe('cannot_open_export');
    expect(await codeOf(openExport({ ...env, salt: toBase64Url(new Uint8Array(16)) }, PASS))).toBe('cannot_open_export');
    expect(await codeOf(openExport({ ...env, iterations: env.iterations + 1 }, PASS))).toBe('cannot_open_export');
    expect(await codeOf(openExport({ ...env, content: 'evie-life-export' }, PASS))).toBe('cannot_open_export');
    expect(await codeOf(openExport(env, PASS))).toBe('opened');
  });

  it('a truncated, malformed, unknown or weakened file is refused before any decryption', async () => {
    const s = await setup();
    await corpus(s);
    const text = await exportFile(s, 'memories');
    const env = JSON.parse(text) as EncryptedExport;
    expect(await codeOf(openExport(text.slice(0, text.length / 2), PASS))).toBe('malformed_export');
    expect(await codeOf(openExport({ ...env, ciphertext: env.ciphertext.slice(0, 10) }, PASS))).toBe('malformed_export');
    // A cut ciphertext: refused as malformed or as unopenable, depending on where the cut falls in the encoding.
    expect(await codeOf(openExport({ ...env, ciphertext: env.ciphertext.slice(0, -40) }, PASS))).toMatch(/^(malformed_export|cannot_open_export)$/);
    expect(await codeOf(openExport({ ...env, salt: undefined }, PASS))).toBe('malformed_export');
    expect(await codeOf(openExport({ ...env, format: 'evie-memory-export' }, PASS))).toBe('unsupported_export'); // a readable file
    expect(await codeOf(openExport({ ...env, formatVersion: 2 }, PASS))).toBe('unsupported_export');
    expect(await codeOf(openExport({ ...env, kdf: 'scrypt' }, PASS))).toBe('unsupported_export');
    expect(await codeOf(openExport({ ...env, content: 'evie-conversations' }, PASS))).toBe('unsupported_export');
    expect(await codeOf(openExport({ ...env, iterations: 1000 }, PASS))).toBe('weak_export_parameters');
    expect(await codeOf(openExport({ ...env, iterations: 1e9 }, PASS))).toBe('weak_export_parameters');
    expect(await codeOf(openExport('not json', PASS))).toBe('malformed_export');
  });

  it('an inside that is incomplete, altered before sealing, or of another type is rejected even though it decrypts', async () => {
    const s = await setup();
    await corpus(s);
    const plain = (await (await s.api('POST', '/memories/export/plaintext', CONFIRM)).json()) as { memories: unknown[]; sha256: string };
    // Sealing refuses an inconsistent archive outright.
    await expect(sealExport('evie-memory-export', { ...plain, memories: plain.memories.slice(1) }, PASS)).rejects.toMatchObject({ code: 'export_checksum_mismatch' });
    await expect(sealExport('evie-life-export', plain, PASS)).rejects.toMatchObject({ code: 'export_content_mismatch' });
    // A file sealed WITHOUT that check (built here by hand, authentically encrypted) is still refused when opened.
    const handSealed = async (archive: unknown, content = 'evie-memory-export') => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const head = { format: 'evie-encrypted-export', formatVersion: 1, content, kdf: 'PBKDF2-SHA256', iterations: EXPORT_MIN_ITERATIONS, salt: toBase64Url(salt) };
      const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASS), 'PBKDF2', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: EXPORT_MIN_ITERATIONS }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
      const aad = new TextEncoder().encode(JSON.stringify(['evie.export.v1', head.format, head.formatVersion, head.content, head.kdf, head.iterations, head.salt]));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, new TextEncoder().encode(typeof archive === 'string' ? archive : JSON.stringify(archive))));
      return { ...head, nonce: toBase64Url(nonce), ciphertext: toBase64Url(ct) };
    };
    expect(await codeOf(openExport(await handSealed(plain), PASS))).toBe('opened'); // the control
    expect(await codeOf(openExport(await handSealed({ ...plain, memories: plain.memories.slice(1) }), PASS))).toBe('export_checksum_mismatch');
    expect(await codeOf(openExport(await handSealed({ ...plain, sha256: undefined }), PASS))).toBe('export_incomplete');
    expect(await codeOf(openExport(await handSealed(JSON.stringify(plain).slice(0, 200)), PASS))).toBe('export_incomplete');
    expect(await codeOf(openExport(await handSealed(plain, 'evie-life-export'), PASS))).toBe('export_content_mismatch');
  });
});

describe('F10.9 who may export, and the readable export', () => {
  it('needs the owner, signed in, with a password entered in the last 10 minutes; another account gets nothing', async () => {
    const s = await setup();
    await corpus(s);
    for (const [p, b] of [['/memories/export', { passphrase: PASS }], ['/memories/export/plaintext', CONFIRM], ['/life/export', { passphrase: PASS }], ['/life/export/plaintext', CONFIRM]] as const) {
      const anon = await s.app.request(`/api/v1${p}`, { method: 'POST', headers: { ...CSRF_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify(b) });
      expect(anon.status, p).toBe(401);
    }
    await s.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'o@example.test', 'O', 'x')");
    const { token } = await createSession(s.db, s.services.config.sessionKeys, 'other', s.services.config.session, s.clock.now(), { deviceLabel: 'O' });
    const other = await client(s.app, token)('POST', '/memories/export', { passphrase: PASS });
    expect(other.status).toBe(403);
    expect(await other.text()).not.toMatch(/Synthetic|ciphertext/);
    s.clock.advance(11 * MIN);
    for (const [p, b] of [['/memories/export', { passphrase: PASS }], ['/memories/export/plaintext', CONFIRM], ['/life/export', { passphrase: PASS }], ['/life/export/plaintext', CONFIRM]] as const) {
      const res = await s.api('POST', p, b);
      expect(res.status, p).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('reauth_required');
    }
    await reauth(s);
    expect((await s.api('POST', '/memories/export', { passphrase: PASS })).status).toBe(200);
  });

  it('the readable export needs the exact confirmation phrase; it is marked, never cached, and audited with its format', async () => {
    const s = await setup();
    await corpus(s);
    for (const body of [{}, { confirmation: 'export without encryption' }, { confirmation: 'yes' }, { confirmation: 'EXPORT WITHOUT ENCRYPTION', extra: 1 }]) {
      expect((await s.api('POST', '/memories/export/plaintext', body)).status, JSON.stringify(body)).toBe(400);
      expect((await s.api('POST', '/life/export/plaintext', body)).status, JSON.stringify(body)).toBe(400);
    }
    const res = await s.api('POST', '/memories/export/plaintext', CONFIRM);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="evie-memories-\d{4}-\d{2}-\d{2}-PLAINTEXT\.json"$/);
    const life = await s.api('POST', '/life/export/plaintext', CONFIRM);
    expect(life.headers.get('content-disposition')).toMatch(/-PLAINTEXT\.json"$/);
    await exportFile(s, 'memories');
    await exportFile(s, 'life');
    const audit = await s.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event IN ('memory.exported', 'life.exported') ORDER BY chain_seq");
    expect(audit.map((a) => [a.event, JSON.parse(a.metadata)])).toEqual([
      ['memory.exported', { format: 'plaintext', memories: 5 }],
      ['life.exported', { format: 'plaintext', entities: 3, links: 1 }],
      ['memory.exported', { format: 'encrypted', memories: 5 }],
      ['life.exported', { format: 'encrypted', entities: 3, links: 1 }],
    ]);
    // The old one-click readable export is gone.
    expect((await s.api('GET', '/memories/export')).status).toBe(404);
    expect((await s.api('GET', '/life/export')).status).toBe(404);
  });

  it('the passphrase follows the account password policy and is never stored, logged or echoed', async () => {
    const s = await setup();
    await corpus(s);
    for (const passphrase of ['short', 'x'.repeat(129), 42, '']) expect((await s.api('POST', '/memories/export', { passphrase })).status, String(passphrase).slice(0, 8)).toBe(400);
    expect((await s.api('POST', '/memories/export', {})).status).toBe(400);
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    const unique = 'synthetic-unique-export-passphrase-7731';
    const text = await exportFile(s, 'memories', unique);
    expect(text).not.toContain(unique);
    const tables = (await s.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name);
    const dump = JSON.stringify(await Promise.all(tables.map((t) => s.db.all(`SELECT * FROM ${t}`))));
    expect(dump).not.toContain(unique);
    expect(logs.join('\n')).not.toContain(unique);
    expect(logs.join('\n')).not.toMatch(/Synthetic blood/);
  });
});

describe('F10.9 keys, recovery model and resources', () => {
  it('the file holds no server key, wrapped key, recovery key, encrypted copy or keyed hash: the passphrase is the only key', async () => {
    const s = await setup();
    const wk = await importServerWrappingKey('w1', s.secret);
    const rk = generateRecoveryKey();
    await initialiseKeyHierarchy({ db: s.db, auditKeys: s.auditKeys, userId: s.userId, now: s.clock.now(), wrapKeys: [wk] }, rk);
    const keys = await loadKeyHierarchy({ db: s.db, userId: s.userId, wrapKeys: [wk] });
    await startBackfill({ db: s.db, auditKeys: s.auditKeys, userId: s.userId, now: s.clock.now() }, keys);
    await corpus(s);
    const text = await exportFile(s, 'memories');
    const inside = JSON.stringify((await openExport(text, PASS)).archive);
    for (const hay of [text, inside]) {
      expect(hay).not.toMatch(/wrap:v1:|enc:v1:|hmac:v1:|_ct"|_mac"|email_lookup/);
      expect(hay).not.toContain(s.secret);
      expect(hay).not.toContain(toBase64Url(rk));
    }
  });

  it('with encrypted reads on, the export is built from the copies; without keys, or on a damaged copy, no file is produced', async () => {
    const s = await setup();
    const wk = await importServerWrappingKey('w1', s.secret);
    await initialiseKeyHierarchy({ db: s.db, auditKeys: s.auditKeys, userId: s.userId, now: s.clock.now(), wrapKeys: [wk] }, generateRecoveryKey());
    const ids = await corpus(s);
    const before = (await openExport(await exportFile(s, 'memories'), PASS)).archive;
    const keys = await loadKeyHierarchy({ db: s.db, userId: s.userId, wrapKeys: [wk] });
    const bctx = { db: s.db, auditKeys: s.auditKeys, userId: s.userId, now: s.clock.now() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    expect((await verifyBackfill(bctx, keys)).ok).toBe(true); // reads now come from the copies (F10.8)
    expect((await openExport(await exportFile(s, 'memories'), PASS)).archive).toEqual(before);
    const audits = async () => (await s.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'memory.exported'"))!.n;
    const n = await audits();
    // A damaged copy: the export fails whole (no partial file, no audit entry).
    await s.db.run('UPDATE memories SET content_ct = (SELECT content_ct FROM memories WHERE id = ?) WHERE id = ?', [ids.disputed, ids.blood]);
    const broken = await s.api('POST', '/memories/export', { passphrase: PASS });
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toMatch(/ciphertext|Synthetic/);
    expect(await audits()).toBe(n);
    // No wrapping key configured: refused, nothing produced.
    const noKeys = createTestApp({ migrate: false, overrides: { db: s.db, now: s.clock.now } });
    const res = await client(noKeys.app, s.token())('POST', '/memories/export', { passphrase: PASS });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('ciphertext');
    expect(await audits()).toBe(n);
  });

  it('a large archive (1,200 memories, 2,400 versions) exports and opens completely', async () => {
    const s = await setup();
    const ctx = s.vctx();
    for (let i = 0; i < 1200; i++) {
      const id = (await createMemory(ctx, { category: 'fact', content: `Synthetic bulk memory number ${i}`, evidence, status: 'active', change: 'created' })).memory.id;
      await correctMemory(ctx, id, { content: `Synthetic bulk memory number ${i} (corrected)`, reason: null, evidence });
    }
    const text = await exportFile(s, 'memories');
    const { archive, content } = await openExport(text, PASS);
    expect(summarizeArchive(content, archive).counts).toEqual({ memories: 1200, versions: 2400 });
    expect(text.length).toBeLessThan(4 * JSON.stringify(archive).length); // base64url and envelope overhead only
  }, 120_000);

  it('the host verification command refuses to run unless the passphrase can be typed hidden', () => {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const usage = spawnSync('npx', ['tsx', 'src/security/export-verify-cli.ts'], { cwd, encoding: 'utf8', input: '' });
    expect(usage.status).toBe(2);
    const redirected = spawnSync('npx', ['tsx', 'src/security/export-verify-cli.ts', 'some-file.json'], { cwd, encoding: 'utf8', input: `${PASS}\n` });
    expect(redirected.status).toBe(1);
    expect(redirected.stderr).toMatch(/interactive terminal/);
  });
});
