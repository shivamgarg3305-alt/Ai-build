// Notification intelligence (F8): the foundation. In-app only; no push service, no e-mail, nothing leaves the server.
//
//   signals       server code raises a SIGNAL (what happened), never a priority. The rules below turn each signal into a
//                 category, a priority and a plain-language REASON for that priority, so a notification can always say
//                 why it matters. Clients cannot create notifications (there is no route for it), and imported or other
//                 untrusted text never appears in one: bodies carry counts and provider labels only.
//   restraint     signals exist only for things the owner did not just do and would want to know: a connection that
//                 stopped working or could not be reached, content that was quarantined, an action waiting for approval.
//                 Reminders (R6: goal dates, tasks, reviews) exist only when the owner turns them on, and are built from
//                 recorded dates and states only (proactive.ts). No streaks, scores, nudges or engagement prompts.
//   no content    goal, task and reminder notifications carry a reference and dates, never the record's text: their
//                 names (a reminder's text) are read live from the encrypted record when the owner opens notifications.
//   duplicates    the same dedupe key within 24 hours increases the count on the existing notification instead of
//                 adding another; its read, snoozed or dismissed state is kept, so a repeat never re-surfaces it.
//   preferences   per category: on or off, and the lowest priority shown. Security notifications of high or urgent
//                 priority are always shown. A hidden notification is still kept in history, marked as hidden.
//   quiet hours   a window in the owner's time zone. Anything but urgent is held and appears when the window ends.
//   state         read / unread, snoozed until a time, dismissed. What a notification said, why, and its source never
//                 change (database trigger); history is kept.
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_PRIORITIES,
  DEFAULT_PROACTIVE,
  notificationPreferencesSchema,
  type NotificationCategory,
  type NotificationInfo,
  type NotificationPreferences,
  type NotificationPriority,
} from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { Database } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';
import { localParts, nextDay, zonedInstant } from './time';

export interface NotifyContext {
  db: Database;
  userId: string;
  now: Date;
}

type SourceType = 'system' | 'security' | 'integration' | 'memory' | 'life';

/** Every signal the server can raise, with the facts its text may use (never free text from content). */
export type Signal =
  | { signal: 'connection.expired'; ref: string; providerLabel: string }
  | { signal: 'connection.invalid'; ref: string; providerLabel: string }
  | { signal: 'content.quarantined'; ref: string; providerLabel: string; count: number }
  | { signal: 'connection.unavailable'; ref: string; providerLabel: string; at: string }
  | { signal: 'connection.recovered'; ref: string; providerLabel: string }
  | { signal: 'goal.due_soon'; ref: string; targetDate: string; daysLeft: number; timeZone: string }
  | { signal: 'goal.overdue'; ref: string; targetDate: string; timeZone: string }
  | { signal: 'task.due'; ref: string; kind: 'event' | 'task'; date: string; time: string | null; timeZone: string; late: string | null }
  | { signal: 'review.daily'; ref: string; date: string; at: string; timeZone: string; late: string | null }
  | { signal: 'review.monthly'; ref: string; month: string; at: string; timeZone: string; late: string | null }
  | { signal: 'approval.pending'; ref: string }
  | { signal: 'reminder.due'; ref: string; date: string; time: string; timeZone: string; late: string | null }
  | { signal: 'audit.integrity_failed'; ref: null }
  | { signal: 'system.notice'; ref: string | null; title: string; body: string };

interface Rule {
  category: NotificationCategory;
  priority: NotificationPriority;
  source: SourceType;
  reason: string;
  title: (s: Signal) => string;
  body: (s: Signal) => string;
  dedupe: (s: Signal) => string;
}

