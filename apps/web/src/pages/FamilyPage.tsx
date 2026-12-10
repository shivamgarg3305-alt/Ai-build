import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FamilyHistoryResponse, FamilyLifeDetail, FamilyLifeRecordInfo, FamilyMeResponse, FamilyMemoryInfo } from '@assistant/shared';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import {
  ApiError,
  fetchFamilyHistory,
  fetchFamilyLifeRecord,
  fetchFamilyLifeRecords,
  fetchFamilyMe,
  fetchFamilyMemories,
  familySetup,
  familySignIn,
  familySignOut,
} from '../lib/api';

type Evidence = FamilyMemoryInfo['evidence'];
type Time = { value: string; precision: string; end: string | null } | null;

/** A recorded date in words. Approximate dates say so; nothing is placed on a guessed date. */
export function dateText(t: Time): string {
  if (!t) return 'No date recorded';
  const base = t.precision === 'instant' ? new Date(t.value).toLocaleString() : t.value;
  const ranged = t.end ? `${base} to ${t.end}` : base;
  return t.precision === 'approximate' ? `Around ${ranged}` : ranged;
}

/** Where a record came from, and whose words it is. Never phrased as the owner speaking. */
function Provenance({ evidence, recordedAt }: { evidence: Evidence; recordedAt: string }) {
  return (
    <p className="session-meta">
      {evidence.attribution}. Source: {evidence.source.label}. Confidence: {evidence.confidence}. Recorded {new Date(recordedAt).toLocaleDateString()}.
      {evidence.basis.shared.length + evidence.basis.notShared > 0
        ? ` Based on ${evidence.basis.shared.length} shared record${evidence.basis.shared.length === 1 ? '' : 's'}${evidence.basis.notShared > 0 ? ` and ${evidence.basis.notShared} not shared with you` : ''}.`
        : ''}
    </p>
  );
}

function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<'signin' | 'setup'>('signin');
  const [handle, setHandle] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setup = mode === 'setup';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (setup) await familySetup(handle.trim(), code.trim(), password);
      else await familySignIn(handle.trim(), password);
      onSignedIn();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong. Please try again.');
      setPassword('');
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <div className="signin-stack">
        <form className="panel signin-card" onSubmit={(e) => void submit(e)} aria-labelledby="family-signin-title">
          <h1 id="family-signin-title">{setup ? 'Set up your family account' : 'Family sign-in'}</h1>
          <p className="state-text">
            {setup ? 'Use the sign-in name and one-time setup code you were given, and choose your own password.' : 'Read the records the account owner has shared with you.'}
          </p>
          <div className="field">
            <label htmlFor="family-handle">Sign-in name</label>
            <input id="family-handle" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={17} value={handle} onChange={(e) => setHandle(e.target.value)} />
          </div>
          {setup ? (
            <div className="field">
              <label htmlFor="family-code">Setup code</label>
              <input id="family-code" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} required maxLength={64} value={code} onChange={(e) => setCode(e.target.value)} />
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="family-password">{setup ? 'Choose a password' : 'Password'}</label>
            <input id="family-password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} required minLength={setup ? 12 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
            {setup ? <span className="hint">At least 12 characters.</span> : null}
          </div>
          {error ? <p className="msg-error" role="alert">{error}</p> : null}
          <button type="submit" className="btn btn-primary" disabled={busy} data-busy={busy ? '' : undefined}>
            {busy ? 'Please wait…' : setup ? 'Set up and sign in' : 'Sign in'}
          </button>
          <button type="button" className="btn" onClick={() => { setMode(setup ? 'signin' : 'setup'); setError(null); }}>
            {setup ? 'I already have a password' : 'Set up my account'}
          </button>
        </form>
      </div>
    </main>
  );
}

