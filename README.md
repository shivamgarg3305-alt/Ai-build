# PAPPU

PAPPU is a long-term, professional personal AI assistant: one permanent identity, one lifelong conversation, and (eventually) memory, voice, an avatar and carefully permissioned actions, all running at ₹0 on free and open-source infrastructure where practical.

**Status: early foundation.** This repository contains the technical foundation: a web app, a versioned API, a database layer, single-owner authentication, the assistant's six-layer identity and instruction system, and an AI provider integration that is **switched off**. Everything is tested locally with synthetic data only; live AI, hosting and real integrations remain blocked on owner decisions. See [Implemented vs planned](#implemented-vs-planned) and the phase status in [docs/MAIN_PLAN.md](docs/MAIN_PLAN.md) before relying on anything.

> Naming: the product is PAPPU. Internal package names (`@assistant/api`, `@assistant/web`, `@assistant/shared`) and some code identifiers still say "assistant"; renaming them is deliberately out of scope for the current stage. The assistant's identity text does not yet contain the name PAPPU; that is a planned, versioned identity change (see docs/IDENTITY.md for how such changes are made).

## Architecture at a glance

```
apps/web  (React + Vite PWA shell)  ──HTTP──►  apps/api  (Hono, TypeScript)
                                                 ├─ auth, sessions, audit
                                                 ├─ assistant/  six-layer identity + instruction pipeline
                                                 ├─ ai/         provider interface, Gemini provider (OFF), usage ledger
                                                 └─ db/         one Database interface
                                                      ├─ node:sqlite  (local development, tests)
                                                      └─ Cloudflare D1 (Workers deployment target, not yet deployed)
packages/shared  Zod schemas and types used by both apps
```