const RULES: Record<Signal['signal'], Rule> = {
  'connection.invalid': {
    category: 'integration',
    priority: 'high',
    source: 'integration',
    reason: 'A service rejected EVIE\'s access. This can mean access was withdrawn on the service\'s side, so you may want to check it. EVIE stopped using the connection.',
    title: (s) => `${(s as { providerLabel: string }).providerLabel}: access was rejected`,
    body: () => 'The service no longer accepts this connection. Nothing more is imported. Reconnect it, or disconnect it, in Settings.',
    dedupe: (s) => `connection.invalid:${s.ref}`,
  },
  'connection.expired': {
    category: 'integration',
    priority: 'normal',
    source: 'integration',
    reason: 'A connection\'s authorisation reached its end date. Nothing is at risk; imports simply pause until you reconnect.',
    title: (s) => `${(s as { providerLabel: string }).providerLabel}: connection expired`,
    body: () => 'Imports are paused. Everything already imported stays as it is. Reconnect in Settings when you want to continue.',
    dedupe: (s) => `connection.expired:${s.ref}`,
  },
  'content.quarantined': {
    category: 'integration',
    priority: 'normal',
    source: 'integration',
    reason: 'Imported content looked like instructions to EVIE. It was kept as data, unused, so you can review it.',
    title: (s) => `${(s as { providerLabel: string }).providerLabel}: content quarantined`,
    body: (s) => {
      const n = (s as { count: number }).count;
      return `${n} imported item${n === 1 ? '' : 's'} contained text that tries to direct EVIE. ${n === 1 ? 'It is' : 'They are'} stored as data only: never analysed, never proposed as a memory, never acted on.`;
    },
    dedupe: (s) => `content.quarantined:${s.ref}`,
  },
  'connection.unavailable': {
    category: 'integration',
    priority: 'normal',
    source: 'integration',
    reason: 'A connected source could not be reached. Nothing was changed: the connection and its permissions stay as they are, and what was imported earlier may be out of date.',
    title: (s) => `${(s as { providerLabel: string }).providerLabel}: could not be reached`,
    body: (s) => `The last check or import failed at ${(s as { at: string }).at.slice(0, 16).replace('T', ' ')} UTC. EVIE will tell you when it is reachable again.`,
    dedupe: (s) => `connection.unavailable:${s.ref}`,
  },
  'connection.recovered': {
    category: 'integration',
    priority: 'low',
    source: 'integration',
    reason: 'A source that could not be reached answered again. Informational: nothing needs doing.',
    title: (s) => `${(s as { providerLabel: string }).providerLabel}: reachable again`,
    body: () => 'Checks and imports work again.',
    dedupe: (s) => `connection.recovered:${s.ref}`,
  },
  'goal.due_soon': {
    category: 'life',
    priority: 'normal',
    source: 'life',
    reason: 'You asked to be told before a goal\'s target date. This is based only on the date you recorded; EVIE does not judge progress.',
    title: (s) => {
      const d = (s as { daysLeft: number }).daysLeft;
      return d === 0 ? 'A goal is due today' : `A goal is due in ${d} day${d === 1 ? '' : 's'}`;
    },
    body: (s) => `Recorded target: ${(s as { targetDate: string }).targetDate} (${(s as { timeZone: string }).timeZone}). See it in Life, Goals.`,
    dedupe: (s) => `goal.due_soon:${s.ref}:${(s as { targetDate: string }).targetDate}`,
  },
  'goal.overdue': {
    category: 'life',
    priority: 'normal',
    source: 'life',
    reason: 'You asked to be told when an active goal\'s recorded target date passes with no completion recorded. It may simply not be recorded yet.',
    title: () => 'A goal\'s target date has passed',
    body: (s) => `Recorded target: ${(s as { targetDate: string }).targetDate} (${(s as { timeZone: string }).timeZone}); no completion is recorded. If it changed, record that in Life, Goals (completed, paused or abandoned).`,
    dedupe: (s) => `goal.overdue:${s.ref}:${(s as { targetDate: string }).targetDate}`,
  },
  'task.due': {
    category: 'life',
    priority: 'normal',
    source: 'life',
    reason: 'You asked to be reminded of dated tasks and events on their day. Based only on the date and time recorded for it.',
    title: (s) => {
      const t = s as { kind: 'event' | 'task'; time: string | null };
      const what = t.kind === 'event' ? 'An event is' : 'A task is due';
      return t.time ? `${what} today at ${t.time}` : `${what} today`;
    },
    body: (s) => {
      const t = s as { date: string; time: string | null; timeZone: string; late: string | null };
      return `Recorded for ${t.date}${t.time ? ` ${t.time}` : ''} (${t.timeZone}).${t.late ? ` ${t.late}` : ''} See it in Tasks.`;
    },
    dedupe: (s) => `task.due:${s.ref}:${(s as { date: string }).date}`,
  },
  'review.daily': {
    category: 'life',
    priority: 'low',
    source: 'life',
    reason: 'You asked for a daily review reminder at this time. It is sent only when no daily review is recorded for the day.',
    title: () => 'Daily review',
    body: (s) => {
      const r = s as { date: string; at: string; timeZone: string; late: string | null };
      return `No daily review is recorded for ${r.date} yet (your reminder: ${r.at}, ${r.timeZone}).${r.late ? ` ${r.late}` : ''} Open Life, Goals, Reviews.`;
    },
    dedupe: (s) => `review.daily:${(s as { date: string }).date}`,
  },
  'review.monthly': {
    category: 'life',
    priority: 'low',
    source: 'life',
    reason: 'You asked for a monthly review reminder on the first day of each month. It is sent only when no review of the month just ended is recorded.',
    title: () => 'Monthly review',
    body: (s) => {
      const r = s as { month: string; at: string; timeZone: string; late: string | null };
      return `No monthly review is recorded for ${r.month} yet (your reminder: ${r.at}, ${r.timeZone}, on the 1st).${r.late ? ` ${r.late}` : ''} Open Life, Goals, Reviews.`;
    },
    dedupe: (s) => `review.monthly:${(s as { month: string }).month}`,
  },
  'approval.pending': {
    category: 'system',
    priority: 'normal',
    source: 'system',
    reason: 'An action EVIE prepared is waiting for your approval. EVIE does nothing until you approve it; it can also expire.',
    title: () => 'An action is waiting for your approval',
    body: () => 'Review, approve or reject it in Tasks. Approving needs your password.',
    dedupe: (s) => `approval.pending:${s.ref}`,
  },
  'reminder.due': {
    category: 'life',
    priority: 'normal',
    source: 'life',
    reason: 'You set this reminder yourself, for this date and time. EVIE sends it once and never writes or changes a reminder.',
    title: (s) => `Reminder for ${(s as { time: string }).time}`,
    body: (s) => {
      const r = s as { date: string; time: string; timeZone: string; late: string | null };
      return `You set it for ${r.date} ${r.time} (${r.timeZone}).${r.late ? ` ${r.late}` : ''} Its text is shown in EVIE. Complete, edit or cancel it in Tasks, Reminders.`;
    },
    dedupe: (s) => `reminder.due:${s.ref}:${(s as { date: string }).date}T${(s as { time: string }).time}@${(s as { timeZone: string }).timeZone}`,
  },
  'audit.integrity_failed': {
    category: 'security',
    priority: 'urgent',
    source: 'security',
    reason: 'The security audit log failed its integrity check. Sensitive actions are paused until you investigate.',
    title: () => 'Security audit log needs attention',
    body: () => 'See Settings, Security. Do not try to repair the log; preserve the database and follow the runbook.',
    dedupe: () => 'audit.integrity_failed',
  },
  'system.notice': {
    category: 'system',
    priority: 'low',
    source: 'system',
    reason: 'Informational only. No action is needed.',
    title: (s) => (s as { title: string }).title,
    body: (s) => (s as { body: string }).body,
    dedupe: (s) => `system.notice:${s.ref ?? (s as { title: string }).title}`,
  },
};

