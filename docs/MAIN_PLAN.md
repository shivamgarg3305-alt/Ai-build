# EVIE Main Plan: phase status

The approved consolidated roadmap (F0 to F12) and where each phase stands. "Built" means implemented and tested **locally** (Node, SQLite, Chromium) with **synthetic data**. Nothing is deployed, no real personal data is stored, and nothing here is production-ready. Encryption was run as "F10" by the owner's choice, so the plan's F10 (Family legacy) and F11 (Reliability and continuity, "R4") follow it.

| Phase | Status | Open items (blocked or deferred) |
| --- | --- | --- |
| **F0 Foundation** | Built | |
| **F1 Infrastructure feasibility** | Built locally | The real-cloud checks are **gate H**. |
| **F2 Security and owner control** (F2.0 to F2.8) | Built | |
| **F3 Identity and intelligence** | Built (identity, evidence labelling, evaluation suite with a fake provider) | **Gate G-AI** (D0/D1): no live AI until a provider and privacy decision. The approved logo (D9) has not been supplied. |
| **F4 Permanent conversation and sync** | Built (stored conversations, sequence sync, idempotent retries; search and context from earlier conversations added in R5) | **Streaming** not built (needs a provider, gate G-AI). **Gate H** (host choice and cloud feasibility test) before real data. |
| **F5 Lifetime memory vault and data rights** | Built (provenance, corrections, export, deletion journal, encrypted backup and restore) | |
| **F6 Ingestion, learning and knowledge** | **Built:** life graph, timeline, goals and decisions; the **knowledge library** (notes, text/Markdown, **PDF and Word `.docx`**, and **PNG/JPEG images and scanned PDF pages read by local OCR**, with the original file kept encrypted and text extracted in a sandboxed worker, a source for every part, search, permission-gated labelled excerpts, proposals as unconfirmed candidates; [LIBRARY.md](LIBRARY.md)); retrieval precision 0.888 on 50 labelled questions for memories and life records, 0.897 for library excerpts (R5) | Files at most 768 KB; OCR English only; tested with synthetic files only; images stored but not displayed (no approved display treatment). Documents from real integrations need F8's connectors. Semantic search deferred (D7). |
| **F7 Android, PWA and UX** | PWA built; **Android shell source** (Trusted Web Activity over the same PWA and session; no permissions; [ANDROID.md](ANDROID.md)) | The shell is **not yet compiled or run on any device**: the Android SDK licence must be accepted by the owner. No voice, wake phrase, expressions or lip-sync. No 3D avatar: the **approved** avatar (DESIGN.md, to be preserved exactly) has not been supplied (D9). No offline reading (by design). Not tested on real devices. |
| **F8 Integrations, notifications and recording** | Framework with **local mock providers** and in-app notifications; **R7 connector foundation** (scope record-kind declarations, provider health and unavailability separate from credential state, revocation effective mid-request, access history; local test adapters only, [INTEGRATIONS.md](INTEGRATIONS.md)); the **daily briefing** (Today page: stored items with sources and times, unavailable sources named; [BRIEFING.md](BRIEFING.md)) | No real integrations or accounts. No recording. Native notification access needs F7's native shell. The briefing is not pushed or scheduled (no background jobs). |
| **F9 Digital operator** | Built (local synthetic executors only) | |
| **"F10" Encryption at rest** (owner-run) | Built, including the synthetic commitment and plaintext purge | **Production key storage** (decision 2) is undecided, so real data must wait. |
| **F10 Family legacy** | Built: sharing classification, read-only family accounts, family history view (D-F1, D-F2, D-F4, D-F5) | **Posthumous release deferred** by the owner (D-F3). |
| **F11 Reliability and continuity (R4)** | **Built:** archive format and export, restore onto a new host from export or backup alone, provider-swap drill, recorded drills, cost and continuity status, emergency runbook ([CONTINUITY.md](CONTINUITY.md)) | A drill on a **different hosting provider** (gate H) and a swap to a **real** different AI provider (gate G-AI) cannot be done yet. |
| **R5 AI intelligence and reasoning** | **Built (provider-independent):** labelled history, corrections, outdated/disputed and related-decision context; earlier conversations as labelled evidence; conversation search; sources per reply; retrieval evaluation on every recall path (memories and life 0.888, library 0.897, earlier conversations 1.0; each at least 0.8); 7 reasoning scenarios ([REASONING.md](REASONING.md)) | **Gate G-AI:** real-model behaviour, streaming, and sending any personal record to a provider. Embeddings deferred (D7). |
| **F12 Final testing and release** | **Not started; not next.** Approved development work remains (below). | Independent security review, real-device matrix, production deployment: each needs owner authorisation, and deployment needs gates H and G-AI and decision 2. |

