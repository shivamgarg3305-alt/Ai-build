import { errorResponseSchema, healthResponseSchema, publicHealthResponseSchema } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/types';
import { CSRF_HEADERS, createTestApp, registerOwner, sessionCookieHeader } from './helpers';

/** A signed-in request to the detailed health endpoint (F2.2: details are not public). */
async function details(app: ReturnType<typeof createTestApp>['app'], token: string) {
  return app.request('/api/v1/health/details', { headers: sessionCookieHeader(token) });
}

describe('GET /api/v1/health (public liveness, F2.2)', () => {
  it('reveals only that the API is up: no version, environment, driver, schema or database state', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/v1/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ok' });
    expect(publicHealthResponseSchema.parse(body)).toEqual({ status: 'ok' });
  });

  it('stays minimal even when the database is down or unmigrated (no database work for the public)', async () => {
    const fail = () => Promise.reject(new Error('db down'));
    const broken: Database = { driver: 'sqlite', all: fail, first: fail, run: fail, batch: fail, ping: fail };
    for (const app of [createTestApp({ overrides: { db: broken } }).app, createTestApp({ migrate: false }).app]) {
      const res = await app.request('/api/v1/health');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
    }
  });

  it('refuses the detailed report without a session', async () => {
    const { app } = createTestApp();
    expect((await app.request('/api/v1/health/details')).status).toBe(401);
  });
});

describe('GET /api/v1/health/details (signed in)', () => {
  it('reports ok with a connected, migrated database', async () => {
    const { app } = createTestApp();
    const res = await details(app, await registerOwner(app));
    expect(res.status).toBe(200);
    const body = healthResponseSchema.parse(await res.json());
    expect(body.status).toBe('ok');
    expect(body.checks.database).toMatchObject({ status: 'ok', driver: 'sqlite', schema: 'ready' });
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('reports degraded (503) when migrations have not been applied', async () => {
    // Signed in on a migrated database, then the instruction ledger table is dropped.
    const { app, db } = createTestApp();
    const token = await registerOwner(app);
    await db.run('DROP TABLE ai_usage');
    const res = await details(app, token);
    expect(res.status).toBe(503);
    const body = healthResponseSchema.parse(await res.json());
    expect(body.status).toBe('degraded');
    expect(body.checks.database.schema).toBe('missing');
  });

  it('reports degraded (503) when the database is unreachable', async () => {
    // The session lookup must succeed, so only the health check's own queries fail.
    const { app, db } = createTestApp();
    const token = await registerOwner(app);
    let broken = false;
    const original = db.ping.bind(db);
    db.ping = () => (broken ? Promise.reject(new Error('db down')) : original());
    broken = true;
    const res = await details(app, token);
    expect(res.status).toBe(503);
    const body = healthResponseSchema.parse(await res.json());
    expect(body.checks.database.status).toBe('error');
    expect(JSON.stringify(body)).not.toContain('db down');
  });

  it('echoes a valid inbound request id and replaces an invalid one', async () => {
    const { app } = createTestApp();
    const ok = await app.request('/api/v1/health', { headers: { 'x-request-id': 'req-12345678' } });
    expect(ok.headers.get('x-request-id')).toBe('req-12345678');
    const bad = await app.request('/api/v1/health', { headers: { 'x-request-id': 'bad id!' } });
    expect(bad.headers.get('x-request-id')).not.toBe('bad id!');
  });
});

describe('platform behaviour', () => {
  it('returns a JSON 404 in the standard error shape', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/v1/nope');
    expect(res.status).toBe(404);
    const body = errorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe('not_found');
    expect(body.error.requestId).toBeTruthy();
  });

  it('hides unexpected error details behind a generic 500', async () => {
    const throwing: Database = {
      driver: 'sqlite',
      all: () => Promise.reject(new Error('secret internals')),
      first: () => Promise.reject(new Error('secret internals')),
      run: () => Promise.reject(new Error('secret internals')),
      batch: () => Promise.reject(new Error('secret internals')),
      ping: () => Promise.resolve(),
    };
    const { app } = createTestApp({ overrides: { db: throwing } });
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...CSRF_HEADERS },
      body: JSON.stringify({ email: 'a@b.test', password: 'whatever-password' }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret internals');
    expect(errorResponseSchema.parse(JSON.parse(text)).error.code).toBe('internal_error');
  });

  it('answers no CORS preflight and grants no cross-origin access, for any origin (F2.2 one origin)', async () => {
    const { app } = createTestApp();
    for (const origin of ['http://localhost:5173', 'https://evil.test', 'null']) {
      const preflight = await app.request('/api/v1/auth/login', {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, x-pappu-request' },
      });
      expect(preflight.status, origin).not.toBe(204);
      const get = await app.request('/api/v1/health', { headers: { origin } });
      for (const res of [preflight, get]) {
        expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
        expect(res.headers.get('access-control-allow-credentials'), origin).toBeNull();
        expect(res.headers.get('access-control-allow-headers'), origin).toBeNull();
      }
    }
  });

  it('rejects oversized bodies with 413', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024), ...CSRF_HEADERS },
      body: JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it('sets secure headers (the full set is asserted in browser-security.test.ts)', async () => {
    const { app } = createTestApp();
    const res = await app.request('/api/v1/health');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
