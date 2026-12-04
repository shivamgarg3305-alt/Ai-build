import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorResponseSchema, SESSION_COOKIE } from '@assistant/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSession, hashToken } from '../src/auth/sessions';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { createLogger } from '../src/logger';
import { BOOTSTRAP, MIGRATIONS_DIR, PASSWORD, SECRET, client, createTestApp, postJson, sessionCookieHeader, sessionTokenOf } from './helpers';

// Regression tests for the F2.2 final-review findings R1-R5 and the approved password-change decision.
vi.setConfig({ testTimeout: 30_000 });

const OWNER = 'owner@example.test';
const START = Date.parse('2026-12-01T00:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NEW_PASSWORD = 'a brand new passphrase';
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { db?: Database } = {}) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const logger = createLogger({ level: 'silent' });
  const ctx = createTestApp({ overrides: { now: clock.now, logger, ...(options.db ? { db: options.db } : {}) }, migrate: options.db ? false : true });
  return { ...ctx, clock };
}
type App = ReturnType<typeof setup>['app'];
const register = (app: App) => app.request(postJson('/api/v1/auth/register', { email: OWNER, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP }));
const login = (app: App, password = PASSWORD) => app.request(postJson('/api/v1/auth/login', { email: OWNER, password }));
const me = (app: App, token: string) => client(app, token)('GET', '/auth/me');
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;

/**
 * A browser cookie jar for the session cookie: applies each response's Set-Cookie in the order the responses ARRIVE,
 * exactly as a browser does (a Max-Age=0 header deletes the cookie, whatever value it held).
 */
class CookieJar {
  value: string | null = null;
  apply(res: Response) {
    for (const header of res.headers.getSetCookie()) {
      if (!header.startsWith(`${SESSION_COOKIE}=`)) continue;
      const value = header.slice(SESSION_COOKIE.length + 1).split(';')[0]!;
      this.value = /;\s*Max-Age=0(;|$)/i.test(header) || value === '' ? null : value;
    }
  }
}

describe('R1: a stale request finishing after a rotation never deletes the new cookie', () => {
  for (const [label, rotate] of [
    ['re-authentication', (app: App, old: string) => client(app, old)('POST', '/auth/reauth', { password: PASSWORD })],
    ['password change', (app: App, old: string) => client(app, old)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })],
    ['sign-in again', (app: App, old: string) => app.request(postJson('/api/v1/auth/login', { email: OWNER, password: PASSWORD }, sessionCookieHeader(old)))],
  ] as const) {
    it(`after ${label}: the old-token request gets 401 without Set-Cookie, and the browser keeps the new cookie`, async () => {
      const { app } = setup();
      const jar = new CookieJar();
      const reg = await register(app);
      jar.apply(reg);
      const old = jar.value!;

      // The browser sends a request with the old cookie, then the rotation happens and its response ARRIVES FIRST...
      const rotation = await rotate(app, old);
      expect(rotation.status).toBeLessThan(300);
      jar.apply(rotation);
      const fresh = jar.value!;
      expect(fresh).not.toBe(old);
      // ...and the request that still carried the old token finishes afterwards.
      const stale = await client(app, old)('GET', '/assistant/ai/status');
      expect(stale.status).toBe(401);
      expect(stale.headers.getSetCookie()).toEqual([]);
      jar.apply(stale);

      expect(jar.value).toBe(fresh); // the new cookie survived
      expect((await me(app, jar.value!)).status).toBe(200);
      expect((await me(app, old)).status).toBe(401); // and the old token is still dead
    });
  }

  it('deliberate removals still clear the cookie: sign-out, revoking this device, signing out everywhere', async () => {
    for (const action of ['logout', 'revoke-current', 'revoke-all'] as const) {
      const { app } = setup();
      const jar = new CookieJar();
      jar.apply(await register(app));
      const token = jar.value!;
      let res: Response;
      if (action === 'logout') res = await client(app, token)('POST', '/auth/logout');
      else if (action === 'revoke-all') res = await client(app, token)('POST', '/auth/sessions/revoke-all', { includeCurrent: true });
      else {
        const list = (await (await client(app, token)('GET', '/auth/sessions')).json()) as { sessions: { id: string }[] };
        res = await client(app, token)('DELETE', `/auth/sessions/${list.sessions[0]!.id}`);
      }
      expect(res.status, action).toBeLessThan(300);
      jar.apply(res);
      expect(jar.value, action).toBeNull();
      expect((await me(app, token)).status, action).toBe(401);
    }
  });
});

