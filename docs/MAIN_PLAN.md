# EVIE Main Plan: phase status

The approved consolidated roadmap (F0 to F12) and where each phase stands. "Built" means implemented and tested **locally** (Node, SQLite, Chromium) with **synthetic data**. Nothing is deployed, no real personal data is stored, and nothing here is production-ready. Encryption was run as "F10" by the owner's choice, so the plan's F10 (Family legacy) and F11 (Reliability and continuity, "R4") follow it.

| Phase | Status | Open items (blocked or deferred) |
| --- | --- | --- |
| **F0 Foundation** | Built | |
| **F1 Infrastructure feasibility** | Built locally | The real-cloud checks are **gate H**. |
| **F2 Security and owner control** (F2.0 to F2.8) | Built | |
| **F3 Identity and intelligence** | Built (identity, evidence labelling, evaluation suite with a fake provider) | **Gate G-AI** (D0/D1): no live AI until a provider and privacy decision. The approved logo (D9) has not been supplied. |
| **F4 Permanent conversation and sync** | Built (stored conversations, sequence sync, idempotent retries) | **Gate H** (host choice and cloud feasibility test) before real data. |
| **F5 Lifetime memory vault and data rights** | Built (provenance, corrections, export, deletion journal, encrypted backup and restore) | |
| **F6 Ingestion, learning and knowledge** | Life graph, timeline, goals and decisions built | Document ingestion needs real integrations. |
| **F7 Android, PWA and UX** | PWA built | No native Android shell, voice or avatar. No offline reading (by design). Not tested on real devices. |
| **F8 Integrations, notifications and recording** | Framework with **local mock providers** and in-app notifications | No real integrations or accounts. No recording. Native notification access needs F7's native shell. |
| **F9 Digital operator** | Built (local synthetic executors only) | |
| **"F10" Encryption at rest** (owner-run) | Built, including the synthetic commitment and plaintext purge | **Production key storage** (decision 2) is undecided, so real data must wait. |
| **F10 Family legacy** | Built: sharing classification, read-only family accounts, family history view (D-F1, D-F2, D-F4, D-F5) | **Posthumous release deferred** by the owner (D-F3). |
| **F11 Reliability and continuity (R4)** | **Built:** archive format and export, restore onto a new host from export or backup alone, provider-swap drill, recorded drills, cost and continuity status, emergency runbook ([CONTINUITY.md](CONTINUITY.md)) | A drill on a **different hosting provider** (gate H) and a swap to a **real** different AI provider (gate G-AI) cannot be done yet. |
| **F12 Final testing and release** | **Not started** | Independent security review, real-device matrix, production deployment: each needs owner authorisation, and deployment needs gates H and G-AI and decision 2. |

## Gates and decisions still open

- **G-AI (D0/D1):** the AI provider and privacy decision. Live AI stays off.
- **H (D13/D14):** hosting choice and a cloud feasibility test, including PBKDF2 cost and D1 batch behaviour on the chosen host.
- **Decision 2:** production key storage for encryption at rest.
- **D9:** the approved logo; `apps/web/public/icon.svg` is a placeholder.
- **D-F3:** posthumous release (deferred).
