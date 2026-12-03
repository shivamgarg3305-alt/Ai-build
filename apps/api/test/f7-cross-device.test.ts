// F7: one owner, several devices. Stale-write protection (a device never silently overwrites a newer change made on
// another), and what a revoked or expired device sees. Synthetic data only; no provider is contacted.
import { conversationsResponseSchema, errorResponseSchema, lifeEntityResponseSchema, memoryResponseSchema, sessionsResponseSchema } from '@assistant/shared';
import { describe, expect, it } from 'vitest';
import { AI_ACTIVE_ENV, client, createTestApp, fakeProvider, loginOwner, registerOwner } from './helpers';

const START = Date.parse('2026-12-03T12:00:00.000Z');
const errorOf = async (res: Response) => errorResponseSchema.parse(await res.json()).error;

async function setup() {
  let t = START;
  const clock = { advance: (ms: number) => void (t += ms), now: () => new Date(t) };
  const ctx = createTestApp({ env: AI_ACTIVE_ENV, provider: fakeProvider().provider, overrides: { now: clock.now } });
  const laptop = client(ctx.app, await registerOwner(ctx.app));
  const phone = client(ctx.app, await loginOwner(ctx.app));
  return { ...ctx, clock, laptop, phone };
}

describe('F7 memory corrections from two devices', () => {
  it('refuses a correction based on an older version, writes nothing for it, and keeps the newer change', async () => {
    const ctx = await setup();
    const created = memoryResponseSchema.parse(await (await ctx.laptop('POST', '/memories', { category: 'fact', content: 'Lives in synthetic Pune' })).json()).memory;
    // Both devices open version 1. The phone corrects first.
    const phone = await ctx.phone('POST', `/memories/${created.id}/corrections`, { content: 'Lives in synthetic Mumbai', expectedVersion: 1 });
    expect(phone.status).toBe(200);
    const auditBefore = await ctx.db.all('SELECT id FROM audit_logs');
    // The laptop's correction was written against version 1, which is no longer current.
    const stale = await ctx.laptop('POST', `/memories/${created.id}/corrections`, { content: 'Lives in synthetic Nagpur', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).code).toBe('stale_version');
    const now = memoryResponseSchema.parse(await (await ctx.laptop('GET', `/memories/${created.id}`)).json()).memory;
    expect(now.version).toBe(2);
    expect(now.content).toBe('Lives in synthetic Mumbai');
    expect(now.versions.map((v) => v.content)).toEqual(['Lives in synthetic Pune', 'Lives in synthetic Mumbai']);
    expect(await ctx.db.all('SELECT id FROM audit_logs')).toHaveLength(auditBefore.length); // nothing recorded for it
    // Against the current version, the laptop's correction is accepted.
    expect((await ctx.laptop('POST', `/memories/${created.id}/corrections`, { content: 'Lives in synthetic Nagpur', expectedVersion: 2 })).status).toBe(200);
  });

  it('still accepts a correction without a version (older clients), and validates the version it is given', async () => {
    const ctx = await setup();
    const created = memoryResponseSchema.parse(await (await ctx.laptop('POST', '/memories', { category: 'fact', content: 'Works at a synthetic studio' })).json()).memory;
    expect((await ctx.laptop('POST', `/memories/${created.id}/corrections`, { content: 'Works at a synthetic lab' })).status).toBe(200);
    for (const expectedVersion of [0, -1, 1.5, '2', null]) {
      expect((await ctx.laptop('POST', `/memories/${created.id}/corrections`, { content: 'Works at a synthetic garage', expectedVersion })).status, String(expectedVersion)).toBe(400);
    }
  });
});