const RANK: Record<NotificationPriority, number> = { low: 0, normal: 1, high: 2, urgent: 3 };
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  quietHours: null,
  proactive: DEFAULT_PROACTIVE,
  categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, { enabled: true, minimumPriority: 'low' as const }])) as NotificationPreferences['categories'],
};

/** The category, priority and reason a signal gets. Deterministic: the same signal always gets the same answer. */
export function prioritise(signal: Signal): { category: NotificationCategory; priority: NotificationPriority; reason: string } {
  const rule = RULES[signal.signal];
  return { category: rule.category, priority: rule.priority, reason: rule.reason };
}

// ---- quiet hours ------------------------------------------------------------------------------------------------

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * When the quiet window that contains `now` ends, or null when `now` is outside quiet hours (or there are none). The end
 * is the real instant the local clock reaches it (R6: correct on a night the clocks change, which adding local minutes
 * to `now` was not).
 */
export function quietUntil(now: Date, quiet: NotificationPreferences['quietHours']): Date | null {
  if (!quiet) return null;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return null;
  const local = localParts(now, quiet.timeZone);
  const m = toMinutes(local.time);
  const inside = start < end ? m >= start && m < end : m >= start || m < end;
  if (!inside) return null;
  // The end is later today (local) when it is still ahead on the clock, else tomorrow.
  return new Date(zonedInstant(m < end ? local.date : nextDay(local.date), quiet.end, quiet.timeZone));
}

