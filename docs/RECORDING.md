# Recording: boundary and requirements (F8)

**Recording is not implemented and stays disabled.** EVIE has no audio, video or screen capture: no active recording, no background recording, and no automatic capture of any kind. **Covert recording will never be implemented.**

How it is kept off today:

- The `recording` emergency switch is **off and unavailable**. The database refuses to turn it on (`CHECK` and `switch_protected` triggers), and the API answers `409 capability_unavailable`. Tested in `apps/api/test/f27-security-controls.test.ts`.
- The web server's `Permissions-Policy` denies the microphone and camera to the page. The F2.2 browser tests check that a page script cannot open the microphone.
- No code requests microphone, camera or screen access, and no route accepts audio or video.

This document records what any future recording capability must satisfy **before** it is built. None of it is approved; building it needs the owner's explicit decision.

## Consent

1. **Explicit, informed, per use.**
   - Recording starts only by a deliberate action of the owner, at that moment, for that session.
   - Never by default, by schedule, by wake word, or because a conversation, a document, an integration or a model reply asked for it.
   - A permission grant alone is not consent to record.
2. **Other people's consent.** Recording other people (calls, meetings, rooms) is governed by the law where they are. Many places require the consent of everyone recorded. Before any recording that can capture another person, EVIE must:
   - tell the owner;
   - require confirmation that everyone recorded has been informed and has consented where the law requires it;
   - refuse where it cannot.
3. **Revocable at any moment.** Stopping is always one action away and immediate. Revoking consent stops any recording in progress and prevents new ones.
4. **No inference of consent** from silence, earlier sessions or settings.

## Visibility: never covert

- A **persistent, unmistakable indicator** is shown for the whole time anything is captured (in black and white, like the rest of the UI). It cannot be hidden, minimised away or styled out.
- **Nothing is captured in the background,** with the screen locked, or after the app is closed.
- **The platform's own indicators must never be suppressed** or worked around, for example the browser tab indicator, the Android microphone indicator or the iOS orange dot.
- Every start and stop is in the audit chain. The owner can see every recording session: when, how long, and what happened to it.

## Platform permissions

- **Use the platform's permission prompts as designed.** Browser `getUserMedia`, Android `RECORD_AUDIO` (with a foreground service and its notification for anything longer than the visible screen), iOS microphone usage strings.
- **Ask in context,** when the owner starts a recording, never at install or sign-in.
- **Respect refusal.** A refused permission means no recording and no repeated prompting.
- **PWA limits.** An installed PWA cannot record in the background on iOS or reliably on Android (ANDROID.md). Any design that needs background capture is out of scope for the web app.
- **Server headers.** The `Permissions-Policy` must keep denying the microphone and camera to every page except a dedicated, reviewed recording view, if one is ever approved.

## Security

- **The recording switch must become available only through a reviewed migration,** and stay under the F2.7 emergency controls and `EMERGENCY_DISABLE`.
- **Starting a recording** needs the owner's session and a fresh password, like other sensitive operations. Device trust never substitutes for it.
- **Recordings and transcripts are untrusted content.** They are screened like imported data (INTEGRATIONS.md) and can never grant, approve or execute anything.
- **Storage:**
  - Raw audio is personal data of the highest sensitivity. It needs encryption at rest with the key decisions in ENCRYPTION.md resolved first, and is never stored in plain form.
  - Raw audio is kept no longer than needed.
- **No external processing without separate approval.** Transcription or analysis by any external service (including any AI provider) would send recordings off the server. That needs its own explicit owner approval and a privacy review of the provider's terms. Gemini is disabled.
- **Audit:** starts, stops, transcriptions, exports and deletions are recorded, without content.

## Privacy

- **Data minimisation.** Prefer not recording. Prefer transcribing on the device and discarding the audio, and keep only what the owner chooses.
- **Owner rights.** Review, export, exclusion from recall and erasure apply as for memories (MEMORY.md), with the same honesty about what erasure does not cover (backups, database pages).
- **No automatic memories.** A transcript never becomes a memory or a life record by itself: at most a candidate the owner confirms, as for imported data.
- **No recording of special categories by default,** such as health, intimate or legal conversations, unless the owner explicitly chooses it for that session.
- **No sharing.** A recording is never shared, sent or uploaded without a separate, explicit owner action each time.

## Before any implementation

- [ ] Owner approval of the feature, its scope and its legal review for the owner's jurisdiction.
- [ ] Encryption-at-rest decisions (ENCRYPTION.md).
- [ ] A reviewed migration that makes `recording` available (still off by default).
- [ ] The visible indicator, the consent flow and the stop control, tested on real devices.
- [ ] Platform permission handling on Android and iOS, tested on real devices.
- [ ] Tests that no capture happens without the indicator, after stop, in the background or after revocation.
