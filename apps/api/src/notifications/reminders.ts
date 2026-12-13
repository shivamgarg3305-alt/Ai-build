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
//   erasure      (migration 0035) the owner can erase a reminder for good: password within 10 minutes, journaled like
//                every other deletion (kind 'reminder'), one batch: the reminder becomes a tombstone (id, version,
//                schedule, erased_at) and EVERY version's text and encrypted copy are cleared. A deleted reminder is
//                never listed, sent, exported or changed again; a restore re-applies the erasure from the journal.
//   archive      every live reminder with all its versions is in the whole-archive export (ARCHIVE.md); an import
//                replays it through the same database rules, sealing the text under the new host's keys.
import type { ArchivedReminder, Reminder, ReminderStatus } from '@assistant/shared';
import { journaledDeletion } from '../journal/deletion-journal';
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
  status: ReminderStatus | 'deleted';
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
  outcome: 'claimed' | 'notified' | 'failed' | 'stale' | 'previous_host';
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
      d?.outcome === 'notified' || d?.outcome === 'previous_host' ? { state: 'sent', at: d.updated_at, late: d.late === 1, notificationId: d.notification_id }
      : d?.outcome === 'stale' ? { state: 'missed', at: d.updated_at, late: true, notificationId: null }
      : m.status !== 'scheduled' ? { state: 'not_sent', at: null, late: false, notificationId: null }
      : { state: reached ? 'due' : 'waiting', at: null, late: false, notificationId: null };
    return {
      id: m.id,
      version: m.version,
      status: m.status as ReminderStatus, // deleted reminders are never built (see the queries below)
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
  const row = await ctx.db.first<MainRow>(`SELECT ${MAIN_COLUMNS} FROM owner_reminders WHERE id = ? AND user_id = ? AND status <> 'deleted'`, [id, ctx.userId]);
  return row ? ((await build(ctx, [row]))[0] ?? null) : null;
}

/** Scheduled first (soonest first), then completed and cancelled (most recently changed first). */
export async function listReminders(ctx: Pick<ReminderContext, 'db' | 'userId' | 'now'>, filter: { status?: ReminderStatus | undefined } = {}): Promise<Reminder[]> {
  const rows = await ctx.db.all<MainRow>(
    `SELECT ${MAIN_COLUMNS} FROM owner_reminders WHERE user_id = ? AND status <> 'deleted'${filter.status ? ' AND status = ?' : ''}
     ORDER BY status = 'scheduled' DESC, CASE WHEN status = 'scheduled' THEN due_date || ' ' || due_time END ASC, updated_at DESC, rowid DESC LIMIT 500`,
    filter.status ? [ctx.userId, filter.status] : [ctx.userId],
  );
  return build(ctx, rows);
}

// ---- erasure (journaled) -----------------------------------------------------------------------------------------------

/**
 * Erases a reminder for good: the reminder becomes a tombstone and every recorded version loses its text and encrypted
 * copy, in one audited batch under the deletion journal's write-ahead order (refused while the journal is unavailable).
 * false when there is nothing to erase (unknown, another owner's, or already erased).
 */
export async function deleteReminder(ctx: ReminderContext, id: string): Promise<boolean> {
  const row = await ctx.db.first<{ status: string; version: number }>('SELECT status, version FROM owner_reminders WHERE id = ? AND user_id = ?', [id, ctx.userId]);
  if (!row || row.status === 'deleted') return false;
  await journaledDeletion(ctx.db, { kind: 'reminder', recordId: id, ownerId: ctx.userId }, ctx.now, async () => {
    const ts = ctx.now.toISOString();
    const ok = await audited(ctx, id, 'reminder.deleted', { from: row.status, versionsErased: row.version }, (claim) => [
      {
        sql: "UPDATE owner_reminders SET status = 'deleted', erased_at = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = ? AND version = ?",
        params: [ts, claim, ts, id, ctx.userId, row.status, row.version],
      },
      // Only when the reminder above was erased by THIS batch (otherwise nothing changes and the change is refused).
      {
        sql: "UPDATE owner_reminder_versions SET text = NULL, text_ct = NULL, erased_at = ? WHERE reminder_id = ? AND user_id = ? AND erased_at IS NULL AND EXISTS (SELECT 1 FROM owner_reminders WHERE id = ? AND last_claim = ? AND status = 'deleted')",
        params: [ts, id, ctx.userId, id, claim],
      },
    ]);
    if (!ok) throw new AppError(409, 'reminder_changed', 'This reminder was changed elsewhere. Reload it and try again.');
    return true;
  });
  return true;
}

// ---- archive (R4 format, additive) ---------------------------------------------------------------------------------------

