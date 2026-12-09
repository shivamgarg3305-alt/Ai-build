// Notification intelligence (F8): the foundation. In-app only; no push service, no e-mail, nothing leaves the server.
//
//   signals       server code raises a SIGNAL (what happened), never a priority. The rules below turn each signal into a
//                 category, a priority and a plain-language REASON for that priority, so a notification can always say
//                 why it matters. Clients cannot create notifications (there is no route for it), and imported or other
//                 untrusted text never appears in one: bodies carry counts and provider labels only.
//   restraint     signals exist only for things the owner did not just do and would want to know: a connection that
//                 stopped working, or content that was quarantined. There are no reminders, streaks, nudges or
//                 engagement prompts, and nothing about the owner's productivity.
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

function localMinutes(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return get('hour') * 60 + get('minute');
}

/** When the quiet window that contains `now` ends, or null when `now` is outside quiet hours (or there are none). */
export function quietUntil(now: Date, quiet: NotificationPreferences['quietHours']): Date | null {
  if (!quiet) return null;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return null;
  const m = localMinutes(now, quiet.timeZone);
  const inside = start < end ? m >= start && m < end : m >= start || m < end;
  if (!inside) return null;
  const minutesLeft = (end - m + 1440) % 1440;
  const startOfMinute = now.getTime() - (now.getUTCSeconds() * 1000 + now.getUTCMilliseconds());
  return new Date(startOfMinute + minutesLeft * 60_000);
}

// ---- preferences ------------------------------------------------------------------------------------------------

export async function getPreferences(db: Database, userId: string): Promise<{ preferences: NotificationPreferences; version: number }> {
  const row = await (await readerFor(db, userId)).openOne('notification_preferences', await db.first<{ preferences: string; version: number }>('SELECT preferences, version FROM notification_preferences WHERE user_id = ?', [userId]), { id: () => userId });
  if (!row) return { preferences: DEFAULT_PREFERENCES, version: 0 };
  const parsed = notificationPreferencesSchema.safeParse(JSON.parse(row.preferences));
  // A stored value that no longer validates falls back to the defaults (everything shown) rather than hiding things.
  return { preferences: parsed.success ? parsed.data : DEFAULT_PREFERENCES, version: row.version };
}

export async function setPreferences(db: Database, auditKeys: readonly SessionKey[], userId: string, preferences: NotificationPreferences, now: Date): Promise<{ preferences: NotificationPreferences; version: number }> {
  if (preferences.quietHours && !isValidTimeZone(preferences.quietHours.timeZone)) {
    throw AppError.validation([{ path: 'quietHours.timeZone', message: 'Unknown time zone.' }]);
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
        metadata: { quietHours: preferences.quietHours !== null, hiddenCategories: NOTIFICATION_CATEGORIES.filter((c) => !preferences.categories[c].enabled) },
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
  const all = rows.map((r) => toInfo(r, ctx.now));
  const inbox = all.filter((n) => n.visible).sort((a, b) => RANK[b.priority] - RANK[a.priority] || b.createdAt.localeCompare(a.createdAt));
  return { notifications: view === 'inbox' ? inbox : all, unread: inbox.filter((n) => !n.read).length };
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
