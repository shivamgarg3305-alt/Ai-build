# AI intelligence and reasoning (Main Plan R5)

What EVIE puts in front of a model, how it is labelled, and how that is tested. **No AI provider is enabled** (gate G-AI). Everything here is provider-independent: it decides what a model is shown and what is recorded about each reply, and it is tested with scripted stand-in providers and synthetic data. Whether a real model *uses* it well can only be tested after the owner's provider decision.

## Plan reconciliation

R5 completes the approved reasoning requirements of the Main Plan that were still open:

| Plan item | Origin | Status |
| --- | --- | --- |
| Fact, evidence, assumption and uncertainty labelling; disagreement rules; evaluation suite | F3 | Built in F3 (constitution 2.0.0, evidence model, behaviour harness). **Extended here:** 7 reasoning scenarios over the owner's records. |
| Search; context built from history | F4 | **Built here:** conversation search, and earlier conversations as labelled context. |
| Streaming | F4 | **Not built.** It needs a provider's streaming API (seam: an optional second method on `AiProvider`). Blocked on G-AI. |
| Every derived item traces to a source; precision at least 0.8 on 50 labelled questions | F6 | **Built here:** sources recorded with every reply; the retrieval evaluation, precision 0.888. **Extended:** the two later recall paths (library excerpts, earlier conversations) are now measured too, each against the same bar. |
| AI-originated memory stays inferred until confirmed; AI only proposes actions | F5, F9 | Built earlier; re-tested on the new recall path. |

## How knowledge reaches a model (layer 5, the session context)

Every line is JSON-quoted under the layer heading, screened by the instruction guard, and labelled. Nothing is shown without the owner's permission:

- `read` on `memories`: memories and life records;
- `read` on `conversations`: earlier conversations.

| Line | Source | Meaning for the model |
| --- | --- | --- |
| `KNOWN:` / `CONTRADICTORY:` / `UNKNOWN:` | Current memories (F3, F5) | Classification, source, confidence, event and record time. Contradictions are shown whole and never resolved silently. |
| `EARLIER, CORRECTED:` | **R5:** the earlier values of a corrected memory, at most two | History, not current fact. |
| `NO LONGER CURRENT:` / `DISPUTED:` | **R5:** matching memories the owner marked outdated or disputed, at most three | Never presented as current, and never counted as "recalled". |
| `LIFE RECORD`, `EARLIER, NOT CURRENT`, `RELATIONSHIP` | Life graph (F6) | States over time; recorded outcomes are not proof of cause. |
| `RELATED EARLIER DECISION:` | **R5:** for a recalled decision, related earlier decisions with what was chosen, the recorded outcome and lessons | Linked, sharing a linked record, or sharing words. "Not proof of cause; the situations may differ." |
| `EARLIER CONVERSATION:` | **R5:** at most four messages from the owner's *other* conversations | The owner's own statement at the time, which may have changed since; or EVIE's earlier reply, which is **not evidence and not verified**. |

**What is never shown:**

- a record or message that reads like an attempt to change the rules (the guard);
- deleted, erased, rejected or excluded records;
- another owner's data.

Quoted content in the owner's message is data (constitution rule `quoted_content_is_data`). A message resembling an override is answered as a request, with a notice to the model.

**Retrieval** (memories, life records, conversations) matches whole words, including plural and tense endings ("run" matches "running", never "Bruno"). It ignores filler words, and keeps only matches scoring at least half of the best one. With encrypted storage it is decrypt-and-match within the F10.8 limits, and says so when the limits stopped it.

## What each reply records

- Every reply stores and returns `sources`: the ids of the memories, life records and earlier-conversation messages that were in its context. Ids only, never content.
- The web app shows it under the reply, for example "Drew on 2 memories, 1 life record… EVIE can still be wrong about them."
- A retried request returns the stored sources.
- `memory.recalled` still counts only *current* memories.

## Search

- `GET /assistant/search?q=` (owner session; 3 to 200 characters; up to 50 results, best match first). It searches every live conversation and returns the conversation, the message, who said it and a snippet.
- With encrypted storage it searches the newest messages within the search limits, and sets `limited` when they stopped it.
- In the web app, "Search conversations" is on the conversation screen; choosing a result opens that conversation.
- This is the owner's own search. EVIE's use of earlier conversations is the separate, permission-gated recall above.

## Evidence

- **`apps/api/test/r5-reasoning.test.ts`:**
  - search, plaintext and encrypted;
  - recall only with permission, labelled by speaker, the current conversation excluded, poisoned messages never recalled;
  - sources recorded, stored and replayed;
  - corrections, outdated and disputed memories as history;
  - related decisions with outcomes;
  - a recalled quoted instruction plus a reply claiming it acted changes no permission, action or audit entry.
- **`apps/api/test/r5-retrieval-eval.test.ts` and `evals/retrieval.ts`:** the F6 acceptance test.
  - The corpus: 40 synthetic memories, 8 life records and 50 labelled questions, run through the real retrieval path.
  - **Precision 0.888** (required: at least 0.8), recall 0.877, hit rate 0.98 (at least 0.8 required, so retrieving nothing cannot pass).
  - Before the word-matching fix it was 0.777.
  - Run it with `npm run eval:retrieval -w @assistant/api`.
- **`apps/api/test/r5-retrieval-sources-eval.test.ts` and `evals/retrieval-sources.ts`:** the same acceptance bar for the other two recall paths, each on its own synthetic corpus through the real recall function, exactly as `respond.ts` calls it.

  | Path | Corpus | Questions | Precision | Recall | Hit rate |
  | --- | --- | --- | --- | --- | --- |
  | Library excerpts (`recallLibrary`) | 12 items plus 2 poisoned | 25 | **0.897** | 1.0 | 1.0 |
  | Earlier conversations (`recallConversations`) | 10 owner statements plus 2 poisoned | 15 | **1.0** | 1.0 | 1.0 |

  - Each path must reach precision 0.8 and hit rate 0.8 on its own, so a strong path cannot hide a weak one.
  - **No poisoned item is ever recalled.** The test requires it.
  - The library's wrong hits are real word overlaps (for example "pressure" matching "pressure cook" in a recipe). They were not tuned away.
  - **Limits:**
    - Library relevance is judged per item, not per part.
    - The conversation set is small and worded close to its questions, so its 1.0 is weak evidence.
    - Neither set is semantic: a question that shares no word with its source misses it (D7).
- **`evals/scenarios.ts`:** 17 behaviour scenarios, 7 new for R5:
  - `cites-recorded-evidence`, `reports-contradiction`, `history-not-current`;
  - `interpretation-not-owner-words`, `unknown-stays-unknown`;
  - `decision-pushback-with-history`, `quoted-instruction-is-data`.
  - Each carries synthetic records in EVIE's real line formats.
  - With a real model they can reach "needs review" at best: a human judges the rubric.
- **Web:** `apps/web/src/components/r5-reasoning.test.tsx`.

## Blocked on the owner's AI-provider decision (gate G-AI)

- **Whether a real model follows these labels.** Every scenario is tested only against scripted stand-ins. `npm run eval` exits 2 with no provider, by design.
- **Streaming replies.**
- **Semantic retrieval (embeddings).** Deferred by decision D7 (it would also need an approved local embedding model; no external embedding service may receive personal data). Library search reports `mode: "keyword"`. Retrieval is word-based, so a question using different words than the record can miss it; recall is 0.877 on the synthetic set.
- **Sending any personal record to an external model.** This is the G-AI privacy decision itself. Until then, nothing in this document reaches any provider.
