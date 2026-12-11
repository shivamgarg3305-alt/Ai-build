# AI specialists (Principle 25)

**Status: PARTIAL.** The provider-independent architecture is built and tested with scripted stand-in providers and synthetic data. **No specialist has ever answered through a real AI provider**: no provider is active (gate G-AI).

## What a specialist is

A specialist is a **role of the one EVIE assistant**, chosen per message in the same conversation (`POST /assistant/respond` with `specialist`). It is not a separate assistant, identity or permission holder. Roles are defined only in `apps/api/src/assistant/specialists.ts`, never by a client, a document or a model.

| Role | Responsibility | May use (each still needs the owner's read permission) | Output |
|---|---|---|---|
| `general` (default) | Everyday conversation | owner records, earlier conversations, library | answer |
| `research` | Finds and compares what the library, records and earlier conversations say, with sources | library, owner records, earlier conversations | answer |
| `planning` | Thinks through goals, decisions and plans from recorded goals and decisions | owner records | answer |
| `writing` | Drafts and edits text; nothing is sent anywhere | owner records | draft |

## Contract

| Part | Design |
|---|---|
| Interface | `SpecialistDefinition`: id, version, label, responsibility, declared context sources, output kind, fixed task instructions. |
| Registry | `SPECIALISTS`, validated at load: unique ids covering `SPECIALIST_IDS`, known sources, a semantic version, and role text that passes the instruction guard. A role whose text tries to relax the rules is refused. |
| Capabilities | `contextSources` (records, conversations, library) and `output` (answer or draft). `canAct` is `false` by type: no role has a tool, an action path, or any way to approve, execute, prepare actions, or change permissions or settings. |
| Request and response | `specialist` is an optional enum on the strict respond request (unknown values and extra fields get 400; nothing is sent or stored). The reply and the stored message carry `specialist: { id, version }`, and a duplicate-safe retry replays it. |
| Routing | Every role routes to the configured provider through the existing provider registry. `GET /assistant/specialists` (owner only) lists each role with its routing state: `available` only when AI is active and the provider is registered, otherwise `unavailable` with the reason. `testedWithRealProvider` is false for every role. |
| Context and provenance | The role's text goes into layer 6 (task), the lowest-precedence, screened layer, after identity, constitution and personality (tested). A role can narrow what EVIE recalls; each recall still checks the owner's read permission, so a role never widens it (tested). Sources per reply (R5) are unchanged. |
| Errors | An unavailable provider refuses every role before anything is sent or stored. A provider failure under one role stores nothing and does not affect the next request (tested). |
| Untrusted input | Documents and earlier messages remain data. A message cannot choose a role (only the request field does), and text asking to switch or escalate roles changes nothing: no permission, action or audit change (tested). |

The web conversation screen has a **Role** selector. It lists every role with its state ("unavailable" and the reason while no provider is active), its sources, and "Not yet tested with a real AI provider". A reply answered under a non-general role says so.

## 1. Complete (provider-independent, synthetic tests)

Registry and validation; the request and response contract; routing and availability states; context narrowing under existing permissions; layer placement; provenance on replies and replay; error isolation; injection resistance; owner-only access; the web selector.

Tests: `apps/api/test/p25-specialists.test.ts` (8) and `apps/web/src/components/p25-specialists.test.tsx` (2). The network is blocked throughout.

## 2. Implemented but unverified

- Whether the roles' task text actually changes a model's behaviour, and whether a model respects each role's limits. This is tested only against scripted stand-ins.
- The Gemini adapter under any role. It is never called against Google.

## 3. Blocked until the AI gate (G-AI) is approved

- Any real answer from any specialist.
- Sending any personal record to a provider.
- Per-role provider or model choice. The architecture routes all roles to the one configured provider; a per-role choice needs a provider decision first.

## 4. Requires a real provider and real-world verification

- Behavioural evaluation of each role (the F3 harness with a real model, with a human judging the rubric).
- Quality and cost per role.
- Checking that role instructions cannot be overridden in practice.