// ---- preferences ------------------------------------------------------------------------------------------------

export async function getPreferences(db: Database, userId: string): Promise<{ preferences: NotificationPreferences; version: number }> {
  const row = await (await readerFor(db, userId)).openOne('notification_preferences', await db.first<{ preferences: string; version: number }>('SELECT preferences, version FROM notification_preferences WHERE user_id = ?', [userId]), { id: () => userId });
  if (!row) return { preferences: DEFAULT_PREFERENCES, version: 0 };
  const parsed = notificationPreferencesSchema.safeParse(JSON.parse(row.preferences));
  // A stored value that no longer validates falls back to the defaults (everything shown) rather than hiding things.
  // R6: preferences saved before R6 have no proactive section: the defaults (reminders off) apply.
  const preferences = parsed.success ? parsed.data : DEFAULT_PREFERENCES;
  return { preferences: { ...preferences, proactive: preferences.proactive ?? DEFAULT_PROACTIVE }, version: row.version };
}

export async function setPreferences(db: Database, auditKeys: readonly SessionKey[], userId: string, preferences: NotificationPreferences, now: Date): Promise<{ preferences: NotificationPreferences; version: number }> {
  if (preferences.quietHours && !isValidTimeZone(preferences.quietHours.timeZone)) {
    throw AppError.validation([{ path: 'quietHours.timeZone', message: 'Unknown time zone.' }]);
  }
  if (preferences.proactive?.timeZone && !isValidTimeZone(preferences.proactive.timeZone)) {
    throw AppError.validation([{ path: 'proactive.timeZone', message: 'Unknown time zone.' }]);
  }
  const ts = now.toISOString();
  const json = JSON.stringify(preferences);
  // F10.6 dual-write: keyed by the owner, so the copy is bound to user_id as its row id.
  const sealer = await sealerFor(db, userId);
  const preferencesCt = await sealer.seal('notification_preferences', 'preferences', { rowId: userId }, json);
  const stored = sealer.stored(json);
  await withAuditChain(db, auditKeys, async (link) => {
    const current = await db.first<{ version: number }>('SELECT version FROM notification_preferences WHERE user_id = ?', [userId]);
    const audit = await link.insert(
      {
        userId,
        event: 'notification.preferences_changed',
        entityType: 'notification_preferences',
        entityId: userId,
        metadata: {
          quietHours: preferences.quietHours !== null,
          hiddenCategories: NOTIFICATION_CATEGORIES.filter((c) => !preferences.categories[c].enabled),
          // R6: which proactive rules are on (names only).
          proactive: Object.entries(preferences.proactive ?? DEFAULT_PROACTIVE).filter(([k, v]) => k !== 'timeZone' && (typeof v === 'object' && v !== null ? (v as { enabled: boolean }).enabled : Boolean(v))).map(([k]) => k),
        },
      },
      now,
    );
    return {
      statements: [
        current
          ? { sql: 'UPDATE notification_preferences SET preferences = ?, preferences_ct = ?, version = version + 1, updated_at = ? WHERE user_id = ?', params: [stored, preferencesCt, ts, userId] }
          : { sql: 'INSERT INTO notification_preferences (user_id, preferences, version, updated_at, preferences_ct) VALUES (?, ?, 1, ?, ?)', params: [userId, stored, ts, preferencesCt] },
        audit.statement,
      ],
      result: undefined,
    };
  });
  return getPreferences(db, userId);
}

// ---- raising ----------------------------------------------------------------------------------------------------

export interface Delivery {
  delivery: 'immediate' | 'quiet_hours' | 'preference';
  note: string;
  deliverAt: Date;
}

