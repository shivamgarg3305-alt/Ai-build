# Conversations and synchronisation (F4)

EVIE keeps one permanent, server-owned conversation history for its single owner. Every authorised device (web today; Android later) reads and writes the same history through the same API. The server is the only authority: devices never send history, only their new message.

Code:

- `apps/api/src/assistant/conversations.ts` (store)
- `apps/api/src/assistant/exchange-requests.ts` (retries)
- `apps/api/src/routes/v1/assistant.ts`
- `apps/web/src/hooks/useConversation.ts`
- Migration `0013_conversation_sync.sql`

Tests:

- `apps/api/test/f4-conversations-sync.test.ts`
- `apps/web/src/pages/f4-conversations.test.tsx`

## API (owner session; cookie and CSRF as everywhere)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/assistant/respond` | `{message, conversationId?, clientRequestId?}`. With no `conversationId`, a new conversation is created with the first message, titled from it. Returns the reply, the conversation id, `seq: {user, reply}` and `replayed`. |
| `GET` | `/api/v1/assistant/conversations` | The owner's conversations, most recently active first: `id, title, createdAt, updatedAt, messageCount, lastSeq`. |
| `GET` | `/api/v1/assistant/conversations/current` | The most recent conversation with its messages (kept from F2.4). |
| `GET` | `/api/v1/assistant/conversations/:id` | One conversation with its messages (kept from F2.4). |
| `GET` | `/api/v1/assistant/conversations/:id/messages?after=N&limit=M` | **Delta sync**: messages with `seq > N`, in order, a page at a time (`limit` 1–200, default 100), plus `lastSeq` and `hasMore`. |
| `PATCH` | `/api/v1/assistant/conversations/:id` | `{title}` (1–80 characters), with an optional `expectedTitle` (F7, `null` for untitled): if the title has changed since, 409 `stale_version`. The title is not written to the audit log; the rename event is. |
| `DELETE` | `/api/v1/assistant/conversations/:id` | Deletes the conversation and its messages. Needs a password proof within the last 10 minutes. |

Another owner's conversation, a missing one and a malformed id all get the same 404 with no data.

## Search and earlier conversations as context (R5)

- **Search:** `GET /assistant/search?q=` searches every live conversation (owner session). With encrypted storage it covers the newest messages within the search limits (`limited`).
- **EVIE's use of earlier conversations:** only with the owner's `read` permission on `conversations`, at most four labelled lines per reply. The owner's past statements may have changed; EVIE's earlier replies are not evidence.
- Details: [REASONING.md](REASONING.md).

## Ordering

Every message has a **server-assigned, per-conversation sequence number** `seq` (1, 2, 3, …). It is the authoritative order and the sync cursor. The database enforces it:

- A new message's `seq` must be exactly the next one, or is assigned by the database.
- The unique index forbids two messages with one number.
- A number never changes once assigned.

An exchange (the owner's message and the reply) is stored in **one atomic batch**, so the reply is always the number right after its message, even when two devices send at once (tested with ten concurrent sends). Messages that existed before F4 were numbered in their existing order by the migration, without being changed.

## Synchronisation (implemented: server-mediated, between the owner's devices)

A device keeps the highest `seq` it has seen per conversation and asks for anything newer:

1. `GET /conversations` shows which conversations changed (`updatedAt`, `lastSeq`).
2. `GET /conversations/:id/messages?after=<lastSeq>` returns exactly the new messages. The same cursor always returns the same page, so a repeated or interrupted pull is harmless. The device merges messages by id, so nothing is shown twice.
3. A deleted conversation returns 404 and disappears from the list. Devices treat that as "deleted".

The web client pulls when the window regains focus and every 30 seconds while visible, and shows its state: *Up to date*, *Syncing…*, or *Not synced: will retry* with a retry button. This is tested between two sessions of the same owner (laptop and phone) against one server.

**Not implemented:**

- push notifications (devices poll);
- offline writing (a message is sent when it is written; an unanswered one stays on the device, marked failed, with Retry);
- deletion tombstones (absence means deleted).

There is **no cloud sync service**: synchronisation goes through the one EVIE server. Hosting it remotely is behind the existing hosting decision gate.

## Duplicate-safe retries

Each send carries a `clientRequestId` that the client reuses for every retry of that message (the web client uses 128 random bits).

| Situation | Result |
|---|---|
| First request with an id | claims it and is answered normally |
| Retry after success (the response was lost) | `replayed: true` with the **stored** reply and sequence numbers; no second provider call, nothing stored twice |
| Same id while the first is still being answered | `409 request_in_progress` (retryable) |
| Retry after a failure | reclaims the id and is answered |
| First request interrupted (server stopped) | after the stale limit (provider timeout × attempts + back-off + 60 s), a retry reclaims it |
| An old worker that wakes after its claim was taken over | stores nothing (the store is conditional on holding the current claim) |
| Same id with a different message or conversation | `409 request_id_reused` |

The request row and its completion are written in the same batch as the messages. Rows hold ids, hashes, status and counts, **never message text**. A completed row can no longer change.
