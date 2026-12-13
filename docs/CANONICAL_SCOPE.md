# EVIE canonical scope: 14 phases, 25 principles, R1 to R13

The owner's authoritative baseline (restored 2026-12-11), mapped to the implementation phases F0 to F12 in
[MAIN_PLAN.md](MAIN_PLAN.md). The three lists are kept separately traceable; nothing here replaces or merges them.

**Status values:**

- **COMPLETE:** implemented, with test evidence. Local and synthetic data only: nothing is deployed or production-ready anywhere in this document.
- **PARTIAL:** some approved requirements remain.
- **NOT STARTED.**
- **BLOCKED:** needs an owner decision, an external account, a device, an asset or an approval gate.
- **UNVERIFIED:** exists, but never run where it matters.

Evidence names the document and its tests.

## 1. The 14 original phases

| # | Phase | Implemented in | Status | Evidence, and what remains |
|---|---|---|---|---|
| 1 | Architecture | F0, F1 | COMPLETE locally; **UNVERIFIED** on a cloud host | ARCHITECTURE.md; runtime-agnostic core, Node and Workers entries. The Workers/D1 path has never run on Cloudflare (gate H). |
| 2 | Identity | F3 | COMPLETE | IDENTITY.md; identity 2.0.0, constitution 2.0.0 with 18 principles (`assistant-api.test.ts`). The logo is R11. |
| 3 | AI connection | AI provider layer | PARTIAL; **BLOCKED** (G-AI); **UNVERIFIED** | AI_PROVIDER.md; interface, registry, Gemini adapter, limits, traces. Off by default and never called against a real provider. |
| 4 | Conversations | F4 | PARTIAL | CONVERSATIONS.md; stored, synced, searchable. Streaming: BLOCKED (G-AI). Attachments: NOT STARTED (images need an owner decision). |
| 5 | Memory | F5 | COMPLETE | MEMORY.md; provenance, corrections, exclusion, deletion journal, export. |
| 6 | Personal knowledge | F6 | PARTIAL | LIBRARY.md, LIFE.md; life graph, library with text, Markdown, PDF and Word, **PNG and JPEG images and scanned PDF pages by local OCR** (`f6-ocr.test.ts`; originals kept encrypted, images not displayed: no approved display treatment). Files over 768 KB: need object storage (not designed). Semantic search: **BLOCKED** (D7 deferred; needs an approved local model); search is keyword and says so. |
| 7 | Reasoning | F3, R5 | PARTIAL; **BLOCKED** (G-AI) | EVIDENCE.md, REASONING.md; labelling, contradictions, sources per reply, retrieval at least 0.8 on every recall path. Real-model behaviour: G-AI. |
| 8 | Digital operations | F9 | PARTIAL | OPERATOR.md; proposal, approval and execution with local synthetic executors. Real-world execution: BLOCKED (not authorised). |
| 9 | Proactive systems | F8 (R6) | PARTIAL | NOTIFICATIONS.md ("Proactive"), BRIEFING.md: in-app notifications, the Today briefing, **R6 proactive rules** (goal dates, overdue goals, dated tasks and events, review reminders, approvals, source availability) from recorded data, **owner reminders** (own text and dates, versioned), **browser notifications while EVIE is open** and opt-in **scheduled source checks**, exactly once, on request and on an in-process timer (`r6-proactive.test.ts`, `r6-reminders.test.ts`, `workflow-reminders.spec.ts`). Push and Android BLOCKED (push service, native app). |
| 10 | Personal data integrations | F8 (R7) | PARTIAL; **BLOCKED** | INTEGRATIONS.md, GMAIL.md; connector framework, health, revocation, access history, Gmail adapter prepared. No real account connected (owner decisions in GMAIL.md section 5). |
| 11 | Cross-platform access | F7 (R8) | PARTIAL; **UNVERIFIED** | ANDROID.md; installable PWA (Chromium-tested only); Android shell source never compiled (SDK licence); native app BLOCKED (native authentication design). |
| 12 | Security | F2, encryption ("F10") | COMPLETE locally; production key storage **BLOCKED** (decision 2) | SECURITY.md, ENCRYPTION.md, PERMISSIONS.md. An independent security review is part of R12. |
| 13 | Free-tier optimisation | R4 cost status, AI limits | PARTIAL; **UNVERIFIED** | CONTINUITY.md (cost and continuity status), AI_PROVIDER.md (daily limits, no billing). The fit within a real free tier needs a host (gate H). |
| 14 | Testing and deployment | F12 (R12, R13) | NOT STARTED; **BLOCKED** | Local suites exist (unit, integration, Chromium browser tests). Final integration testing, release and deployment need gates H and G-AI, decision 2 and owner authorisation. |

