# Deployment

> **Nothing here has been executed, and no deployment is approved.** No hosting provider has been chosen. The steps that touch a real Cloudflare account were never run and are written from Cloudflare's documented CLI behaviour; expect to adjust. Only the local paths (Node, and local Worker emulation) have been run.
>
> Open items before any real deployment (README, Known limitations): PBKDF2 at 600,000 iterations may not fit the Workers CPU limits (unverified), and the F2.2 browser-security behaviour is verified locally only.

## The one-origin model (F2.2)

The PWA and the API are served from **one origin** (`APP_ORIGIN`). There is no CORS and no separate web host:

- the session is an HttpOnly `__Host-pappu_session` cookie (Secure, SameSite=Strict, Path=/, host-only), which needs HTTPS on a real domain;
- every state-changing request must carry exactly `Origin: <APP_ORIGIN>` and `X-PAPPU-Request: 1`;
- every response gets the security headers from `apps/api/src/http/security-headers.ts` (CSP, HSTS, Permissions-Policy and the rest).

Build the PWA first, from the repository root (the build runs the production asset check):

```bash
npm run build
```

## Option A: Cloudflare Workers + D1 + Workers Static Assets (not executed)

`apps/api/wrangler.toml` already declares the static assets (`[assets]`, directory `../web/dist`, `run_worker_first = true`), so one Worker serves both the PWA and the API, and adds the security headers to static responses too. **Unverified on Cloudflare:** that static responses really pass through the Worker with `run_worker_first`, the SPA fallback, and the cookie on the real domain.

From `apps/api`:

```bash
npx wrangler login
npx wrangler d1 create assistant                 # prints a database_id
```

Edit `wrangler.toml`: set `database_id`, and `APP_ORIGIN` to the exact https origin the Worker will serve (a custom domain or the `workers.dev` URL).

```bash
npx wrangler d1 migrations apply DB --remote     # 0001 to 0015
openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
printf 't1:%s' "$(openssl rand -base64 48)" | npx wrangler secret put THROTTLE_KEYS
printf 'd1:%s' "$(openssl rand -base64 48)" | npx wrangler secret put DEVICE_KEYS
printf 'a1:%s' "$(openssl rand -base64 48)" | npx wrangler secret put AUDIT_KEYS   # back it up separately (docs/AUDIT.md)
printf 'j1:%s' "$(openssl rand -base64 48)" | npx wrangler secret put DELETION_JOURNAL_KEYS   # deletion journal; also needs a separate D1 binding DELETION_JOURNAL_DB (unverified); without it, deleting is refused
openssl rand -base64 48 | npx wrangler secret put BOOTSTRAP_TOKEN
npx wrangler deploy
curl -s https://<your origin>/api/v1/health         # {"status":"ok"}: liveness only
```

Then open the origin in a browser, choose **Create the owner account** and enter the `BOOTSTRAP_TOKEN` as the setup token. Registration closes for good once the owner exists; delete the secret afterwards (`npx wrangler secret delete BOOTSTRAP_TOKEN`). The detailed health report (database, schema, identity layers) is in Settings, for the signed-in owner.

