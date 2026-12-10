// R4 (docs/CONTINUITY.md): continuity and cost monitoring. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { FAMILY_COOKIE, continuityStatusSchema } from '@assistant/shared';
import type { HostUsage } from '../src/continuity/status';
import { STORAGE_BUDGET_BYTES } from '../src/continuity/status';
import { AI_ACTIVE_ENV, PASSWORD, client, createTestApp, fakeProvider, registerOwner, sessionTokenOf } from './helpers';

const START = Date.parse('2026-12-10T09:00:00.000Z');

async function setup(host?: () => Promise<HostUsage>, ai = false) {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const app = createTestApp({ ...(ai ? { env: AI_ACTIVE_ENV, provider: fakeProvider().provider } : {}), overrides: { now: clock.now, ...(host ? { hostUsage: host } : {}) } });
  let token = await registerOwner(app.app);
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await client(app.app, token)(method, path, body);
    token = sessionTokenOf(res) ?? token;
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as Record<string, any>) };
  };
  return { ...app, clock, json };
}

describe('R4: continuity and cost status', () => {
  it('owner only; sizes, usage and dates without content; honest warnings', async () => {
    const s = await setup();
    expect((await s.app.request('/api/v1/continuity/status')).status).toBe(401);
    expect((await s.app.request('/api/v1/continuity/status', { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
    const r = await s.json('GET', '/continuity/status');
    expect(r.status).toBe(200);
    const st = continuityStatusSchema.parse(r.body);
    expect(st.storage.databaseBytes).toBeGreaterThan(0);
    expect(st.storage.budgetBytes).toBe(STORAGE_BUDGET_BYTES);
    expect(st.storage.host).toBeNull(); // no host probe in this runtime: not measurable, never guessed
    expect(st.ai).toMatchObject({ enabled: false, today: { requests: 0, tokens: 0 } });
    expect(st.paidServices).toEqual([]);
    expect(st.warnings.map((w) => w.code)).toEqual(['backups_not_configured', 'no_export']);
    // An export is recorded (the date only).
    expect((await s.json('POST', '/memories', { category: 'fact', content: 'Synthetic status memory', evidence: { kind: 'owner_stated', confidence: 'high' } })).status).toBe(201);
    expect((await s.json('POST', '/archive/export', { passphrase: 'synthetic archive passphrase' })).status).toBe(200);
    const after = continuityStatusSchema.parse((await s.json('GET', '/continuity/status')).body);
    expect(after.archive.lastExportAt).toBe(new Date(START).toISOString());
    expect(after.warnings.map((w) => w.code)).toEqual(['backups_not_configured']);
    expect(JSON.stringify(after)).not.toContain('Synthetic');
  });

  it('backups: none, stale, current; storage near the budget; host sizes from the host probe', async () => {
    let usage: HostUsage = { databaseFilesBytes: 4096, fileStorageBytes: 10, backupBytes: 0, backups: { configured: true, complete: 0, lastBackupAt: null } };
    const s = await setup(async () => usage);
    const codes = async () => continuityStatusSchema.parse((await s.json('GET', '/continuity/status')).body).warnings.map((w) => w.code);
    expect(await codes()).toContain('no_backup');
    usage = { ...usage, backupBytes: 2048, backups: { configured: true, complete: 2, lastBackupAt: new Date(START - 8 * 86_400_000).toISOString() } };
    expect(await codes()).toContain('backup_stale');
    usage = { ...usage, backups: { configured: true, complete: 3, lastBackupAt: new Date(START - 86_400_000).toISOString() } };
    expect(await codes()).not.toContain('backup_stale');
    const st = continuityStatusSchema.parse((await s.json('GET', '/continuity/status')).body);
    expect(st.storage.host).toEqual({ databaseFilesBytes: 4096, fileStorageBytes: 10, backupBytes: 2048 });
    expect(st.backups).toEqual({ configured: true, complete: 3, lastBackupAt: new Date(START - 86_400_000).toISOString() });
    // A failing probe never fails the status.
    const broken = await setup(async () => { throw new Error('disk gone'); });
    expect(continuityStatusSchema.parse((await broken.json('GET', '/continuity/status')).body).storage.host).toBeNull();
  });

  it('AI usage today and over 30 days, against the configured free limits', async () => {
    const s = await setup(undefined, true);
    for (const m of ['Synthetic one', 'Synthetic two']) expect((await s.json('POST', '/assistant/respond', { message: m })).status).toBe(200);
    const st = continuityStatusSchema.parse((await s.json('GET', '/continuity/status')).body);
    expect(st.ai.enabled).toBe(true);
    expect(st.ai.providerConfigured).toBe(true);
    expect(st.ai.today.requests).toBe(2);
    expect(st.ai.today.tokens).toBe(300); // the stand-in reports 120 + 30 per reply
    expect(st.ai.last30Days.requests).toBe(2);
    expect(st.ai.limits.requestsPerDay).toBeGreaterThan(0);
    // The next day: today resets, the 30-day window keeps them.
    s.clock.advance(86_400_000);
    expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBeLessThan(500);
    const next = continuityStatusSchema.parse((await s.json('GET', '/continuity/status')).body);
    expect(next.ai.today.requests).toBe(0);
    expect(next.ai.last30Days.requests).toBe(2);
  });
});
