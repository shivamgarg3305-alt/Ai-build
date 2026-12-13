# The EVIE archive format (independent of EVIE)

EVIE Main Plan, Reliability and continuity (R4): *a documented independent archive format*. This document is enough to read an EVIE archive with no EVIE software, server, database or key. `scripts/read-evie-archive.mjs` does exactly what it describes, using only Node.js built-ins, and is tested against real exports (`apps/api/test/r4-archive.test.ts`).

## Files

| File | `content` | What it holds |
| --- | --- | --- |
| `evie-archive-<date>.encrypted.json` | `evie-archive` | **The whole archive:** memories, life records and links, every conversation and message, standing preferences, and (F6) the knowledge library with every version |
| `evie-memories-<date>.encrypted.json` | `evie-memory-export` | Memories only (F5) |
| `evie-life-<date>.encrypted.json` | `evie-life-export` | Life records and links only (F6) |
| `…-PLAINTEXT.json` | (no envelope) | The same JSON as inside the envelope, readable. Only made by a deliberate owner action (typed confirmation). |

All are UTF-8 JSON. Times are ISO 8601 in UTC (`2026-12-10T09:00:00.000Z`). Ids are opaque strings (UUIDs).

## Encryption (the envelope)

```json
{ "format": "evie-encrypted-export", "formatVersion": 1, "content": "evie-archive",
  "kdf": "PBKDF2-SHA256", "iterations": 600000, "salt": "…", "nonce": "…", "ciphertext": "…" }
```

- `salt` (16 bytes), `nonce` (12 bytes) and `ciphertext` are **base64url without padding**.
- **Key:** PBKDF2 with HMAC-SHA-256 over the UTF-8 export passphrase, with `salt` and `iterations`, giving a 32-byte key. `iterations` is at least 600,000; a reader should refuse more than 10,000,000.
- **Cipher:** AES-256-GCM with `nonce` and a 16-byte tag at the **end** of `ciphertext`.
- **Associated data:** the UTF-8 bytes of this JSON array, written with no spaces:
  `["evie.export.v1", format, formatVersion, content, kdf, iterations, salt]`,
  for example `["evie.export.v1","evie-encrypted-export",1,"evie-archive","PBKDF2-SHA256",600000,"<salt>"]`.
  Changing any header field makes decryption fail.
- **Plaintext:** the JSON document described below.

The passphrase is chosen by the owner at export time. It is not the account password, and no server key is involved, so the file opens anywhere with the passphrase alone. **A lost passphrase cannot be recovered.**

## The whole archive (`evie-archive`, version 1)

```text
{ format: "evie-archive", formatVersion: 1, exportedAt, ownerId,
  memory:        an evie-memory-export document (below), unchanged
  life:          an evie-life-export document (below), unchanged
  conversations: [ { id, title (or null), createdAt, updatedAt, archivedAt (or null),
                     messages: [ { id, seq, role, content, metadata, createdAt } ] } ]
  preferences:   [ { id, text, createdAt } ]
  library:       [ { id, kind, title, mediaType, excludedFromRetrieval, createdAt, updatedAt,
                     versions: [ { version, change, content, sourceName, sizeBytes, recordedAt,
                                   original? } ] } ]   (F6; optional)
                 original (F6, optional, version 1 of an imported PDF or Word file only):
                   { type: "application/pdf" | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                           | "image/png" | "image/jpeg",
                     base64: the original file, standard base64 }
  goalReviews:   [ { id, kind, period, timeZone, observations (or null), snapshot: { completed, ongoing,
                     notCompletedInPeriod, paused, cancelled: [goal ids] }, recordedAt } ]   (Principle 16; optional)
  reminders:     [ { id, source: "owner", status: "scheduled" | "completed" | "cancelled", date, time, timeZone,
                     createdAt, updatedAt,
                     versions: [ { version, change: "created" | "edited" | "completed" | "cancelled", status, text,
                                   date, time, timeZone, recordedAt } ],
                     delivery: { outcome: "sent" | "missed", at, late } or null } ]   (R6; optional)
  sha256 }
```

- **Messages** are in conversation order: `seq` is 1, 2, 3, … with no gaps.
  - `role` is `user`, `assistant`, `system` or `tool`.
  - `metadata` is an object; `complete: false` marks a reply that was cut off.
- **`ownerId`** is the id on the host that made the export. A new host has a different one.

### Memories (`evie-memory-export`, version 1)

`{ format, formatVersion: 1, exportedAt, ownerId, memories: [ … ], sha256 }`

Each memory:

- **Fields:** `id`, `category`, `status`, `content`, `subject`, `attribute`, `excludedFromRetrieval`, `sharing`, `version`, `createdAt`, `updatedAt`, `erasedAt`.
  - `status` is `candidate`, `active`, `outdated`, `disputed`, `rejected` or `deleted`.
  - `sharing` is `private` or `family`.
