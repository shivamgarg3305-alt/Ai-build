# Cross-device experience and the installed app (F7)

One owner, several devices, one source of truth: **the server**. Every device reads and writes the same owner account, conversations, memories, life records and sessions through the same `/api/v1`. There is no separate sync service and no copy of private data kept on a device.

Code:

- `apps/web/pwa/sw.js`: the service worker template (built into `dist/sw.js` by the `evie-service-worker` plugin in `apps/web/vite.config.ts`)
- `apps/web/src/lib/pwa.ts`: registration and user-approved updates
- `apps/web/src/components/StatusBanner.tsx`: offline and update banners
- `apps/web/src/hooks/useNetwork.ts` and `apps/web/src/hooks/useRefreshOnFocus.ts`
- `apps/web/src/hooks/useConversation.ts`: F4 sync, plus catching up when the connection returns
- `apps/web/public/offline.html`, `offline.css`, `manifest.webmanifest`, `icons/`
- The `stale_version` checks in `apps/api/src/memory/vault.ts`, `apps/api/src/life/graph.ts` and `apps/api/src/assistant/conversations.ts`

Tests:

- `apps/web/src/f7-pwa.test.ts`: manifest, icons, service worker rules (run in a Node `vm`), registration and updates
- `apps/web/src/f7-cross-device.test.tsx`: network banner, sync on reconnect, stale writes, back behaviour, ended sessions
- `apps/api/test/f7-cross-device.test.ts`: stale-write protection and revocation, at the API
- `apps/web/e2e/sync-devices.spec.ts`: two devices, the installed worker, offline, revocation (Chromium)
- `apps/web/e2e/mobile.spec.ts`: phone layouts (emulated; see "What was tested")

## Installation

The manifest names the app **EVIE**, with `id`, `start_url` and `scope` set to `/` and `display: standalone`. The background and theme colours are `#FFFFFF`.

Icons:

- PNG icons at 192 and 512 pixels and a maskable PNG at 512 pixels;
- a 180-pixel `apple-touch-icon` for the iPhone home screen.

**Strict monochrome (F7 follow-up).** Every pixel of every installation icon is exactly `#FFFFFF` or `#000000`, fully opaque: no grey, tint, gradient, transparency or shadow. `apps/web/scripts/generate-icons.mjs` computes the pixels directly (no anti-aliasing) and `src/f7-pwa.test.ts` decodes the committed PNGs and checks every pixel, the white border, and that the files are exactly what the script produces.

- **Mark:** a plain black disc on white. It is a stand-in: the approved robot mascot with its orbital ring is not in the repository, so it is neither drawn nor imitated. When the owner supplies it, render it in black and white into the same sizes and safe zones with the same script and tests.
- **Maskable:** full-bleed white, with the artwork within 27% of the size from the centre, well inside the 40% safe circle launchers keep.
- **Apple:** full-bleed white (iOS fills transparency with black) and the mark clear of the corners iOS rounds.
- The coloured placeholder `icon.svg` is no longer listed in the manifest. It stays, unchanged, only as the browser-tab favicon.

