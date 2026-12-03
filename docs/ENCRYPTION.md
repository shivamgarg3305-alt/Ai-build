# Encryption at rest: design and open decisions (F4)

**Status: not implemented.** Personal content is still stored in plaintext in the database (finding F2.8 / F3; still important, non-blocking). EVIE continues to use **synthetic data only** until this is resolved. This document records the design, and the decisions that must be made **before** implementing it safely. Implementing it now would mean improvising key custody, which is exactly what the F4 brief says not to do.

## What is stored in plaintext today

| Data | Where |
|---|---|
| Conversation messages | `messages.content` (and `metadata`: traces, no content) |
| Conversation titles | `conversations.title` (derived from the first message) |
| Owner preferences | `user_preferences.text` |
| Action payloads and summaries | `action_requests.payload`, `action_requests.summary` |
| Account details | `users.email`, `users.display_name` |
| Device labels | `sessions.device_label`, `trusted_devices.label` (browser and OS names) |

**Not stored in plaintext:**

- passwords (PBKDF2);
- recovery codes and session or device tokens (hashes);
- throttle subjects (HMAC);
- audit metadata (designed without content);
- exchange-request rows (hashes and counts only).

**Not exposed elsewhere** (tested):

- Logs record method, path and status, never message text.
- Error responses carry codes and fixed messages, never content.

## What encryption at rest would protect

It would protect against a copy of the database leaving the server: a stolen disk or backup file, a D1 export, a misplaced copy. It does **not** protect against a compromise of the running server, which must hold the key to answer the owner. It does not protect against script running in the owner's browser either (that is the job of the F2.2 CSP and cookie controls).

## Proposed design

- **Algorithm:** AES-256-GCM through WebCrypto (`crypto.subtle`), which is available identically on Node and Cloudflare Workers. No custom cryptography.
- **Per value:** a random 96-bit nonce. The stored form is `v1:<key version>:<nonce>:<ciphertext+tag>`.
- **Associated data (AAD):** binds each ciphertext to `table, column, row id, owner id, key version`. A ciphertext copied into another row, column or owner fails authentication instead of decrypting.
- **Keys:** envelope encryption.
  - A versioned key-encryption key set `CONTENT_KEYS` (`c2:<new>,c1:<old>`), following the same rules as `AUDIT_KEYS`: its own secret, cross-subsystem reuse refused at startup, and the `security:keys` report shows how many records depend on each version.
  - Optionally, a per-owner data key wrapped by the KEK.
- **Boundary:** encrypt in the store layer (`conversations.ts`, `store.ts`, `actions.ts`) immediately before writing, and decrypt immediately after reading. Routes, logs and the audit chain never see ciphertext handling.
  - A decryption failure is an integrity error: it is refused and reported, never shown as empty content.
- **Rotation:** new writes use the newest key. A background job re-encrypts old rows (idempotent, resumable, audited). An old key stays configured until the report shows zero dependants. Retiring a key that still protects data is refused.
- **Backup and restore:** backups contain only ciphertext plus key versions, and the keys are backed up **separately** (like `AUDIT_KEYS`).
  - Restoring needs the keys of every version the backup uses.
  - The F2.7 restore runbook gains a key-availability check.
- **Migration:** a resumable job encrypts existing rows in batches. Until it finishes, the store reads both forms, distinguished by the `v1:` prefix.

## Decisions required before implementing (blockers)

1. **Key custody.**
   - **(A)** A server-held key in the host's secret store. This protects copies of the database; the server can still process content (AI replies, future search).
   - **(B)** A key derived from an owner passphrase and unlocked per session. The server cannot read anything without the owner present. It breaks background jobs and stateless Workers, and losing the passphrase means losing the data.
   - **(C)** End-to-end encryption on the devices. The server could no longer build AI context or search, which conflicts with server-owned history.

   **Recommendation: (A)** now, with (B) reconsidered once memory and search exist.
2. **Where the key lives in production.** This is part of the existing hosting decision (Cloudflare Worker secrets versus a self-hosted secret store). It cannot be settled without that decision.
3. **Key recovery.** Losing the content key means losing every conversation. The options are: an offline printed backup, a key escrow wrapped by the owner's recovery codes, or both. This needs the owner's decision.
4. **Search and memory (later stages).** Encrypted content cannot be indexed by SQL. Those stages need either decrypt-then-index in memory or a keyed blind index, and that choice should be made together with this one.

When these are decided, the implementation is contained (the store layer plus one migration job) and can be tested like F2.5: tampering, swapped ciphertexts, missing key versions and rotation.

## F5 additions: the memory vault, exports, backup and restore

Still **not implemented**: the four decisions above remain open, so EVIE stays on synthetic data. This section extends the design to what F5 added.

### Encryption boundary for memories

