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
