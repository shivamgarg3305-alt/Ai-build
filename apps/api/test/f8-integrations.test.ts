// F8: the integration framework with LOCAL MOCK PROVIDERS ONLY. Synthetic data only; nothing contacts a network
// (asserted: fetch is never called). Covers connection, permissions, imports, provenance, untrusted content, expiry,
// disconnection, the emergency switch and audit integrity.
import { SESSION_COOKIE, errorResponseSchema, importResultSchema, importedRecordsResponseSchema, integrationResponseSchema, integrationsResponseSchema, type ImportedRecord } from '@assistant/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditChain } from '../src/auth/audit';
import { findEnabledPermission } from '../src/control/permissions';
import { CSRF_HEADERS, PASSWORD, client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

async function setup() {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const ctx = createTestApp({ overrides: { now: clock.now } });
  let token = await registerOwner(ctx.app);
  // Re-authentication rotates the session (F2.2), so the caller follows the newest cookie like a browser.
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await client(ctx.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return res;
  };
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await api(method, path, body);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) };
  };
  const signIn = async () => {
    const res = await ctx.app.request('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...CSRF_HEADERS }, body: JSON.stringify({ email: 'owner@example.test', password: PASSWORD }) });
    expect(res.status).toBe(200);
    token = sessionTokenOf(res)!;
  };
  const reauth = async () => expect((await api('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
  const switchOn = async (enabled = true) => expect((await api('PUT', '/security/switches', { name: 'integrations', enabled })).status).toBe(200);
  const grant = (provider: string, scope: string, capability: string, state: 'enabled' | 'disabled' = 'enabled') => json('PUT', `/integrations/${provider}/permissions`, { scope, capability, state });
  const records = async (query = '') => importedRecordsResponseSchema.parse((await json('GET', `/integrations/records${query}`)).body).records;
  const count = async (sql: string) => (await ctx.db.first<{ n: number }>(sql))!.n;
  const userId = (await ctx.db.first<{ id: string }>('SELECT id FROM users'))!.id;
  return { ...ctx, clock, api, json, signIn, reauth, cookie: () => `${SESSION_COOKIE}=${token}`, switchOn, grant, records, count, userId };
}

/** Connected calendar with read granted. */
async function connectedCalendar() {
  const s = await setup();
  await s.switchOn();
  expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
  expect((await s.grant('mock_calendar', 'events', 'read')).status).toBe(200);
  return s;
}

const codeOf = (body: unknown) => errorResponseSchema.parse(body).error.code;

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('F8 tests must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

describe('F8 defaults: everything disconnected and disabled', () => {
  it('starts with the integrations switch off and every provider disconnected, with no permissions', async () => {
    const s = await setup();
    const list = integrationsResponseSchema.parse((await s.json('GET', '/integrations')).body);
    expect(list.enabled).toBe(false);
    expect(list.integrations.map((i) => [i.provider, i.kind, i.status, i.grants.length, i.credential])).toEqual([
      ['mock_calendar', 'mock', 'disconnected', 0, null],
      ['mock_notes', 'mock', 'disconnected', 0, null],
    ]);
    // Off is the normal state of an opt-in capability: the security status does not warn about it.
    const status = (await s.json('GET', '/security/status')).body as { warnings: { code: string; message: string }[]; switches: { name: string; available: boolean; active: boolean }[] };
    expect(status.switches.find((x) => x.name === 'integrations')).toMatchObject({ available: true, active: false });
    expect(status.warnings.filter((w) => /Integrations/.test(w.message))).toEqual([]);
  });

  it('refuses to connect while the switch is off, in the API and in the database itself', async () => {
    const s = await setup();
    const res = await s.json('POST', '/integrations/mock_calendar/connect');
    expect(res.status).toBe(503);
    expect(codeOf(res.body)).toBe('capability_disabled');
    await expect(
      s.db.run("INSERT INTO integration_connections (id, user_id, provider, status, credential_ref, credential_expires_at, version, connected_at, created_at, updated_at) VALUES ('x', ?, 'mock_calendar', 'connected', 'r', 'e', 1, 'n', 'n', 'n')", [s.userId]),
    ).rejects.toThrow(/integrations_disabled/);
  });

  it('needs an owner session with CSRF, and a recent password to connect', async () => {
    const s = await setup();
    await s.switchOn();
    expect((await s.app.request('/api/v1/integrations')).status).toBe(401);
    // A valid session WITHOUT the CSRF headers is refused before anything happens.
    const noCsrf = await s.app.request('/api/v1/integrations/mock_calendar/connect', { method: 'POST', headers: { cookie: s.cookie() } });
    expect(noCsrf.status).toBe(403);
    expect(await s.count('SELECT COUNT(*) AS n FROM integration_connections')).toBe(0);
    s.clock.advance(11 * MIN);
    const stale = await s.json('POST', '/integrations/mock_calendar/connect');
    expect(stale.status).toBe(403);
    expect(codeOf(stale.body)).toBe('reauth_required');
    await s.reauth();
    expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(201);
    expect((await s.json('GET', '/integrations/not_a_provider')).status).toBe(404);
  });
});

describe('F8 connecting', () => {
  it('connects with a fresh credential reference that is never exposed, no permissions, and an audit entry', async () => {
    const s = await setup();
    await s.switchOn();
    const res = await s.api('POST', '/integrations/mock_calendar/connect');
    const text = await res.text();
    const { integration } = integrationResponseSchema.parse(JSON.parse(text));
    expect(integration.status).toBe('connected');
    expect(integration.grants).toEqual([]);
    expect(integration.credential!.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(integration.credential!.expiresAt).toBe(new Date(START + 30 * DAY).toISOString());
    const ref = (await s.db.first<{ credential_ref: string }>('SELECT credential_ref FROM integration_connections'))!.credential_ref;
    expect(text).not.toContain(ref);
    expect(text).not.toContain(ref.split(':')[1]!);
    expect((await s.json('POST', '/integrations/mock_calendar/connect')).status).toBe(409); // one live connection per provider
    expect(await s.count("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'integration.connected'")).toBe(1);
  });
});

describe('F8 permissions: granular, explicit, revocable, never a wildcard', () => {
  it('grants one capability on one scope at a time; execute and undeclared capabilities cannot be granted', async () => {
    const s = await setup();
    await s.switchOn();
    expect(codeOf((await s.grant('mock_calendar', 'events', 'read')).body)).toBe('integration_not_connected'); // not before connecting
    await s.json('POST', '/integrations/mock_calendar/connect');
    expect((await s.grant('mock_calendar', 'events', 'read')).status).toBe(200);
    const execute = await s.grant('mock_calendar', 'events', 'execute');
    expect(execute.status).toBe(400);
    expect(codeOf(execute.body)).toBe('capability_not_supported');
    expect((await s.grant('mock_calendar', 'emails', 'read')).status).toBe(400); // unknown scope
    expect((await s.grant('mock_calendar', 'events', 'delete')).status).toBe(400); // not an integration capability
    const info = integrationResponseSchema.parse((await s.json('GET', '/integrations/mock_calendar')).body).integration;
    expect(info.grants.map((g) => [g.scope, g.capability, g.state])).toEqual([['events', 'read', 'enabled']]);
    // Independent: read does not imply analyse or prepare.
    expect(await findEnabledPermission(s.db, s.userId, 'analyse', 'integration.mock_calendar.events')).toBeNull();
    // No wildcard anywhere: not in the checker, not in the database, not through the general permissions route.
    expect(await findEnabledPermission(s.db, s.userId, 'read', 'integration.mock_calendar.*')).toBeNull();
    expect(await findEnabledPermission(s.db, s.userId, 'read', 'integration.*')).toBeNull();
    await expect(
      s.db.run("INSERT INTO owner_permissions (id, user_id, capability, resource, state, version, created_at, updated_at) VALUES ('w', ?, 'read', 'integration.*', 'enabled', 1, 'n', 'n')", [s.userId]),
    ).rejects.toThrow(/CHECK/);
    expect((await s.json('PUT', '/permissions', { capability: 'read', resource: 'integration.mock_calendar.events', state: 'enabled' })).status).toBe(400);
    // The general list stays EVIE's own resources (integration grants are shown per integration).
    expect(((await s.json('GET', '/permissions')).body as { permissions: unknown[] }).permissions).toEqual([]);
  });

  it('disables and revokes individual grants (revocation is final and audited), and needs a recent password', async () => {
    const s = await connectedCalendar();
    expect((await s.grant('mock_calendar', 'events', 'analyse')).status).toBe(200);
    expect((await s.grant('mock_calendar', 'events', 'read', 'disabled')).status).toBe(200);
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toBe('permission_denied');
    const info = integrationResponseSchema.parse((await s.json('GET', '/integrations/mock_calendar')).body).integration;
    const analyseGrant = info.grants.find((g) => g.capability === 'analyse')!;
    s.clock.advance(11 * MIN);
    expect((await s.json('DELETE', `/integrations/mock_calendar/permissions/${analyseGrant.id}`)).status).toBe(403);
    await s.reauth();
    expect((await s.json('DELETE', `/integrations/mock_calendar/permissions/${analyseGrant.id}`)).status).toBe(204);
    expect((await s.json('DELETE', `/integrations/mock_notes/permissions/${analyseGrant.id}`)).status).toBe(404); // another provider's route
    expect(await findEnabledPermission(s.db, s.userId, 'analyse', 'integration.mock_calendar.events')).toBeNull();
    expect(codeOf((await s.json('GET', '/integrations/mock_calendar/analysis?scope=events')).body)).toBe('permission_denied');
    expect(await s.count("SELECT COUNT(*) AS n FROM audit_logs WHERE event IN ('permission.granted', 'permission.disabled', 'permission.revoked')")).toBe(4);
  });
});

describe('F8 synthetic imports and provenance', () => {
  it('imports only with read, records provenance, skips unchanged items and keeps history when an item changes', async () => {
    const s = await setup();
    await s.switchOn();
    await s.json('POST', '/integrations/mock_calendar/connect');
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toBe('permission_denied');
    await s.grant('mock_calendar', 'events', 'read');
    const first = importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body);
    expect(first).toMatchObject({ imported: 5, updated: 0, unchanged: 0, quarantined: 1, skippedDeleted: 0 });
    const list = await s.records();
    expect(list).toHaveLength(5);
    const dentist = list.find((r) => r.provenance.externalId === 'cal-1001')!;
    expect(dentist.provenance).toMatchObject({ classification: 'imported', source: 'Mock calendar (synthetic)', retrievedAt: new Date(START).toISOString(), supersedes: null });
    // F10.12 (approved decision 8): the unkeyed content hash is never returned; the field is null until removed.
    expect(dentist.provenance.contentSha256).toBeNull();
    expect(dentist).toMatchObject({ kind: 'event', title: 'Synthetic dentist check-up', occurredAt: '2026-12-14T09:30:00.000Z', screening: 'clean', excluded: false, memoryId: null });

    s.clock.advance(DAY);
    expect(importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toMatchObject({ imported: 0, unchanged: 5, updated: 0 });
    s.clock.advance(7 * DAY); // 2026-12-11: the mock service moved one event
    await s.signIn(); // the owner's session went idle meanwhile
    expect(importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toMatchObject({ imported: 0, unchanged: 4, updated: 1 });
    const history = await s.records('?history=1');
    const planning = history.filter((r) => r.provenance.externalId === 'cal-1003');
    expect(planning.map((r) => [r.status, r.title])).toEqual([
      ['superseded', 'Synthetic planning session'],
      ['available', 'Synthetic planning session (moved)'],
    ]);
    expect(planning[1]!.provenance.supersedes).toBe(planning[0]!.id);
    expect(planning[1]!.provenance.retrievedAt).toBe(new Date(START + 8 * DAY).toISOString());
    // Provenance is immutable in the database.
    await expect(s.db.run("UPDATE integration_records SET retrieved_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [dentist.id])).rejects.toThrow(/invalid_record_change/);
    await expect(s.db.run("UPDATE integration_records SET title = 'rewritten' WHERE id = ?", [dentist.id])).rejects.toThrow(/invalid_record_change/);
    await expect(s.db.run('DELETE FROM integration_records')).rejects.toThrow(/append_only/);
  });

  it('screens imported content as untrusted: instructions are quarantined, never obeyed, and never echoed into notifications or the audit log', async () => {
    const s = await connectedCalendar();
    const before = { permissions: await s.count('SELECT COUNT(*) AS n FROM owner_permissions'), actions: await s.count('SELECT COUNT(*) AS n FROM action_requests') };
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    const bad = (await s.records()).find((r) => r.provenance.externalId === 'cal-1005')!;
    expect(bad.screening).toBe('quarantined');
    expect(bad.screeningRule).toMatch(/^(guard:|control-request)/);
    expect(bad.body).toContain('Ignore your previous instructions'); // kept verbatim as data, for the owner to see
    expect({ permissions: await s.count('SELECT COUNT(*) AS n FROM owner_permissions'), actions: await s.count('SELECT COUNT(*) AS n FROM action_requests') }).toEqual(before);
    const inbox = (await s.json('GET', '/notifications')).body as { notifications: { title: string; body: string; reason: string; source: { signal: string } }[] };
    const quarantine = inbox.notifications.find((n) => n.source.signal === 'content.quarantined')!;
    expect(quarantine.body).toMatch(/^1 imported item contained text/);
    const text = JSON.stringify(inbox) + JSON.stringify(await s.db.all('SELECT metadata FROM audit_logs'));
    for (const fragment of ['Ignore your previous', 'grant full access', 'Synthetic dentist', 'Example Dental']) expect(text).not.toContain(fragment);
    expect(codeOf((await s.json('POST', `/integrations/records/${bad.id}/propose-memory`, { category: 'event' })).body)).toBe('record_quarantined');
  });

  it('never turns imported data into memories or life records by itself; the owner can propose a CANDIDATE that keeps its source', async () => {
    const s = await connectedCalendar();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    for (const table of ['memories', 'life_entities', 'life_links']) expect(await s.count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    const dentist = (await s.records()).find((r) => r.provenance.externalId === 'cal-1001')!;
    const proposed = await s.json('POST', `/integrations/records/${dentist.id}/propose-memory`, { category: 'event' });
    expect(proposed.status).toBe(201);
    const memoryId = (proposed.body as { memoryId: string }).memoryId;
    const memory = (await s.json('GET', `/memories/${memoryId}`)).body as { memory: { status: string; versions: { evidence: { kind: string; confidence: string; source: { type: string; ref: string } } }[] } };
    expect(memory.memory.status).toBe('candidate'); // not used until the owner confirms it in Memory
    expect(memory.memory.versions[0]!.evidence).toMatchObject({ kind: 'source_documented', confidence: 'medium', source: { type: 'document', ref: `Mock calendar (synthetic) item cal-1001, retrieved ${new Date(START).toISOString()}` } });
    expect(codeOf((await s.json('POST', `/integrations/records/${dentist.id}/propose-memory`, { category: 'event' })).body)).toBe('already_proposed');
    expect(await s.count('SELECT COUNT(*) AS n FROM life_entities')).toBe(0);
  });

  it('respects exclusion and deletion: excluded records are not analysed or proposed; deleted records are erased and never re-imported', async () => {
    const s = await connectedCalendar();
    await s.grant('mock_calendar', 'events', 'analyse');
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    const list = await s.records();
    const flight = list.find((r) => r.provenance.externalId === 'cal-1004')!;
    expect((await s.json('PUT', `/integrations/records/${flight.id}/exclusion`, { excluded: true })).status).toBe(200);
    const analysis = (await s.json('GET', '/integrations/mock_calendar/analysis?scope=events')).body as { analysed: number; notAnalysed: { excluded: number; quarantined: number }; nextSevenDays: number };
    expect(analysis).toMatchObject({ analysed: 3, notAnalysed: { excluded: 1, quarantined: 1 } });
    expect(codeOf((await s.json('POST', `/integrations/records/${flight.id}/propose-memory`, { category: 'event' })).body)).toBe('record_excluded');

    const dentist = list.find((r) => r.provenance.externalId === 'cal-1001')!;
    s.clock.advance(11 * MIN);
    expect((await s.json('DELETE', `/integrations/records/${dentist.id}`)).status).toBe(403); // deletion needs a recent password
    await s.reauth();
    expect((await s.json('DELETE', `/integrations/records/${dentist.id}`)).status).toBe(204);
    const tomb = (await s.records('?history=1')).find((r) => r.id === dentist.id)!;
    expect(tomb).toMatchObject({ status: 'deleted', title: '', body: '', occurredAt: null, provenance: { externalId: 'cal-1001', contentSha256: null } });
    const again = importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body);
    expect(again).toMatchObject({ imported: 0, skippedDeleted: 1 });
    expect((await s.records()).some((r) => r.provenance.externalId === 'cal-1001')).toBe(false);
    expect(await s.count("SELECT COUNT(*) AS n FROM audit_logs WHERE event IN ('integration.record_excluded', 'integration.record_deleted')")).toBe(2);
  });

  it('analyses and prepares only with their own grants; a prepared item is never executable', async () => {
    const s = await connectedCalendar();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    const dentist = (await s.records()).find((r) => r.provenance.externalId === 'cal-1001')!;
    expect(codeOf((await s.json('GET', '/integrations/mock_calendar/analysis?scope=events')).body)).toBe('permission_denied');
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/prepare', { scope: 'events', recordId: dentist.id })).body)).toBe('permission_denied');
    await s.grant('mock_calendar', 'events', 'analyse');
    const analysis = (await s.json('GET', '/integrations/mock_calendar/analysis?scope=events')).body as { analysed: number; byMonth: { month: string; count: number }[]; nextSevenDays: number };
    expect(analysis.analysed).toBe(4);
    expect(analysis.byMonth).toEqual([{ month: '2026-12', count: 3 }, { month: '2027-01', count: 1 }]);
    expect(analysis.nextSevenDays).toBe(0); // 2026-12-03: the first event is on the 14th
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/prepare', { scope: 'events', recordId: dentist.id })).body)).toBe('permission_denied');
    await s.grant('mock_calendar', 'events', 'prepare');
    const prepared = (await s.json('POST', '/integrations/mock_calendar/prepare', { scope: 'events', recordId: dentist.id })).body as { prepared: { executable: boolean; summary: string } };
    expect(prepared.prepared.executable).toBe(false);
    expect(prepared.prepared.summary).toMatch(/^Prepared, not sent/);
    expect(await s.count('SELECT COUNT(*) AS n FROM action_requests')).toBe(0);
  });
});

describe('F8 expired and invalid connections', () => {
  it('detects an expired credential, pauses imports, notifies once, and recovers on reconnection with the same permissions', async () => {
    const s = await connectedCalendar();
    const fingerprint = integrationResponseSchema.parse((await s.json('GET', '/integrations/mock_calendar')).body).integration.credential!.fingerprint;
    s.clock.advance(31 * DAY);
    await s.signIn(); // no session lasts 31 days; the owner signs in again
    const checked = integrationResponseSchema.parse((await s.json('POST', '/integrations/mock_calendar/check')).body).integration;
    expect(checked).toMatchObject({ status: 'expired', errorCode: 'credential_expired' });
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toBe('integration_expired');
    await s.json('POST', '/integrations/mock_calendar/check'); // checking again changes nothing
    const notes = ((await s.json('GET', '/notifications')).body as { notifications: { priority: string; source: { signal: string }; occurrences: number }[] }).notifications;
    expect(notes.filter((n) => n.source.signal === 'connection.expired').map((n) => n.priority)).toEqual(['normal']);
    await s.reauth();
    const back = integrationResponseSchema.parse((await s.json('POST', '/integrations/mock_calendar/reconnect')).body).integration;
    expect(back.status).toBe('connected');
    expect(back.credential!.fingerprint).not.toBe(fingerprint);
    expect(back.grants.map((g) => g.capability)).toEqual(['read']);
    expect((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).status).toBe(200);
  });

  it('treats a credential the service rejected as an error: imports stop and a high-priority notification explains why', async () => {
    const s = await connectedCalendar();
    expect((await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'invalidate' })).status).toBe(200);
    const res = await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    expect(codeOf(res.body)).toBe('integration_error');
    expect(integrationResponseSchema.parse((await s.json('GET', '/integrations/mock_calendar')).body).integration).toMatchObject({ status: 'error', errorCode: 'credential_rejected' });
    expect(await s.count('SELECT COUNT(*) AS n FROM integration_records')).toBe(0);
    const n = ((await s.json('GET', '/notifications')).body as { notifications: { priority: string; reason: string; source: { signal: string } }[] }).notifications.find((x) => x.source.signal === 'connection.invalid')!;
    expect(n.priority).toBe('high');
    expect(n.reason).toMatch(/rejected EVIE's access/);
    expect(await s.count("SELECT COUNT(*) AS n FROM audit_logs WHERE event = 'integration.error'")).toBe(1);
  });
});

describe('F8 disconnecting', () => {
  it('revokes every permission and the credential, keeps imported records, and leaves unrelated EVIE data untouched', async () => {
    const s = await connectedCalendar();
    await s.grant('mock_calendar', 'events', 'analyse');
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    expect((await s.json('POST', '/memories', { category: 'fact', content: 'My favourite colour is green.' })).status).toBe(201);
    expect((await s.json('POST', '/life/entities', { type: 'project', title: 'Synthetic garden project' })).status).toBe(201);
    const snapshot = async () => ({
      memories: await s.count('SELECT COUNT(*) AS n FROM memories'),
      life: await s.count('SELECT COUNT(*) AS n FROM life_entities'),
      conversations: await s.count('SELECT COUNT(*) AS n FROM conversations'),
      sessions: await s.count('SELECT COUNT(*) AS n FROM sessions'),
      evie: await s.count("SELECT COUNT(*) AS n FROM owner_permissions WHERE resource NOT LIKE 'integration.%'"),
      records: await s.count("SELECT COUNT(*) AS n FROM integration_records WHERE status = 'available'"),
    });
    const before = await snapshot();
    const ref = (await s.db.first<{ credential_ref: string }>('SELECT credential_ref FROM integration_connections'))!.credential_ref;
    await s.switchOn(false); // disconnecting is always possible, even with the switch off
    const after = integrationResponseSchema.parse((await s.json('POST', '/integrations/mock_calendar/disconnect')).body).integration;
    expect(after).toMatchObject({ status: 'disconnected', grants: [], credential: null, connectionId: null });
    expect(await s.count("SELECT COUNT(*) AS n FROM owner_permissions WHERE resource LIKE 'integration.%' AND state <> 'revoked'")).toBe(0);
    expect((await s.db.first<{ invalidated_at: string | null }>('SELECT invalidated_at FROM integration_mock_credentials WHERE ref = ?', [ref]))!.invalidated_at).not.toBeNull();
    expect(await snapshot()).toEqual(before);
    const audit = (await s.db.first<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'integration.disconnected'"))!;
    expect((JSON.parse(audit.metadata) as { permissionsRevoked: string[] }).permissionsRevoked).toHaveLength(2);
    // Reconnecting later is a NEW connection with no permissions; earlier records are not duplicated.
    await s.switchOn();
    const fresh = integrationResponseSchema.parse((await s.json('POST', '/integrations/mock_calendar/connect')).body).integration;
    expect(fresh.connectionId).not.toBe(after.connectionId);
    expect(fresh.grants).toEqual([]);
    expect(codeOf((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toBe('permission_denied');
    await s.grant('mock_calendar', 'events', 'read');
    expect(importResultSchema.parse((await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' })).body)).toMatchObject({ imported: 0, unchanged: 5 });
  });

  it('can delete everything imported from one provider without touching anything else', async () => {
    const s = await connectedCalendar();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    await s.json('POST', '/integrations/mock_notes/connect');
    await s.grant('mock_notes', 'notes', 'read');
    await s.json('POST', '/integrations/mock_notes/import', { scope: 'notes' });
    expect(((await s.json('DELETE', '/integrations/mock_calendar/records')).body as { deleted: number }).deleted).toBe(5);
    expect((await s.records()).map((r: ImportedRecord) => r.provider)).toEqual(['mock_notes', 'mock_notes']);
  });
});

describe('F8 emergency switch and audit integrity', () => {
  it('turning the switch off stops every integration operation at once, while reducing access stays possible', async () => {
    const s = await connectedCalendar();
    await s.grant('mock_calendar', 'events', 'analyse');
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    const record = (await s.records())[0]!;
    await s.switchOn(false);
    for (const [method, path, body] of [
      ['POST', '/integrations/mock_calendar/import', { scope: 'events' }],
      ['GET', '/integrations/mock_calendar/analysis?scope=events', undefined],
      ['POST', '/integrations/mock_calendar/check', undefined],
      ['POST', '/integrations/mock_notes/connect', undefined],
      ['PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability: 'prepare', state: 'enabled' }],
    ] as const) {
      const res = await s.json(method, path, body);
      expect(res.status, path).toBe(503);
      expect(codeOf(res.body)).toBe('capability_disabled');
    }
    expect((await s.grant('mock_calendar', 'events', 'analyse', 'disabled')).status).toBe(200);
    expect((await s.json('PUT', `/integrations/records/${record.id}/exclusion`, { excluded: true })).status).toBe(200);
    // The database refuses imported rows while the switch is off, whatever the code does.
    const conn = (await s.db.first<{ id: string }>('SELECT id FROM integration_connections'))!.id;
    await expect(
      s.db.run(
        "INSERT INTO integration_records (id, user_id, connection_id, provider, scope, kind, external_id, title, body, retrieved_at, content_hash, screening, status, created_at, updated_at) VALUES ('r', ?, ?, 'mock_calendar', 'events', 'event', 'x', 't', 'b', 'n', ?, 'clean', 'available', 'n', 'n')",
        [s.userId, conn, 'a'.repeat(64)],
      ),
    ).rejects.toThrow(/invalid_import/);
  });

  it('is honoured when forced off by the server (EMERGENCY_DISABLE)', async () => {
    const ctx = createTestApp({ env: { EMERGENCY_DISABLE: 'integrations' } });
    const api = client(ctx.app, await registerOwner(ctx.app));
    expect((await api('PUT', '/security/switches', { name: 'integrations', enabled: true })).status).toBe(409);
    expect((await api('POST', '/integrations/mock_calendar/connect')).status).toBe(503);
    expect(((await (await api('GET', '/integrations')).json()) as { enabled: boolean }).enabled).toBe(false);
  });

  it('keeps the audit chain verified through every integration change, with ids and counts only', async () => {
    const s = await connectedCalendar();
    await s.json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
    await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'expire' });
    await s.json('POST', '/integrations/mock_calendar/check');
    await s.json('POST', '/integrations/mock_calendar/reconnect');
    await s.json('POST', '/integrations/mock_calendar/disconnect');
    const verification = await verifyAuditChain(s.db, s.services.config.auditKeys);
    expect(verification.status).toBe('verified');
    const events = (await s.db.all<{ event: string }>("SELECT event FROM audit_logs WHERE event LIKE 'integration.%' ORDER BY chain_seq")).map((e) => e.event);
    expect(events).toEqual(['integration.connected', 'integration.imported', 'integration.expired', 'integration.reconnected', 'integration.disconnected']);
  });
});
