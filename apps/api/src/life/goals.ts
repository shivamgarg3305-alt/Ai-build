// Principle 16 (docs/GOALS.md): daily, monthly and lifelong goal reviews. Goals themselves are life records (graph.ts):
// their horizon, state, owner-reported progress and history are reused unchanged. This module only READS goals to build
// a review, and stores RECORDED reviews (append-only, encrypted observations, journaled deletion).
//
// Nothing is judged or inferred: groups follow recorded facts only (the goal's recorded state, and whether its period
// has ended in the owner's time zone). Progress is the owner's last report, never computed. No goal is created, changed
// or completed here, and nothing runs on its own (no background job, no notification).
import {
  GOAL_REVIEW_NOTICE,
  type ArchivedGoalReview,
  type GoalReview,
  type GoalReviewKind,
  type LifeEntityDetail,
  type RecordedGoalReview,
} from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { sealerFor } from '../crypto/dual-write';
import { readerFor } from '../crypto/encrypted-read';
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';
import { journaledDeletion } from '../journal/deletion-journal';
import { getPreferences, isValidTimeZone } from '../notifications/service';
import { getEntity, searchEntities } from './graph';

export interface GoalContext {
  db: Database;
  userId: string;
  auditKeys: readonly SessionKey[];
  now: Date;
}
type Reader = Pick<GoalContext, 'db' | 'userId'>;
type Group = keyof GoalReview['groups'];
type ReviewGoal = GoalReview['groups'][Group][number];

const GOAL_LIMIT = 500;
const invalid = (path: string, message: string) => AppError.validation([{ path, message }]);

/** The owner's local date in a time zone. */
export function localDate(instant: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant).map((x) => [x.type, x.value]));
  return `${p['year']}-${p['month']}-${p['day']}`;
}

const realDay = (v: string) => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** The time zone: given, else the owner's quiet-hours time zone, else UTC (as the Today briefing). */
async function zoneOf(db: Database, userId: string, given: string | undefined): Promise<string> {
  const tz = given ?? (await getPreferences(db, userId)).preferences.quietHours?.timeZone ?? 'UTC';
  if (!isValidTimeZone(tz)) throw invalid('tz', 'An IANA time zone, for example Europe/London.');
  return tz;
}