/** How a notification of this category and priority is delivered now, under these preferences. */
export function decideDelivery(category: NotificationCategory, priority: NotificationPriority, preferences: NotificationPreferences, now: Date): Delivery {
  const alwaysShown = category === 'security' && RANK[priority] >= RANK.high;
  const pref = preferences.categories[category];
  if (!alwaysShown && (!pref.enabled || RANK[priority] < RANK[pref.minimumPriority])) {
    return {
      delivery: 'preference',
      note: pref.enabled
        ? `Kept in history only: your preferences show ${category} notifications from ${pref.minimumPriority} priority.`
        : `Kept in history only: you turned ${category} notifications off.`,
      deliverAt: now,
    };
  }
  const until = quietUntil(now, preferences.quietHours);
  if (until && priority !== 'urgent') return { delivery: 'quiet_hours', note: `Held during your quiet hours; shown at ${preferences.quietHours!.end} (${preferences.quietHours!.timeZone}).`, deliverAt: until };
  if (until) return { delivery: 'immediate', note: 'Shown during your quiet hours because it is urgent.', deliverAt: now };
  return { delivery: 'immediate', note: alwaysShown && !pref.enabled ? 'Shown although security notifications are off: high-priority security notifications are always shown.' : 'Shown at once.', deliverAt: now };
}

/**
 * Raises a signal for the owner. Returns the notification id and whether it was new (false: a duplicate within the
 * window, counted on the existing notification). The insert is a single conditional statement, so two concurrent
 * duplicates cannot both insert.
 */
export async function notify(ctx: NotifyContext, signal: Signal): Promise<{ id: string; created: boolean }> {
  const rule = RULES[signal.signal];
  const title = rule.title(signal).slice(0, 200);
  const body = rule.body(signal).slice(0, 1000);
  const dedupeKey = rule.dedupe(signal).slice(0, 200);
  const { preferences } = await getPreferences(ctx.db, ctx.userId);
  const delivery = decideDelivery(rule.category, rule.priority, preferences, ctx.now);
  const ts = ctx.now.toISOString();
  const windowStart = new Date(ctx.now.getTime() - DEDUPE_WINDOW_MS).toISOString();
  const id = crypto.randomUUID();
  const inserted = await ctx.db.run(
    `INSERT INTO notifications (id, user_id, category, priority, title, body, reason, delivery, delivery_note, source_type, source_ref, signal, dedupe_key, deliver_at, occurrences, last_occurred_at, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE user_id = ? AND dedupe_key = ? AND created_at >= ?)`,
    [id, ctx.userId, rule.category, rule.priority, title, body, rule.reason, delivery.delivery, delivery.note, rule.source, signal.ref, signal.signal, dedupeKey, delivery.deliverAt.toISOString(), ts, ts, ts, ctx.userId, dedupeKey, windowStart],
  );
  if (inserted.changes === 1) return { id, created: true };
  const existing = await ctx.db.first<{ id: string }>('SELECT id FROM notifications WHERE user_id = ? AND dedupe_key = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1', [ctx.userId, dedupeKey, windowStart]);
  if (!existing) return notify(ctx, signal); // the window moved between the two statements: try once more
  await ctx.db.run('UPDATE notifications SET occurrences = occurrences + 1, last_occurred_at = ?, updated_at = ? WHERE id = ? AND user_id = ?', [ts, ts, existing.id, ctx.userId]);
  return { id: existing.id, created: false };
}

// ---- reading and state ------------------------------------------------------------------------------------------

interface Row {
  id: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  title: string;
  body: string;
  reason: string;
  delivery: 'immediate' | 'quiet_hours' | 'preference';
  delivery_note: string;
  source_type: SourceType;
  source_ref: string | null;
  signal: string;
  deliver_at: string;
  read_at: string | null;
  snoozed_until: string | null;
  dismissed_at: string | null;
  occurrences: number;
  last_occurred_at: string;
  created_at: string;
}

const COLUMNS = 'id, category, priority, title, body, reason, delivery, delivery_note, source_type, source_ref, signal, deliver_at, read_at, snoozed_until, dismissed_at, occurrences, last_occurred_at, created_at';

/** Shown in the inbox now: not hidden by a preference, past quiet hours, not dismissed, not snoozed. */
const isVisible = (r: Row, now: Date) =>
  r.delivery !== 'preference' && Date.parse(r.deliver_at) <= now.getTime() && r.dismissed_at === null && (r.snoozed_until === null || Date.parse(r.snoozed_until) <= now.getTime());

function toInfo(r: Row, now: Date): NotificationInfo {
  return {
    id: r.id,
    category: r.category,
    priority: r.priority,
    title: r.title,
    body: r.body,
    reason: r.reason,
    delivery: r.delivery,
    deliveryNote: r.delivery_note,
    source: { type: r.source_type, ref: r.source_ref, signal: r.signal },
    occurrences: r.occurrences,
    visible: isVisible(r, now),
    read: r.read_at !== null,
    snoozedUntil: r.snoozed_until && Date.parse(r.snoozed_until) > now.getTime() ? r.snoozed_until : null,
    dismissed: r.dismissed_at !== null,
    deliverAt: r.deliver_at,
    createdAt: r.created_at,
    lastOccurredAt: r.last_occurred_at,
  };
}

