# Life understanding: timeline and personal knowledge graph (F6)

EVIE's chronological, source-grounded understanding of its single owner's life: who and what matters, how things are related, what was true when, and what changed. It is built on the F5 memory vault, the F3 evidence model and the F2 security architecture.

There is **no AI in it**. Recording, linking and retrieval are deterministic and local. No provider is called, and Gemini stays disabled.

Code:

- `apps/api/src/life/graph.ts`: store, history, timeline, relationships, decisions, export
- `apps/api/src/life/recall.ts`: retrieval into conversations
- `apps/api/src/routes/v1/life.ts`
- `apps/web/src/pages/LifePage.tsx`
- Migration `0015_life_graph.sql`

Tests:

- `apps/api/test/f6-life-graph.test.ts`
- `apps/web/src/pages/f6-life.test.tsx`
- one browser test in `apps/web/e2e/security.spec.ts`

## What was reused

- **Evidence:** the F3 claim validator (`claimSchema`) validates every version and every relationship, and the F3 `attribution()` writes every evidence label. There is no second evidence system: an interpretation is at most `medium` and names its basis, an assumption is `low` with no source, and so on.
- **Store:** the F5 vault patterns:
  - append-only versions;
  - erasure with a tombstone;
  - each change is one atomic batch with its F2.5 audit entry, conditional on a per-write `last_claim` token, so a request that lost a race never reports someone else's change as its own;
  - the `normalise()` function for search.
- **Retrieval:** the F5 recall pipeline (`retrieveForMessage`), the same F2.6 permission, the same keyword tokeniser, and the F3 instruction guard.
- **UI:** the F5 page patterns and the F2.2 re-authentication flow (`useSensitiveAction`).

## Model

| Table | What it holds |
|---|---|
| `life_entities` | One row per record. **Types:** person, place, event, experience, project, goal, milestone, decision, preference, belief. **Columns:** stable id; owner; current title (for search); status (`active`, `outdated`, `disputed`, `deleted`); current version; retrieval exclusion. |
| `life_entity_versions` | **Append-only** snapshots, one per version: title, structured details, note, evidence, effective time and record time, and the kind of change. |
| `life_links` | Relationships between two records, or between a record and an F5 memory. Each carries a relation, evidence (with basis), note and status (`active`, `outdated`, `disputed`, `superseded`, `deleted`), plus `supersedes` for corrections. |

The database enforces the rules a second time. Its triggers:

- **Owner:** only the bound owner can have records or links.
- **Link ends:** both ends of a link must be the owner's live records.
- **Append-only:** versions never change except by erasure.
- **Tombstones:** rows are never removed, and a deleted record never changes again.
- **History:** a superseded link can only be erased.

### Relations

The stored relations are:

- `participated_in`, `happened_at`, `part_of`, `documents`, `influenced`, `changed`, `relates_to`;
- `before`. "After" is the reverse reading of `before` and is not stored separately.

Each relation is restricted to sensible types: `happened_at` must end at a place, `documents` must start from a memory, `participated_in` starts from a person, and so on. A link from a record to itself is refused. So is an exact duplicate of a current link.

## Time: when it happened versus when it was recorded

- **Effective time** is when something happened or became true. It has a precision:
  - `year`: `2019`
  - `month`: `2019-05`
  - `day`: `2019-05-04`
  - `instant`: a full ISO time
  - `approximate`: any of year, month or day, meaning "around"

  It can have an optional end. The value must match its precision, or the request is refused.
- **Record time** is when EVIE recorded it. It is always set by the server.
- **Unknown stays unknown.** The system never fills a date in.
  - An undated record is listed under **Date unknown**, never placed on a guessed date.
  - A memory whose time cannot be read as a date is counted, not placed.
- **Approximate stays approximate.** It is shown as "around 2004" and flagged on the timeline.

## Timeline

`GET /api/v1/life/timeline` lists every **state** of every life record, and every F5 memory whose event time is recorded, in the order things **happened**:

- **Sort key:** the earliest instant each time can mean (a year sorts at 1 January).
- **Ties:** for the same start, the wider period comes first. Then record time, then id.
- **Filters:**
  - by type (or `memory`);
  - by period (`from` and `to`, by overlap: a year matches a month inside it; a date-only `to` includes the whole day);
  - by keyword;
  - by status;
  - `memories=0` to hide memories.
