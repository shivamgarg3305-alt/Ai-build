# Family legacy

EVIE's Main Plan phase "Family legacy" (planned as F10 in the consolidated roadmap; encryption took the F10 label, so this is the phase that follows it). Its approved scope, unchanged:

- Family accounts with granular grants.
- Private and shareable records.
- Posthumous instructions: an executor plus a time delay, which the owner can cancel.
- A family history explorer that cites its sources.
- No impersonation of the owner.

Acceptance (from the plan):
- access-matrix tests;
- posthumous release cannot fire early, and the owner can cancel it;
- generated stories cite their sources;
- the impersonation refusal is tested.

## Built: slice 1, per-record sharing classification (migration 0026)

Every memory and every life record is **private** unless the owner marks it **shareable with family**.

- **It is a classification.** Family members see a record only through the read-only family accounts below (slice 2).
- **Database (migration `0026_family_sharing.sql`):**
  - `memories.sharing` and `life_entities.sharing`, each `'private'` or `'family'`;
  - every existing row becomes `'private'`;
  - a new record always starts private (`sharing_starts_private`);
  - an erased record is never shareable (`sharing_on_erased_record`); erasure sets it back to private in the same statement.
- **API:**
  - `PUT /memories/:id/sharing` and `PUT /life/entities/:id/sharing` with `{ "sharing": "family" | "private" }`;
  - marking a record shareable needs the password within the last 10 minutes (`reauth_required` otherwise); making it private again never does;
  - lists filter with `?sharing=family|private`;
  - responses carry `sharing`.
- **Audit:** `memory.marked_shareable` / `memory.marked_private` and `life.marked_shareable` / `life.marked_private`, without content.
- **Web:** "Mark shareable with family" and "Make private" on each memory and life record. The password is asked for when needed.
- **Encryption:** the classification is readable metadata, never content (ENCRYPTION.md section 8: R). It works unchanged on an encrypted, committed and purged database.
- **Tests:** `apps/api/test/family-sharing.test.ts` and the web memory page test.

## Owner decisions (approved 2026-12-10)

- **D-F1:** separate family accounts, each with their own password.
- **D-F2:** server-side decryption, only for records explicitly marked shareable, and only after the family session and its grant are checked.
- **D-F3:** posthumous release is **deferred**. Not implemented: death or incapacity detection, executor access, automatic release.
- **D-F4:** only memories and life records can be shared. Conversations, imported records and every other kind of data stay private.
- **D-F5:** a non-AI family history view with dates, provenance and visible sources.

