# Security keys and emergency controls (F2.7)

This document lists every security-sensitive secret EVIE uses, how to rotate each one safely, and the emergency switches. It contains **names and behaviour only, never values**. Operational step-by-step procedures are in [RUNBOOKS.md](RUNBOOKS.md).

Related: [AUDIT.md](AUDIT.md) (audit chain), [PERMISSIONS.md](PERMISSIONS.md) (permissions and actions), [DEPLOYMENT.md](DEPLOYMENT.md).

## Startup validation (fail closed)

`loadConfig` (`apps/api/src/env.ts`) runs at every start, and in `npm run security:keys -w @assistant/api`. The server **refuses to start** when:

- a required key set is missing (outside `NODE_ENV=test`);
- a secret is shorter than 32 characters;
- a key id is malformed or listed twice;
- the **same secret appears in two subsystems**, or twice in one key list. The check covers the session, throttle, device and audit keys, `CONTENT_WRAP_KEYS` (F10.1, when set), `BOOTSTRAP_TOKEN` and `GEMINI_API_KEY`; each must be its own secret;
- `EMERGENCY_DISABLE` names an unknown switch.

Error messages name variables, never values. The logger redacts any field whose name looks like a secret (`pass`, `secret`, `token`, `authorization`, `cookie`, `api key`, `hash`).

## Key inventory

All key lists use the format `id:secret,id:secret`. Ids are 1–16 lowercase letters or digits; the **first** entry is current, and the others only verify existing records.

| Variable | Purpose and subsystem | Required | Versioned | If missing or invalid | If an old version is removed | Backup |
|---|---|---|---|---|---|---|
| `SESSION_KEYS` (or legacy `SESSION_SECRET`, exposed as id `v1`; set one, not both) | HMAC of session tokens (`auth/sessions.ts`); sessions store their `key_version` | yes | yes | server will not start | every session signed by it stops working: those browsers are signed out | Losing it signs everyone out, nothing more. Back it up with the server config. |
| `THROTTLE_KEYS` | HMAC of sign-in throttle buckets, so emails and addresses are not stored in clear (`auth/throttle.ts`); rows store `key_id` | yes (except test) | yes | server will not start | throttle state recorded under it is forgotten (a running lockout restarts from zero). Keep a retired key **at least 25 hours** | Low value; regenerate if lost. |
| `DEVICE_KEYS` | HMAC of trusted-device tokens (`auth/devices.ts`); devices store `key_version` | yes (except test) | yes | server will not start | devices signed by it are no longer recognised; the owner signs in with the password and the browser is registered again | Losing it forgets trusted browsers, nothing more. |
| `AUDIT_KEYS` | HMAC of the tamper-evident audit chain (`auth/audit.ts`); entries store `key_version` | yes (except test) | yes | server will not start | **verification of every entry it signed fails** (`unknown_key_version`), and new audit writes stop when the newest entry cannot be checked. **Never remove a key that signed history.** | **Critical.** Back up separately from the database (see AUDIT.md). Losing it makes history unverifiable. |
| `BOOTSTRAP_TOKEN` | one-time owner registration (`routes/v1/auth.ts`) | no | no | registration is refused | not applicable | **Remove it after the owner exists** (the status page warns while it is set). |
| `GEMINI_API_KEY` | AI provider credential (`ai/gemini.ts`), used only when `AI_ENABLED=true` and the terms are reviewed | no | no (rotate at the provider) | AI stays off (`ai_not_configured`) | not applicable | Revocable at the provider; never stored by EVIE. |

**Encryption key sets (F10, designed in [ENCRYPTION.md](ENCRYPTION.md); F10.1 implemented the primitives and the optional `CONTENT_WRAP_KEYS` validation only; nothing uses them, nothing is configured, no value exists):**

