# Emergency runbooks (F2.7)

Short procedures for the owner. Each step is marked:

- **[app]**: done in EVIE itself (Settings), from any signed-in browser. Works today.
- **[host]**: needs access to the server's configuration or files (`.env`, `DATABASE_PATH`, restart). Works today for a self-hosted Node server.
- **[provider]**: needs a hosting or provider account (for example a future Cloudflare deployment, or Google for the Gemini key). Not available until such hosting exists. EVIE has never been deployed.

General rules:

- Do not delete the database or the audit log to "clean up". Preserve them as evidence first (copy the database file).
- Every change made in Settings is recorded in the audit chain.
- A device that is offline cannot be reached. EVIE cannot wipe or lock a lost phone. It can only make the server refuse that device's session and trusted-device tokens, which takes effect the moment the device next talks to the server.

## 1. Suspected account compromise (someone else may know the password or have a session)

1. **[app]** Settings → Security → switch off **Approving and running actions** and **Granting permissions**. This freezes anything consequential.
2. **[app]** Settings → Devices → **Sign out everywhere else**. Trusted browsers are revoked in the same step.
3. **[app]** Change the password. This rotates this session, revokes all other sessions, and revokes every other trusted browser.
4. **[app]** Settings → Recovery codes → **Generate new codes** (the old set stops working). Store the new set offline.
5. **[app]** Review Settings → What EVIE may do, and Waiting for your approval. Turn off anything unexpected, and reject or cancel unknown actions.
6. **[app]** Check Settings → Security: the audit log should be **Verified**. Review the recent events in the database (`audit_logs`) if you have host access.
7. Switch the frozen capabilities back on only when satisfied. If you cannot sign in at all, use the recovery code reset, or **[host]** set `EMERGENCY_DISABLE=action_execution,permission_grants,device_enrollment` and restart while you investigate.

## 2. Lost or stolen device

1. **[app]** From another signed-in browser: Settings → Devices → **Sign out** that device, and Settings → Trusted browsers → **Remove** it (both ask for your password).
2. If no other browser is signed in, sign in on a new one (password, or recovery code if needed), then do step 1.
3. **[app]** If the device was unlocked or may have been used: follow runbook 1.
4. Limits: the phone itself is not wiped. The PWA keeps no conversation, token or key in browser storage (the session is an HttpOnly cookie), so once the server refuses its session, nothing useful remains in the app.

## 3. Revoking trusted devices and sessions

- **One other device:** **[app]** Settings → Devices → Sign out (needs your password within 10 minutes).
- **Every other device:** **[app]** Settings → Devices → Sign out everywhere else. This also revokes trusted browsers.
- **Everything, including this browser:** **[app]** Sign out everywhere.
- **Stop new browsers becoming trusted:** **[app]** Settings → Security → switch off **Registering new trusted browsers**.
- **If the app is unusable:** **[host]** retire the session key (runbook 5). This signs everyone out at once.

## 4. Suspected audit-chain failure (Settings → Security shows "FAILED" or "Not verified")

1. **Do not repair or rewrite anything.** The failure is the evidence.
2. **[host]** Stop the server and **copy the database file** (`DATABASE_PATH`) to safe storage. Keep the copy unchanged.
3. Note the failure codes and positions shown (for example `mac_invalid` at 42). They say what changed, without content. [AUDIT.md](AUDIT.md) explains each code.
4. Check whether `AUDIT_KEYS` was edited recently. A removed key shows as `unknown_key_version`; put the key back. That is a configuration problem, not tampering.
5. If the cause is not configuration, treat it as a compromise of the host or database: follow runbooks 1 and 5. Audit writes stay refused (fail closed) while the newest entry cannot be verified, which pauses sign-ins and other audited operations. That is deliberate.
6. Restoring operation needs a decision. Either restore a known-good backup (runbook 8, which loses later data), or keep the damaged database as evidence and start a fresh one. There is no automatic "re-seal"; this is an open owner decision.