describe('R2: concurrent re-authentication of one session', () => {
  it('both requests succeed; exactly one rotates and sets a cookie; the old token is dead; one session remains', async () => {
    const { app, db } = setup();
    const old = sessionTokenOf(await register(app))!;
    const results = await Promise.all([1, 2, 3].map(() => client(app, old)('POST', '/auth/reauth', { password: PASSWORD })));
    expect(results.map((r) => r.status)).toEqual([204, 204, 204]);
    const issued = results.map((r) => sessionTokenOf(r)).filter((t): t is string => t !== null);
    expect(issued).toHaveLength(1); // the losers set NO cookie, so they cannot overwrite the winner's
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1);
    expect((await me(app, issued[0]!)).status).toBe(200);
    expect((await me(app, old)).status).toBe(401);
    // Only the winner rotated and was audited.
    expect(await db.all("SELECT event FROM audit_logs WHERE event = 'auth.reauthenticated'")).toHaveLength(1);
  });

  it('a loser grants nothing: the old token stays dead and never reaches a sensitive operation', async () => {
    const { app } = setup();
    const old = sessionTokenOf(await register(app))!;
    const pair = await Promise.all([1, 2].map(() => client(app, old)('POST', '/auth/reauth', { password: PASSWORD })));
    expect(pair.map((r) => r.status)).toEqual([204, 204]);
    for (const [method, path, body] of [
      ['GET', '/auth/me', undefined],
      ['POST', '/auth/sessions/revoke-all', { includeCurrent: false }],
      ['POST', '/auth/reauth', { password: PASSWORD }],
    ] as const) {
      expect((await client(app, old)(method, path, body)).status, path).toBe(401);
    }
  });

  it('a session REVOKED while re-authenticating is still refused (no successor: not a rotation)', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    // Revoke the row between the request's session check and its rotation, deterministically: wrap the database so
    // the rotation batch first sees the session deleted by "another request".
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements.some((s) => s.sql.includes('rotated_from'))) await db.run('DELETE FROM sessions');
      return original(statements);
    };
    const res = await client(app, token)('POST', '/auth/reauth', { password: PASSWORD });
    db.batch = original;
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('invalid_session');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(0); // nothing was restored
  });

  it('a wrong password in a concurrent pair is still refused and sets no cookie', async () => {
    const { app } = setup();
    const old = sessionTokenOf(await register(app))!;
    const [good, bad] = await Promise.all([
      client(app, old)('POST', '/auth/reauth', { password: PASSWORD }),
      client(app, old)('POST', '/auth/reauth', { password: 'not the password' }),
    ]);
    expect(good.status).toBe(204);
    expect(bad.status).toBe(401);
    expect(bad.headers.getSetCookie()).toEqual([]);
  });
});

