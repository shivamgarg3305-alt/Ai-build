import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  GOAL_HORIZONS,
  GOAL_STATES,
  LIFE_ENTITY_TYPES,
  LIFE_RELATIONS,
  MILESTONE_STATES,
  TIME_PRECISIONS,
  type LifeDetails,
  type LifeEntityDetail,
  type LifeEntityInfo,
  type LifeEntityType,
  type LifeRelation,
  type LifeTime,
  type TimelineResponse,
} from '@assistant/shared';
import { EvolutionPanel } from '../components/EvolutionPanel';
import { GoalReviewPanel } from '../components/GoalReviewPanel';
import { ExportPanel } from '../components/ExportPanel';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import { useRefreshOnFocus } from '../hooks/useRefreshOnFocus';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import {
  ApiError,
  addLifeVersion,
  createLifeEntity,
  createLifeLink,
  deleteLifeEntity,
  deleteLifeLink,
  exportLife,
  exportLifePlaintext,
  fetchLifeEntities,
  fetchLifeEntity,
  fetchTimeline,
  setLifeExcluded, setLifeSharing,
  setLifeLinkStatus,
  setLifeStatus,
  type LifeChangeInput,
} from '../lib/api';

const TYPE_LABEL: Record<LifeEntityType, string> = {
  person: 'Person', place: 'Place', event: 'Event', experience: 'Experience', project: 'Project', goal: 'Goal',
  milestone: 'Milestone', decision: 'Decision', preference: 'Preference', belief: 'Belief',
};
const RELATION_LABEL: Record<LifeRelation, string> = {
  participated_in: 'participated in', happened_at: 'happened at', influenced: 'influenced', relates_to: 'relates to',
  changed: 'changed', documents: 'documents', part_of: 'is part of', before: 'happened before',
};
const CHANGE_LABEL: Record<string, string> = {
  created: 'recorded', corrected: 'corrected', evolved: 'changed', progress: 'progress', state: 'state change', outcome: 'outcome', memory: 'memory',
};
/** The life changes that apply to each type (a correction applies to every type). */
const CHANGES_FOR: Record<LifeEntityType, LifeChangeInput['change'][]> = {
  person: ['evolved'], place: ['evolved'], event: [], experience: ['evolved'], project: ['evolved', 'progress'],
  goal: ['evolved', 'progress', 'state'], milestone: ['evolved', 'state'], decision: ['outcome', 'state'], preference: ['evolved'], belief: ['evolved'],
};
/** Principle 16: daily, monthly and lifelong goals; short, medium and long keep their earlier wording. */
const horizonLabel = (h: string | undefined) => (h === 'daily' ? 'daily' : h === 'monthly' ? 'monthly' : h === 'lifelong' ? 'lifelong' : `${h ?? ''} term`);

const VIEWS = [
  { id: 'timeline', label: 'Timeline', types: [] as LifeEntityType[] },
  { id: 'goals', label: 'Goals', types: ['goal', 'milestone'] as LifeEntityType[] },
  { id: 'decisions', label: 'Decisions', types: ['decision'] as LifeEntityType[] },
  { id: 'preferences', label: 'Preferences and beliefs', types: ['preference', 'belief'] as LifeEntityType[] },
  // Principle 13: the same records (and preference memories) over time, read-only.
  { id: 'evolution', label: 'Preferences over time', types: ['preference', 'belief'] as LifeEntityType[] },
  { id: 'people', label: 'People, places and projects', types: ['person', 'place', 'project', 'event', 'experience'] as LifeEntityType[] },
] as const;
type View = (typeof VIEWS)[number]['id'];

const when = (t: { value: string; precision: string; end?: string | null } | null | undefined) =>
  t ? `${t.precision === 'approximate' ? 'around ' : ''}${t.value}${t.end ? ` to ${t.end}` : ''}` : 'date unknown';

