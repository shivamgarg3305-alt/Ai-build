import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { MEMORY_CATEGORIES, type MemoryCategory, type MemoryDetail, type MemoryInfo } from '@assistant/shared';
import { ExportPanel } from '../components/ExportPanel';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import { useRefreshOnFocus } from '../hooks/useRefreshOnFocus';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import {
  ApiError,
  confirmMemory,
  correctMemory,
  createMemory,
  deleteMemory,
  exportMemories,
  exportMemoriesPlaintext,
  searchMemories,
  fetchMemory,
  rejectMemory,
  setMemoryExcluded, setMemorySharing,
  setMemoryStatus,
} from '../lib/api';

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  fact: 'Fact', preference: 'Preference', person: 'Person', event: 'Event', goal: 'Goal',
  decision: 'Decision', project: 'Project', routine: 'Routine', lesson: 'Lesson',
};
const EVIDENCE_LABEL: Record<string, string> = {
  owner_stated: 'you said so', source_documented: 'from a document', observed: 'observed',
  ai_interpretation: 'EVIE interpretation, not verified', assumption: 'assumption, not verified',
};

function provenance(m: MemoryInfo): string {
  const v = m.current;
  if (!v) return '';
  const parts = [EVIDENCE_LABEL[v.evidence.kind] ?? v.evidence.kind, `confidence ${v.evidence.confidence}`];
  if (v.evidence.source?.ref) parts.push(v.evidence.source.ref);
  if (v.eventTime) parts.push(`happened ${v.eventTime.value}`);
  parts.push(`recorded ${v.recordedAt.slice(0, 10)}`);
  return parts.join(' · ');
}

/**
 * The owner's memory vault (F5). Strictly black and white. EVIE only proposes memories (suggestions below); nothing
 * becomes a memory EVIE uses until you confirm it, and EVIE recalls memories only if you allow it in Settings.
 */