describe('R3: detailed health is for the owner only', () => {
  it('the owner gets the report; a valid non-owner session gets 403 owner_required; no session gets 401', async () => {
    const { app, db, services, clock } = setup();
    const owner = sessionTokenOf(await register(app))!;
    expect((await client(app, owner)('GET', '/health/details')).status).toBe(200);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'O', 'x')");
    const { token } = await createSession(db, services.config.sessionKeys, 'other', services.config.session, clock.now(), { deviceLabel: 'x' });
    expect((await me(app, token)).status).toBe(200); // a valid session...
    const denied = await client(app, token)('GET', '/health/details');
    expect(denied.status).toBe(403); // ...but not the owner
    const body = (await denied.json()) as { error: { code: string } };
    expect(body.error.code).toBe('owner_required');
    expect(JSON.stringify(body)).not.toMatch(/version|environment|driver|schema/);
    expect((await app.request('/api/v1/health/details')).status).toBe(401);
  });

  it('with no owner binding (an ambiguous legacy database) nobody gets the report; public /health stays minimal', async () => {
    const db = SqliteDatabase.open(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'pappu-r3-'));
    temps.push(dir);
    for (const f of ['0001_initial.sql', '0002_assistant_instructions.sql', '0003_ai_usage.sql']) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrateSqlite(db, dir);
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('a', 'a@example.test', 'A', 'x'), ('b', 'b@example.test', 'B', 'x')");
    // F10.6: the application code needs every later migration too (dual-write writes the encrypted-copy columns of 0020
    // under the rules of 0021); the legacy situation under test (two users, no binding) is unchanged by them.
    for (const f of LATER_MIGRATIONS(4)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    // (F10.12 Stage B: 0024 rebuilds tables of a database that holds data, which only the maintenance command may do.)
    migrateSqlite(db, dir, { rebuild: { authorised: 'host_command' } });
    expect(await db.all('SELECT * FROM owner_binding')).toEqual([]);
    const { app, services, clock } = setup({ db });
    for (const user of ['a', 'b']) {
      const { token } = await createSession(db, services.config.sessionKeys, user, services.config.session, clock.now(), { deviceLabel: 'x' });
      const res = await client(app, token)('GET', '/health/details');
      expect(res.status, user).toBe(403);
      expect((await errorOf(res)).code).toBe('owner_required');
    }
    const pub = await app.request('/api/v1/health');
    expect(pub.status).toBe(200);
    expect(await pub.json()).toEqual({ status: 'ok' });
  });
});

/** Every migration numbered `from` or later, in order (the full set the application code expects). */
const LATER_MIGRATIONS = (from: number) => readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= from).sort();

describe('R4: no session outlives the 30-day absolute limit, including legacy sessions', () => {
  /** A database migrated up to 0005 (before the R4 cap), plus `extra` later migrations (0007 lineage for app runs). */
  async function legacyDatabase(extra: string[] = []) {
    const db = SqliteDatabase.open(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'pappu-r4-'));
    temps.push(dir);
    for (const f of ['0001_initial.sql', '0002_assistant_instructions.sql', '0003_ai_usage.sql', '0004_auth_core.sql', '0005_sessions.sql', ...extra]) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrateSqlite(db, dir);
    return { db, dir };
  }
  const iso = (ms: number) => new Date(ms).toISOString();

  it('migration 0006 caps the reported 80-day legacy session at created + 30 days, and leaves valid sessions alone', async () => {
    const { db, dir } = await legacyDatabase();
    await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('u', 'u@example.test', 'U', 'x')");
    const created = START - 2 * DAY;
    const rows: [string, string][] = [
      ['legacy80', iso(created + 80 * DAY)], // issued under the old 2,160-hour policy
      ['exact30', iso(created + 30 * DAY)], // exactly at the limit
      ['short7', iso(created + 7 * DAY)], // within the limit
    ];
    for (const [id, expires] of rows) {
      await db.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at, auth_time) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, 'u', `h-${id}`, expires, iso(created), iso(created), iso(created)]);
    }
    copyFileSync(join(MIGRATIONS_DIR, '0006_session_absolute_cap.sql'), join(dir, '0006_session_absolute_cap.sql'));
    expect(migrateSqlite(db, dir).applied).toEqual(['0006_session_absolute_cap.sql']);
    expect(await db.all('SELECT id, expires_at FROM sessions ORDER BY id')).toEqual([
      { id: 'exact30', expires_at: iso(created + 30 * DAY) },
      { id: 'legacy80', expires_at: iso(created + 30 * DAY) },
      { id: 'short7', expires_at: iso(created + 7 * DAY) },
    ]);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(3); // nothing revoked by the migration
  });

  it('at runtime, an 80-day legacy session is valid until created + 30 days and refused after, even without 0006', async () => {
    // 0006 NOT applied: the runtime cap alone must hold. (F10.6: every other later migration is a prerequisite of the code.)
    const { db } = await legacyDatabase(LATER_MIGRATIONS(7));
    const { app, clock, services } = setup({ db });
    await register(app);
    const owner = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
    const token = 'legacy-session-token-'.padEnd(43, 'L');
    await db.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at, auth_time, key_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'legacy', owner, await hashToken(SECRET, token), iso(START + 80 * DAY), iso(START), iso(START), iso(START), 'v1',
    ]);
    void services;
    for (let day = 6; day < 30; day += 6) {
      clock.advance(6 * DAY);
      expect((await me(app, token)).status, `day ${day}`).toBe(200);
    }
    clock.advance(30 * DAY - (clock.now().getTime() - START) - 1);
    expect((await me(app, token)).status).toBe(200); // one millisecond before the cap
    const list = (await (await client(app, token)('GET', '/auth/sessions')).json()) as { sessions: { id: string; expiresAt: string }[] };
    expect(list.sessions.find((s) => s.id === 'legacy')!.expiresAt).toBe(iso(START + 30 * DAY)); // shown capped
    clock.advance(1);
    expect((await me(app, token)).status).toBe(401); // exactly created + 30 days
  });

  it('rotating a legacy session cannot carry its old expiry forward', async () => {
    // 0006 deliberately missing (the runtime cap is under test); every other later migration (F2.5's audit chain 0010,
    // F10.6's 0020 and 0021, ...) is a prerequisite of the code.
    const { db } = await legacyDatabase(LATER_MIGRATIONS(7));
    const { app, clock } = setup({ db });
    await register(app);
    const owner = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
    const token = 'legacy-session-token-'.padEnd(43, 'R');
    await db.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at, auth_time, key_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'legacy', owner, await hashToken(SECRET, token), iso(START + 80 * DAY), iso(START), iso(START), iso(START), 'v1',
    ]);
    clock.advance(DAY);
    const res = await client(app, token)('POST', '/auth/reauth', { password: PASSWORD });
    expect(res.status).toBe(204);
    const rotated = await db.first<{ expires_at: string }>("SELECT expires_at FROM sessions WHERE rotated_from = 'legacy'");
    expect(rotated!.expires_at).toBe(iso(START + 30 * DAY));
  });
});

