// R6 (docs/NOTIFICATIONS.md, "Proactive"): proactive notifications from RECORDED dates and states only.
//
//   rules        goal target dates coming up, active goals whose target date has passed with no completion recorded,
//                dated tasks on their day, daily and monthly review reminders (only when no review is recorded), and
//                actions waiting for the owner's approval. Each rule is the owner's choice (preferences.proactive);
//                reminders are off until turned on. Nothing is inferred: no progress, no new dates, no new records.
//   exactly once each occurrence has a key (rule, record id, date) claimed in proactive_events BEFORE the notification is
//                raised: overlapping runs, restarts and later runs never repeat it. A failed or crashed claim is
//                retried on the next run.
//   missed       a task whose day has passed without a reminder is recorded as stale, not notified late. A reminder that
//                is late within its own day says so ("sent later than its time"). A monthly review reminder is only for
//                the 1st of the month.
//   reminders    the owner's own reminders (reminders.ts) at their date and local time, in their own time zone. Always on
//                (the owner wrote them); the life category's preference and quiet hours still apply. Up to 7 days late
//                they are sent with a note saying so; later than that they are recorded as missed, never sent.
//   delivery     through notify(): quiet hours, category preferences and history apply unchanged. In the app, and in
//                the browser while EVIE is open there and the owner allowed it (apps/web, browser-notifications.ts).
//   when         on a timer inside the server process (scheduler.ts, Node only) and whenever the owner opens
//                notifications (catch-up). Nothing runs elsewhere and nothing leaves the server.
import { DEFAULT_PROACTIVE } from '@assistant/shared';
import type { Database } from '../db/types';
import { searchEntities } from '../life/graph';
import { getPreferences, isValidTimeZone, notify, type Signal } from './service';
import { localParts, zonedInstant } from './time';

export { localParts, zonedInstant };

export interface ProactiveContext {
  db: Database;
  userId: string;
  now: Date;
}
type Rule = 'goal.due_soon' | 'goal.overdue' | 'task.due' | 'review.daily' | 'review.monthly' | 'approval.pending' | 'reminder.due';
interface Occurrence {
  key: string;
  rule: Rule;
  scheduledFor: string;
  /** null: record as stale (its moment has passed); never notified late. */
  signal: Signal | null;
  /** Owner reminders have their own ledger (reminder_deliveries, migration 0034); everything else uses proactive_events. */
  reminder?: { id: string; late: boolean };
}

const CLAIM_STALE_MS = 10 * 60_000;
const LATE_MS = 15 * 60_000;
const TASK_LOOKBACK_DAYS = 7;
/** An owner reminder later than this when EVIE next checks is recorded as missed, not sent. */
export const REMINDER_MISSED_AFTER_MINUTES = 7 * 24 * 60;

/** The ledger key of a reminder's current schedule: a new date, time or zone is a new occurrence. */
export const reminderOccurrenceKey = (r: { id: string; due_date: string; due_time: string; time_zone: string }) => `reminder.due:${r.id}:${r.due_date}T${r.due_time}@${r.time_zone}`;