## 5. Suspected key compromise

For any key: generate a new secret (`openssl rand -base64 48`), put it **first** in the list, and restart **[host]**. Then:

| Key | Retire the compromised version? | Consequence |
|---|---|---|
| `SESSION_KEYS` | yes, immediately | everyone is signed out |
| `DEVICE_KEYS` | yes, immediately | trusted browsers are forgotten |
| `THROTTLE_KEYS` | yes | running lockouts restart from zero |
| `AUDIT_KEYS` | **no, keep it listed** (history must stay verifiable). Note the compromise time: entries after it are no longer proof against whoever holds the key. | none to operation |
| `BOOTSTRAP_TOKEN` | remove it | none (the owner already exists) |
| `GEMINI_API_KEY` | revoke it **[provider]** at Google, then set the new one or leave AI off | AI unavailable until replaced |

Run `npm run security:keys -w @assistant/api` **[host]** before and after to confirm the configuration and what depends on each version. On a future Cloudflare deployment, secrets are changed with `wrangler secret put` **[provider]**. This has never been done.

## 6. Disabling dangerous capabilities

- **[app]** Settings → Security → Emergency switches: AI replies, approving and running actions, granting permissions, registering new trusted browsers, integrations. This needs your password within 10 minutes and takes effect on the next request.
- **[host]** `EMERGENCY_DISABLE=ai_responses,action_execution,permission_grants,device_enrollment,integrations` plus a restart. This cannot be undone from the app, so use it when the account itself may be compromised.
- **[host]** `AI_ENABLED=false` turns live AI off entirely at the configuration level.
- Integrations (F8) are local mock providers only and off by default. To cut a connection completely, **[app]** Settings → Connections → Disconnect: this revokes every permission for it and withdraws its credential, and works even while the switch is off.
- Recording does not exist; its switch is permanently off (RECORDING.md).

## 5a. Encryption recovery key (F10.3, host-side only)

All of these run **on the server**, in an interactive terminal: `npm run security:recovery-key -w @assistant/api -- <command>`. They ask for your EVIE account password. Keys are typed hidden. The recovery key is never shown in, or typed into, the web app.

| Command | When | What happens |
|---|---|---|
| `status` **[host]** | Any time | Shows whether the keys are set up and healthy. No password needed; shows no key material. |
| `setup` **[host]** | Once, before EVIE holds real data (encryption is not in use yet) | Needs `CONTENT_WRAP_KEYS` configured first. The key is shown **once**: write it on paper, twice, and keep the copies apart. Type the acknowledgement phrase, then type the key back from the paper. If anything fails or is interrupted, nothing is stored: destroy that paper and run `setup` again (it shows a new key). |
| `verify` **[host]** | Once a year (Settings → Security reminds you), and after moving the paper copies | Type the key. It checks every key version and changes nothing. |
| `replace` **[host]** | If a paper copy may have been seen by someone, or as routine | Needs the **current** key. The new key is shown once and must be typed back. Then destroy the old paper. Backups made earlier still open with the old key. |
| `replace-lost` **[host]** | The recovery key is lost (F10.4) | Does not need the lost key: it recovers every key through the server wrapping key first, then shows a new key once, which must be typed back. |

**If the recovery key is lost** (F10.4): run `replace-lost` **[host]** at once, while the server wrapping key still works.

- **What it asks for:** your account password and the statement "MY RECOVERY KEY IS LOST".
- **What it checks first:** it recovers and verifies every key through the server wrapping key **before** showing a new key. If any check fails, it stops and changes nothing; do not re-create keys, and follow the encryption runbooks instead.
- **What you do:** write the new key down and type it back. The new key works at once.
- **Older backups:** they still open with the lost key. If it could be found, treat them as exposed and destroy them.
- **If both are lost:** if **both** the recovery key and the server wrapping key are lost, the encrypted archive cannot be recovered.

