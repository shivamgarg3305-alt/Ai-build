// R6 (docs/NOTIFICATIONS.md, "Owner reminders"): reminders the owner writes, at a date and time they choose.
//
//   content      the owner's own words and the date, time and time zone they set. EVIE writes no reminder, changes no
//                date and never suggests one: every reminder comes from this API, called by the owner's session.
//   history      every change (created, edited, completed, cancelled) is a new version holding the full state, the text
//                encrypted like every other personal field (owner_reminder_versions, migration 0034). Nothing is
//                overwritten or deleted; completed and cancelled are final.
//   concurrency  each change names the version the owner saw; a change made meanwhile (another device) is refused (409),
//                never silently overwritten. The version row, the new state and the audit entry are one batch.
//   schedule     a date and a local time in an IANA time zone. A time already passed there is refused when it is set,
//                so a late notification always means EVIE did not check at the time, never a reminder set in the past.
//                A local time skipped by a daylight-saving change is reached at the first local time after it; a time
//                repeated by one is notified the first time only (the ledger).
//   delivery     by the proactive engine (proactive.ts): once per date-time-zone (reminder_deliveries ledger), through
//                notify() (quiet hours, the life category's preference, history). The notification holds the reminder's
//                id, date and time only; its text is read live from the encrypted history when notifications are listed.
//   audit        ids, versions and which fields changed; never the text.
import type { Reminder, ReminderStatus } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';
import { localParts, ownerTimeZone, reminderOccurrenceKey } from './proactive';
import { isValidTimeZone } from './service';

export interface ReminderContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
}

interface MainRow {
  id: string;
  version: number;
  status: ReminderStatus;
  due_date: string;
  due_time: string;
  time_zone: string;
  created_at: string;
  updated_at: string;
}
interface VersionRow {
  id: string;
  reminder_id: string;
  version: number;
  change: 'created' | 'edited' | 'completed' | 'cancelled';
  status: ReminderStatus;
  text: string | null;
  text_ct: string | null;
  due_date: string;
  due_time: string;
  time_zone: string;
  created_at: string;
}
const MAIN_COLUMNS = 'id, version, status, due_date, due_time, time_zone, created_at, updated_at';
const VERSION_COLUMNS = 'id, reminder_id, version, change, status, text, text_ct, due_date, due_time, time_zone, created_at';

const realDate = (date: string) => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/** Refuses an impossible date, an unknown zone, or a moment already passed in that zone (the current minute is fine). */
function checkSchedule(date: string, time: string, timeZone: string, now: Date): void {
  if (!realDate(date)) throw AppError.validation([{ path: 'date', message: 'Not a real date.' }]);
  if (!isValidTimeZone(timeZone)) throw AppError.validation([{ path: 'timeZone', message: 'Unknown time zone.' }]);
  const local = localParts(now, timeZone);
  if (`${date} ${time}` < `${local.date} ${local.time}`) {
    throw AppError.validation([{ path: 'date', message: `That time has already passed in ${timeZone} (it is ${local.date} ${local.time} there).` }]);
  }
}

async function audited(ctx: ReminderContext, id: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<boolean> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert({ userId: ctx.userId, event, entityType: 'reminder', entityId: id, metadata }, ctx.now, {
      condition: { sql: 'EXISTS (SELECT 1 FROM owner_reminders WHERE id = ? AND last_claim = ?)', params: [id, claim] },
    });
    return { statements: [...build(claim), audit.statement], result: audit.id };
  });
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

