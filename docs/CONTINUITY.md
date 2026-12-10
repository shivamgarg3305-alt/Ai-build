# Reliability and continuity (Main Plan R4, planned as F11)

The approved scope (EVIE Main Plan, phase "Reliability and continuity"):

- provider migration drills (AI and host);
- tested restore from backup only;
- a documented independent archive format;
- cost monitoring;
- an emergency recovery runbook.

Acceptance:

- a full restore onto a new host from export only;
- an AI provider swap with the archive intact;
- recorded drills.

Everything below runs on **synthetic data**, locally, on Node and SQLite. No host has been chosen (gate H) and no AI provider is approved (gate G-AI), so "new host" means a fresh installation on another directory or machine, and "provider swap" means stand-in providers behind the same interface.

## Requirements and evidence

| Requirement | Built | Evidence |
| --- | --- | --- |
| **Documented independent archive format** | `evie-archive` v1: memories, life records and links, conversations and messages, preferences, in the existing passphrase envelope. Settings → "Whole archive"; `POST /archive/export` (encrypted) and `/archive/export/plaintext` (typed confirmation). Both need a recent password, are audited with counts only, and are never cached. | [ARCHIVE.md](ARCHIVE.md); `scripts/read-evie-archive.mjs` reads it with Node built-ins only; tests in `apps/api/test/r4-archive.test.ts` |
| **Full restore onto a new host from export only** | `npm run continuity:archive -w @assistant/api -- verify / import <file>`: details below the table. | Export, import on a new host, export again: every live record identical, on a plaintext target and on an encrypted, committed one (`r4-archive.test.ts`). Refusals and an injected bad record leave nothing written. |
| **Tested restore from backup only** | The F10.11 backup and restore (already built), drilled for the worst case: the whole host lost. | `apps/api/test/f10-backup-restore.test.ts`, "R4 drill" (details below). |
| **AI provider swap with the archive intact** | Nothing in the archive depends on the provider (the `AiProvider` interface and registry). | `apps/api/test/r4-drills.test.ts`: provider A, then a different provider B, then none (details below). |
| **Host migration drill** | Paths A (backup) and B (export) of RUNBOOKS.md runbook 9, both drilled as above. | As above. Not on a different hosting provider: no host is chosen (gate H). |
| **Cost monitoring** | `GET /continuity/status` (owner only) and Settings → "Continuity and costs" (details below). | `apps/api/test/r4-status.test.ts`; `apps/web/src/components/r4-continuity.test.tsx` |
| **Emergency recovery runbook** | RUNBOOKS.md runbook 9: what to keep off the host; choosing between backup and export; both procedures; the AI provider; costs. Runbook 8 now points to the import. | Each path is the one the drills perform. |
| **Recorded drills** | `npm run continuity:drills -w @assistant/api` runs the drills and writes `docs/drills/<date>-continuity-drills.md`: each drill, its result, its tests, the commit. | `docs/drills/` |

**The import** (`continuity:archive -- import`):

- It is for a **new** installation: an owner registered, and nothing yet in its memories, life records, links, conversations or preferences.
- It needs an interactive terminal, the owner password, the maintenance lock (server stopped) and a typed confirmation.
- Every record is replayed through the database's own rules (versions in order, then status, exclusion and sharing), encrypted under the new host's keys.
- It is **one atomic batch** with an `archive.imported` audit entry (counts only).

**The backup drill:**

- A new directory gets only the two backup sets. The database, journal, server wrapping key and backup key are all lost.
- The restore uses the offline recovery key and the journal set.
- The new host then signs in, reads the encrypted records under a **new** wrapping key, and its audit chain verifies.

**The provider drill:**

- **Provider B** sees the stored history as context, continues the same conversation with the next sequence numbers, and leaves the archive checksum unchanged.
- **With no provider:** everything stays readable and exportable, and a send is refused with nothing stored.

**The status** reports, as sizes, counts and dates only:

- **Storage:** database size against the 500 MB free-tier planning figure, plus host file, stored-file and backup sizes from the host's own probe.
- **AI:** requests and tokens today and over 30 days, against the configured daily limits.
- **Paid services:** none.
- **Latest events:** the last complete backup, export, import and restore.
- **Warnings:**
  - 80% of a budget;
  - no backup, or one more than 7 days old;
  - backups not configured;
  - no export yet.

## The rest of the continuity requirements (already built, unchanged)

The owner's R4 brief also lists these; they were built in earlier phases and are kept, not rebuilt:

- **Recovery after interrupted operations:**
  - a backup crashing at any boundary never leaves a restorable partial set;
  - an interrupted restore is finished or abandoned by `restore-recover`;
  - the encryption backfill and re-key resume;
  - every write that spans tables is one atomic batch;
  - an interrupted exchange is reclaimed, never duplicated (F4);
  - an action with an unknown outcome is marked for reconciliation (F9);
  - the archive import is atomic.
- **Consistent session and data state after failures:**
  - a restore invalidates every session, trusted device, recovery-code set, unfinished action and family session, and resets family passwords;
  - deletions after the backup are re-applied from the journal.
- **Conversation and memory synchronisation:**
  - sequence numbers and delta sync (F4);
  - stale-write protection across devices (F7);
  - idempotent retries (F4).
- **Unavailable services:**
  - the AI provider's states (disabled, missing key, terms not reviewed, rate limited, quota, timeout) are reported clearly, and nothing is stored for a failed send;
  - deletion pauses safely when the journal is unavailable;
  - the status panels say "not measurable" rather than guessing.

## Limits (honest)

- **Not drilled:**
  - a restore onto a different hosting provider (gate H);
  - a swap to a real different AI provider (gate G-AI);
  - Cloudflare Workers and D1, which do not support backup and restore.
- **What an import cannot bring back:** it restores the archive, not the host. The account password, sessions, devices, recovery codes, keys, audit history, integrations, actions, notifications and family accounts are set up again. Deleted records are not in an export.
- **The 500 MB figure** is the plan's assumed free-tier database size, not a verified current limit of any provider.
- **AI usage** is counted, never priced: no paid AI service is configured.