**Encrypted storage (F10.5 to F10.8): nothing to operate yet.**

- Migration 0020 adds the empty encrypted columns and the migration state. 0021 makes the database refuse any write that would let a plaintext value and its encrypted copy disagree. 0022 does the same for the keyed lookup hashes.
- With encryption off (`plaintext`, the default and the only state in use), the application writes no copies and needs no key.
- There is no command to start a backfill, and none should be run on a real database: the data migration is a later, owner-approved stage. See ENCRYPTION.md, F10.5 and F10.6.
- **If a request fails with `encryption_state_changed` (409)** (a `dual_write_required` or `keyed_hash_required` refusal): encryption was switched on or off while it was saving. Nothing was saved; try again.
- **If requests fail with `encryption_unavailable` (503):** encryption is on, but the wrapping key is missing or the keys do not load. Nothing was saved.
  - Restore `CONTENT_WRAP_KEYS` and check the keys with `security:recovery-key status`.
  - Never turn the rules off to get writes through.
- **Read errors (F10.8).** Only once a database is `verified`, which none is: reads then come from the encrypted copies and fail closed.
  - **`encryption_integrity_error` (500):** a stored copy failed its check. Nothing was shown.
    - Do not retry repeatedly.
    - Run `security:recovery-key status`, then verify the backfill (`verifyBackfill`) to find the row ids.
    - Never switch reads back to plaintext by editing the state by hand.
  - **`record_changed` (409):** the record changed while it was being read; retrying is safe.
  - **Memory page note "covered only your most recent memories":** an encrypted search reached its limits. Narrow the search.
- If `encryption_state` is ever not `plaintext` on a real database, treat it as unexpected and stop. Rolling back clears only the encrypted copies; plaintext is never touched.

## 6a. An action needs reconciliation (F9)

Tasks shows "Needs your check" when EVIE cannot tell whether an action happened (it was interrupted, or the executor failed in an unknown way). EVIE never runs it again by itself.

1. **[app]** Check the result yourself. For the synthetic executors, look at the Sandbox list on Tasks; for preferences, Settings.
2. **[app]** Choose "It happened" or "It did not happen". This asks for your password and is recorded in the audit chain.
3. To try again, ask EVIE again and approve the new action. The old approval can never be reused.

## 7. Recovering from an accidental configuration change

1. **[host]** Run `npm run security:keys -w @assistant/api`. It names exactly what is wrong (missing key, reused secret, unknown switch name) without printing values. The server refuses to start in the same cases.
2. A removed key that records still depend on: put it back (the report lists the version ids still in use).
3. A switch turned off by mistake: **[app]** switch it back on. If it shows "forced off by the server configuration", remove the name from `EMERGENCY_DISABLE` **[host]** and restart.
4. A permission turned on by mistake: **[app]** turn it off. If needed, check Waiting for your approval and cancel anything that relied on it.

## 8. Restoring from a backup safely

**[host]** Only a self-hosted SQLite file backup exists today. D1 export and restore **[provider]** is unverified.

**Exporting your archive (F10.9).**
- **How:** Memory and Life each have "Export (encrypted)". Choose an export passphrase (at least 12 characters) and type it twice. Your password is asked for again if it was not entered in the last 10 minutes.
- **Keeping it safe:**
  - Keep the passphrase apart from the file.
  - Without the passphrase the file cannot be opened, and EVIE cannot recover it: neither the recovery key nor the server key opens an export.
- **Checking an export file [host]:**

  ```bash
  npm run security:export-verify -w @assistant/api -- <file>
  ```

  It asks for the passphrase (hidden) and confirms the file opens, is complete and unaltered (counts only, no content). It needs no EVIE server or key.
