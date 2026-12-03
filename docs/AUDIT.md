# Audit integrity (F2.5)

The security audit log (`audit_logs`) is tamper-evident: every entry is HMAC-authenticated and linked to the entry before it, a protected chain head records the latest position, and the owner can see a verification result at any time (Settings → health, `GET /api/v1/health/details`).

Code: `apps/api/src/auth/audit.ts`. Schema: `apps/api/migrations/0010_audit_chain.sql`. Tests: `apps/api/test/f25-audit-chain.test.ts`.

## Design

| Part | What it is |
|---|---|
| Entry | Each new row has `chain_seq` (1, 2, 3, …), `prev_hash` (the `mac` of the previous entry; 64 zeros for entry 1), `key_version` and `mac`. |
| MAC | `HMAC-SHA-256(AUDIT_KEYS[key_version], canonical)` via WebCrypto (`crypto.subtle`), hex. No custom cryptography. |
| Canonical form | `pappu.audit-entry.v1\n` + `JSON.stringify([seq, id, user_id, event, entity_type, entity_id, metadata, created_at, prev_hash, key_version])`. A JSON array of strings, numbers and nulls in a fixed order is deterministic and unambiguous. `metadata` is the exact stored text. |
| Head | `audit_chain_head`, one row: `seq` and `mac` of the newest entry, and `legacy_count` (frozen at migration). |
| Linkage | A database trigger accepts an insert only as the head's immediate successor (`chain_seq = head.seq + 1` and `prev_hash = head.mac`), and another trigger advances the head from that same row in the same statement. The head is therefore derived from the chain and cannot diverge from it independently; it can only move forward by one, to an existing entry's `mac`. |
| Append-only | `audit_logs` rejects every `UPDATE` and `DELETE`; the head rejects rollback and deletion. |
| Concurrency | The application reads the head, computes the next entry's `mac`, and runs its batch. If another writer took that position first, the trigger aborts the **whole** batch (`audit_chain_conflict`), which is rebuilt from scratch and retried (up to 25 times, then `503 audit_busy`). The password-change and recovery batches therefore still commit with their audit entry, or not at all. |
| Fail closed | Before every audit write, one snapshot query checks that the head names the newest entry and that this entry's `mac` is genuine. If not, the write is refused (`503 audit_integrity_failed`): sensitive actions pause until the owner investigates. |

## Verification

`verifyAuditChain()` walks the whole chain and reports `verified`, `failed` or `unsealed`, with failure **codes and positions only** (never audit content, never the key). It detects:

| Condition | Code |
|---|---|
| Altered entry (any field, including owner, time, metadata) | `mac_invalid` |
| Deleted or missing entry | `sequence_gap` (plus `prev_hash_mismatch` after it) |
| Deleted newest entries (truncation) | `head_ahead` |
| Rolled-back head | `head_behind` |
| Head pointing at the wrong mac | `head_mismatch` |
| Reordered entries | `mac_invalid` / `prev_hash_mismatch` (the position is authenticated) |
| Broken link | `prev_hash_mismatch` |
| Entry forged without the key | `mac_invalid` |
| Entry signed by a key no longer configured | `unknown_key_version` |
| Entry with missing chain fields | `incomplete_entry` |
| Legacy rows changed or removed after sealing | `legacy_seal_mismatch`, `legacy_count_mismatch` |
| Chain that does not start with the legacy seal | `legacy_seal_missing` |

Anything other than `verified` makes the owner's health report `degraded` (HTTP 503). The Node server also seals and verifies at startup and logs the outcome.

## What this proves, and what it cannot

**Proves**, against anyone **without the audit key**: no chained entry was altered, removed, inserted or reordered since it was written, the head was not rolled back, and the legacy rows are unchanged since sealing.

**Cannot prove:**

- Anything against someone who has **both write access to the database and the audit key**. The chain and the head live in the same database; such an attacker can drop the triggers and rebuild a consistent chain and head. Detecting that needs an anchor outside the database (for example, periodically recording the head `mac` somewhere the database administrator cannot write). That is not implemented.
- Removal of the whole database, or replacement with an older backup **including its head**. An older, internally consistent backup verifies as consistent. Again, only an external anchor detects that.
- That legacy rows were genuine **before** they were sealed.
- That an event happened which the application never wrote. The chain records what was written.

## Legacy records and sealing

Rows written before migration 0010 are kept exactly as they were (same ids and data). They have `chain_seq NULL` and are reported separately as `legacyRecords`.

1. The migration freezes their count in `audit_chain_head.legacy_count` and, from then on, the triggers forbid changing or deleting them and forbid inserting any new row outside the chain.
2. **Sealing** happens once, automatically: at Node startup, or on the first audit write (Workers). It inserts chain entry 1, `audit.legacy_sealed`, whose metadata holds `legacyCount` and `legacyDigest` (an HMAC over all legacy rows in `created_at, id` order; no rowids, since `VACUUM` may renumber them). It is one atomic insert, so an interrupted seal leaves nothing behind.
3. Until the seal exists, verification reports `unsealed`, **never** `verified`. If the legacy rows no longer match the frozen count, sealing refuses (`audit_integrity_failed`).
4. Concurrent sealers race for position 1; exactly one wins.

A fresh install seals zero legacy rows, so every installation's chain starts the same way.

## Keys (`AUDIT_KEYS`)

- Format: `AUDIT_KEYS="a2:<new secret>,a1:<old secret>"`. The **first** key signs new entries, and every listed key verifies entries that name it. 32+ characters each.
- Required in every environment except `NODE_ENV=test`. `npm run setup` generates one. On Workers: `printf 'a1:%s' "$(openssl rand -base64 48)" | npx wrangler secret put AUDIT_KEYS`.
- Its own secret: reusing a session, throttle, device or bootstrap secret is rejected at startup.
- Server-side only. It is never logged, never returned by any API, never in browser code, and never sent to an AI provider.
- **Rotation:** put the new key first and **keep every old key listed**. History stays verifiable and new entries use the new version. Removing a key that signed history makes verification **fail** (`unknown_key_version`); it never silently passes.
- **Backup and recovery:** back up `AUDIT_KEYS` securely and **separately** from database backups. Losing it does not stop the app from running, but the existing history can then no longer be verified (and new writes refuse, because the head entry cannot be checked). Storing it together with the database defeats its purpose.

## Operational notes

- An account that has audit history can no longer be deleted (the foreign key's `SET NULL` would be an update of an append-only row). Accounts are never deleted today.
- A failed verification is an incident: do not "repair" the chain. Preserve the database file as evidence, check who had write access and to the key, and decide with the owner.
- **SQLite vs D1:** all of the above is verified on local SQLite (node:sqlite) only. The triggers, `RAISE` inside `CASE`, the batch rollback on `audit_chain_conflict` and the retry behaviour are standard SQLite and are expected to behave the same on Cloudflare D1, but that is **unverified**; nothing has been run on D1.