export function MemoryPage() {
  const flow = useSensitiveAction();
  const [memories, setMemories] = useState<MemoryInfo[] | null>(null);
  const [limited, setLimited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [category, setCategory] = useState<MemoryCategory | ''>('');
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<MemoryDetail | null>(null);
  const [editing, setEditing] = useState<{ id: string; content: string; reason: string; version: number } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [newText, setNewText] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('fact');
  const [exported, setExported] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    searchMemories({ q, category }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setMemories(result.memories);
        setLimited(result.limited);
      })
      .catch((e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [q, category, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  useRefreshOnFocus(reload); // F7: changes made on another device appear when this one comes back
  const act = (label: string, run: () => Promise<void>) => void flow.start(label, async () => { await run(); reload(); });
  /** After a conflict the owner has seen the newer copy, so saving again is a deliberate correction OF that copy. */
  const adoptLatest = (id: string) =>
    void fetchMemory(id)
      .then((latest) => setEditing((e) => (e && e.id === id ? { ...e, version: latest.version } : e)))
      .catch(() => undefined);
  /** F7: a correction based on an older version is refused by the server; show the newer copy and keep the owner's text. */
  const staleAware = async <T,>(write: () => Promise<T>, onStale: () => void): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'stale_version') {
        reload();
        onStale();
      }
      throw error;
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    const text = newText.trim();
    if (!text) return;
    act('add a memory', async () => {
      await createMemory(newCategory, text);
      setNewText('');
      flow.setMessage('Remembered.');
    });
  };

  const candidates = (memories ?? []).filter((m) => m.status === 'candidate');
  const stored = (memories ?? []).filter((m) => m.status !== 'candidate');

  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Memory</h1>
      </header>

      <form className="panel memory-add" onSubmit={add} aria-label="Add a memory">
        <label htmlFor="memory-new">Remember something</label>
        <textarea id="memory-new" rows={2} value={newText} maxLength={2000} onChange={(e) => setNewText(e.target.value)} />
        <label htmlFor="memory-new-category" className="visually-hidden">Category</label>
        <select id="memory-new-category" value={newCategory} onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}>
          {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
        </select>
        <button type="submit" className="btn btn-primary" disabled={flow.busy || newText.trim() === ''}>Remember</button>
      </form>

      <div className="memory-bar">
        <label htmlFor="memory-search" className="visually-hidden">Search memories</label>
        <input id="memory-search" type="search" placeholder="Search memories" value={q} onChange={(e) => setQ(e.target.value)} />
        <label htmlFor="memory-category" className="visually-hidden">Category filter</label>
        <select id="memory-category" value={category} onChange={(e) => setCategory(e.target.value as MemoryCategory | '')}>
          <option value="">All categories</option>
          {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
        </select>
      </div>

      <ExportPanel what="memories" prefix="evie-memories" flow={flow} encrypted={exportMemories} plaintext={exportMemoriesPlaintext} onPlaintext={setExported} />

      <ReauthForm flow={flow} id="memory-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
      {exported ? <p className="hint">The export holds {JSON.parse(exported).memories.length} memories with their full history.</p> : null}

      {error ? (
        <div className="panel"><StatePanel tone="danger" role="alert" title="Can't load your memories" description={error} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} /></div>
      ) : memories === null ? (
        <LoadingPanel label="Loading your memories" />
      ) : (
        <>
          {candidates.length > 0 ? (
            <div className="panel">
              <h2 className="section-title">Suggested by EVIE</h2>
              <p className="hint">EVIE noticed these in your conversations. Nothing is used until you confirm it.</p>
              <ul className="session-list" aria-label="Suggested memories">
                {candidates.map((m) => (
                  <li key={m.id} className="session-item">
                    <div><strong>{m.content}</strong><p className="session-meta">{CATEGORY_LABEL[m.category]} · {provenance(m)}</p></div>
                    <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => act('confirm a memory', () => confirmMemory(m.id))}>Confirm</button>
                    <button type="button" className="btn" disabled={flow.busy} onClick={() => act('reject a suggestion', () => rejectMemory(m.id))}>Reject</button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="panel">
            {limited ? (
              // F10.8 (ENCRYPTION.md section 7): an encrypted search is bounded; say so rather than truncate silently.
              <p className="hint" role="status">
                This search covered only your most recent memories (it reached its search limit). Narrow it to find older ones.
              </p>
            ) : null}
            {stored.length === 0 ? (
              <StatePanel title={q || category ? 'No memories match' : 'Nothing remembered yet'} description={q || category ? 'Try another search or category.' : 'Add a memory above. EVIE can also suggest memories from your conversations if you allow it in Settings.'} />
            ) : (
              <ul className="session-list" aria-label="Memories">
                {stored.map((m) => (
                  <li key={m.id} className="session-item memory-item">
                    <div>
                      <strong>{m.content}</strong>
                      <p className="session-meta">
                        {CATEGORY_LABEL[m.category]}{m.status !== 'active' ? ` · ${m.status}` : ''}{m.excludedFromRetrieval ? ' · not recalled' : ''}{m.sharing === 'family' ? ' · shareable with family' : ''}
                        {m.version > 1 ? ` · corrected ${m.version - 1}×` : ''} · {provenance(m)}
                      </p>
                      {m.conflicts.length > 0 ? <p className="session-meta"><strong>Contradicts {m.conflicts.length} other {m.conflicts.length === 1 ? 'memory' : 'memories'}.</strong></p> : null}
                      {open?.id === m.id ? (
                        <ol className="memory-history" aria-label="History">
                          {open.versions.map((v) => (
                            <li key={v.version}>Version {v.version} ({v.change}, {v.recordedAt.slice(0, 10)}): {v.erased ? '[erased]' : v.content}{v.reason ? ` (reason: ${v.reason})` : ''}</li>
                          ))}
                        </ol>
                      ) : null}
                      {editing?.id === m.id ? (
                        <form className="memory-edit" aria-label="Correct this memory" onSubmit={(e) => { e.preventDefault(); act('correct a memory', async () => { await staleAware(() => correctMemory(m.id, editing.content, editing.reason, editing.version), () => adoptLatest(m.id)); setEditing(null); }); }}>
                          <label htmlFor={`edit-${m.id}`}>Corrected memory</label>
                          <textarea id={`edit-${m.id}`} rows={2} value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
                          <label htmlFor={`reason-${m.id}`}>Why (optional)</label>
                          <input id={`reason-${m.id}`} value={editing.reason} onChange={(e) => setEditing({ ...editing, reason: e.target.value })} />
                          <button type="submit" className="btn btn-primary" disabled={flow.busy}>Save correction</button>{' '}
                          <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
                        </form>
                      ) : null}
                      {deleting === m.id ? (
                        <div role="alertdialog" aria-label="Delete this memory?">
                          <p>Delete this memory and all its versions? The text is erased; a record that it existed remains.</p>
                          <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => act('delete a memory', async () => { await deleteMemory(m.id); setDeleting(null); flow.setMessage('The memory was deleted.'); })}>Delete permanently</button>{' '}
                          <button type="button" className="btn" onClick={() => setDeleting(null)}>Keep it</button>
                        </div>
                      ) : null}
                    </div>
                    <div className="memory-actions">
                      <button type="button" className="btn" aria-label={`History: ${m.content}`} onClick={() => void (open?.id === m.id ? setOpen(null) : fetchMemory(m.id).then(setOpen))}>History</button>
                      <button type="button" className="btn" aria-label={`Correct: ${m.content}`} onClick={() => setEditing({ id: m.id, content: m.content, reason: '', version: m.version })}>Correct</button>
                      <label htmlFor={`status-${m.id}`} className="visually-hidden">Status of {m.content}</label>
                      <select id={`status-${m.id}`} value={m.status} disabled={flow.busy} onChange={(e) => act('change a status', () => setMemoryStatus(m.id, e.target.value as 'active' | 'outdated' | 'disputed'))}>
                        <option value="active">Current</option>
                        <option value="outdated">Outdated</option>
                        <option value="disputed">Disputed</option>
                      </select>
                      <button type="button" className="btn" aria-label={`${m.excludedFromRetrieval ? 'Allow recall' : 'Never recall'}: ${m.content}`} disabled={flow.busy} onClick={() => act('change recall', () => setMemoryExcluded(m.id, !m.excludedFromRetrieval))}>
                        {m.excludedFromRetrieval ? 'Allow recall' : 'Never recall'}
                      </button>
                      <button type="button" className="btn" aria-label={`${m.sharing === 'family' ? 'Make private' : 'Mark shareable with family'}: ${m.content}`} disabled={flow.busy} onClick={() => act('change sharing', () => setMemorySharing(m.id, m.sharing === 'family' ? 'private' : 'family'))}>
                        {m.sharing === 'family' ? 'Make private' : 'Mark shareable with family'}
                      </button>
                      <button type="button" className="btn" aria-label={`Delete: ${m.content}`} onClick={() => setDeleting(m.id)}>Delete</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
