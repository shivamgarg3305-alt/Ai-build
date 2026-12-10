import { useState, type FormEvent } from 'react';
import type { MessageSearchResponse } from '@assistant/shared';
import { ApiError, searchConversations } from '../lib/api';

/** R5 (F4 search): search every conversation; choosing a result opens that conversation. */
export function ConversationSearch({ onOpen, disabled }: { onOpen(conversationId: string): void; disabled: boolean }) {
  const [q, setQ] = useState('');
  const [result, setResult] = useState<MessageSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (q.trim().length < 3) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await searchConversations(q.trim()));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="msg-details">
      <summary>Search conversations</summary>
      <form role="search" aria-label="Search conversations" onSubmit={(e) => void submit(e)}>
        <div className="field">
          <label htmlFor="conversation-search">Words to find</label>
          <input id="conversation-search" type="text" inputMode="search" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <button type="submit" className="btn" disabled={busy || q.trim().length < 3}>Search</button>
      </form>
      {error ? <p className="msg-error" role="alert">{error}</p> : null}
      {result ? (
        result.hits.length === 0 ? (
          <p className="hint">Nothing found.</p>
        ) : (
          <ul className="session-list" aria-label="Search results">
            {result.hits.map((h) => (
              <li key={h.messageId} className="session-item">
                <button type="button" className="btn-link" disabled={disabled} onClick={() => onOpen(h.conversationId)}>
                  {h.conversationTitle ?? 'Untitled conversation'}, {new Date(h.createdAt).toLocaleDateString()}
                </button>
                <p className="session-meta">{h.role === 'user' ? 'You' : 'EVIE'}: {h.snippet}</p>
              </li>
            ))}
          </ul>
        )
      ) : null}
      {result?.limited ? <p className="hint">The search covered only your most recent messages.</p> : null}
    </details>
  );
}
