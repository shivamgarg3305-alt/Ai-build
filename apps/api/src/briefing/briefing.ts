// F8 (EVIE Main Plan: "daily briefing that names disconnected services"; acceptance: "the briefing lists inaccessible
// sources"; docs/BRIEFING.md).
//
// A deterministic view of ONE local day, built only from records already stored in EVIE. No AI, no summarising, no
// inference: every item is a stored record shown with its source and its times, and every source that could not
// contribute is named with the reason. Nothing is ever invented: an item with no readable date is counted, never placed
// on a guessed day; a source that is not connected, not refreshed or not permitted says so.
//
// Imported records follow the integration rules exactly as the analysis route does (integrations/service.ts analyse):
// the integrations switch on AND the owner's 'analyse' grant on that scope; excluded and quarantined records are never
// shown (only counted); superseded and deleted records never appear. Items from an expired or rejected connection, or
// one not imported for 24 hours, carry a caution. Disconnecting revokes every grant, so a disconnected source is never
// included.
import { BRIEFING_NOTICE, INTEGRATION_CATALOGUE, integrationResource, type Briefing, type BriefingItem } from '@assistant/shared';
import { findEnabledPermission } from '../control/permissions';
import { readerFor } from '../crypto/encrypted-read';
import type { Database } from '../db/types';
import type { EmergencySwitchName } from '../env';
import { AppError } from '../errors';
import { statesOf, versionsOf } from '../life/graph';
import { getPreferences, isValidTimeZone } from '../notifications/service';
import { isActive } from '../security/switches';

export interface BriefingContext {
  db: Database;
  userId: string;
  now: Date;
  forcedOff: readonly EmergencySwitchName[];
}

