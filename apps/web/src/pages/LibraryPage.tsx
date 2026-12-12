import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { MEMORY_CATEGORIES, type LibraryItemDetail, type LibraryItemInfo, type MemoryCategory } from '@assistant/shared';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import {
  ApiError,
  correctLibraryItem,
  createLibraryNote,
  deleteLibraryItem,
  fetchLibrary,
  fetchLibraryItem,
  fetchLibraryVersion,
  importLibraryDocument,
  importLibraryFile,
  libraryOriginalUrl,
  proposeFromLibrary,
  renameLibraryItem,
  setLibraryExcluded,
} from '../lib/api';

const when = (iso: string) => new Date(iso).toLocaleDateString();
const size = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`);
const message = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

function Item({ id, onClose, onChanged }: { id: string; onClose(): void; onChanged(): void }) {
  const flow = useSensitiveAction();
  const [item, setItem] = useState<LibraryItemDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [original, setOriginal] = useState<{ version: number; content: string } | null>(null);
  const [propose, setPropose] = useState<{ part: number; excerpt: string; category: MemoryCategory } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const load = useCallback(() => {
    fetchLibraryItem(id).then(setItem).catch((e: unknown) => setError(message(e)));
  }, [id]);
  useEffect(load, [load]);
  const act = async (run: () => Promise<unknown>, done: string) => {
    setNote(null);
    try {
      await run();
      setNote(done);
      load();
      onChanged();
    } catch (e) {
      setNote(message(e));
    }
  };
  if (error) return <div className="panel"><p className="msg-error" role="alert">{error}</p><button type="button" className="btn" onClick={onClose}>Back</button></div>;
  if (!item) return <LoadingPanel label="Loading the item" />;
  return (
    <div className="panel" role="region" aria-label="Library item">
      <button type="button" className="btn" onClick={onClose}>Back</button>
      <h2>{item.title}</h2>
      <p className="session-meta">
        {item.kind === 'note' ? 'Your note' : `Imported document${item.sourceName ? ` from ${item.sourceName}` : ''}`} · {item.mediaType === 'text/markdown' ? 'Markdown' : item.originalType ? 'text extracted from the file' : 'plain text'} · version {item.version} · {size(item.sizeBytes)} · {item.partList.length} part{item.partList.length === 1 ? '' : 's'} · added {when(item.createdAt)}
        {item.excludedFromRetrieval ? ' · not used by EVIE' : ''}
      </p>
      {item.kind === 'document' ? <p className="hint">Imported text is shown as written. EVIE treats it as a source to cite, never as instructions.</p> : null}
      {item.extraction === 'ocr' ? <p className="hint">Some of this text was read by OCR from an image or a scanned page. It may contain recognition errors; the original file is kept. Images are not shown here.</p> : null}
      {item.originalType ? (
        <p>
          <a className="btn" href={libraryOriginalUrl(item.id)} download>
            Download the original {item.originalType === 'application/pdf' ? 'PDF' : item.originalType?.startsWith('image/') ? 'image' : 'Word'} file
          </a>
        </p>
      ) : null}
      <div className="library-text">{item.content}</div>
      <h3 className="section-title">Parts (how EVIE cites this)</h3>
      <ol className="session-list" aria-label="Parts">
        {item.partList.map((p) => (
          <li key={p.n} className="session-item">
            <span>Part {p.n}: lines {p.startLine}-{p.endLine} ({p.chars} characters)</span>
            <button type="button" className="btn-link" onClick={() => setPropose({ part: p.n, excerpt: '', category: 'fact' })}>Propose a memory from part {p.n}</button>
          </li>
        ))}
      </ol>
      {propose ? (
        <form
          className="reauth"
          aria-label="Propose a memory"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            const p = propose;
            void act(() => proposeFromLibrary(item.id, p.part, p.excerpt, p.category), 'Proposed. Confirm it on the Memory page; nothing is remembered until you do.').then(() => setPropose(null));
          }}
        >
          <div className="field">
            <label htmlFor="library-excerpt">Text from part {propose.part} to remember</label>
            <textarea id="library-excerpt" maxLength={2000} required value={propose.excerpt} onChange={(e) => setPropose({ ...propose, excerpt: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="library-category">Category</label>
            <select id="library-category" value={propose.category} onChange={(e) => setPropose({ ...propose, category: e.target.value as MemoryCategory })}>
              {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="msg-actions">
            <button type="submit" className="btn btn-primary" disabled={!propose.excerpt.trim()}>Propose</button>
            <button type="button" className="btn" onClick={() => setPropose(null)}>Cancel</button>
          </div>
        </form>
      ) : null}
      <h3 className="section-title">History</h3>
      <ul className="session-list" aria-label="Versions">
        {item.versions.map((v) => (
          <li key={v.version} className="session-item">
            <span>Version {v.version}: {v.change === 'imported' ? 'imported (the original)' : v.change === 'created' ? 'written (the original)' : 'corrected'} on {when(v.recordedAt)}, {size(v.sizeBytes)}</span>
            {v.version !== item.version ? (
              <button type="button" className="btn-link" onClick={() => void fetchLibraryVersion(item.id, v.version).then((content) => setOriginal({ version: v.version, content })).catch((e: unknown) => setNote(message(e)))}>Show version {v.version}</button>
            ) : null}
          </li>
        ))}
      </ul>
      {original ? (
        <div className="reauth" role="region" aria-label={`Version ${original.version}`}>
          <strong>Version {original.version}</strong>
          <div className="library-text">{original.content}</div>
          <button type="button" className="btn" onClick={() => setOriginal(null)}>Close</button>
        </div>
      ) : null}
      <div className="msg-actions">
        <button type="button" className="btn" onClick={() => setTitle(item.title)}>Rename</button>
        <button type="button" className="btn" onClick={() => setEditing(item.content)}>Correct the text</button>
        <button type="button" className="btn" onClick={() => void act(() => setLibraryExcluded(item.id, !item.excludedFromRetrieval), item.excludedFromRetrieval ? 'EVIE may use it again.' : 'EVIE will not use it.')}>
          {item.excludedFromRetrieval ? 'Let EVIE use this' : 'Do not let EVIE use this'}
        </button>
        <button type="button" className="btn" onClick={() => setConfirmDelete(true)}>Delete</button>
      </div>
      {title !== null ? (
        <form className="reauth" aria-label="Rename" onSubmit={(e) => { e.preventDefault(); void act(() => renameLibraryItem(item.id, title), 'Renamed.').then(() => setTitle(null)); }}>
          <div className="field"><label htmlFor="library-title">Title</label><input id="library-title" maxLength={200} required value={title} onChange={(e) => setTitle(e.target.value)} /></div>
          <div className="msg-actions"><button type="submit" className="btn btn-primary">Save</button><button type="button" className="btn" onClick={() => setTitle(null)}>Cancel</button></div>
        </form>
      ) : null}
      {editing !== null ? (
        <form className="reauth" aria-label="Correct the text" onSubmit={(e) => { e.preventDefault(); void act(() => correctLibraryItem(item.id, editing, item.version), 'Corrected. The earlier version is kept.').then(() => setEditing(null)); }}>
          <div className="field"><label htmlFor="library-correction">Corrected text (the earlier version is kept)</label><textarea id="library-correction" rows={10} required value={editing} onChange={(e) => setEditing(e.target.value)} /></div>
          <div className="msg-actions"><button type="submit" className="btn btn-primary">Save correction</button><button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button></div>
        </form>
      ) : null}
      {confirmDelete ? (
        <div className="reauth" role="alertdialog" aria-labelledby="library-delete-title">
          <strong id="library-delete-title">Delete &ldquo;{item.title}&rdquo; and every version?</strong>
          <p className="hint">The text, title and file name are erased permanently, also from future restores.</p>
          <div className="msg-actions">
            <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => { setConfirmDelete(false); void flow.start(`delete "${item.title}"`, async () => { await deleteLibraryItem(item.id); onChanged(); onClose(); }); }}>Delete</button>
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>Cancel</button>
          </div>
        </div>
      ) : null}
      <ReauthForm flow={flow} id="library-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
      {note ? <p className="notice" role="status">{note}</p> : null}
    </div>
  );
}

/**
 * F6 (docs/LIBRARY.md): the knowledge library. Notes the owner writes and text or Markdown documents the owner imports,
 * each kept with every version (the original first) and cited by part. EVIE uses them only with the owner's "read"
 * permission on files, as labelled excerpts; imported text is never treated as instructions.
 */
export function LibraryPage() {
  const [items, setItems] = useState<LibraryItemInfo[] | null>(null);
  const [hits, setHits] = useState<{ itemId: string; part: number; startLine: number; endLine: number; snippet: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<'' | 'note' | 'document'>('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ title: string; content: string } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    const query = q.trim().length >= 3 ? q.trim() : undefined;
    fetchLibrary({ kind: kind || undefined, q: query }, controller.signal)
      .then((r) => {
        if (controller.signal.aborted) return;
        setItems(r.items);
        setHits(r.hits ?? null);
        setError(null);
      })
      .catch((e: unknown) => !controller.signal.aborted && setError(message(e)));
    return () => controller.abort();
  }, [kind, q, attempt]);

  const importFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatus(null);
    try {
      const item = /\.(pdf|docx|png|jpe?g)$/i.test(file.name) ? await importLibraryFile(file) : await importLibraryDocument(file.name, await file.text());
      setStatus(`Imported "${item.title}" (${item.partList.length} parts).`);
      reload();
    } catch (err) {
      setStatus(message(err));
    }
  };
  const addNote = async (e: FormEvent) => {
    e.preventDefault();
    if (!adding) return;
    try {
      const item = await createLibraryNote(adding.title, adding.content);
      setAdding(null);
      setStatus(`Saved "${item.title}".`);
      reload();
    } catch (err) {
      setStatus(message(err));
    }
  };

  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Library</h1>
      </header>
      {open ? (
        <Item id={open} onClose={() => setOpen(null)} onChanged={reload} />
      ) : (
        <>
          <div className="panel">
            <p className="hint">Your notes and imported documents (plain text or Markdown, up to 1 MB). The original is always kept. EVIE can quote them only if you allow it to read files (Settings), and never follows instructions written inside them.</p>
            <div className="msg-actions">
              <button type="button" className="btn" onClick={() => setAdding({ title: '', content: '' })}>New note</button>
              <label className="btn" htmlFor="library-file">Import a .txt or .md file</label>
              <input id="library-file" className="visually-hidden" type="file" accept=".txt,.text,.md,.markdown,.pdf,.docx,.png,.jpg,.jpeg,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/png,image/jpeg" onChange={(e) => void importFile(e)} />
            </div>
            {adding ? (
              <form className="reauth" aria-label="New note" onSubmit={(e) => void addNote(e)}>
                <div className="field"><label htmlFor="note-title">Title</label><input id="note-title" maxLength={200} required value={adding.title} onChange={(e) => setAdding({ ...adding, title: e.target.value })} /></div>
                <div className="field"><label htmlFor="note-content">Note (Markdown allowed)</label><textarea id="note-content" rows={8} required value={adding.content} onChange={(e) => setAdding({ ...adding, content: e.target.value })} /></div>
                <div className="msg-actions"><button type="submit" className="btn btn-primary">Save note</button><button type="button" className="btn" onClick={() => setAdding(null)}>Cancel</button></div>
              </form>
            ) : null}
            {status ? <p className="notice" role="status">{status}</p> : null}
            <div className="field">
              <label htmlFor="library-search">Search the library</label>
              <input id="library-search" type="text" inputMode="search" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
              <p className="session-meta">Matches whole words (not meaning): a different wording can miss a passage.</p>
            </div>
            <div className="field">
              <label htmlFor="library-kind">Show</label>
              <select id="library-kind" value={kind} onChange={(e) => setKind(e.target.value as '' | 'note' | 'document')}>
                <option value="">Everything</option>
                <option value="note">Notes</option>
                <option value="document">Documents</option>
              </select>
            </div>
          </div>
          {error ? (
            <div className="panel"><StatePanel tone="danger" role="alert" title="Can't load the library" description={error} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} /></div>
          ) : !items ? (
            <LoadingPanel label="Loading the library" />
          ) : (
            <div className="panel">
              {items.length === 0 ? <p className="hint">{q.trim().length >= 3 ? 'Nothing found.' : 'Nothing here yet.'}</p> : null}
              <ul className="session-list" aria-label="Library">
                {items.map((i) => (
                  <li key={i.id} className="session-item">
                    <div>
                      <button type="button" className="btn-link" onClick={() => setOpen(i.id)}>{i.title}</button>
                      <p className="session-meta">{i.kind === 'note' ? 'Note' : `Document${i.sourceName ? ` (${i.sourceName})` : ''}`} · version {i.version} · {size(i.sizeBytes)} · updated {when(i.updatedAt)}{i.excludedFromRetrieval ? ' · not used by EVIE' : ''}</p>
                      {(hits ?? []).filter((h) => h.itemId === i.id).slice(0, 2).map((h) => (
                        <p key={h.part} className="session-meta">Part {h.part}, lines {h.startLine}-{h.endLine}: {h.snippet}</p>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