Security boundaries (owner's, mandatory): family accounts are read-only; family members never reach private records, conversations, owner controls, encryption keys, recovery material or administrative functions; family authentication is never owner authentication; revocation prevents any further access to previously shared records; encryption, audit and owner authorization protections stay in force; EVIE never impersonates the owner or presents AI-generated statements as the owner's.

## Built: slice 2, read-only family accounts and the family history (D-F1, D-F2, D-F4, D-F5)

### Accounts (migration `0027_family_accounts.sql`)

- **A family member is not a user.** They have no `users` row, no owner session, no trusted device and no recovery codes.
  - `family_members`: an EVIE-generated sign-in name (`family-` plus 10 random characters; not personal data), the owner's label for them (encrypted, **E**), their password hash, an outstanding setup code's hash and expiry, two grants (memories, life records) and a status (`active` or `revoked`).
  - `family_sessions`: their own table. Only an HMAC of the token is stored, under the session keys **in a separate domain** (`pappu.family-session.v1`), so a family token can never match an owner session.
- **Database rules:**
  - only the bound owner's members, created active with a setup code and no password;
  - never deleted (`append_only`): revocation is a status, kept as the record of who had access;
  - identity (`id`, owner, sign-in name, creation time) never changes;
  - **revocation is final**: a revoked row keeps no password, no setup code and no grant, and can never become active again (`invalid_family_member_change`);
  - a family session can only be created for an active member of the bound owner who has a password (`family_member_inactive`);
  - revoking, or clearing the password (a new setup code), deletes every session of that member in the same statement;
  - the label follows the same dual-write, purge and commitment rules as every other encrypted field (registered in `FIELD_REGISTRY`; ENCRYPTION.md section 8).

### The owner's controls (`/family-members`, owner session only)

| Request | Needs the password in the last 10 minutes? |
| --- | --- |
| `GET /family-members` (list; never shows a setup code) | no |
| `POST /family-members` `{ label, grants }`: creates a member and returns the **one-time setup code**, shown once | **yes** |
| `PUT /family-members/:id/grants`: widening access | **yes** |
| `PUT /family-members/:id/grants`: narrowing access | no |
| `POST /family-members/:id/setup-code`: a new code; clears the member's password and ends their sessions (lost code, forgotten password) | **yes** |
| `POST /family-members/:id/revoke`: immediate and final | no |

- Setup codes: 20 characters from a 32-character alphabet (100 bits), valid 7 days, single use. Only a SHA-256 hash is stored.
- Audit (no label, code or content): `family.member_created`, `family.grants_changed`, `family.setup_reissued`, `family.member_revoked` (with the number of sessions ended).
- Web: Settings → **Family access**: add a member (name and grants), see the sign-in name and setup code once, change grants, issue a new setup code, revoke after a confirmation.

### Family sign-in (`/family/auth/*`)

- Its **own cookie**, `__Host-pappu_family` (HttpOnly, Secure, SameSite=Strict). Owner routes read only the owner cookie and family routes only this one, so neither credential is ever accepted for the other. Tested both ways, including each token presented under the other cookie's name.
- `POST /family/auth/setup` `{ handle, setupCode, password }` (the member chooses a password of at least 12 characters), `POST /family/auth/login`, `POST /family/auth/logout`.
- The same protections as the owner's sign-in: CSRF (Origin plus `X-PAPPU-Request`), the per-IP and per-account throttles, PBKDF2 work even for an unknown sign-in name, one generic error per outcome, a session already carried by the browser is ended first, and absolute and idle expiry.
- Every family request re-reads the member's status, password and grants: revocation, a reset or a narrowed grant applies on the very next request.
- Audit: `family.setup_completed`, `family.signed_in`, `family.signed_out`.

### The read-only views (`/family/*`, family session only)

- `GET /family/me`, `GET /family/history`, `GET /family/memories`, `GET /family/life/entities`, `GET /family/life/entities/:id`. **There are no other family routes**: nothing a family member can call creates, changes or deletes anything, and there is no AI or "ask" route.
- A record is shown only if **all** of these hold on this request:
  - it is a memory or a life record;
  - the owner marked it `family`;
  - it is live (not deleted, erased, or a pending suggestion);
  - the member is granted that kind.
- **D-F2:** shared records are decrypted on the server through the same encrypted reader as the owner's own views, only after those checks. Tested on an encrypted, committed and purged database.
- **What is shown with each record (D-F5):** its dates (approximate dates marked, undated records listed separately and never placed on a guessed date), when it was recorded, and its confidence.
  - **Its attribution**, by evidence kind: "Stated by the owner", "From a document the owner recorded", "Noted from a conversation with EVIE", "An interpretation by EVIE, not the owner's words", "An assumption, not confirmed by the owner".
  - **Its source**, in words. A document's citation is shown. A conversation source is named as such, never with its identifiers or content (conversations stay private). The owner's id is never shown.
  - **Its basis** (for an interpretation): the shared records it rests on, and how many it rests on that are not shared.
- Life records show their history (corrections applied, erased versions left out), and links only where the other end is also shared with this member.
- **No impersonation:** every view carries the notice "These are records the account owner chose to share with you, shown exactly as recorded, with their dates and sources. Nothing here is written or generated by EVIE, and EVIE never speaks as the owner." Nothing is generated or summarised, and nothing is phrased in the first person.
- Audit: `family.viewed` with the view name (and record id for a single record), never content.
- Web: `/family`, a separate page outside the owner's app and sign-in: "Family sign-in" or "Set up my account", then History, Memories and Life records (only the granted kinds).

### Backups and restore

A backup can predate a revocation or a reset. Restoring it therefore **ends all family access**: every family session is deleted and every member's password and outstanding setup code are cleared, in the same audited batch as the rest of the restore invalidation (`invalidated.familySessions`, `invalidated.familyAccessReset`). Nobody can sign in again until the owner issues new setup codes, so a revocation made after the backup is never undone by the restore. The restored sharing classification is the backup's, like every other owner record.

### Tests

- `apps/api/test/family-accounts.test.ts` (14 tests):
  - the access matrix (private, deleted and other-kind records; per-grant visibility);
  - family sessions refused on every owner route, and owner sessions refused on every family route, both ways round;
  - no write route, no AI route;
  - revocation (immediate, all sessions, final, enforced by the database);
  - reset by a new setup code;
  - setup-code expiry and single use;
  - throttling and generic errors;
  - un-sharing and grant changes on the next request;
  - attributions, sources and hidden identifiers;
  - links only between shared records;
  - audit without content;
  - an encrypted, committed database.
- `apps/api/test/family-sharing.test.ts` (slice 1).
- The restore test in `apps/api/test/f10-backup-restore.test.ts`: a member revoked after the backup cannot sign in after restoring it.
- `apps/web/src/pages/family.test.tsx`: the owner's card and the family page.

## Not built (deferred or outside the approved scope)

- **Posthumous release (D-F3, deferred):** no executor, no death or incapacity detection, no time-delayed or automatic release. The plan's acceptance items for it (cannot fire early; the owner can cancel) are therefore not met yet.
- **Generated stories:** not built. D-F5 chose a non-AI view; any AI storytelling still needs the AI provider decision (gate G-AI) and would have to keep the attribution and no-impersonation rules above.
- **Sharing other record types (D-F4):** conversations, imported records and decisions outside the life graph stay private.
- **Not done:** family members cannot change their own password; the owner issues a new setup code instead. There are no family trusted devices, recovery codes or second factor. Nothing has been verified on a real deployment or with real family accounts.