## 2. The 25 EVIE principles

| # | Principle | Status | Evidence, and what remains |
|---|---|---|---|
| 1 | Real and digital life understanding | PARTIAL | Life graph, memory and library (COMPLETE); real digital sources BLOCKED (R7). |
| 2 | Chronological timeline with provenance and corrections | COMPLETE | LIFE.md timeline: versions, sources, corrections, outdated and disputed states. |
| 3 | Intelligent notification management | PARTIAL | In-app notifications with priorities, reasons, quiet hours, per-category and per-rule preferences, duplicate suppression and exactly-once proactive rules (NOTIFICATIONS.md). Delivery outside the app: browser not built, push and Android BLOCKED. |
| 4 | Granular permissions per connected service | COMPLETE (framework) | One grant per capability per scope (`integration.<provider>.<scope>`); tested with local adapters. Real services: R7. |
| 5 | Time and routine intelligence | PARTIAL | Routines as memories, time zones, the Today briefing, opt-in reminders for dated tasks, goal dates and reviews, and the owner's own reminders (any zone, daylight-saving aware), checked on an in-process timer (R6). Nothing reaches the owner while EVIE is closed; checks only while the server runs. |
| 6 | Offline resilience | PARTIAL | PWA offline page; archive export readable without EVIE. Offline reading of private data BLOCKED (would reverse the no-device-cache decision). |
| 7 | Archive independence from app and hosting | COMPLETE | ARCHIVE.md, `scripts/read-evie-archive.mjs`, restore onto a new host (R4 drills). |
| 8 | Owner-controlled family legacy access | PARTIAL | R1 and R2 COMPLETE; R3 posthumous release deferred (D-F3). |
| 9 | Protection against malicious instructions, memory poisoning and unauthorised actions | COMPLETE locally; **UNVERIFIED** with a real model | Instruction guard and screening, quarantine, candidates never auto-confirmed, permissions and approvals (PERMISSIONS.md, R5 and F6 tests). |
| 10 | Sustainable free-first operating model | PARTIAL; **UNVERIFIED** | ₹0 design, no billing, cost status; no host yet (gate H). |
| 11 | Facts, evidence, assumptions and uncertainty distinguished | COMPLETE (provider-independent) | EVIDENCE.md, evaluation harness; real-model adherence G-AI. |
| 12 | Memory correction, updating, exclusion and deletion | COMPLETE | MEMORY.md, deletion journal. |
| 13 | Historical personality and preference evolution | COMPLETE (local) | Life → Preferences over time (EVOLUTION.md; `p13-evolution.test.ts`): preference memories and preference and belief life records over time, with provenance, support labels, comparisons only when confirmed, corrections and contradictions shown, and nothing inferred. Limit: a memory correction cannot distinguish a change from a fix. |
| 14 | Personal knowledge management and learning | PARTIAL | Knowledge library (text, Markdown, PDF, Word, images and scans by local OCR); keyword search only (semantic: D7); learning from AI BLOCKED (G-AI). |
| 15 | Decision history and outcome learning | COMPLETE (provider-independent) | Decisions with outcomes and lessons (LIFE.md); related decisions in reasoning context (R5). |
| 16 | Daily, monthly and lifelong goal tracking | COMPLETE (local) | GOALS.md (`p16-goals.test.ts`): daily, monthly and lifelong horizons with enforced periods; daily, monthly and lifelong reviews built from recorded states and progress, time-zone aware; recorded reviews append-only, encrypted, journaled on erasure, archived. Reviews are opened by the owner: no reminders (background jobs not enabled). |
| 17 | Secure identity, authentication and account recovery | COMPLETE | F2: sessions, trusted devices, recovery codes, re-authentication. Passkeys deferred by decision. |
| 18 | Integration health monitoring | PARTIAL | Health separate from credentials, outages recorded and shown (R7), with notifications when a source becomes unreachable and when it is back, and opt-in scheduled credential-only checks with back-off (R6). Tested with local mock providers only: no real provider is connected. |
| 19 | Transparent activity history | COMPLETE | Hash-chained audit, per-provider access history, sources per reply. |
| 20 | Emergency recovery, migration and continuity | COMPLETE locally | CONTINUITY.md, runbooks and drills; a drill on a different hosting provider needs gate H. |
| 21 | Personal research assistant | BLOCKED (G-AI) | Library and conversation search exist; research needs a model. |
| 22 | Personal knowledge graph of people, places, events and experiences | COMPLETE (local) | Life entity types person, place, event, experience and others, with typed links and contradictions (LIFE.md). |
| 23 | Context-aware assistance | PARTIAL | Labelled context from memory, life, library and earlier conversations (R5), and the briefing; real assistance needs G-AI. |
| 24 | Family history explorer | COMPLETE | Family history view (FAMILY.md), read-only family accounts. |
| 25 | Multiple AI specialists through one interface | PARTIAL; real use **BLOCKED** (G-AI) | SPECIALISTS.md: four roles (general, research, planning, writing) of the one assistant, with a validated registry, declared context sources gated by existing permissions, no ability to act, routing and availability states, provenance per reply, and a web Role selector. Tested with scripted stand-ins only (`p25-specialists.test.ts`); no role has answered through a real provider. |

