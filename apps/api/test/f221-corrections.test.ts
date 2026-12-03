import { errorResponseSchema } from '@assistant/shared';
import { describe, expect, it, vi } from 'vitest';
import { createSession } from '../src/auth/sessions';
import type { SqlStatement } from '../src/db/types';
import { createLogger } from '../src/logger';
import { BOOTSTRAP, PASSWORD, client, createTestApp, postJson, sessionTokenOf } from './helpers';

// F2.2.1 regression tests for the final-review findings N1 (password-change outcome and audit after a concurrent
// revocation) and N2 (re-authentication loser after a double rotation). Each race is forced deterministically by
// wrapping the real SQLite database's batch().
vi.setConfig({ testTimeout: 30_000 });

const OWNER = 'owner@example.test';
const NEW_PASSWORD = 'a brand new passphrase';
const START = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 24 * 60 * 60_000;

function setup() {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const ctx = createTestApp({ overrides: { now: clock.now, logger: createLogger({ level: 'silent' }) } });
  return { ...ctx, clock };
}
type Ctx = ReturnType<typeof setup>;
const register = (app: Ctx['app']) => app.request(postJson('/api/v1/auth/register', { email: OWNER, displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP }));
const login = (app: Ctx['app'], password = PASSWORD) => app.request(postJson('/api/v1/auth/login', { email: OWNER, password }));
const me = (app: Ctx['app'], token: string) => client(app, token)('GET', '/auth/me');
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;
const isPasswordBatch = (statements: SqlStatement[]) => statements[0]?.sql.includes('UPDATE users SET password_hash') === true;
const isRotationBatch = (statements: SqlStatement[]) => statements.some((s) => s.sql.includes('rotated_from'));
const passwordAudits = (db: Ctx['db']) => db.all<{ id: string; metadata: string }>("SELECT id, metadata FROM audit_logs WHERE event = 'auth.password_changed'");

/** Runs `between` exactly once, after (or before) the first batch matching `match`, then restores the database. */
function interleave(db: Ctx['db'], match: (s: SqlStatement[]) => boolean, when: 'before' | 'after', between: () => Promise<void>) {
  const original = db.batch.bind(db);
  let done = false;
  db.batch = async (statements) => {
    if (done || !match(statements)) return original(statements);
    done = true;
    if (when === 'before') await between();
    await original(statements);
    if (when === 'after') await between();
  };
  return () => {
    db.batch = original;
    expect(done).toBe(true); // the race really happened
  };
}