const STALE_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The local calendar date and HH:MM of an instant in a time zone. */
function localParts(instant: Date, timeZone: string): { date: string; time: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(instant)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p['year']}-${p['month']}-${p['day']}`, time: `${p['hour']}:${p['minute']}` };
}

/** A real calendar date (rejects 2026-02-30). */
const realDate = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/**
 * How a stored timestamp places on `date` in `timeZone`: 'unreadable' when it cannot be read (never guessed), null when
 * it is another day. A bare date is an all-day item on that date (no conversion).
 */
export function placeOn(value: string | null, date: string, timeZone: string): BriefingItem['time'] | 'unreadable' | null {
  if (!value) return null;
  if (DATE.test(value)) return realDate(value) ? (value === date ? { kind: 'all_day' } : null) : 'unreadable';
  // Only full ISO 8601 instants with a zone are accepted ("2026-12-14T09:30:00Z", "...+05:30").
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return 'unreadable';
  const t = Date.parse(value);
  if (!Number.isFinite(t) || !realDate(value.slice(0, 10))) return 'unreadable';
  const local = localParts(new Date(t), timeZone);
  return local.date === date ? { kind: 'at', at: new Date(t).toISOString(), local: local.time } : null;
}

const sortKey = (i: BriefingItem) => (i.time.kind === 'all_day' ? '00:00' : i.time.local);

export async function buildBriefing(ctx: BriefingContext, options: { date?: string | undefined; timeZone?: string | undefined } = {}): Promise<Briefing> {
  const { db, userId, now } = ctx;
  // The owner's time zone: given, else the one in their notification preferences (quiet hours), else UTC.
  const stored = (await getPreferences(db, userId)).preferences.quietHours?.timeZone;
  const timeZone = options.timeZone ?? stored ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw AppError.validation([{ path: 'tz', message: 'An IANA time zone, for example Europe/London.' }]);
  const date = options.date ?? localParts(now, timeZone).date;
  if (!realDate(date)) throw AppError.validation([{ path: 'date', message: 'A date as YYYY-MM-DD.' }]);

  const reader = await readerFor(db, userId);
  const items: BriefingItem[] = [];
  const leftOut = { excluded: 0, quarantined: 0, unreadableDate: 0 };
  const sources: Briefing['sources'] = [];
  const unavailable: Briefing['unavailable'] = [];
  const switchOn = await isActive(db, ctx.forcedOff, 'integrations');

  // ---- imported records, per provider and scope ----
  for (const def of INTEGRATION_CATALOGUE) {
    const conn = await db.first<{ status: 'connected' | 'expired' | 'error'; last_import_at: string | null; failure_code: string | null; last_failure_at: string | null }>(
      "SELECT status, last_import_at, failure_code, last_failure_at FROM integration_connections WHERE user_id = ? AND provider = ? AND status <> 'disconnected' ORDER BY created_at DESC LIMIT 1",
      [userId, def.id],
    );
    const status = conn?.status ?? 'disconnected';
    for (const scope of def.scopes) {
      const id = `${def.id}.${scope.id}`;
      const label = `${def.label}: ${scope.label}`;
      const grant = await findEnabledPermission(db, userId, 'analyse', integrationResource(def.id, scope.id));
      let reason: string | null = null;
      let included = false;
      if (!switchOn) reason = 'Integrations are switched off (Settings → Security).';
      else if (status === 'disconnected') reason = 'Not connected.';
      else if (!grant) reason = 'EVIE is not allowed to analyse it (no "analyse" permission for this source).';
      else included = true;
      // A source that contributes, but not from a current, working connection: its items get a caution.
      let caution: string | null = null;
      if (included) {
        if (status === 'expired') caution = 'The connection has expired: this may be out of date.';
        else if (status === 'error') caution = 'The service rejected the connection: this may be out of date.';
        // R7: the provider could not be reached at the last attempt; what is shown is what was imported before.
        else if (conn?.failure_code && conn.last_failure_at) caution = `The service could not be reached at ${conn.last_failure_at.slice(0, 16).replace('T', ' ')} UTC: this may be out of date.`;
        else if (!conn?.last_import_at) caution = 'Nothing has been imported from this source yet.';
        else if (now.getTime() - Date.parse(conn.last_import_at) > STALE_MS) caution = `Not imported since ${conn.last_import_at.slice(0, 16).replace('T', ' ')} UTC: this may be out of date.`;
      }
      sources.push({ id, label, status, included, reason: reason ?? caution, lastImportAt: conn?.last_import_at ?? null });
      if (!included) {
        unavailable.push({ label, reason: reason! });
        continue;
      }
      // Current versions only: superseded and deleted never appear, so an updated item is shown once.
      const rows = await reader.open('integration_records', await db.all<{ id: string; title: string; occurred_at: string | null; retrieved_at: string; excluded: number; screening: string; external_id: string }>(
        "SELECT id, title, occurred_at, retrieved_at, excluded, screening, external_id FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND status = 'available' ORDER BY retrieved_at DESC, rowid DESC",
        [userId, def.id, scope.id],
      ));
      const seen = new Set<string>();
      for (const r of rows) {
        if (seen.has(r.external_id)) continue; // never the same provider item twice
        seen.add(r.external_id);
        const placed = placeOn(r.occurred_at, date, timeZone);
        if (placed === null) continue;
        if (r.excluded === 1) {
          if (placed !== 'unreadable') leftOut.excluded++;
          continue;
        }
        if (r.screening !== 'clean') {
          if (placed !== 'unreadable') leftOut.quarantined++;
          continue;
        }
        if (placed === 'unreadable') {
          leftOut.unreadableDate++;
          continue;
        }
        items.push({
          key: `imported:${r.id}`,
          section: 'imported',
          title: r.title,
          time: placed,
          source: { label: `Imported from ${def.label}, item ${r.external_id}`, retrievedAt: r.retrieved_at, recordedAt: null },
          caution,
        });
      }
    }
  }

  // ---- EVIE's own task sandbox (F9, synthetic, local): times as entered ----
  const tasks = await reader.open('operator_sandbox_items', await db.all<{ id: string; kind: string; title: string; date: string | null; time: string | null; created_at: string }>(
    "SELECT id, kind, title, date, time, created_at FROM operator_sandbox_items WHERE user_id = ? AND status = 'active' AND date = ? ORDER BY time, created_at",
    [userId, date],
  ));
  for (const t of tasks) {
    items.push({
      key: `tasks:${t.id}`,
      section: 'tasks',
      title: t.title,
      time: t.time ? { kind: 'local_time', local: t.time } : { kind: 'all_day' },
      source: { label: `EVIE task sandbox (${t.kind}, synthetic)`, retrievedAt: null, recordedAt: t.created_at },
      caution: null,
    });
  }

  // ---- life records dated today (the state's effective time, as the owner recorded it) ----
  const entities = await reader.open('life_entities', await db.all<{ id: string; type: string; title: string; status: string }>(
    "SELECT id, type, title, status FROM life_entities WHERE user_id = ? AND status IN ('active', 'outdated', 'disputed') ORDER BY created_at, rowid",
    [userId],
  ));
  for (const e of entities) {
    const states = statesOf(await versionsOf(db, userId, e.id)).filter((s) => !s.erased);
    for (const s of states) {
      const t = s.effectiveTime;
      // Only a precise day or instant places a record on a day; a month, year or approximate time never does.
      if (!t || !['day', 'instant'].includes(t.precision)) continue;
      const placed = placeOn(t.value, date, timeZone);
      if (placed === null) continue;
      if (placed === 'unreadable') {
        leftOut.unreadableDate++;
        continue;
      }
      items.push({
        key: `life:${e.id}:${s.version}`,
        section: 'life',
        title: s.title,
        time: placed,
        source: { label: `Life record (${e.type}${s.current ? '' : ', an earlier state'}${e.status !== 'active' ? `, marked ${e.status}` : ''})`, retrievedAt: null, recordedAt: s.recordedAt },
        caution: e.status === 'disputed' ? 'You marked this record disputed.' : null,
      });
    }
  }

  // ---- memories whose recorded event is on this day ----
  const memories = await reader.open('memories', await db.all<{ id: string; content: string; status: string; version: number; event_time: string; event_precision: string; recorded_at: string }>(
    `SELECT m.id, m.content, m.status, m.version, v.event_time, v.event_precision, v.recorded_at FROM memories m
     JOIN memory_versions v ON v.memory_id = m.id AND v.user_id = m.user_id AND v.version = m.version
     WHERE m.user_id = ? AND m.status IN ('active', 'disputed') AND m.excluded = 0 AND v.event_time IS NOT NULL AND v.event_precision IN ('day', 'instant')`,
    [userId],
  ));
  for (const m of memories) {
    const placed = placeOn(m.event_time, date, timeZone);
    if (placed === null) continue;
    if (placed === 'unreadable') {
      leftOut.unreadableDate++;
      continue;
    }
    items.push({
      key: `memory:${m.id}`,
      section: 'memory',
      title: m.content,
      time: placed,
      source: { label: 'Memory', retrievedAt: null, recordedAt: m.recorded_at },
      caution: m.status === 'disputed' ? 'You marked this memory disputed.' : null,
    });
  }

  items.sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.section.localeCompare(b.section) || a.key.localeCompare(b.key));

  const approvals = (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM action_requests WHERE user_id = ? AND status = 'awaiting_approval'", [userId]))?.n ?? 0;
  const unread = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL AND dismissed_at IS NULL', [userId]))?.n ?? 0;

  return { date, timeZone, generatedAt: now.toISOString(), notice: BRIEFING_NOTICE, items, sources, unavailable, leftOut, waiting: { approvals, unreadNotifications: unread } };
}
