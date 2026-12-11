// Principle 16 (docs/GOALS.md): daily, monthly and lifelong goals (life records) and recorded reviews. Synthetic data.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, goalReviewSchema, recordedGoalReviewSchema, type GoalReview } from '@assistant/shared';
import { exportArchive, importArchive } from '../src/continuity/archive';
import { PASSWORD } from './helpers';
import { reasoningSetup } from './reasoning-setup';

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('goals must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const ok = (r: { status: number; body: unknown }) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
type S = Awaited<ReturnType<typeof reasoningSetup>>;
const goal = async (s: S, title: string, details: Record<string, unknown>) => {
  const r = await s.json('POST', '/life/entities', { type: 'goal', title, details });
  ok(r);
  return r.body!['entity'].id as string;
};
const review = async (s: S, query: string): Promise<GoalReview> => {
  const r = await s.json('GET', `/goals/review?${query}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return goalReviewSchema.parse(r.body);
};
const ids = (g: GoalReview['groups'][keyof GoalReview['groups']]) => g.map((x) => x.title);
const owner = { kind: 'owner_stated', confidence: 'high' };

describe('Principle 16: horizons and their periods', () => {
  it('daily goals name a day, monthly goals a month, lifelong goals none; short/medium/long are unchanged', async () => {
    const s = await reasoningSetup();
    for (const [details, path] of [
      [{ horizon: 'daily' }, 'details.targetDate'],
      [{ horizon: 'daily', targetDate: '2026-12' }, 'details.targetDate'],
      [{ horizon: 'daily', targetDate: '2026-02-30' }, 'details.targetDate'],
      [{ horizon: 'monthly', targetDate: '2026-12-10' }, 'details.targetDate'],
      [{ horizon: 'lifelong', targetDate: '2030' }, 'details.targetDate'],
    ] as const) {
      const r = await s.json('POST', '/life/entities', { type: 'goal', title: 'Synthetic invalid', details });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toContain(path);
    }
    const d = await goal(s, 'Synthetic: walk 5000 steps', { horizon: 'daily', targetDate: '2026-12-10' });
    const m = await goal(s, 'Synthetic: read two books', { horizon: 'monthly', targetDate: '2026-12' });
    const l = await goal(s, 'Synthetic: learn Japanese', { horizon: 'lifelong' });
    const old = await goal(s, 'Synthetic: an existing long-term goal', { horizon: 'long' });
    for (const [id, horizon] of [[d, 'daily'], [m, 'monthly'], [l, 'lifelong'], [old, 'long']] as const) {
      expect((await s.json('GET', `/life/entities/${id}`)).body!['entity'].current.details.horizon).toBe(horizon);
    }
  });
});

describe('Principle 16: reviews built from recorded goals', () => {
  it('daily, monthly and lifelong reviews cover the right goals; existing short/medium/long goals are never mapped in', async () => {
    const s = await reasoningSetup();
    await goal(s, 'Synthetic: daily today', { horizon: 'daily', targetDate: '2026-12-10' });
    await goal(s, 'Synthetic: daily later', { horizon: 'daily', targetDate: '2026-12-20' });
    await goal(s, 'Synthetic: daily next month', { horizon: 'daily', targetDate: '2027-01-02' });
    await goal(s, 'Synthetic: monthly December', { horizon: 'monthly', targetDate: '2026-12' });
    await goal(s, 'Synthetic: lifelong', { horizon: 'lifelong' });
    await goal(s, 'Synthetic: long term', { horizon: 'long', targetDate: '2026-12' });
    const daily = await review(s, 'kind=daily&period=2026-12-10&tz=UTC');
    expect(daily).toMatchObject({ kind: 'daily', period: '2026-12-10', timeZone: 'UTC', today: '2026-12-10' });
    expect(ids(daily.groups.ongoing)).toEqual(['Synthetic: daily today']);
    const monthly = await review(s, 'kind=monthly&period=2026-12&tz=UTC');
    expect(ids(monthly.groups.ongoing)).toEqual(['Synthetic: monthly December', 'Synthetic: daily today', 'Synthetic: daily later']);
    expect(ids((await review(s, 'kind=lifelong&tz=UTC')).groups.ongoing)).toEqual(['Synthetic: lifelong']);
    expect(JSON.stringify([daily, monthly])).not.toContain('long term');
    // Defaults: today's day and this month in the given time zone.
    expect((await review(s, 'kind=daily&tz=UTC')).period).toBe('2026-12-10');
    expect((await review(s, 'kind=monthly&tz=UTC')).period).toBe('2026-12');
  });

  it('progress history in order; completion, pause and cancellation grouped; nothing erased', async () => {
    const s = await reasoningSetup();
    const a = await goal(s, 'Synthetic: A', { horizon: 'monthly', targetDate: '2026-12' });
    const b = await goal(s, 'Synthetic: B', { horizon: 'monthly', targetDate: '2026-12' });
    const c = await goal(s, 'Synthetic: C', { horizon: 'monthly', targetDate: '2026-12' });
    const d = await goal(s, 'Synthetic: D', { horizon: 'monthly', targetDate: '2026-12' });
    ok(await s.json('POST', `/life/entities/${a}/versions`, { change: 'progress', details: { progress: 30 }, note: 'Synthetic: first chapter', evidence: owner }));
    ok(await s.json('POST', `/life/entities/${a}/versions`, { change: 'progress', details: { progress: 70 }, note: 'Synthetic: most of it', evidence: owner }));
    ok(await s.json('POST', `/life/entities/${a}/versions`, { change: 'state', details: { goalState: 'completed' }, note: 'Synthetic: finished', evidence: owner }));
    ok(await s.json('POST', `/life/entities/${b}/versions`, { change: 'state', details: { goalState: 'paused' }, note: 'Synthetic: paused' }));
    ok(await s.json('POST', `/life/entities/${c}/versions`, { change: 'state', details: { goalState: 'abandoned' }, note: 'Synthetic: no longer wanted' }));
    // Progress cannot be invented: an interpretation is refused (existing rule).
    expect((await s.json('POST', `/life/entities/${d}/versions`, { change: 'progress', details: { progress: 50 }, note: 'guess', evidence: { kind: 'ai_interpretation', confidence: 'low', basis: [a] } })).status).toBe(400);
    const r = await review(s, 'kind=monthly&period=2026-12&tz=UTC');
    expect([ids(r.groups.completed), ids(r.groups.paused), ids(r.groups.cancelled), ids(r.groups.ongoing)]).toEqual([['Synthetic: A'], ['Synthetic: B'], ['Synthetic: C'], ['Synthetic: D']]);
    const done = r.groups.completed[0]!;
    expect(done).toMatchObject({ state: 'completed', progress: 70 });
    expect(done.updates.map((u) => [u.change, u.progress, u.state, u.note])).toEqual([
      ['progress', 30, 'active', 'Synthetic: first chapter'],
      ['progress', 70, 'active', 'Synthetic: most of it'],
      ['state', 70, 'completed', 'Synthetic: finished'],
    ]);
    expect(done.updates.map((u) => u.recordedAt)).toEqual([...done.updates.map((u) => u.recordedAt)].sort());
    expect(r.groups.ongoing[0]!.progress).toBeNull(); // never reported: not estimated
    expect((await s.json('GET', `/life/entities/${a}`)).body!['entity'].versions).toHaveLength(4);
  });

  it('a correction moves a goal between periods with its history kept and its provenance shown', async () => {
    const s = await reasoningSetup();
    const g = await goal(s, 'Synthetic: call the bank', { horizon: 'daily', targetDate: '2026-12-10' });
    ok(await s.json('POST', `/life/entities/${g}/versions`, { change: 'corrected', details: { targetDate: '2026-12-12' }, note: 'Synthetic: wrong day' }));
    expect(ids((await review(s, 'kind=daily&period=2026-12-10&tz=UTC')).groups.ongoing)).toEqual([]);
    expect(ids((await review(s, 'kind=daily&period=2026-12-12&tz=UTC')).groups.ongoing)).toEqual(['Synthetic: call the bank']);
    const versions = (await s.json('GET', `/life/entities/${g}`)).body!['entity'].versions;
    expect(versions.map((v: { change: string; details: { targetDate: string } }) => [v.change, v.details.targetDate])).toEqual([['created', '2026-12-10'], ['corrected', '2026-12-12']]);
    expect(versions[1].evidence.label).toMatch(/owner-stated/);
    // A correction must keep the period rules.
    expect((await s.json('POST', `/life/entities/${g}/versions`, { change: 'corrected', details: { targetDate: '2026-12' } })).status).toBe(400);
  });

  it('date boundaries follow the time zone: a period ends at local midnight; updates are dated locally', async () => {
    const s = await reasoningSetup();
    s.clock.advance(11 * 60 * 60_000); // 2026-12-10 ~20:00 UTC
    const g = await goal(s, 'Synthetic: stretch', { horizon: 'daily', targetDate: '2026-12-10' });
    ok(await s.json('POST', `/life/entities/${g}/versions`, { change: 'progress', details: { progress: 50 }, note: 'Synthetic: half', evidence: owner }));
    const utc = await review(s, 'kind=daily&period=2026-12-10&tz=UTC');
    expect(utc.today).toBe('2026-12-10');
    expect(ids(utc.groups.ongoing)).toEqual(['Synthetic: stretch']);
    const kiritimati = await review(s, 'kind=daily&period=2026-12-10&tz=Pacific/Kiritimati'); // UTC+14: already 11 December
    expect(kiritimati.today).toBe('2026-12-11');
    expect(ids(kiritimati.groups.notCompletedInPeriod)).toEqual(['Synthetic: stretch']);
    expect(kiritimati.groups.notCompletedInPeriod[0]!.updates).toEqual([]); // the update is dated 11 December there
    expect((await review(s, 'kind=daily&period=2026-12-11&tz=Pacific/Kiritimati')).groups.ongoing).toEqual([]);
    const la = await review(s, 'kind=daily&period=2026-12-10&tz=America/Los_Angeles');
    expect(la.groups.ongoing[0]!.updates.map((u) => u.localDate)).toEqual(['2026-12-10']);
    expect((await s.json('GET', '/goals/review?kind=daily&tz=Not/AZone')).status).toBe(400);
    expect((await s.json('GET', '/goals/review?kind=daily&period=2026-02-30')).status).toBe(400);
    expect((await s.json('GET', '/goals/review?kind=weekly')).status).toBe(400);
    // A monthly goal is not missed until its month has ended.
    await goal(s, 'Synthetic: November goal', { horizon: 'monthly', targetDate: '2026-11' });
    expect(ids((await review(s, 'kind=monthly&period=2026-11&tz=UTC')).groups.notCompletedInPeriod)).toEqual(['Synthetic: November goal']);
  });
});

describe('Principle 16: recorded reviews', () => {
  it('each review is kept (never replaced), with observations encrypted and a snapshot of goal ids; audit holds counts only', async () => {
    const s = await reasoningSetup({ encrypt: true });
    const g = await goal(s, 'Synthetic: daily plan', { horizon: 'daily', targetDate: '2026-12-10' });
    const first = await s.json('POST', '/goals/reviews', { kind: 'daily', period: '2026-12-10', observations: 'Synthetic: a calm day', timeZone: 'UTC' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    ok(await s.json('POST', `/life/entities/${g}/versions`, { change: 'state', details: { goalState: 'completed' }, note: 'Synthetic: done', evidence: owner }));
    ok(await s.json('POST', '/goals/reviews', { kind: 'daily', period: '2026-12-10', observations: 'Synthetic: finished after all', timeZone: 'UTC' }));
    ok(await s.json('POST', '/goals/reviews', { kind: 'lifelong', period: 'lifelong' }));
    const list = (await s.json('GET', '/goals/reviews?kind=daily')).body!['reviews'].map((r: unknown) => recordedGoalReviewSchema.parse(r));
    expect(list.map((r: { observations: string }) => r.observations)).toEqual(['Synthetic: finished after all', 'Synthetic: a calm day']);
    expect(list[1].snapshot).toMatchObject({ ongoing: [g], completed: [] });
    expect(list[0].snapshot).toMatchObject({ ongoing: [], completed: [g] });
    expect(list[0].titles[g]).toBe('Synthetic: daily plan');
    const rows = await s.db.all<{ observations: string | null; observations_ct: string | null }>("SELECT observations, observations_ct FROM goal_reviews WHERE kind = 'daily'");
    for (const r of rows) expect(r.observations_ct).toMatch(/^enc:v1:/);
    const audit = await s.db.all<{ metadata: string }>("SELECT metadata FROM audit_logs WHERE event = 'goal.review_recorded'");
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toMatch(/calm|finished|daily plan/);
    expect(JSON.parse(audit[0]!.metadata)).toMatchObject({ kind: 'daily', period: '2026-12-10', observations: true, ongoing: 1, completed: 0 });
    // Append-only: the database refuses to change or delete a stored review.
    await expect(s.db.run("UPDATE goal_reviews SET period = '2026-12-11'")).rejects.toThrow(/append_only/);
    await expect(s.db.run("UPDATE goal_reviews SET snapshot = '{}'")).rejects.toThrow(/append_only/);
    await expect(s.db.run('DELETE FROM goal_reviews')).rejects.toThrow(/append_only/);
    expect((await s.json('POST', '/goals/reviews', { kind: 'monthly', period: '2026-12-10' })).status).toBe(400);
  });

  it('erasing one review needs a recent password, is journaled, and leaves the others and every goal untouched', async () => {
    const s = await reasoningSetup();
    const g = await goal(s, 'Synthetic: lifelong habit', { horizon: 'lifelong' });
    const a = (await s.json('POST', '/goals/reviews', { kind: 'lifelong', period: 'lifelong', observations: 'Synthetic: first look' })).body!['review'].id;
    const b = (await s.json('POST', '/goals/reviews', { kind: 'lifelong', period: 'lifelong', observations: 'Synthetic: second look' })).body!['review'].id;
    s.clock.advance(20 * 60_000);
    expect((await s.json('DELETE', `/goals/reviews/${a}`)).status).toBe(403);
    expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.json('DELETE', `/goals/reviews/${a}`)).status).toBe(204);
    expect((await s.json('DELETE', `/goals/reviews/${a}`)).status).toBe(404);
    expect((await s.json('GET', '/goals/reviews')).body!['reviews'].map((r: { id: string }) => r.id)).toEqual([b]);
    expect(await s.db.first('SELECT observations, observations_ct, status FROM goal_reviews WHERE id = ?', [a])).toEqual({ observations: null, observations_ct: null, status: 'deleted' });
    expect((await s.services.deletionJournal!.entries()).filter((e) => e.kind === 'goal_review').map((e) => [e.record_id, e.phase])).toEqual([[a, 'intent'], [a, 'committed']]);
    expect((await s.json('GET', `/life/entities/${g}`)).body!['entity'].status).toBe('active');
  });

  it('owner only; building a review writes nothing; the archive carries recorded reviews', async () => {
    const s = await reasoningSetup();
    await goal(s, 'Synthetic: monthly saving', { horizon: 'monthly', targetDate: '2026-12' });
    ok(await s.json('POST', '/goals/reviews', { kind: 'monthly', period: '2026-12', observations: 'Synthetic: saved a little' }));
    for (const path of ['/goals/review?kind=daily', '/goals/reviews']) {
      expect((await s.app.request(`/api/v1${path}`)).status).toBe(401);
      expect((await s.app.request(`/api/v1${path}`, { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
    }
    const counts = async () => JSON.stringify(await Promise.all(['goal_reviews', 'life_entities', 'life_entity_versions', 'audit_logs'].map((t) => s.db.first(`SELECT COUNT(*) AS n FROM ${t}`))));
    const before = await counts();
    await review(s, 'kind=monthly&period=2026-12');
    await review(s, 'kind=lifelong');
    expect(await counts()).toBe(before);
    const x = await exportArchive({ db: s.db, userId: s.userId, auditKeys: s.services.config.auditKeys, now: s.clock.now() });
    expect(x.goalReviews!.map((r) => r.observations)).toEqual(['Synthetic: saved a little']);
    const b = await reasoningSetup();
    await importArchive({ db: b.db, userId: b.userId, auditKeys: b.services.config.auditKeys, now: b.clock.now() }, JSON.parse(JSON.stringify(x)));
    const y = await exportArchive({ db: b.db, userId: b.userId, auditKeys: b.services.config.auditKeys, now: b.clock.now() });
    expect(y.goalReviews).toEqual(x.goalReviews);
  });
});