| Platform | How it installs |
|---|---|
| Android Chrome | "Install app" / "Add to Home screen" (the manifest, the icons and a registered service worker meet Chrome's install criteria). The app opens standalone. |
| iPhone Safari | Share, then **Add to Home Screen**. iOS uses `apple-touch-icon`, `apple-mobile-web-app-title` (EVIE) and `apple-mobile-web-app-capable`. Safari has no install prompt. |
| Desktop Chrome or Edge | The install icon in the address bar. |

An installed app is the same web app on the same origin. On Android Chrome it shares the browser's cookie storage, including the HttpOnly session. On iOS, a home-screen app can have storage separate from Safari's (the behaviour has varied between iOS versions), so the owner may need to sign in once inside it. This is unverified here: there is no real iPhone.

## The service worker: what it does and does not do

| Request | Handling |
|---|---|
| `/api/*` (every method) | **Never intercepted and never cached.** It goes straight to the network. The API also sends `Cache-Control: no-store`. |
| Page navigations | Network first. Only if the network **fails** is the static `offline.html` shown. The app page (`index.html`) is never cached, so a revoked or signed-out device never gets the app back from a cache. |
| `/assets/*` | Cache first. These are content-hashed, immutable JavaScript and CSS of the public app, with no owner data. A response marked `no-store` is never stored. |
| Precache | `offline.html`, `offline.css` and the icons only. |
| Anything else (other origins, non-GET) | Not touched. |

**Updates are never silent:**

- Each build gets a new worker (a hash of the build is written into `sw.js`) and a new cache, `evie-<hash>`.
- The new worker installs and **waits**. The app shows "A new version of EVIE is ready. Reload to update". Only when the owner taps it does the page post `SKIP_WAITING`, and the page reloads once the new worker takes control.
- When it activates, older `evie-*` caches are deleted.
- The app checks for an update whenever it returns to the foreground. `sw.js` is served with `Cache-Control: no-cache` and registered with `updateViaCache: 'none'`.

**Security:**

- The page CSP is unchanged and has no `worker-src` directive, so the worker falls back to `script-src 'self'`.
- `require-trusted-types-for 'script'` makes the worker URL a Trusted Types sink. Registration passes it through a policy (`evie-service-worker`) that accepts exactly `/sw.js` and throws for anything else.
- The worker uses only the Cache Storage API for public files. It uses no IndexedDB and no web storage, and it has no `importScripts`.
- It is registered only by production builds.

## Offline: what works and what does not

**EVIE does not work offline, and does not claim to.**

What happens when the connection is lost:

- A banner says the device is offline and that nothing is stored on it.
- The open page stays on screen, but nothing new can be loaded or sent.
- A message that fails to send stays in the conversation, marked failed with **Retry**. The retry reuses its request id, so it is never stored twice (F4).
- Opening or reloading a page while offline shows the static offline page. It contains no private data and offers "Try again".

When the connection returns:

- the banner clears;
- the conversation catches up at once (`online` event);
- Memory and Life re-read the server.

Not provided:

- **no offline reading**, because conversations and memories are not cached on the device by design;
- **no background sync, and no queued sends.** Background Sync is not available on iOS. A queued send would need private text stored on the device, and replaying it later could act on stale state. A failed message waits for the owner to retry it.
- **no push notifications.** Web Push needs a push service operated by the browser vendor and server-side keys. That counts as an external integration, which is not authorised. (R6: while EVIE is open, the page can show browser notifications through the worker, which only handles a tap on one (`notificationclick`); it has no push listener. See NOTIFICATIONS.md, "Browser notifications".)

## Cross-device synchronisation

### Conversations (F4, extended)

- **List and messages.** Each device pulls messages newer than the last sequence number it has. It does this:
  - on focus;
  - on becoming visible;
  - every 30 seconds while visible;
  - **at once when the connection returns** (F7).

  Messages are merged by id and ordered by the server's sequence number, so none is ever duplicated or reordered.
- **Rename.** The rename form sends the title this device showed (`expectedTitle`). If another device renamed the conversation in the meantime, the server refuses with **409 `stale_version`**. The newer name stays, the list reloads, and the owner's typed name stays in the form.
- **Delete.** Deleting needs a recent password. Another device that has the conversation open drops it on its next sync (`not_found`).
- **Duplicate sends.** Every send carries a request id that its retries reuse. The server stores it at most once (F4).

### Memories and life records

- **Refresh.** Both pages re-read the server when the app returns to the foreground or the connection comes back, at most once every 5 seconds. A change made on another device then appears.
- **Stale-write protection.**
  - A memory correction carries the version that was corrected (`expectedVersion`), and so does a life change.
  - If the record has moved on, the server answers **409 `stale_version`** and writes nothing: no version, no audit entry.
  - The page reloads the newer copy and keeps the owner's unsaved text in the form, so they can review it and apply it again.
  - The check is atomic with the write: the `UPDATE` is also conditional on the version.
- **Old clients.** Requests without `expectedVersion` or `expectedTitle` behave as in F4 to F6.

**The rule:** a device never silently overwrites newer server data with what it had on screen.

### Known limitations

- **Polling, not push.** Another device's change appears when this device:
  - comes to the foreground;
  - regains focus or the connection;
  - reaches its next 30-second conversation poll (Memory and Life do not poll).

  There is no server push. WebSockets and server-sent events were not added: they would need a held connection, and the Workers deployment of it is unverified.
- **Not covered by version checks:**
  - **Status changes** (outdated, disputed, exclusion) are not version-checked. They are idempotent settings, so the last setting wins, and each change is recorded in history and the audit log.
  - **Deletes** are not version-checked either. They are deliberate, confirmed and re-authenticated, and they win over a concurrent edit.
- **Detail views.** An open Life record detail is refreshed after a conflict, not continuously.

## Sessions and devices

The F2.2 and F2.3 controls are unchanged, and nothing was relaxed:

- the HttpOnly cookie, CSRF protection, re-authentication and throttles all stay as they were;
- Settings lists every signed-in device, with "This device" marked;
- signing out **another** device needs a password from the last 10 minutes.

**When a session ends:**

- **Ended elsewhere.** A session can expire, be revoked from another device, or end with a password reset. The next request from that device gets 401. The app confirms the 401 with the server, then shows sign-in with: "Your session on this device has ended. It expired, or this device was signed out from another device or with a password reset."
- **No sign-in in the background.** Nothing private stays on screen behind the sign-in page, and nothing is kept on the device.
- **Leftover cookie (F7 follow-up).** When the server refuses a revoked, expired, password-reset or unknown session, it also deletes the cookie (`__Host-pappu_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`), but only when it can prove that this browser holds no newer session:
  - the request carries this browser's trusted-device cookie, and its secret matches (the device may itself be revoked);
  - no session belonging to that device still exists;
  - the owner has had no sign-in, re-authentication or rotation in the last minute.

  Otherwise the cookie is left alone, so a request that raced a token rotation can never delete the new cookie (F2.2). The 401 body is identical either way, and without the device secret nothing is revealed. Limits: a browser with no trusted-device cookie (one signed in only by registration or recovery) keeps the useless cookie until it expires or the next sign-in replaces it; and clearing waits until a minute after the owner's latest sign-in or rotation. The server refuses the token everywhere regardless (tested).

## Mobile layout

- **Mobile-first CSS:** phone layout by default, desktop at `min-width: 900px`.
- **Viewport:** `viewport-fit=cover` and `interactive-widget=resizes-content`, so on Android the layout shrinks above the keyboard.
- **Safe areas:** content, the bottom bar and the composer keep clear of the iPhone notch and home indicator. Heights use `100dvh`.
- **Text inputs** are 16px or larger, so iOS does not zoom on focus.
- **Touch targets** are at least 44px, including disclosure toggles and Life inputs (F7).
- **Bottom bar:** while the keyboard is up for the message box, it steps aside on phones.
- **No sideways scrolling.** F7 fixed a screen-reader-only label that widened the Memory page by about 40px on phones.
- **Back behaviour:** an open Life record is in the URL (`?record=id`, the id only, never content). The browser or Android back gesture closes it, a reload keeps it open, and the link works on another device.
- **Black and white only;** no new animation.

## What was tested, and how

| Check | How | Real device? |
|---|---|---|
| Manifest, icons (real PNG sizes; every decoded pixel `#000000` or `#FFFFFF`; maskable safe zone), Apple meta tags | Unit test | n/a |
| Service worker caching rules, `/api` bypass, offline fallback, cache cleanup, update consent | Unit test (Node `vm` with a Cache Storage fake), plus the real worker in Chromium (e2e) | Chromium only |
| Registration under the production CSP and Trusted Types, cache contents, no browser storage | e2e, desktop Chromium | No |
| Offline banner, offline page, recovery | e2e (`setOffline`) | No |
| Two devices: rename, new messages, stale rename, delete, stale memory correction, revocation | e2e, two browser contexts (desktop, plus Chromium emulating a Pixel 7) | No |
| Phone layouts (overflow, 44px targets, 16px inputs, accessible names, black and white only, bottom bar, back gesture) | e2e, **emulated** Pixel 7 (Chromium) and **iPhone 13 size and user agent in Chromium** | **No** |

**Not tested:**

- **Real iPhone Safari (WebKit is not installed here).** That includes:
  - its home-screen install;
  - its separate storage;
  - keyboard behaviour (Safari ignores `interactive-widget`);
  - safe areas on a real notch.
- **Real Android hardware.**
- **Hosted HTTPS.** Every test ran on loopback HTTP, where service workers are allowed.

A real-device pass on iPhone Safari and Android Chrome is required before EVIE is relied on.

## Deployment notes (not executed)

- **`sw.js` caching.** It must be served from the origin root with revalidation:
  - the Node server sends `Cache-Control: no-cache` (tested);
  - on Cloudflare Workers Static Assets, the default caching of `sw.js` and its headers is **unverified**.
- **Asset check.** The production asset check scans `sw.js` and `offline.html` like every other file.
- **Production prerequisites.** The service worker changes none of them: encryption at rest, backup and restore, deletion recovery and D1 verification are still unresolved. **EVIE is not production-ready.**