describe('F7 life records from two devices', () => {
  it('refuses a change recorded against an older version; the newer change stands and history is not touched', async () => {
    const ctx = await setup();
    const res = await ctx.laptop('POST', '/life/entities', { type: 'goal', title: 'Learn synthetic Portuguese', details: { horizon: 'long' } });
    expect(res.status).toBe(201);
    const goal = lifeEntityResponseSchema.parse(await res.json()).entity;
    const progress = (device: typeof ctx.laptop, value: number, expectedVersion: number) =>
      device('POST', `/life/entities/${goal.id}/versions`, { change: 'progress', details: { progress: value }, note: `Synthetic test ${value}`, expectedVersion });
    expect((await progress(ctx.phone, 30, 1)).status).toBe(200);
    const stale = await progress(ctx.laptop, 10, 1);
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).code).toBe('stale_version');
    const now = lifeEntityResponseSchema.parse(await (await ctx.laptop('GET', `/life/entities/${goal.id}`)).json()).entity;
    expect(now.version).toBe(2);
    expect(now.current!.details.progress).toBe(30);
    expect(await ctx.db.all('SELECT version FROM life_entity_versions WHERE entity_id = ? ORDER BY version', [goal.id])).toEqual([{ version: 1 }, { version: 2 }]);
    expect((await progress(ctx.laptop, 40, 2)).status).toBe(200);
  });
});

describe('F7 conversation renames from two devices', () => {
  const start = async (ctx: Awaited<ReturnType<typeof setup>>) => {
    const res = await ctx.laptop('POST', '/assistant/respond', { message: 'Plan the synthetic trip' });
    expect(res.status).toBe(200);
    return ((await res.json()) as { conversationId: string }).conversationId;
  };
  const titleOf = async (ctx: Awaited<ReturnType<typeof setup>>, id: string) =>
    conversationsResponseSchema.parse(await (await ctx.phone('GET', '/assistant/conversations')).json()).conversations.find((c) => c.id === id)!.title;

  it('a rename that names the title it replaced is refused once another device has renamed it', async () => {
    const ctx = await setup();
    const id = await start(ctx);
    const shown = await titleOf(ctx, id);
    expect((await ctx.phone('PATCH', `/assistant/conversations/${id}`, { title: 'Phone name', expectedTitle: shown })).status).toBe(204);
    const stale = await ctx.laptop('PATCH', `/assistant/conversations/${id}`, { title: 'Laptop name', expectedTitle: shown });
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).code).toBe('stale_version');
    expect(await titleOf(ctx, id)).toBe('Phone name');
    expect((await ctx.laptop('PATCH', `/assistant/conversations/${id}`, { title: 'Laptop name', expectedTitle: 'Phone name' })).status).toBe(204);
    expect(await titleOf(ctx, id)).toBe('Laptop name');
    // Untitled is matched as null; an unknown conversation is still 404, never 409.
    await ctx.db.run('UPDATE conversations SET title = NULL WHERE id = ?', [id]);
    expect((await ctx.laptop('PATCH', `/assistant/conversations/${id}`, { title: 'Named', expectedTitle: null })).status).toBe(204);
    expect((await ctx.laptop('PATCH', '/assistant/conversations/00000000-0000-4000-8000-000000000000', { title: 'x', expectedTitle: 'y' })).status).toBe(404);
  });

  it('without expectedTitle a rename behaves as before (F4 clients keep working)', async () => {
    const ctx = await setup();
    const id = await start(ctx);
    expect((await ctx.phone('PATCH', `/assistant/conversations/${id}`, { title: 'One' })).status).toBe(204);
    expect((await ctx.laptop('PATCH', `/assistant/conversations/${id}`, { title: 'Two' })).status).toBe(204);
    expect(await titleOf(ctx, id)).toBe('Two');
  });
});

describe('F7 a revoked device', () => {
  it('is signed out at its very next request and can read nothing, while the other device carries on', async () => {
    const ctx = await setup();
    await ctx.laptop('POST', '/memories', { category: 'fact', content: 'Synthetic fact for two devices' });
    const sessions = sessionsResponseSchema.parse(await (await ctx.laptop('GET', '/auth/sessions')).json()).sessions;
    const other = sessions.find((s) => !s.current)!;
    expect((await ctx.laptop('DELETE', `/auth/sessions/${other.id}`)).status).toBe(204);
    for (const path of ['/auth/me', '/memories', '/assistant/conversations', '/life/timeline']) {
      const res = await ctx.phone('GET', path);
      expect(res.status, path).toBe(401);
      expect(await res.text()).not.toMatch(/Synthetic fact/);
    }
    expect((await ctx.laptop('GET', '/memories')).status).toBe(200);
  });
});
