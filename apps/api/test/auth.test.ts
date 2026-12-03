import { authSessionResponseSchema, errorResponseSchema, meResponseSchema } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/auth/password';
import { BOOTSTRAP, CSRF_HEADERS, PASSWORD, createTestApp, postJson, sessionCookieHeader, sessionTokenOf } from './helpers';

const register = { email: 'Owner@Example.test', displayName: 'Owner', password: PASSWORD, bootstrapToken: BOOTSTRAP };

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const hash = await hashPassword(PASSWORD, 100_000);
    expect(hash).toMatch(/^pbkdf2-sha256\$v2\$100000\$/);
    expect((await verifyPassword(PASSWORD, hash, 100_000)).ok).toBe(true);
    expect((await verifyPassword('wrong password!!', hash, 100_000)).ok).toBe(false);
  });

  it('salts every hash and rejects malformed stored values', async () => {
    expect(await hashPassword(PASSWORD, 100_000)).not.toBe(await hashPassword(PASSWORD, 100_000));
    expect((await verifyPassword(PASSWORD, 'garbage', 100_000)).ok).toBe(false);
    expect((await verifyPassword(PASSWORD, 'pbkdf2-sha256$abc$x$y', 100_000)).ok).toBe(false);
  });
});

describe('auth API', () => {
  it('registers the first user, normalises email, and returns a usable session', async () => {
    const { app, db } = createTestApp();
    const res = await app.request(postJson('/api/v1/auth/register', register));
    expect(res.status).toBe(201);
    const body = authSessionResponseSchema.parse(await res.json());
    expect(body.user.email).toBe('owner@example.test');
    expect(JSON.stringify(body)).not.toContain('pbkdf2');
    // F2.2: the session travels only in the HttpOnly cookie, never in the body.
    const token = sessionTokenOf(res)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(body)).not.toContain(token);

    const me = await app.request('/api/v1/auth/me', { headers: sessionCookieHeader(token) });
    expect(me.status).toBe(200);
    expect(meResponseSchema.parse(await me.json()).user.id).toBe(body.user.id);

    // The raw token is never stored.
    const stored = await db.all<{ token_hash: string }>('SELECT token_hash FROM sessions');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_hash).not.toContain(token);
  });

  it('closes registration after the first owner', async () => {
    const { app } = createTestApp();
    await app.request(postJson('/api/v1/auth/register', register));
    const second = await app.request(postJson('/api/v1/auth/register', { ...register, email: 'other@example.test' }));
    expect(second.status).toBe(403);
    expect(errorResponseSchema.parse(await second.json()).error.code).toBe('registration_refused');
  });

  it('refuses concurrent registrations beyond the first', async () => {
    const { app, db } = createTestApp();
    const results = await Promise.all(
      [1, 2, 3].map((n) => app.request(postJson('/api/v1/auth/register', { ...register, email: `u${n}@example.test` }))),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await db.all('SELECT id FROM users')).toHaveLength(1);
  });

  it('logs in with correct credentials and rejects bad ones with one generic error', async () => {
    const { app } = createTestApp();
    await app.request(postJson('/api/v1/auth/register', register));

    const ok = await app.request(postJson('/api/v1/auth/login', { email: 'owner@example.test', password: PASSWORD }));
    expect(ok.status).toBe(200);
    authSessionResponseSchema.parse(await ok.json());

    const wrongPassword = await app.request(postJson('/api/v1/auth/login', { email: 'owner@example.test', password: 'nope-nope-nope' }));
    const unknownEmail = await app.request(postJson('/api/v1/auth/login', { email: 'ghost@example.test', password: PASSWORD }));
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    const a = errorResponseSchema.parse(await wrongPassword.json()).error;
    const b = errorResponseSchema.parse(await unknownEmail.json()).error;
    expect(a.code).toBe('invalid_credentials');
    expect(a.message).toBe(b.message);
  });

  it('rejects missing, malformed and unknown tokens, and no longer accepts a bearer token at all', async () => {
    const { app } = createTestApp();
    const reg = await app.request(postJson('/api/v1/auth/register', register));
    const valid = sessionTokenOf(reg)!;
    expect((await app.request('/api/v1/auth/me')).status).toBe(401);
    expect((await app.request('/api/v1/auth/me', { headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect((await app.request('/api/v1/auth/me', { headers: sessionCookieHeader('not-a-real-token') })).status).toBe(401);
    expect((await app.request('/api/v1/auth/me', { headers: sessionCookieHeader('A'.repeat(43)) })).status).toBe(401);
    // F2.2: a VALID token sent the old way (Authorization: Bearer) is refused; only the cookie authenticates.
    expect((await app.request('/api/v1/auth/me', { headers: { authorization: `Bearer ${valid}` } })).status).toBe(401);
    expect((await app.request('/api/v1/auth/me', { headers: sessionCookieHeader(valid) })).status).toBe(200);
  });

  it('rejects expired sessions', async () => {
    const { app, db } = createTestApp();
    const res = await app.request(postJson('/api/v1/auth/register', register));
    const token = sessionTokenOf(res)!;
    await db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'");
    expect((await app.request('/api/v1/auth/me', { headers: sessionCookieHeader(token) })).status).toBe(401);
  });

  it('logs out, invalidating the token', async () => {
    const { app } = createTestApp();
    const res = await app.request(postJson('/api/v1/auth/register', register));
    const headers = sessionCookieHeader(sessionTokenOf(res)!);
    expect((await app.request(postJson('/api/v1/auth/logout', {}, headers))).status).toBe(204);
    expect((await app.request('/api/v1/auth/me', { headers })).status).toBe(401);
  });

  it('writes audit records for auth events without storing credentials', async () => {
    const { app, db } = createTestApp();
    const res = await app.request(postJson('/api/v1/auth/register', register));
    const token = sessionTokenOf(res)!;
    await app.request(postJson('/api/v1/auth/login', { email: 'owner@example.test', password: 'wrong-password-1' }));
    await app.request(postJson('/api/v1/auth/login', { email: 'owner@example.test', password: PASSWORD }));
    await app.request(postJson('/api/v1/auth/logout', {}, sessionCookieHeader(token)));
    const rows = await db.all<{ event: string; metadata: string }>("SELECT event, metadata FROM audit_logs WHERE event <> 'audit.legacy_sealed' ORDER BY rowid"); // F2.5: entry 1 is the legacy seal
    // F2.1: individual failures go to logs only; audit rows record state transitions, and the successful sign-in
    // records how many failures preceded it.
    // F2.3: the first successful sign-in from a browser registers it as a trusted device.
    expect(rows.map((r) => r.event)).toEqual(['auth.register', 'auth.device_registered', 'auth.login', 'auth.logout']);
    expect(JSON.parse(rows[2]!.metadata)).toEqual({ priorFailures: 1, rotated: false, trustedDevice: false });
    expect(JSON.stringify(rows)).not.toContain('wrong-password-1');
  });

  it('validates request bodies', async () => {
    const { app } = createTestApp();
    const bad = await app.request(postJson('/api/v1/auth/register', { email: 'nope', displayName: '', password: 'short' }));
    expect(bad.status).toBe(400);
    const err = errorResponseSchema.parse(await bad.json()).error;
    expect(err.code).toBe('validation_error');
    expect((err.details as { path: string }[]).map((d) => d.path).sort()).toEqual(['bootstrapToken', 'displayName', 'email', 'password']);

    const notJson = await app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: '{oops' });
    expect(notJson.status).toBe(400);
    expect(errorResponseSchema.parse(await notJson.json()).error.code).toBe('invalid_json');
  });
});
