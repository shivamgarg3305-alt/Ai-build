# Evidence and knowledge reasoning (F3)

How EVIE classifies, attributes, times, corrects and communicates what it knows. The contract has two halves:

- **The constitution (2.0.0)** tells the model how to reason: `EVIDENCE_RULES` in `apps/api/src/assistant/constitution.ts`.
- **The evidence model** (`apps/api/src/assistant/evidence.ts`) enforces the same rules on structured knowledge, and renders known items to a model as labelled **data**.

This is the foundation for the memory and knowledge stages: the evidence model is pure functions over an append-only list of claims, and nothing calls a provider. The memory vault (F5), the life graph (F6) and R5 (history, outdated and disputed records, related decisions, earlier conversations, sources per reply) build on it: see [REASONING.md](REASONING.md).

## Knowledge classes

| Kind | Meaning | Required provenance | Highest confidence |
|---|---|---|---|
| `owner_stated` | the owner said it | source = the owner (with when, if known) | high |
| `source_documented` | a named document or record says it | source = document reference | verified |
| `observed` | seen directly in a conversation | source = the conversation | verified |
| `ai_interpretation` | EVIE's own inference | `basis` = the claims it was inferred from | medium |
| `assumption` | taken as given without evidence | **no** source | low |

**Unknown** and **contradictory** are not kinds of claim. They are what `resolve()` reports for a question with no current claim, or with current claims that disagree.

## Rules enforced in code

- **No inference as fact.** Confidence is capped by kind: an interpretation can never be `verified` or `high`, and an assumption is always `low`. The validator refuses anything else.
- **Attribution.** Each kind requires its provenance. `attribution()` prints only recorded sources and never invents one.
- **Event time versus record time.** `eventTime` (when it happened, with a precision, or `null` = unknown) is separate from `recordedAt` (when EVIE learned it). Both are shown.
- **Corrections without erasure.** `correctClaim()` adds a new claim that supersedes the old one, and the old one stays in `history()`. A record can be corrected only once, at its newest version, and only for the same subject and attribute.
- **Contradictions are surfaced.** `resolve()` returns every disagreeing version with its sources and never picks one. The rendered line tells the model not to choose silently.
- **Unknown stays unknown.** The rendered line tells the model to say it does not know.
- **No fabricated memory.** The model is told that only the information shown is available (the `NO_MEMORY_NOTE` and the `no_fabricated_memory` rule).

## How knowledge reaches a model

`respond()` takes an optional, **server-side only** `evidence` list. The HTTP API rejects it from clients (400). Each resolution becomes one line in the session-context layer (layer 5), so it is subject to everything layer 5 is subject to:

- The line is JSON-quoted under the layer heading, so it can never forge a heading or become an instruction.
- It is screened by the instruction guard. An item whose text reads like an attempt to change the rules is **rejected and reported**, never passed through (tested).

## Limits

- Classification is only as good as whoever creates the claim. Future ingestion stages must set `kind` and `source` truthfully: the validator checks consistency, not truth.
- A model may still mis-state confidence. The rules and labels make the correct behaviour explicit; they cannot guarantee it. Model behaviour is **untested**, because no provider is connected.
