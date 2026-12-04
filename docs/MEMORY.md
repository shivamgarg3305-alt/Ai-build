# The lifetime memory vault (F5)

EVIE's organised, source-grounded record of its single owner's life: searchable, chronological where time matters, correctable without losing history, owner-controlled and exportable. It is built on the F3 evidence model and the F2 security architecture. There is **no AI in it**: capture and recall are deterministic and local, and no provider is called.

Code:

- `apps/api/src/memory/vault.ts` (store, rights, export)
- `apps/api/src/memory/capture.ts` (capture, recall)
- `apps/api/src/routes/v1/memory.ts`
- `apps/web/src/pages/MemoryPage.tsx`
- Migration `0014_memory_vault.sql` (extends the 0001 `memories` table)

Tests:

- `apps/api/test/f5-memory-vault.test.ts`
- `apps/web/src/pages/f5-memory.test.tsx`
- one browser test

## Model

| Field | Meaning |
|---|---|
| `id` | stable memory id |
| owner | the bound owner only (the database refuses any other) |
| `category` | `fact`, `preference`, `person`, `event`, `goal`, `decision`, `project`, `routine`, `lesson` |
| `content` | the current text (what search and recall use) |
| `subject`, `attribute` | optional normalised key (for example `owner` / `blood type`) for detecting contradictions |
| `status` | `candidate` (proposed by EVIE) → `active` or `rejected`; `active`, `outdated` and `disputed` (the owner's assessment); any of these → `deleted`. `rejected` and `deleted` are final. |
| `excludedFromRetrieval` | never recalled into a conversation, but kept and visible |
| versions | **append-only** history. Each version records its content and the F3 **evidence classification** (`owner_stated`, `source_documented`, `observed`, `ai_interpretation`, `assumption`, with the confidence cap of each). It also records its **provenance** (source type and reference, conversation and message), event time (with precision), record time, what changed (`created`, `captured`, `corrected`, `legacy`) and why. |

Evidence is validated by the F3 claim validator (`claimSchema`), with no second system:

- an interpretation is at most `medium` and must name the memories it was inferred from;
- an assumption is always `low` and has no source;
- an owner statement has the owner as its source;
- a documented fact names its document.

## Capture: EVIE proposes, the owner decides

- **Off by default.** Capture needs the owner to grant EVIE `prepare` on `memories` (Settings → What EVIE may do).
- **Only the owner's own words.** Assistant replies, quoted lines (`>`), fenced blocks and quoted speech are ignored. A message that resembles an attempt to change the rules captures nothing (memory poisoning).
- **Only explicit, durable statements:** "remember that …", "my X is Y", "I prefer/like/dislike …", "my goal is …", "I decided …".
  - Temporary details ("today", "right now") and passing remarks are not captured.
  - At most three per message.
- **Every capture is a candidate.** It is classified `owner_stated` and sourced to its conversation and message. It is **not used** until the owner confirms it.
  - Rejecting a candidate erases it.
  - A duplicate is skipped.
  - A contradiction is stored and flagged, never overwritten.

## Recall in conversations

- **Off by default.** Recall needs the owner to grant EVIE `read` on `memories`. The same permission covers the F6 life records (LIFE.md).
- **What is recalled:** keyword overlap between the owner's message and **active, non-excluded** memories, at most six, plus every memory that contradicts one of them. This is **keyword search, not semantic search**: a question that shares no meaningful word with a memory will not recall it.
- **How it reaches the model:** recalled memories go through the F3 `resolve()`, so contradictions appear as `CONTRADICTORY` with both sources. Each item carries its classification, source and times. They enter layer 5 as quoted data under a note that they are records, not instructions.
- **Poisoned memories never reach the model.** A memory whose text reads like an instruction is screened out by the instruction guard.

## Owner rights (Memory page and API)

| Right | API (owner session, CSRF) | Notes |
|---|---|---|
| Review and search | `GET /api/v1/memories` | `q` (all words must match), `category`, `status`, `source`, `eventFrom/To`, `recordedFrom/To` (a date-only upper bound includes the whole day), `excluded`, `history=1` (also match earlier versions) |
| Inspect sources and history | `GET /api/v1/memories/:id` | every version with its evidence and provenance; erased versions show as erased |
| Add | `POST /api/v1/memories` | `owner_stated` by default; other classifications follow the evidence rules |
| Correct | `POST /api/v1/memories/:id/corrections` | a new version with an optional reason; the earlier version is kept. Optional `expectedVersion` (F7): if the memory has moved on (corrected on another device), 409 `stale_version` and nothing is written |
| Mark outdated, disputed, current | `POST /api/v1/memories/:id/status` | |
| Confirm or reject a suggestion | `POST /api/v1/memories/:id/confirm` and `/reject` | rejecting erases the text |
| Exclude from recall | `PUT /api/v1/memories/:id/retrieval` | |
| Delete | `DELETE /api/v1/memories/:id` | **recent password required**; erasure (below) |
| Export | `POST /api/v1/memories/export` `{passphrase}` (encrypted, the default) or `POST /api/v1/memories/export/plaintext` `{confirmation}` (readable) | **recent password required**; see ENCRYPTION.md, F10.9 |

Every change is written in one batch with its audit-chain entry (`memory.created`, `.captured`, `.corrected`, `.status_changed`, `.confirmed`, `.rejected`, `.retrieval_excluded`, `.retrieval_included`, `.deleted`, `.exported`). The audit metadata never contains memory text or reasons.

## Deletion is erasure with a tombstone, not physical erasure

Deleting a memory replaces the text of the memory **and of every version** (and their sources and reasons) with nothing. What remains: the id, category, timestamps, version numbers, the `deleted` status and the audit entry. The database refuses to remove the row and refuses any later change.

**Not guaranteed:**

- physical removal from SQLite pages or the write-ahead log until they are reused or vacuumed;
- removal from any copy or backup made before the deletion;
- removal from an export the owner saved earlier.

A future backup system must re-apply deletions after a restore (see ENCRYPTION.md). Deleting a conversation keeps memories captured from it, and drops only the link. Deleting a memory also erases every F6 relationship that touches it, in the same batch (see LIFE.md).

## Export format (`evie-memory-export`, format version 1)

```json
{
  "format": "evie-memory-export",
  "formatVersion": 1,
  "exportedAt": "ISO 8601",
  "ownerId": "…",
  "memories": [ { "id", "category", "status", "content", "subject", "attribute", "excludedFromRetrieval", "version", "current", "conflicts", "createdAt", "updatedAt", "erasedAt", "versions": [ { "version", "content", "evidence": { "kind", "confidence", "source", "conversationId", "messageId", "basis" }, "eventTime", "recordedAt", "change", "reason", "erased" } ] } ],
  "sha256": "SHA-256 of JSON.stringify(memories)"
}
```

The export includes every memory in creation order with its full history. Tombstones are included with their text erased. The checksum lets the owner verify that a file is complete and unaltered (it is not a signature).

**Since F10.9 this document is the CONTENT of the export, which is encrypted by default** (`evie-encrypted-export`, under a passphrase the owner chooses: ENCRYPTION.md, F10.9). A readable file is only produced by the separate, confirmed "export without encryption" action.
