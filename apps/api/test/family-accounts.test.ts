// Family legacy, slice 2 (docs/FAMILY.md; D-F1, D-F2, D-F4, D-F5): separate, read-only family accounts and the
// family history view. Synthetic data only; no real family member or account.
import { CSRF_HEADER, CSRF_HEADER_VALUE, FAMILY_COOKIE, SESSION_COOKIE } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { randomKeyBytes, toBase64Url } from '../src/crypto/content-crypto';
import { FIELD_REGISTRY, runBackfill, startBackfill, verifyBackfill } from '../src/crypto/encrypted-storage';
import { initialiseKeyHierarchy } from '../src/crypto/key-store';
import { generateRecoveryKey, importServerWrappingKey } from '../src/crypto/key-wrapping';
import { APP_ORIGIN, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';
import { syntheticCommit } from './commitment-fixture';

const START = Date.parse('2026-12-10T09:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const FAMILY_PASSWORD = 'synthetic family password 1';

const familyTokenOf = (res: Response) => {
  for (const c of res.headers.getSetCookie()) if (c.startsWith(`${FAMILY_COOKIE}=`)) return c.slice(FAMILY_COOKIE.length + 1).split(';')[0] || null;
  return null;
};

async function setup(options: { encrypt?: boolean } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const secret = toBase64Url(randomKeyBytes());
  const app = createTestApp({ overrides: { now: clock.now }, ...(options.encrypt ? { env: { CONTENT_WRAP_KEYS: `w1:${secret}` } } : {}) });
  let token = await registerOwner(app.app);
  const owner = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const userId = (await app.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  let keys: Awaited<ReturnType<typeof initialiseKeyHierarchy>> | null = null;
  if (options.encrypt) {
    const auditKeys = app.services.config.auditKeys;
    keys = await initialiseKeyHierarchy({ db: app.db, auditKeys, userId, now: clock.now(), wrapKeys: [await importServerWrappingKey('w1', secret)] }, generateRecoveryKey());
    const bctx = { db: app.db, auditKeys, userId, now: clock.now() };
    await startBackfill(bctx, keys);
    await runBackfill(bctx, keys);
    expect((await verifyBackfill(bctx, keys)).ok).toBe(true);
  }
  /** A raw family request: the family cookie (or any cookie header given) plus the CSRF headers, like the web client. */
  const raw = (method: string, path: string, cookie: string | null, body?: unknown) =>
    app.app.request(`/api/v1${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method === 'GET' ? {} : { origin: APP_ORIGIN, [CSRF_HEADER]: CSRF_HEADER_VALUE }),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const family = (familyToken: string) => async (method: string, path: string, body?: unknown) => {
    const res = await raw(method, path, `${FAMILY_COOKIE}=${familyToken}`, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json().catch(() => null)) as Record<string, any> | null) };
  };
  const memory = async (content: string, extra: Record<string, unknown> = {}) =>
    (await owner('POST', '/memories', { category: 'fact', content, evidence: { kind: 'owner_stated', confidence: 'high' }, ...extra })).body!['memory'];
  const entity = async (title: string, extra: Record<string, unknown> = {}) =>
    (await owner('POST', '/life/entities', { type: 'person', title, evidence: { kind: 'owner_stated', confidence: 'high' }, ...extra })).body!['entity'];
  const share = async (kind: 'memories' | 'life/entities', id: string, sharing: 'family' | 'private' = 'family') => {
    const r = await owner('PUT', `/${kind}/${id}/sharing`, { sharing });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  /** Creates a member and completes their setup; returns the member, their handle and a family session token. */
  const member = async (label: string, grants = { memories: true, life: true }) => {
    const created = await owner('POST', '/family-members', { label, grants });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const res = await raw('POST', '/family/auth/setup', null, { handle: created.body!['member'].handle, setupCode: created.body!['setupCode'], password: FAMILY_PASSWORD });
    expect(res.status).toBe(200);
    return { member: created.body!['member'], handle: created.body!['member'].handle as string, token: familyTokenOf(res)!, setupCode: created.body!['setupCode'] as string };
  };
  return { ...app, clock, owner, raw, family, memory, entity, share, member, userId, keys, ownerToken: () => token };
}

describe('Family accounts: created, granted and revoked only by the owner', () => {
  it('creating a member needs a recent password; the setup code is shown once and stored only as a hash', async () => {
    const s = await setup();
    s.clock.advance(11 * MIN);
    const refused = await s.owner('POST', '/family-members', { label: 'Synthetic sibling', grants: { memories: true, life: false } });
    expect(refused.status).toBe(403);
    expect(refused.body!['error'].code).toBe('reauth_required');
    expect((await s.owner('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    const created = await s.owner('POST', '/family-members', { label: 'Synthetic sibling', grants: { memories: true, life: false } });
    expect(created.status).toBe(201);
    const { member, setupCode } = created.body!;
    expect(member).toMatchObject({ label: 'Synthetic sibling', state: 'awaiting_setup', grants: { memories: true, life: false }, revokedAt: null });
    expect(member.handle).toMatch(/^family-[a-z0-9]{10}$/);
    expect(setupCode).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    // Never stored or listed in readable form; the list shows no code.
    const dump = JSON.stringify(await s.db.all('SELECT * FROM family_members'));
    expect(dump).not.toContain(setupCode);
    expect(dump).not.toContain(setupCode.replace(/-/g, ''));
    expect(JSON.stringify((await s.owner('GET', '/family-members')).body)).not.toContain(setupCode);
    // Audited without the label or code.
    const audit = await s.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event LIKE 'family.%'");
    expect(audit.map((a) => a.event)).toEqual(['family.member_created']);
    expect(JSON.stringify(audit)).not.toMatch(/Synthetic sibling|[A-Z2-9]{5}-/);
    // Invalid requests are refused.
    expect((await s.owner('POST', '/family-members', { label: '', grants: { memories: true, life: true } })).status).toBe(400);
    expect((await s.owner('POST', '/family-members', { label: 'x', grants: { memories: true, life: true }, userId: s.userId })).status).toBe(400);
  });

  it('setup: the code works once, before it expires, only with the right sign-in name; errors are generic', async () => {
    const s = await setup();
    const created = (await s.owner('POST', '/family-members', { label: 'Synthetic cousin', grants: { memories: true, life: true } })).body!;
    const handle = created['member'].handle;
    const other = (await s.owner('POST', '/family-members', { label: 'Synthetic aunt', grants: { memories: true, life: true } })).body!;
    const setupWith = (h: string, code: string, password = FAMILY_PASSWORD) => s.raw('POST', '/family/auth/setup', null, { handle: h, setupCode: code, password });
    const wrong = await setupWith(handle, 'AAAAA-AAAAA-AAAAA-AAAAA');
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as any).error.code).toBe('invalid_setup');
    expect((await setupWith(handle, other['setupCode'])).status).toBe(401); // another member's code
    expect((await setupWith('family-0000000000', created['setupCode'])).status).toBe(401);
    expect((await setupWith(handle, created['setupCode'], 'short')).status).toBe(400); // password policy
    // Lower case and without dashes is accepted.
    const ok = await setupWith(handle, created['setupCode'].replace(/-/g, '').toLowerCase());
    expect(ok.status).toBe(200);
    const cookie = ok.headers.getSetCookie().find((c) => c.startsWith(`${FAMILY_COOKIE}=`))!;
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    expect(ok.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false); // never an owner cookie
    expect((await setupWith(handle, created['setupCode'])).status).toBe(401); // used once
    // The other member's code expires after 7 days.
    s.clock.advance(7 * DAY + MIN);
    expect((await setupWith(other['member'].handle, other['setupCode'])).status).toBe(401);
    // (The owner's own session has idled out by now; the stored state shows the outcome.)
    expect((await s.db.all<{ p: number }>('SELECT password_hash IS NOT NULL AS p FROM family_members ORDER BY created_at, rowid')).map((r) => r.p)).toEqual([1, 0]);
  });

  it('sign-in, sign-out and generic refusals; the family password is the member’s own', async () => {
    const s = await setup();
    const m = await s.member('Synthetic child');
    const login = (handle: string, password: string) => s.raw('POST', '/family/auth/login', null, { handle, password });
    expect((await login(m.handle, 'wrong password here')).status).toBe(401);
    expect((await login('family-zzzzzzzzzz', FAMILY_PASSWORD)).status).toBe(401);
    expect((await login(m.handle, PASSWORD)).status).toBe(401); // the owner's password is not theirs
    // The owner cannot sign in to the family side with the owner's email.
    expect((await s.raw('POST', '/family/auth/login', null, { handle: 'owner@example.test', password: PASSWORD })).status).toBe(400);
    const ok = await login(m.handle, FAMILY_PASSWORD);
    expect(ok.status).toBe(200);
    const token = familyTokenOf(ok)!;
    expect((await s.family(token)('GET', '/family/me')).body).toMatchObject({ handle: m.handle, grants: { memories: true, life: true } });
    // Signing out ends that session.
    const out = await s.raw('POST', '/family/auth/logout', `${FAMILY_COOKIE}=${token}`);
    expect(out.status).toBe(204);
    expect(out.headers.getSetCookie().join()).toMatch(new RegExp(`${FAMILY_COOKIE}=; Max-Age=0`));
    expect((await s.family(token)('GET', '/family/me')).status).toBe(401);
    // Sign-in is CSRF-protected like every state-changing request.
    const noCsrf = await s.app.request('/api/v1/family/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: m.handle, password: FAMILY_PASSWORD }) });
    expect(noCsrf.status).toBe(403);
    const events = (await s.db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event LIKE 'family.%' ORDER BY chain_seq")).map((a) => a.event);
    expect(events).toEqual(['family.member_created', 'family.setup_completed', 'family.viewed', 'family.signed_in', 'family.signed_out'].filter((e) => e !== 'family.viewed'));
  });

  it('repeated failures are throttled with the same generic 429', async () => {
    const s = await setup();
    const m = await s.member('Synthetic nephew');
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await s.raw('POST', '/family/auth/login', null, { handle: m.handle, password: `wrong password ${i}` })).status;
    expect(last).toBe(429);
  });
});

describe('Family authentication is never owner authentication', () => {
  it('a family session opens no owner route, and an owner session opens no family view', async () => {
    const s = await setup();
    const m = await s.member('Synthetic spouse');
    const asFamily = s.family(m.token);
    const ownerRoutes: [string, string, unknown?][] = [
      ['GET', '/auth/me'], ['GET', '/auth/sessions'], ['POST', '/auth/reauth', { password: FAMILY_PASSWORD }], ['GET', '/memories'], ['GET', '/life/entities'],
      ['GET', '/life/timeline'], ['GET', '/assistant/conversations'], ['GET', '/family-members'], ['POST', '/family-members', { label: 'x', grants: { memories: true, life: true } }],
      ['GET', '/security/encryption'], ['GET', '/integrations'], ['GET', '/notifications'], ['GET', '/permissions'], ['GET', '/actions'], ['GET', '/operator/sandbox'],
      ['GET', '/memories/export'], ['GET', '/life/export'],
    ];
    for (const [method, path, body] of ownerRoutes) {
      const r = await asFamily(method, path, body);
      expect([401, 404], `${method} ${path}`).toContain(r.status);
      expect(r.status, `${method} ${path}`).not.toBe(200);
    }
    // The family token presented under the OWNER cookie name authenticates nothing either.
    for (const path of ['/auth/me', '/memories', '/family-members']) {
      expect((await client(s.app, m.token)('GET', path)).status, path).toBe(401);
    }
    // And the owner's session (owner cookie, or the owner token under the family cookie name) opens no family view.
    for (const path of ['/family/me', '/family/history', '/family/memories', '/family/life/entities']) {
      expect((await s.owner('GET', path)).status, path).toBe(401);
      expect((await s.family(s.ownerToken())('GET', path)).status, path).toBe(401);
    }
  });

  it('family accounts are read-only: there is no route that changes anything, and no AI or "ask" route', async () => {
    const s = await setup();
    const m = await s.member('Synthetic grandchild');
    const mem = await s.memory('Synthetic shared memory to protect');
    await s.share('memories', mem.id);
    const asFamily = s.family(m.token);
    for (const [method, path] of [
      ['POST', '/family/memories'], ['PUT', `/family/memories/${mem.id}`], ['DELETE', `/family/memories/${mem.id}`], ['PUT', `/family/memories/${mem.id}/sharing`],
      ['POST', '/family/life/entities'], ['POST', '/family/history'], ['POST', '/family/ask'], ['GET', '/family/ask'], ['POST', '/family/assistant/message'],
      ['GET', '/family/conversations'], ['GET', '/family/members'], ['POST', '/family/grants'],
    ] as const) {
      const r = await asFamily(method, path, method === 'GET' ? undefined : { content: 'changed by family' });
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    const after = await s.owner('GET', `/memories/${mem.id}`);
    expect(after.body!['memory']).toMatchObject({ content: 'Synthetic shared memory to protect', sharing: 'family', version: 1 });
  });
});

describe('Family views: only shared, live, granted memories and life records (D-F4)', () => {
  it('the access matrix', async () => {
    const s = await setup();
    const sharedMem = await s.memory('Synthetic shared recipe', { eventTime: { value: '1998-06', precision: 'month' } });
    const privateMem = await s.memory('Synthetic private diary line');
    const deletedMem = await s.memory('Synthetic shared then deleted');
    const sharedPerson = await s.entity('Synthetic great-grandparent', { effectiveTime: { value: '1931', precision: 'year' }, note: 'Synthetic note' });
    const privatePerson = await s.entity('Synthetic private contact');
    await s.share('memories', sharedMem.id);
    await s.share('memories', deletedMem.id);
    await s.share('life/entities', sharedPerson.id);
    expect((await s.owner('DELETE', `/memories/${deletedMem.id}`)).status).toBe(204);
    // A conversation with content (private by D-F4).
    await s.owner('POST', '/assistant/conversations', {});
    const both = await s.member('Synthetic both-grants', { memories: true, life: true });
    const memOnly = await s.member('Synthetic memories-only', { memories: true, life: false });
    const lifeOnly = await s.member('Synthetic life-only', { memories: false, life: true });

    const a = s.family(both.token);
    const mems = (await a('GET', '/family/memories')).body!;
    expect(mems['memories'].map((x: any) => x.content)).toEqual(['Synthetic shared recipe']);
    expect(mems['notice']).toMatch(/never speaks as the owner/);
    const recs = (await a('GET', '/family/life/entities')).body!;
    expect(recs['records'].map((x: any) => x.title)).toEqual(['Synthetic great-grandparent']);
    expect((await a('GET', `/family/life/entities/${sharedPerson.id}`)).body!['record']).toMatchObject({ title: 'Synthetic great-grandparent', current: { note: 'Synthetic note' } });
    expect((await a('GET', `/family/life/entities/${privatePerson.id}`)).status).toBe(404);
    expect((await a('GET', '/family/life/entities/not-a-real-id')).status).toBe(404);
    const history = (await a('GET', '/family/history')).body!;
    expect(history['items'].map((i: any) => [i.kind, i.title, i.time.value])).toEqual([
      ['life', 'Synthetic great-grandparent', '1931'],
      ['memory', 'Synthetic shared recipe', '1998-06'],
    ]);
    const everything = JSON.stringify([mems, recs, history]);
    for (const secret of ['Synthetic private diary line', 'Synthetic shared then deleted', 'Synthetic private contact', privateMem.id, privatePerson.id]) expect(everything).not.toContain(secret);

    // Grants: a member sees only the granted kinds.
    const mo = s.family(memOnly.token);
    expect((await mo('GET', '/family/memories')).status).toBe(200);
    expect((await mo('GET', '/family/life/entities')).status).toBe(403);
    expect((await mo('GET', `/family/life/entities/${sharedPerson.id}`)).status).toBe(403);
    expect((await mo('GET', '/family/history')).body!['items'].map((i: any) => i.kind)).toEqual(['memory']);
    const lo = s.family(lifeOnly.token);
    expect((await lo('GET', '/family/memories')).status).toBe(403);
    expect((await lo('GET', '/family/history')).body!['items'].map((i: any) => i.kind)).toEqual(['life']);
  });

  it('un-sharing, narrowing a grant and erasure take effect on the very next request', async () => {
    const s = await setup();
    const mem = await s.memory('Synthetic shared then made private', { eventTime: { value: '2001', precision: 'year' } });
    const person = await s.entity('Synthetic shared person');
    await s.share('memories', mem.id);
    await s.share('life/entities', person.id);
    const m = await s.member('Synthetic viewer');
    const f = s.family(m.token);
    expect((await f('GET', '/family/memories')).body!['memories']).toHaveLength(1);
    await s.share('memories', mem.id, 'private');
    expect((await f('GET', '/family/memories')).body!['memories']).toHaveLength(0);
    expect(JSON.stringify((await f('GET', '/family/history')).body)).not.toContain('Synthetic shared then made private');
    // Narrowing a grant needs no password, and applies at once.
    s.clock.advance(11 * MIN);
    expect((await s.owner('PUT', `/family-members/${m.member.id}/grants`, { grants: { memories: true, life: false } })).status).toBe(200);
    expect((await f('GET', `/family/life/entities/${person.id}`)).status).toBe(403);
    // Widening it again needs the password.
    expect((await s.owner('PUT', `/family-members/${m.member.id}/grants`, { grants: { memories: true, life: true } })).status).toBe(403);
    expect((await s.owner('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.owner('PUT', `/family-members/${m.member.id}/grants`, { grants: { memories: true, life: true } })).status).toBe(200);
    expect((await f('GET', `/family/life/entities/${person.id}`)).status).toBe(200);
    // Deleting the record removes it too.
    expect((await s.owner('DELETE', `/life/entities/${person.id}`)).status).toBe(204);
    expect((await f('GET', `/family/life/entities/${person.id}`)).status).toBe(404);
  });

  it('revocation ends every session at once, refuses sign-in, and is final', async () => {
    const s = await setup();
    const mem = await s.memory('Synthetic previously shared story');
    await s.share('memories', mem.id);
    const m = await s.member('Synthetic revoked relative');
    const second = familyTokenOf(await s.raw('POST', '/family/auth/login', null, { handle: m.handle, password: FAMILY_PASSWORD }))!;
    const f = s.family(m.token);
    expect((await f('GET', '/family/memories')).status).toBe(200);
    s.clock.advance(11 * MIN); // revoking needs no password
    const revoked = await s.owner('POST', `/family-members/${m.member.id}/revoke`);
    expect(revoked.status).toBe(200);
    expect(revoked.body!['member']).toMatchObject({ state: 'revoked', grants: { memories: false, life: false } });
    for (const token of [m.token, second]) {
      expect((await s.family(token)('GET', '/family/memories')).status).toBe(401);
      expect((await s.family(token)('GET', '/family/history')).status).toBe(401);
    }
    expect(await s.db.all('SELECT id FROM family_sessions')).toEqual([]);
    expect((await s.raw('POST', '/family/auth/login', null, { handle: m.handle, password: FAMILY_PASSWORD })).status).toBe(401);
    expect((await s.raw('POST', '/family/auth/setup', null, { handle: m.handle, setupCode: m.setupCode, password: FAMILY_PASSWORD })).status).toBe(401);
    // Final: no grant, no new setup code, no un-revoking, even directly in the database.
    expect((await s.owner('POST', `/family-members/${m.member.id}/setup-code`)).status).toBe(403); // reauth first
    expect((await s.owner('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.owner('POST', `/family-members/${m.member.id}/setup-code`)).status).toBe(409);
    expect((await s.owner('PUT', `/family-members/${m.member.id}/grants`, { grants: { memories: true, life: true } })).status).toBe(409);
    await expect(s.db.run("UPDATE family_members SET status = 'active', revoked_at = NULL WHERE id = ?", [m.member.id])).rejects.toThrow(/invalid_family_member_change/);
    await expect(s.db.run('DELETE FROM family_members WHERE id = ?', [m.member.id])).rejects.toThrow(/append_only/);
    await expect(s.db.run("INSERT INTO family_sessions (id, member_id, user_id, token_hash, key_version, created_at, expires_at, last_seen_at) VALUES ('x', ?, ?, 'h', 'v1', 'a', 'b', 'c')", [m.member.id, s.userId])).rejects.toThrow(/family_member_inactive/);
    expect((await s.owner('POST', `/family-members/${m.member.id}/revoke`)).status).toBe(200); // idempotent
    const events = (await s.db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event = 'family.member_revoked'"));
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.metadata)).toEqual({ sessionsEnded: 2 });
  });

  it('a new setup code resets the member: the old password and sessions stop working', async () => {
    const s = await setup();
    const m = await s.member('Synthetic forgetful relative');
    const issued = await s.owner('POST', `/family-members/${m.member.id}/setup-code`);
    expect(issued.status).toBe(200);
    expect(issued.body!['member'].state).toBe('awaiting_setup');
    expect((await s.family(m.token)('GET', '/family/me')).status).toBe(401);
    expect((await s.raw('POST', '/family/auth/login', null, { handle: m.handle, password: FAMILY_PASSWORD })).status).toBe(401);
    const again = await s.raw('POST', '/family/auth/setup', null, { handle: m.handle, setupCode: issued.body!['setupCode'], password: 'a different synthetic password' });
    expect(again.status).toBe(200);
  });
});

describe('Family history: dates, provenance and visible sources; never the owner’s voice (D-F5)', () => {
  it('attributions by evidence kind; conversation identifiers and private basis are never shown', async () => {
    const s = await setup();
    const privateBasis = await s.memory('Synthetic private basis');
    const sharedBasis = await s.memory('Synthetic shared basis', { eventTime: { value: '1990', precision: 'year' } });
    const interp = await s.memory('Synthetic interpretation of the family move', {
      eventTime: { value: '1990', precision: 'approximate' },
      evidence: { kind: 'ai_interpretation', confidence: 'medium', basis: [privateBasis.id, sharedBasis.id] },
    });
    const doc = await s.memory('Synthetic documented wedding date', { eventTime: { value: '1975-04-12', precision: 'day' }, evidence: { kind: 'source_documented', confidence: 'high', sourceRef: 'Synthetic certificate' } });
    const undated = await s.memory('Synthetic undated saying');
    for (const x of [sharedBasis, interp, doc, undated]) await s.share('memories', x.id);
    const m = await s.member('Synthetic historian');
    const h = (await s.family(m.token)('GET', '/family/history')).body!;
    expect(h['items'].map((i: any) => i.title)).toEqual(['Synthetic documented wedding date', 'Synthetic shared basis', 'Synthetic interpretation of the family move']);
    const byTitle = Object.fromEntries(h['items'].map((i: any) => [i.title, i]));
    expect(byTitle['Synthetic documented wedding date'].evidence).toMatchObject({ attribution: 'From a document the owner recorded', source: { type: 'document', label: 'Document: Synthetic certificate' } });
    expect(byTitle['Synthetic shared basis'].evidence).toMatchObject({ attribution: 'Stated by the owner', source: { type: 'owner', label: 'The owner' } });
    const i = byTitle['Synthetic interpretation of the family move'];
    expect(i.approximate).toBe(true);
    expect(i.evidence.attribution).toBe('An interpretation by EVIE, not the owner’s words');
    expect(i.evidence.basis).toEqual({ shared: [sharedBasis.id], notShared: 1 });
    expect(h['undated'].map((u: any) => u.title)).toEqual(['Synthetic undated saying']);
    expect(h['notice']).toMatch(/Nothing here is written or generated by EVIE, and EVIE never speaks as the owner/);
    const text = JSON.stringify(h);
    expect(text).not.toContain(privateBasis.id);
    expect(text).not.toContain(s.userId); // the owner's id (an owner source's reference) is never shown
    expect(text).not.toMatch(/\b(I|my|me)\b/); // never first person
  });

  it('links appear only when both ends are shared', async () => {
    const s = await setup();
    const a = await s.entity('Synthetic ancestor');
    const b = await s.entity('Synthetic shared village', {});
    const c = await s.entity('Synthetic private place');
    for (const [to, id] of [[b.id, 'b'], [c.id, 'c']] as const) {
      const r = await s.owner('POST', '/life/links', { from: { kind: 'entity', id: a.id }, to: { kind: 'entity', id: to }, relation: 'relates_to' });
      expect(r.status, id).toBe(201);
    }
    await s.share('life/entities', a.id);
    await s.share('life/entities', b.id);
    const m = await s.member('Synthetic linker', { memories: false, life: true });
    const rec = (await s.family(m.token)('GET', `/family/life/entities/${a.id}`)).body!['record'];
    expect(rec.links.map((l: any) => l.other.title)).toEqual(['Synthetic shared village']);
    expect(JSON.stringify(rec)).not.toContain(c.id);
  });

  it('every view is audited without content', async () => {
    const s = await setup();
    const mem = await s.memory('Synthetic audited memory');
    await s.share('memories', mem.id);
    const m = await s.member('Synthetic audited viewer');
    await s.family(m.token)('GET', '/family/memories');
    await s.family(m.token)('GET', '/family/history');
    const rows = await s.db.all<{ event: string; entity_id: string; metadata: string }>("SELECT event, entity_id, metadata FROM audit_logs WHERE event = 'family.viewed' ORDER BY chain_seq");
    expect(rows.map((r) => JSON.parse(r.metadata).view)).toEqual(['memories', 'history']);
    expect(rows.every((r) => r.entity_id === m.member.id)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('Synthetic');
  });
});

describe('Family accounts on an encrypted, committed database (D-F2: server-side decryption after authorization)', () => {
  it('the label is stored only encrypted; shared records are decrypted for the member', async () => {
    const s = await setup({ encrypt: true });
    const mem = await s.memory('Synthetic encrypted shared memory');
    await s.share('memories', mem.id);
    const m = await s.member('Synthetic encrypted relative');
    const row = (await s.db.first<{ label: string | null; label_ct: string | null }>('SELECT label, label_ct FROM family_members'))!;
    expect(row.label_ct).toMatch(/^enc:v1:/);
    // Commit and purge plaintext.
    await syntheticCommit(s.db, s.services.config.auditKeys, s.clock.now());
    for (const f of FIELD_REGISTRY.filter((x) => x.table === 'memories' || x.table === 'memory_versions' || x.table === 'family_members')) {
      await s.db.run(`UPDATE ${f.table} SET ${f.column} = NULL WHERE ${f.column} IS NOT NULL AND ${f.column} <> '' AND ${f.ctColumn} IS NOT NULL`);
    }
    await s.db.run('UPDATE memories SET search_text = NULL WHERE content IS NULL');
    expect((await s.db.first<{ label: string | null }>('SELECT label FROM family_members'))!.label).toBeNull();
    expect((await s.family(m.token)('GET', '/family/memories')).body!['memories'].map((x: any) => x.content)).toEqual(['Synthetic encrypted shared memory']);
    expect((await s.owner('GET', '/family-members')).body!['members'].map((x: any) => x.label)).toEqual(['Synthetic encrypted relative']);
    // A new member after commitment: no plaintext label is ever written.
    await s.owner('POST', '/auth/reauth', { password: PASSWORD });
    expect((await s.owner('POST', '/family-members', { label: 'Synthetic post-commit relative', grants: { memories: true, life: false } })).status).toBe(201);
    expect(await s.db.all('SELECT id FROM family_members WHERE label IS NOT NULL')).toEqual([]);
    await expect(s.db.run("UPDATE family_members SET label = 'plaintext again' WHERE id = ?", [m.member.id])).rejects.toThrow();
  });
});