describe('N1: the password-change outcome is grounded in the committed batch, and its audit entry is never lost', () => {
  it('original N1 race: the new session is revoked right after the commit -> 204, the password changed, one audit entry', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const other = sessionTokenOf(await login(app))!;
    // "Another request" signs the brand-new session out between the commit and the route reading the outcome.
    const restore = interleave(db, isPasswordBatch, 'after', async () => {
      await db.run('DELETE FROM sessions WHERE rotated_from IS NOT NULL');
    });
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    restore();
    expect(res.status).toBe(204); // reported as what it is: the change succeeded (previously: 401 invalid_session)
    expect(res.headers.getSetCookie()).toEqual([]); // no cookie for a dead session, and none cleared (R1)
    const audits = await passwordAudits(db);
    expect(audits).toHaveLength(1); // previously: 0
    expect(JSON.parse(audits[0]!.metadata)).toEqual({ revokedSessions: 1 });
    expect((await login(app, PASSWORD)).status).toBe(401);
    expect((await login(app, NEW_PASSWORD)).status).toBe(200);
    for (const t of [token, other]) expect((await me(app, t)).status).toBe(401); // every old session stayed revoked
  });

  it('without a concurrent revocation: 204, a rotated cookie, exactly one audit entry written inside the batch', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const batches: { sql: string; params: unknown[] }[][] = [];
    const original = db.batch.bind(db);
    db.batch = async (statements) => {
      batches.push(statements.map((s) => ({ sql: s.sql, params: s.params ?? [] })));
      return original(statements);
    };
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    db.batch = original;
    expect(res.status).toBe(204);
    const fresh = sessionTokenOf(res)!;
    expect((await me(app, fresh)).status).toBe(200);
    expect(await passwordAudits(db)).toHaveLength(1);
    // The audit insert is part of the password batch itself (not a second write after it).
    expect(batches).toHaveLength(1);
    // (F2.5: the event is now a bound parameter of the chained insert.)
    expect(batches[0]!.some((s) => s.sql.includes('INSERT INTO audit_logs') && s.params.includes('auth.password_changed'))).toBe(true);
  });

  it('a session revoked BEFORE the batch changes nothing: 401, no audit entry, old password kept', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const restore = interleave(db, isPasswordBatch, 'before', async () => {
      await db.run('DELETE FROM sessions');
    });
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    restore();
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('invalid_session');
    expect(await passwordAudits(db)).toHaveLength(0);
    expect((await login(app, PASSWORD)).status).toBe(200);
  });

  it('a hash changed underneath by another writer: 409, no audit entry, nothing else changed', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const restore = interleave(db, isPasswordBatch, 'before', async () => {
      await db.run("UPDATE users SET password_hash = 'changed-by-another-writer'");
    });
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    restore();
    expect(res.status).toBe(409);
    expect(await passwordAudits(db)).toHaveLength(0);
    expect((await me(app, token)).status).toBe(200);
  });

  it('a failing batch rolls back the audit entry with everything else', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    await db.run("CREATE TRIGGER test_block_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test_block'); END");
    const res = await client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    await db.run('DROP TRIGGER test_block_revoke');
    expect(res.status).toBe(500);
    expect(await passwordAudits(db)).toHaveLength(0);
    expect((await login(app, PASSWORD)).status).toBe(200);
    expect((await me(app, token)).status).toBe(200);
  });

  it('concurrent changes still produce exactly one committed change and exactly one audit entry', async () => {
    const { app, db } = setup();
    const token = sessionTokenOf(await register(app))!;
    const results = await Promise.all(['first new passphrase', 'second new passphrase'].map((newPassword) => client(app, token)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword })));
    expect(results.filter((r) => r.status === 204)).toHaveLength(1);
    expect(await passwordAudits(db)).toHaveLength(1);
  });
});