describe('R5: revocation scopes on the server', () => {
  async function twoDevices() {
    const ctx = setup();
    const current = sessionTokenOf(await register(ctx.app))!;
    ctx.clock.advance(MIN);
    const other = sessionTokenOf(await login(ctx.app))!;
    const list = (await (await client(ctx.app, current)('GET', '/auth/sessions')).json()) as { sessions: { id: string; current: boolean }[] };
    return { ...ctx, current, other, currentId: list.sessions.find((s) => s.current)!.id, otherId: list.sessions.find((s) => !s.current)!.id };
  }

  it('signing out THIS device needs no re-authentication (it only removes access) and leaves other devices alone', async () => {
    const { app, clock, current, other, currentId } = await twoDevices();
    clock.advance(30 * MIN); // well outside the re-authentication window
    const res = await client(app, current)('DELETE', `/auth/sessions/${currentId}`);
    expect(res.status).toBe(204);
    expect((await me(app, current)).status).toBe(401);
    expect((await me(app, other)).status).toBe(200);
  });

  it('signing out ANOTHER device, other devices, or everywhere still needs re-authentication', async () => {
    const { app, clock, current, otherId } = await twoDevices();
    clock.advance(30 * MIN);
    for (const [method, path, body] of [
      ['DELETE', `/auth/sessions/${otherId}`, undefined],
      ['POST', '/auth/sessions/revoke-all', { includeCurrent: false }],
      ['POST', '/auth/sessions/revoke-all', { includeCurrent: true }],
    ] as const) {
      const res = await client(app, current)(method, path, body);
      expect(res.status, path).toBe(403);
      expect((await errorOf(res)).code, path).toBe('reauth_required');
    }
    expect((await me(app, current)).status).toBe(200);
  });

  it('"other devices" keeps this one; "everywhere" ends this one too', async () => {
    const a = await twoDevices();
    const others = await client(a.app, a.current)('POST', '/auth/sessions/revoke-all', { includeCurrent: false });
    expect(await others.json()).toEqual({ revoked: 1 });
    expect(others.headers.getSetCookie()).toEqual([]);
    expect((await me(a.app, a.current)).status).toBe(200);
    expect((await me(a.app, a.other)).status).toBe(401);
    const b = await twoDevices();
    const all = await client(b.app, b.current)('POST', '/auth/sessions/revoke-all', { includeCurrent: true });
    expect(await all.json()).toEqual({ revoked: 2 });
    expect((await me(b.app, b.current)).status).toBe(401);
    expect((await me(b.app, b.other)).status).toBe(401);
  });
});

