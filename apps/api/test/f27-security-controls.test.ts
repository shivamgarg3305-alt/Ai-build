// F2.7: key configuration, emergency kill switches and the owner-only security status.
import { DEVICE_COOKIE, SESSION_COOKIE, errorResponseSchema, securityStatusSchema } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { createSession } from '../src/auth/sessions';
import { migrateSqlite } from '../src/db/migrate-node';
import { SqliteDatabase } from '../src/db/sqlite';
import type { Database } from '../src/db/types';
import { loadConfig } from '../src/env';
import { AI_ACTIVE_ENV, AI_KEY, AUDIT_SECRET, BOOTSTRAP, JOURNAL_SECRET, CSRF_HEADERS, DEVICE_SECRET, MIGRATIONS_DIR, PASSWORD, SECRET, THROTTLE_SECRET, client, createTestApp, fakeProvider, loginOwner, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-01T10:00:00.000Z');
const MIN = 60_000;
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;

function newClock() {
  let t = START;
  return { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
}

async function setup(options: { db?: Database; env?: Record<string, string>; provider?: NonNullable<Parameters<typeof createTestApp>[0]>['provider'] } = {}) {
  const clock = newClock();
  const ctx = createTestApp({
    ...(options.db ? { migrate: false } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    overrides: { now: clock.now, ...(options.db ? { db: options.db } : {}) },
  });
  const db = options.db ?? ctx.db;
  const token = await registerOwner(ctx.app);
  const call = client(ctx.app, token);
  const owner = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding'))!.user_id;
  const setSwitch = (name: string, enabled: boolean) => call('PUT', '/security/switches', { name, enabled });
  const status = async () => securityStatusSchema.parse(await (await call('GET', '/security/status')).json());
  return { ...ctx, db, clock, token, call, owner, setSwitch, status };
}

/** An action approved and ready to run (needs prepare + execute on preferences). */
async function approvedAction(ctx: Awaited<ReturnType<typeof setup>>) {
  for (const capability of ['prepare', 'execute']) expect((await ctx.call('PUT', '/permissions', { capability, resource: 'preferences', state: 'enabled' })).status).toBe(200);
  const a = ((await (await ctx.call('POST', '/actions', { type: 'preference.add', payload: { text: 'Use metric units.' } })).json()) as { action: { id: string; payloadHash: string } }).action;
  await ctx.call('POST', `/actions/${a.id}/submit`);
  const ok = ((await (await ctx.call('POST', `/actions/${a.id}/approve`, { payloadHash: a.payloadHash })).json()) as { action: { approval: { id: string } } }).action;
  return { id: a.id, payloadHash: a.payloadHash, approvalId: ok.approval.id };
}

const BASE = { NODE_ENV: 'production', APP_ORIGIN: 'https://pappu.example.test', SESSION_SECRET: SECRET, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}` };
const configError = (env: Record<string, string>) => {
  try {
    loadConfig(env);
    return null;
  } catch (error) {
    return String(error);
  }
};

describe('F2.7 key configuration (fail closed, never echoing a value)', () => {
  it('accepts the complete configuration', () => {
    expect(configError(BASE)).toBeNull();
  });

  it.each([
    ['SESSION_SECRET', /SESSION_SECRET: one of SESSION_KEYS or SESSION_SECRET is required/],
    ['THROTTLE_KEYS', /THROTTLE_KEYS: required/],
    ['DEVICE_KEYS', /DEVICE_KEYS: required/],
    ['AUDIT_KEYS', /AUDIT_KEYS: required/],
  ])('refuses to start without %s outside tests', (name, message) => {
    const env: Record<string, string> = { ...BASE };
    delete env[name];
    expect(configError(env)).toMatch(message);
  });

  it.each([
    ['a short secret', { AUDIT_KEYS: 'a1:short' }, /at least 32/],
    ['a malformed key id', { DEVICE_KEYS: `D-1:${DEVICE_SECRET}` }, /id of 1-16 lowercase/],
    ['a duplicated key id', { THROTTLE_KEYS: `t1:${THROTTLE_SECRET},t1:${'another-throttle'.padEnd(40, 'q')}` }, /listed twice/],
    ['the same secret under two ids', { AUDIT_KEYS: `a2:${AUDIT_SECRET},a1:${AUDIT_SECRET}` }, /same secret is listed under two key ids/],
    ['an unknown emergency switch', { EMERGENCY_DISABLE: 'action_execution,everything' }, /EMERGENCY_DISABLE: unknown switch name\(s\) everything/],
  ])('refuses %s', (_name, override, message) => {
    expect(configError({ ...BASE, ...override })).toMatch(message);
  });

  it.each([
    ['THROTTLE_KEYS', 'SESSION_SECRET', { THROTTLE_KEYS: `t1:${SECRET}` }],
    ['DEVICE_KEYS', 'SESSION_SECRET', { DEVICE_KEYS: `d1:${SECRET}` }],
    ['DEVICE_KEYS', 'THROTTLE_KEYS', { DEVICE_KEYS: `d1:${THROTTLE_SECRET}` }],
    ['AUDIT_KEYS', 'DEVICE_KEYS', { AUDIT_KEYS: `a1:${DEVICE_SECRET}` }],
    ['AUDIT_KEYS', 'THROTTLE_KEYS', { AUDIT_KEYS: `a1:${THROTTLE_SECRET}` }],
    ['BOOTSTRAP_TOKEN', 'AUDIT_KEYS', { BOOTSTRAP_TOKEN: AUDIT_SECRET }],
    ['GEMINI_API_KEY', 'SESSION_SECRET', { GEMINI_API_KEY: SECRET }],
  ])('refuses %s reusing a secret of %s, without printing it', (name, other, override) => {
    const error = configError({ ...BASE, ...override });
    expect(error).toContain(`${name}: must not reuse a secret already used by ${other}`);
    for (const secret of [SECRET, THROTTLE_SECRET, DEVICE_SECRET, AUDIT_SECRET]) expect(error).not.toContain(secret);
  });

  it('a retained old audit key keeps history verifiable; removing it is reported, never hidden', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const first = await setup({ db: raw });
    await first.call('POST', '/assistant/preferences', { text: 'Before rotation.' });
    const next = `a2:${'rotated-audit-key-'.padEnd(48, 'r')}`;
    const rotated = createTestApp({ migrate: false, env: { AUDIT_KEYS: `${next},a1:${AUDIT_SECRET}` }, overrides: { db: raw, now: first.clock.now } });
    const call = client(rotated.app, await loginOwner(rotated.app));
    const status = securityStatusSchema.parse(await (await call('GET', '/security/status')).json());
    expect(status.audit.status).toBe('verified');
    const auditKey = status.keys.find((k) => k.name === 'AUDIT_KEYS')!;
    expect(auditKey.versions.map((v) => v.id)).toEqual(['a2', 'a1']);
    expect(auditKey.versions[1]!.inUse).toBeGreaterThan(0); // a1 signed history: it must stay
    expect(auditKey.missingVersions).toEqual([]);

    // Retiring a1 too early: verification FAILS and the status says exactly why.
    const retired = createTestApp({ migrate: false, env: { AUDIT_KEYS: next }, overrides: { db: raw, now: first.clock.now } });
    expect((await verifyAuditChain(raw, retired.services.config.auditKeys)).status).toBe('failed');
  });
});

describe('F2.7 emergency switches are enforced on the server', () => {
  it('action_execution: no approval and no execution while frozen; actions are left exactly as they were', async () => {
    const ctx = await setup();
    const a = await approvedAction(ctx);
    expect((await ctx.setSwitch('action_execution', false)).status).toBe(200);
    const run = await ctx.call('POST', `/actions/${a.id}/execute`, { approvalId: a.approvalId });
    expect(run.status).toBe(503);
    expect(await errorOf(run)).toMatchObject({ code: 'capability_disabled', details: { switch: 'action_execution' } });
    expect(await ctx.db.first('SELECT status FROM action_requests WHERE id = ?', [a.id])).toEqual({ status: 'approved' });
    expect(await ctx.db.first('SELECT consumed_at FROM action_approvals WHERE id = ?', [a.approvalId])).toEqual({ consumed_at: null });
    expect(await ctx.db.all('SELECT id FROM user_preferences')).toEqual([]);
    // Approving another action is frozen too.
    const b = ((await (await ctx.call('POST', '/actions', { type: 'preference.add', payload: { text: 'b' } })).json()) as { action: { id: string; payloadHash: string } }).action;
    await ctx.call('POST', `/actions/${b.id}/submit`);
    expect((await ctx.call('POST', `/actions/${b.id}/approve`, { payloadHash: b.payloadHash })).status).toBe(503);
    // Turning it back on resumes the SAME approval (it was never consumed), within its lifetime.
    expect((await ctx.setSwitch('action_execution', true)).status).toBe(200);
    const done = await ctx.call('POST', `/actions/${a.id}/execute`, { approvalId: a.approvalId });
    expect(((await done.json()) as { action: { status: string } }).action.status).toBe('completed');
  });

  it('action_execution: an approval that expires while frozen is NOT revived by unfreezing', async () => {
    const ctx = await setup();
    const a = await approvedAction(ctx);
    await ctx.setSwitch('action_execution', false);
    ctx.clock.advance(11 * MIN);
    const reauth = await ctx.call('POST', '/auth/reauth', { password: PASSWORD });
    expect(reauth.status).toBe(204);
    const call = client(ctx.app, sessionTokenOf(reauth)!); // re-authentication rotates the session (same lineage)
    expect((await call('PUT', '/security/switches', { name: 'action_execution', enabled: true })).status).toBe(200);
    const res = await call('POST', `/actions/${a.id}/execute`, { approvalId: a.approvalId });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('approval_expired');
  });

  it('permission_grants: granting and re-enabling are frozen; disabling and revoking always work', async () => {
    const ctx = await setup();
    const read = ((await (await ctx.call('PUT', '/permissions', { capability: 'read', resource: 'email', state: 'enabled' })).json()) as { permission: { id: string } }).permission;
    await ctx.call('PUT', '/permissions', { capability: 'prepare', resource: 'email', state: 'disabled' });
    expect((await ctx.setSwitch('permission_grants', false)).status).toBe(200);
    const grant = await ctx.call('PUT', '/permissions', { capability: 'execute', resource: 'email', state: 'enabled' });
    expect(grant.status).toBe(503);
    expect((await errorOf(grant)).code).toBe('capability_disabled');
    expect((await ctx.call('PUT', '/permissions', { capability: 'read', resource: 'email', state: 'disabled' })).status).toBe(200);
    expect((await ctx.call('PUT', '/permissions', { capability: 'read', resource: 'email', state: 'enabled' })).status).toBe(503);
    expect((await ctx.call('DELETE', `/permissions/${read.id}`)).status).toBe(204);
    expect(await ctx.db.all("SELECT capability FROM owner_permissions WHERE state = 'enabled'")).toEqual([]);
  });

  it('ai_responses: nothing reaches the provider and nothing is stored', async () => {
    const { provider, requests } = fakeProvider();
    const ctx = await setup({ env: AI_ACTIVE_ENV, provider });
    await ctx.setSwitch('ai_responses', false);
    const res = await ctx.call('POST', '/assistant/respond', { message: 'Hello' });
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('capability_disabled');
    expect(requests).toHaveLength(0);
    expect(await ctx.db.all('SELECT id FROM messages')).toEqual([]);
    await ctx.setSwitch('ai_responses', true);
    expect((await ctx.call('POST', '/assistant/respond', { message: 'Hello' })).status).toBe(200);
  });

  it('device_enrollment: sign-in still works but registers no new trusted browser; existing ones keep working', async () => {
    const ctx = await setup();
    const login = () => ctx.app.request('/api/v1/auth/login', { method: 'POST', headers: { ...CSRF_HEADERS, 'content-type': 'application/json', ...(deviceCookie ? { cookie: deviceCookie } : {}) }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    let deviceCookie: string | undefined;
    const known = await login();
    deviceCookie = known.headers.getSetCookie().find((h) => h.startsWith(`${DEVICE_COOKIE}=`))!.split(';')[0];
    const before = (await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM trusted_devices'))!.n;
    await ctx.setSwitch('device_enrollment', false);
    // A known browser still signs in and rotates its device secret.
    const again = await login();
    expect(again.status).toBe(200);
    expect(again.headers.getSetCookie().some((h) => h.startsWith(`${DEVICE_COOKIE}=`))).toBe(true);
    // A new browser signs in, but is not registered.
    deviceCookie = undefined;
    const fresh = await login();
    expect(fresh.status).toBe(200);
    expect(fresh.headers.getSetCookie().some((h) => h.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    expect(fresh.headers.getSetCookie().some((h) => h.startsWith(`${DEVICE_COOKIE}=`))).toBe(false);
    expect((await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM trusted_devices'))!.n).toBe(before);
  });

  it('recording does not exist: it is off and cannot be turned on, by the API or the database', async () => {
    const ctx = await setup();
    const res = await ctx.setSwitch('recording', true);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('capability_unavailable');
    await expect(ctx.db.run("UPDATE emergency_switches SET enabled = 1, version = version + 1 WHERE name = 'recording'")).rejects.toThrow(/CHECK/);
    await expect(ctx.db.run("UPDATE emergency_switches SET enabled = 1, available = 1, version = version + 1 WHERE name = 'recording'")).rejects.toThrow(/switch_protected/);
    await expect(ctx.db.run("INSERT INTO emergency_switches (name, enabled, available, version, updated_at) VALUES ('ai_responses', 1, 1, 1, 'now')")).rejects.toThrow(/switch_protected/);
    await expect(ctx.db.run('DELETE FROM emergency_switches')).rejects.toThrow(/switch_protected/);
  });

  it('integrations (F8, local mock providers only) is available but OFF until the owner turns it on; availability cannot be changed', async () => {
    const ctx = await setup();
    const row = await ctx.db.first<{ enabled: number; available: number }>("SELECT enabled, available FROM emergency_switches WHERE name = 'integrations'");
    expect(row).toEqual({ enabled: 0, available: 1 });
    await expect(ctx.db.run("UPDATE emergency_switches SET available = 0, version = version + 1, enabled = 1 WHERE name = 'integrations'")).rejects.toThrow(/switch_protected|CHECK/);
    expect((await ctx.setSwitch('integrations', true)).status).toBe(200);
    expect((await ctx.setSwitch('integrations', false)).status).toBe(200);
  });
});

describe('F2.7 clients cannot override switches', () => {
  it('rejects extra fields and unknown switches; EMERGENCY_DISABLE cannot be undone through the API', async () => {
    const { provider, requests } = fakeProvider();
    const ctx = await setup({ env: { ...AI_ACTIVE_ENV, EMERGENCY_DISABLE: 'ai_responses' }, provider });
    for (const body of [{ name: 'ai_responses', enabled: true, force: true }, { name: 'everything', enabled: true }, { name: 'ai_responses', enabled: 'yes' }, { name: 'ai_responses' }]) {
      expect((await ctx.call('PUT', '/security/switches', body)).status, JSON.stringify(body)).toBe(400);
    }
    const res = await ctx.setSwitch('ai_responses', true);
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('forced_off_by_server');
    // The database row says enabled, yet the capability is off: the server override wins.
    expect(await ctx.db.first("SELECT enabled FROM emergency_switches WHERE name = 'ai_responses'")).toEqual({ enabled: 1 });
    expect((await ctx.call('POST', '/assistant/respond', { message: 'hi' })).status).toBe(503);
    expect(requests).toHaveLength(0);
    expect((await ctx.status()).switches.find((s) => s.name === 'ai_responses')).toMatchObject({ active: false, forcedOff: true });
  });

  it('switch changes need the owner, CSRF and a recent password proof', async () => {
    const ctx = await setup();
    const anonymous = await ctx.app.request('/api/v1/security/switches', { method: 'PUT', headers: { ...CSRF_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'action_execution', enabled: false }) });
    expect(anonymous.status).toBe(401);
    await ctx.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'o@example.test', 'O', 'x')");
    const { token } = await createSession(ctx.db, ctx.services.config.sessionKeys, 'other', ctx.services.config.session, ctx.clock.now(), { deviceLabel: 'O' });
    expect((await client(ctx.app, token)('PUT', '/security/switches', { name: 'action_execution', enabled: false })).status).toBe(403);
    ctx.clock.advance(11 * MIN);
    const stale = await ctx.setSwitch('action_execution', false);
    expect(stale.status).toBe(403);
    expect((await errorOf(stale)).code).toBe('reauth_required');
    expect(await ctx.db.first("SELECT enabled FROM emergency_switches WHERE name = 'action_execution'")).toEqual({ enabled: 1 });
    const reauth = await ctx.call('POST', '/auth/reauth', { password: PASSWORD });
    expect(reauth.status).toBe(204);
    expect((await client(ctx.app, sessionTokenOf(reauth)!)('PUT', '/security/switches', { name: 'action_execution', enabled: false })).status).toBe(200);
  });
});

describe('F2.7 audit and concurrency', () => {
  it('every switch change is in the verified audit chain; a no-op is not', async () => {
    const ctx = await setup();
    await ctx.setSwitch('device_enrollment', false);
    await ctx.setSwitch('device_enrollment', false); // no change
    await ctx.setSwitch('device_enrollment', true);
    const events = await ctx.db.all<{ event: string; entity_id: string }>("SELECT event, entity_id FROM audit_logs WHERE event LIKE 'security.%' ORDER BY chain_seq");
    expect(events).toEqual([{ event: 'security.switch_disabled', entity_id: 'device_enrollment' }, { event: 'security.switch_enabled', entity_id: 'device_enrollment' }]);
    expect(await verifyAuditChain(ctx.db, ctx.services.config.auditKeys)).toMatchObject({ status: 'verified' });
  });

  const withLatency = (db: Database): Database => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
    return {
      driver: db.driver,
      all: async (sql, params) => (await pause(), db.all(sql, params)),
      first: async (sql, params) => (await pause(), db.first(sql, params)),
      run: async (sql, params) => (await pause(), db.run(sql, params)),
      batch: async (statements) => (await pause(), db.batch(statements)),
      ping: () => db.ping(),
    };
  };

  it('parallel identical switch changes: one change, one version bump, one audit entry', async () => {
    const raw = SqliteDatabase.open(':memory:');
    migrateSqlite(raw, MIGRATIONS_DIR);
    const ctx = await setup({ db: withLatency(raw) });
    const results = await Promise.all(Array.from({ length: 6 }, () => ctx.setSwitch('action_execution', false)));
    const bodies = await Promise.all(results.filter((r) => r.status === 200).map(async (r) => (await r.json()) as { changed: boolean }));
    expect(bodies.filter((b) => b.changed)).toHaveLength(1);
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(await raw.first("SELECT enabled, version FROM emergency_switches WHERE name = 'action_execution'")).toEqual({ enabled: 0, version: 2 });
    expect(await raw.all("SELECT id FROM audit_logs WHERE event = 'security.switch_disabled'")).toHaveLength(1);
  });

  it('immediate effect: an execution racing the freeze either started before it, or did not run at all', async () => {
    for (let round = 0; round < 6; round++) {
      const raw = SqliteDatabase.open(':memory:');
      migrateSqlite(raw, MIGRATIONS_DIR);
      const ctx = await setup({ db: withLatency(raw) });
      const a = await approvedAction(ctx);
      await Promise.all([ctx.call('POST', `/actions/${a.id}/execute`, { approvalId: a.approvalId }), ctx.setSwitch('action_execution', false)]);
      const seq = async (event: string) => (await raw.first<{ chain_seq: number }>('SELECT chain_seq FROM audit_logs WHERE event = ?', [event]))?.chain_seq;
      const started = await seq('action.execution_started');
      const frozen = (await seq('security.switch_disabled'))!;
      if (started !== undefined) expect(started).toBeLessThan(frozen);
      else expect(await raw.all('SELECT id FROM user_preferences')).toEqual([]);
    }
  });

  it('immediate effect: a grant racing the freeze either committed before it, or was refused', async () => {
    for (let round = 0; round < 6; round++) {
      const raw = SqliteDatabase.open(':memory:');
      migrateSqlite(raw, MIGRATIONS_DIR);
      const ctx = await setup({ db: withLatency(raw) });
      await Promise.all([ctx.call('PUT', '/permissions', { capability: 'execute', resource: 'email', state: 'enabled' }), ctx.setSwitch('permission_grants', false)]);
      const seq = async (event: string) => (await raw.first<{ chain_seq: number }>('SELECT chain_seq FROM audit_logs WHERE event = ?', [event]))?.chain_seq;
      const granted = await seq('permission.granted');
      const frozen = (await seq('security.switch_disabled'))!;
      if (granted !== undefined) expect(granted).toBeLessThan(frozen);
      else expect(await raw.all('SELECT id FROM owner_permissions')).toEqual([]);
    }
  });
});

describe('F2.7 owner-only security status', () => {
  it('is visible to the owner only, and contains no secret value', async () => {
    const ctx = await setup({ env: { ...AI_ACTIVE_ENV } });
    expect((await ctx.app.request('/api/v1/security/status')).status).toBe(401);
    await ctx.db.run("INSERT INTO users (id, email, display_name, password_hash) VALUES ('other', 'o@example.test', 'O', 'x')");
    const { token } = await createSession(ctx.db, ctx.services.config.sessionKeys, 'other', ctx.services.config.session, ctx.clock.now(), { deviceLabel: 'O' });
    const other = await client(ctx.app, token)('GET', '/security/status');
    expect(other.status).toBe(403);
    expect(await other.text()).not.toContain('AUDIT_KEYS');
    const res = await ctx.call('GET', '/security/status');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    for (const secret of [SECRET, THROTTLE_SECRET, DEVICE_SECRET, AUDIT_SECRET, JOURNAL_SECRET, BOOTSTRAP, AI_KEY]) expect(text).not.toContain(secret);
    const status = securityStatusSchema.parse(JSON.parse(text));
    expect(status.audit.status).toBe('verified');
    expect(status.keys.map((k) => [k.name, k.configured])).toEqual([
      ['SESSION_KEYS / SESSION_SECRET', true], ['THROTTLE_KEYS', true], ['DEVICE_KEYS', true], ['AUDIT_KEYS', true], ['DELETION_JOURNAL_KEYS', true], ['BOOTSTRAP_TOKEN', true], ['GEMINI_API_KEY', true],
    ]);
    expect(status.switches.map((s) => [s.name, s.active])).toEqual([
      ['ai_responses', true], ['action_execution', true], ['permission_grants', true], ['device_enrollment', true], ['integrations', false], ['recording', false],
    ]);
    expect(status.sessions.active).toBeGreaterThanOrEqual(1);
    expect(status.devices.active).toBe(0); // registration does not register a device
  });

  it('lists the outstanding warnings', async () => {
    const ctx = await setup();
    await ctx.setSwitch('device_enrollment', false);
    const codes = (await ctx.status()).warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['bootstrap_token_set', 'no_recovery_codes', 'switch_off']));
    expect(codes).not.toContain('audit_failed');
    // A broken audit chain is critical.
    await ctx.db.run('DROP TRIGGER audit_logs_no_update');
    await ctx.db.run("UPDATE audit_logs SET metadata = '{}' WHERE chain_seq = 2");
    const after = await ctx.status();
    expect(after.audit.status).toBe('failed');
    expect(after.warnings).toContainEqual(expect.objectContaining({ level: 'critical', code: 'audit_failed' }));
  });
});