const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** The last day of a recorded target: a day is itself; a month or a year ends on its last day. */
export function lastDayOf(target: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(target)) return target;
  if (/^\d{4}-\d{2}$/.test(target)) {
    const [y, m] = target.split('-').map(Number) as [number, number];
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  }
  if (/^\d{4}$/.test(target)) return `${target}-12-31`;
  return null;
}
const span = (minutes: number) => {
  if (minutes < 120) return `${minutes} minutes`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} hours`;
  return `${Math.floor(minutes / 1440)} days`;
};
const lateNote = (scheduledLocal: string, nowLocal: string) =>
  minutesOf(nowLocal) - minutesOf(scheduledLocal) > LATE_MS / 60_000 ? `Sent at ${nowLocal}, later than its time (${scheduledLocal}): EVIE was not running or checking then.` : null;

/** The owner's time zone for proactive dates: the proactive setting, else quiet hours, else UTC. */
export async function ownerTimeZone(db: Database, userId: string): Promise<string> {
  const { preferences } = await getPreferences(db, userId);
  const tz = preferences.proactive?.timeZone ?? preferences.quietHours?.timeZone ?? 'UTC';
  return isValidTimeZone(tz) ? tz : 'UTC';
}

/** What is due now, from recorded dates and states only. Read-only. */
export async function dueOccurrences(ctx: ProactiveContext): Promise<{ timeZone: string; occurrences: Occurrence[] }> {
  const { preferences } = await getPreferences(ctx.db, ctx.userId);
  const p = preferences.proactive ?? DEFAULT_PROACTIVE;
  const timeZone = await ownerTimeZone(ctx.db, ctx.userId);
  const { date: today, time: nowTime } = localParts(ctx.now, timeZone);
  const out: Occurrence[] = [];

  // Goals: active goals (record active, goal state active) with a recorded target date.
  if (p.goalDeadlines.enabled || p.overdueGoals) {
    const goals = await searchEntities(ctx, { type: ['goal'], status: ['active'], excluded: 'include', limit: 500 });
    for (const g of goals.entities) {
      const d = g.current?.details ?? {};
      if ((d.goalState ?? 'active') !== 'active' || !d.targetDate) continue;
      const due = lastDayOf(d.targetDate);
      if (!due) continue;
      const days = dayNumber(due) - dayNumber(today);
      if (p.goalDeadlines.enabled && days >= 0 && days <= p.goalDeadlines.leadDays) {
        out.push({ key: `goal.due_soon:${g.id}:${d.targetDate}`, rule: 'goal.due_soon', scheduledFor: today, signal: { signal: 'goal.due_soon', ref: g.id, targetDate: d.targetDate, daysLeft: days, timeZone } });
      }
      if (p.overdueGoals && days < 0) {
        out.push({ key: `goal.overdue:${g.id}:${d.targetDate}`, rule: 'goal.overdue', scheduledFor: due, signal: { signal: 'goal.overdue', ref: g.id, targetDate: d.targetDate, timeZone } });
      }
    }
  }

  // Dated items in EVIE's task sandbox (events, and tasks when they have a date), on their day (at their time when set).
  if (p.taskReminders) {
    const from = new Date((dayNumber(today) - TASK_LOOKBACK_DAYS) * 86_400_000).toISOString().slice(0, 10);
    const tasks = await ctx.db.all<{ id: string; kind: 'event' | 'task'; date: string; time: string | null }>(
      "SELECT id, kind, date, time FROM operator_sandbox_items WHERE user_id = ? AND status = 'active' AND date IS NOT NULL AND date >= ? AND date <= ?",
      [ctx.userId, from, today],
    );
    for (const t of tasks) {
      const key = `task.due:${t.id}:${t.date}`;
      if (t.date < today) out.push({ key, rule: 'task.due', scheduledFor: `${t.date}${t.time ? ` ${t.time}` : ''}`, signal: null });
      else if (!t.time || t.time <= nowTime) {
        out.push({ key, rule: 'task.due', scheduledFor: `${t.date}${t.time ? ` ${t.time}` : ''}`, signal: { signal: 'task.due', ref: t.id, kind: t.kind, date: t.date, time: t.time, timeZone, late: t.time ? lateNote(t.time, nowTime) : null } });
      }
    }
  }

  // Reviews: only when none is recorded for the period.
  const reviewed = async (kind: 'daily' | 'monthly', period: string) =>
    (await ctx.db.first("SELECT id FROM goal_reviews WHERE user_id = ? AND kind = ? AND period = ? AND status = 'active' LIMIT 1", [ctx.userId, kind, period])) !== null;
  if (p.dailyReview && nowTime >= p.dailyReview && !(await reviewed('daily', today))) {
    out.push({ key: `review.daily:${today}`, rule: 'review.daily', scheduledFor: `${today} ${p.dailyReview}`, signal: { signal: 'review.daily', ref: today, date: today, at: p.dailyReview, timeZone, late: lateNote(p.dailyReview, nowTime) } });
  }
  if (p.monthlyReview && today.endsWith('-01') && nowTime >= p.monthlyReview) {
    const month = new Date((dayNumber(today) - 1) * 86_400_000).toISOString().slice(0, 7);
    if (!(await reviewed('monthly', month))) {
      out.push({ key: `review.monthly:${month}`, rule: 'review.monthly', scheduledFor: `${today} ${p.monthlyReview}`, signal: { signal: 'review.monthly', ref: month, month, at: p.monthlyReview, timeZone, late: lateNote(p.monthlyReview, nowTime) } });
    }
  }

  // The owner's own reminders, each in its own time zone (always on: the owner wrote them).
  const horizon = new Date(ctx.now.getTime() + 86_400_000).toISOString().slice(0, 10); // no zone is a day ahead of this
  const reminders = await ctx.db.all<{ id: string; due_date: string; due_time: string; time_zone: string }>(
    "SELECT id, due_date, due_time, time_zone FROM owner_reminders WHERE user_id = ? AND status = 'scheduled' AND due_date <= ? ORDER BY due_date, due_time, rowid",
    [ctx.userId, horizon],
  );
  for (const r of reminders) {
    if (!isValidTimeZone(r.time_zone)) continue; // checked when set; never guessed
    const local = localParts(ctx.now, r.time_zone);
    if (`${local.date} ${local.time}` < `${r.due_date} ${r.due_time}`) continue;
    // Lateness in real minutes since the reminder's moment (not wall-clock arithmetic, which daylight saving would skew).
    const lateBy = Math.max(0, Math.floor((ctx.now.getTime() - zonedInstant(r.due_date, r.due_time, r.time_zone)) / 60_000));
    const key = reminderOccurrenceKey(r);
    const scheduledFor = `${r.due_date} ${r.due_time} ${r.time_zone}`;
    if (lateBy > REMINDER_MISSED_AFTER_MINUTES) {
      out.push({ key, rule: 'reminder.due', scheduledFor, signal: null, reminder: { id: r.id, late: true } });
      continue;
    }
    const late = lateBy > LATE_MS / 60_000 ? `Sent at ${local.date} ${local.time}, ${span(lateBy)} after its time: EVIE did not check then (its server was not running, or a check failed).` : null;
    out.push({ key, rule: 'reminder.due', scheduledFor, signal: { signal: 'reminder.due', ref: r.id, date: r.due_date, time: r.due_time, timeZone: r.time_zone, late }, reminder: { id: r.id, late: late !== null } });
  }

  // Actions waiting for the owner's approval (the approval itself still needs the owner's password).
  if (p.approvals) {
    const waiting = await ctx.db.all<{ id: string; created_at: string }>("SELECT id, created_at FROM action_requests WHERE user_id = ? AND status = 'awaiting_approval'", [ctx.userId]);
    for (const a of waiting) out.push({ key: `approval.pending:${a.id}`, rule: 'approval.pending', scheduledFor: a.created_at, signal: { signal: 'approval.pending', ref: a.id } });
  }
  return { timeZone, occurrences: out };
}

/** Claims an occurrence. true: this run owns it and must notify. Final outcomes and fresh claims are never taken. */
async function claim(ctx: ProactiveContext, o: Occurrence): Promise<boolean> {
  const ts = ctx.now.toISOString();
  const outcome = o.signal ? 'claimed' : 'stale';
  const inserted = o.reminder
    ? await ctx.db.run(
        'INSERT INTO reminder_deliveries (id, user_id, reminder_id, occurrence_key, scheduled_for, outcome, late, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (user_id, occurrence_key) DO NOTHING',
        [crypto.randomUUID(), ctx.userId, o.reminder.id, o.key, o.scheduledFor, outcome, o.reminder.late ? 1 : 0, ts, ts],
      )
    : await ctx.db.run(
        'INSERT INTO proactive_events (id, user_id, occurrence_key, rule, scheduled_for, outcome, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (user_id, occurrence_key) DO NOTHING',
        [crypto.randomUUID(), ctx.userId, o.key, o.rule, o.scheduledFor, outcome, ts, ts],
      );
  if (inserted.changes === 1) return o.signal !== null;
  if (!o.signal) return false;
  // A failure, or a claim left behind by a crash, is taken over (optimistically: only one run can win it).
  const retry = await ctx.db.run(
    `UPDATE ${ledgerOf(o)} SET outcome = 'claimed', attempts = attempts + 1, updated_at = ? WHERE user_id = ? AND occurrence_key = ? AND (outcome = 'failed' OR (outcome = 'claimed' AND updated_at < ?))`,
    [ts, ctx.userId, o.key, new Date(ctx.now.getTime() - CLAIM_STALE_MS).toISOString()],
  );
  if (retry.changes === 1 && o.reminder) {
    // A retried reminder is late by now when the first attempt was not.
    await ctx.db.run("UPDATE reminder_deliveries SET late = ? WHERE user_id = ? AND occurrence_key = ? AND outcome = 'claimed'", [o.reminder.late ? 1 : 0, ctx.userId, o.key]);
  }
  return retry.changes === 1;
}

const ledgerOf = (o: Occurrence) => (o.reminder ? 'reminder_deliveries' : 'proactive_events');

const running = new Map<string, Promise<{ created: number; considered: number }>>();

/**
 * One proactive run for the owner: every due occurrence is notified exactly once. Runs for the same owner never
 * overlap in this process (a second call waits for and returns the first). Errors are recorded, never thrown past here.
 */
export function runProactive(ctx: ProactiveContext, trigger: 'scheduler' | 'request'): Promise<{ created: number; considered: number }> {
  const current = running.get(ctx.userId);
  if (current) return current;
  const run = (async () => {
    let created = 0;
    let considered = 0;
    let error: string | null = null;
    try {
      const { occurrences } = await dueOccurrences(ctx);
      considered = occurrences.length;
      for (const o of occurrences) {
        if (!(await claim(ctx, o))) continue;
        try {
          const n = await notify(ctx, o.signal!);
          await ctx.db.run(`UPDATE ${ledgerOf(o)} SET outcome = 'notified', notification_id = ?, updated_at = ? WHERE user_id = ? AND occurrence_key = ? AND outcome = 'claimed'`, [n.id, ctx.now.toISOString(), ctx.userId, o.key]);
          if (n.created) created++;
        } catch {
          await ctx.db.run(`UPDATE ${ledgerOf(o)} SET outcome = 'failed', updated_at = ? WHERE user_id = ? AND occurrence_key = ? AND outcome = 'claimed'`, [ctx.now.toISOString(), ctx.userId, o.key]).catch(() => undefined);
          error = 'A notification could not be recorded; it will be retried.';
        }
      }
    } catch {
      error = 'The proactive check failed; it will run again.';
    }
    await ctx.db
      .run(
        'INSERT INTO proactive_runs (user_id, last_run_at, trigger, created, error) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET last_run_at = excluded.last_run_at, trigger = excluded.trigger, created = excluded.created, error = excluded.error',
        [ctx.userId, ctx.now.toISOString(), trigger, created, error],
      )
      .catch(() => undefined);
    return { created, considered };
  })().finally(() => running.delete(ctx.userId));
  running.set(ctx.userId, run);
  return run;
}

export async function lastRun(db: Database, userId: string) {
  const r = await db.first<{ last_run_at: string; trigger: 'scheduler' | 'request'; created: number; error: string | null }>('SELECT last_run_at, trigger, created, error FROM proactive_runs WHERE user_id = ?', [userId]);
  return r ? { at: r.last_run_at, trigger: r.trigger, created: r.created, error: r.error } : null;
}