function versionInsert(v: { id: string; reminderId: string; userId: string; version: number; change: VersionRow['change']; status: ReminderStatus; stored: string | null; ct: string | null; date: string; time: string; timeZone: string; at: string }, guard: { expectedVersion: number } | null): SqlStatement {
  const values = [v.id, v.reminderId, v.userId, v.version, v.change, v.status, v.stored, v.ct, v.date, v.time, v.timeZone, v.at];
  const columns = '(id, reminder_id, user_id, version, change, status, text, text_ct, due_date, due_time, time_zone, created_at)';
  return guard
    ? {
        sql: `INSERT INTO owner_reminder_versions ${columns} SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM owner_reminders WHERE id = ? AND user_id = ? AND version = ? AND status = 'scheduled')`,
        params: [...values, v.reminderId, v.userId, guard.expectedVersion],
      }
    : { sql: `INSERT INTO owner_reminder_versions ${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, params: values };
}

/** Records a new reminder: the owner's text at a date and local time (in their time zone unless another is given). */
export async function createReminder(ctx: ReminderContext, input: { text: string; date: string; time: string; timeZone?: string | undefined }): Promise<Reminder> {
  const text = input.text.trim();
  const timeZone = input.timeZone ?? (await ownerTimeZone(ctx.db, ctx.userId));
  checkSchedule(input.date, input.time, timeZone, ctx.now);
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const ct = await sealer.seal('owner_reminder_versions', 'text', { rowId: versionId }, text);
  const ok = await audited(ctx, id, 'reminder.created', { version: 1 }, (claim) => [
    {
      sql: "INSERT INTO owner_reminders (id, user_id, version, status, due_date, due_time, time_zone, last_claim, created_at, updated_at) VALUES (?, ?, 1, 'scheduled', ?, ?, ?, ?, ?, ?)",
      params: [id, ctx.userId, input.date, input.time, timeZone, claim, ts, ts],
    },
    versionInsert({ id: versionId, reminderId: id, userId: ctx.userId, version: 1, change: 'created', status: 'scheduled', stored: sealer.stored(text), ct, date: input.date, time: input.time, timeZone, at: ts }, null),
  ]);
  if (!ok) throw new AppError(409, 'reminder_changed', 'The reminder could not be recorded. Try again.');
  return (await getReminder(ctx, id))!;
}

type Change = { kind: 'edit'; text?: string | undefined; date?: string | undefined; time?: string | undefined; timeZone?: string | undefined } | { kind: 'complete' } | { kind: 'cancel' };

/** Edits, completes or cancels a scheduled reminder: a new version, never an overwrite. */
export async function changeReminder(ctx: ReminderContext, id: string, expectedVersion: number, change: Change): Promise<Reminder> {
  const current = await getReminder(ctx, id);
  if (!current) throw AppError.notFound('Reminder not found.');
  if (current.status !== 'scheduled') throw new AppError(409, 'reminder_final', `This reminder is ${current.status}; it can no longer change. Its history is kept.`);
  if (current.version !== expectedVersion) throw new AppError(409, 'reminder_changed', 'This reminder was changed elsewhere. Reload it and try again.');
  const next = { text: current.text, date: current.date, time: current.time, timeZone: current.timeZone, status: 'scheduled' as ReminderStatus };
  let event: string;
  let metadata: Record<string, unknown>;
  let versionChange: VersionRow['change'];
  if (change.kind === 'edit') {
    if (change.text !== undefined) next.text = change.text.trim();
    if (change.date !== undefined) next.date = change.date;
    if (change.time !== undefined) next.time = change.time;
    if (change.timeZone !== undefined) next.timeZone = change.timeZone;
    const scheduleChanged = next.date !== current.date || next.time !== current.time || next.timeZone !== current.timeZone;
    const textChanged = next.text !== current.text;
    if (!scheduleChanged && !textChanged) return current; // nothing changed: no new version
    if (scheduleChanged) checkSchedule(next.date, next.time, next.timeZone, ctx.now);
    event = 'reminder.edited';
    metadata = { version: current.version + 1, textChanged, scheduleChanged };
    versionChange = 'edited';
  } else {
    next.status = change.kind === 'complete' ? 'completed' : 'cancelled';
    event = change.kind === 'complete' ? 'reminder.completed' : 'reminder.cancelled';
    metadata = { version: current.version + 1 };
    versionChange = next.status as 'completed' | 'cancelled';
  }
  const versionId = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const ct = await sealer.seal('owner_reminder_versions', 'text', { rowId: versionId }, next.text);
  const ok = await audited(ctx, id, event, metadata, (claim) => [
    versionInsert(
      { id: versionId, reminderId: id, userId: ctx.userId, version: current.version + 1, change: versionChange, status: next.status, stored: sealer.stored(next.text), ct, date: next.date, time: next.time, timeZone: next.timeZone, at: ts },
      { expectedVersion },
    ),
    {
      sql: "UPDATE owner_reminders SET version = ?, status = ?, due_date = ?, due_time = ?, time_zone = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ? AND status = 'scheduled'",
      params: [current.version + 1, next.status, next.date, next.time, next.timeZone, claim, ts, id, ctx.userId, expectedVersion],
    },
  ]);
  if (!ok) throw new AppError(409, 'reminder_changed', 'This reminder was changed elsewhere. Reload it and try again.');
  return (await getReminder(ctx, id))!;
}

interface DeliveryRow {
  reminder_id: string;
  occurrence_key: string;
  outcome: 'claimed' | 'notified' | 'failed' | 'stale';
  notification_id: string | null;
  late: number;
  updated_at: string;
}

async function build(ctx: Pick<ReminderContext, 'db' | 'userId' | 'now'>, mains: MainRow[]): Promise<Reminder[]> {
  if (mains.length === 0) return [];
  const ids = mains.map((m) => m.id);
  const marks = ids.map(() => '?').join(', ');
  const versions = await (await readerFor(ctx.db, ctx.userId)).open(
    'owner_reminder_versions',
    await ctx.db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM owner_reminder_versions WHERE user_id = ? AND reminder_id IN (${marks}) ORDER BY reminder_id, version`, [ctx.userId, ...ids]),
  );
  const deliveries = await ctx.db.all<DeliveryRow>(`SELECT reminder_id, occurrence_key, outcome, notification_id, late, updated_at FROM reminder_deliveries WHERE user_id = ? AND reminder_id IN (${marks})`, [ctx.userId, ...ids]);
  const byKey = new Map(deliveries.map((d) => [d.occurrence_key, d]));
  return mains.map((m) => {
    const history = versions.filter((v) => v.reminder_id === m.id);
    const latest = history.find((v) => v.version === m.version);
    const d = byKey.get(reminderOccurrenceKey(m));
    let local: { date: string; time: string } | null = null;
    try {
      local = localParts(ctx.now, m.time_zone);
    } catch {
      local = null;
    }
    const reached = local !== null && `${local.date} ${local.time}` >= `${m.due_date} ${m.due_time}`;
    const delivery: Reminder['delivery'] =
      d?.outcome === 'notified' ? { state: 'sent', at: d.updated_at, late: d.late === 1, notificationId: d.notification_id }
      : d?.outcome === 'stale' ? { state: 'missed', at: d.updated_at, late: true, notificationId: null }
      : m.status !== 'scheduled' ? { state: 'not_sent', at: null, late: false, notificationId: null }
      : { state: reached ? 'due' : 'waiting', at: null, late: false, notificationId: null };
    return {
      id: m.id,
      version: m.version,
      status: m.status,
      text: latest?.text ?? '',
      date: m.due_date,
      time: m.due_time,
      timeZone: m.time_zone,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
      delivery,
      history: history.map((v) => ({ version: v.version, change: v.change, status: v.status, text: v.text ?? '', date: v.due_date, time: v.due_time, timeZone: v.time_zone, at: v.created_at })),
    };
  });
}

export async function getReminder(ctx: Pick<ReminderContext, 'db' | 'userId' | 'now'>, id: string): Promise<Reminder | null> {
  const row = await ctx.db.first<MainRow>(`SELECT ${MAIN_COLUMNS} FROM owner_reminders WHERE id = ? AND user_id = ?`, [id, ctx.userId]);
  return row ? ((await build(ctx, [row]))[0] ?? null) : null;
}

/** Scheduled first (soonest first), then completed and cancelled (most recently changed first). */
export async function listReminders(ctx: Pick<ReminderContext, 'db' | 'userId' | 'now'>, filter: { status?: ReminderStatus | undefined } = {}): Promise<Reminder[]> {
  const rows = await ctx.db.all<MainRow>(
    `SELECT ${MAIN_COLUMNS} FROM owner_reminders WHERE user_id = ?${filter.status ? ' AND status = ?' : ''}
     ORDER BY status = 'scheduled' DESC, CASE WHEN status = 'scheduled' THEN due_date || ' ' || due_time END ASC, updated_at DESC, rowid DESC LIMIT 500`,
    filter.status ? [ctx.userId, filter.status] : [ctx.userId],
  );
  return build(ctx, rows);
}
