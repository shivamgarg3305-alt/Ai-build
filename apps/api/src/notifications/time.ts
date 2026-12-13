// R6: local dates and times in an IANA time zone, correct across daylight-saving changes. Used by the proactive rules,
// owner reminders and quiet hours. No library: Intl only.

/** Local date and HH:MM of an instant in a time zone. */
export function localParts(instant: Date, timeZone: string): { date: string; time: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(instant).map((x) => [x.type, x.value]),
  );
  return { date: `${p['year']}-${p['month']}-${p['day']}`, time: `${p['hour']}:${p['minute']}` };
}
/**
 * The first instant at which the local clock in a zone reads this date and time or later. A time that happens twice
 * (clocks going back) is its first occurrence; a time skipped (clocks going forward) is the moment of the skip.
 */
export function zonedInstant(date: string, time: string, timeZone: string): number {
  const due = `${date} ${time}`;
  const naive = Date.parse(`${date}T${time}:00.000Z`);
  const minute = (instant: number) => Math.floor(instant / 60_000) * 60_000;
  const reads = (instant: number) => {
    const p = localParts(new Date(instant), timeZone);
    return `${p.date} ${p.time}`;
  };
  const offset = (instant: number) => Date.parse(reads(instant).replace(' ', 'T') + ':00.000Z') - minute(instant);
  // The offsets in force half a day before and after: at most one change of offset lies between them.
  const candidates = [naive - offset(naive - 12 * 3_600_000), naive - offset(naive + 12 * 3_600_000)];
  const exact = candidates.filter((c) => reads(c) === due);
  if (exact.length > 0) return Math.min(...exact);
  // Skipped by a change: the first minute whose local reading is at or after it (local time only grows here).
  let lo = Math.min(...candidates);
  let hi = Math.max(...candidates);
  if (reads(hi) < due) return hi; // not expected; never earlier than the naive mapping
  while (hi - lo > 60_000) {
    const mid = minute(lo + (hi - lo) / 2);
    if (reads(mid) >= due) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** The next calendar day of YYYY-MM-DD. */
export const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
