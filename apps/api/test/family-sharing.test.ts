// Family legacy, slice 1 (docs/FAMILY.md): the owner's per-record sharing classification. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { FIELD_REGISTRY, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit } from './commitment-fixture';

const START = Date.parse('2026-12-10T09:00:00.000Z');
const MIN = 60_000;

async function setup(options: { encrypt?: boolean } = {}) {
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
  }
  const memory = async (content: string) => (await json('POST', '/memories', { category: 'fact', content, evidence: { kind: 'owner_stated', confidence: 'high' } })).body!['memory'];
  const entity = async (title: string) => (await json('POST', '/life/entities', { type: 'person', title, evidence: { kind: 'owner_stated', confidence: 'high' } })).body!['entity'];
  return { ...app, clock, json, memory, entity, userId };
}

describe('Family legacy: every record is private unless the owner marks it shareable', () => {
  it('memories and life records start private; sharing needs a recent password, making private again does not', async () => {
    const s = await setup();
    const m = await s.memory('Synthetic family recipe');
    const e = await s.entity('Synthetic grandparent');
    expect(m.sharing).toBe('private');
    expect(e.sharing).toBe('private');
    // Long after sign-in: sharing is refused until the password is entered again.
    s.clock.advance(11 * MIN);
    for (const [path, key] of [[`/memories/${m.id}/sharing`, 'memory'], [`/life/entities/${e.id}/sharing`, 'entity']] as const) {
      const refused = await s.json('PUT', path, { sharing: 'family' });
      expect(refused.status, path).toBe(403);
      expect(refused.body!['error'].code).toBe('reauth_required');
      expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
      const ok = await s.json('PUT', path, { sharing: 'family' });
      expect(ok.status, path).toBe(200);
      expect(ok.body![key].sharing).toBe('family');
      // Making it private again never needs the password.
      s.clock.advance(11 * MIN);
      const back = await s.json('PUT', path, { sharing: 'private' });
      expect(back.status, path).toBe(200);
      expect(back.body![key].sharing).toBe('private');
    }
    // Audited, without any content.
    const audit = await s.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event LIKE '%marked_%' ORDER BY chain_seq");
    expect(audit.map((a) => a.event)).toEqual(['memory.marked_shareable', 'memory.marked_private', 'life.marked_shareable', 'life.marked_private']);
    expect(audit.map((a) => a.metadata).join('')).not.toMatch(/Synthetic/);
  });

  it('lists filter by sharing; invalid values are refused; unknown records are 404', async () => {
    const s = await setup();
    const a = await s.memory('Synthetic shared story');
    await s.memory('Synthetic private note');
    const e = await s.entity('Synthetic shared place');
    await s.json('PUT', `/memories/${a.id}/sharing`, { sharing: 'family' });
    await s.json('PUT', `/life/entities/${e.id}/sharing`, { sharing: 'family' });
    expect((await s.json('GET', '/memories?sharing=family')).body!['memories'].map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await s.json('GET', '/memories?sharing=private')).body!['memories']).toHaveLength(1);
    expect((await s.json('GET', '/life/entities?sharing=family')).body!['entities'].map((x: { id: string }) => x.id)).toEqual([e.id]);
    expect((await s.json('GET', '/memories?sharing=everyone')).status).toBe(400);
    expect((await s.json('PUT', `/memories/${a.id}/sharing`, { sharing: 'public' })).status).toBe(400);
    expect((await s.json('PUT', `/memories/${a.id}/sharing`, { sharing: 'family', userId: s.userId })).status).toBe(400);
    expect((await s.json('PUT', '/memories/00000000-0000-0000-0000-000000000000/sharing', { sharing: 'family' })).status).toBe(404);
  });

  it('erasure makes a shared record private; an erased record cannot be shared; the database enforces both', async () => {
    const s = await setup();
    const m = await s.memory('Synthetic shared then deleted');
    const e = await s.entity('Synthetic shared then deleted entity');
    await s.json('PUT', `/memories/${m.id}/sharing`, { sharing: 'family' });
    await s.json('PUT', `/life/entities/${e.id}/sharing`, { sharing: 'family' });
    expect((await s.json('DELETE', `/memories/${m.id}`)).status).toBe(204);
    expect((await s.json('DELETE', `/life/entities/${e.id}`)).status).toBe(204);
    expect(await s.db.first('SELECT sharing, content FROM memories WHERE id = ?', [m.id])).toEqual({ sharing: 'private', content: '' });
    expect(await s.db.first('SELECT sharing FROM life_entities WHERE id = ?', [e.id])).toEqual({ sharing: 'private' });
    expect((await s.json('PUT', `/memories/${m.id}/sharing`, { sharing: 'family' })).status).toBe(409);
    expect((await s.json('PUT', `/life/entities/${e.id}/sharing`, { sharing: 'family' })).status).toBe(409);
    await expect(s.db.run("UPDATE memories SET sharing = 'family' WHERE id = ?", [m.id])).rejects.toThrow(/sharing_on_erased_record/);
    await expect(s.db.run("UPDATE life_entities SET sharing = 'family' WHERE id = ?", [e.id])).rejects.toThrow(/sharing_on_erased_record/);
    await expect(s.db.run("UPDATE memories SET sharing = 'everyone' WHERE id = ?", [m.id])).rejects.toThrow(/CHECK|sharing_on_erased_record/);
    // New records always start private, whatever a write asks for.
    const live = (await s.memory('Synthetic live'))!;
    const row = await s.db.first<Record<string, unknown>>('SELECT * FROM memories WHERE id = ?', [live.id]);
    const cols = Object.keys(row!).filter((c) => c !== 'rowid');
    await expect(s.db.run(`INSERT INTO memories (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => (c === 'id' ? 'm-copy' : c === 'sharing' ? 'family' : row![c])) as never)).rejects.toThrow(/sharing_starts_private/);
  });

  it('works on an encrypted, committed and purged database: the classification is readable metadata, never content', async () => {
    const s = await setup({ encrypt: true });
    const m = await s.memory('Synthetic encrypted shared memory');
    await syntheticCommit(s.db, s.services.config.auditKeys, s.clock.now());
    for (const f of FIELD_REGISTRY.filter((x) => x.table === 'memories')) await s.db.run(`UPDATE memories SET ${f.column} = NULL WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL`);
    await s.db.run('UPDATE memories SET search_text = NULL WHERE content IS NULL');
    const ok = await s.json('PUT', `/memories/${m.id}/sharing`, { sharing: 'family' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body!['memory']).toMatchObject({ sharing: 'family', content: 'Synthetic encrypted shared memory' });
    expect(await s.db.first('SELECT content, sharing FROM memories WHERE id = ?', [m.id])).toEqual({ content: null, sharing: 'family' });
  });
});