## 3. The R1 to R13 tracker

| R | Workstream | Main Plan phase | Status | Evidence, and what remains |
|---|---|---|---|---|
| R1 | Family Accounts & Access | F10 Family legacy | COMPLETE | FAMILY.md (D-F1, D-F2, D-F4, D-F5). |
| R2 | Family History & Sources | F10 | COMPLETE | FAMILY.md history view. |
| R3 | Posthumous Family Legacy | F10 | BLOCKED (deferred, D-F3) | Nothing built by design. |
| R4 | Reliability & Continuity | F11 | PARTIAL | CONTINUITY.md complete locally; a different-host drill (gate H) and a real AI swap (G-AI) remain. |
| R5 | AI Intelligence & Reasoning | F3, F4, F6 | PARTIAL | REASONING.md; real-model behaviour, streaming and personal data to a provider: G-AI. |
| R6 | Proactive Intelligence & Notifications | F8 | PARTIAL | Built and tested locally: proactive rules from recorded data, owner reminders (edit, complete, cancel, history; in the encrypted archive; erasure for good under the deletion journal, re-applied on restore), background notification checks that never extend a session, exactly-once ledgers, catch-up and in-process timer (long runs, restarts, failures, hung ticks, time-zone and quiet-hour boundaries tested with controlled clocks), explanations, per-rule preferences, history, opt-in scheduled source checks (mock providers), browser notifications while EVIE is open (verified in headless Chromium). BLOCKED: Web Push and Android (push service, native app). Unverified: OS display, other browsers and phones; the timer on a long-running deployment. |
| R7 | Real Integrations | F8 | PARTIAL; **BLOCKED** | Foundation and Gmail preparation; no real connection (GMAIL.md section 5). |
| R8 | Android App | F7 | PARTIAL; **UNVERIFIED** | Shell source only (SDK licence); native app BLOCKED; real devices BLOCKED. |
| R9 | 3D Avatar & Expressions | F7 | BLOCKED | The approved avatar asset has not been supplied (D9); it must be preserved exactly (DESIGN.md). |
| R10 | Voice & Lip-Sync | F7 | BLOCKED | Microphone and voice decisions; lip-sync also depends on R9. |
| R11 | EVIE Logo & Visual Identity | F3, F7 | PARTIAL | The monochrome design system is COMPLETE and enforced by tests (DESIGN.md). The approved logo is BLOCKED (D9; `icon.svg` is a placeholder). |
| R12 | Final Integration & Testing | F12 | NOT STARTED; **BLOCKED** | Needs owner authorisation, real devices and gates H and G-AI. |
| R13 | Release & Deployment | F12 | NOT STARTED; **BLOCKED** | Gates H and G-AI, decision 2, owner authorisation. |

## 4. Gaps this mapping exposes

These are approved by the principles but were not tracked as open in MAIN_PLAN.md. Each is listed, not designed. (Principle 13 was listed here and is now built; EVOLUTION.md.)

- **Principle 25:** the provider-independent part is built (SPECIALISTS.md); real use needs G-AI.
