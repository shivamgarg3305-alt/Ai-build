# Gmail: first real integration (R7). Preparation and credential proposal

**Status: preparation only. Gmail is not connected, not registered and not usable.** No real account, OAuth client,
token or email has been used. Everything below that involves credentials is a **proposal awaiting the owner's
approval**; nothing in it is built.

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

## 2. What is missing, and needs approval before it is built

1. **The credential design (section 3).**
2. **A Google Cloud project with an OAuth client.** The owner creates it: Gmail API enabled, OAuth consent screen, a "Web application" client. Google charges nothing for this or for the Gmail API at personal volumes.
   - Google classes Gmail scopes, `gmail.metadata` included, as **restricted**. An app left in **Testing** status, with the owner as its only test user, needs no Google verification, but Google expires its refresh tokens after **7 days**, so EVIE would ask for reconnection weekly.
   - Publishing the app avoids that, but restricted scopes then need Google's verification and possibly a third-party security assessment, which can cost money.
   - Recommendation: Testing status. **Owner decision.** Google's current policy should be re-checked at that time.
3. **The OAuth scope.**
   - Proposed: `gmail.metadata` (headers and labels only).
   - `gmail.readonly` would add message bodies. It is not proposed.
4. **An origin for the redirect URI.** For example `https://<origin>/api/v1/integrations/gmail/callback`. Local development can use `http://localhost:8787`. Production hosting is not approved.
5. **Code after approval:**
   - a migration adding `gmail` to the provider CHECK and `email` to the record-kind CHECK (`integration_records` is a rebuilt table, migration 0024, so this goes through the guarded rebuild path);
   - the catalogue entry (`kind` widened from `mock` to `real`);
   - the credential table and module;
   - the OAuth start and callback routes;
   - a real transport (`fetch` with a timeout, to `gmail.googleapis.com` and `oauth2.googleapis.com` only);
   - the Integrations card;
   - tests against a local fake OAuth server.

   The real connection is then tested once with the owner's account, only on the owner's instruction.

## 3. Credential-storage proposal (for owner approval)

### 3.1 OAuth flow

Authorization code flow with PKCE, server-side (a confidential client):

1. **Start.** Settings → Integrations → Connect Gmail.
   - It needs the owner's recent re-authentication (as connecting does today) and the integrations switch on.
   - The server creates a random 256-bit `state` and a PKCE verifier, stores their hashes bound to the owner's session (single use, 10 minutes), and redirects to Google with:
     - `scope=gmail.metadata`;
     - `access_type=offline` and `prompt=consent`;
     - `code_challenge_method=S256`.
2. **Callback** (same origin).
   - The server checks `state` against the session, consumes it, and exchanges the code at `oauth2.googleapis.com/token` with the verifier and the client secret.
   - It refuses the result unless the granted scope is exactly `gmail.metadata`.
   - It stores the refresh token encrypted (3.2), then creates the connection in one batch with its audit entry.
   - **The connection starts with no permissions**, as today: `read` and `analyse` are granted separately.
3. **Use.**
   - Each import or check obtains a fresh access token from the refresh token.
   - **Access tokens are never stored.** They live in memory only for the request (at most their 1-hour lifetime).
4. **Failures.**
   - `invalid_grant` (expired, revoked or password changed) moves the connection to `expired` or `error` through the existing path, with "Reconnect" offered.
   - A network failure is unavailability (health), not a credential problem.

### 3.2 Encryption

| Option | Description | Effect on the approved architecture |
|---|---|---|
| **A (recommended)** | The refresh token is encrypted with the owner's existing **data key (DK)** through the existing field encryption: AES-256-GCM, a fresh nonce, associated data binding table, column, row id, owner and key version. It goes in a new table `integration_credentials` (connection id, token ciphertext, granted scope, issued time). **Ciphertext only from the start:** no plaintext column, no dual-write phase. `credential_ref` stays an opaque pointer to that row. | **None:** no new key, ceremony or configuration. DK rotation, re-wrapping and recovery cover it automatically. |
| B | A new per-owner **credential key (CK)**, wrapped like the DK under the WK and the RK, used only for credentials. | Adds a key to the approved hierarchy and needs a recovery-key ceremony. Stronger separation: a DK compromise or a content-decryption path cannot read tokens. |

The client secret is **not** in the database: it is a server secret held like the other server keys (ENCRYPTION.md section 6).

### 3.3 Key ownership, rotation, expiry, revocation

| Topic | Proposal |
|---|---|
| Ownership | The DK (option A) is per owner, wrapped by the server wrapping key and the owner's offline recovery key, as today. Google's client secret belongs to the owner's Google Cloud project. |
| Rotation | Refresh token: if Google returns a new one on refresh, it replaces the old one atomically. DK rotation re-encrypts it like any field. Client secret: Google allows two at once; the config is versioned (`GOOGLE_OAUTH_CLIENT_SECRETS=v2:…,v1:…`) like the other server keys. |
| Expiry | Access token: about 1 hour, never stored. Refresh token: 7 days in Testing status. Google may also revoke it after a password change or 6 months unused. Each case shows as `expired` with "Reconnect", under the existing rules. |
| Revocation | Disconnect, in one batch: erase the ciphertext row (not a tombstone), set the connection to disconnected, revoke every grant, and write the audit entry. Then a best-effort call to `oauth2.googleapis.com/revoke`. If that call fails, the token is still gone locally, and the owner is told to remove EVIE under Google Account → Security → Third-party access. Revocation on Google's side is detected at the next use. |
| Backup and recovery | Backups contain the token **encrypted**. A restore needs the keys, as for all data. Risk: a stolen backup together with the keys would expose the token. Mitigation: revoking at Google invalidates every copy at once. Recommendation: after a restore, existing Gmail connections are set to `expired` so the owner reconnects deliberately. Whole-archive **exports (R4) exclude credentials entirely.** |

### 3.4 Isolation from AI providers

- Tokens are read only by the credential module. Context building, retrieval, analysis, the briefing and exports never read `integration_credentials` (a test will enforce that).
- Tokens never appear in logs (redacted), audit metadata (fingerprint only), API responses or notifications.
- AI providers remain disabled (gate G-AI). Even when enabled, they receive only screened record content under the existing permission rules, never a credential.
- Gmail content itself reaches an AI provider only under the G-AI decision and the `analyse` permission. That is a separate decision from this proposal.

### 3.5 Secrets and configuration

| Item | Secret? | Where |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | No | Server configuration |
| `GOOGLE_OAUTH_CLIENT_SECRETS` (versioned) | **Yes** | Server secret store (ENCRYPTION.md section 6); never in the repository, the database or backups. Covered by the startup check against secret reuse. |
| Redirect URI | No | Derived from the approved origin; registered in the Google client |
| Outbound hosts | No | `oauth2.googleapis.com`, `gmail.googleapis.com`, and the owner's browser to `accounts.google.com` |
| Encryption keys | Existing | Option A needs no new key; option B adds the CK. |

### 3.6 Decisions requested

1. Approve the flow (3.1) and the `gmail.metadata` scope.
2. Choose encryption option **A** (recommended) or **B**.
3. Choose Testing status (weekly reconnection) or publishing with Google verification.
4. Approve the post-restore rule (reconnect after a restore) and excluding credentials from exports.
5. Approve creating the Google Cloud project and OAuth client (done by the owner) and an origin for the redirect URI.