function summary(e: LifeEntityInfo): string {
  const d = e.current?.details ?? {};
  const parts: string[] = [TYPE_LABEL[e.type]];
  if (e.type === 'goal') parts.push(`${d.goalState ?? 'active'}`, horizonLabel(d.horizon), d.targetDate ? `${d.horizon === 'daily' ? 'for' : d.horizon === 'monthly' ? 'for' : 'target'} ${d.targetDate}` : d.horizon === 'lifelong' ? 'no end date' : 'no target date', d.progress != null ? `${d.progress}% (your report)` : 'progress not recorded');
  if (e.type === 'milestone') parts.push(d.milestoneState ?? 'pending');
  if (e.type === 'decision') parts.push(d.decisionState ?? 'decided');
  if (e.status !== 'active') parts.push(e.status);
  if (e.excludedFromRetrieval) parts.push('not recalled');
  if (e.sharing === 'family') parts.push('shareable with family');
  parts.push(when(e.current?.effectiveTime));
  return parts.join(' · ');
}

const timeFrom = (value: string, precision: string): LifeTime | undefined => (value.trim() ? { value: value.trim(), precision: precision as LifeTime['precision'] } : undefined);

/**
 * The owner's life (F6): a timeline and a personal knowledge graph. Strictly black and white. Only you create records
 * and relationships here; EVIE never creates them from conversations. EVIE recalls them only if you allow it to read
 * memories in Settings, and never a record you exclude.
 */