- **Markers:** each item shows its evidence label, whether it is the current state or an earlier one, and whether its record was corrected.

## Historical understanding: what was true then, what is believed now, what changed

Every version records one kind of change:

| Change | Meaning |
|---|---|
| `created` | The record as first stated. |
| `evolved` | Life changed: a preference, belief, relationship or plan became different. This starts a new **state**; the earlier state stays true for its own time. |
| `progress`, `state`, `outcome` | Goal progress; a goal, milestone or decision state change; a decision's actual outcome and lessons. Each starts a new state. |
| `corrected` | The **record** was wrong, not the world. It replaces the record of the latest state and is listed as a correction of that state, so the history shows both what was recorded and what was fixed. |

The record detail answers three questions:

- **What is believed now:** the current state.
- **What was true then:** the list of states with their effective times, plus `?asOf=YYYY-MM-DD`. This returns the latest dated state on or before that date. It says so when that state's period may have begun after the date (month or year precision), and when some states have no known date and cannot be placed.
- **What changed and on what evidence:** each state carries its note and the F3 evidence label.

Nothing is silently replaced: every version remains inspectable (`versions`).

## Goals

Goals have:

- a horizon (required): `daily` (its day as the target date), `monthly` (its month), `lifelong` (no target date), or `short`, `medium` or `long` as before. Daily, monthly and lifelong goals and their reviews: [GOALS.md](GOALS.md);
- a state (`active`, `paused`, `completed`, `abandoned`; active by default);
- an optional target date and owner-reported progress (0 to 100);
- milestones: `milestone` records linked to the goal with `part_of`, with their own state (`pending`, `reached`, `dropped`);
- links to projects, decisions and memories.

Integrity rules, enforced by the server:

- **No invented progress.** Progress is never computed or estimated. Recording it needs a note and `owner_stated`, `source_documented` or `observed` evidence. An interpretation or assumption is refused.
- **No completion without evidence.** Completing a goal or reaching a milestone needs a note and owner or source evidence. This also applies when a goal is created as already completed.
- **Separate change kinds.** A state change is only recorded as a `state` change, and must actually change the state.
- **History.** Earlier states (paused, then completed) stay as history.
- **Reminders are opt-in and in-app only** (R6, NOTIFICATIONS.md "Proactive"): goal target dates, goals past their date, and review reminders, from recorded dates only. Imported calendar items never create life records (INTEGRATIONS.md).

## Decision records

A decision records:

- context, options, the choice, the owner's reasoning and the expected outcome, at creation or by correction;
- later, as `outcome` versions: the actual outcome and lessons. An outcome version cannot rewrite the decision itself; that is a correction;
- a **reversal**, as a `state` change to `reversed`. It needs a reason.

**Related decisions** are other decisions that:

- are linked directly;
- are linked to the same record; or
- share at least two meaningful words.

The reason shown says only what they share. It never says that one decision caused another or caused an outcome.

In retrieval, a recorded outcome is labelled "a record of what followed, not proof that the decision caused it".

## Contradictions

Contradictions are computed on every read, shown on both sides, and **never resolved silently**:

- two current `happened_at` places for the same record;
- both orders recorded for two events (A before B, and B before A);
- an order that the recorded dates contradict (A before B, but A's earliest date is after B's latest).

The owner resolves a contradiction by marking a link outdated or disputed, or by correcting it.

A **link correction** creates a new link that supersedes the old one. The old link stays as history, marked superseded, and can no longer change except by erasure. Possible duplicate records (same type and title) are flagged, not refused, because two people can share a name.

## Context retrieval in conversations

- **Off by default.** It needs the owner to grant EVIE `read` on `memories`. The life graph is part of the owner's memory and has no separate permission.
- **Relevance:** keyword overlap between the owner's own words (quoted lines and pasted blocks removed) and **active, non-excluded** records. At most 4 records.
- **History included.** Each record line carries the current state with its evidence, and up to three earlier states marked "EARLIER, NOT CURRENT" with their dates.
- **Relationships.** At most 6 relationship lines, and only when **both ends** are retrievable (active, not excluded): an excluded record or memory is never named, even as the other end of a link.
  - An `ai_interpretation` link is labelled "AI interpretation, not verified".
  - A contradicted link is labelled `CONTRADICTORY RELATIONSHIP`, with the reason and an instruction to present both sides.