Live AI stays off unless the owner turns it on; read [docs/AI_PROVIDER.md](AI_PROVIDER.md#before-you-enable-it) first.

Local Worker emulation: put the secrets in `apps/api/.dev.vars` (git-ignored, with `APP_ORIGIN=http://localhost:8787`), run `npx wrangler d1 migrations apply DB --local`, then `npx wrangler dev --local`.

## Option B: self-hosted Node 22.13+ (a candidate, not an approved deployment)

The Node server can serve the built PWA and the API from one origin (`WEB_DIST_DIR`). Put TLS in front of it (Caddy, nginx); the browser must reach it at exactly `APP_ORIGIN`.

```bash
npm ci
npm run build
export NODE_ENV=production APP_ORIGIN=https://pappu.example.com WEB_DIST_DIR=../web/dist \
       SESSION_SECRET=<32+ random chars> THROTTLE_KEYS=t1:<32+ random chars> DEVICE_KEYS=d1:<32+ random chars> AUDIT_KEYS=a1:<32+ random chars> BOOTSTRAP_TOKEN=<32+ random chars> \
       DATABASE_PATH=/var/lib/assistant/assistant.db STORAGE_DIR=/var/lib/assistant/storage API_HOST=127.0.0.1 \
       DELETION_JOURNAL_KEYS=j1:<32+ random chars> DELETION_JOURNAL_PATH=/var/lib/assistant-journal/deletion-journal.db
npm run db:migrate
npm run start -w @assistant/api
```

Keep `API_HOST` on loopback behind the reverse proxy. The client address for throttling is the socket address, so the proxy must run on the same machine; a remote proxy would put every client in one throttle bucket. Back up `DATABASE_PATH` and `STORAGE_DIR`, and the deletion journal (`DELETION_JOURNAL_PATH`, its own directory) **separately**: it must never be restored from the same backup as the database (ENCRYPTION.md section 12).

## Housekeeping (F2.4)

Expired sessions are removed hourly: by a timer in the Node server, and by the cron trigger in `wrangler.toml` (`[triggers]`, the Worker's `scheduled` handler) on Workers. The Workers cron is **unverified** (never deployed).

## Rolling out schema changes

Add the next numbered migration file, apply it to the target database (`db:migrate` locally, `wrangler d1 migrations apply DB --remote` on Cloudflare), then deploy the code that uses it. Never edit an applied migration.

## Production checklist

- [ ] `NODE_ENV=production` and `APP_ORIGIN` set to the exact https origin users open
- [ ] `SESSION_SECRET` (or `SESSION_KEYS`), `THROTTLE_KEYS`, `DEVICE_KEYS`, `AUDIT_KEYS` and `BOOTSTRAP_TOKEN` set as secrets, 32+ random characters each, all different; `AUDIT_KEYS` backed up separately from the database
- [ ] `DELETION_JOURNAL_KEYS` set (its own secret) and, on Node, `DELETION_JOURNAL_PATH` in a different directory from the database; `npm run security:deletion-journal -w @assistant/api -- verify` reports VERIFIED. Without the journal every deletion is refused.
- [ ] F7: `/sw.js` is served from the origin root with `Cache-Control: no-cache` (the Node server does this; on Workers Static Assets it is unverified). `/offline.html` and `/icons/*` are served. EVIE was checked on a real iPhone (Safari, Add to Home Screen) and a real Android phone (Chrome, Install app) on the real HTTPS origin (docs/CROSS_DEVICE.md).
- [ ] Migrations `0001` to `0015` applied before the new code is deployed (0010: audit chain, legacy audit rows kept and sealed on first start; 0011: permissions and actions; 0012: emergency switches; 0013: message sequence numbers and duplicate-safe retries; 0014: memory vault; 0015: life timeline and knowledge graph)
- [ ] `npm run security:keys -w @assistant/api` passes with the production configuration, and every secret is distinct (docs/SECURITY.md)
- [ ] Settings → Security shows no critical warning; the runbooks in docs/RUNBOOKS.md have been read
- [ ] Settings health shows the audit log as verified (0009 adds owner-scope triggers and `messages.user_id`; upgrade-safe, no row deleted)
- [ ] `GET /api/v1/health` returns `{"status":"ok"}`; Settings shows the detailed report as healthy
- [ ] In a browser: the cookie is `__Host-pappu_session`, HttpOnly, Secure, SameSite=Strict; the response headers match `security-headers.ts`; no CSP violations in the console
- [ ] Owner account created, `BOOTSTRAP_TOKEN` removed, and a second registration refused (403)
- [ ] Live AI left OFF unless the owner has reviewed the terms
- [ ] After any identity, constitution or personality change: version bumped and `npm run assistant:lock -w @assistant/api` committed
