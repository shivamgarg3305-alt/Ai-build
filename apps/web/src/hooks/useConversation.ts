import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationSummary, ReplySources, ResponseTrace, StoredMessage, SpecialistId } from '@assistant/shared';
import { ApiError, deleteConversation, fetchConversations, fetchMessagesAfter, renameConversation, sendMessage } from '../lib/api';

export interface MessageError {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number | undefined;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** user messages: pending while in flight, failed if the assistant could not answer, sent once answered */
  status: 'pending' | 'sent' | 'failed';
  error?: MessageError | undefined;
  /** assistant messages only */
  incomplete?: boolean;
  trace?: ResponseTrace;
  droppedContext?: number;
  /** F4: the server-assigned position (absent until the server has stored the message). */
  seq?: number;
  /** F4: the id this message is sent with, reused by every retry, so a retry can never store it twice. */
  requestId?: string;
  /** R5: for a reply, the records it drew on (ids only). */
  sources?: ReplySources | undefined;
  /** Principle 25: a user message's chosen role (kept for retries); a reply's recorded role. */
  specialist?: SpecialistId | undefined;
}

/** F4: where this device stands relative to the server's copy. */
export type SyncStatus = 'loading' | 'synced' | 'syncing' | 'offline';

const SYNC_INTERVAL_MS = 30_000;

/** A request id the server accepts ([A-Za-z0-9_-]{8,64}), from the browser's CSPRNG. */
function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

const fromStored = (m: StoredMessage): ChatMessage => ({
  id: m.id,
  role: m.role,
  content: m.content,
  status: 'sent',
  seq: m.seq,
  ...(m.role === 'assistant' && !m.complete ? { incomplete: true } : {}),
  ...(m.sources ? { sources: m.sources } : {}),
  ...(m.specialist ? { specialist: m.specialist.id } : {}),
});

/** Stored messages merged into the thread: each server message once (by id), in server order, local pending/failed last. */
function merge(current: ChatMessage[], incoming: StoredMessage[]): ChatMessage[] {
  const known = new Set(current.map((m) => m.id));
  const added = incoming.filter((m) => !known.has(m.id)).map(fromStored);
  if (added.length === 0) return current;
  const stored = [...current.filter((m) => m.seq !== undefined), ...added].sort((a, b) => a.seq! - b.seq!);
  return [...stored, ...current.filter((m) => m.seq === undefined)];
}

/**
 * The owner's conversations as this device shows them. The SERVER owns them (F2.4): each send carries only the new
 * message, the conversation id and a request id; the server loads the history itself.
 *
 * F4:
 *  - the owner's conversations are listed, can be switched, and a new one can be started;
 *  - every message has a server sequence number; this device keeps the highest one it has seen and asks the server
 *    for anything newer (on focus, and every 30 seconds while visible), so messages written on another device appear;
 *  - a send carries a request id that its retries reuse, so a retry after a lost response never stores it twice;
 *  - a message that could not be answered stays here, marked failed, and is never lost.
 */
