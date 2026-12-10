import { useEffect, useState } from 'react';
import type { Briefing, BriefingItem } from '@assistant/shared';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import { ApiError, fetchBriefing } from '../lib/api';

const SECTION: Record<BriefingItem['section'], string> = { imported: 'Imported', tasks: 'Task sandbox', life: 'Life record', memory: 'Memory' };
const timeText = (t: BriefingItem['time']) => (t.kind === 'all_day' ? 'All day' : t.kind === 'local_time' ? `${t.local} (as entered)` : t.local);
const stamp = (iso: string) => new Date(iso).toLocaleString();
/** The browser's IANA time zone (falls back to UTC). */
const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

/**
 * F8 (docs/BRIEFING.md): the daily briefing. Only what is stored in EVIE, each item with its source and times; every
 * source that could not contribute is named with the reason. Nothing is generated or guessed.
 */
export function TodayPage() {
  const [date, setDate] = useState<string>('');
  const [briefing, setBriefing] = useState<Briefing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    fetchBriefing(date || undefined, browserZone(), controller.signal)
      .then((b) => !controller.signal.aborted && setBriefing(b))
      .catch((e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [date, attempt]);

  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Today</h1>
      </header>
      <div className="panel">
        <div className="field">
          <label htmlFor="briefing-date">Day</label>
          <input id="briefing-date" type="date" value={date || briefing?.date || ''} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      {error ? (
        <div className="panel"><StatePanel tone="danger" role="alert" title="Can't load the briefing" description={error} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} /></div>
      ) : !briefing ? (
        <LoadingPanel label="Loading the briefing" />
      ) : (
        <>
          <div className="panel" role="region" aria-label="Daily briefing">
            <p className="hint">{briefing.notice} Times are in {briefing.timeZone}.</p>
            {briefing.items.length === 0 ? (
              <p>Nothing is recorded for {briefing.date} in the sources EVIE can use.</p>
            ) : (
              <ol className="session-list" aria-label="Items">
                {briefing.items.map((i) => (
                  <li key={i.key} className="session-item">
                    <div>
                      <span className="session-tag">{timeText(i.time)}</span> <strong>{i.title}</strong>
                      <p className="session-meta">
                        {SECTION[i.section]} · {i.source.label}
                        {i.source.retrievedAt ? ` · retrieved ${stamp(i.source.retrievedAt)}` : ''}
                        {i.source.recordedAt ? ` · recorded ${stamp(i.source.recordedAt)}` : ''}
                      </p>
                      {i.caution ? <p className="notice">{i.caution}</p> : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {briefing.leftOut.excluded + briefing.leftOut.quarantined + briefing.leftOut.unreadableDate > 0 ? (
              <p className="hint">
                Not shown: {briefing.leftOut.excluded} excluded by you, {briefing.leftOut.quarantined} quarantined (they contained instructions), {briefing.leftOut.unreadableDate} with an unreadable date.
              </p>
            ) : null}
            {briefing.waiting.approvals + briefing.waiting.unreadNotifications > 0 ? (
              <p className="hint">Waiting: {briefing.waiting.approvals} action{briefing.waiting.approvals === 1 ? '' : 's'} for your approval, {briefing.waiting.unreadNotifications} unread notification{briefing.waiting.unreadNotifications === 1 ? '' : 's'}.</p>
            ) : null}
          </div>
          <h2 className="section-title section-gap">Sources</h2>
          <div className="panel">
            {briefing.unavailable.length > 0 ? (
              <ul className="session-list" aria-label="Not available">
                {briefing.unavailable.map((u) => (
                  <li key={u.label} className="notice">{u.label}: not in this briefing. {u.reason}</li>
                ))}
              </ul>
            ) : (
              <p className="hint">Every connected source is included.</p>
            )}
            <ul className="session-list" aria-label="Sources used">
              {briefing.sources.filter((s) => s.included).map((s) => (
                <li key={s.id} className="session-item">{s.label}: {s.status}{s.lastImportAt ? `, last imported ${stamp(s.lastImportAt)}` : ''}{s.reason ? `. ${s.reason}` : ''}</li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}