/** Every live reminder with all its versions (decrypted, as every owner view), oldest first. Erased ones never. */
export async function exportReminders(ctx: Pick<ReminderContext, 'db' | 'userId'>): Promise<ArchivedReminder[]> {
  const mains = await ctx.db.all<MainRow>(`SELECT ${MAIN_COLUMNS} FROM owner_reminders WHERE user_id = ? AND status <> 'deleted' ORDER BY created_at, rowid`, [ctx.userId]);
  if (mains.length === 0) return [];
  const versions = await (await readerFor(ctx.db, ctx.userId)).open(
    'owner_reminder_versions',
    await ctx.db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM owner_reminder_versions WHERE user_id = ? AND erased_at IS NULL ORDER BY reminder_id, version`, [ctx.userId]),
  );
  const deliveries = await ctx.db.all<DeliveryRow>("SELECT reminder_id, occurrence_key, outcome, notification_id, late, updated_at FROM reminder_deliveries WHERE user_id = ? AND outcome IN ('notified', 'stale', 'previous_host')", [ctx.userId]);
  const byKey = new Map(deliveries.map((d) => [d.occurrence_key, d]));
  return mains.map((m) => {
    const d = byKey.get(reminderOccurrenceKey(m));
    return {
      id: m.id,
      source: 'owner' as const,
      status: m.status as ReminderStatus,
      date: m.due_date,
      time: m.due_time,
      timeZone: m.time_zone,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
      versions: versions
        .filter((v) => v.reminder_id === m.id)
        .map((v) => ({ version: v.version, change: v.change, status: v.status, text: v.text ?? '', date: v.due_date, time: v.due_time, timeZone: v.time_zone, recordedAt: v.created_at })),
      delivery: d ? { outcome: d.outcome === 'stale' ? ('missed' as const) : ('sent' as const), at: d.updated_at, late: d.late === 1 } : null,
    };
  });
}

export class ReminderArchiveError extends Error {}

/** Checks an archived reminder against the rules the database itself enforces; throws ReminderArchiveError. */
export function checkArchivedReminder(r: ArchivedReminder): void {
  const bad = (why: string) => {
    throw new ReminderArchiveError(`reminder ${r.id}: ${why}`);
  };
  const versions = [...r.versions].sort((a, b) => a.version - b.version);
  if (!versions.every((v, i) => v.version === i + 1)) bad('versions');
  versions.forEach((v, i) => {
    if ((v.change === 'created') !== (i === 0)) bad('version kinds');
    if (v.change === 'created' || v.change === 'edited' ? v.status !== 'scheduled' : v.status !== v.change) bad('version states');
    if (v.status !== 'scheduled' && i !== versions.length - 1) bad('a change after completion or cancellation');
    if (!realDate(v.date) || !isValidTimeZone(v.timeZone) || v.text.trim().length === 0) bad('schedule or text');
    if (!Number.isFinite(Date.parse(v.recordedAt))) bad('time');
  });
  const last = versions[versions.length - 1]!;
  if (last.status !== r.status || last.date !== r.date || last.time !== r.time || last.timeZone !== r.timeZone) bad('current state');
  if (!Number.isFinite(Date.parse(r.createdAt)) || !Number.isFinite(Date.parse(r.updatedAt))) bad('times');
  if (r.delivery && !Number.isFinite(Date.parse(r.delivery.at))) bad('delivery');
}

/**
 * The statements that recreate archived reminders on a new host, through the same rules as the application: version 1
 * inserted, every later version recorded and then applied, the text sealed under THIS host's keys (plaintext-free once
 * encryption is committed). A current date and time already sent or missed on the old host is recorded as such
 * (previous_host / stale) so it is not sent again. Ids, versions, times and states are kept.
 */
export async function importReminderStatements(db: Database, userId: string, reminders: readonly ArchivedReminder[], now: Date): Promise<SqlStatement[]> {
  const ids = new Set<string>();
  for (const r of reminders) {
    if (ids.has(r.id)) throw new ReminderArchiveError(`reminder ${r.id}: duplicated`);
    ids.add(r.id);
    checkArchivedReminder(r);
  }
  const sealer = await sealerFor(db, userId);
  const out: SqlStatement[] = [];
  for (const r of reminders) {
    const versions = [...r.versions].sort((a, b) => a.version - b.version);
    for (const v of versions) {
      const versionId = crypto.randomUUID();
      const text = v.text.trim();
      const ct = await sealer.seal('owner_reminder_versions', 'text', { rowId: versionId }, text);
      const updatedAt = v.version === versions.length ? r.updatedAt : v.recordedAt;
      if (v.version === 1) {
        out.push({
          sql: "INSERT INTO owner_reminders (id, user_id, version, status, due_date, due_time, time_zone, last_claim, created_at, updated_at) VALUES (?, ?, 1, 'scheduled', ?, ?, ?, ?, ?, ?)",
          params: [r.id, userId, v.date, v.time, v.timeZone, crypto.randomUUID(), r.createdAt, versions.length === 1 ? r.updatedAt : v.recordedAt],
        });
        out.push(versionInsert({ id: versionId, reminderId: r.id, userId, version: 1, change: 'created', status: 'scheduled', stored: sealer.stored(text), ct, date: v.date, time: v.time, timeZone: v.timeZone, at: v.recordedAt }, null));
        continue;
      }
      out.push(versionInsert({ id: versionId, reminderId: r.id, userId, version: v.version, change: v.change, status: v.status, stored: sealer.stored(text), ct, date: v.date, time: v.time, timeZone: v.timeZone, at: v.recordedAt }, null));
      out.push({
        sql: "UPDATE owner_reminders SET version = ?, status = ?, due_date = ?, due_time = ?, time_zone = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ? AND status = 'scheduled'",
        params: [v.version, v.status, v.date, v.time, v.timeZone, crypto.randomUUID(), updatedAt, r.id, userId, v.version - 1],
      });
    }
    if (r.delivery) {
      const ts = now.toISOString();
      out.push({
        sql: 'INSERT INTO reminder_deliveries (id, user_id, reminder_id, occurrence_key, scheduled_for, outcome, late, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
        params: [crypto.randomUUID(), userId, r.id, reminderOccurrenceKey({ id: r.id, due_date: r.date, due_time: r.time, time_zone: r.timeZone }), `${r.date} ${r.time} ${r.timeZone}`,
          r.delivery.outcome === 'sent' ? 'previous_host' : 'stale', r.delivery.late ? 1 : 0, ts, r.delivery.at],
      });
    }
  }
  return out;
}