describe('N2: a re-authentication loser recognises a live successor however many times its session was rotated', () => {
  const reauth = (app: Ctx['app'], token: string, password = PASSWORD) => client(app, token)('POST', '/auth/reauth', { password });

  it('original N2 race: A -> B -> C completes before the loser checks -> 204 without a cookie (previously 401)', async () => {
    const { app, db } = setup();
    const a = sessionTokenOf(await register(app))!;
    let c: string | null = null;
    const restore = interleave(db, isRotationBatch, 'before', async () => {
      const b = sessionTokenOf(await reauth(app, a))!; // A -> B
      c = sessionTokenOf(await reauth(app, b))!; // B -> C
    });
    const res = await reauth(app, a);
    restore();
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie()).toEqual([]); // never a token, stale or new
    expect(await db.all('SELECT id FROM sessions')).toHaveLength(1);
    expect((await me(app, c!)).status).toBe(200);
    expect((await me(app, a)).status).toBe(401); // the old token gained nothing
  });

  it('a single rotation still answers 204 without a cookie', async () => {
    const { app, db } = setup();
    const a = sessionTokenOf(await register(app))!;
    const restore = interleave(db, isRotationBatch, 'before', async () => {
      await reauth(app, a);
    });
    const res = await reauth(app, a);
    restore();
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  for (const [label, afterRotation] of [
    ['revoked', (db: Ctx['db']) => db.run('DELETE FROM sessions')],
    ['expired', (db: Ctx['db']) => db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'")],
    ['idle for longer than 7 days', (db: Ctx['db'], now: number) => db.run('UPDATE sessions SET last_seen_at = ?', [new Date(now - 8 * DAY).toISOString()])],
  ] as const) {
    it(`a successor that is ${label} is not a live successor -> 401`, async () => {
      const { app, db, clock } = setup();
      const a = sessionTokenOf(await register(app))!;
      const restore = interleave(db, isRotationBatch, 'before', async () => {
        const b = sessionTokenOf(await reauth(app, a))!;
        await reauth(app, b);
        await afterRotation(db, clock.now().getTime());
      });
      const res = await reauth(app, a);
      restore();
      expect(res.status).toBe(401);
      expect((await errorOf(res)).code).toBe('invalid_session');
      expect(res.headers.getSetCookie()).toEqual([]);
    });
  }

  it('invalid successors do not count: another account in the same lineage, or another device of the owner', async () => {
    for (const variant of ['other-user-same-lineage', 'same-user-other-lineage'] as const) {
      const { app, db, services, clock } = setup();
      const a = sessionTokenOf(await register(app))!;
      const owner = (await db.first<{ user_id: string; lineage_id: string }>('SELECT user_id, lineage_id FROM sessions'))!;
      const restore = interleave(db, isRotationBatch, 'before', async () => {
        if (variant === 'other-user-same-lineage') {
          await db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'other@example.test', 'O', 'x')");
          await createSession(db, services.config.sessionKeys, 'other', services.config.session, clock.now(), { deviceLabel: 'x', lineageId: owner.lineage_id });
        } else {
          await login(app); // a genuine, unrelated device of the same owner: its own lineage
        }
        await db.run('DELETE FROM sessions WHERE lineage_id = ? AND user_id = ?', [owner.lineage_id, owner.user_id]); // A is gone
      });
      const res = await reauth(app, a);
      restore();
      expect(res.status, variant).toBe(401);
      expect(res.headers.getSetCookie(), variant).toEqual([]);
    }
  });

  it('rotations and a sign-in in the same browser keep one lineage; a new sign-in elsewhere starts its own', async () => {
    const { app, db } = setup();
    const a = sessionTokenOf(await register(app))!;
    const root = (await db.first<{ lineage_id: string }>('SELECT lineage_id FROM sessions'))!.lineage_id;
    const b = sessionTokenOf(await reauth(app, a))!;
    const c = sessionTokenOf(await client(app, b)('POST', '/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }))!;
    const d = sessionTokenOf(await app.request(postJson('/api/v1/auth/login', { email: OWNER, password: NEW_PASSWORD }, { cookie: `__Host-pappu_session=${c}` })))!;
    expect((await me(app, d)).status).toBe(200);
    const elsewhere = sessionTokenOf(await login(app, NEW_PASSWORD))!;
    const rows = await db.all<{ lineage_id: string }>('SELECT lineage_id FROM sessions ORDER BY created_at, id');
    expect(rows.map((r) => r.lineage_id).filter((l) => l === root)).toHaveLength(1); // D continues A's lineage
    expect(rows.some((r) => r.lineage_id !== root)).toBe(true); // the other device has its own
    void elsewhere;
  });

  it('a wrong password in the race is still refused and sets no cookie', async () => {
    const { app, db } = setup();
    const a = sessionTokenOf(await register(app))!;
    const restore = interleave(db, isRotationBatch, 'before', async () => {
      const b = sessionTokenOf(await reauth(app, a))!;
      await reauth(app, b);
    });
    // The wrong password is rejected before any rotation is attempted, so trigger the race with a correct one first.
    const ok = await reauth(app, a);
    restore();
    expect(ok.status).toBe(204);
    const wrong = await reauth(app, a, 'not the password');
    expect(wrong.status).toBe(401); // the old token is dead: refused at authentication
    expect(wrong.headers.getSetCookie()).toEqual([]);
  });
});
