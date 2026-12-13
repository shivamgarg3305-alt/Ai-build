# Encryption at rest: architecture and decision record (F10)

**Status: designed; core primitives implemented (F10.1), not yet used by the application.**

**F10.1 (implemented):** `apps/api/src/crypto/content-crypto.ts` and `key-wrapping.ts`, tested in `apps/api/test/f10-crypto.test.ts`. They provide:

- field encryption (the section 4 format and associated data);
- keyed hashes;
- owner-scoped key rings;
- the two-copy key wrapping with key-check values;
- the recovery-key encoding;
- the optional `CONTENT_WRAP_KEYS` configuration, validated and in the startup reuse check.

**F10.2 (implemented):** persistent key storage. Migration `0018_content_keys.sql` adds three tables (wrapped keys and non-secret metadata only):

- `content_key_hierarchy`: one per owner, with the recovery key's key-check value and the canary;
- `content_key_versions`: each DK, IK and LK version, with its required recovery copy and key-check value;
- `content_key_server_copies`: copies under each server wrapping key; retiring one erases it.

`apps/api/src/crypto/key-store.ts` provides:

- initialisation: once per owner; one atomic batch with its audit entry, so a concurrent or repeated attempt is refused;
- loading, with full validation, failing closed;
- new key versions: they require the recovery key;
- server wrapping-key rotation and retirement;
- recovery with the recovery key alone: every version and the canary are verified before anything is written.

Tests: `apps/api/test/f10-key-store.test.ts`.