The app core (`createApp`) imports no Node- or Cloudflare-specific API; `apps/api/src/node.ts` and `apps/api/src/worker.ts` are thin entry points. Details: [docs/DESIGN.md](docs/DESIGN.md) (permanent strict black-and-white UI rule), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/IDENTITY.md](docs/IDENTITY.md), [docs/AI_PROVIDER.md](docs/AI_PROVIDER.md), [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Design rule

PAPPU's UI is permanently **strict black and white only**: pure white `#FFFFFF` backgrounds, pure black `#000000` text, and nothing else. There are no other colours and **no grey shades**: no coloured or grey text, accents, gradients, tinted backgrounds, buttons, borders, dividers, shadows or focus rings, and no dark mode. All icons, borders, buttons and controls are pure black or pure white. No exception may be introduced without the owner's explicit approval. This applies to every existing and future screen; see [docs/DESIGN.md](docs/DESIGN.md). **The current screens predate the rule and do not comply yet** (dark background, amber accent); they will be migrated in a later UI stage.

## Prerequisites

- Node.js **22.13 or newer** (the local database uses the built-in `node:sqlite` module, which prints an "experimental" warning on Node 22)
- npm 10 or newer
- Git

No accounts, API keys, Docker or paid services are needed to run PAPPU locally.

## Setup from a fresh clone

```bash
git clone <repository-url> pappu && cd pappu
npm ci               # install exactly what package-lock.json specifies
npm run setup        # create .env from .env.example with a random SESSION_SECRET and BOOTSTRAP_TOKEN
npm run db:migrate   # create the local SQLite database (apps/api/data/assistant.db)
npm run dev          # API on http://127.0.0.1:8787, web on http://localhost:5173
```

Open http://localhost:5173, choose "Create the owner account" (registration closes after the first account), then sign in. Check the API directly with:

```bash
curl -s http://127.0.0.1:8787/api/v1/health
```

The public health check is liveness only and answers `{"status":"ok"}`. The detailed report (database, schema, identity layers) is at `/api/v1/health/details` for the signed-in owner only, and is shown in Settings; without `db:migrate` it reports HTTP 503 with `"schema":"missing"` (by design).

**One origin (F2.2).** The browser only ever talks to one origin. In development that is the Vite server (http://localhost:5173), which proxies `/api` to the API. To serve the production build and the API together from Node, build the web app and set `WEB_DIST_DIR=../web/dist` and `APP_ORIGIN` (the exact origin the browser uses). There is no CORS.

## Environment configuration

- `npm run setup` copies [`.env.example`](.env.example) to `.env` and generates `SESSION_SECRET` and `BOOTSTRAP_TOKEN`. It never overwrites an existing `.env` and never prints either value. To create the owner account, enter the `BOOTSTRAP_TOKEN` from `.env` as the setup token.
- `.env` is git-ignored. Never commit it, and never put real values in `.env.example`.
- The API reads `.env` from its working directory or the repository root, and validates every value at startup (`apps/api/src/env.ts`). Invalid configuration stops the API; error messages name the variable but never echo its value.
- The web app has no API-host setting: it always calls `/api` on its own origin (F2.2). `VITE_API_BASE_URL` no longer exists.
- Cloudflare secrets are set with `npx wrangler secret put <NAME>`, and local Worker secrets go in `apps/api/.dev.vars` (git-ignored). See docs/DEPLOYMENT.md.

| Variable | Default | Notes |
| --- | --- | --- |
| `SESSION_SECRET` | none | 32+ characters; the single session key (id `v1`). Required unless `SESSION_KEYS` is set; never set both |
| `SESSION_KEYS` | none | Rotation: `v2:<new>,v1:<old>`; the first key signs new sessions, the others keep existing sessions valid until removed |
| `BOOTSTRAP_TOKEN` | none | 32+ characters; required once to create the owner account. Registration is refused while unset and closed once the owner exists |
| `PASSWORD_PBKDF2_ITERATIONS` | `600000` | PBKDF2-SHA256 iterations for new hashes. **Minimum 600000**: a lower value stops the API at startup (never clamped); higher values are accepted up to 10000000. The same on every runtime |
| `AUDIT_KEYS` | none, **required** (except `NODE_ENV=test`) | Audit-chain HMAC keys (F2.5), a secret of their own (reuse is rejected): `a2:<new>,a1:<old>` (first signs new entries). **Never remove a key that signed history**, and back it up separately from the database. See [docs/AUDIT.md](docs/AUDIT.md) |
| `DEVICE_KEYS` | none, **required** (except `NODE_ENV=test`) | Trusted-device HMAC keys (F2.3), independent of the session and throttle keys: `d2:<new>,d1:<old>` (first is current). Keep an old key listed until its devices have signed in again, or they are simply forgotten (the owner signs in with the password and the browser is registered again) |
| `THROTTLE_KEYS` | none, **required** (except `NODE_ENV=test`) | Login-throttle HMAC keys, independent of the session keys: `t2:<new>,t1:<old>` (first is current). Required in development and production, so a server whose `NODE_ENV` defaulted to development cannot run on a throwaway key. When rotating, keep the old key listed for at least 25 hours |
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |
| `API_HOST` / `API_PORT` | `127.0.0.1` / `8787` | Loopback by default |
| `DATABASE_PATH` | `./data/assistant.db` | Relative to `apps/api` |
| `STORAGE_DIR` | `./data/storage` | Local object storage root |
| `APP_ORIGIN` | `http://localhost:5173` outside production; **required** in production | The one origin serving the PWA and the API (`scheme://host[:port]`, nothing else). State-changing requests must carry exactly this `Origin` (CSRF). https only, except plain http on a loopback host outside production |
| `WEB_DIST_DIR` | none | Node only: serve the built PWA from the same origin (for example `../web/dist`) |
| `SESSION_TTL_HOURS` | `720` | Absolute session lifetime; **at most 720** (30 days). Sessions also end after 7 days without use (fixed) |
| `AI_ENABLED`, `GEMINI_API_KEY`, `GEMINI_TERMS_REVIEWED` | off / none / `false` | **Live AI is off and activation is currently blocked** pending the compliance and privacy review. See docs/AI_PROVIDER.md |

## Commands

| Command | What it does |
| --- | --- |
| `npm ci` | Install dependencies exactly as locked |
| `npm run setup` | Create `.env` from `.env.example` with a random `SESSION_SECRET` and `BOOTSTRAP_TOKEN` |
| `npm run db:migrate` | Apply pending migrations to the local SQLite database (table rebuilds: `security:schema-migrate`) |
| `npm run dev` | API (watch mode) and web dev server together; `npm run dev:api` / `npm run dev:web` run one |
| `npm run typecheck` | Strict TypeScript check of every workspace |
| `npm test` | All tests: API (Vitest), web (Vitest + jsdom) and repository scripts (`node --test`) |
| `npm run test:scripts` | Only the repository-script tests (secret scanner, setup script) |
| `npm run secrets:scan` | Scan every file Git would commit for credentials; exits 1 on a finding, never prints the value |
| `npm run build` | Typecheck, bundle the API (`apps/api/dist/node.js`) and build the web app (`apps/web/dist`) |
| `npm run check` | Secret scan, typecheck, all tests, build: run this before opening a pull request |
| `npm run start -w @assistant/api` | Run the built API bundle (needs the same environment) |
| `npm run assistant:lock -w @assistant/api` | Record new hashes after a deliberate, version-bumped identity change (docs/IDENTITY.md) |
| `npm run eval -w @assistant/api -- --yes` | Behaviour scenarios against a live provider. With no active provider it exits with code 2 (expected today) |

No linter is configured yet; TypeScript strict mode is the static check.

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request, on pushes to `main`, and on demand:

1. **Secret scan** (`node scripts/check-secrets.mjs`): no dependencies needed.
2. **Check**: `npm ci` from the lockfile, `npm run typecheck`, `npm test`, `npm run build`, and `npm audit --omit=dev --audit-level=high`.

## Database and migrations

Schema lives in `apps/api/migrations/NNNN_name.sql`; the same files run on local SQLite and on Cloudflare D1.

- **Local:** `npm run db:migrate` applies pending files in order, each in a transaction, recorded in a `_migrations` table. Re-running is safe. A **table-rebuild** migration (F10.12 Stage B `0024`; R6 `0035`, the owner-reminder tables) on a database that already holds data is refused there: stop the server and run `npm run security:schema-migrate -w @assistant/api`. It takes and verifies an encrypted backup first, then rebuilds on a guarded path that verifies every row, rowid and schema object before committing (docs/ENCRYPTION.md, "F10.12 Stage B").
- **D1:** `npx wrangler d1 migrations apply DB --local` (or `--remote`) from `apps/api`; Wrangler keeps its own `d1_migrations` table. Never apply the same database with both runners.
- Never edit an applied migration; add the next numbered file.

Tables in use today: `users`, `sessions`, `audit_logs`, `instruction_revisions`, `personality_settings`, `user_preferences`, `ai_usage`. Present in the schema but **not used by any code**: `conversations`, `messages`, `attachments`, `memories`, `projects`, `tasks`, `permissions`, `actions`. The planned replacement design is in docs/ARCHITECTURE.md.

## Implemented vs planned

### Implemented (tested with mocks and local runs)

- **API:** `GET /api/v1/health` (public liveness) and `/health/details` (owner only); `POST /api/v1/auth/register | login | logout | reauth | password`; `GET /api/v1/auth/me`; `GET /api/v1/auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/sessions/revoke-all`; `GET /auth/devices`, `DELETE /auth/devices/:id`; `GET|POST /auth/recovery-codes`, `POST /auth/recover`, `POST /auth/recovery-notice/acknowledge`; assistant routes for identity (read-only), personality setting, preferences, instruction preview, AI status and `POST /assistant/respond`. Zod validation, one JSON error shape, request ids, structured logs with secret redaction, no CORS, an explicit security-header set on every response, 1 MB body limit.
- **Browser security (F2.2):** one origin for the PWA and the API; the session is only an HttpOnly `__Host-pappu_session` cookie (Secure, SameSite=Strict, Path=/, host-only) and is never visible to page script; CSRF defence on every state-changing request (exact `Origin` plus `X-PAPPU-Request: 1`); a strict CSP with no `unsafe-inline` or `unsafe-eval`, with Trusted Types enforced; Permissions-Policy with the microphone and every other powerful feature off; HSTS, nosniff, `Referrer-Policy: no-referrer`, COOP and CORP; assistant output rendered only as text. Checked by a production asset scan on every build and a Playwright suite in Chromium (`npm run test:browser`).
- **Session lifecycle (F2.2):** 30-day absolute and 7-day idle expiry (R6: a background request, the browser-notification check, is authenticated but never counts as activity, so an open tab alone never keeps a session alive); the token is rotated on sign-in, re-authentication and password change; no session, including one issued under the old 90-day setting, outlives 30 days (migration `0006` and a runtime cap); a device list (coarse labels from the browser's User-Agent) with sign-out of this device, one other device, every other device, or everywhere (confirmed first, because it includes this device). Signing out another device, other devices or everywhere needs the password within the last 10 minutes; signing out this device never does. Password change asks only for the current password, whose verification is the fresh proof; the new hash, the revocation of every other session and the rotation of this one are one atomic batch. A refused (401) session clears the browser's cookie only when the server can prove this browser holds no newer session: the request carries this browser's trusted-device secret, that device has no live session, and the owner has had no sign-in or rotation in the last minute (F7 follow-up, `mayClearRefusedSessionCookie`); otherwise it never clears it, so a request that raced a token rotation cannot delete the new cookie. The 401 body is the same either way. The app confirms a 401 with the server (after any in-flight re-authentication) before showing sign-in, so a request that raced a token rotation does not sign the owner out.
- **Trusted devices and recovery (F2.3):** a sign-in registers the browser as a trusted device (an HttpOnly `__Host-pappu_device` cookie; only an HMAC of its secret is stored). A trusted device still needs the password, but is charged to its own throttle bucket instead of the account bucket and is never held back by the aggregate cap, so the owner's known browsers keep working while the account is attacked. Its secret rotates on every sign-in (a replay after a 60-second grace revokes it); it expires after 180 days, or 60 days unused; at most 20 per owner; 20 failed sign-ins within 24 hours revoke it. Settings lists trusted browsers; removing another one needs the password within 10 minutes and ends its sessions. **Recovery codes:** 10 single-use codes (100 bits each), shown once, stored only as hashes; generating new ones needs a recent password proof and invalidates the old set. Recovery (email + code + new password) is throttled per address, per account, per account for recovery (3 free per hour, escalating to 6 hours) and by the aggregate cap; success resets the password, signs out every session and device in one atomic batch, and shows a persistent notice until acknowledged.
- **Aggregate login cap (F2.3):** above 300 attempts per minute, attempts without a valid trusted device are admitted at most once per second across all addresses and identifiers (one atomic global slot), so rotating emails or addresses cannot exceed about 360 password checks per minute.
- **Cross-device experience and installed app (F7):**
  - Installable as **EVIE**: the manifest, strictly black-and-white PNG icons (192, 512, maskable 512 and Apple 180; every pixel exactly `#000000` or `#FFFFFF`, generated by `apps/web/scripts/generate-icons.mjs` and checked pixel by pixel). The mark is a plain black disc, a stand-in until the approved mascot is supplied.
  - A service worker that **never touches `/api`**. It caches only hashed public assets plus an honest offline page; nothing private is stored on a device. Updates wait for the owner ("Reload to update"). Registration passes Trusted Types under the unchanged strict CSP.
  - Offline and update banners. Conversations catch up as soon as the connection returns, and Memory and Life refresh when the app comes back to the foreground.
  - **Stale-write protection:** a memory correction, life change or conversation rename made from an outdated copy is refused (409 `stale_version`), so a device never silently overwrites another device's newer change.
  - Rename in the conversation bar. The open Life record is in the URL, so back closes it. An ended or revoked session is explained on the sign-in page.
  - Phone layout fixes: no sideways scrolling, 44px targets, and the bottom bar steps aside while typing.
  - EVIE **does not work offline** and has no push or background sync.
  - Tested in Chromium, plus emulated Pixel 7 and iPhone-size viewports. **Not on real devices, and not in WebKit.**
  - See [docs/CROSS_DEVICE.md](docs/CROSS_DEVICE.md) and [docs/ANDROID.md](docs/ANDROID.md) (the future Android path: installed PWA first, then a Trusted Web Activity, then native only for capabilities the web cannot provide, on the same API after a separate native device-auth design).
- **Family legacy (read-only family accounts; owner decisions D-F1 to D-F5):**
  - Every memory and life record is private unless the owner marks it shareable with family (a recent password is needed to share; erasure makes a record private again).
  - The owner gives family members **their own accounts** (Settings → Family access): an EVIE-generated sign-in name, a one-time setup code (shown once, valid 7 days) and the member's own password. Per member, the owner grants memories, life records or both.
  - Family members use a **separate page (`/family`)**, with their own cookie and sessions. They can **only read** shared, live records of the granted kinds, decrypted on the server after their session and grant are checked. They never reach private records, conversations, imported records, settings, keys, recovery material or any owner route, and **no family route changes anything**.
  - A **family history** with dates (approximate ones marked), provenance and visible sources. No AI, no generated text, and each record says whose words it is (an EVIE interpretation is labelled as not the owner's words).
  - Revocation is immediate and final; un-sharing or narrowing a grant applies on the next request. A restore ends all family access until the owner issues new setup codes.
  - **Not built (deferred by D-F3):** posthumous release, executors, death or incapacity detection.
  - See [docs/FAMILY.md](docs/FAMILY.md).
- **Android shell (F7; source only, not yet built or device-tested):**
  - `apps/android`: a Trusted Web Activity that opens the same EVIE web app in Chrome, with the same owner cookie session, CSP and CSRF checks. No second sign-in, account, token store or app logic.
  - Requests no permissions (microphone, camera, notifications, call log, contacts and location removed explicitly); no backup or device transfer; never falls back to a WebView; release builds require an https origin.
  - Monochrome colours matching the web manifest; the launcher icon is the existing placeholder (D9).
  - Static guards in `scripts/check-android.test.mjs`. See [docs/ANDROID.md](docs/ANDROID.md).
- **Connector foundation (R7; local test adapters only, no real account):**
  - Each scope declares the record kind it yields; anything else an adapter returns is rejected and counted, repeats are counted once.
  - Provider health is separate from credential state: an outage is recorded (migration 0029, audited), shown on the card and in the Today briefing, refuses imports with a retryable 503 and changes nothing else; the next success clears it.
  - Revoking a permission or disconnecting stops access immediately, even during an import in progress.
  - Access history per provider from the audit chain (`GET /integrations/:provider/history`), ids and counts only.
  - Real connectors, OAuth and credential storage are **not built**. See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).
- **Gmail preparation (R7; not connected):** a read-only, headers-only adapter (`apps/api/src/integrations/gmail.ts`) on the connector contract, with pagination, duplicate, error and health mapping, tested with synthetic responses only. Not registered; no OAuth, token or real email. Google's requirements were verified against official documentation; the recommended credential design (existing data key plus three required additions, Testing mode for development, tokens erased on restore, never exported, no AI access without separate approval) is a proposal awaiting approval: [docs/GMAIL.md](docs/GMAIL.md).
- **Daily briefing (F8; local mock integrations only):**
  - The Today page (`GET /briefing`) shows one local day from stored records only: imported mock calendar and notes items, EVIE's task sandbox, and life records and memories dated that day.
  - Each item shows its source and times; actions waiting and unread notifications are counted.
  - Every source not included is named with the reason (switched off, not connected, no `analyse` permission), and expired or stale sources carry a caution.
  - Excluded and quarantined items are only counted; superseded items never appear; unreadable dates are counted, never guessed.
  - No AI. Built when opened, not pushed.
  - See [docs/BRIEFING.md](docs/BRIEFING.md).
- **AI specialists (Principle 25; architecture only, no AI provider active):** four roles of the one EVIE assistant (general, research, planning, writing), chosen per message with the Role selector. Each role adds fixed text to the lowest instruction layer, may only narrow recall (never widen permissions), cannot act or change settings, and is recorded on each reply. Roles show as unavailable while no provider is active, and none is marked as tested with a real provider. See [docs/SPECIALISTS.md](docs/SPECIALISTS.md).
- **Goals and reviews (Principle 16; synthetic data only):** daily (a day), monthly (a month) and lifelong goals alongside the existing short, medium and long ones, which are never remapped. Life → Goals → Reviews: daily, monthly and lifelong reviews built from recorded states and progress (completed, ongoing, not completed in its period, paused, cancelled), in the owner's time zone; nothing judged or estimated. Recorded reviews keep the owner's observations encrypted, are never replaced, are erased only through the deletion journal, and are archived. Optional in-app reminders (R6). See [docs/GOALS.md](docs/GOALS.md).
- **Preferences and beliefs over time (Principle 13; read-only; synthetic data only):** Life → Preferences over time (`GET /evolution`). Preference memories and preference and belief life records, each version with its dates, evidence and source; support labelled (confirmed, documented, observed, AI interpretation, assumption); earlier and current side by side only when both are confirmed; corrections and contradictions shown, never resolved; no trait, label or profile inferred. See [docs/EVOLUTION.md](docs/EVOLUTION.md).
- **Knowledge library (F6; synthetic data only):**
  - Notes, and imported plain-text and Markdown documents (up to 1 MB).
  - **Images (PNG, JPEG) and scanned PDF pages, up to 768 KB:** text read by local OCR (Tesseract in WebAssembly, English, inside the same sandboxed worker, no network, pixel limits checked from the header) and marked as OCR with its confidence; the original image is kept encrypted, downloadable and archived, and not displayed. Search is by whole words and says so; semantic search is blocked on D7.
  - **PDF and Word (`.docx`), up to 768 KB:** text extracted in a sandboxed worker thread (memory and time limits, zip-bomb guard), then handled exactly like an imported text document; the original file is kept encrypted, downloadable, and included in the whole-archive export. Scans (no OCR), images, `.doc` and password-protected files are refused.
  - The original is kept byte for byte as version 1; corrections add versions.
  - Every part (with its line range) is cited by item, version and part.
  - Library page: search, history, rename, correct, exclude, delete (journaled; password needed).
  - EVIE sees labelled excerpts only with `read` on `files`. Imported text is data and never obeyed; a part that reads like an instruction is never shown.
  - An excerpt becomes a memory only as a candidate the owner confirms (provenance kept; duplicates refused; contradictions flagged).
  - Encrypted like every other personal field, and included in the whole-archive export.
  - See [docs/LIBRARY.md](docs/LIBRARY.md).
- **AI intelligence and reasoning (R5; provider-independent; no AI provider enabled):**
  - **What EVIE puts in front of a model is labelled:** earlier values of corrected memories, outdated and disputed memories, related earlier decisions with their recorded outcomes (never as proof of cause), and messages from the owner's other conversations (only with `read` on `conversations`; the owner's past statements versus EVIE's earlier replies, which are not evidence).
  - **Sources per reply:** every reply records which records it drew on, and the conversation screen shows it.
  - **Conversation search** on the conversation screen (`GET /assistant/search`).
  - **Retrieval evaluation** (F6 acceptance), now on every recall path, each required to reach precision 0.8 and hit rate 0.8 on its own: memories and life records 0.888 on 50 labelled questions; knowledge-library excerpts 0.897 on 25; earlier conversations 1.0 on 15 (a small, closely worded set). Poisoned distractors are never recalled. Run it with `npm run eval:retrieval -w @assistant/api`.
  - **7 new reasoning scenarios** in the behaviour harness.
  - **Not done (gate G-AI):** real-model behaviour, streaming, and sending any personal record to a provider. See [docs/REASONING.md](docs/REASONING.md).
- **Reliability and continuity (R4, Main Plan F11; synthetic data only):**
  - **Whole-archive export** (Settings → Whole archive): memories, life records and links, conversations and preferences in one passphrase-encrypted file, readable without EVIE ([docs/ARCHIVE.md](docs/ARCHIVE.md), `scripts/read-evie-archive.mjs`).
  - **Restore onto a new host from the export alone** (`npm run continuity:archive -w @assistant/api -- import`): atomic, through the database's own rules, encrypted under the new host's keys. Export, import, export gives identical records.
  - **Drills, recorded** (`npm run continuity:drills -w @assistant/api`, `docs/drills/`):
    - a new host from the backup sets alone, with the recovery key;
    - a new host from the export alone;
    - the AI provider swapped, then removed, with the archive intact.
  - **Continuity and costs** (Settings): storage against the free-tier budget, AI use against its limits, the last backup, export, import and restore, and warnings. No paid service is used.
  - **Emergency recovery runbook** (RUNBOOKS.md runbook 9).
  - **Not done:** a restore onto a different hosting provider (gate H), or a swap to a real different AI provider (gate G-AI).
  - See [docs/CONTINUITY.md](docs/CONTINUITY.md).
- **Life understanding (F6):**
  - A chronological timeline of the owner's life: people, places, events, experiences, projects, goals, milestones, decisions, preferences and beliefs, plus dated memories.
  - When something happened is kept separate from when it was recorded. Approximate dates stay approximate, and unknown dates are never invented.
  - A personal knowledge graph: relationships between records and memories, each with F3 evidence and provenance. Contradictions are shown on both sides, and a corrected relationship is kept as history.
  - Historical understanding: changes in life are new states and corrections are marked as corrections. EVIE can say what was true on a date, what is believed now, and what changed on what evidence.
  - Goals: horizons, states, milestones and progress. Progress and completion need owner or source evidence and are never inferred.
  - Decision records: context, options, reasoning, expected and actual outcomes, reversals and lessons. Related decisions are shown without causal claims.
  - EVIE recalls relevant, non-excluded records (keyword-based, bounded, labelled) under the same permission as memories. Only the owner creates records; conversations never do.
  - See [docs/LIFE.md](docs/LIFE.md).
- **Lifetime memory vault (F5):**
  - Memories are categorised and versioned. Every version carries the F3 evidence classification and its provenance (source, conversation, message, event time and record time).
  - Corrections add versions and never overwrite; contradictions stay visible.
  - EVIE proposes memories only from the owner's explicit statements and only as candidates to confirm. It recalls only confirmed, non-excluded memories by keyword (no semantic search). Both are off until the owner grants the permission.
  - Owner rights: search and filter, inspect history and sources, correct, mark outdated or disputed, exclude from recall, delete (erasure with a tombstone, re-authenticated), and export (re-authenticated; encrypted by default under a passphrase the owner chooses, with a documented JSON archive and checksum inside; a readable file only by a separate, confirmed action).
  - Encrypted export is implemented (F10.9). Encryption at rest is built but switched off; importing an export back (restore) is not built.
  - See [docs/MEMORY.md](docs/MEMORY.md) and [docs/ENCRYPTION.md](docs/ENCRYPTION.md).
- **Permanent conversations and sync foundation (F4):**
  - Create, list, switch and rename conversations, each titled from its first message.
  - Every message has a server-assigned sequence number, enforced by the database: the authoritative order and the sync cursor.
  - Devices pull exactly what is new (`?after=<seq>`); the web client syncs on focus and every 30 s and shows its sync state.
  - Duplicate-safe retries: a request id makes a retried send replay the stored reply instead of storing it twice, and an interrupted request is recovered.
  - Deletion needs re-authentication.
  - No cloud sync service. Encryption at rest is built (F10; exercised on synthetic data only, production key storage undecided).
  - See [docs/CONVERSATIONS.md](docs/CONVERSATIONS.md) and [docs/ENCRYPTION.md](docs/ENCRYPTION.md).
- **Digital operator and controlled actions (F9, local synthetic executors only):**
  - Tasks: EVIE understands a request (deterministically; no AI), states the outcome, breaks it into separate retrieve, analyse, prepare, approve and execute steps, names the permissions each needs, and prepares a structured action with an explanation: what, why, where, exactly what changes, whether it is reversible, and the risks.
  - **Understanding is not authority.** Approval is the owner's, with a password, for the exact payload hash. Execution is started by the owner and runs once.
  - Extends the F2.6 lifecycle:
    - execution records with idempotency keys and a lease;
    - interrupted or uncertain outcomes reconciled by lookup or by the owner, never repeated;
    - revocation cancels pending approvals at once;
    - the emergency switch is re-checked immediately before the effect;
    - a live session is required for the approving lineage.
  - Requests to approve, run, grant, change security, connect accounts, send or pay are refused whole. Quoted text, imported records, memories and payload text never act (tested against the whole pipeline).
  - Executors are internal or a local synthetic sandbox; **no external executor exists**, and no unattended or pre-authorised execution. See [docs/OPERATOR.md](docs/OPERATOR.md).
- **Integration framework and notifications (F8, local mock providers only):**
  - A provider-independent framework: unique connection identity, status, owner authorisation (recent password), a credential **reference** shown only as a fingerprint, health checks, expired and rejected states, reconnection, and disconnection that revokes every permission for the provider. Every change is in the audit chain.
  - Granular permissions are F2.6 permissions on exact scopes (`integration.mock_calendar.events`), with no wildcard: read (import), analyse (deterministic counts, no AI) and prepare (an unsent preview). **Execute cannot be granted; nothing can be executed.**
  - Off by default: the `integrations` emergency switch must be turned on by the owner, every provider starts disconnected, and a connection starts with no permissions.
  - Imported records are classified `imported`, keep their source, external id, retrieval date and content hash, and are screened as untrusted (instructions are quarantined). They never become memories or life records by themselves; the owner may propose one as a memory **candidate**. Exclusion and deletion apply, and a deleted item is never re-imported.
  - **Only two synthetic mock providers** (calendar, notes). No real account is connected and nothing contacts a network.
  - In-app notifications: fixed rules give each signal a category, a priority and a plain reason; quiet hours in the owner's time zone; per-category preferences; 24-hour duplicate suppression; history; read, snooze and dismiss. No push service or engagement prompts.
  - **Proactive (R6; synthetic data):** goal target dates and goals past them, dated tasks and events, daily and monthly review reminders (all off until turned on), actions waiting for approval and connected-source availability (on). Built only from recorded dates and states; exactly once per occurrence (a durable ledger), across restarts; a catch-up check when notifications are opened and an in-process timer on the Node server. Record names are read live, never stored in a notification. See [docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md).
  - **Owner reminders (R6):** Tasks → Reminders: the owner's own text at a date, time and time zone; edit, done and cancel keep every version (text encrypted); sent once (quiet hours and preferences apply); late ones say so, ones more than 7 days late are recorded as missed. In the whole-archive export with every version; "Erase for good" (password within 10 minutes, deletion journal) clears the text of every version, and no restore, notification or background job brings it back.
  - **Browser notifications (R6):** while EVIE is open in a browser, new notifications are also shown by the browser after the owner allows it (asked only on a button press); title and short line only, never personal text. Verified in headless Chromium; nothing arrives while EVIE is closed (Web Push and Android blocked).
  - **Scheduled source checks (R6, opt-in):** credential-only checks of connected sources at most hourly, backing off while one fails; never disconnected ones, never while integrations are switched off, no records read.
  - Recording stays disabled. Requirements for any future recording: [docs/RECORDING.md](docs/RECORDING.md).
  - See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) and [docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md).
- **EVIE identity and reasoning (F3):**
  - Identity 2.0.0 names the assistant EVIE: one identity on every device, which conversation cannot change.
  - Constitution 2.0.0 adds personal boundaries, decision support, long-term consistency and a security/authorization boundary that outranks preferences and conversation. It also adds evidence and knowledge rules (owner-stated, documented, observed, inferred, assumed, unknown and contradictory; event time versus record time; corrections without erasure) and conversation rules (quoted content is data).
  - Every version is archived word for word with an append-only history.
  - The owner's messages that resemble identity or security changes are answered as requests, with a notice to the model.
  - Deleting conversations and preferences now needs a recent password proof (the F2.8 finding).
  - Gemini stays off. See [docs/IDENTITY_TRANSITION_F3.md](docs/IDENTITY_TRANSITION_F3.md) and [docs/EVIDENCE.md](docs/EVIDENCE.md).
- **Keys and emergency controls (F2.7):** every secret is inventoried with its rotation procedure in [docs/SECURITY.md](docs/SECURITY.md); startup refuses missing, malformed or reused secrets across subsystems; `npm run security:keys -w @assistant/api` reports key versions and what depends on them, without values. Owner-controlled emergency switches (AI replies, approving and running actions, granting permissions, registering new trusted browsers; from F8, integrations, off by default; recording permanently off) are enforced server-side, inside the same atomic statements as the operations they stop, and can be forced off by the server (`EMERGENCY_DISABLE`). Settings → Security shows audit, key, device, permission and switch status with warnings. Runbooks: [docs/RUNBOOKS.md](docs/RUNBOOKS.md).
- **Permissions and actions (F2.6):** what EVIE may do is off until the owner turns it on, per capability (read, analyse, prepare, execute, delete) and per resource, with no wildcard. Actions go proposed → prepared → awaiting approval → approved → executing → completed/failed (or rejected, cancelled, expired), enforced by database triggers. Approval needs a fresh password proof, is bound to the exact payload hash, the session and the permission versions, expires, and is single-use; execution re-checks everything in the same atomic step that consumes it. Content and AI output can never grant or approve. Integrations (F8) are local mocks and cannot execute anything. See [docs/PERMISSIONS.md](docs/PERMISSIONS.md).
- **Tamper-evident audit log (F2.5):** every audit entry is HMAC-SHA-256 authenticated (its own `AUDIT_KEYS`, versioned) and linked to the previous one; a protected chain head, advanced only by a database trigger in the same statement, detects rollback and truncation; rows are append-only; concurrent writers retry their whole batch. Pre-existing entries are kept unchanged and sealed once into the chain. The owner's health check verifies the whole chain (codes only, no content). **Limit:** someone with both database write access and the audit key can rewrite history undetectably; see [docs/AUDIT.md](docs/AUDIT.md).
- **Owner scope and server-owned data (F2.4):** the owner id comes only from the server-side session; every read and write of personal data is scoped by it, nested records included. The conversation is stored on the server: the client sends only its new message and the conversation id, and an answered exchange is stored atomically (a failed request stores nothing). Another account's record, a missing one and a malformed id get the same 404 with no data; request bodies that name an owner are rejected (400). Migration 0009 enforces it in the database too: same-owner triggers on every parent/child reference, immutable ownership on every personal table, and an append-only instruction ledger. Expired sessions are removed hourly.
- **Authentication:** a single owner, created once with the one-time `BOOTSTRAP_TOKEN` and bound permanently in `owner_binding` (every assistant route requires that owner); progressive login throttling per IP, per account and globally, with generic errors and no permanent lockout; versioned PBKDF2-SHA256 password hashing (600,000 iterations by default, upgraded on sign-in); password change that requires the current password and signs out every other session; opaque session tokens (cookie only) stored only as keyed hashes under versioned session keys; audit records for auth events and throttle transitions.
- **Identity system:** six instruction layers (identity, constitution, personality, user preferences, session context, task instructions). Layers 1–3 are versioned, hash-locked code with a tamper-evident ledger; "Sir" is the fixed address term. See docs/IDENTITY.md.
- **AI provider layer:** provider interface and registry, a Gemini provider over REST, normalized errors, usage limits and cool-downs, response traces. **Off by default and never tested against Google.**
- **Web app:** sign-in and owner creation, a Conversation screen (send, thinking state, errors, retry, stop), Settings with live API and AI status, a responsive shell, a PWA manifest.
- **Repository hygiene:** `.gitignore`, `.env.example`, a working setup script, a secret scanner with tests, CI.

### Not implemented (planned; do not rely on these)

- Live AI use (blocked until the provider's terms, age/access requirements and privacy implications are resolved), streaming replies.
- Voice, the 3D avatar, the approved logo (the current icon is a placeholder), wake phrase.
- Attachments in conversations, image ingestion and OCR, PDF and Word files over 768 KB, real integrations (email, calendar, any real account: F8 has local mock providers only), real-world execution (F9 executors are local and synthetic only), pre-authorised or unattended actions.
- Notifications while EVIE is closed: Web Push and Android (R6 browser notifications work only while EVIE is open; the scheduler runs inside the server process).
- Recording of any kind (disabled; see docs/RECORDING.md).
- Family legacy posthumous release (deferred by owner decision D-F3): no executor, no death or incapacity detection, no automatic release.
- Passkeys (deferred).
- Any deployment: the Cloudflare configuration has placeholders and has never been deployed.

## Known limitations

1. **Login throttling can delay the owner during an attack, and is local-tested only.** Per-IP and per-account limits are admitted atomically before any password check (tested locally; not exercised on Cloudflare).
   - The 15-minute account wait is a **per-attempt maximum, not a guarantee** that the owner can sign in after 15 minutes. An attacker who knows the owner's email can renew the account throttle by sending a guess each time a wait expires. While that continues, **new owner sign-ins and password changes may keep being refused** (HTTP 429).
   - **Existing signed-in sessions are not affected.** The throttle recovers once the attack stops and its state decays; nothing is permanent.
   - **Trusted devices (F2.3)** keep the owner's known browsers working during such an attack (their own bucket, exempt from the aggregate cap). A browser that is **not** yet trusted (a new phone, a reinstalled browser) still faces the account wait and, while the cap is engaged, competes with the attacker for the one-per-second global slot. Recovery codes face the same limits.
   - A successful sign-in intentionally **clears the account counter** (proving the password restores access); failed attempts stay counted by the per-IP throttle.
   - The global valve now **caps aggregate traffic (F2.3)**: above 300 admitted attempts per minute, unknown-device attempts get one global slot per second. The bound is per window (about 300 + 60 per minute), not per attacker; refused attempts cost one database read each and are not counted. Under D1, the global row is a single contended row: its compare-and-swap is retried up to 8 times and then refuses (fail safe); throughput under real D1 contention is **unverified**.
2. **Password hashing on Cloudflare is unverified, and no production host is chosen.** The policy is 600,000 PBKDF2-SHA256 iterations on every runtime, enforced as a minimum (measured locally: about 100 ms per hash on Node; local workerd accepted it, which says nothing about production limits). The Workers Free plan documents 10 ms of CPU per request; whether Cloudflare's production runtime can run this policy (its PBKDF2 iteration cap and real CPU cost) is **unverified**, and the policy will not be lowered to fit a provider. If a runtime refuses a derivation, sign-in fails with `503 authentication_unavailable` (logged), never as a wrong password. Node is a candidate for later hosting evaluation, not an approved production deployment.
3. **Browser security is verified locally only.** The F2.2 cookie, CSRF, CSP and header behaviour is tested with the Node server and Chromium (Playwright). It is **unverified on Cloudflare**: how Workers Static Assets responses pass through the Worker (`run_worker_first`), the SPA fallback, and the `__Host-` cookie on a real HTTPS domain. It is also untested in Firefox and Safari. The production bundle still *contains* two zod code paths that use the `Function` constructor; zod's `jitless` mode (set in `@assistant/shared` before any schema exists) makes them unreachable, the CSP and Trusted Types would refuse them anyway, and both the asset scan and the browser suite fail if that changes. Script on the PAPPU origin would still act with the owner's authority (plain-text rendering, the CSP and Trusted Types mitigate this; they do not eliminate it).
4. **Owner bootstrap needs the setup token:** registration requires `BOOTSTRAP_TOKEN` and binds the single owner permanently (`owner_binding`); losing the token before registering means setting a new one on the server.
5. **Expired or idle sessions** are deleted when presented and hidden from the device list, but there is no scheduled cleanup yet; jobs are not durable; only local file storage exists. Device labels are self-reported by the browser and are for recognition only.
6. **The UI follows the strict black-and-white design rule** (docs/DESIGN.md), except the coloured placeholder `apps/web/public/icon.svg`: the approved PAPPU logo is not in the repository yet.
7. **The PWA has no offline reading** (by design nothing private is cached on a device), and the UI has not been verified on real devices.
8. **`node:sqlite` is experimental** in Node 22.
9. **Re-authentication is a password re-entry** for sensitive operations (10-minute window). There is no second factor until passkeys (deferred). A dead session cookie is left in the browser (it authenticates nothing) until the next sign-in replaces it. The web app has no password-change screen yet; password change is available through the API only.
10. **The secret scanner** checks the current files Git would commit, not past Git history, and only catches the credential formats it knows.

## Free-tier notes

Nothing in this repository calls a paid service. Free plans and their limits change, so re-check them before relying on them. The Cloudflare Workers Free plan allows 10 ms of CPU time per request; Gemini's unpaid tier allows Google to use submitted content and have it reviewed by humans. Both are discussed in docs/DEPLOYMENT.md and docs/AI_PROVIDER.md.
