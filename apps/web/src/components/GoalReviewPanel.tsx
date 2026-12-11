// Principle 16: daily, monthly and lifelong goal reviews, on the Life page's Goals view. Built from what the owner
// recorded; nothing is judged, estimated or created. Recording a review adds one; earlier reviews are kept.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { GoalReview, GoalReviewKind, RecordedGoalReview } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, deleteGoalReview, fetchGoalReview, fetchGoalReviews, recordGoalReview } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const GROUPS: { key: keyof GoalReview['groups']; label: string }[] = [
  { key: 'completed', label: 'Completed' },
  { key: 'ongoing', label: 'Ongoing' },
  { key: 'notCompletedInPeriod', label: 'Not completed in its period' },
  { key: 'paused', label: 'Paused' },
  { key: 'cancelled', label: 'Cancelled' },
];
const KINDS: { id: GoalReviewKind; label: string }[] = [
  { id: 'daily', label: 'Daily review' },
  { id: 'monthly', label: 'Monthly review' },
  { id: 'lifelong', label: 'Lifelong review' },
];
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
/** Today's date in the browser's time zone, as YYYY-MM-DD. */
const todayIn = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const defaultPeriod = (kind: GoalReviewKind, timeZone: string) => (kind === 'daily' ? todayIn(timeZone) : kind === 'monthly' ? todayIn(timeZone).slice(0, 7) : 'lifelong');
const message = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

export function GoalReviewPanel() {
  const [kind, setKind] = useState<GoalReviewKind>('daily');
  const [period, setPeriod] = useState(() => defaultPeriod('daily', browserZone()));
  const [review, setReview] = useState<GoalReview | null>(null);
  const [history, setHistory] = useState<RecordedGoalReview[]>([]);
  const [observations, setObservations] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const flow = useSensitiveAction();
  const timeZone = browserZone();

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setReview(null);
    Promise.all([fetchGoalReview(kind, period || undefined, timeZone, controller.signal), fetchGoalReviews(kind, controller.signal)]).then(
      ([r, h]) => {
        if (controller.signal.aborted) return;
        setReview(r);
        setHistory(h);
      },
      (e: unknown) => !controller.signal.aborted && setError(message(e)),
    );
    return () => controller.abort();
  }, [kind, period, timeZone, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const record = async (e: FormEvent) => {
    e.preventDefault();
    if (!review) return;
    try {
      await recordGoalReview({ kind, period: review.period, timeZone, ...(observations.trim() ? { observations: observations.trim() } : {}) });
      setObservations('');
      setStatus('Review recorded. Earlier reviews are kept.');
      reload();
    } catch (err) {
      setStatus(message(err));
    }
  };

  return (
    <section className="panel" aria-label="Goal reviews">
      <h2 className="section-title">Reviews</h2>
      <div className="life-views" role="group" aria-label="Review period">
        {KINDS.map((k) => (
          <button key={k.id} type="button" className="btn" aria-pressed={kind === k.id} onClick={() => { setKind(k.id); setPeriod(defaultPeriod(k.id, timeZone)); }}>{k.label}</button>
        ))}
      </div>
      {kind !== 'lifelong' ? (
        <>
          <div className="field">
            <label htmlFor="goal-review-period">{kind === 'daily' ? 'Day' : 'Month'}</label>
            <input id="goal-review-period" type={kind === 'daily' ? 'date' : 'month'} value={period} onChange={(e) => setPeriod(e.target.value)} />
          </div>
        </>
      ) : null}
      {error ? (
        <StatePanel tone="danger" role="alert" title="Can't load the review" description={error} action={<button type="button" className="btn" onClick={reload}>Try again</button>} />
      ) : !review ? (
        <LoadingPanel label="Loading the review" />
      ) : (
        <>
          <p className="hint">{review.notice} Time zone: {review.timeZone}; today there is {review.today}.</p>
          {GROUPS.map((g) => (
            <div key={g.key}>
              <h3 className="section-title">{g.label} ({review.groups[g.key].length})</h3>
              {review.groups[g.key].length === 0 ? null : (
                <ul className="session-list" aria-label={g.label}>
                  {review.groups[g.key].map((goal) => (
                    <li key={goal.id} className="session-meta">
                      <strong>{goal.title}</strong> · {goal.horizon}{goal.period ? ` · ${goal.period}` : ''} · {goal.progress !== null ? `${goal.progress}% (your report)` : 'progress not reported'}
                      {goal.updates.length > 0 ? (
                        <ol>
                          {goal.updates.map((u) => (
                            <li key={u.version}>{u.localDate}: {u.change === 'state' ? `state ${u.state}` : `progress ${u.progress ?? '?'}%`}{u.note ? ` (${u.note})` : ''}</li>
                          ))}
                        </ol>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          <form onSubmit={(e) => void record(e)} aria-label="Record this review">
            <div className="field">
              <label htmlFor="goal-review-observations">Your observations (optional)</label>
              <textarea id="goal-review-observations" maxLength={4000} value={observations} onChange={(e) => setObservations(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-primary">Record review</button>
          </form>
        </>
      )}
      {status ? <p role="status">{status}</p> : null}
      <ReauthForm flow={flow} id="goal-review-reauth-password" />
      <h3 className="section-title">Earlier reviews ({history.length})</h3>
      {history.length === 0 ? <p className="session-meta">No {kind} review recorded yet.</p> : (
        <ul className="session-list" aria-label="Earlier reviews">
          {history.map((h) => (
            <li key={h.id} className="session-item">
              <div>
                <p className="session-meta">
                  <strong>{h.period}</strong> · recorded {h.recordedAt.slice(0, 16).replace('T', ' ')} UTC · completed {h.snapshot.completed.length}, ongoing {h.snapshot.ongoing.length}, not completed in period {h.snapshot.notCompletedInPeriod.length}, paused {h.snapshot.paused.length}, cancelled {h.snapshot.cancelled.length}
                </p>
                {h.observations ? <p>{h.observations}</p> : null}
                <button type="button" className="btn" disabled={flow.busy} onClick={() => void flow.start('erase this review', async () => { await deleteGoalReview(h.id); reload(); })}>Erase this review</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
