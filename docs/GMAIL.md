# Gmail: first real integration (R7). Preparation and credential proposal

**Status: preparation only. Gmail is not connected, not registered and not usable.** No real account, OAuth client,
token or email has been used. Everything below that involves credentials is a **proposal awaiting the owner's
approval**; nothing in it is built. Google's requirements in section 2 were checked against Google's own documentation
on 2026-12-11.

## 1. What exists (groundwork, synthetic tests only)

`apps/api/src/integrations/gmail.ts`, tested in `apps/api/test/r7-gmail.test.ts` (11 tests, synthetic responses
through an in-memory transport; the network is blocked).

| Concern | Design |
|---|---|
| Contract | `GmailAdapter` implements the existing connector `check` and `fetch` signatures (providers.ts) and returns `ProviderRecord`s, so the existing import pipeline applies unchanged: cleaning and screening as untrusted data, keyed identity, unchanged/superseded detection, the atomic permission, connection and switch re-check, health recording and audit (INTEGRATIONS.md). |
| Capability | One scope, `messages` (record kind `email`), grantable `read` and `analyse` only. No `prepare`, no `execute`. |
| Read-only by construction | Only GET requests, to three fixed paths: `users/me/profile` (health check), `users/me/messages` (list), `users/me/messages/{id}` (one message). There is no code for send, modify, trash, delete, labels, drafts, filters or settings; a test checks the source for any of them. |
| Data minimisation | Messages are read with `format=metadata` and three headers: Subject, From, Date. **No bodies, no snippets, no attachments.** |
| Record and provenance | `externalId` = Gmail message id; `title` = Subject (or "(no subject)"); `body` = the From and Date headers; `occurredAt` = Gmail's own receive time (`internalDate`), not the sender-controlled Date header. The pipeline adds source, connection id and retrieval time. |
| Pagination | `nextPageToken` followed up to `maxPages` (default 10) and `maxRecords` (default 500, the pipeline's cap); stops if the provider repeats a page token. The look-back window (default 30 days) is applied to `internalDate`, because Gmail refuses the `q` search under the metadata scope. |
| Duplicates | An id repeated across pages is read once; the pipeline then treats re-imports as unchanged or as a new version. |
| Hostile input | Message ids are validated (`[A-Za-z0-9_-]{1,64}`) before they are used in a path; a malformed or mismatched message is dropped; subjects are screened, and an instruction in a subject is quarantined (tested). |
| Errors | 401 → credential `expired`; 403 for permissions → credential `invalid`; 403 rate/quota and 429 → unavailable `rate_limited`; 5xx → `server_error`; timeout → `timeout`; network failure → `unreachable`; anything malformed → `unexpected`. A message deleted between listing and reading (404) is skipped. Any other failure stops the whole fetch, so an import is never partial. |
| Health | `check` calls the profile endpoint; credential problems return `expired`/`invalid`, outages throw `ProviderUnavailableError`, recorded by the existing health mechanism (migration 0029). No request is made without a usable token. |
| Not reachable | Not in `INTEGRATION_CATALOGUE`, not in the provider registry, no transport that touches the network (tested). |

## 2. Google's requirements (verified 2026-12-11 against official Google documentation)

| Question | What Google states | Source |
|---|---|---|
| Is `gmail.metadata` restricted? | **Yes.** It is listed under "Restricted scopes" ("View your email message metadata such as labels and headers, but not the email body"), as is `gmail.readonly`. Restricted scopes "require restricted scope OAuth App Verification". | developers.google.com/workspace/gmail/api/auth/scopes |
| Is `q` allowed with it? | **No.** On `users.messages.list`, `q`: "Parameter cannot be used when accessing the api using the gmail.metadata scope." `labelIds` is a separate parameter. The adapter already sends no `q`. | developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list |
| Testing-mode refresh tokens | A project with an external user type and publishing status "Testing" "is issued a refresh token expiring in 7 days" (unless only name, email and profile scopes are requested). Testing also has a tester warning screen and a user cap. | developers.google.com/identity/protocols/oauth2 ("Refresh token expiration"); …/production-readiness/restricted-scope-verification |
| Other ways a refresh token stops working | The user revokes access; unused for six months; **the user changed their password and the token contains Gmail scopes**; more than 100 live refresh tokens per Google Account per client (the oldest is invalidated without warning). | developers.google.com/identity/protocols/oauth2 |
| Verification and security assessment | Apps using restricted scopes need restricted-scope verification **unless an exception applies**. "If you store restricted scope data on servers (or transmit), then you must go through a security assessment", annually, by a Google-approved third party. **Exceptions** include personal use ("not shared with anyone else or will be used by fewer than 100 people (all of whom are known personally to you)") and development, testing and staging. A personal-use app passes the "unverified app" screen, under a user cap. | …/restricted-scope-verification; developers.google.com/identity/protocols/oauth2/policies |
| Local development redirect URI | Redirect URIs must use HTTPS, but "Localhost URIs (including localhost IP address URIs) are exempt". Raw IP hosts are refused except localhost. No wildcards, fragments, userinfo, path traversal or open redirects. The TLD must be on the public suffix list. Google's own examples use `http://localhost:8080` for testing. | developers.google.com/identity/protocols/oauth2/web-server ("Redirect URI validation rules") |

**What this means for EVIE:**

- Because EVIE **stores** Gmail headers on its server, a *verified, public* app would need the annual third-party assessment, which is a cost.
- EVIE is a single-owner app, so it fits Google's **personal-use** and **development/testing** exceptions, and no verification or assessment is required.
- **Not confirmed by the documentation:** whether an unverified app in "In production" status under the personal-use exception escapes the 7-day refresh-token limit. The documentation ties that limit only to "Testing" status. This stays an open question and must not be assumed.

## 3. What is missing before Gmail can be connected

1. The owner's decisions (section 5).
2. **A Google Cloud project with an OAuth client**, created by the owner: Gmail API enabled, OAuth consent screen with an external user type left in **Testing** with the owner as the only test user, and a "Web application" client.
   - The redirect URI is `http://localhost:8787/api/v1/integrations/gmail/callback` for development.
   - Any other origin must be HTTPS. Production hosting is not approved.
3. **Code, after approval:**
   - a migration adding `gmail` to the provider CHECK and `email` to the record-kind CHECK (`integration_records` is a rebuilt table, migration 0024, so this goes through the guarded rebuild path);
   - the catalogue entry (`kind` widened from `mock` to `real`);
   - the credential table, module and the registry extension in section 4.4;
   - the OAuth start and callback routes;
   - a real transport (`fetch` with a timeout, to `gmail.googleapis.com` and `oauth2.googleapis.com` only);
   - the Integrations card;
   - tests against a local fake OAuth server.

   The real connection is then tested once with the owner's account, only on the owner's instruction.

## 4. Proposed design (recommended defaults, pending owner approval)

### 4.1 Recommended defaults

| # | Default | Trade-off |
|---|---|---|
| 1 | **Read-only `gmail.metadata`** (subject, sender, date; labels available) | Least access Google offers for mail. **But it is still restricted**, and no full-text search is possible (`q` is refused). Owner-side triage would need `gmail.readonly` (bodies), which is not proposed. |
| 2 | **Refresh token encrypted with EVIE's existing data key (option A)** | No new key or ceremony; the existing rotation and recovery apply. **Weaknesses** are in section 4.4: a DK compromise now also grants live Gmail access, and a ciphertext-only column needs a registry extension. Option B (a separate credential key) narrows only the DK-alone compromise case, at the cost of a new key and a recovery-key ceremony. |
| 3 | **Testing mode, for development only** | No verification or assessment, but a **7-day** refresh token: weekly reconnection, a tester warning screen and a user cap. Not a long-term mode. |
| 4 | **After a restore, Gmail tokens are erased and connections marked `expired`** | Stronger than marking expired alone. A restore from an older backup would otherwise bring back a token the owner had since disconnected (section 4.4). The cost is one deliberate reconnection after each restore. |
| 5 | **Credentials never in archive exports** | Already true: the whole-archive export (R4) excludes integrations entirely by design (`apps/api/src/continuity/archive.ts`). The implementation adds a test that the credential table is never read by export code. |
| 6 | **No AI provider receives Gmail data without separate approval** | Gate G-AI stays closed. Even after G-AI, Gmail records reach a provider only with an explicit, separate owner approval for Gmail plus the `analyse` grant. Tokens never reach any provider. |

### 4.2 OAuth flow

Authorization code flow with PKCE, server-side (a confidential client):

1. **Start.** Settings → Integrations → Connect Gmail.
   - It needs the owner's recent re-authentication, the integrations switch on, and **encryption at rest active and verified** (section 4.4).
   - The server creates a random 256-bit `state` and a PKCE verifier, and stores their hashes bound to the owner's session (single use, 10 minutes).
   - It redirects to Google with:
     - `scope=gmail.metadata`;
     - `access_type=offline` and `prompt=consent`;
     - `code_challenge_method=S256`.
2. **Callback** (same origin).
   - The server checks and consumes `state`, then exchanges the code at `oauth2.googleapis.com/token` with the verifier and the client secret.
   - It refuses the result unless the granted scope is exactly `gmail.metadata`.
   - It stores the refresh token encrypted, then creates the connection in one batch with its audit entry.
   - **The connection starts with no permissions**, as today.
3. **Use.** Each import or check obtains a fresh access token. **Access tokens are never stored**: they are kept in memory for one request (at most about an hour).
4. **Failures.**
   - `invalid_grant` (expired, revoked or password changed) moves the connection to `expired` or `error` through the existing path, with "Reconnect".
   - A network failure is unavailability (health, migration 0029), not a credential problem.

### 4.3 Expiry, rotation and revocation

| Topic | Proposal |
|---|---|
| Expiry | Access token: about 1 hour, never stored. Refresh token: 7 days in Testing; otherwise ended by revocation, six months unused, a password change, or the 100-token limit. All show as `expired` with Reconnect. |
| Rotation | If Google returns a new refresh token, it replaces the old one atomically. The client secret is versioned (`GOOGLE_OAUTH_CLIENT_SECRETS=v2:…,v1:…`) like the other server keys. |
| Revocation | Disconnect, in one batch: erase the ciphertext row (not a tombstone), set the connection to disconnected, revoke every grant, and write the audit entry. Then a best-effort call to `oauth2.googleapis.com/revoke`. **If that call fails**, the card says so persistently and directs the owner to Google Account → Security → Third-party access, because older backups may still hold the token (4.4). |

### 4.4 Does option A really fit the key lifecycle? (checked against ENCRYPTION.md)

| Area | Fits? | Finding |
|---|---|---|
| Field format and binding (section 4) | Yes | `enc:v1`, AES-256-GCM, with associated data binding table, column, row id, owner, record version and DK version. A token cannot be moved to another row or owner. |
| Key hierarchy (section 3) | Yes, with a caveat | No new key. The DK's stated purpose is "every personal field"; a credential is a *capability*, not content. That is a purpose stretch, recorded rather than hidden. |
| Precondition | **Gap** | Option A needs the owner's DK, which exists only once encryption at rest is initialised. Gmail connection must be **refused unless encryption is active and verified**; it must never fall back to plaintext. Gmail therefore depends on the owner having activated F10 encryption. |
| Ciphertext-only column | **Gap** | The encrypted-field registry (`encrypted-storage.ts`) assumes plaintext and copy pairs moving through dual-write, backfill, verification and purge. A token is ciphertext-only from the first write. The registry needs a "ciphertext-only" class, so that verification, the byte scan and DK re-encryption cover it. **Without it, DK rotation would skip the token**: the old DK version could then never be retired, or, if forced, the token would become unreadable. To be built and tested with the credential table. |
| DK rotation (section 15) | Yes, once the class exists | The resumable re-encryption job re-encrypts the token like any field. |
| WK rotation | Yes | Only the DK is re-wrapped; nothing to do for tokens. |
| Recovery key | Yes | The RK recovers the DK and therefore the token. A restore then erases tokens anyway (default 4). |
| Backups (section 11, F10.11) | Yes, with a risk | A backup holds the token under the DK and the backup key. **Risk:** credential erasure is not a deletion-journal kind, so restoring a backup from before a disconnect would resurrect the token. Default 4 (erase all Gmail tokens in the existing audited `database.restored` batch) closes that for restores. A stolen backup plus its keys still exposes a token that was never revoked at Google. |
| Compromise response (section 15) | **Needs an addition** | With option A, a DK compromise is also a **live Gmail capability**, not only data exposure. The compromise runbook gains a step: revoke EVIE at Google and erase stored tokens before re-keying. (Option B would help only if the DK leaked without the WK, because both keys are wrapped by the same WK.) |
| Exports | Yes | Integrations are not part of the archive format. |
| Logs, audit, API | Yes, by rule | Tokens are redacted from logs and transport errors, never in audit metadata (fingerprint only), and never in responses or notifications. The existing byte-scan exemption for the mock reference does **not** extend to Gmail. |

**Conclusion:** option A fits the approved key hierarchy and its rotation and recovery paths **only together with three additions**: the encryption-active precondition, the ciphertext-only registry class, and the compromise-runbook step. Default 4 is also required to avoid resurrecting tokens on restore. Without these, option A is not compatible.

### 4.5 Isolation from AI providers

- Tokens are read only by the credential module. Context building, retrieval, analysis, the briefing and exports never read the credential table; a test will enforce that.
- Gate G-AI stays closed. Gmail content needs its own approval in addition to G-AI and the `analyse` grant (default 6).

### 4.6 Secrets and configuration

| Item | Secret? | Where |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | No | Server configuration |
| `GOOGLE_OAUTH_CLIENT_SECRETS` (versioned) | **Yes** | Server secret store (ENCRYPTION.md section 6); never in the repository, the database or backups. Covered by the startup check against secret reuse. |
| Redirect URI | No | `http://localhost:8787/api/v1/integrations/gmail/callback` in development; HTTPS on any approved origin |
| Outbound hosts | No | `oauth2.googleapis.com` and `gmail.googleapis.com`; the owner's browser goes to `accounts.google.com` |
| Encryption keys | Existing | Option A: none new. Encryption at rest must be active. |

## 5. Owner decisions still open

1. Approve the six defaults in 4.1 (or change any of them). In particular, option A **with** the three additions in 4.4, or option B.
2. Long-term mode after development:
   - stay in Testing (weekly reconnection);
   - personal-use "In production" unverified (token lifetime under that mode **not confirmed** by Google's documentation; to be tested);
   - or verification with the annual assessment (cost).
3. Create the Google Cloud project and OAuth client (owner action), and approve the localhost redirect URI for development.
4. Approve activating encryption at rest (F10) on the real installation before Gmail, as option A requires.
5. Separately and later: whether any Gmail content may ever reach an AI provider (G-AI).