**F10.3 (implemented):** the recovery-key ceremonies, **host-side only** (owner's decision, consistent with section 10). They are run with `npm run security:recovery-key -w @assistant/api -- <setup | verify | replace | status>`:

- in an interactive terminal on the server (redirected input or output is refused);
- with the owner's **account password**;
- with hidden input for the password and the key.

| Command | What it does |
|---|---|
| **setup** | Shows a fresh key **once**, then requires the acknowledgement phrase. Clears the screen, then requires the key to be **typed back from the paper**. Only then is the hierarchy initialised. Any failure or interruption stores nothing, and the shown key becomes useless. There is no way to show a key again. |
| **verify** | Checks the yearly drill: the recovery key against its key-check value, **every** version and the canary. Changes nothing, and writes one metadata-only audit entry (`encryption.recovery_key_verified`, or `…_verification_failed` with a reason code). |
| **replace** | Needs the **current** recovery key, fully verified first. Then it shows a new key once, with the same acknowledgement, clear and type-back steps, and replaces it in **one atomic batch**. |

**How replacement works.** Migration `0019_recovery_key_generation.sql` adds a recovery-key **generation** (the database allows it to advance only by one, together with a new key-check value and every version's recovery copy). Data and index keys and server copies are unchanged. A failure, an interruption or a concurrent replacement leaves the current key valid. A hierarchy mixing two generations does not load.

The security status (web) shows only:

- whether keys are set up and healthy;
- the number of key versions;
- the recovery generation and the date of the last check;
- a yearly "check your recovery key" reminder.

**No web route handles a recovery key.**

**F10.4 (implemented): replacing a LOST recovery key** (section 10, "Recovery key lost, wrapping key intact"). The command is `npm run security:recovery-key -w @assistant/api -- replace-lost`: host-side, interactive terminal, the owner's account password, and the typed statement "MY RECOVERY KEY IS LOST". The lost key itself is not needed.

1. **Verify through the server path before anything is shown.** Every key version is unwrapped from its own server copy and checked against its key-check value. The structure and the canary are verified too. Any missing or damaged server copy, missing version, wrong key-check value or failed canary **stops it before a new key is shown**. Nothing is ever regenerated.
2. **Show the new key.** A fresh key is shown once, then acknowledged, the screen is cleared, and the key is typed back (as in setup).
3. **Write the new generation.** Every version is wrapped under the new key and each copy is verified. Then one atomic batch advances the recovery generation by exactly one, with a metadata-only audit entry: `encryption.lost_recovery_key_replaced`, with method `server_wrapping_key`.
4. **Confirm.** Success is reported only after the new key verifies every version and the server path still loads.

What stays the same, and what doesn't:

- **Unchanged:** the data, index and lookup keys, and every server copy.
- **On failure:** a failure, an interruption or a concurrent replacement writes nothing, and the previous generation stays valid.
- **The lost key:** it stops opening the current database. **Backups made before the replacement still open with the lost key.** Treat them as exposed if it could be found.

**F10.5 (implemented): encrypted-storage foundation.** This stage prepares the schema and the migration machinery. **It does not migrate any record and does not change what the application reads or writes.**

*Schema (migration `0020_encrypted_storage_foundation`, additive only):*

- **32 `*_ct` columns,** one next to every **E** field in section 8. Each has a format constraint (`NULL` or `enc:v1:…`).
- **9 keyed-hash columns** (`users.email_lookup`, the `memories` and `integration_records` `*_mac` columns, `action_requests.payload_mac`, `action_approvals.payload_mac`, `exchange_requests.request_mac`). Each has a format constraint (`NULL` or `hmac:v1:…`).
  - `users.email_lookup` has a partial unique index.
  - These columns are **created but not filled**: each canonical input is defined with its consumer (stage 2). `KEYED_HASH_COLUMNS` in `src/crypto/encrypted-storage.ts` records the purpose of each.
- **`encryption_state`**: a single protected row (no insert or delete).
  - States: `plaintext` → `backfilling` → `verified`, and back to `plaintext` (rollback).
  - **There is no commit state:** the database itself refuses any other value or transition.
- **`encryption_backfill_progress`**: one checkpoint per field. It holds the last rowid done, counts, and `pending` or `done`.
- **Six protective triggers recreated:** `action_requests_transition`, `action_approvals_consume_once`, `operator_sandbox_items_change`, `integration_connections_change`, `exchange_requests_completed_final` and `life_versions_append_only`.
  - Each now applies its original rule unchanged **unless every original column is unchanged**. So an update that touches only the new columns is allowed, for example on an append-only or completed row.
  - A test checks that each exemption lists **exactly** the table's original columns. No protected value can change through it.
- **Nothing is dropped or relaxed.** There is no `DELETE`, no `UPDATE` of existing data, no `VACUUM` and no WAL operation. No plaintext search index is created.

*Storage layer (`src/crypto/encrypted-storage.ts`, not imported by the application):*

- **`FIELD_REGISTRY`**: each **E** field with:
  - its ciphertext column;
  - the columns that bind its associated data: row id, owner, and record version (the `version` column of `memories`, `memory_versions`, `life_entities` and `life_entity_versions`; none for other tables).
- **`encryptForField` and `readEncryptedField`**: the storage-layer write and read. They use the F10.1 `encryptField` and `decryptField` with the owner's F10.2 key hierarchy. There is no second encryption implementation.

*Backfill, verification and rollback* (tested, **not run against real data**):

- `startBackfill`, `runBackfillBatch` and `runBackfill`:
  - process rows in rowid order, one field at a time, in batches;
  - write each batch's ciphertexts and its checkpoint in **one atomic batch**. The checkpoint advances only from the value the batch started at, so two concurrent runs cannot both advance it.
- **Every value is decrypted and compared with the original before it is written.** The write lands only if:
  - the plaintext is still identical, and
  - the ciphertext column is still empty.
- **Already-migrated values** (a repeated attempt) are re-verified and skipped.
  - An existing ciphertext that does not decrypt to the current plaintext **stops the backfill**, reporting row ids only.
  - **An existing ciphertext is never overwritten.**
- **Rows that are not the hierarchy owner's stop the backfill.** They are never encrypted under another owner's key.
- `NULL` and `''` (erased tombstones) are skipped.
- `verifyBackfill` decrypts **every** ciphertext and compares it with its plaintext. It reports by row id and count only:
  - missing, mismatched (stale) or corrupt values;
  - unexpected values (a ciphertext on an erased row);
  - rows belonging to another owner.

  Only a clean report, with every checkpoint `done`, moves the state to `verified`. That step is audited.
- `rollbackBackfill` (from `backfilling` or `verified`) works in one audited batch:
  - it clears every `*_ct` column and checkpoint;
  - it returns the state to `plaintext`;
  - the plaintext columns are never touched.
- **Audit events:** `encryption.backfill_started`, `encryption.backfill_verified` and `encryption.backfill_rolled_back`, with metadata only.

*Recovery boundaries:*

- **Pre-commit (everything in this stage):** the plaintext columns are the source of truth and are never modified.
  - An interrupted batch writes nothing. Re-running resumes from the last checkpoint.
  - Rollback clears only the new columns. No backup is needed to undo this stage.
- **Post-commit:** sections 13.7 to 13.10 (commit, clearing plaintext, purge) are **not implemented**, and no code can reach them. Recovery after a commit is forward-only, as section 13 describes.

*Intentionally readable fields:* everything section 8 marks **R** stays readable. That covers ids and relationships, owner ids, types and statuses, versions and revisions, timestamps, **event dates** (decision 7) and structural flags. These are needed for ordering, constraints, sync and integrity checks.

*Limitations of this stage:*

- **No dual-write** in F10.5 itself: a plaintext change after a backfill would have left a stale copy (verification reports it as `mismatched`). **F10.6 closes this gap** (below).
- Keyed-hash columns are not computed (stage 2).
- Search, exports, the deletion journal and the commit and purge steps are untouched.
- The backfill is single-owner, matching the single-owner architecture.

**F10.6 (implemented): application dual-write.** While the plaintext columns remain the source of truth, every application write keeps each encrypted copy current, **in the same statement** as its plaintext. Reads are not switched.

*How it behaves:*

- **Encryption off (`plaintext`, the default):** nothing is encrypted, no key is loaded, and every copy written is `NULL`. The application behaves exactly as before.
- **Encryption on (`backfilling` or `verified`):**
  - every non-empty value is sealed with the owner's current data key, bound to its table, column, row, owner and record version;
  - each copy is decrypted and compared with the value **before** it is used;
  - `NULL` and `''` (erasure) give a `NULL` copy.
- **Fail closed.** If keys are not configured or cannot be loaded, or a copy does not round-trip, the request is refused before anything is written (`503 encryption_unavailable`). There is never a plaintext-only write.

*Database enforcement (migration `0021_dual_write_enforcement`, additive only):* one insert rule and one update rule per table, covering all 32 fields (migration 0027 adds the same two rules for the 33rd, `family_members.label`).

- **While encryption is on:** a write that inserts a value, changes it, or changes the record version it is bound to must bring a new copy in the same statement. A value that becomes empty must clear its copy.
  - Plaintext comparisons are binary, so a case-only change to the `NOCASE` email still needs a new copy.
- **While encryption is off:** no copy can be written at all.
- **What happens to a write that breaks the rules:** it fails (`dual_write_required`) and nothing is written, instead of leaving a stale copy.
  - This also covers encryption being switched on or rolled back between a request reading the state and writing. Such a request gets `409 encryption_state_changed` ("nothing was saved; try again").
- **What the database cannot check:** the cryptography itself. The application's round-trip check and `verifyBackfill` cover that.

*Write paths covered (`src/crypto/dual-write.ts`, the `sealerFor` sealer):*

| Domain | Paths |
|---|---|
| Account | owner registration (email, display name) |
| Sessions | new session; rotation (re-authentication, password change): the copied device label is sealed for the **new** row, and copied only if unchanged |
| Trusted devices | new device label |
| Conversations | new conversation title; rename |
| Messages | both messages of an exchange |
| Preferences | added preference text; personality settings (insert and upsert update); notification preferences (insert and update) |
| Memory | create (content, subject, attribute, the `'{}'` metadata default, and version 1's content, source and reason) |
| Memory corrections | a new version re-seals **every** field of the record under the new version. The UPDATE applies only if the unchanged fields are still the values that were sealed |
| Memory erasure | rejection and deletion clear every erased copy; the tombstone's `'{}'` metadata keeps a copy at its version |
| Life graph | entity create and versions; links (create, correct, delete); entity deletion, where each version row is erased by its own statement because its `'{}'` details copy is bound to that version; link erasure through a memory or entity deletion |
| Integrations | connect and reconnect (credential reference); disconnect (cleared); every imported record (title, body, external id); record deletion (cleared) |
| Controlled actions | proposal (payload, summary, purpose); every transition that changes payload, summary or result; the sandbox executor's item title |

No path was left partially protected. Rows that only change unencrypted columns need nothing, for example status, exclusion, timestamps, `last_seen_at` and lease fields. The rules confirm this: an update that changes neither a value nor its version is not constrained.

*Interaction with the backfill:*

- The backfill's conditional write now also requires the record version to be unchanged, and compares the plaintext byte for byte.
- A newer application write therefore always wins: the backfill never seals stale plaintext over a newer copy.
- Values written while encryption is on already have copies; the backfill re-verifies them and skips them.

*Concurrency and restart (tested):*

- a backfill racing a correction, or a deletion;
- two concurrent corrections;
- a correction whose re-sealed sibling value changed meanwhile;
- a rotation whose label changed meanwhile;
- a state switch during a write;
- an interrupted batch (restart): nothing is written, and the retry succeeds;
- imports and controlled actions.

*The registration case:* only owner registration writes `users.email` and `users.display_name`, and registration necessarily happens before keys can exist. With encryption on and no owner, registration is refused whole. The owner row's copies are filled by the backfill.

*Verification:*

- `test/f10-dual-write.test.ts`: every path above under encryption, with the invariant checked after each step. Every stored copy must decrypt to its plaintext under its binding, no copy may sit on an empty value, and every value written while encryption was on must have a copy.
- 24 mutants of the dual-write and concurrency safeguards (sealer, version binding, sibling and label guards, erasure clearing, the 0021 rules, the backfill version guard, the 409 mapping) are each caught.
- **Opt-in sweep:** `EVIE_DUAL_WRITE_SWEEP=1 npx vitest run --exclude 'test/f10-*'` (in `apps/api`) runs the whole existing suite with encryption on and checks the invariant after every test.
  - At F10.6: the invariant held after every test, and 30 of the 32 fields received application-written copies (the remaining two are the registration case above).
  - The sweep's failing tests all insert or tamper rows with raw SQL, which rule 0021 refuses first. No application path was refused.

**F10.7 (implemented): keyed lookup hashes.** Equality lookups (sign-in, duplicate and conflict detection, imported-item identity and change detection) now have owner-scoped keyed hashes, maintained with the same guarantees as the encrypted copies. **Free-text search is not solved** (below).

*The hashes (`KEYED_HASH_REGISTRY` in `src/crypto/encrypted-storage.ts`):* each is `hmac:v1:<key version>:<hex>`, an HMAC-SHA-256 under the owner's own key, over `evie.<purpose>|<owner id>|<input>`. Each input is computed from readable "driver" columns of the same row.

| Hash | Key | Input (drivers) | Replaces the plaintext lookup |
|---|---|---|---|
| `users.email_lookup` (unique) | LK | the stored canonical email (section 8a: the `emailSchema` form, no broader normalisation) | sign-in and uniqueness (`email = ? COLLATE NOCASE`) |
| `memories.content_mac` | IK | `search_text` (= `normalise(content)`) | duplicates (`search_text = ?`) and the "different content" half of conflicts |
| `memories.subject_mac`, `attribute_mac` | IK | `subject`, `attribute` | conflicts (`subject = ? AND attribute = ?`) |
| `integration_records.external_id_mac` | IK | provider, scope, external id (kept on a deleted item, so it is never re-imported) | the import's identity lookup |
| `integration_records.content_mac` | IK | kind, title, body, date (the inputs of the unkeyed `content_hash`); none once erased | the import's "unchanged" check |

*Kept current, atomically:*
- **Writes:** while encryption is on, the hash is written in the same statement as its row: registration, memory create, correct and erase, and integration import and erase.
- **Database rules:** migration `0022_keyed_hash_enforcement` adds one insert rule and one update rule per table.
  - While encryption is on, a write that inserts a row or changes any driver must bring the row's new hash, and a row with nothing to hash must have none (`keyed_hash_required`, a 409 like 0021).
  - While encryption is off, no hash can be written.
  - Driver comparisons are binary, so a case-only change to the `NOCASE` email needs a new hash.
- **Version binding:** a hash is **not** bound to the record version. A correction changes `content_mac` only; subject and attribute keep theirs.

*Backfill, verification and rollback:*
- The backfill now fills hashes after the encrypted fields, with one checkpoint per hash and the same atomic batch and checkpoint.
- **Conditional writes:** a hash write lands only if every driver is still the value hashed (byte for byte) and the hash column is still what was read.
- **Stops for review:** an existing hash that is not the hash of its row's input stops the backfill with row ids only, as does a stored email that is not canonical. Neither is ever overwritten or silently re-normalised.
- `verifyBackfill` recomputes every hash: missing, mismatched, corrupt and unexpected hashes block `verified`. Hashes under an older key version are counted but do not block it.
- Rollback clears every hash with the copies.

*Key rotation:*
- After `addKeyVersion` (F10.2) for IK or LK, new hashes use the new version.
- Lookups match a value's hash under **every** key version held, so rows hashed under the old version are still found.
- Re-running the backfill from `verified` resets every checkpoint, re-verifies everything and **re-keys** older hashes. The re-key write is conditional on the drivers being unchanged.
- Sign-in lookup works before, during and after an LK rotation.

*Lookups (`src/crypto/keyed-lookup.ts`): written and tested, not yet used by the application.*
- `lookupUserByEmail`, `lookupMemoryDuplicates`, `lookupMemoryConflicts`, `lookupIntegrationRecords` and `integrationContentUnchanged` return exactly what their plaintext counterparts return.
  - This is tested over a synthetic corpus of live, corrected, deleted, empty-normalising and pre-encryption rows, all email cases of section 8a, and across a key rotation.
- **They refuse to answer unless encryption is `verified`.** Before that, some rows may still have no hash, and a lookup would silently miss them.
- **They refuse keys or a user that are not the owner's.**
- **The application still answers every lookup from plaintext.** While encryption is off (the default), the hashes are NULL, so switching lookups over is part of switching reads (a later stage).

*Found and fixed in F10.7 (an F10.5 and F10.6 gap):*
- Three final-state rules refused *any* update to a tombstoned or superseded row, even one that only writes or clears an encrypted copy or hash: `memories_valid_update`, `life_links_change` and `integration_records_change`.
- **Effect:** the backfill could not complete on a database whose deleted memories, superseded links or deleted imports predate encryption. **Rollback failed** where a deleted import kept its copied external id.
- **Fix (0022):** each rule is recreated with its original condition verbatim, applied whenever any original column changes, exactly as 0020 did for six other rules. A test checks every exemption lists exactly the table's original columns, and that the rules still refuse real changes.

*Not done in F10.7, and why:*
- **Free-text search.** Today's memory, life and timeline searches are substring (`LIKE`) matches over every word, with history. A deterministic keyed hash can only answer exact equality, so **it cannot provide this search**.
  - The approved design (section 7) is decrypt-and-match in memory over candidates narrowed by readable fields. That means reading the encrypted copies: the read switch, a later stage.
  - Its cost on Workers is unverified (section 7).
  - Search therefore stays on the plaintext `search_text`, unchanged.
- **Life duplicate flagging** (`lower(title) = ?` within a type). The approved inventory gives `life_entities.title` no keyed hash: this falls under decrypt-and-match (section 7).
- **Three deferred keyed-hash columns** stay NULL; nothing writes or reads them (`DEFERRED_KEYED_HASH_COLUMNS`). *(F10.12 Stage A has since maintained all three: see section 13, "F10.12 Stage A".)*
  - `action_requests.payload_mac` and `action_approvals.payload_mac`: the unkeyed payload hash is the approval binding the browser sends back, and a keyed hash must never reach the browser, so replacing it needs an API change. An approval also does not store the payload it bound, so existing rows could not be filled.
  - `exchange_requests.request_mac`: its inputs (the original conversation id and message) are not stored, so existing rows could not be filled.
  - The unkeyed hashes of section 9 therefore remain, on synthetic data only.
- **Sign-in rate limiting** keeps its own keyed hash under `THROTTLE_KEYS` (unchanged).

*Verification:*
- `test/f10-keyed-hashes.test.ts` has 21 tests.
- 25 mutants of the F10.7 safeguards are each caught. They cover the sealer, the backfill guards and re-keying, the canonical check, rotation candidates, readiness and owner checks, the empty-content case, every write path, the 0022 rules and the three exemptions, rollback, restart and verification.
- The whole-suite sweep (F10.6) under 0021 and 0022 found no application write refused. Every refusal came from raw test SQL.

**F10.8 (implemented): the encrypted read path.** **Encryption remains off** (no database is `verified`), so today every read is still served from plaintext, exactly as before. When a database is `verified`, every application read of an encrypted field is served from its copy, with no plaintext fallback.

*When reads switch (sections 13.5 to 13.7):*
- Reads come from the copies **exactly when `encryption_state` is `verified`.** Every value then has its copy and keyed hashes, and 0021 and 0022 keep every later write that way.
- In `plaintext` and `backfilling` states nothing changes: no key is loaded and no query is added.
- Rollback (13.6) returns to plaintext reads.
- After commit (13.7) the copies are the only form. Commit is not built.

*How a read is served (`src/crypto/encrypted-read.ts`, `readerFor`):*
- After the application's own query (unchanged, ordered and filtered by readable columns), the rows' copies are read in **one batched query** by id. Each copy is decrypted with the owner's current key ring under its full binding: table, column, row, owner and record version (associated data and authentication tag).
- **Fail closed, with no response content and no log of values:**

| Condition | Response |
|---|---|
| Keys not configured or not loadable | `503 encryption_unavailable` |
| Malformed copy, failed tag, a copy under a key version not held, a row of another owner, or a non-empty value without its copy | `500 encryption_integrity_error` |
| Row changed or vanished between the read and the copy read (a versioned row's version moved) | `409 record_changed`; nothing shown, a retry is safe |

- **Empty values:** a NULL copy means the value is empty; the plaintext column only says which empty form (NULL or `''`). The commit stage must define this without plaintext.
- **Keys:** the owner's key hierarchy is loaded once and reused while the owner's key-version rows are unchanged (a fingerprint). A rotation reloads and re-checks it. Older key versions keep decrypting (tested across a DK rotation).

*Read paths now served from the copies when verified (every one in the application):*

| Area | Reads |
|---|---|
| Account | `/auth/me`; the password check's account; the owner email (throttle protection); sessions and trusted-device labels |
| Conversations | list, current, single; message pages and delta sync; history for the model; request replay |
| Settings | preferences, personality and notification settings |
| Memory | detail, versions, list, export, correction inputs; the timeline's memory items and sources |
| Life graph | entities, versions, links, endpoint titles, related decisions, timeline, export |
| Integrations | connection (the credential reference withdrawn on disconnect), records list and detail, the memory made from a record |
| Actions | action detail and list (payload, summary, purpose, result) and execution; the operator plan's and sandbox's titles |

*Lookups (F10.7, only where it supports them):*
- Sign-in matches the email through the owner's keyed lookup.
- Memory duplicate and conflict detection, and recall's "same subject and attribute", use the keyed hashes.
- The import's identity and "unchanged" checks use the keyed hashes.
- All return exactly the plaintext answers.

*Search: decrypt-and-match in memory (section 7):*
- **Which searches:** memory list search (with or without history), life entity search, memory and life recall, and life duplicate flagging.
- **How:**
  - Candidates are narrowed and ordered by readable columns only, exactly as the SQL they replace.
  - They are read in **bounded batches** (`LIMIT`/`OFFSET`, 200 per batch), decrypted for the request, then dropped.
  - Matching follows the replaced SQL exactly: every word (or, for recall, any word), as a substring, folding case for ASCII only as SQLite's `LIKE` and `lower()` do.
  - The search text is derived from the decrypted content (`normalise`, `lifeSearchText`); `search_text` is never read.
- **Bounds:** at most 5,000 candidates and 1 second per search.
  - Past either, with candidates left, the memory and life lists return `limited: true`, and the Memory page says so ("covered only your most recent memories").
  - The flag is absent otherwise, so responses are unchanged when nothing is limited.
- **Verification guard:** a row whose stored `search_text` is not the one derived from its content blocks `verified`, so encrypted reads can never search differently. For example, a memory from before migration 0014 has `lower(content)`.

*Verified (synthetic data):*
- **Equivalence:** 40 read endpoints and searches (including exports and ASCII and non-ASCII history probes) plus both recalls answer **identically** before and after the switch, and again after rollback.
- **Reads really come from the copies:**
  - With every text copy rewritten to a marked value, no original plaintext appears in any response.
  - With the plaintext columns poisoned (copies keeping the true values), every answer is unchanged.
- **No plaintext predicates:** while encrypted, no query filters or matches on a plaintext value.
- **Fail-closed cases:** damaged, moved, wrong-version, wrong-owner, unknown-key and missing copies; missing and wrong wrapping keys (reads and sign-in refused).
- **Search behaviour:** bounded batches, the limited flag and its exact boundary, interruption mid-search (nothing written or shown).
- **Unchanged behaviour:** sign-in in any case; permissions and recent re-authentication; no plaintext, copy or key material in logs or audit entries; reads never write.
- **Whole-suite sweep:** with every read encrypted (`EVIE_DUAL_WRITE_SWEEP=verified`), all 624 tests that do not seed rows with raw SQL pass unchanged.
- **Mutation testing:** 30 mutants of the reader, scan bounds, lookups, every path's fallback, the key cache and the search-text guard are each caught.

*Limitations (not verified, or deliberately not done):*
- **Cloudflare Workers and D1 are not verified.**
  - Decrypting up to 5,000 candidates per search fits easily on Node.
  - On Workers it may exceed the CPU limit (section 7).
  - The life search and life recall also read each candidate's current version with its own query.
- **Paging and recall:**
  - Candidate paging is `OFFSET`-based within one request; a concurrent write during a search can shift a page.
  - Recall (model context) has no visible `limited` note. Past its bounds it uses the newest candidates, which is best-effort context, not a result list.
- **Key handling:**
  - The key cache holds non-extractable key objects in process memory.
  - A changed `CONTENT_WRAP_KEYS` needs a restart.
- **Life search has no web search box**, so its `limited` flag is API-only.

**F10.9 (implemented): encrypted exports (section 11, decision 9; the export part of stage 6).** The memory and life exports are **encrypted by default**. A readable export exists only as the separate, confirmed action section 11 describes.

*The file (`src/crypto/export-envelope.ts`):*

```json
{ "format": "evie-encrypted-export", "formatVersion": 1, "content": "evie-memory-export" | "evie-life-export",
  "kdf": "PBKDF2-SHA256", "iterations": 600000, "salt": "<16 bytes, base64url>", "nonce": "<12 bytes>", "ciphertext": "<AES-256-GCM>" }
```

- **Encryption:**
  - AES-256-GCM, with the key derived from the owner's **export passphrase** by PBKDF2-SHA256: at least 600,000 iterations (the account password setting), a fresh 16-byte salt and a fresh 12-byte nonce per export.
  - **Every header field is authenticated** (bound into the associated data), so changing the content type, iteration count, salt or format version makes the file fail to open.
- **Inside:** the existing export, unchanged (`evie-memory-export` or `evie-life-export`, version 1), including its own SHA-256 checksum. The checksum therefore travels inside the encrypted content, as the design requires.
- **Independent of the server.** The file holds no server wrapping key, data key, wrapped key, recovery key, encrypted copy or keyed hash. It opens with the passphrase alone, anywhere (tested).
  - The recovery-key model is untouched: the server's keys protect the database; the export passphrase protects the file.
  - Losing the passphrase makes that file unreadable. EVIE cannot recover it, and the page says so.
- **The passphrase:**
  - It follows the account password policy: 12 to 128 characters, no normalisation.
  - The design names no separate policy, so the existing approved one is reused.
  - It is sent in the request body (as the account password is at sign-in), used once, and never stored, logged or echoed (tested).
- **Opening (`openExport`) refuses, returning nothing:**
  - a malformed or truncated file; an unknown format, version or KDF;
  - iterations below 600,000 or above 10,000,000 (so a crafted file cannot make an opener run for hours);
  - a wrong passphrase or any tampering: one AES-GCM failure, indistinguishable;
  - an inside of another type than the header says;
  - an inside whose checksum or structure does not verify (incomplete, or altered before sealing).
  - Sealing refuses an inconsistent archive too.

*Who may export, and how (unchanged rights, new routes):*

| Route | What | Requires |
|---|---|---|
| `POST /api/v1/memories/export` `{passphrase}` | the encrypted memory export, `evie-memories-YYYY-MM-DD.encrypted.json` | the owner; a password entered in the last 10 minutes |
| `POST /api/v1/life/export` `{passphrase}` | the encrypted life export, `evie-life-YYYY-MM-DD.encrypted.json` | the same |
| `POST /api/v1/memories/export/plaintext` `{confirmation: "EXPORT WITHOUT ENCRYPTION"}` | the readable export, `…-PLAINTEXT.json` | the same, and the exact confirmation phrase |
| `POST /api/v1/life/export/plaintext` | the same, for life | the same |

- Every export is a `no-store` attachment, audited (`memory.exported` / `life.exported`) with **its format and counts only**.
- The former one-click readable `GET …/export` routes are gone.
- **In the web app:**
  - "Export (encrypted)" needs the passphrase typed twice.
  - "Export without encryption" is a separate, collapsed control that shows the warning section 11 requires and enables only when the phrase is typed exactly.
- **While encrypted reads are on (F10.8),** the export is built from the encrypted copies. Missing keys (503) or a damaged copy (500) produce no file and no audit entry.

*What an export contains, and what it does not:*
- **Memories:** every memory of the owner, in creation order, with every version, including:
  - content, evidence kind, confidence, source, basis, event time, recorded time, change and reason;
  - status (candidate, active, outdated, disputed, rejected, deleted) and the retrieval exclusion;
  - tombstones with their text erased.
- **Life:** every entity, with every version and its details, notes, sources, evidence and times, and every relationship. Deleted records appear as tombstones.
- **Not included** (not in the approved export scope, which names memory and life):
  - conversations and messages;
  - preferences and assistant settings;
  - notification settings;
  - imported integration records;
  - actions and the sandbox;
  - sessions, devices and the audit log;
  - every encryption key.

*Restoring: what is and is not proven:*
- **Proven:** an export **opens and verifies with its passphrase alone**, independent of EVIE's server, database, keys and AI provider. This holds in tests, in a real browser download (Playwright), and with the host command:

  ```bash
  npm run security:export-verify -w @assistant/api -- <file>
  ```

  It asks for the passphrase hidden, refuses redirected input, and prints only the content type, the export time and counts. It writes nothing and prints no content.
- **Not proven, and not built:** importing an export back into EVIE. That is a later stage (stage 8; section 14).
  - **No export should be called restorable into EVIE until that restore exists and is validated.**
  - What an owner holds today is a verified, documented JSON archive, readable with the passphrase by any tool that implements the envelope above.

*Verified:*
- `test/f10-encrypted-export.test.ts`: 13 tests.
- The F5 and F6 export tests now open the encrypted file and check the same contents.
- A web test covers both controls; the browser test downloads and opens a real export.
- **Mutation testing:** 13 mutants are each caught:
  - an unauthenticated header, a fixed salt or nonce;
  - the inner checks skipped in sealing or opening, the checksum or content check removed, weak iterations accepted;
  - the readable export without the phrase or without a recent password;
  - an unencrypted default, the audit without its format.

*Limitations:*
- **Memory use grows with the archive.** The approved envelope is a single AES-GCM ciphertext, so the whole archive and its encryption are held in memory once (a 1,200-memory, 2,400-version archive is tested).
  - Truly bounded memory for very large archives would need a **chunked format: an owner decision**, since the approved format is single-shot.
  - Cloudflare Workers memory and CPU limits for large exports are **not verified**.
- **Server-side work:** the server derives the key, about the cost of one sign-in.
- **Import:** see "not proven, and not built" above.

**Still not done:**

- **encryption is off and no existing record is encrypted or hashed**: no backfill has been run and no data is migrated, so the encrypted read path is not in use on any real database;
- importing an export back into EVIE, the deferred keyed hashes, the deletion journal, and the commit and purge steps are not built;
- with encryption off (the only state used), the application behaves exactly as before, except that exports are now encrypted by default.

Workers and D1 behaviour is **not** verified (the tests run on Node with SQLite).

- Personal content is still stored in plaintext. EVIE stays on **synthetic data only** until the implementation stages below are complete and verified.
- Only the foundations above (F10.1 to F10.8) are built:
  - F10.7: the lookup part of stage 2 (not the replacement of the unkeyed hashes);
  - F10.6 and F10.8: stage 3 (dual-write and reading both forms);
  - F10.8: stage 4 (decrypt-and-match search with its limits);
  - F10.9: the encrypted-export part of stage 6 (not the deletion journal).
  - Stages 5, 7 to 9, and the rest of 6, are not built.
- Keys exist only where an owner has run the setup ceremony. The tests use synthetic keys only.
- The schema has gained the key tables (0018, 0019), the encrypted columns and migration state (0020), the dual-write rules (0021) and the keyed-hash rules (0022). No existing column has changed. Nine existing rules were re-created (0020, 0022), each with its original condition verbatim; only updates that touch nothing but the new encrypted-copy and keyed-hash columns are let through.

This document replaces the earlier F4 to F6 drafts. It records:

- the owner's proposed decisions;
- the architecture they lead to;
- every personal-data location in the database, and how each will be protected;
- the recovery, nonce and migration designs;
- the staged implementation plan.

**Guiding rule:** encryption must protect the archive **without making it unrecoverable**. Every design choice below is checked against both halves of that rule.

Related: [SECURITY.md](SECURITY.md) (key inventory), [AUDIT.md](AUDIT.md) (audit chain), [RUNBOOKS.md](RUNBOOKS.md) (procedures), [MEMORY.md](MEMORY.md), [LIFE.md](LIFE.md), [INTEGRATIONS.md](INTEGRATIONS.md), [OPERATOR.md](OPERATOR.md).

## 1. Decision record

All decisions below are the **owner's proposed decisions (F10)**. They are recorded here for review and are not yet implemented.

| # | Question | Decision | Status |
|---|---|---|---|
| 1 | Who holds the key that unwraps the data keys | **Option A: a server-held wrapping key.** Passphrase-based wrapping must stay possible later without re-encrypting the archive. | Proposed |
| 2 | Where production keys are stored | **Unresolved** until hosting is selected. The options are documented (section 6); nothing is created or activated. | Open |
| 3 | Recovery | **An offline 256-bit recovery key** that can, **on its own**, recover every wrapped key if the server wrapping key is lost (section 10). The data key is **not** wrapped with the existing recovery codes. | Proposed |
| 4 | Search over encrypted data | **Option (b): decrypt and search in memory.** No persistent plaintext search index. | Proposed |
| 5 | Deletion journal | **Option (i): a separate append-only store,** kept apart from the primary database and its backups. | Proposed |
| 6 | Account email | **Encrypted,** with a **keyed hash** for sign-in lookup. Today's **ASCII-only** case-insensitive matching and uniqueness are preserved **exactly**: no broader normalisation (section 8a). Never an unkeyed hash. | Proposed |
| 7 | Event dates | **Readable initially,** to keep timeline filtering. A documented privacy trade-off that does **not** extend to any other field. | Proposed |
| 8 | Ciphertext padding | **None initially.** Approximate plaintext length stays observable. Revisit if the threat model changes. | Proposed |
| 9 | Exports | **Encrypted by default.** A plaintext export exists only as an explicit owner action, with a clear warning and a confirmation (section 11). | Proposed |
| 10 | Deletion while the journal is unavailable | **Refused.** Deletion is refused whenever the deletion journal is unavailable **or** fails integrity verification (section 12). | Proposed |
| 11 | Index key scope | **Owner-scoped:** each owner has their own index key and lookup key (section 3). | Proposed |

### What decision 1 means

**The server holds the wrapping key.** That key protects every copy of the database that leaves the server:

- a stolen disk or backup file;
- a misplaced copy;
- a future D1 export.

**Limitation, stated plainly:** an attacker who controls the **running server** and can read its wrapping key can decrypt the owner's data. So can an attacker with the wrapping key **and** a copy of the database. Option A does not protect against a compromised host.

**Keeping the passphrase path open.** Data is encrypted with data keys. Only the small data keys are wrapped by the wrapping key (section 3). Moving to passphrase-based wrapping later therefore means **re-wrapping three small keys**, not re-encrypting the archive. The data format, the stored ciphertext and every table stay the same.

## 2. What encryption at rest protects, and what it does not

| Threat | Protected? |
|---|---|
| A copy of the database (disk, backup, export, misplaced file) without the wrapping key or the recovery key | **Yes.** This is the main goal. |
| A ciphertext moved to another row, column, record version or owner, or a ciphertext altered | **Yes.** Authentication fails (associated data, section 4). |
| Guessing content from stored hashes | **Yes,** once every content hash is keyed (section 9). Today it is **not** protected. |
| A compromised running server, or its secret store | **No** (decision 1). |
| The database **and** the wrapping key together, or **and** the recovery key | **No.** Each key unlocks everything. |
| Script running in the owner's browser | No. That is the job of the F2.2 CSP and cookie controls. |
| A whole-database rollback to an older, internally consistent copy | No. It needs an anchor outside the database (as for the audit chain). |
| Metadata left readable (section 8): times, event dates, categories, statuses, relationship structure, counts, approximate lengths | **No,** by design. Each is listed. |
| Data sent to an AI provider, if ever enabled | No. That is a separate decision; Gemini is disabled. |
| Copies made before encryption (old backups, saved exports, D1 point-in-time history) | No. See section 13. |

## 3. Key hierarchy

| Key | Size and type | Purpose | Held where | Versioned |
|---|---|---|---|---|
| **Wrapping key (WK)** | 256-bit AES-GCM key | Wraps the three keys below. **Never encrypts data directly.** | The server's secret store (decision 2). Planned variable `CONTENT_WRAP_KEYS` (`w2:<…>,w1:<…>`). | yes |
| **Data key (DK)** | 256-bit AES-GCM key, random | Encrypts every personal field | **Only wrapped** in the database (`content_keys` table, planned): once under the WK, once under the RK | yes (`dk1`, `dk2`, …) |
| **Index key (IK)** | 256-bit HMAC-SHA-256 key, random, **one per owner** | Keyed hashes of that owner's content: duplicates, conflicts, idempotency, payload binding | Wrapped, like the DK | yes |
| **Lookup key (LK)** | 256-bit HMAC-SHA-256 key, random, **one per owner** | The keyed email hash used at sign-in (before any session exists) | Wrapped, like the DK | yes |
| **Recovery key (RK)** | 256 bits, random | Wraps an **independent second copy** of every DK, IK and LK version, so it alone can recover them (section 10) | **Offline only:** printed, with the owner. Never stored by EVIE. | replaced, not versioned |

**Separation:**

- **Every key has one purpose.** The WK only wraps. The DK only encrypts. The IK and LK only compute keyed hashes, for different purposes.
- **None is derived from another.**
- **Separate from all other subsystems.** The encryption keys are independent of `SESSION_KEYS`, `THROTTLE_KEYS`, `DEVICE_KEYS`, `AUDIT_KEYS` and `BOOTSTRAP_TOKEN`. The existing startup check that refuses a secret reused across subsystems will cover `CONTENT_WRAP_KEYS`, and the planned `DELETION_JOURNAL_KEYS`, from stage 1.
- **The recovery codes (F2.3) are not part of encryption.** They remain a sign-in mechanism only (decision 3).

**Keyed-hash format (F10.1):** `hmac:v1:<key version>:<64 hex>`, computed over `"evie.<purpose>|<owner id>|<value>"`. The purpose carries its own version (for example `email.v1`).

**Owner scope (decision 11):**

- The DK, the IK and the LK are generated **per owner**, and wrapped with the owner id in their associated data.
- The IK input is also domain-separated by owner and purpose: `HMAC(IK_owner, "evie.<purpose>.v<n>|" + owner id + "|" + canonical value)`. Equal content belonging to different owners therefore never produces equal keyed hashes, and one owner's key never computes another owner's hashes.
- **At sign-in** no session exists yet. EVIE is single-owner (`owner_binding`), so the server uses **the bound owner's** LK for the email lookup.
  - This relies on the single-owner binding.
  - A multi-user design (out of scope) would need a separate installation-level lookup key, decided then.
- Single-owner today means one set of keys. The scope is fixed now so nothing assumes a shared index key later.

**Wrapping.** Each wrapped key is stored as `wrap:v1:<wrapper id>:<nonce>:<ciphertext+tag>`. That is AES-256-GCM with a fresh random nonce and associated data:

`evie.key-wrap.v1 | purpose (dk / ik / lk) | owner id | key version | wrapper id (WK version or "rk")`

So a wrapped key cannot be swapped between purposes, versions or owners.

**Key-check values (KCV)** make it possible to verify a key without touching personal data:

- Each key's KCV is `HMAC-SHA-256(key, "evie.key-check.v1|" + purpose + "|" + version)`, truncated to 16 bytes and stored next to the wrapped key.
- The RK has its own KCV (`purpose = "rk"`), so a typed RK can be checked **before** it is used to unwrap anything.
- A KCV reveals nothing useful about the key.

Algorithms (all from WebCrypto, available on both Node and Cloudflare Workers):

- AES-256-GCM (128-bit tag);
- HMAC-SHA-256;
- `crypto.getRandomValues`.

**No custom cryptography.** AES-KW was considered for wrapping and not chosen: AES-GCM wrapping lets the associated data bind the purpose, owner and version.

## 4. Field encryption

- **Stored form:** `enc:v1:<DK version>:<base64url nonce (12 bytes)>:<base64url ciphertext+tag>`.
- **Associated data** for every value:

  `evie.field.v1 \n table \n column \n row id \n owner id \n record version (or "-") \n DK version`

  A ciphertext moved to another row, column, record version or owner, or decrypted under the wrong key version, **fails authentication**.
- **Value size:** at most 1 MiB of plaintext (far below the AES-GCM per-message limit). Larger content, such as future attachments, would use object storage with its own design.
- **Boundary:** values are encrypted in the store layer, immediately before writing, and decrypted immediately after reading. Routes, logs, notifications and the audit chain never handle ciphertext or keys.
- **Decryption failure is an integrity error.** The request fails, the failure is logged by row id and code only, and the owner sees an integrity warning. Content is **never** silently shown as empty.
- **Tombstones stay as they are.** Erased records keep the existing empty-string sentinel, readable. There is nothing left to encrypt, and the existing database rules (for example "deleted means empty content") keep working.

## 5. Nonce safety (AES-GCM)

**Rule: a nonce is never deliberately reused with the same AES-GCM key.**

- **What the design guarantees:** every encryption draws a fresh nonce from the system's cryptographically secure random source, and no code path ever repeats, derives or stores-and-reuses a nonce.
- **What it does not guarantee:** random 96-bit nonces make a collision **extremely unlikely, not mathematically impossible.** Two independent random draws can, in principle, be equal.
- **How the risk is bounded:** the probability below, plus a rotation threshold set far under the standard's limit so the probability stays negligible over each key's life.

Nothing in EVIE should claim nonce uniqueness as an absolute guarantee.

| Topic | Design |
|---|---|
| Size | 96 bits (12 bytes), the size AES-GCM is specified for. No other nonce length. |
| Generation | `crypto.getRandomValues(new Uint8Array(12))`, a fresh call **for every single encryption**: every field write, every re-encryption, every key wrap. Never from a counter, a timestamp, a row id, a hash of the content, or any deterministic source. |
| Why random, not counters | A counter lives in the database or memory. **Restoring a backup or rolling back the database would rewind the counter and reuse nonces.** Random nonces have no state to roll back. |
| Re-encryption | Rotation, migration and recovery always encrypt again with a new random nonce. A ciphertext is never "updated in place" with its old nonce. |
| Uniqueness and collision risk | **Probabilistic, not absolute.** With random 96-bit nonces, the chance of **any** collision among *n* encryptions under one key is about *n*² / 2⁹⁷ (the birthday bound). One million values: about 10⁻¹⁷. 2²⁸ (about 268 million): about 2⁻⁴¹. A collision would reveal the XOR of the two plaintexts and weaken the authentication of that key, which is why the threshold below is conservative. |
| Operational limit | NIST SP 800-38D bounds random-nonce use to 2³² encryptions per key. EVIE sets a **much lower** ceiling: **a new data key after 2²⁸ encryptions or 12 months, whichever comes first**. A single owner's archive is expected to stay far below this. |
| Counting | An approximate per-key encryption count is kept with the key (advisory only: a restore can rewind it). Rotation is triggered by the count **or** the age. Even a rewound count cannot cause nonce reuse, because the nonces themselves are random. |
| Large volumes | If volumes ever approach the ceiling (for example bulk imports), the data key is rotated early, and the rotation job re-encrypts under the new key. |
| Key versions | New writes always use the newest DK version. Every stored value names its DK version, and decryption uses exactly that version (no trial decryption across versions). |

**Tests (stage 1):**

- 100,000 encryptions of the same plaintext give 100,000 distinct nonces and ciphertexts (a sanity check of the generator, not a proof of uniqueness);
- every nonce is 12 bytes;
- the random source is called once per encryption (checked with a spy);
- an implementation that reused a nonce fails the test (mutation check);
- new writes use the newest key version, and older versions still decrypt;
- a value labelled with the wrong version fails;
- a wrapped key's nonce is fresh on every re-wrap.

## 6. Production key storage (decision 2: unresolved)

Nothing is created or activated, and there is no Cloudflare access. The choice follows the hosting decision. **In every option:**

- the wrapping key is never inside the database or its backups;
- an offline backup of the wrapping key is kept apart from the recovery key (section 10);
- no paid key-management service is used.

**Future self-hosted Node:**

| Option | Notes |
|---|---|
| **systemd encrypted credential** (`systemd-creds`, `LoadCredentialEncrypted=`), sealed to the machine's TPM 2.0 when available | Preferred. The secret is never in a plain file or the environment of other processes, and a stolen disk without the TPM cannot unseal it. A TPM-sealed credential is lost with the machine, so the offline backup and the recovery key matter. |
| **Root-owned file**, mode `0400`, outside the repository, the database directory and every backup path | Acceptable fallback; simple. Anyone with root, or a full-disk backup, can read it. |
| Plain environment variable in a shell profile or `.env` in the project | **Not acceptable** for production: it is copied into backups, shell history and process listings. |

**Future Cloudflare Workers:**

| Option | Notes |
|---|---|
| **A Worker secret** (`wrangler secret put CONTENT_WRAP_KEYS`) | Encrypted by Cloudflare and given to the Worker at runtime. A secret **cannot be read back**, so the offline backup is essential. It cannot be done now (no Cloudflare access). |
| Cloudflare-managed key services or third-party key management | Not chosen: external or paid services are not authorised. |

The deletion journal key (`DELETION_JOURNAL_KEYS`, section 12) follows the same rules, and is stored separately from `CONTENT_WRAP_KEYS`.

## 7. Search under encryption (decision 4: decrypt and search in memory)

- **How it works:**
  1. A search first narrows candidates with **readable** fields only: owner, category or type, status, exclusion, dates, provider.
  2. It decrypts those candidates **in memory** for the duration of the request.
  3. It applies **the same normalisation and matching as today**: lower case and NFKC, every word must match, history optional, substring matching kept.
  4. The plaintext is dropped when the request ends.
- **No persistent plaintext index:** no search column, no full-text table, no cache that outlives the request. The existing `memories.search_text` and `life_entities.search_text` columns are removed from use (section 8).
- **Recall in conversations** (F5 and F6) uses the same path.

**Limits:**

| Search | Candidates decrypted per request | If exceeded |
|---|---|---|
| Memories (list, search, recall) | 5,000 | Results are returned with `limited: true` and a visible note ("search covered the newest 5,000 memories"), never silently truncated |
| Life entities and timeline | 5,000 | Same |
| Imported records | 500 (the existing list limit) | Same |
| Conversation messages | No message search exists today; none is added | — |

There is also a **time budget of 1 second** per search on Node. Past it, the search stops and returns what it has, marked `limited`.

**Performance risks:**

- Cost grows linearly with the number of candidates.
- On **Cloudflare Workers**, the CPU limit per request (10 ms on the free plan) may be far too small to decrypt thousands of values. This is **unverified**, and may force a different search option on Workers.
- If the archive outgrows the limits, decision 4 should be revisited: a keyed word index (option a) would add leakage that the owner would have to accept explicitly.

**Equality without plaintext.** Duplicate and conflict detection do not need search. They use **keyed hashes** (IK): `content_mac`, `subject_mac`, `attribute_mac` (section 8).

## 8. Personal-data inventory

**Key:**

- **E**: encrypted (AES-256-GCM, DK).
- **K**: keyed hash (HMAC-SHA-256 with IK or LK; never unkeyed).
- **R**: deliberately readable (with the reason).
- **X**: removed from use after migration (plaintext cleared, replaced by E or K).
- **T**: tombstone sentinel (empty string, readable, no content).

The "Table" column is the table, or the area for groups of tables.

| Table | Field | Treatment | Notes |
|---|---|---|---|
| **Account** | | | |
| `users` | `email` | **E + K** | Encrypted. `email_lookup` is a keyed hash of the **existing** canonical form (ASCII-only case folding, no NFKC), with a UNIQUE index replacing `UNIQUE COLLATE NOCASE` (decision 6, section 8a). |
| `users` | `display_name` | **E** | |
| `users` | `password_hash` | R | Already PBKDF2. |
| `sessions` | `device_label` | **E** | "Chrome on Linux"; coarse, but personal. |
| `sessions` | `token_hash`, `lineage_id`, `device_id`, times | R | Already keyed (HMAC). |
| `trusted_devices` | `label` | **E** | |
| `trusted_devices` | token hashes, times | R | Already keyed. |
| **Conversations (F4)** | | | |
| `conversations` | `title` | **E** | Derived from the first message. |
| `messages` | `content` | **E** | |
| `messages` | `metadata` | R | Traces only (versions, fingerprints, counts); no content. A test will assert this. |
| `messages` | `role`, `seq`, times | R | Structure. |
| `exchange_requests` | `request_hash` | **K** (v2) | Today an **unkeyed** SHA-256 of the message: replaced by `HMAC(IK, …)`. Existing rows are recomputed from the stored message during migration, or cleared once past the retry window. |
| `exchange_requests` | `context`, status, ids | R | Counts only. |
| **Preferences** | | | |
| `user_preferences` | `text` | **E** | |
| `personality_settings` | settings JSON | **E** | Owner-private settings. |
| `notification_preferences` | `preferences` | **E** | Quiet hours and the time zone reveal routine and location. |
| **Memory (F5)** | | | |
| `memories` | `content` | **E** | |
| `memories` | `subject`, `attribute` | **E + K** | `subject_mac` and `attribute_mac` keep contradiction detection. |
| `memories` | `search_text` | **X** | Replaced by `content_mac` (duplicates) and in-memory search. |
| `memories` | `metadata` | **E** | Unused today (`{}`); encrypted if ever used. |
| `memories`, `life_entities` | `sharing` | R | Family legacy classification (`private` or `family`; migration 0026, docs/FAMILY.md). No content. |
| `memories` | `kind`, `status`, `version`, `excluded`, times, `erased_at` | R | Structure. |
| `memory_versions` | `content`, `source_ref`, `reason` | **E** | Erased versions: **T**. |
| `memory_versions` | `event_time`, `event_precision` | **R** | **Privacy trade-off (decision 7).** |
| `memory_versions` | `evidence_kind`, `confidence`, `source_type`, `basis` (ids), `source_conversation_id`, `source_message_id`, `recorded_at`, `change` | R | Structure. |
| **Life graph (F6)** | | | |
| `life_entities` | `title` | **E** | |
| `life_entities` | `search_text` | **X** | |
| `life_entity_versions` | `title`, `details`, `note`, `source_ref` | **E** | Erased: **T**. |
| `life_entity_versions` | `effective_time`, `end_time`, precision | **R** | **Privacy trade-off (decision 7).** |
| `life_links` | `note`, `source_ref` | **E** | |
| `life_links` | ends, `relation`, status, evidence | R | **The relationship graph's shape stays readable:** which records are linked, and how. Content is not. |
| **Integrations (F8)** | | | |
| `integration_records` | `title`, `body` | **E** | Erased: **T**. |
| `integration_records` | `content_hash` | **K** (v2) | Today an **unkeyed** SHA-256 of imported content. |
| `integration_records` | `external_id` | **E + K** | A real provider's ids can be personal (for example message ids). The keyed hash keeps de-duplication and "never re-import a deleted item". |
| `integration_records` | `occurred_at` | **R** | Event date (decision 7). |
| `integration_records` | `retrieved_at`, screening, ids | R | Provenance and structure. |
| `integration_connections` | `credential_ref` | **E** | Mock references today; real credentials must be encrypted. |
| `integration_mock_credentials` | `ref`, times | R | The mock provider's own synthetic table; it holds no personal data. |
| **Actions (F2.6, F9)** | | | |
| `action_requests` | `payload`, `summary`, `purpose`, `result` | **E** | |
| `action_requests` | `payload_hash` | **K** (v2) | Today an **unkeyed** SHA-256 of the payload. v2 is `HMAC(IK, canonical payload)`. Approval still binds to the exact (keyed) hash. Existing actions keep v1 until they finish. |
| `action_approvals` | `payload_hash` | **K** (v2) | Same value as the action. |
| `action_requests`, `action_approvals`, `action_executions` | statuses, ids, permission versions, idempotency keys, times | R | Structure. The idempotency key is a hash of two random ids, not of content. |
| `operator_sandbox_items` | `title` | **E** | Synthetic stand-in data, protected like the real thing it stands for. |
| `operator_sandbox_items` | `date`, `time` | **R** | Event date (decision 7). |
| **Family legacy (migration 0027, docs/FAMILY.md)** | | | |
| `family_members` | `label` | **E** | The owner's name for a family member. Dual-write, purge and commitment rules as `operator_sandbox_items.title`. |
| `family_members` | `handle` | R | EVIE-generated and random (`family-` plus 10 characters): not personal data. |
| `family_members` | `password_hash`, `setup_code_hash` | R | One-way hashes (PBKDF2 for the password, SHA-256 of a 100-bit code), as `users.password_hash`. |
| `family_members` | grants, `status`, times | R | Structure. |
| `family_sessions` | `token_hash`, ids, times | R | HMAC of the token under the session keys, in its own domain (never matches an owner session). |
| **Knowledge library (F6, migration 0028, docs/LIBRARY.md)** | | | |
| `library_items` | `title` | **E** | Rules as `conversations.title`. |
| `goal_reviews` | `observations` (migration 0031) | **E** | The owner's notes in a recorded goal review; append-only; erased (NULL) on deletion. Kind, period, time zone and the snapshot of goal ids are R. |
| `owner_reminder_versions` | `text` (migration 0034) | **E** | The owner's reminder text, in every recorded version (append-only; R6). Erased (text and copy NULL, `erased_at` set) when the owner erases the reminder (migration 0035; journaled, kind `reminder`). Date, time, time zone, status and change kind are R; the current state (`owner_reminders`) and the delivery ledger (`reminder_deliveries`) hold no text. |
| `library_versions` | `content`, `source_name` | **E** | The original text and file name; rules as `memory_versions`. Erased: **T**. |
| `library_versions` | `original` (migration 0030) | **E** | The original PDF, Word or image (PNG, JPEG; migration 0032) file of an imported document (base64, version 1 only, at most 768 KiB so the value stays within the 1 MiB limit of section 4). Erased with the item. `original_type` and `original_image_type` are R (structure). |
| `library_items`, `library_versions` | kind, media type, version, sizes, status, times | R | Structure. |
| **Other** | | | |
| `notifications` | `title`, `body`, `reason`, `delivery_note` | R | **No personal content by construction:** fixed rules, provider labels and counts only (NOTIFICATIONS.md). Must be re-classified (to **E**) before any signal carries personal text. |
| `audit_logs` | `metadata` | R | Designed without content. **Contains legacy unkeyed payload hashes** (section 9). |
| `instruction_revisions` | hashes | R | Hashes of EVIE's public code layers, not personal. |
| `ai_usage`, `auth_throttle`, `recovery_codes`, `owner_permissions`, `emergency_switches`, `owner_binding`, `_migrations` | | R | No personal content, or already keyed or high-entropy hashed. |
| `attachments`, `tasks`, `projects`, `actions`, `permissions` | | — | Legacy F0 tables, **unused and empty**. They must be classified before first use (an attachment `filename` would be **E**). |
| **Outside the tables** | | | |
| Memory and life exports | | **E** | Encrypted with an export passphrase (section 11). |
| Database backups | | ciphertext + wrapped keys + readable metadata | The WK is never inside; the RK is never stored. |
| Deletion journal | | R (ids and times only) | No content and no content hashes (section 12). |
| Logs and error responses | | — | No content today (tested). Stage 9 re-tests this with encryption. |

### 8a. Email: preserving today's matching exactly (decision 6)

**What happens today** (verified in the code):

- Registration, sign-in and account recovery all parse the email with **one shared schema** (`emailSchema` in `packages/shared`):
  1. trim surrounding whitespace;
  2. lower-case;
  3. validate as an email address, at most 254 characters.
- The validator **rejects every non-ASCII address** (tested by hand: `ÄBC@example.com`, `owner@exämple.com`, a dotted capital I, and a trailing zero-width space are all refused). Lower-casing therefore only ever changes `A` to `Z`.
- The database column adds `UNIQUE COLLATE NOCASE`, which is SQLite's **ASCII-only** case folding.
- So today: two addresses are the same account **exactly when** they are equal after trimming and ASCII lower-casing. Non-ASCII addresses cannot be registered or used at all.

**What encryption keeps, exactly:**

1. **One canonical function, used everywhere.** `canonicalEmail(raw)` is the existing `emailSchema` parse: trim, lower-case, validate. It is used for registration, sign-in, account recovery, the uniqueness check, the sign-in throttle key and the migration of the stored address. No path normalises differently.
2. **No broader normalisation.** There is no NFKC, no Unicode case folding, no removal of dots or `+tags`, and no change to the validator. Non-ASCII addresses stay **rejected**, as today.
3. **Keyed lookup of the canonical form:** `email_lookup = HMAC-SHA-256(LK_owner, "evie.email.v1|" + canonicalEmail(raw))`, stored with a **UNIQUE** index. Sign-in looks up by this value. Registration fails on its uniqueness exactly as `COLLATE NOCASE` does today.
4. **The encrypted copy** (`email_ct`) holds the canonical form, so what the owner sees is unchanged (today the stored value is already the lower-cased form).
5. **Never an unkeyed hash** of the email, anywhere: not in the database, logs, audit metadata or the deletion journal. The throttle keeps its own keyed hash under `THROTTLE_KEYS` (unchanged).
6. **Migration:**
   - each stored address is passed through `canonicalEmail` and must come out **unchanged** (it was stored canonical);
   - any row that does not (for example a legacy row written before the schema existed) **stops the migration** for review, instead of being silently re-normalised;
   - two rows producing the same lookup also stop it (impossible under the existing unique index, but checked).
7. **LK rotation:** while it runs, sign-in tries the new LK version, then the previous one. Uniqueness is checked against both.

**Planned tests (stage 2, all synthetic):**

| Case | Expected |
|---|---|
| Register `Owner@Example.TEST`, sign in as `owner@example.test` | Signs in (same lookup) |
| Register `owner@example.test`, sign in as `  OWNER@EXAMPLE.TEST  ` | Signs in (trim and ASCII case) |
| Register a second account as `OWNER@example.test` (if registration were open) | Refused as a duplicate, as today (uniqueness under the keyed index) |
| Account recovery with a differently cased address | Same account found |
| `ÄBC@example.com`, `owner@exämple.com`, a dotted capital I, a trailing zero-width space | **Rejected** at registration, sign-in and recovery, as today (400) |
| `owner+tag@example.test` vs `owner@example.test`; `o.wner@…` vs `owner@…` | **Different** accounts, as today (no extra normalisation) |
| Equivalence with today | For a corpus of ASCII addresses, two addresses map to the same `email_lookup` **if and only if** SQLite's `= COLLATE NOCASE` (after the schema's trim) considers them equal |
| The same address under another owner's LK (synthetic second key) | A different lookup value |
| Database contents | No plaintext email and no unkeyed hash of it in any table, the audit log or the deletion journal (byte scan) |
| LK rotation | Sign-in works during and after rotation; duplicates are still refused across versions |
| Migration | A stored address that `canonicalEmail` would change stops the migration with the row id |

**Event dates (decision 7).** These are deliberately readable:

- `memory_versions.event_time`;
- `life_entity_versions.effective_time` and `end_time`;
- `integration_records.occurred_at`;
- `operator_sandbox_items.date` and `time`;

and record times everywhere. **Someone with a database copy can see *when* things happened, but not *what*.** The decision applies only to these date fields. It does **not** extend to any other personal field: any new field defaults to **E** unless a separate decision says otherwise.

**Padding (decision 8).** There is none, so ciphertext length reveals the approximate plaintext length. For example, a one-word memory and a long paragraph are distinguishable. Revisit if the threat model changes, for example if copies are expected to reach an attacker who can correlate lengths with known events.

## 9. Existing unkeyed hashes

Three places hash personal content with **unkeyed** SHA-256. Someone with a database copy could confirm a guess (hash the guess and compare):

| Where | What it hashes |
|---|---|
| `exchange_requests.request_hash` | a conversation id and the message text |
| `integration_records.content_hash` | imported item kind, title, body, date |
| `action_requests.payload_hash` and `action_approvals.payload_hash` | type, resource and payload |

Stage 2 replaces each with a **keyed** hash (IK) for new records. The migration recomputes or clears the stored ones (section 13).

*F10.12 Stage A status:* each now has its keyed counterpart (`request_mac`, `content_mac`, `payload_mac`), maintained beside it. The unkeyed hashes are still written, because their columns and protection triggers change only in Stage B. `contentSha256` is no longer returned, and new audit entries name the keyed payload hash whenever one exists.

**The audit chain also contains unkeyed payload hashes,** in the metadata of `action.proposed`, `action.payload_changed` (`previousPayloadHash`, `payloadHash`) and `action.approved`.

- **These entries are append-only and will not be rewritten.** Rewriting them would break the F2.5 chain, which exists precisely to detect such changes.
- Today they cover **synthetic data only**.
- From stage 2, new audit entries record the **keyed** v2 hash.
- The legacy entries remain, documented here, as the record of what was hashed before encryption.

## 10. Recovery (decision 3: offline recovery key)

### The two independent paths to the keys

```
                  ┌───────────────────────── server secret store ───────────┐
                  │  WK (CONTENT_WRAP_KEYS, w1, w2, …)                      │
                  └───────────────┬─────────────────────────────────────────┘
                                  │ wraps
                                  ▼
 content_keys table      ┌────────────────────────────────────────────────┐
 (in the database and    │ for EACH owner and EACH version of DK, IK, LK: │
  every backup)          │   copy 1: wrapped under WK   (wrapper "w<n>")  │
                         │   copy 2: wrapped under RK   (wrapper "rk")    │
                         │   KCV (key-check value)                        │
                         └────────────────────────────────────────────────┘
                                  ▲
                                  │ wraps
                  ┌───────────────┴─────────────────────────────────────────┐
                  │  RK: offline, on paper, with the owner. Never stored.   │
                  └─────────────────────────────────────────────────────────┘

 DK versions ──encrypt──► every E field        IK, LK ──HMAC──► every K field
```

- **Two independent copies.** Each DK, IK and LK version is stored twice: once wrapped under the WK, once under the RK.
- **Either wrapper alone unwraps every key**, and neither depends on the other: the RK copy is not wrapped "inside" the WK copy, and vice versa.
- **Losing the WK therefore loses nothing,** as long as the RK and the database (or any backup) exist.
- **Both copies travel with every backup.** The RK can recover any backup taken after the RK was set up. The WK is never needed for that.

**Invariant: no key version exists without its RK copy.** Every DK, IK and LK version that protects any stored value **must** have an RK-wrapped copy and a KCV.

- **At setup**, the RK copies are written in the same step that creates the keys.
- **New key versions need the RK.** The server never holds the RK, so it cannot wrap a new DK, IK or LK version under it alone. Creating a new version (scheduled rotation, the nonce threshold, compromise response) is therefore a **host-side ceremony**:
  1. the owner types the RK;
  2. it is checked against the RK's KCV;
  3. the new version is written with **both** copies in one transaction.
  A version cannot be created, or used for writes, without its RK copy.
- **WK rotation does not need the RK:** it only re-wraps the existing keys under a new WK, and their RK copies stay valid.
- **Monitoring:** the key report and the startup check count key versions lacking an RK copy. The count must be zero; otherwise the status page reports **critical**.

### Generation and storage

- **Generation:**
  - The RK is generated once, at the encryption setup, by a **host-side command** (planned: `npm run security:recovery-key -w @assistant/api`), using `crypto.getRandomValues` (256 bits).
  - It is **never** generated through the web app, sent over the network or written to a log.
  - The command wraps the DK, IK and LK under the RK, stores the wrapped copies and their key-check values, and prints the RK **once**.
- **Encoding:** 52 base32 characters in groups of 4, plus a 4-character checksum (truncated SHA-256 of the key) that catches typing mistakes. The checksum is error detection only, not a security mechanism.
- **Confirmation:** before the setup completes, the owner types the RK back. The command verifies it against the stored key-check values, then deletes nothing until this succeeds.
- **Storage:**
  - Printed on paper (two copies) and kept offline in two separate safe places;
  - **never** photographed, emailed, stored in cloud notes, or kept next to the wrapping-key backup;
  - anyone holding it and a copy of the database can read the archive. It is as sensitive as the archive itself.
- **Yearly drill:** a host command checks a typed RK against the key-check values. It decrypts nothing personal.

### Scenarios

| Situation | Consequence | Procedure |
|---|---|---|
| **Wrapping key lost** (secret store wiped, machine replaced, Worker secret deleted), database intact | The server cannot unwrap the data keys; the archive is unreadable until recovered | **Recover with the RK** (below). |
| **Recovery key lost**, wrapping key intact | No data is lost and nothing stops working, but the safety net is gone | **Replace the RK at once:** generate a new RK, wrap the keys under it, verify by re-entry, then delete the old RK-wrapped copies. Old **backups** still contain copies wrapped under the lost RK: whoever finds the lost paper could read those backups. Treat them as exposed if the RK may have been found. |
| **Both lost** | **The archive is permanently unreadable.** There is no back door, no escrow and no vendor recovery, and EVIE does not keep any other copy of the keys. Backups encrypted under the same keys are equally unreadable. | None. This is why the RK exists and why the drill matters. |
| Database lost, keys intact | Restore a backup (section 14). The WK (or the RK) opens it. | Restore runbook. |
| **Wrapping key compromised** | Anyone with it and a database copy can read the archive | Key compromise response (section 15). |
| **Recovery key compromised** | Same | Key compromise response; replace the RK. |
| Owner's device lost | No effect on encryption: no key is held on any device (decision 1) | Revoke the device (RUNBOOKS.md, runbook 2). |

### Installing a replacement wrapping key (recovery with the RK)

Host-side only, with the server stopped:

This is the complete process when the WK is lost. It uses **only** the RK and the database (or a backup), and never the lost WK.

1. **Stop the server.** Copy the database aside (evidence and fallback). Nothing in it is changed until step 6.
2. **Generate a new WK version** with the host command (or, on Workers, put a new secret). Write its offline backup **now**, before it protects anything.
3. **Type the RK** into the host recovery command, never into the web app. The command:
   - checks the typed RK's format checksum (typing errors);
   - checks it against the **RK's own KCV**.
   A wrong RK stops here, and nothing has been read or changed.
4. **Unwrap every key version from its RK copy.** For each owner, and for each DK, IK and LK version listed in `content_keys`:
   - unwrap the `rk` copy (AES-GCM; the associated data binds the purpose, owner, version and wrapper `rk`);
   - check the result against its KCV.
   Any failure (a missing RK copy, a failed authentication, a KCV mismatch) **stops the whole recovery** and names the version, with nothing written. A missing RK copy means the invariant above was broken: that version cannot be recovered with the RK.
5. **Re-wrap under the new WK:** fresh nonces, new `w<n>` copies. The RK copies stay as they are.
6. **One transaction** writes every new WK copy and marks the old WK's copies as superseded (kept until step 9). It changes **no encrypted field and no keyed hash**: the data and index keys are the same keys as before.
7. **Configure the new WK** in the secret store, and start the server. The startup check confirms that every key version unwraps under the configured WK and matches its KCV, and that every version still has its RK copy.
8. **Verify without exposing plaintext** (below): the canary, the full authentication sweep (counts only), the audit chain.
9. **Remove** the superseded WK copies. One audit entry, `encryption.recovered`, records the new WK version and the time; no key material is recorded.
10. **Treat the old WK as possibly exposed** if its loss could have been a theft (for example a stolen machine), and continue with the compromise response (section 15), which also replaces the RK.

The same procedure recovers **a backup** whose WK version is no longer available: run it against the restored file before the restore checks in section 14.

### Verifying recovery without exposing plaintext

- **Key-check values:** every unwrapped key matches its stored KCV.
- **Canary:** a synthetic canary record (random bytes, encrypted at setup) decrypts, and its HMAC matches the stored HMAC.
- **Full authentication sweep:** every encrypted field is decrypted in memory and **only the authentication result is counted**. The report shows counts per table, such as "12,345 of 12,345 authenticated". No plaintext is printed, logged or returned.
- **Audit chain:** `verifyAuditChain()` reports `verified`.

### Testing the whole process (synthetic data only)

A test builds a database with synthetic records, sets up encryption with a test WK and RK, and then:

1. **rotates the DK once** (a ceremony with the RK), so two DK versions protect data;
2. deletes the WK and confirms that reads fail closed;
3. recovers with the RK **only** (the test process has no access to the old WK);
4. installs a new WK;
5. checks that **both** DK versions, and the IK and LK, were recovered;
6. runs the full authentication sweep (100%);
7. checks that the canary decrypts, the email sign-in lookup still works, and the audit chain verifies;
8. recovers an **older synthetic backup** the same way.

Further cases:

- recovery with a wrong RK (one character changed, or a different key) is refused at the KCV check and changes nothing;
- creating a key version without the RK is refused, and a version lacking its RK copy is reported as critical (mutation check: remove the RK write and the test fails);
- a corrupted RK-wrapped copy is detected;
- with both the WK and the RK removed, the test asserts the archive is unreadable and that the tooling **says so** rather than claiming success.

## 11. Exports and backups

**Exports** (memory, life):

**Encrypted by default (decision 9):**

- The ordinary export is `{format: "evie-encrypted-export", kdf: "PBKDF2-SHA256", iterations: ≥600000, salt, nonce, ciphertext}`, encrypted with AES-256-GCM.
- The key comes from an **export passphrase** the owner chooses at export time.
- **Independent of the server's keys,** so an export can be opened anywhere.
- The integrity checksum stays inside the encrypted content.

**Plaintext export: only by an explicit owner action.**

- It is never the default and never offered as a shortcut.
- It is a separate, clearly labelled control. The owner must:
  - read a **warning** that the file will contain the archive in readable form, and that anyone who obtains the file can read everything in it, permanently;
  - **confirm** by typing a confirmation phrase;
  - have entered their password within the last 10 minutes.
- It is **audited** with its format (`memory.exported`, `format: "plaintext"`) and counts only.
- The file name is marked (`…-PLAINTEXT.json`), and the response is `no-store`.

**Planned tests (stage 6):**

- the default export is encrypted;
- a plaintext export without the confirmation, or without a recent password, is refused;
- the audit entry records the format.

**Backups:**

- A database backup contains ciphertext, wrapped keys and readable metadata.
- **Keys are never inside:** the WK lives in the secret store with an offline backup; the RK lives on paper.
- The deletion journal is backed up **separately** (section 12).
- Restoring requires the key versions the backup uses (section 14).

**F10.11, built (synthetic data only; Linux; server stopped):** `npm run security:backup -w @assistant/api -- list | verify <id> [--journal] [--with-recovery-key] | key-setup | create | restore <id> [--journal-backup <id>] [--audit-failure-recovery] [--journal-gap] [--with-recovery-key] | restore-recover` (`src/crypto/backup*.ts`, `restore.ts`).

| Part | Design |
|---|---|
| Keys | `BACKUP_KEYS` (`b1:<base64url 32 bytes>`, newest first; its own secret, in the startup reuse check; never a content key). HKDF gives a file key (AES-256-GCM) and a manifest key (HMAC-SHA-256). `key-setup` (the owner types the offline recovery key, checked against the database) stores each version's **recovery copy** (wrapped under the recovery key) and key-check value in `backup-keys.json`; a backup refuses a key without one, and every manifest carries its key's recovery copy, so a backup opens with the recovery key alone if `BACKUP_KEYS` is lost. |
| Snapshots | Server stopped, maintenance lock (decision D2). The live databases are opened **read-only** (never written, never checkpointed); both must verify (integrity, audit chain; journal chain and startup gate). `VACUUM INTO` the primary first, then the journal: consistent, single files, uncheckpointed WAL data included. Each snapshot is re-verified, encrypted, and its plaintext copy removed. |
| Format | 1 MiB chunks `[u32 length][12-byte nonce][ciphertext+tag]`; each chunk's associated data binds the backup id, file, index and a final flag (truncation, reordering, trailing data, cross-file and cross-backup splices refused). Manifest: canonical JSON with an HMAC; it holds schema (migration names and SHA-256s, schema hash), encryption state, key versions and key-check values, wrapper ids, audit head and key versions, row counts, file hashes; no content, no key material. `COMPLETE` (the manifest's SHA-256) is written last; a set without it is never restorable. |
| Layout | `BACKUP_DIR/<id>/` and `JOURNAL_BACKUP_DIR/<id>/`, separate dedicated directories (refused inside or containing the database or journal directories, or each other); 0700 directories, 0600 files; `inventory.jsonl`; nothing is ever deleted automatically (decision D4; only unfinished `.staging-*` directories are cleared by the next backup). |
| Restore | On a staging copy next to the database: authenticate and decrypt; schema known to this code (a newer or different migration is refused); integrity, audit chain matching the manifest; migrations in order; content keys load, or are recovered with the recovery key under the configured wrapping key; the live database and side files **copied as evidence** with hashes (never opened); live audit chain checked on a copy (failing: only with typed approval and re-verified evidence hashes, recorded as an audit-failure recovery, decision D3); the live journal (a failing one is never replaced) or a journal backup when lost (older than the database backup: typed gap acceptance); every rebuild block proven by the audit source, otherwise refused; deletions replayed; encrypted records authenticated; then one audited batch with `database.restored`: sessions deleted, devices revoked, recovery-code batches superseded, non-final actions cancelled (executing ones failed and marked uncertain, outcome unknown) (decision D5); owner isolation, foreign keys, integrity and the sign-in lookup checked. Installation renames the live side files and database aside (kept), staging into place, syncing the directory after each; `restore-recover` resumes a prepared installation or abandons an unprepared staging file, deciding from the files alone. |
| Limits | Everything after the backup is lost (the replaced database is kept as evidence). The audit chain cannot prove that a restore did not happen except through `database.restored`. Sign in with the password valid at backup time. Workers and D1 are not supported. Backups contain plaintext as long as the plaintext is not purged (encrypted at rest by the backup key). |

## 12. Deletion journal (decision 5: a separate append-only store)

**Purpose.** A backup restored after a deletion would bring deleted records back. The journal lets the restore procedure re-apply every deletion made after the backup was taken.

**Separation:**

| Host | Where the journal lives |
|---|---|
| Self-hosted Node | A separate SQLite file in a different directory |
| Workers | A separate D1 database binding (**unverified**) |

In both cases it is **never** inside the primary database or its backups, and it is backed up on its own schedule (it is small).

**Entry** (the minimum needed):

| Field | Content |
|---|---|
| `seq` | Its position in the journal |
| `entry_id` | Random |
| `kind` | `memory`, `memory_candidate`, `life_entity`, `life_link`, `conversation`, `preference`, `integration_record`, `integration_records_provider` |
| `record_id` | The deleted record's id |
| `owner_id` | The owner |
| `phase` | `intent` or `committed` |
| `deleted_at` | When |
| `prev_mac` | The previous entry's MAC |
| `key_version` | The journal key that signed it |
| `mac` | Its own MAC |

**No content, no titles, and no hashes of content.**

**Integrity:**

- Each entry's `mac = HMAC(DELETION_JOURNAL_KEYS[key_version], canonical entry)`, chained to the previous entry, with a protected head. This is the same construction as the F2.5 audit chain, with **its own key set**, separate from `AUDIT_KEYS` and the encryption keys.
- Verification walks the chain and reports codes and positions only: `mac_invalid`, `sequence_gap`, `head_mismatch`, `unknown_key_version`.

**Write order (write-ahead):**

1. Append `intent`.
2. Perform the deletion in the primary database (its own audited batch).
3. Append `committed`.

**Deletion is refused (decision 10)** whenever the journal:

- is **unavailable**: it cannot be opened, or the append fails; or
- **fails integrity verification.**

This fails closed: a deletion that is not journaled could come back after a restore. Re-applying an `intent` whose deletion never happened is safe, because the owner asked for it.

**Verification before each deletion.** Before step 1, the journal's head and its newest entry are checked (MAC and sequence), as the audit chain is checked before each audit write. Any failure refuses the deletion with `503 deletion_journal_unavailable` or `deletion_journal_integrity_failed`, and the record stays as it was. A **full** chain verification runs at startup and on demand; a failure there also refuses all deletions until resolved.

**What still works.** Only deletion and other erasures (deleting, and rejecting a memory candidate, which erases it) are blocked. Excluding a record from recall, reading and exporting still work, so the owner can hide something while the journal is repaired. The owner sees a clear message saying that deletion is paused, and why.

**Implementation status (stage 6, deletion journal: built; encryption itself stays OFF):**
| Part | Where | State |
|---|---|---|
| Schema (its own database) | `apps/api/migrations-journal/0001_deletion_journal.sql` | Built. Triggers keep it append-only (`journal_append_only`), each entry the next position chained to the head (`journal_out_of_order`), and the head forward-only onto the entry just written (`journal_head_forward_only`). The triggers are a guard, not the proof: the MACs are. |
| Entries, MACs, chain, head | `src/journal/deletion-journal.ts` | Built. `mac = HMAC-SHA256(key, JSON["evie.deletion-journal.v1", seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version])`; head `head_mac = HMAC(key, ["evie.deletion-journal.head.v1", seq, mac, key_version])`. Constant-time comparison. Appends from one process are serialised; a position taken by another process is retried, then refused as unavailable. |
| Tail check before every deletion, full verification at startup and on demand | `checkTail()`, `verify()` | Built. A failure is sticky: every deletion is refused until a full verification succeeds. Verification never skips an entry: a gap stops the walk and is reported. |
| Write-ahead deletion on all 8 kinds | `journaledDeletion()` in `memory/vault.ts` (delete, reject candidate), `life/graph.ts` (entity, link), `integrations/service.ts` (record, provider), `assistant/conversations.ts`, `assistant/store.ts` (also the `preference.remove` action) | Built. Nothing is journaled for a deletion that is refused before it starts (not found, another owner's, wrong state). `committed` is appended only when the deletion took effect; if that append fails, the deletion stands and its `intent` remains (re-applied by a restore). |
| Configuration | `DELETION_JOURNAL_KEYS` (own keys, in the startup reuse check), `DELETION_JOURNAL_PATH` (Node; refused if it is the database file or in its directory) | Built. Not configured, or not openable: every deletion is refused (`503 deletion_journal_unavailable`). `npm run setup` generates the key; `.env.example` puts the file in `./journal/`. |
| Workers | optional `DELETION_JOURNAL_DB` D1 binding | Code path only, **unverified** (never deployed). Without the binding, deletion is refused on Workers. |
| Re-application after a restore (section 14 step 3) | `src/journal/replay.ts` (`replayDeletions`) | **Building block only**, not a restore procedure. Verifies the whole journal first (nothing applied otherwise); selects every `committed` entry at or after the backup time and every `intent`, once per deletion, in journal order; applies only the bound owner's entries through the same domain functions (same erasure, same audit event in the restored database's chain), without journaling again; idempotent; stops at a failing entry and reports it. A provider-wide deletion is re-applied only to records created at or before it. |
| Status and host command | Settings → Security (`deletion_journal_unavailable`, `deletion_journal_integrity_failed`, `deletion_journal_key_missing`; `DELETION_JOURNAL_KEYS` key row with entries per version); `npm run security:deletion-journal -w @assistant/api -- verify\|status` | Built. Counts and codes only; never record ids, owner ids or key values. |
| Tests | `apps/api/test/deletion-journal.test.ts` | Creation and verification; modified, removed, reordered, duplicated, spliced and truncated entries; forged and unknown-key entries; append-only and in-order guards; refusal with no partial mutation (no journal, integrity failure, unreadable or unwritable journal); concurrency; retry and interruption; a real older backup file restored and deletions re-applied (resurrection prevented), idempotent re-runs, resumed runs, refusal on a tampered journal; owner isolation; key rotation; audit-chain consistency; no content in the journal; configuration rules. |

**Not built (a later stage):**

- **"Journal backup older than the primary backup"** check and owner confirmation: part of the restore procedure (stage 8).
- The restore procedure itself (section 14) and the commit stage it depends on (step 4).
- **Audit-chain recovery.** Decision 1 below: while the audit chain does not verify, deletion stays paused and no journal recovery runs. A separate audit-recovery design is required; there is no way around it today.
- **Workers.** Recovery is Linux (self-hosted Node) only; Workers stay paused for recovery pending a separate design.

### Recovery: rebuilding or initialising the journal (built; owner-approved design)

**Owner decisions applied:** (1) an audit chain that does not verify pauses deletion permanently until an audit-recovery design exists; (2) evidence is retained until every relevant backup has expired and every investigation is closed, never deleted automatically (no numeric period until a backup schedule exists); (3) a dry run requires the owner's password; (4) every inferred evidence category needs its own typed approval; (5) salvaged `intent` entries are dropped; (6) one initialisation against synthetic history after implementation; (7) Workers unsupported; (8) an allegedly missing or corrupted old journal that verifies stops the recovery and is preserved; (9) initialise mode also uses a new journal key version; (10) `unaudited_tombstone` and `tombstone_audit_mismatch` are reported and preserved, never replayed.

| Part | Where | What it does |
|---|---|---|
| Format 2 | `migrations-journal/0002_rebuild_format.sql` | Adds `format`, `origin`, `evidence_class`, `category`, `evidence`, `rebuild_id`, `recorded_at`, `marker` and the `journal_rebuild` marker kind. Live entries stay format 1 (v1 mac, all new columns NULL); format-2 rows have a v2 mac over every column. The CHECK is wrapped in `COALESCE(..., 0)` because a NULL CHECK result passes in SQLite. Existing chains keep verifying. |
| Blocks | `src/journal/rebuild-blocks.ts` | `begin` marker (mode, key version, manifest digest and counts, approved inferred categories), the rebuilt entries (one journal transaction), later an `end` marker (`completed` or `aborted`, `audit_ref`). |
| Audit events | same | `deletion_journal.rebuild_prepared` (names the block's last seq and mac), `deletion_journal.rebuild_completed` (names the end marker), `deletion_journal.rebuild_aborted` (written BEFORE its end marker). Counts and codes only; never record ids. Existing entries are reused, never duplicated. |
| Startup gate (P3) | `gateCheck`, called by `node.ts` | Deletion resumes only if the whole journal verifies, the whole audit chain verifies, and every block is valid: `completed` with exactly one matching prepared and completed entry; `aborted` with exactly one matching aborted entry. Codes: `audit_unverified`, `rebuild_incomplete`, `rebuild_unrecorded`, `rebuild_audit_duplicate`, `rebuild_audit_conflict`, `rebuild_manifest_mismatch`, `rebuild_block_invalid`. A later `verify()` never clears the gate. |
| Evidence (P5) | `src/journal/evidence.ts` | Read-only, inside one write-locked transaction of the primary database. Ids only from rows or audit entity ids, never from counts. No content is read (the `preference.add` payload never; its RESULT holds only the new id). See the table below. |
| Locks (P1) | `src/journal/locks.ts` | The server holds `<database dir>/evie-server.lock`; a recovery holds `<journal dir>/.maintenance.lock`; each refuses while the other is held. A lock is stale only on positive Linux process evidence (other boot id; no such process; same pid with another start time); another host, unreadable `/proc` or another platform is uncertain and refused. No confirmation can override. |
| Installation (P7) | `src/journal/install.ts` | The old journal set (J, J-wal, J-shm) is copied byte for byte into `evidence/<id>/` with SHA-256s before anything opens it; only a further copy is examined. The replacement is built next to J in rollback-journal mode (no WAL), sealed (no side files, synced), then J-wal, J-shm and J are renamed into the evidence directory (side files first) and the replacement renamed to J, syncing the directory after each rename. After a crash, `resolveInstall` decides from the files alone. |
| Recovery (P6) | `src/journal/recovery.ts`, `recovery-command.ts` | Initialise: I1 checks and evidence; I2 begin + entries (one transaction); I3 verify and re-collect; I4 prepared; I5 end; I6 completed. Rebuild: the same into the replacement, then install, then I6. `recover`: R-a (no prepared: aborted entry then end `aborted`), R-b (prepared matches: end `completed` then completed entry), R-c (completed entry missing); an unrecorded replacement is abandoned into the evidence directory; anything else stops. |
| Keys (P8) | `requireNewKey` | The first journal key must be a version no entry, head, earlier rebuild or retained evidence used; every version the journal or retained evidence depends on must stay configured (`key_version_missing`, `evidence_key_missing`, `key_version_not_new`). |
| Replay (P9) | `src/journal/replay.ts` | Rebuilt entries of `completed` blocks are always re-applied, whatever the backup time. Any invalid block, or an audit chain that does not verify, refuses the whole replay. The block's audit entries are read from `auditSource`: a backup older than the rebuild must be replayed with the chain of the database it replaces (or a newer verified backup). |
| Command (P10) | `npm run security:deletion-journal -w @assistant/api -- dry-run <initialise\|rebuild> \| initialise \| rebuild \| recover` | Linux only (`unsupported_platform` elsewhere), an interactive terminal, the owner's password every time, the maintenance lock. Counts and codes only. A failed run keeps the maintenance lock, so the server cannot start until `recover` runs. |

**Evidence per kind (confirmed = tombstone or absence PLUS matching verified audit evidence):**

| Kind | Confirmed | Inferred (own approval each) | Report-only (never written) |
|---|---|---|---|
| `memory`, `memory_candidate` | tombstone (`deleted` / `rejected`) + `memory.deleted` / `memory.rejected`, same id, `created_at` = `erased_at` | pre-chain audit row | no audit entry; audit at another time |
| `life_entity` | tombstone + `life.entity_deleted`, exact time | pre-chain audit row | as above |
| `life_link` | tombstone + `life.link_deleted` at `updated_at`, or (cascade) the parent entity's or memory's audit entry at the same time | pre-chain audit row | as above |
| `integration_record` | every deleted row is its own tombstone: grouped to `integration.record_deleted` (same provider, scope, external id, time and claim) or to `integration.records_deleted` (same provider and time, one claim, count equal to the audit's count) | pre-chain audit row | no audit entry; time or count differs (the import race) |
| `conversation` | `assistant.conversation_deleted` + absent | dangling `exchange_requests.conversation_id` / `memory_versions.source_conversation_id`; pre-chain audit | — |
| `preference` | `assistant.preference_removed` + absent; or a `preference.remove` action with `action.execution_succeeded` + absent | `action.reconciled` (by executor lookup, or by owner); added (audit or action result) and now absent; pre-chain audit | — |
| salvaged (rebuild) | committed entries of the old journal before its first failure, kept only if the database still shows the record erased or absent | — | intents dropped (decision 5) |

An audit entry naming a record that is still live, or a missing tombstone, is a **conflict**: the run stops and writes nothing.

**What cannot be recovered:** a deletion that left no evidence at all (for example a conversation deleted with its audit write lost and no surviving reference); deletions lost together with both the journal and the live database; a rebuild run after a restore cannot see later deletions. Old backup files still contain the content of records deleted after they were taken: the journal prevents restoring it, it does not erase backup media.

**Recovery procedures:**

| Situation | What to do |
|---|---|
| **Journal verification fails** | Stop. Preserve the file. If it cannot be restored from a verified journal backup, run `rebuild` (it preserves the old set and salvages only its verified prefix). |
| **Journal lost** | Restore the journal from its own backup when possible; otherwise `rebuild`. |
| **Deletions made before the journal existed** | `initialise` (appends a rebuild block to the existing, verified journal). |
| **A recovery was interrupted** | `recover`; deletion stays paused until it succeeds. |
| **Audit chain does not verify** | Nothing: deletion stays paused (decision 1). A separate audit-recovery design is required. |
| **Journal backup older than the primary backup** | Restore is allowed only after the owner confirms the gap (stage 8). |

## 13. Migration and rollback

**Principle:** nothing is destroyed until the owner commits. After the commit, recovery is **forward only**.

### Before commitment (reversible)

1. **Preconditions:**
   - WK installed and verified;
   - DK, IK and LK generated and wrapped;
   - the RK generated, written down and **confirmed by re-entry**;
   - the deletion journal running and verified;
   - the audit chain verified;
   - a **pre-migration backup** taken (plaintext: see step 6).
2. **Additive schema:**
   - new `*_ct` (ciphertext) and `*_mac` (keyed hash) columns next to the existing ones;
   - a `content_keys` table and a `migration_progress` checkpoint table.
   - Nothing is dropped and no existing rule is relaxed.
3. **Dual write:** new writes store both the plaintext column and its ciphertext and keyed hash (stage 3), so the copies stay in step during the migration.
4. **Backfill in batches:**
   - each batch reads rows, encrypts each value with a fresh nonce, and writes `*_ct` and `*_mac` **only where they are still empty and the row has not changed since it was read** (version or `updated_at` compared in the same statement);
   - the checkpoint is stored with the batch;
   - **interruption is safe:** a batch is atomic, and re-running resumes from the checkpoint and skips finished rows;
   - erased records (**T**) are skipped: there is nothing to encrypt, and nothing is ever recreated.
5. **Verify:**
   - **every** row's ciphertext is decrypted in memory and compared with its plaintext column;
   - every keyed hash is recomputed;
   - row counts per table are compared;
   - duplicate and conflict detection are run both ways and must give identical results;
   - a fixed set of synthetic searches must return identical results both ways;
   - the audit chain must still verify.
   - **Any mismatch stops the migration with the plaintext untouched,** and the report lists row ids only.
6. **Rollback** (any time before commit): switch reads back to the plaintext columns and clear the `*_ct` and `*_mac` columns. **No data is lost,** because the plaintext was never modified. The pre-migration backup remains the last-resort rollback point **until** commit.

### F10.10a: the reversible activation command (built; synthetic data only)

`npm run security:encryption -w @assistant/api -- status | start | run [--batches N] | verify | rollback` (`src/crypto/activation.ts`). It implements steps 3 to 6 above as a host command and nothing beyond them: **there is no committed state, no plaintext purge and no key destruction.**

| Command | Transition | What it does |
|---|---|---|
| `status` | none | State, read mode, checkpoint counts, key health. No password, no lock (read-only). |
| `start` | `plaintext` -> `backfilling` | Audited `encryption.backfill_started`. Every write is dual-written from now on (migration 0021); reads stay plaintext. |
| `run` | `backfilling` (F10.12: also `verified`, as the keyed-hash catch-up, state unchanged) | Resumable batches; each batch and its checkpoint are one atomic write; an existing copy is never overwritten (a copy that does not decrypt to the plaintext stops the run, by row id). `--batches N` stops after N batches. |
| `verify` | `backfilling` -> `verified` | Every copy decrypted and compared; every keyed hash recomputed; divergent `search_text` refused. Then **equivalence**: memory and life search, sign-in email lookup, import identity lookup, duplicate and conflict detection must give identical answers on the plaintext and the encrypted paths (`activation-equivalence.ts`). Only then a re-verification promotes the state (audited `encryption.backfill_verified`, state-conditional). Reads then come from the copies with no plaintext fallback. |
| `rollback` | `backfilling` or `verified` -> `plaintext` | Clears only the copies, keyed hashes and checkpoints (audited `encryption.backfill_rolled_back`). The plaintext of every table holding an encrypted field is hashed before and after; any difference is reported (`plaintext_changed`). |

Every state-changing command: Linux only (`unsupported_platform` elsewhere); an interactive terminal; the owner's password; a typed confirmation; the deletion journal's maintenance lock (so the server must be stopped and cannot start meanwhile); refused unless the audit chain verifies and the deletion-journal startup gate passes; refused unless the wrapping key is configured and every key version loads with its server copy and its recovery-key copy. Output is identifiers and counts only.

**Defect fixed in F10.10a:** the backfill batch queries aliased the record id as `rowId`; SQLite identifiers are case-insensitive, so `ORDER BY rowid` resolved to that alias (the random id text). With more rows than a batch, rows came in random order and the checkpoint could pass rows never written. `verify` would have reported them as missing (it never promoted such a state), but a resume could not fill them. The queries now order by the rowid alias `rid`; a regression test runs small batches over many rows.

### F10.12 Stage A: plaintext-independent identity (built; additive; synthetic data only)

The F10.12 inspection listed every database rule and application query that still needs plaintext. The owner approved eight decisions:

1. Purged values become NULL, with the encrypted copy's presence as the marker.
2. Approval binding uses opaque, random, single-use revision tokens, with one transition release that accepts the old `payloadHash` too.
3. Legacy unkeyed hashes in historical audit entries are kept; the audit chain is never rewritten.
4. Search after purge is decrypt-and-match only.
5. After irreversible commitment, pre-commit backups that could restore plaintext are refused.
6. Email folding must match SQLite NOCASE exactly (ASCII only).
7. Expired exchange request hashes are cleared only after their retry window.
8. `contentSha256` returns null now and is removed in a later release.

**Stage A** is additive only. It **changes no existing table definition, index, constraint or trigger** (the one `ALTER TABLE ... ADD COLUMN` is `action_requests.approval_token`), rewrites or removes **no plaintext**, does not change the encryption state, and rebuilds nothing. Plaintext, its indexes and every protection trigger stay authoritative. Stages B (rebuilds) and C (commit and purge) have **not** started.

*Migration 0023 (`0023_keyed_identity_stage_a.sql`):*
- **Preflight.** Refuses the whole migration (rolled back, nothing recorded, no temporary object left) with a precise report of row ids, never values, when:
  - a stored email is not ASCII NOCASE-canonical;
  - `email_lookup` is duplicated;
  - an integration keyed identity (version or current) is duplicated;
  - a keyed hash is shared by different plaintext;
  - one plaintext has two hashes under the same key version.

  It checks integration identity and content, and memory subject, attribute and content. Two hashes under different key versions (a rotation in progress) are expected and accepted.
- **Indexes:** keyed mirrors of the integration identities. These are `idx_integration_records_version_mac` and `_current_mac` (both UNIQUE and partial), `idx_integration_records_identity_mac`, and `idx_memories_key_mac`. Rows without a hash fall outside them, and different key versions give different hashes, so they are never stricter than the plaintext indexes they mirror. `idx_users_email_lookup` was already UNIQUE (0020).
- **Approval tokens:** `action_requests.approval_token`, a 64-hex value with a CHECK and a UNIQUE partial index. It is filled for every action that can still be approved (`proposed`, `prepared`, `awaiting_approval`); approved actions keep their approvals unchanged. The token rules:
  - a new action has a token;
  - a token changes only to a new one, with a new payload or on entering `prepared` or `awaiting_approval`;
  - an action awaiting approval always has one;
  - approving always consumes it, setting it to NULL in the approving statement.
- **Keyed binding hashes.**
  - `action_requests.payload_mac` follows the 0022 rule. Its drivers are type, resource and the stored payload.
  - `action_approvals.payload_mac` must equal its action's hash. Later it may only be set to the action's hash of the same payload (backfill, re-key) or cleared, and clearing can only invalidate.
  - `action_requests_mac_binding` requires approving and starting execution to use an approval carrying the action's current `payload_mac`. This is the keyed counterpart of the `payload_hash` rule, which stays.
  - `exchange_requests.request_mac` is required while encrypted and absent in `plaintext`. It is never filled or changed later, only cleared.

*Application:*
- **Email.** `emailSchema` folds ASCII letters only. U+212A KELVIN SIGN, which Unicode `toLowerCase()` turns into `k`, is now refused instead of accepted. A sweep of every Unicode code point confirmed that no non-ASCII input is accepted, so equal `email.v1` hashes, byte-equal canonical addresses and NOCASE-equal addresses always agree. The `email.v1` backfill and dual-write refuse any non-canonical input (`isNocaseCanonicalEmail`).
- **Approval (transition release).** `POST /actions/:id/approve` takes `{ approvalToken }` or, in this release only, `{ payloadHash }`, and exactly one of them. `ActionInfo.approvalToken` is shown only while the action is awaiting approval; the web app sends the token when it has one.
  - The server compares the presented value in constant time.
  - It then re-checks the **stored** payload, read through the encrypted reader, against `payload_hash` and against `payload_mac`. The keyed hash is required while encrypted reads are on.
  - The token, both hashes and the revision are conditions of the same atomic statements that insert the approval (which copies `payload_mac` in SQL, never from client input) and consume the token.
  - Execution checks the approval's hash against the action's, recomputes the binding before the claim, conditions the claim on it, and checks it again immediately before the effect (`payload_binding_failed`, certain: nothing ran).
- **Audit.** New `action.proposed`, `action.payload_changed` and `action.approved` entries name `payloadMac` (and `previousPayloadMac`) whenever a keyed hash exists, and the unkeyed hash only in state `plaintext`. `action.approved` records `binding: approval_token | payload_hash`. Historical entries are untouched and the chain verifies across the migration and activation.
- **Exchange idempotency.** The claim stores `request_mac`, and a retry must match the unkeyed hash **and**, when the row has one, the keyed hash (under the key version it names). Behaviour is otherwise unchanged: replay, in progress, reclaim when stale, and refusal of a reused id.
- **Conversation rename.** While encrypted reads are on, the guard compares the **decrypted** title. The UPDATE is a compare-and-swap on the encrypted copy that was decrypted, since every title write stores a new copy. In plaintext mode it works as before.
- **Integration erasure** of every version selects by `external_id_mac` (candidates under every key version held) while encrypted reads are on. `contentSha256` is always null.
- **Deletion-journal evidence** groups integration tombstones by `external_id_mac` when both rows carry one under the same key version. Otherwise it uses the legacy plaintext identity: state `plaintext`, a row without a hash, or a rotation in progress. The collected evidence is identical to the legacy grouping.
- **Backfill, verification and rollback.** `payload_mac` joined `KEYED_HASH_REGISTRY`; its companion statement copies each new or re-keyed hash to the approvals of the **same** payload in the same batch, so an approval made before activation stays valid. `verifyBackfill` also checks that every approval of an action's current payload carries the action's hash. `APP_KEYED_HASHES` (`request_mac`, approvals' `payload_mac`) are cleared by rollback. `DEFERRED_KEYED_HASH_COLUMNS` is now empty.

*Upgrading a database that is already `verified`:* rows written before 0023 have no `payload_mac`. Until they are filled:
- verification reports them missing;
- approval and execution of those actions are **refused** (`action_not_approvable` / `action_not_executable`), never accepted on the unkeyed hash alone.

The **keyed-hash catch-up** (`catchUpKeyedHashes`) fills **only missing** registry hashes, in `backfilling` or `verified`. It uses the backfill's conditional writes and stops, carries each new hash to approvals of the same payload, and does **not** change the state or touch any plaintext or encrypted copy. It is audited as `encryption.keyed_hashes_caught_up`, with counts only. To run it:
- `security:encryption run` in state `verified` runs the catch-up, under the same safeguards as every encryption command (server stopped, password, confirmation, gates). In `plaintext` it is refused.
- A restore runs it on the staging database before its verification (step 9), and records `keyedHashesCaughtUp` in `database.restored`. A verified backup from before 0023 therefore restores and verifies.

*Not done in Stage A, and why:*
- **Clearing expired `exchange_requests.request_hash` (decision 7).** The column is `NOT NULL CHECK (length = 64)`, and the protection trigger `exchange_requests_owner_immutable` (0013) forbids changing it. Clearing therefore needs the Stage B rebuild, and Stage A must keep both unchanged. New rows still store the unkeyed hash beside `request_mac` until then.
- **Unkeyed `payload_hash` and `content_hash` columns** keep being written: they are NOT NULL or CHECK-bound, are compared by the existing protection triggers, and their removal belongs to Stages B and C.
- **The legacy `payloadHash` approval path** remains for this one transition release, as approved.
- **During a key rotation** the keyed unique indexes cannot detect a duplicate across key versions. The plaintext indexes, which stay, still do. Re-keying (`start` + `run`) brings every hash to the current version before any later stage may rely on the keyed indexes alone.

*Verification:*
- `test/f10-12-stage-a.test.ts`: migration additivity and preflight refusals, email folding and concurrent registration, tokens (reuse, stale, wrong, malformed, concurrent), the keyed binding at approval, claim and run, the database rules, activation, rotation and rollback, exchange request hashes, the rename guard, integration identity, evidence equivalence, and the untouched historical audit entries.
- `f10-backup-restore`: keyed bindings and tokens survive backup and restore and still verify.
- Web tests: the token is sent.

### F10.12 Stage B: purge-ready schema (built; table rebuilds; synthetic data only)

The owner approved five Stage B decisions:

- **D1:** a separate, initially empty `encryption_commitment` table; `encryption_state` is not rebuilt.
- **D2:** a dedicated, guarded migration path for table rebuilds.
- **D3:** a fixed 7-day retention period for `exchange_requests.request_hash`.
- **D4:** unkeyed `payload_hash` and `content_hash` may become NULL (only by purge, with the keyed hash kept).
- **D5:** ciphertext re-encryption and data-key retirement are deferred to a later stage.

**Nothing in Stage B commits encryption or purges plaintext.** `encryption_commitment` is created empty, and while it is empty every replaced rule behaves as before. A pre-commitment purge is refused (`dual_write_required`).

*The guarded rebuild path (`src/db/migrate-node.ts`).*
- A migration whose first line is `-- evie:rebuild` declares:
  - the tables it rebuilds;
  - the existing objects it replaces;
  - the objects it adds or drops;
  - the columns it adds.
- **Where a rebuild may run.** Only:
  - on a database created by the same call (fresh, no data);
  - on a restore's staging copy (`authorised: 'staging'`);
  - through the maintenance command (`authorised: 'host_command'`).

  `db:migrate` and every other caller are refused before anything is written (`rebuild_requires_maintenance_command`).
- **Pragmas.** `foreign_keys = OFF` and `legacy_alter_table = ON` are set **outside** the transaction (inside one, the foreign-key pragma is a no-op), and checked to have taken effect.
  - With foreign keys on, dropping a parent table runs an implicit DELETE. In the Stage B inspection that **silently** applied `ON DELETE SET NULL` to `memories.source_message_id` during a test rebuild of `messages`.
  - With the modern rename, triggers of other tables that name the table fail to resolve.
- **One transaction (`BEGIN IMMEDIATE`).** For each table it:
  - renames the old table away;
  - creates the new definition;
  - copies every row **with its explicit rowid**, in identical column order;
  - drops the old table;
  - recreates every index and every trigger, in the original creation order (so the same rule refuses first).
- **Checks before COMMIT** (any difference means ROLLBACK):
  - every schema object compared with its snapshot taken inside the transaction: undeclared changes, missing, moved or unexpected objects are refused, and a declared replacement must actually change;
  - column names, order and types (declared new columns only, and they must start empty);
  - per-table row counts, and a SHA-256 per column over `[rowid, value]` in rowid order, for **every** table;
  - `PRAGMA foreign_key_check` (also before);
  - `PRAGMA integrity_check`.

  The pragmas are restored afterwards in every case.

*Migration 0024 (`0024_purge_ready_rebuild.sql`), generated from the post-0023 schema and reviewed.* It rebuilds 16 tables: `users`, `trusted_devices`, `messages`, `user_preferences`, `personality_settings`, `notification_preferences`, `memories`, `memory_versions`, `life_entities`, `life_entity_versions`, `integration_records`, `integration_connections`, `action_requests`, `action_approvals`, `exchange_requests` and `operator_sandbox_items`.

- **Table definitions.** The plaintext columns that were NOT NULL (or length-checked) may be NULL. A presence CHECK requires the plaintext **or** its encrypted copy. Specific changes:
  - `users`: the inline `UNIQUE COLLATE NOCASE` becomes the partial unique index `idx_users_email (email COLLATE NOCASE)`, and an email-less row needs its `email_lookup`.
  - `memories` / `life_entities`: `search_text` may be NULL only with its base value purged.
  - `integration_records`: a deleted row must have no copies of title and body. `content_hash` may be NULL on a live row only once title is purged and `content_mac` exists.
  - `integration_connections`: a connected row needs `credential_ref` or its copy; a disconnected row has neither.
  - `action_requests`: `payload_hash` may be NULL only with the payload purged and `payload_mac` present.
  - `action_approvals`: `payload_hash` or `payload_mac` is required.
  - `exchange_requests` gains `request_hash_cleared_at`.
- **Every unchanged object** is recreated byte for byte, which the runner verifies. The 7 cross-table triggers that name rebuilt tables are not touched at all.
- **58 rules are replaced.**
  - **Dual-write (0021) and keyed-hash (0022/0023) rules.** Every original clause is reused **verbatim**: the generator parses each live trigger and refuses to continue unless every clause belongs to exactly one field. Each clause applies only while the value is not purged. Around them:
    - a purge (value to NULL) needs the commitment and keeps the encrypted copy unchanged (record-version binding included);
    - a purged value never loses its copy except when its row is erased;
    - no new plaintext is written after commitment (erasure's fixed tombstone values excepted);
    - a purge keeps every keyed hash.
  - **The final-state, append-only and approval rules.** These are the 16 rule triggers: `memories_valid_update`, `memory_versions_append_only`, `life_entities_change`, `life_versions_append_only`, `life_links_change`, `integration_records_change`, `integration_connections_change`, `operator_sandbox_items_change`, `action_requests_transition`, `_purpose_fixed`, `_token_update`, `action_approvals_new`, `_consume_once`, `_mac_update`, and the two exchange rules.
    - Each compares an encrypted or derived column in its **purge-tolerant** form: unchanged, or purged after commitment with its copy unchanged.
    - A purged value's encrypted copy may not change where the plaintext could not.
    - An erasure requires the copies gone: **ERASED** means empty or NULL plaintext and **no** copy; **PURGED** means NULL plaintext **with** its copy.
    - Payload binding compares `payload_hash` or, once both are purged, a **non-NULL** `payload_mac`. NULL never matches NULL.
- **New rules:**
  - `encryption_commitment`: inserted only in `verified`; never updated or deleted.
  - `encryption_state_committed`: after commitment the state stays `verified`, so a rollback that would clear copies is refused.
  - No new derived plaintext after commitment.
  - An approval's NULL `payload_hash` needs commitment.
  - `exchange_requests_hash_insert` / `_hash_retention`: a request is inserted with its hash. The hash is cleared only together with `request_hash_cleared_at`, at least **7 days** after the row's last update. A completed request stays final in every other respect.

*Maintenance command:* `npm run security:schema-migrate -w @assistant/api` (`src/crypto/schema-migrate.ts`). It requires Linux, an interactive terminal, the owner's password, the maintenance lock (server stopped), a verified audit chain and deletion-journal gate, `integrity_check` and `foreign_key_check`, free space of at least three times the database plus WAL, and the typed confirmation `REBUILD THE DATABASE SCHEMA`. It then:
1. takes a **fresh F10.11 encrypted backup and verifies it**;
2. migrates on the guarded path;
3. checks integrity, foreign keys, the audit chain, encrypted storage (`verifyBackfill`) and the journal gate again.

A failure before COMMIT leaves the database unchanged and names the backup. **Rollback:** restore that backup with the code version that matches it.

*Restore:* the staging copy of a pre-0024 backup is migrated forward on the guarded path, under `authorised: 'staging'`.

*Application:*
- Approval binds on `payload_mac` alone once `payload_hash` is purged, and `payloadHash` in `ActionInfo` may be null.
- Exchange hashes past retention are cleared at claim time (`clearExpiredRequestHashes`). A cleared request then matches by its keyed hash only; with neither hash it never matches, so the reused id is refused (409) rather than replayed or re-run.
- Deletion evidence treats a NULL (purged) external id as unknown: it never matches anything, not even another NULL.

*Not done in Stage B, and why (Stage C prerequisites):*
- **Application writes after commitment** (now built in Stage C preparation part 1, below). Commitment refuses every new plaintext. These application writes still store plaintext and are therefore refused once committed: creating or rotating a session (device label), renames, new preferences, imports of new items, and action effects. Reads, keyed lookups (sign-in lookup, import identity and change detection), search, approval and claim of an existing action, and erasure work on purged rows (tested). Switching writes to ciphertext-only is Stage C work.
- **Verification of purged rows.** `verifyBackfill` compares each copy with its plaintext, so it would report a purged row's copy as "unexpected". This verification is used by activation and restore, and the commitment stage must replace it with a copy-only check.
- **Pre-commit backups after commitment (decision 5) and the purge itself** are Stage C.
- **Ciphertext re-encryption and data-key retirement** are deferred (D5).
- **Mixed key versions after a purge.** Without plaintext, evidence cannot group tombstones whose keyed hashes are under different key versions; such tombstones are reported rather than assumed. Stage C must re-key every hash to one version before purging.

*Verification:* `test/f10-12-stage-b.test.ts` covers:
- the runner's authorisation;
- preservation of all 16 tables, in plaintext and encrypted states, with one test per table: rows, explicit rowids including gaps, indexes and triggers, the declared schema differences only, the 7 cross-table triggers, foreign keys and integrity;
- verifier refusals (a lost trigger, a changed value, renumbered rowids, an undeclared object or change);
- an interruption at every step and a real `SIGKILL` crash mid-transaction;
- the commitment, purge and erasure rules;
- the application on a purged database;
- the 7-day retention in plaintext and encrypted modes;
- NULL-identity evidence;
- pre-0024 backup restore, an interrupted staging migration, encrypted restore with replay of an imported-record deletion;
- the maintenance command.

*Mutation testing:* 30 mutants of the Stage B safeguards (runner, migration rules, approval binding, evidence, retention, maintenance command, restore). 29 are caught. One survives because it is equivalent in practice: dropping the keyed-hash condition from the NULL-hash payload match in `action_requests_transition` / `action_approvals_new`. The same case is refused independently by `action_approvals_mac_insert`, `action_requests_mac_binding` and the CHECK constraints.

*Cross-version rollback drill (synthetic):*
1. The pre-Stage-B code (`7333e4b`) built an encrypted, verified database at schema 0023.
2. The new `security:schema-migrate` took and verified a backup, then migrated it to 0024.
3. The pre-Stage-B code restored that backup in normal mode, re-applying no migrations: schema back at 0023, memories identical, audit chain and encrypted storage verified, sign-in working.

### F10.12 Stage C preparation, part 1: plaintext-free writes after commitment (built; synthetic data only)

This part changes nothing before commitment. No commitment row is written and no plaintext is purged.

*Application (`crypto/dual-write.ts`):*
- The sealer now reports whether the database is committed: the `encryption_commitment` table exists and holds its row. A committed database whose state is still `plaintext` is refused (fail closed).
- Every encrypted write passes its plaintext value through `sealer.stored(...)`. Before commitment this returns the value unchanged, so writes are exactly as before. After commitment it returns NULL for every non-empty value; only the copy (`*_ct`) and the keyed hash are stored.
- The same applies to derived values: `search_text` and the unkeyed hashes (`content_hash`, `payload_hash`).
- The write sites covered are:
  - devices, sessions and session rotation;
  - users (email, display name);
  - notification preferences;
  - conversations, messages and renames;
  - preferences and personality;
  - memories (create, correct, versions);
  - the life graph (entities, versions, links);
  - integrations (credential references, imports);
  - actions (proposal, transition, sandbox effects);
  - exchange requests.
- Two writes now condition on the raw stored values (plaintext and copy) instead of the plaintext alone, so that they still match a purged row: session rotation and memory correction.
- Erasure is unchanged. It writes `''` or `'{}'`, which the commitment rules allow.

*Exchange request hashes (decision 1):* after commitment a new exchange request stores only its keyed hash (`request_mac`). `request_hash` is NULL and `request_hash_cleared_at` is set to the creation time. Before commitment the unkeyed hash is stored as before. The existing 7-day retention is unchanged: it clears unkeyed hashes only, never `request_mac`. Retries of the same request still match on the keyed hash; a different body under the same id is refused.

*Migration 0025 (`0025_committed_keyed_request_hash.sql`):*
- It replaces `exchange_requests_hash_insert`. Before commitment it accepts exactly the inserts accepted before. After commitment it also accepts a keyed-only insert, but only when `request_mac` is set and `request_hash_cleared_at` equals `created_at`.
- It adds `memories_commitment_derived_insert` and `life_entities_commitment_derived_insert`. After commitment these refuse an insert that carries non-empty `search_text`. The Stage B rules covered updates only.
- It adds or changes no data; on an uncommitted database it is a no-op.

*Verification:* `test/f10-12-stage-c1.test.ts` drives every write path above on a committed test database. It checks that no row holds plaintext (other than the empty `'{}'` erasure marker), that every value reads back correctly through the decrypting reader, and that exchange retries behave as above. The same paths on an uncommitted database store plaintext exactly as before. The database rules are exercised directly. The Stage B tests were updated where behaviour after commitment changed on purpose: new preferences, sign-in and rename now succeed, ciphertext-only.

*Mutation testing:* 17 mutants of the sealer, the write sites and migration 0025. 16 are caught. One is equivalent: dropping the copy comparison from the session-rotation condition. A rotation never changes the label, so the plaintext and copy comparison already decide the same rows; the check is kept as defence in depth.

*Rollback drill (synthetic):*
1. The pre-part-1 code (`fcfc9ad`) built an encrypted, verified database at 0024 and took backup B0.
2. The new code opened it, applied 0025 and found every memory row byte-identical. It verified encryption, wrote new data (plaintext and copy, as before commitment) and took backup B1. It then restored B0, re-applying 0025, and verified the restored database.
3. The pre-part-1 code refused B1 (`backup_schema_unknown`, fail closed). It restored B0 with no migrations: schema back at 0024, memories identical, encryption verified, writes working.

### F10.12 Stage C preparation, part 2: purged-record verification, commitment evidence, backup and restore (built; synthetic data only)

**The irreversible commitment and the purge have NOT been performed.** Every `encryption_commitment` table outside throwaway test databases is still empty. No plaintext has been purged, erased or overwritten. Nothing in `src/` can write a commitment or a marker: tests use a synthetic fixture (`test/commitment-fixture.ts`) on throwaway databases only.

*Purged-record verification (`verifyBackfill`, hash backfill, catch-up, restore step 9):*
- **Before commitment nothing changes.** Each copy is compared with its plaintext. A plaintext NULL with a copy is still reported as `unexpected`. The report gains two fields, which stay empty before commitment: `purged` (a count) and `inconsistent` (row ids).
- **After commitment, a purged value** (plaintext NULL, copy present) is decrypted with its full binding: table, column, row, owner and record version. If it authenticates it counts as `verified` and `purged`. Otherwise:

  | Case | Reported as |
  |---|---|
  | Copy does not authenticate (tampered, moved, wrong key) | `corrupt` |
  | Copy decrypts to an empty value (a copy is never made of one) | `inconsistent` |
  | Plaintext and copy both NULL in a column that was NOT NULL before 0024 (`PURGE_REQUIRED`; a test checks the list against the 0023 schema) | `missing` |

  The last case is a value that lost its copy. It is never treated as erased, because erasure writes `''` or `'{}'` and no copy.
- **Keyed hashes** are recomputed from the decrypted value of a purged driver. Derived drivers are recomputed from their decrypted source exactly as the application writes them:
  - `memories.search_text` = `normalise(content)`;
  - `integration_records.content_hash` = SHA-256 of `[kind, title, body, occurred_at]`.

  A value that is empty or NULL without a copy stays as it is; nothing is invented. A purged driver whose copy does not authenticate makes its hash `corrupt`. Backfill and catch-up stop with `existing_ciphertext_mismatch` and write nothing.
- **Conditional hash writes** compare the stored values. For purged rows they also require that the copy is unchanged. Before commitment the SQL is identical to before.
- **Derived search text** of a purged memory or life entity must be NULL (purged) or exactly the value derived from the decrypted source (a row not yet purged). A stale remnant, a value with neither plaintext nor copy, or a copy that does not authenticate is reported by row id.
- **Approvals:** an approval whose unkeyed hash was purged with its action's is bound by the keyed hash alone.

*Authenticated external commitment evidence (owner decision 2; `src/crypto/commitment.ts`, journal migration `0003_commitment_marker.sql`):*
- **The journal side** is one marker per generation: format 3, kind `encryption_commitment`, phase `marker`.
  - The v3 mac covers every column, including the generation.
  - The marker body records: the event, the generation, the commitment identity, the owner, the commit time, the data-key version, and the primary audit head the marker was written against.
  - The journal rules (append-only, in order) make generations 1, 2, … strictly consecutive and unique, with one identity and one owner.
  - Journals without markers behave exactly as before. Replay, rebuild blocks and deletion evidence never treat a marker as a deletion.
- **The database side** is the `encryption_commitment` row plus, for every generation, an audit entry `encryption.commitment_marker`. The audit chain authenticates it under AUDIT_KEYS, and it names the journal entry's sequence number and mac.
- **The commitment identity** is `ec1:` + SHA-256 of the owner, commit time and data-key version, so it is bound to the row.
- **Write order (for the later stage):** the journal marker first, then one audited primary batch.
- **Classification** (`assessCommitment`): only `none` and `committed` (both sides agree on the generation) establish a state. Everything else fails closed with a code:

  | Code | Meaning |
  |---|---|
  | `commitment_evidence_invalid` | Malformed, duplicated or skipped records |
  | `commitment_evidence_incomplete` | A row without its record, or the reverse |
  | `commitment_evidence_mismatch` | Same generation, but a different identity, event, sequence number, mac, owner, time or key |
  | `commitment_marker_missing` | The journal is older than the database: a stale or replaced journal |
  | `commitment_marker_pending` | The journal is exactly one generation ahead, written against this database's current audit head: an interrupted write. A database rolled back to exactly that state looks the same and is also refused. |
  | `commitment_database_behind` | Any other journal lead: a database-only rollback |

- **Fail closed:**
  - The deletion gate (`gateCheck`) runs the classification. This pauses deletion and refuses backups, restores' post-gate, schema migration, activation and the journal command.
  - The sealer refuses every encrypted write (503 `encryption_unavailable`) in three cases:
    - a committed database has no journal, an unreadable journal, or a verdict other than `committed`;
    - an uncommitted database's journal holds any marker;
    - the commitment state cannot be established in any other way.
  - Before commitment, with no marker anywhere, writes are unchanged.
- **Known limit:** a journal rebuilt by the recovery command carries no marker. A committed database then fails closed with `commitment_marker_missing`. Re-recording a marker needs owner approval and belongs to the commitment stage; no unauthenticated fallback exists.

*Backup and restore compatibility:*
- **Manifests:** each primary manifest records the copy's commitment facts (committed, generation, identity, and each record's journal sequence number and mac). Each journal manifest records its markers. Manifests from before part 2 carry no such field and are taken as "no commitment"; the decrypted copy must then hold none.
- **`verifyBackup`** checks that the copy's evidence is exactly what the manifest records. For a committed copy it also verifies every encrypted record without plaintext, using the purged-record rules.
- **Restore step 7b** (before replay):
  - The staged copy's evidence must match its manifest.
  - The established generation is the highest recorded by any of: the live database (only when its audit chain verifies; when it does not, any commitment it shows is refused as unverifiable), the journal being installed, and every authenticated backup manifest in both backup directories.
  - A manifest that claims a commitment but does not authenticate makes the evidence unverifiable (refused).
  - All sources must name one identity.
  - A backup below the established generation is refused: `backup_precedes_commitment` (a pre-commitment backup) or `backup_commitment_stale` (an older generation).
  - The database and its journal must classify as exactly the database's own state.
- **Old database plus old journal:** with both live files lost, a pre-commitment database backup with a pre-commitment journal backup is still refused, because the post-commitment manifests establish the commitment. The commitment stage must therefore take a backup immediately after committing (to be part of its preflight).
- **Crash recovery** (`recoverRestore`) re-runs these rules against the journal that will be live, and the manifests, before installing a prepared copy. It never installs one that the evidence has moved past.
- **Replay on purged copies** erases as before: an erased record has no copy and no hash, and every other purged value stays purged.
- **Unchanged:** the F10.11 safeguards (authentication, recovery key, audit and journal gates, evidence copies, invalidation) are as before.

*Verification:* `test/f10-12-stage-c2.test.ts` (20 tests) covers:
- the `PURGE_REQUIRED` list against the 0023 schema;
- unchanged behaviour before commitment;
- clean verification of a purged database from copies alone;
- each kind of damage reported by row id: tampered copy, lost copy, wrong keyed hash, empty copy, remnant search text;
- erased versus purged;
- catch-up from decrypted copies;
- journal migration 0003, which preserves entries and macs, keeps markers monotonic with one identity and one owner, and keeps them out of replay and rebuild blocks;
- generation 1 to 2;
- an interrupted marker operation (pending);
- a database-only rollback (pending for the exact pre-commit state, behind for an older one);
- a stale journal (older copy, older generation);
- a bare commitment row;
- tampered and forged evidence;
- the backup and restore cases:
  - before commitment, unchanged;
  - committed and purged copies verify and restore;
  - tampered, lost and wrong-hash backups are refused;
  - a pre-commitment backup is refused against live evidence and against manifests;
  - an old database with an old journal is refused;
  - an unauthenticated manifest is refused;
  - a stale generation is refused;
  - an interrupted restore is completed, then refused once the evidence moves past it;
  - replay with purged records;
- a committed database opened without its journal (writes refused).

The Stage B and part 1 tests now commit through the synthetic fixture. Behaviour changed on purpose here: a bare commitment row without its marker now fails closed.

*Mutation testing:* 44 mutants of the part 2 safeguards (purged-record verification, hash inputs and conditional writes, commitment classification, the sealer guard, journal format and rules, backup and restore rules). 42 are caught. The first run caught 30; the 12 survivors that were real gaps each got a targeted test and are now caught. The 2 remaining survivors are equivalent:
- **The explicit marker branch in `parseBlocks`.** Without it, a format-3 row falls through to the same "interleaved while a block is open" rule.
- **The `bad` flag for a value with neither plaintext nor copy in the search-text check.** There `bad` is true only when the value is NULL, and both callers already reject a NULL value.

*Cross-version rollback drill (synthetic):*
1. The pre-part-2 code (`bcba349`) built an encrypted, verified database with a file journal holding a deletion, and took backup B0.
2. The part 2 code opened it:
   - Journal migration 0003 applied, with every entry's sequence number and mac unchanged; the journal verified.
   - The commitment state was `none` and the gate passed; memories were identical and verification was clean (`committed: false`).
   - New writes kept their plaintext, as before commitment.
   - It took backup B1 (manifest: no commitment) and restored B0 cleanly.
3. The pre-part-2 code restored B1 with the 0003 journal live. The journal verified, the gate passed and encryption verified. Writes and a journaled deletion worked, and the journal still verified.

### F10.12 Stage C preparation, part 3: re-keying and the commitment preflight (built; synthetic data only)

**The irreversible commitment and the plaintext purge have NOT been performed.** Neither re-keying nor the preflight writes a commitment, a marker or a purge. Outside synthetic test fixtures in throwaway databases, `encryption_commitment` is empty and all plaintext is intact.

*Re-keying keyed hashes (owner decision 3; `rekeyKeyedHashes` in `crypto/encrypted-storage.ts`; `security:encryption rekey [--batches N]`):*

**Procedure**
1. Rotate the index and/or lookup key with the recovery key (`addKeyVersion`). New writes use the new version at once, and lookups match every version held.
2. Run `security:encryption rekey`. It requires: the server stopped, the owner's password, the typed confirmation `RE-KEY KEYED HASHES`, the audit chain and journal gate, and healthy keys.
3. Run it again until it reports that every keyed hash is on the current key version.

**Rules**
- **State:** only in `verified`, and the state never changes. (`startBackfill` would move it to `backfilling`; after commitment that is refused, and reads would fall back to plaintext.)
- **Inputs:** before commitment, the stored plaintext. After a purge, the decrypted and authenticated copy, with derived inputs recomputed exactly as the application writes them (part 2).
- **Each row is checked first.** The stored hash must be the hash of the row's input under the version it names (constant time). The run stops and writes nothing for that batch on any of:
  - a hash under a version not held (`unknown_key_version`);
  - a wrong or malformed hash, or a hash with nothing to hash (`existing_hash_mismatch`);
  - a copy that does not authenticate (`existing_ciphertext_mismatch`);
  - a foreign owner or a non-canonical email;
  - a new hash that would duplicate a unique lookup (`unique_conflict`; the batch rolls back whole).
- **Writes are conditional.** The hash must still be the one read, every driver as stored, and every copy used unchanged. A concurrent application write therefore always wins: its hash is already current. The skipped row is re-keyed by the next run.
- **Approvals** holding the action's old hash follow it in the same batch, and only once the action holds the new one.

**Resumable and audited**
- Each batch's writes and its `encryption.rekey_progress` entry (run id, column, number of conditional writes) are one atomic audited batch.
- `encryption.rekey_started` opens a run; `encryption.rekey_completed` closes it once no keyed hash remains on an older version.
- An interrupted run is resumed under its run id, and rows already re-keyed are not touched again. A run never re-keys a row twice: the progress counts add up exactly to the number of hashes re-keyed (tested).
- Audit entries hold ids, versions and counts only.

**Keys and lookups**
- No key is retired or removed: older versions stay until retirement is separately authorised.
- Lookups and uniqueness behave as before. Sign-in, duplicate-memory detection and import identity are tested before and after.

*Key-version verification:* `hashesNotOnCurrentVersion` counts the keyed hashes not on their ring's current version. `verifyBackfill` still reports `olderKeyVersion`.

*The commitment preflight (`commitmentPreflight` in `crypto/preflight.ts`; `security:preflight`):*
- **How it runs:** read only and fail closed. It needs the server stopped (maintenance lock), an interactive terminal and the owner's password; the recovery key is asked for.
- **It never writes:**
  - The primary database and the journal are opened read only.
  - It writes no audit entry (the recovery-key check uses a read-only variant, `checkRecoveryKeyReadOnly`).
  - Backup verification decrypts into a scratch folder that is removed afterwards.
  - The database, the journal and their WAL files are byte-identical afterwards (tested).
- **The report:** each check is `passed`, `failed` (with a code) or `unavailable`. READY only when all 16 checks pass:

  | Check | Passes when |
  |---|---|
  | `platform` | Linux |
  | `database` | The database file exists |
  | `schema` | Every migration of this code applied, none unknown, journal migrations exactly this code's |
  | `integrity` | `integrity_check` and `foreign_key_check` pass |
  | `audit_chain` | The audit chain verifies |
  | `not_committed` | No commitment row |
  | `deletion_journal` | The full gate passes: journal chain, audit, rebuild blocks, commitment evidence |
  | `commitment_evidence` | The database and journal establish "never committed" |
  | `encryption_state` | `verified` |
  | `wrapping_keys` | The hierarchy is healthy, and every version has a recovery copy and a copy under the current wrapping key |
  | `recovery_key` | The typed recovery key opens every version and the canary; unavailable if not given |
  | `encrypted_records` | Every copy decrypts and matches, every keyed hash verifies, search text matches, no checkpoint pending |
  | `keyed_hash_versions` | Every keyed hash is on the current version |
  | `no_pending_operations` | No backfill checkpoint and no re-key run open |
  | `no_unresolved_recovery` | No restore staging copy or journal waiting to be installed |
  | `backup` | A complete backup holds exactly the live audit head and journal head, is at most 24 hours old (configurable), and both its sets verify end to end |

*Known limitations:*
- **`exchange_requests.request_mac` cannot be re-keyed.** Its input (the request) is not stored. These short-lived idempotency records keep their older version, and retries still match while that key is held. This is also why the preflight checks only the stored keyed hashes. Retiring an index key must wait until such records have expired.
- **Dead approvals of superseded payloads keep their older version.** They can never authenticate.
- **The preflight cannot prove that no other copy of a pre-commitment backup or export exists outside the backup folders.** Destroying those copies belongs to the commitment stage.
- **The preflight checks preconditions at one moment.** The commitment stage must hold the maintenance lock from the preflight through the commitment.

*Verification:* `test/f10-12-stage-c3.test.ts` (20 tests) covers:
- re-keying before commitment: hashes, state, plaintext digest, copies, kept keys, lookups and audit;
- re-keying after a synthetic purge;
- an interruption and a crash, then resume (exactly once);
- a concurrent write;
- a unique conflict and the unique rule afterwards;
- tampered copy, lost copy, unknown key version, wrong hash, and a state other than verified;
- the maintenance command;
- the preflight:
  - ready, and read only;
  - recovery key missing or wrong;
  - backup missing, not current, stale, or journal set missing;
  - older key versions, a pending re-key, a pending checkpoint;
  - invalid audit chain, a pending marker, a missing copy, already committed;
  - wrapping key missing or wrong, not verified, an unresolved restore, unsupported platform, no database;
  - the host command.
- Each safeguard on its own:
  - a foreign owner and a non-canonical email stop a re-key;
  - an approval does not move when its action changed meanwhile;
  - a run that leaves an older hash behind is not recorded as completed;
  - pending and unknown migrations, and a broken foreign key, fail the preflight;
  - a new wrapping key under which the keys are not yet wrapped fails it;
  - so do a journal changed after the backup and a backup that does not authenticate.

*Mutation testing:* 42 mutants of the part 3 safeguards (re-key checks and conditional writes, resumption and completion, every preflight check, the host command). 41 are caught. The first run caught 30; the 11 survivors that were real test gaps each got a targeted test and are now caught. One survivor is equivalent: dropping the "hash still the one read" condition from the re-key write. That write is also conditional on every driver and every copy used being unchanged, so the value it writes is exactly the correct hash of the unchanged input under the current version. Whatever a concurrent writer left there, the result is correct, never stale. The condition is kept as defence in depth.

*Cross-version rollback drill (synthetic):*
1. The pre-part-3 code (`af20999`) built an encrypted, verified database, rotated the index and lookup keys (hashes left on ik1/lk1), and took backup B0.
2. The part 3 code opened it with memories unchanged. It re-keyed every hash (run finished, nothing left on an older version, verification clean). The duplicate check worked through the re-keyed hash, and writes worked.
3. It took backup B1, and the preflight reported READY with all 16 checks passed.
4. It restored B0: verified and restorable, and the preflight then correctly reported `older_key_version_present`.
5. The pre-part-3 code restored B1 (re-keyed). Verification was clean with no older version, and the duplicate check, writes and a journaled deletion all worked.

### F10.12 Stage C part 4: the commitment and the plaintext purge (built; executed on SYNTHETIC data only)

**Irreversible.** Once the commitment row and its marker exist, nothing can return the database to plaintext: no rollback, no decommitment, and restore refuses every older backup. The purge itself cannot be undone inside the database; the values live on only in their encrypted copies. Executed only on synthetic development databases created for this purpose (see the final report). No real or unidentified database has been committed or purged.

*Command:* `npm run security:commit -w @assistant/api` (`crypto/commit.ts`, `security/commit-cli.ts`).

*Exact procedure.* One maintenance lock, held from the first check to the last. The server cannot start while it is held, and the lock is refused while the server runs, so no application write happens during the commitment or the purge.
1. The owner's password, then the offline recovery key: required, and checked read-only against every key version and the canary.
2. The typed confirmation `COMMIT ENCRYPTION AND PURGE PLAINTEXT`.
3. A fresh encrypted backup (database and journal sets), verified end to end.
4. The commitment preflight (part 3), run **under this lock after that backup**. Every one of its 16 checks must pass.
5. Rechecked immediately before the commitment: the audit head is still the backup's, there is no commitment, the state is `verified`, and the evidence still says "never committed".
6. **Commitment, write-ahead.** First the journal marker (generation 1, naming the current audit head). Then ONE audited primary batch with the `encryption_commitment` row and the `encryption.commitment_marker` audit record. Both sides must then classify as `committed` (part 2).
7. **Purge** (inventory below):
   - `PRAGMA secure_delete = ON` for the purging connection.
   - Per row, ONE conditional statement. It sets a column's plaintext to NULL only after that column's copy has been decrypted under its full binding and found byte-identical to the plaintext. It applies only if every column and copy is still as read.
   - The row's derived plaintext goes in the same statement once its source has none left.
   - Each batch's statements and its `encryption.purge_progress` entry (table and row count) form one atomic audited batch.
   - After each batch, every planned value must be NULL.
8. **Verification after the purge** (`verifyPurged`):
   - no plaintext left in the inventory;
   - every copy and keyed hash verifies from the copies alone (part 2);
   - keyed hashes are on the current versions;
   - integrity, foreign keys, owner isolation (one owner binding, no other owner's rows), the audit chain, the journal gate, and commitment evidence that is `committed`.
9. `encryption.purge_completed`, written once, with counts.
10. **Remnants:**
    - `wal_checkpoint(TRUNCATE)`, an in-place `VACUUM`, then `wal_checkpoint(TRUNCATE)` again.
    - A byte scan of the database file and WAL for every decrypted value of 8 bytes or more (held in memory only, wiped after).
    - Any value found stops the command.
11. **A post-commitment backup**, verified: the anchor that makes every older backup unrestorable (part 2).

*Exact purge inventory:*
- **The encrypted fields of `FIELD_REGISTRY`** (section 8: 32 at Stage C; 33 since the family member label, migration 0027) are set to NULL wherever the plaintext is non-empty and its copy verifies. Left unchanged:
  - erased tombstones (`''`, or `'{}'` with no copy);
  - NULLs;
  - every copy (`*_ct`), keyed hash, identifier, owner, timestamp, status and relationship.
- **Derived plaintext:**
  - `memories.search_text` (source `content`);
  - `life_entities.search_text` (source `title`);
  - `integration_records.content_hash` (source `title`);
  - `action_requests.payload_hash` (source `payload`);
  - `action_approvals.payload_hash`, wherever the approval carries its keyed hash.
- **`exchange_requests.request_hash`:** only past its 7-day retention (owner decision 1). Younger ones stay until the retention rule clears them; the application does so at every claim. The command reports how many remain.
- **Nothing else is touched:** no schema, no other table, no key, no backup.

*Crash and recovery* (running the command again; tested at every phase):
- **Before the marker:** nothing changed; it starts over.
- **Marker written, database half not (PENDING):**
  - every encrypted write is refused meanwhile (part 2);
  - running again completes the database half, but only if the preflight passes except for the three failures the marker itself causes;
  - a verified backup must hold exactly this database state, with the journal exactly one entry (that marker) behind; otherwise it is refused (`no_backup_of_this_state`).
- **Committed, purge incomplete or not started:** running again (password and recovery key) passes the journal gate, then resumes the purge. Already-purged rows no longer match.
- **Purged, before the remnant step or the anchor backup:** running again verifies, writes `purge_completed` only if missing, scrubs, scans and takes a new anchor backup. It is idempotent.
- **Every refusal and stop** reports a code and changes nothing further: a failed preflight, a wrong or missing recovery key, a missing wrapping key, inconsistent or stale commitment evidence, a tampered, missing or different copy, a foreign owner, a row changed meanwhile, or failed verification.

*Backup and restore implications:*
- The pre-commitment backup taken in step 3 and every earlier backup are **kept**, as this stage's boundaries require. They stay encrypted under the backup keys, but they contain the plaintext. Restore refuses them once commitment is established (`backup_precedes_commitment`, part 2).
- Only backups taken after the commitment are restorable.
- **Physical erasure of older backups and of exports already given out is NOT performed and NOT claimed.** That is a separate owner decision.

*Old code:*
- **The database rules (0024/0025) refuse plaintext after commitment,** whatever code runs: `dual_write_required` and `plaintext_after_commitment`.
- **Code from parts 2 and 3** requires the journal marker and writes ciphertext only.
- **Code from before part 2** writes ciphertext only (part 1) or is refused by the rules.
- **Code from before encryption** cannot write plaintext into a committed database.

*Key retirement:*
- **No key is retired, rotated or removed** by this stage. Older index and lookup key versions, data keys, wrapping keys and recovery material all stay.
- **Retiring a data key** would make its copies unreadable: never without re-encryption (deferred, D5).
- **Retiring an index or lookup key** requires every keyed hash on a newer version (part 3). Unkeyed exchange request hashes must also have expired, because their keyed hashes cannot be re-keyed.

*Data remaining outside the purge boundary:*
- **Older backups** (encrypted).
- **Exports already given out.**
- **Unkeyed exchange-request hashes still inside their 7-day retention.**
- **The mock provider's own credential references.** `integration_mock_credentials.ref` (classified R: it stands in for the external provider and holds no personal data) also holds each integration's credential reference. The byte scan therefore exempts `integration_connections.credential_ref` explicitly and reports the count.
- **Readable fields classified R** in section 8: structure, statuses, dates, ids.
- **Any copy outside the primary database file:** operating-system or filesystem snapshots, swap, earlier copies of the file. SQLite's own free pages are covered by `secure_delete` and `VACUUM`, and the byte scan checks the file and WAL.
- **Cloudflare D1 time travel:** not applicable; D1 is not used.

*Remaining limitations:*
- The byte scan covers values of 8 bytes or more (shorter ones could match unrelated bytes); it reports how many it skipped.
- The commitment is single-owner (one owner binding), as is EVIE.
- Physical media erasure is not in scope.

*Deviations from steps 7 to 10 below (the original plan):*
- Pre-commit backups and exports are **not destroyed** (this stage's boundary). Restore refuses them instead.
- The remnant purge uses an in-place `VACUUM` after `secure_delete`, not `VACUUM INTO` and a swap. The byte scan then checks the rebuilt file.
- The audit record of the commitment is `encryption.commitment_marker` (with `encryption.purge_progress` and `encryption.purge_completed`), not `encryption.committed`.
- The rules and rebuilds of step 8 were built in Stage B (0024) and part 1 (0025).

*Verification:* `test/f10-12-stage-c4.test.ts` (21 tests, synthetic data, throwaway databases) covers:
- the full run, with every pre-purge value compared byte for byte with its decrypted copy;
- the exact inventory purged, nothing else changed, keys kept;
- the byte scan;
- sign-in, memories, duplicate detection, the life graph and integrations through encrypted reads;
- a purged action approved and executed;
- plaintext writes refused;
- post-commitment backup and restore (including with the live files lost), and the pre-commitment backup refused;
- refusals before anything irreversible (terminal, password, recovery key, confirmation, server running, preflight not ready);
- crashes before the marker, after the marker (pending, completion refused without a backup of that state), after the commitment, mid-purge and before the remnant step;
- tampered and different copies, a missing copy, a missing wrapping key, a wrong recovery key, a stale journal, a foreign owner, a row changed meanwhile;
- every `verifyPurged` failure on its own;
- resume with a broken audit chain;
- an approval carrying only its unkeyed hash (kept; verification then stops the command);
- an exchange-request hash past retention (cleared);
- a value planted in a readable column (the byte scan stops the command);
- completing a pending commitment refused when any other check fails, or when the only backup of that state has an older journal;
- an erasure after commitment (its `'{}'` tombstone is not plaintext).

*Defects found and fixed while testing:*
- **The preflight's choice of backup.** When several backups hold the same database state, it now prefers one whose journal head is also current.
- **`remainingPlaintext` and erasure tombstones.** It counted the `'{}'` tombstone that an erasure after commitment writes. That tombstone has no content and is no longer counted.

*Mutation testing:* 42 mutants of the commitment, purge, verification and recovery safeguards. 37 are caught; every non-equivalent survivor of the first run got a targeted test. The 5 remaining survivors are equivalent:
- **The tombstone exemption in the purge.** The command runs only on a database whose verification passed, which proves every non-empty plaintext, `'{}'` included, has a matching copy. Erasure paths write `'{}'` with a copy too, so a `'{}'` without a copy never reaches the purge.
- **The "source already purged" condition for derived plaintext.** In a verified database every non-empty source is purged in the same statement, and every erasure leaves the derived value empty or NULL with its blanked source.
- **`secure_delete`.** The command always runs `VACUUM`, which rebuilds the file from live rows only, and then truncates the WAL before the byte scan. Removing `VACUUM` itself is caught.
- **The "changed since the backup" recheck.** The preflight, run after that backup under the same lock, already requires a backup holding exactly the live audit head. Nothing can write in between.
- **The final "both sides committed" check.** The marker and its record were written just before, and a failure throws first. On resume, the journal gate, which includes the verdict, passed immediately before.

All five are kept as defence in depth.

*Executed on synthetic data:*
1. A dedicated development database, journal and backup folders were created in the session scratchpad, holding only generated synthetic data. All 35 encrypted values were synthetic, with freshly generated synthetic secrets. No other database exists in this environment.
2. The real `security:preflight` reported NOT READY: 15 checks passed and `backup (no_backup)` failed.
3. The real `security:commit` then completed:
   - a pre-commitment backup, verified;
   - the preflight under the lock, with every check passed;
   - commitment at generation 1;
   - 35 values purged across 20 encrypted fields, plus 4 derived search texts;
   - remnant scrub, and a byte scan of 27 values with none found;
   - a post-commitment backup, verified.
4. Independently verified on the executed target:
   - every value decrypts to its pre-purge original;
   - no plaintext or derived plaintext is left;
   - keyed hashes are current, `verifyPurged` is clean, the audit chain verifies, and the commitment evidence agrees;
   - a scan of 22 files in the target (database, journal, backup manifests and encrypted sets) found no synthetic content, and neither did the command output.
5. On copies of the target:
   - the pre-commitment backup was refused, both live and with both live files lost;
   - the post-commitment backup restored with its own journal;
   - sign-in, memories, the life graph and conversations worked;
   - a plaintext SQL write was refused.
6. Old code on copies of the target:
   - the pre-part-1 code (`fcfc9ad`) could not sign in (409) and wrote nothing;
   - the part 3 code (`01cf4ae`) worked and wrote ciphertext only;
   - in both cases no plaintext was reintroduced.

### Commitment (irreversible)

(The original plan. As built: see "Stage C part 4" above, including its deviations.)

7. **Commit** needs the owner's re-authenticated approval and is audited (`encryption.committed`). Reads switch to the ciphertext only.
8. **Clear plaintext:**
   - a reviewed migration replaces the plaintext-dependent database rules;
   - it allows a plaintext column to be cleared **only** where verified ciphertext exists and the state is committed;
   - it rebuilds the tables whose length checks conflict (for example `operator_sandbox_items.title`), preserving ids and recreating every trigger, verified against the pre-rebuild trigger list;
   - plaintext columns are cleared; the `search_text` copies and unkeyed hashes are removed (**X**).
9. **Purge remnants:**
   - `PRAGMA secure_delete = ON` (and kept on for all future deletions);
   - `PRAGMA wal_checkpoint(TRUNCATE)`;
   - `VACUUM INTO` a new file, verify it, then swap atomically;
   - destroy the pre-migration backup and every earlier backup and export, from an inventory the owner confirms.
   - **Cloudflare D1 caveat:** D1's point-in-time recovery ("Time Travel") keeps earlier states for a plan-dependent window (reportedly up to 30 days; unverified), so plaintext stays recoverable from D1 for that window. EVIE cannot purge it, and this is **unverified**.
10. **Post-commit check:** synthetic marker strings planted before the migration must occur **nowhere** in the database file, the WAL or a fresh backup (a byte scan).

### After commitment

- **Ordinary rollback never restores plaintext.** Pre-commit backups are destroyed at step 9. If one survives, it must not be restored for use. Restoring it would mean running the migration again before anything else.
- **Erased records never come back:** tombstones stay **T**, and every restore re-applies the deletion journal (section 14).
- **Recovery is forward:**
  - a failed decryption is an integrity incident, handled by recovering keys (section 10) or restoring an **encrypted** backup;
  - it is never handled by switching back to plaintext.

## 14. Restoring a backup after encryption (forward recovery)

The restore is refused at the first failed step:

1. **Keys:** every DK, IK and LK version the backup names unwraps under the configured WK (or under the RK, section 10), and matches its key-check value.
2. **Audit chain:** `verifyAuditChain()` reports `verified`. Note which head was restored and when, outside the database (an older consistent backup also verifies; AUDIT.md).
3. **Deletion journal:** it verifies, then **every entry after the backup's time, and every `intent` entry, is re-applied** before the database is used. Journal gaps are reported (section 12).
4. **Encryption state:** the backup must be in the committed state. A pre-commit (plaintext) backup is not restored for use.
5. **Sessions and devices:** sign out everywhere and revoke trusted devices (RUNBOOKS.md, runbook 3). The backup may revive revoked sessions.
6. **Authentication sweep:** every encrypted field authenticates (counts only).

## 15. Key lifecycle

| Stage | Design |
|---|---|
| **Generation** | All keys from `crypto.getRandomValues` (256 bits), by host-side commands. Never derived from passwords, recovery codes or other keys (except the future passphrase option and export passphrases, by PBKDF2). |
| **Versioning** | Every key has a version. Every ciphertext, wrapped key and keyed hash names the version it used. |
| **WK rotation** | Add the new WK first (`w2:<new>,w1:<old>`), re-wrap the DK, IK and LK (fresh nonces, verified by KCV), then retire the old WK when nothing names it. **No data is re-encrypted.** This is also the path to passphrase wrapping. |
| **DK rotation** | A host ceremony with the RK (section 10), so the new version has its RK copy from the start. Triggered by the nonce ceiling (2²⁸ encryptions), age (12 months) or compromise. New writes use the new DK; a resumable job re-encrypts old values (fresh nonces). Retiring a DK still in use is refused (report counts per version). |
| **IK and LK rotation** | A host ceremony with the RK, like the DK. Then recompute every keyed hash by decrypting and re-hashing. While it runs, lookups try the new version, then the previous one; the email lookup always does. |
| **RK replacement** | Generate a new RK, wrap, verify by re-entry, delete the old wrapped copies, destroy the old paper. Old backups keep the old RK copies (section 10). |
| **Revocation** | A retired key version is removed from configuration only when the report shows zero dependants. **A compromised key is revoked at once** (below), accepting the work that follows. |
| **Device loss** | No encryption key is held on devices (decision 1). Device loss is handled by session and device revocation only. |
| **Backup compatibility** | A backup is readable only with the key versions it names (or the RK). **Keep every WK version that ever wrapped keys in any retained backup** (offline), or keep the RK. The key report lists which versions retained backups need, recorded at backup time outside the database. |
| **Compromise response** | (1) Add a new WK and re-wrap; (2) generate a new DK, IK and LK and re-encrypt and re-hash everything; (3) replace the RK; (4) retire the compromised versions; (5) treat **every existing copy** (backups, exports, D1 history) as exposed, and destroy or re-encrypt them; (6) audit each step; (7) RUNBOOKS.md, runbook 5. |

## 16. Implementation stages

Each stage is **independently verifiable:** it has its own tests and passes the full suite (API, web, browser, typecheck, build, asset check, secret scan) before the next starts. **No stage starts until the owner approves this design.** Decision 2 must also be settled before real data is used.

| Stage | Scope | Verified by |
|---|---|---|
| **1. Core encryption and key configuration** | The value and wrap formats, AES-GCM with associated data, the key hierarchy, KCVs and the canary, `CONTENT_WRAP_KEYS` parsing with cross-subsystem separation, and the key report. No data changes. | Round trip; wrong key, wrong version, tampered nonce, tag or ciphertext, swapped row, column, record version or owner all rejected; nonce tests (section 5); startup refuses reuse; no key value in logs or responses. |
| **2. Keyed hashes for new records** | Owner-scoped IK and LK; the canonical email function and keyed lookup (section 8a); v2 hashes for exchange requests, imported content, action payloads and approvals; keyed hashes for memory duplicates and conflicts, and the email lookup. Audit entries record v2 hashes. Legacy audit entries are untouched. | Same duplicate, conflict, idempotency and approval behaviour as today; the email test cases in section 8a; no unkeyed content hash written by new code (scan); legacy audit verifies. |
| **3. Encryption of new writes** | Store-layer encryption for every **E** field in section 8, reading both forms (plaintext and `enc:v1:`), with dual-write for the migration. | Per-domain round trips; owner isolation; decryption failure is an integrity error, never empty content; F4 sync and idempotency, F5 rights, F6 history, F8 provenance and F9 lifecycle suites unchanged. |
| **4. Encrypted in-memory search** | Decrypt-and-match with the section 7 limits, `limited` flags and time budget; recall uses the same path; `search_text` no longer read. | Identical results to today on a synthetic corpus; limits and flags; no plaintext persisted (database scan). |
| **5. Existing-data migration** | Section 13, steps 1 to 6 (reversible part), then commit, clear and purge after owner approval. | Interruption at every step and resume; mismatch stops with plaintext intact; rollback before commit loses nothing; after commit, marker strings absent from the database, WAL and backup; erased records stay erased. |
| **6. Encrypted exports and the deletion journal** (**built:** exports F10.9; journal, see section 12) | Passphrase-encrypted exports; the separate journal with `DELETION_JOURNAL_KEYS`, write-ahead order and fail-closed deletion. | Export opens with the passphrase only; wrong passphrase and tampered export rejected; plaintext export only with warning, confirmation and a recent password; journal tamper and gap detection; deletion refused when the journal is unavailable or fails verification. |
| **7. Recovery, rotation and re-wrapping** | RK generation, confirmation and drill; recovery with the RK alone; the RK-copy invariant and the key-version ceremony; WK, DK, IK and LK rotation jobs; the compromise procedure. | The full synthetic recovery test (section 10), across several DK versions; no key version without an RK copy; rotation is resumable and refuses to retire keys in use; both-keys-lost is reported as unrecoverable. |
| **8. Backup and restore verification** | The section 14 procedure as host commands and a runbook. | Restore of an encrypted synthetic backup with journal re-application: deleted records do not come back; missing key version refused; tampered journal refused; pre-commit backup refused for use. |
| **9. Documentation and final security tests** | Docs and runbooks updated; an end-to-end security pass. | No plaintext in logs, errors, notifications, audit metadata or exports; key separation; the full suite; a byte scan of the database and backups. |

**Test plan coverage** (all with synthetic data):

| Requirement | Stages |
|---|---|
| Encryption and decryption | 1, 3 |
| Wrong key rejected | 1, 7 |
| Tampered ciphertext rejected | 1 |
| Key rotation | 7 |
| Recovery | 7 |
| Interrupted migration | 5 |
| Data integrity (counts, sweeps, canary) | 5, 7, 8 |
| Owner isolation (associated data binds the owner) | 1, 3 |
| Export and deletion compatibility | 6, 8 |
| Search behaviour | 4 |

## 17. Open questions and risks

**Unresolved decisions:**

| Question | Notes |
|---|---|
| **Production key storage** (decision 2) | Blocked on the hosting decision. **Real data must not be stored until it is settled.** |

**Risks:**

| Risk | Detail |
|---|---|
| **Server-held key (decision 1)** | A compromised running host, or its secret store, exposes everything. So does the database together with the WK. |
| **The recovery key is as powerful as the wrapping key** | Its paper copies must be guarded like the archive. |
| **Losing both the WK and the RK destroys the archive permanently** | So does losing the backups' key versions. |
| **Readable metadata** | Event dates, record times, categories and statuses, the relationship graph's shape and approximate lengths remain visible to anyone with a database copy (decisions 7 and 8). |
| **Pre-commit plaintext** | The pre-migration backup is plaintext until destroyed at commit. D1 point-in-time history keeps plaintext for a plan-dependent window (reportedly up to 30 days; unverified); EVIE cannot purge it. |
| **Legacy audit entries** | They keep unkeyed payload hashes permanently (synthetic data only; never rewritten). |
| **Random nonces are probabilistic** | Collisions are extremely unlikely, not impossible. The risk is bounded by the rotation threshold (section 5). |
| **Fail-closed deletion** | A journal outage blocks deletions (decision 10). It is safe, but the owner cannot delete until the journal is repaired. |
| **The RK is needed for every new key version** | Key rotation cannot run unattended. If the RK is lost, no new DK version can be created safely until the RK is replaced (which needs the WK). |
| **Workers CPU limits** | Decrypt-and-search, migration batches and passphrase derivation may not fit (unverified). Search option (b) may need revisiting on Workers. |
| **Email normalisation** | Today's ASCII-only matching is kept exactly (section 8a). Non-ASCII addresses stay unsupported, as today; supporting them later would be a separate decision. |
| **Table rebuilds at commit** | They re-create triggers and constraints, and must be tested against the full trigger list. |
| **Copies outside EVIE's control** | Old backups and exports are protected only if the owner destroys or re-encrypts them. |