function periodOf(kind: GoalReviewKind, period: string | undefined, today: string): string {
  const p = period ?? (kind === 'daily' ? today : kind === 'monthly' ? today.slice(0, 7) : 'lifelong');
  if (kind === 'daily' && !realDay(p)) throw invalid('period', 'A daily review names a day (YYYY-MM-DD).');
  if (kind === 'monthly' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw invalid('period', 'A monthly review names a month (YYYY-MM).');
  if (kind === 'lifelong' && p !== 'lifelong') throw invalid('period', 'A lifelong review has the period "lifelong".');
  return p;
}

/** Which goals a review covers: daily (that day's daily goals), monthly (that month's monthly and daily goals), lifelong. */
function covers(kind: GoalReviewKind, period: string, horizon: string | undefined, target: string | null): boolean {
  if (kind === 'lifelong') return horizon === 'lifelong';
  if (kind === 'daily') return horizon === 'daily' && target === period;
  return (horizon === 'monthly' && target === period) || (horizon === 'daily' && !!target && target.startsWith(`${period}-`));
}

/** Whether the goal's own period has ended by `today` (recorded dates only; a lifelong goal never ends). */
function ended(horizon: string | undefined, target: string | null, today: string): boolean {
  if (!target) return false;
  if (horizon === 'daily') return target < today;
  if (horizon === 'monthly') return target < today.slice(0, 7);
  return false;
}

function reviewGoal(e: LifeEntityDetail, kind: GoalReviewKind, period: string, timeZone: string): ReviewGoal {
  const d = e.current?.details ?? {};
  const inPeriod = (local: string) => kind === 'lifelong' || (kind === 'daily' ? local === period : local.startsWith(`${period}-`));
  return {
    id: e.id,
    title: e.title,
    horizon: d.horizon!,
    period: d.targetDate ?? null,
    state: d.goalState ?? 'active',
    progress: d.progress ?? null,
    updates: e.versions
      .filter((v) => !v.erased && (v.change === 'progress' || v.change === 'state'))
      .map((v) => ({ version: v.version, change: v.change, note: v.note, progress: v.details.progress ?? null, state: v.details.goalState ?? null, recordedAt: v.recordedAt, localDate: localDate(new Date(v.recordedAt), timeZone) }))
      .filter((u) => inPeriod(u.localDate)),
  };
}

/** Builds a review of one period from the recorded goals. Read-only. */
export async function buildGoalReview(ctx: Reader & { now: Date }, input: { kind: GoalReviewKind; period?: string | undefined; timeZone?: string | undefined }): Promise<GoalReview> {
  const timeZone = await zoneOf(ctx.db, ctx.userId, input.timeZone);
  const today = localDate(ctx.now, timeZone);
  const period = periodOf(input.kind, input.period, today);
  const groups: GoalReview['groups'] = { completed: [], ongoing: [], notCompletedInPeriod: [], paused: [], cancelled: [] };
  const goals = await searchEntities(ctx, { type: ['goal'], status: ['active', 'outdated', 'disputed'], excluded: 'include', limit: GOAL_LIMIT });
  for (const g of goals.entities) {
    const d = g.current?.details ?? {};
    if (!covers(input.kind, period, d.horizon, d.targetDate ?? null)) continue;
    const goal = reviewGoal(await getEntity(ctx, g.id), input.kind, period, timeZone);
    const group: Group =
      goal.state === 'completed' ? 'completed'
      : goal.state === 'paused' ? 'paused'
      : goal.state === 'abandoned' ? 'cancelled'
      : ended(goal.horizon, goal.period, today) ? 'notCompletedInPeriod'
      : 'ongoing';
    groups[group].push(goal);
  }
  for (const k of Object.keys(groups) as Group[]) groups[k].sort((a, b) => (a.period ?? '').localeCompare(b.period ?? '') || a.title.localeCompare(b.title));
  return { kind: input.kind, period, timeZone, today, notice: GOAL_REVIEW_NOTICE, groups };
}

// ---- recorded reviews ---------------------------------------------------------------------------------------------

interface ReviewRow {
  id: string;
  kind: GoalReviewKind;
  period: string;
  time_zone: string;
  observations: string | null;
  observations_ct: string | null;
  snapshot: string;
  created_at: string;
}
const REVIEW_COLUMNS = 'id, kind, period, time_zone, observations, observations_ct, snapshot, created_at';

async function audited(ctx: GoalContext, id: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<void> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert({ userId: ctx.userId, event, entityType: 'goal_review', entityId: id, metadata }, ctx.now, {
      condition: { sql: 'EXISTS (SELECT 1 FROM goal_reviews WHERE id = ? AND last_claim = ?)', params: [id, claim] },
    });
    return { statements: [...build(claim), audit.statement], result: audit.id };
  });
  if (!(await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId]))) throw new AppError(409, 'goal_review_changed', 'This review was changed by another request. Reload and try again.');
}

async function titlesOf(ctx: Reader, ids: readonly string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  const reader = await readerFor(ctx.db, ctx.userId);
  for (const id of new Set(ids)) {
    const row = await reader.openOne('life_entities', await ctx.db.first<{ id: string; title: string; title_ct: string | null; status: string }>('SELECT id, title, title_ct, status FROM life_entities WHERE id = ? AND user_id = ?', [id, ctx.userId]));
    out[id] = row && row.status !== 'deleted' ? row.title : null;
  }
  return out;
}

async function toRecorded(ctx: Reader, r: ReviewRow): Promise<RecordedGoalReview> {
  const snapshot = JSON.parse(r.snapshot) as RecordedGoalReview['snapshot'];
  return { id: r.id, kind: r.kind, period: r.period, timeZone: r.time_zone, observations: r.observations, snapshot, titles: await titlesOf(ctx, Object.values(snapshot).flat()), recordedAt: r.created_at };
}

function insertStatement(id: string, userId: string, r: { kind: string; period: string; timeZone: string; snapshot: string; createdAt: string }, stored: string | null, ct: string | null, claim: string): SqlStatement {
  return {
    sql: "INSERT INTO goal_reviews (id, user_id, kind, period, time_zone, observations, observations_ct, snapshot, status, last_claim, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
    params: [id, userId, r.kind, r.period, r.timeZone, stored, ct, r.snapshot, claim, r.createdAt],
  };
}