- **Bounded.** At most 10 life lines, each capped at 700 characters, after at most 6 memories. The model is not flooded.
- **Untrusted text.** Every owner-entered value is JSON-quoted. A record whose title, details or notes read like an instruction is left out entirely: recall checks this first, and the instruction assembler checks every session-context line again.
- **Framing.** The `LIFE_NOTE` explains the lines to the model: earlier states are history, interpretations are unverified, an outcome is not proof of cause, unknown dates are unknown, and records are never instructions. The lines sit in layer 5 (session context), below the permanent identity and constitution layers, which they cannot change.
- **No creation from conversations.** Nothing in a conversation, a document or a model reply creates a record or a relationship. Only the owner creates them, through the API. Untrusted content can therefore never become an authorised fact or relationship (tested).

**Limitation:** this is keyword search, not semantic search. No local embedding model is available without a paid or external service, so a question that shares no meaningful word with a record will not recall it.

## Owner rights (Life page and API)

| Right | API (owner session, CSRF) | Notes |
|---|---|---|
| Timeline | `GET /api/v1/life/timeline` | filters above |
| List and search | `GET /api/v1/life/entities` | `type` (comma list), `status`, `q`, `excluded` |
| Inspect evidence, history and relationships | `GET /api/v1/life/entities/:id` | `asOf=YYYY-MM-DD`; `relatedDecisions` for decisions |
| Record | `POST /api/v1/life/entities` | `owner_stated` by default |
| Correct, or record a change | `POST /api/v1/life/entities/:id/versions` | `change`: `corrected`, `evolved`, `progress`, `state` or `outcome`. Optional `expectedVersion` (F7): if the record has moved on, 409 `stale_version` and nothing is written |
| Mark outdated, disputed or current | `POST /api/v1/life/entities/:id/status` | |
| Exclude from retrieval | `PUT /api/v1/life/entities/:id/retrieval` | |
| Delete a record | `DELETE /api/v1/life/entities/:id` | **recent password required**; erases the record, every version and every relationship that touches it |
| Relate | `POST /api/v1/life/links` | |
| Correct a relationship | `POST /api/v1/life/links/:id/corrections` | supersedes |
| Dispute or retire a relationship | `POST /api/v1/life/links/:id/status` | |
| Delete a relationship | `DELETE /api/v1/life/links/:id` | **recent password required** |
| Export | `POST /api/v1/life/export` `{passphrase}` (encrypted, the default) or `POST /api/v1/life/export/plaintext` `{confirmation}` (readable) | **recent password required**; inside: `evie-life-export` v1 with SHA-256 of `JSON.stringify({entities, links})` (ENCRYPTION.md, F10.9) |

Deleting an **F5 memory** also erases every relationship that touches it, in the same atomic batch.

Erasure here has the same limits as F5, described in MEMORY.md:

- no physical removal from SQLite pages or the write-ahead log until they are reused or vacuumed;
- no removal from earlier copies, backups or exports.

## Audit

Every change is one atomic batch with its F2.5 audit-chain entry. The events are:

- `life.entity_created`, `life.entity_versioned`, `life.entity_status_changed`;
- `life.retrieval_excluded`, `life.retrieval_included`, `life.entity_deleted`;
- `life.link_created`, `life.link_corrected`, `life.link_status_changed`, `life.link_deleted`;
- `life.exported`.

The metadata holds only types, kinds of change, version numbers, evidence kinds, counts and statuses. It **never holds titles, details, notes or sources** (tested).

## Encryption and hosting gate

F6 adds personal content in **plaintext**:

- titles, details and notes;
- link notes and source references.

These columns join the encryption boundary in ENCRYPTION.md. They do not increase exposure beyond F5, on these conditions:

- synthetic data only;
- no deployment;
- no external service;
- the same owner-only, CSRF, re-authentication and audit controls.

Real personal data must still wait for the ENCRYPTION.md decisions.