- **Readable export:** "Export without encryption" produces a readable `…-PLAINTEXT.json`. Anyone with that file can read everything in it. Use it only deliberately, and delete it when done.
- **Whole archive (R4):** Settings → "Whole archive" exports everything in one file: memories, life records, conversations and preferences ([ARCHIVE.md](ARCHIVE.md)).
- **Restoring an export:** onto a **new** installation only, with `npm run continuity:archive -w @assistant/api -- import <file>` (runbook 9, path B). It cannot merge into an installation that already holds data.

1. Stop the server. Copy the current database aside (evidence) before replacing anything.
2. Restore the backup file to `DATABASE_PATH`. Keep the **same key configuration** (every audit key version that signed the backup must be listed). Run `npm run db:migrate` (it applies only missing migrations, never rewrites).
3. Start the server and check Settings → Security. The audit log should verify.
4. Understand what a restore means:
   - Everything after the backup is gone, including sessions, devices, permission changes and audit entries.
   - The audit chain cannot detect a whole-database rollback; an older consistent backup verifies as consistent ([AUDIT.md](AUDIT.md)).
   - Sessions or devices revoked after the backup **come back**. So after a restore, run runbook 3 (**sign out everywhere**), review permissions, and consider rotating `SESSION_KEYS` and `DEVICE_KEYS` if the restore followed a compromise.
5. **Deleted records and older backups:** use runbook 8d (`security:backup -- restore`), which re-applies every deletion made after the backup. Never restore the journal file from the same backup as the database.

**Once encryption at rest exists (F10, designed, not implemented):** a restore becomes a **forward-recovery** procedure. In order, it checks:

1. key availability (every key version the backup names unwraps and matches its key-check value);
2. audit-chain verification;
3. deletion-journal verification and re-application of every deletion after the backup;
4. that the backup is in the committed (encrypted) state;
5. sign out everywhere;
6. an authentication sweep that reports counts only.

A plaintext backup from before the encryption commit is never restored for use. If the wrapping key is lost, the offline recovery key alone recovers every key (ENCRYPTION.md, section 10). See [ENCRYPTION.md](ENCRYPTION.md), sections 10, 13 and 14, including the key-loss scenarios.

## 8a. Deleting is paused (deletion journal)

**What you see:** deleting or rejecting anything fails with "Deleting is paused…" (`deletion_journal_unavailable` or `deletion_journal_integrity_failed`), and Settings → Security shows a critical warning. Nothing was deleted. Excluding from recall, reading and exporting still work: exclude anything you need hidden now.

**Why:** every deletion is first written to a separate, signed deletion journal, so a restored backup cannot bring the record back. If the journal cannot be written or does not verify, EVIE refuses to delete rather than delete something that could come back.

1. **Not configured** (`deletion_journal_unavailable`, the warning says "not configured"): set `DELETION_JOURNAL_KEYS` (`npm run setup` generates one for a new `.env`; otherwise `j1:` followed by 32+ random characters, different from every other secret) and `DELETION_JOURNAL_PATH` (a file in a **different directory** from `DATABASE_PATH`), then restart. **[host]**
2. **Cannot be opened or written** (disk full, permissions, file moved): fix the file system problem and restart. Do not create a new empty journal in place of one that existed: the history of what was deleted would be lost.
3. **Integrity failure** (`deletion_journal_integrity_failed`):
   - Run `npm run security:deletion-journal -w @assistant/api -- verify` **[host]**. It prints the failure code and position only.
   - `unknown_key_version`: a journal key that signed entries was removed from `DELETION_JOURNAL_KEYS`. Put it back (keep the new key first); verify again.
   - `mac_invalid`, `sequence_gap`, `head_mismatch`: the journal was changed, truncated or replaced outside EVIE. **Stop.** Copy the journal file aside as evidence. Do not edit, repair or delete it, and do not restore any database backup until it is understood. Treat it like a suspected compromise (runbook 1). Restore the journal from its own backup only when that backup verifies.
   - Deleting resumes after a restart whose startup verification succeeds.
