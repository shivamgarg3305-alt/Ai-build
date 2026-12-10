// R7 integration foundation (docs/INTEGRATIONS.md): provider availability, capability declarations, revocation during
// a request, expired credentials, duplicate imports, source attribution and access history. Local test adapters and
// synthetic data only: the network is blocked for the whole file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { briefingSchema, integrationHistoryResponseSchema, integrationSchema } from '@assistant/shared';
import { ProviderUnavailableError, providerOf, type ProviderRecord } from '../src/integrations/providers';
import { client, createTestApp, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const HOUR = 60 * 60_000;
const calendar = providerOf('mock_calendar')!;

async function setup() {
  let t = START;
  const clock = { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  const app = createTestApp({ overrides: { now: clock.now } });
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const info = async () => integrationSchema.parse((await json('GET', '/integrations/mock_calendar')).body!['integration']);
  const records = async () => (await json('GET', '/integrations/records?provider=mock_calendar')).body!['records'] as Array<Record<string, any>>;
  const history = async () => integrationHistoryResponseSchema.parse((await json('GET', '/integrations/mock_calendar/history')).body).history;
  const auditCount = async (event: string) => (await app.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs WHERE event = ?', [event]))!.n;
  const connect = async (grants: string[] = ['read', 'analyse']) => {
    ok(await json('PUT', '/security/switches', { name: 'integrations', enabled: true }));
    ok(await json('POST', '/integrations/mock_calendar/connect'));
    for (const capability of grants) ok(await json('PUT', '/integrations/mock_calendar/permissions', { scope: 'events', capability, state: 'enabled' }));
  };
  const importEvents = () => json('POST', '/integrations/mock_calendar/import', { scope: 'events' });
  return { ...app, clock, json, ok, info, records, history, auditCount, connect, importEvents };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('integrations must not touch the network')));
});
afterEach(async () => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  (calendar as unknown as { outage: boolean }).outage = false;
});

describe('R7: an unavailable provider is reported, never mistaken for a credential problem', () => {
  it('outage: health becomes unavailable, connection and permissions unchanged, import refused and retryable, nothing written', async () => {
    const s = await setup();
    await s.connect();
    s.ok(await s.importEvents());
    const before = await s.records();
    expect((await s.info()).health).toMatchObject({ state: 'ok', consecutiveFailures: 0 });

    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'outage' }));
    s.clock.advance(HOUR);
    const checked = integrationSchema.parse((await s.json('POST', '/integrations/mock_calendar/check')).body!['integration']);
    expect(checked.status).toBe('connected');
    expect(checked.health).toMatchObject({ state: 'unavailable', failureCode: 'unreachable', consecutiveFailures: 1, lastFailureAt: '2026-12-03T13:00:00.000Z' });
    expect(checked.grants.filter((g) => g.state === 'enabled')).toHaveLength(2);

    const refused = await s.importEvents();
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: { code: 'integration_unavailable' } });
    expect((await s.info()).health.consecutiveFailures).toBe(2);
    expect(await s.records()).toEqual(before);
    expect(await s.auditCount('integration.unavailable')).toBe(2);
    expect(await s.auditCount('integration.expired')).toBe(0);

    // The Today briefing keeps the earlier items and says the source could not be reached.
    const b = briefingSchema.parse((await s.json('GET', '/briefing?date=2026-12-14')).body);
    expect(b.items.map((i) => i.title)).toEqual(['Synthetic dentist check-up']);
    expect(b.items[0]!.caution).toBe('The service could not be reached at 2026-12-03 13:00 UTC: this may be out of date.');

    // Recovery: the service comes back and the next import clears the failure.
    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'restore' }));
    const again = await s.importEvents();
    s.ok(again);
    expect(again.body).toMatchObject({ imported: 0, updated: 0, unchanged: 5, rejected: 0, duplicates: 0 });
    expect((await s.info()).health).toMatchObject({ state: 'ok', failureCode: null, consecutiveFailures: 0 });
    const b2 = briefingSchema.parse((await s.json('GET', '/briefing?date=2026-12-14')).body);
    expect(b2.items[0]!.caution).toBeNull();
  });

  it('an adapter failing in an unexpected way is recorded as unavailable, not a server error', async () => {
    const s = await setup();
    await s.connect();
    vi.spyOn(calendar, 'fetch').mockRejectedValue(new TypeError('socket hang up'));
    const r = await s.importEvents();
    expect(r.status).toBe(503);
    expect((await s.info()).health).toMatchObject({ state: 'unavailable', failureCode: 'unexpected' });
    vi.spyOn(calendar, 'check').mockRejectedValue(new ProviderUnavailableError('timeout'));
    const checked = await s.json('POST', '/integrations/mock_calendar/check');
    expect(checked.status).toBe(200);
    expect(checked.body!['integration'].health).toMatchObject({ state: 'unavailable', failureCode: 'timeout', consecutiveFailures: 2 });
  });
});

