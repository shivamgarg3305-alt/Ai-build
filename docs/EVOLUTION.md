# Preferences and beliefs over time (Principle 13)

**Life → Preferences over time** (`GET /evolution`, owner only, `no-store`) shows how the owner's **recorded** preferences and beliefs changed. It is **read-only**: it reads existing records and creates, changes or infers nothing. Synthetic data only; no AI provider.

## What it reads

- **Memories** in the category `preference`: live, outdated, disputed and unconfirmed candidates. Rejected and deleted memories are never shown.
- **Life records** of type `preference` and `belief`: active, outdated and disputed. Deleted records are never shown.
- **Erased versions are never shown.** Facts, decisions and other records are not part of this view.

## What it shows

| Rule | How |
|---|---|
| Chronology | Records ordered by their earliest time. Each record's versions are oldest first, by when the value was true (when recorded), then when it was recorded. |
| Provenance | Every version keeps its own value, effective time, recording time, evidence kind and confidence, source, change type and reason. |
| Support named | Each value is labelled *confirmed by you*, *documented*, *observed*, *AI interpretation (not confirmed)* or *assumption (not confirmed)*. Unconfirmed memory candidates are flagged and point to Memory. |
| Earlier and current side by side | **Only when both values are confirmed, documented or observed.** Otherwise the record says why not (for example, "the earlier value is only ai interpretation"). |
| Corrections vs changes | A memory correction is shown as "the record was corrected" ("this may be a change of preference or the fix of an earlier mistake; EVIE does not decide which"). A life record separates corrections (`correctedBy`) from changes that happened (`evolved`, `state`), using the life graph's own states. |
| Contradictions | Live memories about the same subject and attribute that disagree are listed on **both** sides and never resolved. Disputed life records say so. |
| No inference | No trait, label, diagnosis, profile or summary. Only fixed explanations appear. A record with one version says "One record only: it says what was recorded, not a lasting pattern." |
| Existing controls | Correction, exclusion, confirmation, rejection and deletion stay on the Memory and Life records. Excluded records are shown and flagged ("not used by EVIE"), because this is the owner's own view. Deletion removes them from the view. |

## Limits

- A **memory** correction cannot tell a change of preference from the fix of a mistake: the memory model records only "corrected" with a reason. Life records can record `evolved` changes with their own time.
- At most 200 memories and 200 life records are read (`limited` says when more exist).
- "Personality" is never inferred. Only what the owner, a document or an observation recorded as a preference or belief appears.
- Tested with synthetic records: `apps/api/test/p13-evolution.test.ts`, `apps/web/src/components/p13-evolution.test.tsx`.