| Variable or key | Purpose | Notes |
|---|---|---|
| `CONTENT_WRAP_KEYS` | The server-held wrapping key (decision 1, option A): wraps the owner-scoped data, index and lookup keys. It never encrypts data directly. **F10.1:** optional; when set, each entry must be `id:<base64url of exactly 32 bytes>`, the id `rk` is reserved, and it is in the startup reuse check. **F10.2:** the key store (`crypto/key-store.ts`, migration 0018) wraps the owner's keys under it. **F10.6 to F10.8:** dual-write and the keyed lookup hashes load the keys through it **only while encryption is on**, and encrypted reads only once a database is `verified`. Encryption is off, and no backfill has run. With encryption off, nothing uses it. No production value exists. | Versioned. It will be added to the cross-subsystem reuse check. Storage is unresolved until hosting is chosen (decision 2). Back it up offline, separately from the database and from the recovery key. |
| `DELETION_JOURNAL_KEYS` | HMAC chain of the separate deletion journal (decision 5; **built**, `journal/deletion-journal.ts`). Entries store `key_version`; the first key signs new entries. With `DELETION_JOURNAL_PATH` (Node: its own file, in a different directory from the database) | Its own secret, in the startup reuse check. **Not set: every deletion is refused** (excluding, reading and exporting still work). Rotation: add the new key first, keep the old one; **never remove a key that signed entries** (verification fails with `unknown_key_version` and deleting pauses). Back the key and the journal file up separately from the database. **Recovery** (rebuild or initialise, ENCRYPTION.md section 12) requires a NEW first version, and every version that the journal or retained evidence (`evidence/*/`) depends on must stay configured. |
| `BACKUP_KEYS` | Encrypts and authenticates database and journal backups (F10.11). | Its own secret (reuse refused). Each version has a recovery copy under the offline recovery key (`security:backup -- key-setup`), so backups open with the recovery key alone if it is lost. Keep it escrowed off-host; never remove a version that encrypted a retained backup. |
| Offline recovery key | Wraps an **independent** second copy of every version of the data, index and lookup keys (decision 3), so it alone recovers them if the wrapping key is lost | **Never configured or stored by EVIE:** printed and kept offline by the owner. Needed for every new key version (a host ceremony). Not related to the sign-in recovery codes. |

Losing **both** the wrapping key and the offline recovery key would make the encrypted archive permanently unreadable (ENCRYPTION.md, section 10).

**Not keys** (nothing to rotate):

- Passwords are PBKDF2-SHA256 hashes (`PASSWORD_PBKDF2_ITERATIONS`, minimum 600,000).
- Recovery codes are stored as domain-separated SHA-256 (100-bit codes); generating a new set invalidates the old one.

**Security-relevant settings that are not secrets:**

- `APP_ORIGIN`: the one origin allowed by CSRF.
- `NODE_ENV`: `test` is the only mode where temporary keys are allowed.
- `SESSION_TTL_HOURS`
- `ACTION_APPROVAL_TTL_SECONDS`
- `ACTION_TTL_HOURS`
- `EMERGENCY_DISABLE`

## Rotation

The architecture supports rotation for the four versioned key sets. **No real rotation has been performed**; the procedure was exercised in tests only.

1. **Check first.** Run `npm run security:keys -w @assistant/api` with the server's configuration. It validates the configuration and prints, per key set, the version ids and **how many stored records depend on each** (sessions, throttle rows, live trusted devices, audit entries). It never prints values.
2. **Add the new key first** in the list, keeping the old one: `AUDIT_KEYS="a2:<new>,a1:<old>"`. Restart. New records use `a2`; old ones still verify.
3. **Retire the old key** only when the report shows nothing important depends on it:
   - sessions: until the old sessions have expired (30 days at most), or accept signing them out;
   - throttle: at least 25 hours;
   - devices: until they have signed in again, or accept forgetting them;
   - **audit: never.** Audit entries keep their key version forever, so every audit key that ever signed must stay configured. Retiring one makes verification fail, and the status page reports it as critical.
4. **After a suspected compromise** (see RUNBOOKS.md): add a new key first and retire the compromised one at once. Accept the sign-outs and forgotten devices this causes. An audit key is the exception: keep the compromised key so history stays verifiable, and note the time it was compromised.

The status page (Settings → Security) shows the same report. It also warns when a stored record names a version that is no longer configured.

## Emergency switches