4. **Journal lost or corrupt with no usable backup:** run the rebuild (runbook 8b). Never hand-create entries.
5. **A recovery was interrupted** (`deletion_journal_recovery_incomplete`, or the server refuses to start with `maintenance_in_progress`): run `recover` (runbook 8b).
6. **The audit log does not verify** (`deletion_journal_audit_unverified`): deleting stays paused, and no journal recovery will run, until the audit log verifies again (runbook 4). There is no way around this yet: a separate audit-recovery procedure is needed.

## 8b. Rebuilding, initialising or recovering the deletion journal [host, Linux only]

Synthetic data only until the procedure has been exercised on your own setup. Every command needs an interactive terminal and the owner's password, and prints counts and codes only. On macOS and Windows every recovery command refuses with `unsupported_platform`.

1. **Stop the server.** The command takes `<journal dir>/.maintenance.lock` and refuses while the server's `evie-server.lock` belongs to a running (or possibly running) process. A typed confirmation never overrides it. While the maintenance lock exists, the server refuses to start.
2. **Add a NEW journal key first** in `DELETION_JOURNAL_KEYS`, keeping every older one: `DELETION_JOURNAL_KEYS="j2:<new>,j1:<old>"`. The command refuses `key_version_not_new` (the first key was already used), `key_version_missing` (an entry or the old journal names a key you removed) and `evidence_key_missing` (retained evidence names one). Keep every version while any retained journal or evidence depends on it (`... -- status` lists them).
3. **Dry run:** `npm run security:deletion-journal -w @assistant/api -- dry-run initialise` (or `rebuild`). It shows CONFIRMED, INFERRED, REPORT-ONLY and CONFLICTS counts. Nothing is written to the journal (it checkpoints its WAL and keeps a byte copy in `evidence/`).
4. **Run it:** `-- initialise` (deletions made before the journal existed) or `-- rebuild` (the journal is lost or corrupt). For each inferred category you are asked separately; type the exact phrase shown to include it, anything else excludes it. Inferred entries are NOT confirmed deletions: re-applying one on a restore could erase a record that disappeared some other way. Then type the confirmation phrase.
   - **`old_journal_verifies`:** the journal you thought was lost or corrupt verifies. Nothing was replaced. Check `DELETION_JOURNAL_PATH` and the keys.
   - **`evidence_conflict`:** an audit entry names a live record, or a tombstone is missing: the database was changed outside EVIE. Stop and investigate (runbook 1).
5. **If it was interrupted** (a crash, a power cut): run `-- recover`. It finishes or aborts the block (aborted entries are never replayed), resumes an interrupted installation, or stops with a code if the files are not in a state it recognises (it never deletes or overwrites anything).
6. **Check:** `-- verify` must print `Startup gate: passes`. Start the server; deletion resumes.

**Evidence and retention:** `evidence/<id>/` holds the byte copies of the old journal (`original.*` or `pre-initialise.*`), the files moved aside during installation (`moved.*`), any abandoned replacement, and `report-only.json` (ids and reason codes for tombstones that could not be matched to the audit log: kept for investigation, never replayed). Keep them until every relevant backup has expired and every investigation is closed. Nothing deletes them automatically; a numeric period will be set once a backup schedule exists.

## 8c. Activating encrypted storage (reversible; synthetic data only) [host, Linux only]

Real personal data must not be stored until production key storage is decided (ENCRYPTION.md decision 2). Nothing here is irreversible: there is no commit and no plaintext purge.