/** Inbox: what is shown now, highest priority first, newest first. History: everything, newest first. */
export async function listNotifications(ctx: NotifyContext, view: 'inbox' | 'history'): Promise<{ notifications: NotificationInfo[]; unread: number }> {
  const rows = await ctx.db.all<Row>(`SELECT ${COLUMNS} FROM notifications WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500`, [ctx.userId]);
  const all = await withAbout(ctx, rows.map((r) => toInfo(r, ctx.now)));
  const inbox = all.filter((n) => n.visible).sort((a, b) => RANK[b.priority] - RANK[a.priority] || b.createdAt.localeCompare(a.createdAt));
  return { notifications: view === 'inbox' ? inbox : all, unread: inbox.filter((n) => !n.read).length };
}

/**
 * R6: what a proactive notification is about, read live from the encrypted record (its name is never stored in the
 * notification). A record deleted since shows a null title.
 */
async function withAbout(ctx: NotifyContext, list: NotificationInfo[]): Promise<NotificationInfo[]> {
  const reader = await readerFor(ctx.db, ctx.userId);
  const title = async (table: 'life_entities' | 'operator_sandbox_items', id: string) => {
    const columns = table === 'life_entities' ? 'id, title, title_ct, status' : 'id, title, title_ct, status';
    const row = await reader.openOne(table, await ctx.db.first<{ id: string; title: string; title_ct: string | null; status: string }>(`SELECT ${columns} FROM ${table} WHERE id = ? AND user_id = ?`, [id, ctx.userId]));
    return row && row.status !== 'deleted' ? row.title : null;
  };
  const reminderText = async (id: string) => {
    const row = await reader.openOne(
      'owner_reminder_versions',
      await ctx.db.first<{ id: string; text: string | null; text_ct: string | null }>('SELECT id, text, text_ct FROM owner_reminder_versions WHERE user_id = ? AND reminder_id = ? ORDER BY version DESC LIMIT 1', [ctx.userId, id]),
    );
    return row?.text ?? null;
  };
  const out: NotificationInfo[] = [];
  for (const n of list) {
    const ref = n.source.ref;
    if (ref && n.source.signal === 'reminder.due') out.push({ ...n, about: { kind: 'reminder', id: ref, title: await reminderText(ref) } });
    else if (ref && n.source.signal.startsWith('goal.')) out.push({ ...n, about: { kind: 'goal', id: ref, title: await title('life_entities', ref) } });
    else if (ref && n.source.signal === 'task.due') out.push({ ...n, about: { kind: 'task', id: ref, title: await title('operator_sandbox_items', ref) } });
    else if (ref && n.source.signal === 'approval.pending') out.push({ ...n, about: { kind: 'action', id: ref, title: null } });
    else out.push(n);
  }
  return out;
}

async function change(ctx: NotifyContext, id: string, sql: string, params: (string | null)[]): Promise<NotificationInfo> {
  const result = await ctx.db.run(`UPDATE notifications SET ${sql}, updated_at = ? WHERE id = ? AND user_id = ?`, [...params, ctx.now.toISOString(), id, ctx.userId]);
  if (result.changes === 0) throw AppError.notFound('Notification not found.');
  const row = (await ctx.db.first<Row>(`SELECT ${COLUMNS} FROM notifications WHERE id = ? AND user_id = ?`, [id, ctx.userId]))!;
  return toInfo(row, ctx.now);
}

export const markRead = (ctx: NotifyContext, id: string, read: boolean) => change(ctx, id, 'read_at = ?', [read ? ctx.now.toISOString() : null]);
export const snooze = (ctx: NotifyContext, id: string, minutes: number) => change(ctx, id, 'snoozed_until = ?', [new Date(ctx.now.getTime() + minutes * 60_000).toISOString()]);
export const dismiss = (ctx: NotifyContext, id: string) => change(ctx, id, 'dismissed_at = COALESCE(dismissed_at, ?)', [ctx.now.toISOString()]);

export { NOTIFICATION_PRIORITIES };