| Encrypt (personal content) | Keep in the clear (structure, needed for integrity and filtering) |
|---|---|
| `memories.content`, `subject`, `attribute` | ids, owner id, category, status, version numbers, `excluded` |
| `memory_versions.content`, `source_ref`, `reason` | evidence kind and confidence, source *type*, conversation and message ids |
| `memories.search_text` (replaced by a keyed index, below) | event time and precision, record time, change type, erased flag |

The AAD for each value is `memory_versions:<column>:<version id>:<owner id>:<key version>`. A ciphertext moved to another version, memory or owner fails authentication.

Event time is kept in the clear because filtering by date needs it. Whether dates are themselves too personal to leave in the clear is part of decision 1.

### Effect on search and recall

Keyword search and recall today use `LIKE` on plaintext. With encryption at rest there are three options (this is decision 4):

- **(a) Keyed blind index.** Store `HMAC(index key, normalised word)` for each word in a separate table, and search by the HMAC of the query words.
  - Exact-word matching keeps working.
  - It leaks which memories share words, to someone with the database and without the key.
  - No substring matching.
- **(b) Decrypt and search in memory** on the server.
  - Keeps substring search.
  - Costs time proportional to the vault size; fine for one person's vault for years.
- **(c) An encrypted full-text index rebuilt in memory** at start.
  - Fast.
  - Holds plaintext words in memory while running.

Recommendation: **(b)** while the vault is small, moving to (a) if size requires it. Semantic or embedding search would need its own decision (no paid or external service).

### Encrypted exports and backups

- **Exports:** the same JSON, wrapped as `{format: "evie-encrypted-export", kdf, salt, nonce, ciphertext}`. It is encrypted with a key derived from an **export passphrase** the owner chooses at export time (PBKDF2-SHA256 at 600,000 iterations, or Argon2id if available, with AES-256-GCM). So an export can be opened without the server's keys.
- **Backups:** a database file copy whose content columns are already ciphertext. The audit, content and session keys are **not** in the backup; they are backed up separately (offline).

### Restore validation (before a restored database is used)

1. **Keys:** every key version named by the backup (content, audit) is configured. `npm run security:keys` reports any missing version.
2. **Audit chain:** `verifyAuditChain()` must report `verified`. A consistent older backup also verifies (AUDIT.md), so restore records which head it restored and when, outside the database.
3. **Deletions:** re-apply every deletion made after the backup. This needs a **deletion journal kept outside the database** (memory ids and times only, no content), because a journal inside the restored database is as old as the backup. **Not built**; required before any real restore.
4. **Sessions and devices:** sign out everywhere and revoke trusted devices after a restore (RUNBOOKS.md, runbook 8), because the restored database may revive revoked sessions.

### Owner decisions, with consequences

| Decision | Options | Consequence |
|---|---|---|
| 1. Key custody | **A** server-held key / **B** passphrase unlocked per session / **C** device-only | A: the server can recall and search; a stolen database alone is unreadable. B: nothing is readable without you present; background work and stateless Workers become hard; a lost passphrase means lost memories. C: no server-side recall or search. |
| 2. Key location | Cloudflare Worker secret / self-hosted secret store | follows the hosting decision |
| 3. Key recovery | offline printed key / key wrapped by recovery codes / both | none: losing the key means losing everything. Wrapped by recovery codes: anyone with your email and a code can unwrap it. |
| 4. Search under encryption | (a) / (b) / (c) above | leakage versus speed versus memory exposure |
| 5. Deletion journal location | separate small store / with the offline key backup | needed so deletions survive a restore |

## F6 additions: the life timeline and knowledge graph

Still **not implemented**: the decisions above remain open, so EVIE stays on synthetic data.

F6 adds these columns to the encryption boundary:

| Encrypt (personal content) | Keep in the clear (structure) |
|---|---|
| `life_entities.title`, `search_text` (replaced by the keyed index of decision 4) | ids, owner id, type, status, version numbers, `excluded` |
| `life_entity_versions.title`, `details`, `note`, `source_ref` | evidence kind and confidence, source type, basis ids, effective time and precision, record time, change kind, erased flag |
| `life_links.note`, `source_ref` | ends (kind and id), relation, status, evidence kind and confidence, `supersedes` |

Two further points:

- **Effective times are in the clear,** because timeline ordering and range filters need them. Whether dates are too personal to leave in the clear is part of decision 1.
- **The relation graph itself is in the clear:** which records are linked, and how. It reveals structure, not content. Hiding it too would need decrypt-then-traverse (decision 4, option b).

The life export (`evie-life-export`) is **plaintext JSON**, like the memory export, and would use the same passphrase-encrypted wrapper. The deletion journal (decision 5) must also cover deleted life records and relationships.