export function useConversation() {
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [thinking, setThinking] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('loading');
  const messagesRef = useRef<ChatMessage[]>([]);
  const currentRef = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const counter = useRef(0);
  messagesRef.current = messages;
  currentRef.current = currentId;

  const lastSeq = () => messagesRef.current.reduce((max, m) => (m.seq !== undefined && m.seq > max ? m.seq : max), 0);

  const refreshList = useCallback(async () => {
    try {
      const list = await fetchConversations();
      if (mounted.current) setConversations(list);
    } catch {
      // the list is refreshed again on the next sync
    }
  }, []);

  /** Pulls every message newer than this device's last seq, page by page. Safe to repeat. */
  const pull = useCallback(async (conversationId: string, from: number): Promise<StoredMessage[]> => {
    const all: StoredMessage[] = [];
    let after = from;
    for (let page = 0; page < 50; page++) {
      const delta = await fetchMessagesAfter(conversationId, after);
      all.push(...delta.messages);
      if (!delta.hasMore || delta.messages.length === 0) break;
      after = delta.messages.at(-1)!.seq;
    }
    return all;
  }, []);

  const open = useCallback(
    async (conversationId: string | null) => {
      if (controllerRef.current) return; // never switch while a message is in flight
      setCurrentId(conversationId);
      currentRef.current = conversationId;
      setMessages([]);
      messagesRef.current = [];
      if (!conversationId) {
        setSyncStatus('synced');
        return;
      }
      setSyncStatus('syncing');
      try {
        const stored = await pull(conversationId, 0);
        if (!mounted.current || currentRef.current !== conversationId) return;
        setMessages(stored.map(fromStored));
        setSyncStatus('synced');
      } catch {
        if (mounted.current && currentRef.current === conversationId) setSyncStatus('offline');
      }
    },
    [pull],
  );

  const sync = useCallback(async () => {
    const id = currentRef.current;
    void refreshList();
    if (!id || controllerRef.current) return;
    setSyncStatus('syncing');
    try {
      const incoming = await pull(id, lastSeq());
      if (!mounted.current || currentRef.current !== id) return;
      setMessages((current) => merge(current, incoming));
      setSyncStatus('synced');
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.code === 'not_found') {
        // deleted on another device
        setCurrentId(null);
        currentRef.current = null;
        setMessages([]);
        setSyncStatus('synced');
        return;
      }
      setSyncStatus('offline');
    }
  }, [pull, refreshList]);

  useEffect(() => {
    mounted.current = true;
    (async () => {
      try {
        const list = await fetchConversations();
        if (!mounted.current) return;
        setConversations(list);
        // Never overwrite a thread the owner has already started on this page.
        if (list[0] && messagesRef.current.length === 0 && !currentRef.current) await open(list[0].id);
        else setSyncStatus('synced');
      } catch {
        if (mounted.current) {
          setConversations([]);
          setSyncStatus('offline'); // the page still works; a new conversation starts with the next message
        }
      }
    })();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    // F7: the connection came back: catch up at once instead of waiting for the next 30-second tick.
    const onOnline = () => void sync();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onOnline);
    const timer = window.setInterval(onVisible, SYNC_INTERVAL_MS);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(timer);
      controllerRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = useCallback(
    async (message: ChatMessage) => {
      const controller = new AbortController();
      controllerRef.current = controller;
      setThinking(true);
      try {
        const reply = await sendMessage(message.content, currentRef.current, message.requestId!, controller.signal, message.specialist);
        if (!mounted.current) return;
        setCurrentId(reply.conversationId);
        currentRef.current = reply.conversationId;
        setMessages((current) => [
          ...current.map((m) => (m.id === message.id ? { ...m, status: 'sent' as const, error: undefined, seq: reply.seq.user } : m)),
          {
            id: reply.message.id,
            role: 'assistant' as const,
            content: reply.message.content,
            status: 'sent' as const,
            seq: reply.seq.reply,
            incomplete: !reply.complete,
            trace: reply.trace,
            ...(reply.sources ? { sources: reply.sources } : {}),
            ...(reply.specialist ? { specialist: reply.specialist.id } : {}),
            ...(reply.context.truncated ? { droppedContext: reply.context.dropped } : {}),
          },
        ]);
        setSyncStatus('synced');
        void refreshList();
      } catch (caught) {
        if (!mounted.current) return;
        const error = caught instanceof ApiError ? caught : new ApiError('unknown', 'Something went wrong. Please try again.', undefined, { retryable: true });
        const failure: MessageError = { code: error.code, message: error.message, retryable: error.retryable, retryAfterSeconds: error.retryAfterSeconds };
        setMessages((current) => current.map((m) => (m.id === message.id ? { ...m, status: 'failed' as const, error: failure } : m)));
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        if (mounted.current) setThinking(false);
      }
    },
    [refreshList],
  );

  const send = useCallback(
    async (text: string, specialist?: SpecialistId) => {
      const content = text.trim();
      if (!content || controllerRef.current) return;
      const user: ChatMessage = { id: `u${++counter.current}`, role: 'user', content, status: 'pending', requestId: newRequestId(), ...(specialist && specialist !== 'general' ? { specialist } : {}) };
      setMessages((current) => [...current, user]);
      messagesRef.current = [...messagesRef.current, user];
      await run(user);
    },
    [run],
  );

  /** Sends the failed message again with the SAME request id: if the first attempt was in fact stored, the server
   *  returns that stored reply instead of storing a second copy. */
  const retry = useCallback(async () => {
    const failed = messagesRef.current.find((m) => m.status === 'failed');
    if (!failed || controllerRef.current) return;
    setMessages((current) => current.map((m) => (m.id === failed.id ? { ...m, status: 'pending' as const, error: undefined } : m)));
    await run(failed);
  }, [run]);

  /** Removes the failed message and hands its text back so the user can edit it (a new send gets a new request id). */
  const discard = useCallback((): string => {
    const failed = messagesRef.current.find((m) => m.status === 'failed');
    if (!failed) return '';
    setMessages((current) => current.filter((m) => m.id !== failed.id));
    return failed.content;
  }, []);

  const cancel = useCallback(() => controllerRef.current?.abort(), []);

  /** Deletes the current conversation (sensitive: may throw reauth_required for the caller to handle). */
  const removeCurrent = useCallback(async () => {
    const id = currentRef.current;
    if (!id) return;
    await deleteConversation(id);
    if (!mounted.current) return;
    setCurrentId(null);
    currentRef.current = null;
    setMessages([]);
    await refreshList();
  }, [refreshList]);

  /**
   * F7: renames the current conversation, but only if its title is still the one this device shows; a rename made
   * meanwhile on another device is never silently overwritten (the server answers stale_version and the list reloads).
   */
  const renameCurrent = useCallback(
    async (title: string) => {
      const id = currentRef.current;
      if (!id) return;
      const shown = conversations?.find((c) => c.id === id)?.title ?? null;
      try {
        await renameConversation(id, title, shown);
      } finally {
        await refreshList();
      }
    },
    [conversations, refreshList],
  );

  return {
    conversations,
    currentId,
    messages,
    thinking,
    syncStatus,
    hasFailed: messages.some((m) => m.status === 'failed'),
    send,
    retry,
    discard,
    cancel,
    open,
    newConversation: () => void open(null),
    sync,
    removeCurrent,
    renameCurrent,
  };
}