1. **Prerequisites:** `CONTENT_WRAP_KEYS` set; the key hierarchy set up (`npm run security:recovery-key -w @assistant/api -- setup`, recovery key written down and confirmed); the deletion journal configured and verifying (`npm run security:deletion-journal -w @assistant/api -- verify`); the audit log verifying. **Stop the server.**
2. `npm run security:encryption -w @assistant/api -- start` (owner password, then type `START ENCRYPTION BACKFILL`).
3. `-- run` (type `RUN ENCRYPTION BACKFILL`). It can be interrupted at any time; run it again to resume. `Stopped: existing_ciphertext_mismatch ...` names rows whose copy does not match: roll back and investigate.
4. `-- verify` (type `SWITCH READS TO ENCRYPTED COPIES`). Problems are listed by row id (`missing`, `mismatched`, `corrupt`, `unexpected`, `foreign_owner`) and the state stays `backfilling`. `equivalence_failed` means an encrypted search or lookup would answer differently: the state stays `backfilling`.
5. Start the server. Reads now come from the encrypted copies; a damaged copy is refused (`encryption_integrity_error`), never replaced by the plaintext.
6. **To go back:** stop the server, `-- rollback` (type `ROLL BACK TO PLAINTEXT READS`). It reports the plaintext comparison; `plaintext_changed` must never appear (if it does, stop and investigate).
7. `-- status` shows the state at any time.

## 8d. Backups and restore [host, Linux only; synthetic data only]

Setup (once): set `BACKUP_KEYS=b1:<base64url of 32 random bytes>` (its own secret), `BACKUP_DIR` and `JOURNAL_BACKUP_DIR` (two dedicated directories, outside the database and journal directories). Then `npm run security:backup -w @assistant/api -- key-setup` (owner password, the offline recovery key, then type `CREATE BACKUP KEY RECOVERY COPIES`). Keep `BACKUP_KEYS` with your other escrowed secrets; the recovery key alone can still open every backup.

**Backup:** stop the server; `-- create` (type `CREATE BACKUP`). It refuses if the audit log or the deletion journal does not verify. `-- list` shows every set; `-- verify <id>` (and `--journal`) checks one end to end without installing anything. Copy the backup directories to offline media yourself; nothing is deleted automatically.

**Restore:** stop the server; `-- restore <id>` (type `RESTORE DATABASE FROM BACKUP`).
- Everything written since the backup is lost; the replaced database is kept (renamed aside and copied, with hashes, into `BACKUP_DIR/restore-evidence/`).
- Every session, trusted device, recovery-code set and unfinished action is invalidated. Sign in with the password that was valid **at backup time**, then generate new recovery codes.
- Deletions made after the backup are re-applied from the journal. If they cannot all be proven (the live database is lost and the journal holds rebuilt deletions after the backup), the restore is refused.
- **Journal lost:** add `--journal-backup <id>`; if that journal backup is older than the database backup, add `--journal-gap` and type `ACCEPT JOURNAL GAP` (deletions between the two cannot be re-applied).
- **Audit log failing:** only with `--audit-failure-recovery` and `RESTORE DESPITE AUDIT FAILURE`; the failing database is kept as evidence and the restore is recorded as such.
- **Server wrapping key or backup key lost:** add `--with-recovery-key` and type the offline recovery key (hidden).
- **Interrupted:** `-- restore-recover` (type `RECOVER INTERRUPTED RESTORE`); the server cannot start until it succeeds.
- **Family access:** every family session ends, and every family member needs a new setup code from you (Settings → Family access). A revocation made after the backup therefore stays in force.


## 9. Emergency recovery: the host is lost, or must be replaced [host; synthetic data only until hosting is decided]

Use this when the machine, its disk or the hosting account is gone or untrustworthy, or you are moving EVIE to another host. Each path is drilled end to end on synthetic data (`npm run continuity:drills -w @assistant/api`, records in `docs/drills/`).

**What to keep OFF the host, always, so that this runbook is possible:**

- **The offline recovery key (paper).** It alone recovers every content key and opens every backup.
- **Copies of the backup directories** (`BACKUP_DIR` and `JOURNAL_BACKUP_DIR`) on offline media, refreshed after every backup.
- **An encrypted whole-archive export** (Settings → Whole archive) and **its passphrase**, kept apart from each other.
- **The secret configuration:** `AUDIT_KEYS` and `DELETION_JOURNAL_KEYS` (every version that signed a backup). Also keep `BACKUP_KEYS` and `CONTENT_WRAP_KEYS`; if those are lost, the recovery key replaces them.
- **Your password as it was at the time of the backup** (path A signs in with it).

