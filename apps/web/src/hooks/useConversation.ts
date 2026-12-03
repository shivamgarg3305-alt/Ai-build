import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResponseTrace } from '@assistant/shared';
import { ApiError, fetchCurrentConversation, sendMessage } from '../lib/api';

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
}

/**
 * The conversation as the browser shows it (F2.4: the SERVER owns it). On mount the owner's most recent stored
 * conversation is loaded; each request sends only the new message and the conversation's id, and the server loads the
 * history itself. A message that could not be answered is not stored by the server; it stays here, marked failed, so
 * it is never lost.
 */
export function useConversation() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [thinking, setThinking] = useState(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  const controllerRef = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const counter = useRef(0);
  const conversationRef = useRef<string | null>(null);
  messagesRef.current = messages;

  useEffect(() => {
    mounted.current = true;
    const loading = new AbortController();
    fetchCurrentConversation(loading.signal)
      .then((stored) => {
        // Never overwrite a thread the owner has already started in this page.
        if (!mounted.current || !stored.conversation || messagesRef.current.length > 0 || conversationRef.current) return;
        conversationRef.current = stored.conversation.id;
        setMessages(
          stored.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            status: 'sent' as const,
            ...(m.role === 'assistant' && !m.complete ? { incomplete: true } : {}),
          })),
        );
      })
      .catch(() => {
        // Not loaded (offline, signed out): the page still works and a new conversation starts with the next message.
      });
    return () => {
      mounted.current = false;
      loading.abort();
      controllerRef.current?.abort();
    };
  }, []);

  const run = useCallback(async (content: string, userId: string) => {
    const controller = new AbortController();
    controllerRef.current = controller;
    setThinking(true);
    try {
      const reply = await sendMessage(content, conversationRef.current, controller.signal);
      if (!mounted.current) return;
      conversationRef.current = reply.conversationId;
      setMessages((current) => [
        ...current.map((m) => (m.id === userId ? { ...m, status: 'sent' as const, error: undefined } : m)),
        {
          id: reply.message.id,
          role: 'assistant' as const,
          content: reply.message.content,
          status: 'sent' as const,
          incomplete: !reply.complete,
          trace: reply.trace,
          ...(reply.context.truncated ? { droppedContext: reply.context.dropped } : {}),
        },
      ]);
    } catch (caught) {
      if (!mounted.current) return;
      const error = caught instanceof ApiError ? caught : new ApiError('unknown', 'Something went wrong. Please try again.', undefined, { retryable: true });
      const failure: MessageError = { code: error.code, message: error.message, retryable: error.retryable, retryAfterSeconds: error.retryAfterSeconds };
      setMessages((current) => current.map((m) => (m.id === userId ? { ...m, status: 'failed' as const, error: failure } : m)));
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      if (mounted.current) setThinking(false);
    }
  }, []);

  const send = useCallback(
    async (text: string) => {
      const content = text.trim();
      if (!content || controllerRef.current) return;
      const user: ChatMessage = { id: `u${++counter.current}`, role: 'user', content, status: 'pending' };
      const next = [...messagesRef.current, user];
      setMessages(next);
      await run(content, user.id);
    },
    [run],
  );

  /** Sends the failed message again. Safe: a failed request stored nothing on the server. */
  const retry = useCallback(async () => {
    const failed = messagesRef.current.find((m) => m.status === 'failed');
    if (!failed || controllerRef.current) return;
    const next = messagesRef.current.map((m) => (m.id === failed.id ? { ...m, status: 'pending' as const, error: undefined } : m));
    setMessages(next);
    await run(failed.content, failed.id);
  }, [run]);

  /** Removes the failed message and hands its text back so the user can edit it. */
  const discard = useCallback((): string => {
    const failed = messagesRef.current.find((m) => m.status === 'failed');
    if (!failed) return '';
    setMessages((current) => current.filter((m) => m.id !== failed.id));
    return failed.content;
  }, []);

  const cancel = useCallback(() => controllerRef.current?.abort(), []);

  return { messages, thinking, hasFailed: messages.some((m) => m.status === 'failed'), send, retry, discard, cancel };
}