Kill switches for capabilities that exist, or are planned and not yet built. Defined in `apps/api/src/security/switches.ts` and migration `0012_emergency_switches.sql`.

| Switch | When off | What happens to existing items |
|---|---|---|
| `ai_responses` | `/assistant/respond` returns `503 capability_disabled`; nothing reaches the provider and nothing is stored | none |
| `action_execution` | no action can be **approved** or **executed** | Prepared, awaiting and approved actions are left exactly as they are: nothing is executed, cancelled or consumed. Approvals keep expiring on their own clock, and switching back on does **not** revive an expired approval. The owner can still cancel or reject. |
| `permission_grants` | no permission can be granted or (re-)enabled | **Disabling and revoking always remain possible.** An emergency must be able to reduce privileges. |
| `device_enrollment` | sign-in registers no **new** trusted browser | Existing trusted browsers keep working and rotating, and sign-in with the password still works. |
| `integrations` | F8 (local mock providers only): **available, off by default**. While off, nothing connects, reconnects, checks, imports, analyses or prepares, and no integration permission can be granted; the database re-checks it inside the connect and import statements | Connections and imported records stay as they are. Disconnecting, revoking permissions, and excluding or deleting imported records always remain possible. See INTEGRATIONS.md. |
| `recording` | not built: **permanently off and unavailable** | The database refuses to turn it on. Requirements for any future recording: RECORDING.md. |

**Enforcement:**

- Every check reads the database on every request (no cache), so a change applies to the very next request.
- For approval, the execution claim and permission grants, the switch is **also** checked inside the same atomic statement as the write. Switching off therefore cannot lose a race: an operation either committed before the switch, or is refused. This is tested under concurrency.
- Changing a switch, in either direction, needs the owner's session, CSRF, and a password proof within 10 minutes. Each change is recorded in the audit chain (`security.switch_disabled` and `security.switch_enabled`).
- Request bodies are strict: an unknown switch or extra field is a 400.
- **Server override:** `EMERGENCY_DISABLE=ai_responses,action_execution,...` in the server environment forces switches off for the process, whatever the database says. **Nothing in the API can undo it** (`409 forced_off_by_server`). Use it when the owner's account or database cannot be trusted. It needs host access and a restart.

## Security status (owner only)

`GET /api/v1/security/status`: owner only (401 or 403 for everyone else), `no-store`. It shows:

- the audit-chain verification result;
- the key configuration (names, version ids and dependency counts; **no values**);
- signed-in sessions and trusted browsers;
- the permission and action counts;
- the switch states;
- warnings (critical, warning, info).

It is shown in Settings → Security in the existing monochrome style.

## Family accounts (a second, read-only principal)

Family legacy (docs/FAMILY.md) adds the only principal besides the owner: a **read-only family member**.

- **Separate credentials:** their own table, password, sessions and cookie (`__Host-pappu_family`). Owner middleware (`requireAuth`, `requireOwner`, re-authentication) reads only the owner cookie and the owner sessions table. Family middleware (`requireFamily`) reads only the family cookie and sets a different request variable (`family`, never `auth`).
- **Separate token hashing:** session keys are reused, but family tokens are hashed in their own domain, so neither kind of token can resolve as the other.
- **No owner capability:** family routes are GET-only views plus their own sign-in and sign-out. There is no family route to any key, recovery, audit, setting, conversation, import, action, or AI endpoint.
- **Live authorization:** the member's status, password and grants are checked on every request. Revocation and resets end sessions in the database itself.
- **Restore:** a restore ends all family access until the owner issues new setup codes.
- **Throttling:** sign-in and setup use the same throttle as the owner's sign-in, under family-specific account keys. The shared global valve still applies, so family sign-in attempts count toward it like any other unknown-device traffic.

## Verification scope

Everything above is tested on local SQLite (`apps/api/test/f27-security-controls.test.ts`, `apps/web/src/components/f27-ui.test.tsx`, one browser test). Cloudflare D1 behaviour (triggers, the conditional statements, the Worker environment for `EMERGENCY_DISABLE`) is **unverified**.
