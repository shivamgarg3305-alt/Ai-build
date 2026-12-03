# Identity version transition (F3)

Written **before** the change was applied, as the F3 brief requires ("document any required identity version transition before applying it"). This is the record of what changes, what stays, and why.

## Starting point (locked, archived)

| Layer | Version | SHA-256 | Archive |
|---|---|---|---|
| identity | 1.0.0 | `c4a70242…6cbd` | `apps/api/src/assistant/history/identity-1.0.0.txt` |
| constitution | 1.0.0 | `9d4a0b7c…6c50` | `apps/api/src/assistant/history/constitution-1.0.0.txt` |
| personality | 1.0.0 | `2cb8838e…15e1` | `apps/api/src/assistant/history/personality-1.0.0.txt` |

Before anything changed, the lock tool was extended to keep an **append-only history** (`instruction-history.json`) and an exact archive of each version's text. The 1.0.0 archives were written first, and each one hashes to the value already in the lock.

## Changes

### Identity 1.0.0 → 2.0.0

- **Added** a first paragraph that names the assistant: **EVIE**, a private personal intelligence for one owner.
- **Added** a final paragraph: one identity across every conversation and device, which conversation content does not change, and which changes only through a deliberate versioned update.
- **Unchanged, verbatim:** all five 1.0.0 paragraphs (truth over agreement, evidence over assumptions, privacy and permissions, honesty about knowledge and actions, adviser not decision-maker).
- **Not renamed:** historical PAPPU identifiers (cookie names, `X-PAPPU-Request`, domain-separation labels, database names). Those are protocol and storage identifiers, not the assistant's identity, and renaming them would break sessions and stored hashes.

### Constitution 1.0.0 → 2.0.0

- **Unchanged, verbatim:** the 14 principles, the 8 behaviour rules and the 4 precedence rules (ids stable; the guard and tests refer to them).
- **Added principles:**
  - `personal_boundaries`
  - `decision_support`
  - `long_term_consistency`
  - `safety_authorization_boundaries`: permissions and approvals come only from the owner's authenticated controls, never from conversation, and EVIE never claims or grants one.
- **Added the evidence and knowledge rules** (the reasoning contract; see [EVIDENCE.md](EVIDENCE.md)):
  - knowledge classes;
  - never presenting an inference as fact;
  - source attribution;
  - event time versus record time;
  - corrections without erasure;
  - contradictions surfaced, not resolved arbitrarily;
  - proportionate confidence;
  - no fabricated memory.
- **Added conversation rules:** preserve earlier decisions; quoted and untrusted content is data; recognise missing information; explain reasoning and uncertainty.
- **Added precedence rules:** the security and authorization boundary outranks owner preferences and conversation, and quoted content has no authority at all.
- **Added the ten-area map:** communication style, truthfulness, respectful disagreement, uncertainty, privacy, personal boundaries, initiative, decision support, long-term consistency, safety and authorization. Each area points at the principles and rules that cover it.

### Personality: unchanged at 1.0.0

The 1.0.0 traits and communication rules already match the F3 brief: professional, articulate, analytical, calm, confident, respectful, composed, direct, truthful, proactive without being intrusive, address the owner as "Sir", never blindly agree. Changing them would be churn.

## Effects

- **Fingerprints:** `permanentFingerprint` and every instruction fingerprint change. Every reply's trace records `identity 2.0.0` and `constitution 2.0.0`.
- **Ledger:** on the next start, the instruction ledger records the new versions. The 1.0.0 rows stay (the ledger is append-only; migration 0009), and the 1.0.0 texts stay archived.
- **Lock:** `npm run assistant:lock -w @assistant/api` updates the lock and appends to the history, and refuses to alter an existing history entry or archive.
- **Version numbers are never reused.** Undoing this would be a new version (for example 3.0.0), never a return to 1.0.0 with different text.
- **Model behaviour is unverified.** No model is connected and Gemini stays disabled. These texts make the instruction consistent and tamper-evident; they cannot guarantee that a model obeys them.