## Gates and decisions still open

- **G-AI (D0/D1):** the AI provider and privacy decision. Live AI stays off.
- **H (D13/D14):** hosting choice and a cloud feasibility test, including PBKDF2 cost and D1 batch behaviour on the chosen host.
- **Decision 2:** production key storage for encryption at rest.
- **D9:** the approved visual identity assets: the logo (`apps/web/public/icon.svg` is a placeholder) and the approved 3D avatar, and, if the avatar is not purely black and white, how it may be shown (DESIGN.md).
- **D-F3:** posthumous release (deferred).

## Approved work still open before F12

- **F4:** streaming (gate G-AI); attachments in conversations (not started; showing uploaded images needs an owner decision, DESIGN.md).
- **F6:** showing images in the app (needs an owner decision on display, DESIGN.md); files larger than 768 KB (need object storage, not designed); semantic search (deferred, D7; needs an approved local embedding model).
- **F7:** building and device-testing the Android shell (owner must accept the Android SDK licence; full verification also needs an origin and signing key), a native client for capabilities the web cannot provide (needs the native authentication design approved first), voice and the wake phrase (the microphone policy change must be approved), the **approved 3D avatar with expressions and lip-sync** (needs the D9 assets; lip-sync also needs voice), real-device testing, and offline reading (would reverse the decision that no private data is cached on a device).
- **F8:**
  - real integrations: OAuth connectors and encrypted credential storage, and a connected real provider (the provider-independent health, revoke and access-history foundation exists but is tested only with local adapters). **Gmail** is the first: a read-only, headers-only adapter is prepared and tested with synthetic responses only; it is not registered or connected. Google's requirements were verified against official documentation (2026-12-11: `gmail.metadata` is restricted, `q` is refused under it, Testing-mode refresh tokens last 7 days). The recommended design (option A, the existing data key, with three required additions) awaits the owner's decisions ([GMAIL.md](GMAIL.md));
  - Android notification and call-log access (native);
  - recording (switch, indicator, consent rules);
  - delivery when EVIE is closed: Web Push (needs an external push service) and Android notifications (native app). Built (R6, NOTIFICATIONS.md): in-app proactive notifications, owner reminders (archived; erasable for good, journaled), browser notifications while EVIE is open (verified in headless Chromium only; their checks never extend a session), opt-in scheduled source checks, and an in-process scheduler (tested with controlled clocks; not verified on a long-running deployment).
- **F9:** real-world execution (only local synthetic executors exist; not authorised).
- **Deferred by decision:** passkeys.
- **F10:** posthumous release (D-F3, deferred).

## Implemented but not verified where it matters

These exist in code and pass local tests, but have never run in the environment they are for:

- **Gemini provider:** tested only against local stand-ins, never against Google (gate G-AI).
- **Cloudflare Workers and D1 adapter:** never run on Cloudflare (gate H).
- **Android shell:** source only, never compiled or installed (Android SDK licence).
- **PWA and layouts:** browser tests run in Chromium only (phone sizes emulated in Chromium); no Firefox, Safari or real-device runs.
- **Encrypted backup, restore and commitment:** executed on synthetic data only; production key storage is undecided (decision 2).

## Canonical scope

The owner's authoritative baseline (the 14 original phases, the 25 EVIE principles and the R1 to R13 tracker) is
recorded and mapped to these phases, with evidence and status, in [CANONICAL_SCOPE.md](CANONICAL_SCOPE.md). It also lists
three approved items that were not tracked here before: a view of personality and preference evolution (principle 13,
**built**: Life → Preferences over time, [EVOLUTION.md](EVOLUTION.md)), daily and monthly goal tracking with periodic review (principle 16, **built**: [GOALS.md](GOALS.md)), and multiple AI specialists through one interface (principle 25, **architecture built**, real use blocked on G-AI: [SPECIALISTS.md](SPECIALISTS.md)).