function History({ data, open }: { data: FamilyHistoryResponse; open: (id: string) => void }) {
  if (data.items.length === 0 && data.undated.length === 0) return <p className="hint">Nothing has been shared with you yet.</p>;
  return (
    <>
      <ol className="session-list" aria-label="Family history">
        {data.items.map((i) => (
          <li key={i.key} className="session-item">
            <div>
              <span className="session-tag">{dateText(i.time)}</span>
              <p>{i.kind === 'life' ? <button type="button" className="btn-link" onClick={() => open(i.id)}>{i.title}</button> : i.title}</p>
              <Provenance evidence={i.evidence} recordedAt={i.recordedAt} />
            </div>
          </li>
        ))}
      </ol>
      {data.undated.length > 0 ? (
        <>
          <h2 className="section-title section-gap">Without a recorded date</h2>
          <ul className="session-list">
            {data.undated.map((u) => (
              <li key={`${u.kind}:${u.id}`} className="session-item">
                {u.kind === 'life' ? <button type="button" className="btn-link" onClick={() => open(u.id)}>{u.title}</button> : u.title}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

function Memories({ memories }: { memories: FamilyMemoryInfo[] }) {
  if (memories.length === 0) return <p className="hint">No memories have been shared with you.</p>;
  return (
    <ul className="session-list" aria-label="Shared memories">
      {memories.map((m) => (
        <li key={m.id} className="session-item">
          <div>
            <p>{m.content}</p>
            <p className="session-meta">{dateText(m.eventTime)}{m.status !== 'active' ? ` · marked ${m.status}` : ''}</p>
            <Provenance evidence={m.evidence} recordedAt={m.recordedAt} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function LifeRecords({ records, open }: { records: FamilyLifeRecordInfo[]; open: (id: string) => void }) {
  if (records.length === 0) return <p className="hint">No life records have been shared with you.</p>;
  return (
    <ul className="session-list" aria-label="Shared life records">
      {records.map((r) => (
        <li key={r.id} className="session-item">
          <div>
            <button type="button" className="btn-link" onClick={() => open(r.id)}>{r.title}</button>
            <p className="session-meta">{r.type} · {dateText(r.current?.effectiveTime ?? null)}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

function LifeRecord({ id, close }: { id: string; close: () => void }) {
  const [record, setRecord] = useState<FamilyLifeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchFamilyLifeRecord(id, controller.signal)
      .then((r) => !controller.signal.aborted && setRecord(r.record))
      .catch((e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [id]);
  return (
    <div className="panel" role="region" aria-label="Life record">
      <button type="button" className="btn" onClick={close}>Back</button>
      {error ? <p className="msg-error" role="alert">{error}</p> : null}
      {!record && !error ? <LoadingPanel label="Loading the record" /> : null}
      {record ? (
        <>
          <h2>{record.title}</h2>
          <p className="session-meta">{record.type}{record.status !== 'active' ? ` · marked ${record.status}` : ''}</p>
          <h3 className="section-title">History of this record</h3>
          <ol className="session-list">
            {record.versions.map((v) => (
              <li key={v.version} className="session-item">
                <div>
                  <span className="session-tag">{dateText(v.effectiveTime)}</span>
                  <p>{v.title}</p>
                  {typeof v.details['description'] === 'string' ? <p>{v.details['description']}</p> : null}
                  {v.note ? <p className="session-meta">Note: {v.note}</p> : null}
                  <Provenance evidence={v.evidence} recordedAt={v.recordedAt} />
                </div>
              </li>
            ))}
          </ol>
          {record.links.length > 0 ? (
            <>
              <h3 className="section-title">Connected shared records</h3>
              <ul className="session-list">
                {record.links.map((l) => (
                  <li key={`${l.direction}:${l.other.kind}:${l.other.id}:${l.relation}`} className="session-item">
                    {l.relation.replace(/_/g, ' ')} {l.direction === 'to' ? '→' : '←'} {l.other.title}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * Family legacy (docs/FAMILY.md): the separate, READ-ONLY family view. Its own sign-in and session; it never uses or
 * changes the owner's session. It shows only what the owner marked shareable, as recorded, with dates and sources.
 * No AI, no generated text, and nothing is phrased as the owner speaking.
 */
export function FamilyPage() {
  const [me, setMe] = useState<FamilyMeResponse | null | 'signedOut'>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'history' | 'memories' | 'life'>('history');
  const [history, setHistory] = useState<FamilyHistoryResponse | null>(null);
  const [memories, setMemories] = useState<FamilyMemoryInfo[] | null>(null);
  const [records, setRecords] = useState<FamilyLifeRecordInfo[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    fetchFamilyMe(controller.signal)
      .then((m) => !controller.signal.aborted && setMe(m))
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) setMe('signedOut');
        else setError(e instanceof ApiError ? e.message : 'Something went wrong.');
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (!me || me === 'signedOut') return;
    const controller = new AbortController();
    const failed = (e: unknown) => {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) setMe('signedOut');
      else setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    };
    if (tab === 'history') fetchFamilyHistory(controller.signal).then((h) => !controller.signal.aborted && setHistory(h)).catch(failed);
    if (tab === 'memories') fetchFamilyMemories(controller.signal).then((r) => !controller.signal.aborted && setMemories(r.memories)).catch(failed);
    if (tab === 'life') fetchFamilyLifeRecords(controller.signal).then((r) => !controller.signal.aborted && setRecords(r.records)).catch(failed);
    return () => controller.abort();
  }, [me, tab, attempt]);

  if (error) {
    return (
      <main className="signin">
        <div className="panel signin-card">
          <StatePanel tone="danger" role="alert" title="Can't load the family view" description={error} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} />
        </div>
      </main>
    );
  }
  if (me === null) return <main className="signin"><LoadingPanel label="Checking your family session" /></main>;
  if (me === 'signedOut') return <SignIn onSignedIn={reload} />;

  const signOut = async () => {
    await familySignOut().catch(() => undefined);
    setHistory(null);
    setMemories(null);
    setRecords(null);
    setMe('signedOut');
  };

  return (
    <main className="family-page">
      <section aria-labelledby="family-title">
        <header className="page-head">
          <h1 id="family-title">Family history</h1>
          <button type="button" className="btn" onClick={() => void signOut()}>Sign out</button>
        </header>
        <p className="notice" role="note">{me.notice}</p>
        <div className="msg-actions" role="tablist" aria-label="Family view">
          <button type="button" role="tab" aria-selected={tab === 'history'} className="btn" onClick={() => { setTab('history'); setOpenId(null); }}>History</button>
          {me.grants.memories ? <button type="button" role="tab" aria-selected={tab === 'memories'} className="btn" onClick={() => { setTab('memories'); setOpenId(null); }}>Memories</button> : null}
          {me.grants.life ? <button type="button" role="tab" aria-selected={tab === 'life'} className="btn" onClick={() => { setTab('life'); setOpenId(null); }}>Life records</button> : null}
        </div>
        {openId ? (
          <LifeRecord id={openId} close={() => setOpenId(null)} />
        ) : (
          <div className="panel">
            {tab === 'history' ? (history ? <History data={history} open={setOpenId} /> : <LoadingPanel label="Loading the family history" />) : null}
            {tab === 'memories' ? (memories ? <Memories memories={memories} /> : <LoadingPanel label="Loading shared memories" />) : null}
            {tab === 'life' ? (records ? <LifeRecords records={records} open={setOpenId} /> : <LoadingPanel label="Loading shared life records" />) : null}
          </div>
        )}
      </section>
    </main>
  );
}
