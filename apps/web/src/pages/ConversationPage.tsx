import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { SpecialistId } from '@assistant/shared';
import { SpecialistPicker } from '../components/SpecialistPicker';
import { ApiError } from '../lib/api';
import { ChatIcon } from '../components/icons';
import { MessageBubble } from '../components/MessageBubble';
import { ConversationSearch } from '../components/ConversationSearch';
import { StatePanel } from '../components/StatePanel';
import { useAiStatus, type AiState } from '../hooks/useAiStatus';
import { useConversation, type SyncStatus } from '../hooks/useConversation';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';

const ACTIVATION_REASON = {
  disabled: 'Live AI is switched off on the server, so no message can be sent. The owner can enable it (see docs/AI_PROVIDER.md).',
  missing_api_key: 'AI is enabled, but no provider credentials are configured on the server.',
  terms_not_reviewed: 'AI is enabled, but the owner has not confirmed the provider terms review.',
  active: 'The AI provider is not available.',
} as const;

/** Why the composer is switched off, or null when messages can be sent. */
function blockedReason(ai: AiState): { message: string; recheck: boolean } | null {
  if (ai.phase === 'loading') return { message: 'Checking the assistant…', recheck: false };
  if (ai.phase === 'error') return { message: ai.error.message, recheck: true };
  const { status } = ai;
  if (status.state === 'ready') return null;
  if (status.state === 'cooling_down') {
    const until = status.blockedUntil ? new Date(status.blockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'later';
    return { message: `The AI provider is paused until ${until}. Your messages will work again then.`, recheck: true };
  }
  if (status.state === 'limit_reached') return { message: 'The usage limit set for this assistant has been reached for now.', recheck: true };
  return { message: ACTIVATION_REASON[status.activation], recheck: false };
}

const SYNC_LABEL: Record<SyncStatus, string> = {
  loading: 'Loading…',
  syncing: 'Syncing…',
  synced: 'Up to date',
  offline: 'Not synced: will retry',
};

export function ConversationPage() {
  const { state: ai, refresh } = useAiStatus();
  const { conversations, currentId, messages, thinking, syncStatus, hasFailed, send, retry, discard, cancel, open, newConversation, sync, removeCurrent, renameCurrent } = useConversation();
  const [specialist, setSpecialist] = useState<SpecialistId>('general');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameNote, setRenameNote] = useState<string | null>(null);
  const flow = useSensitiveAction();
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
  }, [messages, thinking]);

  const blocked = blockedReason(ai);
  const canType = blocked === null;
  const canSend = canType && !thinking && !hasFailed && draft.trim() !== '';

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const text = draft;
    setDraft('');
    void send(text, specialist).then(refresh);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  const dataNotice = ai.phase === 'ready' ? ai.status.dataNotice : null;

  return (
    <section className="conversation" aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Conversation</h1>
      </header>

      <div className="conversation-bar">
        <label htmlFor="conversation-select">Conversation</label>
        <select
          id="conversation-select"
          value={currentId ?? ''}
          disabled={thinking || conversations === null}
          onChange={(event) => {
            setConfirming(false);
            setRenaming(null);
            void open(event.target.value || null);
          }}
        >
          <option value="">New conversation</option>
          {(conversations ?? []).map((c) => (
            <option key={c.id} value={c.id}>{c.title ?? 'Untitled conversation'}</option>
          ))}
        </select>
        <button type="button" className="btn" disabled={thinking || currentId === null} onClick={() => { setConfirming(false); newConversation(); }}>New</button>
        {currentId ? (
          <>
            <button type="button" className="btn" disabled={thinking || renaming !== null} onClick={() => { setRenameNote(null); setRenaming(conversations?.find((c) => c.id === currentId)?.title ?? ''); }}>Rename</button>
            <button type="button" className="btn" disabled={thinking || flow.busy} onClick={() => setConfirming(true)}>Delete</button>
          </>
        ) : null}
        <span className="sync-status" role="status" aria-live="polite" aria-label={`Sync status: ${SYNC_LABEL[syncStatus]}`}>
          {SYNC_LABEL[syncStatus]}
          {syncStatus === 'offline' ? <> <button type="button" className="btn-link" onClick={() => void sync()}>Retry now</button></> : null}
        </span>
      </div>
      <ConversationSearch disabled={thinking} onOpen={(id) => { setConfirming(false); setRenaming(null); void open(id); }} />
      {renaming !== null && currentId ? (
        <form
          className="notice rename-form"
          aria-label="Rename this conversation"
          onSubmit={(event) => {
            event.preventDefault();
            const title = renaming.trim();
            if (!title) return;
            renameCurrent(title)
              .then(() => { setRenaming(null); setRenameNote('Renamed.'); })
              .catch((error: unknown) => setRenameNote(error instanceof ApiError ? error.message : 'Something went wrong.'));
          }}
        >
          <label htmlFor="conversation-title">New name</label>
          <input id="conversation-title" maxLength={80} required value={renaming} onChange={(e) => setRenaming(e.target.value)} />
          <button type="submit" className="btn btn-primary" disabled={renaming.trim() === ''}>Save</button>{' '}
          <button type="button" className="btn" onClick={() => setRenaming(null)}>Cancel</button>
        </form>
      ) : null}
      {renameNote ? <p className="notice" role="status">{renameNote}</p> : null}
      {confirming ? (
        <div className="notice" role="alertdialog" aria-label="Delete this conversation?">
          <p>Delete this conversation and all its messages permanently? This cannot be undone.</p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={flow.busy}
            onClick={() => void flow.start('delete this conversation', async () => { await removeCurrent(); setConfirming(false); flow.setMessage('The conversation was deleted.'); })}
          >
            Delete permanently
          </button>{' '}
          <button type="button" className="btn" onClick={() => { setConfirming(false); flow.cancel(); }}>Keep it</button>
          <ReauthForm flow={flow} id="conversation-reauth-password" />
        </div>
      ) : null}
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}

      {dataNotice ? <p className="notice">{dataNotice}</p> : null}

      <div className="thread">
        {messages.length === 0 ? (
          <div className="thread-empty">
            <StatePanel
              visual={<span className="state-mark" aria-hidden="true"><ChatIcon /></span>}
              title="Your conversation will live here"
              description="This conversation is kept on your server, visible only to your account. The assistant only knows what is shown here."
            />
          </div>
        ) : (
          <ol className="thread-list" aria-label="Conversation">
            {messages.map((message) => (
              <MessageBubble key={message.id} message={message} canAct={!thinking} onRetry={() => void retry().then(refresh)} onDiscard={() => setDraft((d) => (d ? `${discard()}\n${d}` : discard()))} />
            ))}
            {thinking ? (
              <li className="thinking" role="status" aria-live="polite">
                <span className="thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                Thinking…
              </li>
            ) : null}
          </ol>
        )}
        <div ref={endRef} />
      </div>

      {blocked ? (
        <p className="notice" role="status">
          {blocked.message}{' '}
          {blocked.recheck ? <button type="button" className="btn-link" onClick={refresh}>Check again</button> : null}
        </p>
      ) : null}
      {hasFailed && !thinking ? <p className="notice" role="status">Retry or edit the message above before sending another.</p> : null}

      <SpecialistPicker value={specialist} onChange={setSpecialist} />
      <form className={canType ? 'composer panel' : 'composer panel is-disabled'} onSubmit={submit}>
        <label className="visually-hidden" htmlFor="message">Message</label>
        <textarea
          id="message"
          rows={Math.min(6, Math.max(1, draft.split('\n').length))}
          placeholder={canType ? 'Message your assistant' : "Messaging isn't available right now"}
          enterKeyHint="send"
          autoComplete="off"
          disabled={!canType}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {thinking ? (
          <button type="button" className="btn" onClick={cancel}>Stop</button>
        ) : (
          <button type="submit" className="btn btn-primary" disabled={!canSend}>Send</button>
        )}
      </form>
    </section>
  );
}