**First, choose the path:**

| You have | Use | You get back | You lose |
| --- | --- | --- | --- |
| A backup set (and its journal set) | **A. Restore from backup** | Everything as at the backup: account, settings, audit history, every record; deletions after the backup are re-applied | Everything written after the backup. Sessions, devices and family access must be set up again. |
| Only an archive export and its passphrase | **B. Import the archive** | Every live memory, life record (with history), link, conversation and preference, as at the export | The account settings, audit history, integrations, actions and family accounts (set them up again); everything after the export |
| Neither | Nothing can be recovered. | | |

**A. A new host from the backup sets alone**

1. Install EVIE on the new host (README, "Setup from a fresh clone"). Do **not** register an owner.
2. Configure it: `AUDIT_KEYS` and `DELETION_JOURNAL_KEYS` as before; `BACKUP_DIR` and `JOURNAL_BACKUP_DIR` pointing at the copied backup directories; a new `CONTENT_WRAP_KEYS`; and `BACKUP_KEYS` if you still have it.
3. `npm run security:backup -w @assistant/api -- list` and pick the newest complete set, then `-- verify <id>` (and `--journal`).
4. `-- restore <id> --journal-backup <journal id> --with-recovery-key` (type the recovery key, then `RESTORE DATABASE FROM BACKUP`). Add `--journal-gap` only if the journal set is older than the database set.
5. Start the server and sign in with the password from the time of the backup. Then:
   - generate new recovery codes;
   - issue family setup codes again if needed;
   - set up `security:backup -- key-setup` for the new `BACKUP_KEYS`, and take a fresh backup.
6. Check Settings → Security (audit log verified) and Settings → Continuity and costs.

**B. A new host from an archive export alone**

1. Install EVIE on the new host and **register the owner** (any password; this is a new account).
2. Optionally set up encryption at rest first (runbook 8c). The import encrypts under whatever this host uses.
3. Stop the server. Check the file:

   ```bash
   npm run continuity:archive -w @assistant/api -- verify <file>
   ```

   It asks for the export passphrase and shows counts only.
4. Import it:

   ```bash
   npm run continuity:archive -w @assistant/api -- import <file>
   ```

   - It asks for the owner password, then `IMPORT ARCHIVE INTO THIS NEW HOST`.
   - It is refused if the host already holds any memory, life record, link, conversation or preference.
   - It is one atomic step: refused or interrupted, nothing is written. Run it again.
5. Start the server, sign in, and check Memory, Life and the conversations. Then set up backups (runbook 8d), recovery codes and family access again.
6. Deleted records are not in the archive; nothing to re-apply.

**C. The AI provider is unavailable, or is being replaced**

- **Nothing in the archive depends on the AI provider.** Conversations, memories and life records stay readable, searchable and exportable with AI off. A send is refused with a clear message, and nothing is stored for it. This is drilled: `apps/api/test/r4-drills.test.ts`.
- **To switch provider:** a different provider needs its own adapter behind the provider interface (`apps/api/src/ai/types.ts`) and an approved provider decision (gate G-AI). Restart with the new provider; the next reply uses the stored history as context.
- **To turn AI off:** set `AI_ENABLED=false` and restart, or use the emergency switch (runbook 6).

**D. Costs**

- EVIE uses no paid service.
- Settings → Continuity and costs shows:
  - the database size against the 500 MB free-tier planning figure;
  - AI requests and tokens against the configured daily limits;
  - the latest backup, export, import and restore;
  - warnings, from 80% of a budget and when the last backup is older than 7 days.
- If storage nears the budget, export the archive and back up before anything else.