describe('password change: one prompt (the current password), one atomic batch', () => {
  it('needs no separate re-authentication: a stale auth_time plus the correct current password succeeds', async () => {
    const { app, clock, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const before = (await db.first<{ id: string; expires_at: string }>('SELECT id, expires_at FROM sessions'))!;
    clock.advance(3 * 60 * MIN); // far outside the 10-minute window
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(204);
    const fresh = sessionTokenOf(res)!;
    expect(fresh).not.toBe(token);
    const row = (await db.first<{ auth_time: string; rotated_from: string; expires_at: string }>('SELECT auth_time, rotated_from, expires_at FROM sessions'))!;
    expect(row).toEqual({ auth_time: clock.now().toISOString(), rotated_from: before.id, expires_at: before.expires_at });
    // The new auth_time opens the window: a sensitive operation now works without another prompt.
    expect((await client(app, fresh)('POST', '/auth/sessions/revoke-all', { includeCurrent: false })).status).toBe(200);
  });

  it('always requires the current password, even right after a re-authentication', async () => {
    const { app } = setup();
    const token = sessionTokenOf(await register(app))!;
    const fresh = sessionTokenOf(await client(app, token)('POST', '/auth/reauth', { password: PASSWORD }))!;
    expect((await client(app, fresh)('POST', '/auth/password', { newPassword: NEW_PASSWORD })).status).toBe(400);
    const wrong = await client(app, fresh)('POST', '/auth/password', { currentPassword: 'not the password', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(401);
    expect((await errorOf(wrong)).code).toBe('invalid_credentials');
  });

  it('a wrong current password changes nothing: same password, same sessions, no rotation, no cookie', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    const before = await db.all('SELECT id, token_hash FROM sessions ORDER BY id');
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: 'not the password', newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await db.all('SELECT id, token_hash FROM sessions ORDER BY id')).toEqual(before);
    expect((await me(app, token)).status).toBe(200);
    expect((await me(app, other)).status).toBe(200);
    expect((await login(app, PASSWORD)).status).toBe(200);
  });

  it('success: new password only, other sessions revoked, this session rotated, all in one batch', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    const batches: string[][] = [];
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      batches.push(statements.map((s) => s.sql.trim().split(/\s+/)[0]!));
      return original(statements);
    };
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    db.batch = original;
    expect(res.status).toBe(204);
    // One atomic batch, nothing outside it: password, its audit entry (N1), rotation insert, revocation.
    // F2.3 adds the revocation of every other trusted device (an UPDATE) to the same batch.
    expect(batches).toEqual([['UPDATE', 'INSERT', 'INSERT', 'UPDATE', 'DELETE']]);
    const fresh = sessionTokenOf(res)!;
    expect((await me(app, fresh)).status).toBe(200);
    expect((await me(app, token)).status).toBe(401);
    expect((await me(app, other)).status).toBe(401);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1);
    expect((await login(app, PASSWORD)).status).toBe(401);
    expect((await login(app, NEW_PASSWORD)).status).toBe(200);
  });

  it('rollback: if the batch fails, the old password and every session stay exactly as they were', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    const hashBefore = await db.first('SELECT password_hash FROM users');
    const sessionsBefore = await db.all('SELECT * FROM sessions ORDER BY id');
    // Make the LAST statement of the batch (the revocation) fail, after the update and the rotation insert.
    await db.run("CREATE TRIGGER test_block_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test_block'); END");
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    await db.run('DROP TRIGGER test_block_revoke');
    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await db.first('SELECT password_hash FROM users')).toEqual(hashBefore);
    expect(await db.all('SELECT * FROM sessions ORDER BY id')).toEqual(sessionsBefore);
    expect((await me(app, token)).status).toBe(200);
    expect((await me(app, other)).status).toBe(200);
    expect((await login(app, PASSWORD)).status).toBe(200);
  });

  it('a hash that changed underneath (another writer) is never overwritten: 409, and nothing else changes', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    // Between this request's verification and its batch, another writer replaces the stored hash (for example a
    // concurrent sign-in's iteration upgrade). The session still exists, so only the verified-hash guard can stop it.
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements[0]?.sql.includes('UPDATE users SET password_hash')) await db.run("UPDATE users SET password_hash = 'changed-by-another-writer'");
      return original(statements);
    };
    const sessionsBefore = await db.all('SELECT * FROM sessions ORDER BY id');
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    db.batch = original;
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('password_change_conflict');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await db.first('SELECT password_hash FROM users')).toEqual({ password_hash: 'changed-by-another-writer' });
    expect(await db.all('SELECT * FROM sessions ORDER BY id')).toEqual(sessionsBefore); // no rotation, no revocation
    expect((await me(app, token)).status).toBe(200);
    expect((await me(app, other)).status).toBe(200);
  });

  it('a session revoked between verification and the batch changes nothing: 401, old password and other sessions kept', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    const listed = (await (await client(app, token)('GET', '/auth/sessions')).json()) as { sessions: { id: string; current: boolean }[] };
    const currentId = listed.sessions.find((x) => x.current)!.id;
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      // "Another request" signs this device out just before the batch runs.
      if (statements[0]?.sql.includes('UPDATE users SET password_hash')) await db.run('DELETE FROM sessions WHERE id = ?', [currentId]);
      return original(statements);
    };
    const hashBefore = await db.first('SELECT password_hash FROM users');
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    db.batch = original;
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('invalid_session');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await db.first('SELECT password_hash FROM users')).toEqual(hashBefore); // the password did NOT change
    expect((await me(app, other)).status).toBe(200); // and the other device was not signed out
    expect((await login(app, PASSWORD)).status).toBe(200);
  });

  it('concurrent changes from one session: exactly one wins; the loser changes nothing', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const results = await Promise.all(
      ['first new passphrase', 'second new passphrase'].map((newPassword) => client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([204, 401]); // the loser's session was rotated away by the winner
    const winner = results.findIndex((r) => r.status === 204);
    const winning = ['first new passphrase', 'second new passphrase'][winner]!;
    const losing = ['first new passphrase', 'second new passphrase'][1 - winner]!;
    expect(results[1 - winner]!.headers.getSetCookie()).toEqual([]);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1);
    expect((await me(app, sessionTokenOf(results[winner]!)!)).status).toBe(200);
    expect((await login(app, losing)).status).toBe(401);
    expect((await login(app, winning)).status).toBe(200);
  });

  it('concurrent changes from two sessions: exactly one wins; the other gets a conflict and changes nothing', async () => {
    const { app, db } = setup();
    const a = sessionTokenOf(await register(app))!;
    const b = sessionTokenOf(await login(app))!;
    // Hold the first batch until the second request has also verified the current password, so both really race.
    const original = db.batch.bind(db);
    let arrived = 0;
    let release!: () => void;
    const bothVerified = new Promise<void>((resolve) => (release = resolve));
    db.batch = async (statements) => {
      if (statements[0]?.sql.includes('UPDATE users SET password_hash')) {
        if (++arrived === 2) release();
        await bothVerified;
      }
      return original(statements);
    };
    const [ra, rb] = await Promise.all([
      client(app, a)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'first new passphrase' }),
      client(app, b)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: 'second new passphrase' }),
    ]);
    db.batch = original;
    const statuses = [ra.status, rb.status].sort();
    // The winner revoked the loser's session, so the loser sees either the conflict or its session gone.
    expect(statuses[0]).toBe(204);
    expect([401, 409]).toContain(statuses[1]);
    const [winRes, loseRes] = ra.status === 204 ? [ra, rb] : [rb, ra];
    expect(loseRes.headers.getSetCookie()).toEqual([]);
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1);
    expect((await me(app, sessionTokenOf(winRes)!)).status).toBe(200);
    expect((await login(app, PASSWORD)).status).toBe(401);
    const audits = await db.all("SELECT event FROM audit_logs WHERE event = 'auth.password_changed'");
    expect(audits).toHaveLength(1);
  });
});
