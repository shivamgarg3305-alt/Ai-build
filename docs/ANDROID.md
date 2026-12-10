# Android: recommended path and integration boundary (F7)

**Stage 2 shell source exists in `apps/android`; it has not been compiled or run on a device** (see "Android shell status" below). F7 makes the web app a good installed app on Android (docs/CROSS_DEVICE.md). This document records how a future Android app should relate to EVIE, so that it never becomes a second, divergent system.

## Principles

- **One owner, one source of truth.** Any Android client uses:
  - the same single owner identity;
  - the same `/api/v1`;
  - the same server-held conversation history, memory vault and life graph.

  There is no second account system, no separate store and no sync service.
- **No duplicate app.** A native app must not re-implement what the web app already does. It adds only what the web platform cannot provide, and only once that is needed and authorised.
- **No weaker security.** The server's rules stay the server's rules:
  - owner-only access;
  - re-authentication for sensitive actions;
  - audit;
  - permissions and emergency switches.
- **No overclaiming.** A PWA cannot do everything a native Android app can (see the limits below).

## Recommendation

### Stage 1: now. The installed PWA.

Chrome on Android installs EVIE from the manifest: standalone, with its icon and its own window. This gives:

- the same code;
- the same strict CSP and HttpOnly cookie session;
- updates the owner approves.

**Nothing else is needed for daily use.**

### Stage 2: if a Play Store listing is wanted. A Trusted Web Activity (TWA).

A TWA is a thin Android shell, for example generated with Bubblewrap, that opens the same PWA full-screen in Chrome:

- It reuses the web app, its cookies and its security model unchanged.
- It needs a Digital Asset Links file at `/.well-known/assetlinks.json` on the production origin. That file binds the app's signing key to the origin. It can only be created once a real origin and signing key exist, and **neither is approved**.
- It adds no capability beyond the PWA: notifications, for example, still go through web push.
- **Source written, not built** (see below). A Play listing needs a Play developer account (a paid service) and a hosted origin, and neither is authorised; the shell can be side-loaded without them.

### Stage 3: only for capabilities the web cannot provide. A native client on the same API.

Examples of capabilities that might justify it:

- reliable background work;
- deep OS integration (share targets beyond the web's, widgets, Assistant-style intents);
- on-device secure storage with hardware-backed keys.

The recommended stack is Kotlin and Jetpack Compose, calling `/api/v1` with the shared request and response shapes (`packages/shared` defines them; a native client would mirror them, generated from or tested against the same schemas).

**The authentication boundary must be designed first. It does not exist yet.** The web model relies on:

- an HttpOnly `__Host-` cookie, which is browser-only;
- CSRF defence by exact `Origin` plus `X-PAPPU-Request`, which is meaningful only in browsers.

A native app cannot reuse these as they are, and they **must not be loosened** to make it fit. A separate native device-authentication design would need:

- device registration bound to the owner;
- a per-device secret kept in the Android Keystore;
- short-lived access tokens with rotation and revocation listed under Settings → Devices;
- the same re-authentication for sensitive actions;
- its own throttling and audit.

That is a security design task for a future phase, with the owner's approval. Until it exists, the browser is the only supported client.

## What a PWA on Android can and cannot do

| Capability | Installed PWA (Chrome, Android) | Native app |
|---|---|---|
| Home-screen icon, standalone window | Yes | Yes |
| Same account, conversations, memories, life records | Yes (same server) | Yes, through `/api/v1`, after native auth exists |
| Works with no connection | No, by design: nothing private is cached on the device | Possible only with encrypted local storage, which is not designed |
| Background sync, queued sends | No (EVIE does not use them) | Possible (WorkManager) |
| Push notifications | Possible through Web Push, but it needs a push service and server keys, an external integration that is **not authorised** | Firebase Cloud Messaging, also external and also **not authorised** |
| Share target, widgets, intents, Assistant integration | Share target is limited; the rest is not available | Yes |
| Hardware-backed key storage | No | Yes (Keystore) |
| Microphone and recording | Disabled by EVIE's Permissions-Policy; recording is not authorised | Not authorised |

## Integration boundary

| Concern | Rule |
|---|---|
| **Identity** | The single owner bound by `owner_binding`. A second user is never created. |
| **API** | `/api/v1` only. A native client gets no private or internal endpoints. |
| **Data** | The server holds everything. A device holds at most what the owner explicitly allows, encrypted, and that is not designed yet. |
| **Sync** | The F4 sequence and delta protocol for conversations (`/assistant/conversations/:id/messages?after=`) and the F7 `expectedVersion` and `expectedTitle` checks for writes. A native client must send them, so it never overwrites newer data. |
| **Sessions** | Every native device appears in Settings → Devices and can be revoked from any other device. |
| **Autonomy** | None. A native app takes no action on its own, as with the web app (F2.6). |

## Android shell status (F7)

`apps/android` holds the Stage 2 shell: a Trusted Web Activity built on Google's `androidbrowserhelper` `LauncherActivity`, with no Kotlin or Java of its own.

| Requirement | How the shell meets it |
|---|---|
| Shared account and archive | Chrome opens the same web app on the same origin, so the same owner, `/api/v1` and server-held data are used. The app stores nothing. |
| Owner authentication and sessions | Unchanged: the HttpOnly `__Host-` cookie session, exact-Origin CSRF check, re-authentication and Settings → Devices all work as in Chrome. No token or credential exists in the app. |
| Backend connection | `evie.origin` in `apps/android/gradle.properties`. Development default `http://localhost:8787` (with `adb reverse tcp:8787 tcp:8787`); any other host must be https, and a release build refuses anything but https. |
| Monochrome interface | Status bar, navigation bar and splash are `#FFFFFF`, matching `manifest.webmanifest`; the UI is the web app's. |
| Lifecycle | Chrome owns the page lifecycle; the launcher is `singleTask`, so reopening returns to the same window. No background work. |
| Permissions | None requested. RECORD_AUDIO, CAMERA, POST_NOTIFICATIONS, READ_CALL_LOG, READ_CONTACTS and location are removed explicitly in case a library merges them in. No backup or device transfer. |
| No weaker security | No WebView fallback (a WebView would not share Chrome's cookie jar or security model); without a TWA-capable browser a Custom Tab opens instead. |

`scripts/check-android.test.mjs` checks these properties in the source (part of `npm run test:scripts`). It does not build an APK.

### Not yet done

- **Compile and device test.** Building needs the Android SDK (platform 35, build-tools 35.0.0), whose licence the owner must accept. Not done in this environment, and there is no emulator support here. Once accepted:

  ```bash
  cd apps/android && gradle assembleDebug
  ```

  Then `adb install app/build/outputs/apk/debug/app-debug.apk`, `adb reverse tcp:8787 tcp:8787`, and run the app against `npm run dev` (or a production build) on the computer.
- **Full-screen verification.** Without `/.well-known/assetlinks.json` on the origin, Chrome shows the shell as a Custom Tab with a URL bar. The file needs an approved origin and a signing key's SHA-256 fingerprint:

  ```json
  [{ "relation": ["delegate_permission/common.handle_all_urls"],
     "target": { "namespace": "android_app", "package_name": "app.evie.shell",
                 "sha256_cert_fingerprints": ["<signing key fingerprint>"] } }]
  ```

- **Launcher icon.** The placeholder `icon-192.png` is reused; the approved logo (D9) has not been supplied.
- **Voice and avatar.** No microphone access is authorised. No approved 3D avatar asset exists in the repository or its history, so no avatar, expressions or lip-sync are built; nothing is substituted (docs/DESIGN.md, D9).
- **Native client (Stage 3).** Still needs the native device-authentication design above, approved by the owner.