/** Records a review: the owner's observations and the groups as they are now. Never replaces an earlier review. */
export async function recordGoalReview(ctx: GoalContext, input: { kind: GoalReviewKind; period: string; observations?: string | undefined; timeZone?: string | undefined }): Promise<RecordedGoalReview> {
  const review = await buildGoalReview(ctx, input);
  const snapshot = JSON.stringify(Object.fromEntries(Object.entries(review.groups).map(([k, goals]) => [k, goals.map((g) => g.id)])));
  const observations = input.observations?.trim() || null;
  const id = crypto.randomUUID();
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const ct = observations === null ? null : await sealer.seal('goal_reviews', 'observations', { rowId: id }, observations);
  const counts = Object.fromEntries(Object.entries(review.groups).map(([k, goals]) => [k, goals.length]));
  await audited(ctx, id, 'goal.review_recorded', { kind: review.kind, period: review.period, observations: observations !== null, ...counts }, (claim) => [
    insertStatement(id, ctx.userId, { kind: review.kind, period: review.period, timeZone: review.timeZone, snapshot, createdAt: ctx.now.toISOString() }, observations === null ? null : sealer.stored(observations), ct, claim),
  ]);
  return (await listGoalReviews(ctx, {})).find((r) => r.id === id)!;
}

/** Recorded reviews, newest first (all of them: each review is kept). */
export async function listGoalReviews(ctx: Reader, filters: { kind?: GoalReviewKind | undefined; period?: string | undefined }): Promise<RecordedGoalReview[]> {
  const where = ["user_id = ?", "status = 'active'"];
  const params: string[] = [ctx.userId];
  if (filters.kind) (where.push('kind = ?'), params.push(filters.kind));
  if (filters.period) (where.push('period = ?'), params.push(filters.period));
  const rows = await (await readerFor(ctx.db, ctx.userId)).open('goal_reviews', await ctx.db.all<ReviewRow>(`SELECT ${REVIEW_COLUMNS} FROM goal_reviews WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT 500`, params));
  return Promise.all(rows.map((r) => toRecorded(ctx, r)));
}

/** Erases one recorded review (journaled). Other reviews are untouched. */
export async function deleteGoalReview(ctx: GoalContext, id: string): Promise<boolean> {
  const row = await ctx.db.first<{ status: string }>('SELECT status FROM goal_reviews WHERE id = ? AND user_id = ?', [id, ctx.userId]);
  if (!row || row.status !== 'active') return false;
  await journaledDeletion(ctx.db, { kind: 'goal_review', recordId: id, ownerId: ctx.userId }, ctx.now, async () => {
    const ts = ctx.now.toISOString();
    await audited(ctx, id, 'goal.review_deleted', {}, (claim) => [
      { sql: "UPDATE goal_reviews SET status = 'deleted', observations = NULL, observations_ct = NULL, erased_at = ?, last_claim = ? WHERE id = ? AND user_id = ? AND status = 'active'", params: [ts, claim, id, ctx.userId] },
    ]);
    return true;
  });
  return true;
}

// ---- archive (R4 format, additive) ----------------------------------------------------------------------------------

export async function exportGoalReviews(ctx: Reader): Promise<ArchivedGoalReview[]> {
  const rows = await (await readerFor(ctx.db, ctx.userId)).open('goal_reviews', await ctx.db.all<ReviewRow>(`SELECT ${REVIEW_COLUMNS} FROM goal_reviews WHERE user_id = ? AND status = 'active' ORDER BY created_at, rowid`, [ctx.userId]));
  return rows.map((r) => ({ id: r.id, kind: r.kind, period: r.period, timeZone: r.time_zone, observations: r.observations, snapshot: JSON.parse(r.snapshot) as ArchivedGoalReview['snapshot'], recordedAt: r.created_at }));
}

export async function importGoalReviewStatements(db: Database, userId: string, reviews: readonly ArchivedGoalReview[]): Promise<SqlStatement[]> {
  const sealer = await sealerFor(db, userId);
  const out: SqlStatement[] = [];
  for (const r of reviews) {
    const ct = r.observations === null ? null : await sealer.seal('goal_reviews', 'observations', { rowId: r.id }, r.observations);
    out.push(insertStatement(r.id, userId, { kind: r.kind, period: r.period, timeZone: r.timeZone, snapshot: JSON.stringify(r.snapshot), createdAt: r.recordedAt }, r.observations === null ? null : sealer.stored(r.observations), ct, crypto.randomUUID()));
  }
  return out;
}