export function LifePage() {
  const flow = useSensitiveAction();
  const [view, setView] = useState<View>('timeline');
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [entities, setEntities] = useState<LifeEntityInfo[] | null>(null);
  const [all, setAll] = useState<LifeEntityInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState({ type: '', from: '', to: '', q: '' });
  const [open, setOpen] = useState<LifeEntityDetail | null>(null);
  const [asOf, setAsOf] = useState('');
  const [deleting, setDeleting] = useState<{ kind: 'entity' | 'link'; id: string } | null>(null);
  const [draft, setDraft] = useState({ type: 'event' as LifeEntityType, title: '', date: '', precision: 'day', note: '', horizon: 'medium', period: '', options: '', chosen: '', reasoning: '', expected: '' });
  const [change, setChange] = useState<{ change: LifeChangeInput['change']; title: string; date: string; precision: string; note: string; progress: string; state: string; outcome: string; lessons: string } | null>(null);
  const [linkDraft, setLinkDraft] = useState({ relation: 'relates_to' as LifeRelation, target: '', reverse: false, note: '' });

  const types = VIEWS.find((v) => v.id === view)!.types;
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    const fail = (e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    if (view === 'timeline') fetchTimeline(filter, controller.signal).then((t) => !controller.signal.aborted && setTimeline(t)).catch(fail);
    else fetchLifeEntities(types, controller.signal).then((list) => !controller.signal.aborted && setEntities(list)).catch(fail);
    fetchLifeEntities([], controller.signal).then((list) => !controller.signal.aborted && setAll(list)).catch(() => undefined);
    return () => controller.abort();
  }, [view, filter, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  useRefreshOnFocus(reload); // F7: changes made on another device appear when this one comes back
  const refreshOpen = async (id: string, date = asOf) => setOpen(await fetchLifeEntity(id, date || undefined));
  const act = (label: string, run: () => Promise<void>) => void flow.start(label, async () => { await run(); reload(); });
  // F7: the open record is part of the URL (?record=id), so the browser and Android back button close it, a reload
  // keeps it open, and the same link works on another device. Only the id is in the URL, never any content.
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const recordId = params.get('record');
  const openRef = useRef(open);
  openRef.current = open;
  const pushedRef = useRef(false);
  useEffect(() => {
    if (!recordId) setOpen(null);
    else if (openRef.current?.id !== recordId) void flow.start('open a record', () => refreshOpen(recordId));
  }, [recordId]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = (id: string) => {
    if (id === recordId) return;
    pushedRef.current = true;
    setParams({ record: id });
  };
  /** Back to the list: undo our own history entry if we added it, otherwise (a direct link) replace it. */
  const close = () => {
    if (pushedRef.current) {
      pushedRef.current = false;
      navigate(-1);
    } else setParams({}, { replace: true });
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.title.trim()) return;
    const details: LifeDetails = {};
    if (draft.type === 'goal') {
      details.horizon = draft.horizon as LifeDetails['horizon'];
      // Principle 16: a daily goal names its day, a monthly goal its month (the server checks the format).
      if ((draft.horizon === 'daily' || draft.horizon === 'monthly') && draft.period.trim()) details.targetDate = draft.period.trim();
    }
    if (draft.type === 'decision') {
      const options = draft.options.split(',').map((o) => o.trim()).filter(Boolean);
      if (options.length) details.options = options;
      if (draft.chosen.trim()) details.chosen = draft.chosen.trim();
      if (draft.reasoning.trim()) details.reasoning = draft.reasoning.trim();
      if (draft.expected.trim()) details.expectedOutcome = draft.expected.trim();
    }
    const effectiveTime = timeFrom(draft.date, draft.precision);
    act('record something', async () => {
      const created = await createLifeEntity({ type: draft.type, title: draft.title.trim(), ...(Object.keys(details).length ? { details } : {}), ...(draft.note.trim() ? { note: draft.note.trim() } : {}), ...(effectiveTime ? { effectiveTime } : {}) });
      setDraft({ ...draft, title: '', date: '', note: '', options: '', chosen: '', reasoning: '', expected: '' });
      setOpen(created);
      openRef.current = created;
      show(created.id);
      flow.setMessage('Recorded.');
    });
  };

  const saveChange = (event: FormEvent) => {
    event.preventDefault();
    if (!open || !change) return;
    const details: LifeDetails = {};
    if (change.progress.trim() !== '') details.progress = Number(change.progress);
    if (change.state) {
      if (open.type === 'goal') details.goalState = change.state as LifeDetails['goalState'];
      if (open.type === 'milestone') details.milestoneState = change.state as LifeDetails['milestoneState'];
      if (open.type === 'decision') details.decisionState = change.state as LifeDetails['decisionState'];
    }
    if (change.outcome.trim()) details.actualOutcome = change.outcome.trim();
    if (change.lessons.trim()) details.lessons = change.lessons.trim();
    const effectiveTime = timeFrom(change.date, change.precision);
    act('record a change', async () => {
      let updated: LifeEntityDetail;
      try {
        updated = await addLifeVersion(open.id, {
          expectedVersion: open.version, // F7: never overwrite a newer change made on another device
          change: change.change,
          ...(change.title.trim() && change.title.trim() !== open.title ? { title: change.title.trim() } : {}),
          ...(Object.keys(details).length ? { details } : {}),
          ...(change.note.trim() ? { note: change.note.trim() } : {}),
          ...(effectiveTime ? { effectiveTime } : {}),
        });
      } catch (error) {
        // Show the newer record; the owner's unsaved change stays in the form to re-apply.
        if (error instanceof ApiError && error.code === 'stale_version') await refreshOpen(open.id).catch(() => undefined);
        throw error;
      }
      setOpen(updated);
      setChange(null);
    });
  };

  const addLink = (event: FormEvent) => {
    event.preventDefault();
    if (!open || !linkDraft.target) return;
    const self = { kind: 'entity' as const, id: open.id };
    const other = { kind: 'entity' as const, id: linkDraft.target };
    act('add a relationship', async () => {
      await createLifeLink(linkDraft.reverse ? other : self, linkDraft.reverse ? self : other, linkDraft.relation, linkDraft.note.trim() || undefined);
      setLinkDraft({ ...linkDraft, target: '', note: '' });
      await refreshOpen(open.id);
    });
  };

  const stateOptions = open?.type === 'goal' ? GOAL_STATES : open?.type === 'milestone' ? MILESTONE_STATES : open?.type === 'decision' ? (['decided', 'reversed'] as const) : [];

  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Life</h1>
      </header>

      <div className="life-views" role="group" aria-label="Views">
        {VIEWS.map((v) => (
          <button key={v.id} type="button" className="btn" aria-pressed={view === v.id} onClick={() => setView(v.id)}>{v.label}</button>
        ))}
      </div>

      <ExportPanel what="life records" prefix="evie-life" flow={flow} encrypted={exportLife} plaintext={exportLifePlaintext} />

      <form className="panel memory-add" onSubmit={add} aria-label="Record something">
        <label htmlFor="life-title">Record a person, place, event, goal, decision, preference …</label>
        <label htmlFor="life-type" className="visually-hidden">Type</label>
        <select id="life-type" value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as LifeEntityType })}>
          {LIFE_ENTITY_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
        </select>
        <input id="life-title" value={draft.title} maxLength={300} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        <label htmlFor="life-date">When (leave empty if unknown)</label>
        <input id="life-date" placeholder="2019, 2019-05 or 2019-05-04" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
        <label htmlFor="life-precision" className="visually-hidden">Date precision</label>
        <select id="life-precision" value={draft.precision} onChange={(e) => setDraft({ ...draft, precision: e.target.value })}>
          {TIME_PRECISIONS.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {draft.type === 'goal' ? (
          <>
            <label htmlFor="life-horizon" className="visually-hidden">Horizon</label>
            <select id="life-horizon" value={draft.horizon} onChange={(e) => setDraft({ ...draft, horizon: e.target.value })}>
              {GOAL_HORIZONS.map((h) => <option key={h} value={h}>{horizonLabel(h)}</option>)}
            </select>
            {draft.horizon === 'daily' || draft.horizon === 'monthly' ? (
              <>
                <label htmlFor="life-goal-period">{draft.horizon === 'daily' ? 'Day (YYYY-MM-DD)' : 'Month (YYYY-MM)'}</label>
                <input id="life-goal-period" type={draft.horizon === 'daily' ? 'date' : 'month'} value={draft.period} onChange={(e) => setDraft({ ...draft, period: e.target.value })} />
              </>
            ) : null}
          </>
        ) : null}
        {draft.type === 'decision' ? (
          <>
            <label htmlFor="life-options">Options (comma separated)</label>
            <input id="life-options" value={draft.options} onChange={(e) => setDraft({ ...draft, options: e.target.value })} />
            <label htmlFor="life-chosen">Chosen</label>
            <input id="life-chosen" value={draft.chosen} onChange={(e) => setDraft({ ...draft, chosen: e.target.value })} />
            <label htmlFor="life-reasoning">Your reasoning</label>
            <input id="life-reasoning" value={draft.reasoning} onChange={(e) => setDraft({ ...draft, reasoning: e.target.value })} />
            <label htmlFor="life-expected">Expected outcome</label>
            <input id="life-expected" value={draft.expected} onChange={(e) => setDraft({ ...draft, expected: e.target.value })} />
          </>
        ) : null}
        <label htmlFor="life-note">Note (optional)</label>
        <input id="life-note" value={draft.note} maxLength={1000} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
        <button type="submit" className="btn btn-primary" disabled={flow.busy || draft.title.trim() === ''}>Record</button>
      </form>

      <ReauthForm flow={flow} id="life-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}

      {open ? (
        <section className="panel life-detail" aria-label="Record details">
          <h2 className="section-title">{open.status === 'deleted' ? '[erased]' : open.title}</h2>
          <p className="session-meta">{summary(open)}</p>
          {open.current ? <p className="session-meta">Evidence: {open.current.evidence.label}</p> : null}

          <h3 className="life-subtitle">What was true, and when</h3>
          <ol className="memory-history" aria-label="History">
            {open.states.map((s) => (
              <li key={s.version}>
                <strong>{when(s.effectiveTime)}</strong>: {s.erased ? '[erased]' : s.title} ({CHANGE_LABEL[s.change] ?? s.change}{s.correctedBy.length ? ', record corrected' : ''}{s.current ? ', current' : ', earlier'})
                {s.note ? ` · note: ${s.note}` : ''}
                {s.details.progress != null ? ` · progress ${s.details.progress}%` : ''}
                {s.details.actualOutcome ? ` · outcome: ${s.details.actualOutcome}` : ''}
                {s.details.lessons ? ` · lesson: ${s.details.lessons}` : ''}
                <span className="session-meta"> · {s.evidence.label}</span>
              </li>
            ))}
          </ol>
          <details>
            <summary>Every version as recorded ({open.versions.length})</summary>
            <ol className="memory-history" aria-label="Versions">
              {open.versions.map((v) => <li key={v.version}>Version {v.version} ({CHANGE_LABEL[v.change]}, recorded {v.recordedAt.slice(0, 10)}): {v.erased ? '[erased]' : v.title}</li>)}
            </ol>
          </details>

          <form className="life-asof" aria-label="What was true on a date" onSubmit={(e) => { e.preventDefault(); void flow.start('look back', () => refreshOpen(open.id, asOf)); }}>
            <label htmlFor="life-asof">What was true on</label>
            <input id="life-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
            <button type="submit" className="btn" disabled={!asOf}>Look back</button>
          </form>
          {open.asOf ? <p className="notice" role="status">{open.asOf.date}: {open.asOf.state ? open.asOf.state.title : 'nothing recorded'}. {open.asOf.note}</p> : null}

          {open.type === 'decision' ? (
            <>
              <h3 className="life-subtitle">Related decisions</h3>
              <p className="hint">Shown because they share a record or words. This is not a claim that one caused another.</p>
              {open.relatedDecisions.length === 0 ? <p className="hint">None found.</p> : (
                <ul className="session-list" aria-label="Related decisions">
                  {open.relatedDecisions.map((r) => <li key={r.id} className="session-item"><button type="button" className="btn-link" onClick={() => show(r.id)}>{r.title}</button> <span className="session-meta">{r.reason}</span></li>)}
                </ul>
              )}
            </>
          ) : null}

          <h3 className="life-subtitle">Relationships</h3>
          {open.links.length === 0 ? <p className="hint">No relationships recorded.</p> : (
            <ul className="session-list" aria-label="Relationships">
              {open.links.map((l) => (
                <li key={l.id} className="session-item memory-item">
                  <div>
                    <strong>{l.from.title || '[erased]'}</strong> {RELATION_LABEL[l.relation]} <strong>{l.to.title || '[erased]'}</strong>
                    <p className="session-meta">{l.status !== 'active' ? `${l.status} · ` : ''}{l.evidence.label}{l.note ? ` · note: ${l.note}` : ''}</p>
                    {l.contradictions.map((c, i) => <p key={i} className="session-meta"><strong>Contradiction: {c.reason}</strong></p>)}
                  </div>
                  {['active', 'outdated', 'disputed'].includes(l.status) ? (
                    <div className="memory-actions">
                      <label htmlFor={`link-status-${l.id}`} className="visually-hidden">Status of this relationship</label>
                      <select id={`link-status-${l.id}`} value={l.status} disabled={flow.busy} onChange={(e) => act('change a relationship', async () => { await setLifeLinkStatus(l.id, e.target.value as 'active'); await refreshOpen(open.id); })}>
                        <option value="active">Current</option>
                        <option value="outdated">Outdated</option>
                        <option value="disputed">Disputed</option>
                      </select>
                      <button type="button" className="btn" onClick={() => setDeleting({ kind: 'link', id: l.id })}>Delete relationship</button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {open.status !== 'deleted' ? (
            <form className="memory-edit" aria-label="Add a relationship" onSubmit={addLink}>
              <label htmlFor="link-relation">Relationship</label>
              <select id="link-relation" value={linkDraft.relation} onChange={(e) => setLinkDraft({ ...linkDraft, relation: e.target.value as LifeRelation })}>
                {LIFE_RELATIONS.filter((r) => r !== 'documents').map((r) => <option key={r} value={r}>{RELATION_LABEL[r]}</option>)}
              </select>
              <label htmlFor="link-target">Other record</label>
              <select id="link-target" value={linkDraft.target} onChange={(e) => setLinkDraft({ ...linkDraft, target: e.target.value })}>
                <option value="">Choose …</option>
                {all.filter((e) => e.id !== open.id).map((e) => <option key={e.id} value={e.id}>{TYPE_LABEL[e.type]}: {e.title}</option>)}
              </select>
              <label><input type="checkbox" checked={linkDraft.reverse} onChange={(e) => setLinkDraft({ ...linkDraft, reverse: e.target.checked })} /> The other record comes first</label>
              <label htmlFor="link-note">Note (optional)</label>
              <input id="link-note" value={linkDraft.note} onChange={(e) => setLinkDraft({ ...linkDraft, note: e.target.value })} />
              <button type="submit" className="btn" disabled={flow.busy || !linkDraft.target}>Add relationship</button>
            </form>
          ) : null}

          {open.status !== 'deleted' ? (
            <div className="memory-actions life-actions">
              <button type="button" className="btn" onClick={() => setChange({ change: 'corrected', title: open.title, date: '', precision: 'day', note: '', progress: '', state: '', outcome: '', lessons: '' })}>Correct</button>
              {CHANGES_FOR[open.type].map((c) => (
                <button key={c} type="button" className="btn" onClick={() => setChange({ change: c, title: open.title, date: '', precision: 'day', note: '', progress: '', state: '', outcome: '', lessons: '' })}>
                  {c === 'evolved' ? 'It changed' : c === 'progress' ? 'Record progress' : c === 'state' ? 'Change state' : 'Record outcome'}
                </button>
              ))}
              <label htmlFor="life-status" className="visually-hidden">Status of this record</label>
              <select id="life-status" value={open.status} disabled={flow.busy} onChange={(e) => act('change a status', async () => { await setLifeStatus(open.id, e.target.value as 'active'); await refreshOpen(open.id); })}>
                <option value="active">Current</option>
                <option value="outdated">Outdated</option>
                <option value="disputed">Disputed</option>
              </select>
              <button type="button" className="btn" disabled={flow.busy} onClick={() => act('change recall', async () => { await setLifeExcluded(open.id, !open.excludedFromRetrieval); await refreshOpen(open.id); })}>
                {open.excludedFromRetrieval ? 'Allow recall' : 'Never recall'}
              </button>
              <button type="button" className="btn" disabled={flow.busy} onClick={() => act('change sharing', async () => { await setLifeSharing(open.id, open.sharing === 'family' ? 'private' : 'family'); await refreshOpen(open.id); })}>
                {open.sharing === 'family' ? 'Make private' : 'Mark shareable with family'}
              </button>
              <button type="button" className="btn" onClick={() => setDeleting({ kind: 'entity', id: open.id })}>Delete</button>
              <button type="button" className="btn" onClick={close}>Close</button>
            </div>
          ) : <button type="button" className="btn" onClick={close}>Close</button>}

          {change ? (
            <form className="memory-edit" aria-label="Record a change" onSubmit={saveChange}>
              <p className="hint">{change.change === 'corrected' ? 'A correction fixes the record; the earlier version is kept.' : 'A change in your life starts a new state; the earlier state stays as history.'}</p>
              <label htmlFor="change-title">Title</label>
              <input id="change-title" value={change.title} onChange={(e) => setChange({ ...change, title: e.target.value })} />
              <label htmlFor="change-date">When it happened (empty: {change.change === 'corrected' ? 'keep' : 'unknown'})</label>
              <input id="change-date" value={change.date} placeholder="2019, 2019-05 or 2019-05-04" onChange={(e) => setChange({ ...change, date: e.target.value })} />
              <label htmlFor="change-precision" className="visually-hidden">Date precision</label>
              <select id="change-precision" value={change.precision} onChange={(e) => setChange({ ...change, precision: e.target.value })}>
                {TIME_PRECISIONS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              {change.change === 'progress' ? (
                <>
                  <label htmlFor="change-progress">Progress (0 to 100, your own report)</label>
                  <input id="change-progress" inputMode="numeric" value={change.progress} onChange={(e) => setChange({ ...change, progress: e.target.value })} />
                </>
              ) : null}
              {change.change === 'state' ? (
                <>
                  <label htmlFor="change-state">New state</label>
                  <select id="change-state" value={change.state} onChange={(e) => setChange({ ...change, state: e.target.value })}>
                    <option value="">Choose …</option>
                    {stateOptions.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </>
              ) : null}
              {change.change === 'outcome' ? (
                <>
                  <label htmlFor="change-outcome">What actually happened</label>
                  <input id="change-outcome" value={change.outcome} onChange={(e) => setChange({ ...change, outcome: e.target.value })} />
                  <label htmlFor="change-lessons">Lessons</label>
                  <input id="change-lessons" value={change.lessons} onChange={(e) => setChange({ ...change, lessons: e.target.value })} />
                </>
              ) : null}
              <label htmlFor="change-note">{change.change === 'state' || change.change === 'progress' ? 'Evidence or reason (required for progress, completion and reversal)' : 'Note or reason (optional)'}</label>
              <input id="change-note" value={change.note} onChange={(e) => setChange({ ...change, note: e.target.value })} />
              <button type="submit" className="btn btn-primary" disabled={flow.busy}>Save</button>{' '}
              <button type="button" className="btn" onClick={() => setChange(null)}>Cancel</button>
            </form>
          ) : null}

          {deleting ? (
            <div role="alertdialog" aria-label={deleting.kind === 'entity' ? 'Delete this record?' : 'Delete this relationship?'}>
              <p>{deleting.kind === 'entity' ? 'Delete this record, all its versions and its relationships? The text is erased; a record that it existed remains.' : 'Delete this relationship? Its note is erased.'}</p>
              <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => act('delete', async () => {
                if (deleting.kind === 'entity') { await deleteLifeEntity(deleting.id); setOpen(null); setParams({}, { replace: true }); pushedRef.current = false; } else { await deleteLifeLink(deleting.id); await refreshOpen(open.id); }
                setDeleting(null);
                flow.setMessage('Deleted.');
              })}>Delete permanently</button>{' '}
              <button type="button" className="btn" onClick={() => setDeleting(null)}>Keep it</button>
            </div>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <div className="panel"><StatePanel tone="danger" role="alert" title="Can't load your life records" description={error} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} /></div>
      ) : view === 'evolution' ? (
        <EvolutionPanel />
      ) : view === 'timeline' ? (
        <>
          <div className="memory-bar">
            <label htmlFor="tl-type" className="visually-hidden">Type filter</label>
            <select id="tl-type" value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
              <option value="">Everything</option>
              {LIFE_ENTITY_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
              <option value="memory">Memories</option>
            </select>
            <label htmlFor="tl-from">From</label>
            <input id="tl-from" type="date" value={filter.from} onChange={(e) => setFilter({ ...filter, from: e.target.value })} />
            <label htmlFor="tl-to">To</label>
            <input id="tl-to" type="date" value={filter.to} onChange={(e) => setFilter({ ...filter, to: e.target.value })} />
            <label htmlFor="tl-q" className="visually-hidden">Search the timeline</label>
            <input id="tl-q" type="search" placeholder="Search the timeline" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
          </div>
          {timeline === null ? <LoadingPanel label="Loading your timeline" /> : (
            <div className="panel">
              {timeline.items.length === 0 ? <StatePanel title="Nothing on the timeline" description="Record an event, goal or decision with a date, or give a memory a date." /> : (
                <ol className="life-timeline" aria-label="Timeline">
                  {timeline.items.map((i) => (
                    <li key={i.key} className="life-item">
                      <span className="life-when">{when(i.time)}</span>
                      <div>
                        {i.source === 'entity' ? <button type="button" className="btn-link" onClick={() => show(i.id)}>{i.title}</button> : <span>{i.title}</span>}
                        <p className="session-meta">
                          {i.source === 'memory' ? `Memory (${i.type})` : TYPE_LABEL[i.type as LifeEntityType] ?? i.type} · {CHANGE_LABEL[i.change] ?? i.change}
                          {i.current ? '' : ' · earlier, not current'}{i.corrected ? ' · corrected' : ''}{i.status !== 'active' ? ` · ${i.status}` : ''}{i.excludedFromRetrieval ? ' · not recalled' : ''} · {i.evidence.label}
                        </p>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              {timeline.undated.length > 0 ? (
                <>
                  <h2 className="section-title">Date unknown</h2>
                  <p className="hint">These are not placed on the timeline because no date is recorded.</p>
                  <ul className="session-list" aria-label="Date unknown">
                    {timeline.undated.map((e) => <li key={e.id} className="session-item"><button type="button" className="btn-link" onClick={() => show(e.id)}>{e.title}</button> <span className="session-meta">{TYPE_LABEL[e.type]}</span></li>)}
                  </ul>
                </>
              ) : null}
              {timeline.unplacedMemories > 0 ? <p className="hint">{timeline.unplacedMemories} {timeline.unplacedMemories === 1 ? 'memory has a time' : 'memories have times'} that cannot be read as a date; see Memory.</p> : null}
            </div>
          )}
        </>
      ) : entities === null ? (
        <LoadingPanel label="Loading your records" />
      ) : (
        <div className="panel">
          {view === 'goals' ? <GoalReviewPanel /> : null}
          {entities.length === 0 ? <StatePanel title="Nothing recorded yet" description="Use the form above to record something." /> : (
            <ul className="session-list" aria-label={VIEWS.find((v) => v.id === view)!.label}>
              {entities.map((e) => (
                <li key={e.id} className="session-item">
                  <div>
                    <button type="button" className="btn-link" onClick={() => show(e.id)}>{e.title}</button>
                    <p className="session-meta">{summary(e)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