describe('R7: what an adapter returns is held to the scope declaration', () => {
  it('wrong kind and missing ids are rejected; repeated ids counted once; stored items keep their source and retrieval time', async () => {
    const s = await setup();
    await s.connect();
    const event = (id: string, title: string): ProviderRecord => ({ externalId: id, kind: 'event', title, body: 'Synthetic.', occurredAt: '2026-12-15T09:00:00.000Z' });
    vi.spyOn(calendar, 'fetch').mockResolvedValue([
      event('x-1', 'Synthetic A'),
      { externalId: 'x-2', kind: 'note', title: 'Synthetic note in a calendar scope', body: '', occurredAt: null },
      event('', 'Synthetic without an id'),
      event('x-1', 'Synthetic A again'),
      { externalId: 'x-4', kind: 'event', title: 42, body: null, occurredAt: null } as unknown as ProviderRecord,
      event('x-3', 'Synthetic B'),
    ]);
    const r = await s.importEvents();
    s.ok(r);
    expect(r.body).toMatchObject({ imported: 2, rejected: 3, duplicates: 1, retrievedAt: '2026-12-03T12:00:00.000Z' });
    const stored = await s.records();
    expect(stored.map((x) => x.title).sort()).toEqual(['Synthetic A', 'Synthetic B']);
    for (const x of stored) expect(x).toMatchObject({ provider: 'mock_calendar', scope: 'events', kind: 'event', provenance: { classification: 'imported', retrievedAt: '2026-12-03T12:00:00.000Z' } });
    // A second identical import changes nothing (duplicate imports across runs).
    const again = await s.importEvents();
    expect(again.body).toMatchObject({ imported: 0, updated: 0, unchanged: 2 });
    expect(await s.records()).toHaveLength(2);
  });
});

describe('R7: revocation and disconnection stop access immediately, even mid-request', () => {
  it('a read permission revoked while the provider is answering: nothing is stored, the import is refused', async () => {
    const s = await setup();
    await s.connect(['read']);
    const readGrant = (await s.info()).grants.find((g) => g.capability === 'read')!;
    const real = calendar.fetch.bind(calendar);
    vi.spyOn(calendar, 'fetch').mockImplementation(async (...args) => {
      s.ok(await s.json('DELETE', `/integrations/mock_calendar/permissions/${readGrant.id}`));
      return real(...args);
    });
    const r = await s.importEvents();
    expect(r.status).toBe(403);
    expect(await s.records()).toEqual([]);
    expect(await s.auditCount('integration.imported')).toBe(0);
  });

  it('disconnected while the provider is answering: nothing is stored; afterwards every access is refused', async () => {
    const s = await setup();
    await s.connect();
    const real = calendar.fetch.bind(calendar);
    vi.spyOn(calendar, 'fetch').mockImplementation(async (...args) => {
      s.ok(await s.json('POST', '/integrations/mock_calendar/disconnect'));
      return real(...args);
    });
    const r = await s.importEvents();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await s.records()).toEqual([]);
    vi.restoreAllMocks();
    expect((await s.info()).grants).toEqual([]);
    expect((await s.importEvents()).status).toBe(409);
    expect((await s.json('GET', '/integrations/mock_calendar/analysis?scope=events')).status).toBe(403);
    expect((await s.json('POST', '/integrations/mock_calendar/check')).status).toBe(409);
  });

  it('an expired credential (synthetic) stops imports until reconnected; reconnecting keeps permissions and records', async () => {
    const s = await setup();
    await s.connect();
    s.ok(await s.importEvents());
    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'expire' }));
    const r = await s.importEvents();
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: { code: 'integration_expired' } });
    expect((await s.info()).health.state).toBe('expired');
    s.ok(await s.json('POST', '/integrations/mock_calendar/reconnect'));
    const after = await s.importEvents();
    expect(after.body).toMatchObject({ imported: 0, unchanged: 5 });
    expect((await s.info()).health.state).toBe('ok');
  });
});

describe('R7: access history', () => {
  it('lists connection, permission, import and failure events for this provider only, without imported content', async () => {
    const s = await setup();
    await s.connect();
    s.ok(await s.importEvents());
    s.ok(await s.json('POST', '/integrations/mock_notes/connect'));
    s.ok(await s.json('POST', '/integrations/mock_calendar/simulate', { condition: 'outage' }));
    s.ok(await s.json('POST', '/integrations/mock_calendar/check'));
    const h = await s.history();
    expect(h.map((e) => e.event)).toEqual(['integration.unavailable', 'integration.imported', 'permission.granted', 'permission.granted', 'integration.connected']);
    expect(h[0]!.detail).toMatchObject({ failureCode: 'unreachable', consecutiveFailures: 1 });
    expect(h[1]).toMatchObject({ scope: 'events', detail: { imported: 5, quarantined: 1, rejected: 0, duplicates: 0 } });
    expect(h.filter((e) => e.event === 'permission.granted').map((e) => `${e.scope}:${e.capability}`).sort()).toEqual(['events:analyse', 'events:read']);
    expect(JSON.stringify(h)).not.toMatch(/Synthetic|dentist|Ignore your previous/);
    const notes = integrationHistoryResponseSchema.parse((await s.json('GET', '/integrations/mock_notes/history')).body).history;
    expect(notes.map((e) => e.event)).toEqual(['integration.connected']);
    expect((await s.json('GET', '/integrations/unknown/history')).status).toBe(404);
  });
});