- **`versions`:** the full history, oldest first. Each version has:
  - `version`, `content`, `change`, `reason`, `recordedAt`;
  - `eventTime`: `{ value, precision }` or null;
  - `evidence`: `{ kind, confidence, source: { type, ref } or null, conversationId, messageId, basis: [ids] }`;
  - `erased`.
- **`current`:** the latest version.
- **`conflicts`:** ids of live memories that contradict this one.

Deleted and rejected memories are **tombstones**: their content is erased, and only ids, kinds and times remain.

### Life records (`evie-life-export`, version 1)

`{ format, formatVersion: 1, exportedAt, ownerId, entities: [ … ], links: [ … ], sha256 }`

- **Entities:**
  - fields: `id`, `type`, `status`, `title`, `excludedFromRetrieval`, `sharing`, `version`, `createdAt`, `updatedAt`, `erasedAt`;
  - `versions` (oldest first), each with `title`, `details` (type-specific object), `note`, `evidence` (with a readable `label`), `effectiveTime` (`{ value, precision, end }` or null), `recordedAt`, `change` and `erased`;
  - `states`: the life history with corrections applied;
  - `links` and `relatedDecisions`: empty here (the links are listed once, below).
- **Links:**
  - fields: `id`, `from` and `to` (each `{ kind: "entity" | "memory", id, title, type, status }`), `relation`, `status`, `note`, `evidence`, `supersedes` (an earlier link this one corrected), `contradictions`, `createdAt`, `updatedAt`;
  - `status` is `active`, `outdated`, `disputed`, `superseded` or `deleted`.

### Evidence kinds

| Kind | Meaning |
| --- | --- |
| `owner_stated` | The owner said so. |
| `source_documented` | From a document. `source.ref` is its citation. |
| `observed` | Noted in a conversation. |
| `ai_interpretation` | An interpretation by EVIE, **not the owner's words**. `basis` lists the records it rests on. |
| `assumption` | Not confirmed. |

`confidence` is `low`, `medium`, `high` or `verified`. `precision` is `instant`, `day`, `month`, `year` or `approximate`. A missing date means **unknown**, never invented.

## Integrity

Each checksum is a lowercase hex SHA-256 over the UTF-8 bytes of `JSON.stringify(...)`, with keys in the order the file has them:

| Document | `sha256` covers |
| --- | --- |
| memory export | `memories` |
| life export | `{"entities": entities, "links": links}` |
| whole archive | `{"memory": memory.sha256, "life": life.sha256, "conversations": conversations, "preferences": preferences}`, plus `"library": library` at the end when the archive has one (F6; archives made before F6 have none), then `"goalReviews": goalReviews` when present (Principle 16), then `"reminders": reminders` when present (R6) |

A reader checks all three. EVIE's import refuses an archive whose checksum does not match.

## Reading one

```bash
node scripts/read-evie-archive.mjs evie-archive-2026-12-10.encrypted.json archive.json
```

It asks for the passphrase hidden (or reads `EVIE_EXPORT_PASSPHRASE`), checks every checksum, writes the readable `archive.json` (mode 0600, never overwriting), and prints counts. **The output is readable:** keep it as safe as the passphrase.

## Restoring one into EVIE

Restoring an archive is a host command on a **new** installation (docs/CONTINUITY.md, RUNBOOKS.md runbook 9):

```bash
npm run continuity:archive -w @assistant/api -- verify <file>
```

```bash
npm run continuity:archive -w @assistant/api -- import <file>
```

- **What `import` requires:**
  - the server stopped;
  - the owner registered on the new host;
  - nothing yet in its memories, life records, links, conversations or preferences;
  - the owner's password and a typed confirmation.
- **How it writes:** every record is replayed through the database's own rules (versions in order, then status, exclusion and sharing), encrypted under the new host's keys. It is **one atomic batch**: refused or interrupted, nothing is written.
- **Not imported:**
  - tombstones (deleted content is gone);
  - everything that belongs to a host rather than to the archive: the account and password, sessions, devices, recovery codes, keys, audit history, family accounts, integrations, actions, notifications and settings. Set these up again on the new host.
  - owner reminders (R6) that the new host's own deletion journal records as erased (an archive exported before the erasure still holds them); counted as `skipped.erasedReminders`. Erased reminders are never exported in the first place.
- **Reminders (R6):** each is validated before anything is written (contiguous versions starting with `created`, `edited` in between, `completed` or `cancelled` only last, the current state equal to the last version, real dates, known time zones, text of 1 to 500 characters, no repeated id) and replayed through the database's own rules with its text sealed under the new host's keys. A reminder whose current date and time was already **sent** on the old host is recorded as sent there (`previous_host`), so it is not sent again; one recorded as **missed** stays missed. A host that already has reminders is not empty, so an archive can never be imported over them.
  - Records marked shareable keep that mark, but no family member has access until the owner creates family accounts on the new host.
- **Tested:** export, then import on a new host (plaintext, and encrypted and committed), then export again gives every live record identical: `apps/api/test/r4-archive.test.ts`.
