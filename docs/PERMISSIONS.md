# Permissions and actions (F2.6)

EVIE has one owner. Permissions say what **EVIE** may do on the owner's behalf; they are not user roles, and there is no multi-user or public account system. Everything below is enforced on the server, in code **and** by database triggers (`apps/api/migrations/0011_permissions_actions.sql`).

Code: `apps/api/src/control/permissions.ts`, `apps/api/src/control/actions.ts`, routes in `apps/api/src/routes/v1/control.ts`. Tests: `apps/api/test/f26-permissions-actions.test.ts`, `apps/web/src/components/f26-ui.test.tsx`.

## Permission model

| | |
|---|---|
| Capabilities | `read`, `analyse`, `prepare`, `execute`, `delete`: each **independent**. None implies another. |
| Resources | An explicit list (`conversations`, `preferences`, `memories`, `tasks`, `files`, `email`, `calendar`, `web`), plus, from F8, exact integration scopes defined by the catalogue (`integration.<provider>.<scope>`, for example `integration.mock_calendar.events`; see INTEGRATIONS.md). There is **no wildcard**; the database rejects `*` and unknown capabilities, and unknown resources are denied. |
| Default | **Deny.** Absent, disabled, revoked, unknown or ambiguous means no. |
| States | `enabled`, `disabled` (can be enabled again), `revoked` (final; a new grant is a new row with a new identity). |
| Versions | Every change bumps the grant's `version`. Approvals record the versions they relied on, so **any** later change (disable, re-enable, revoke) invalidates them. |
| Checks | Read from the database at the moment of the check; no cache. A change takes effect on the next request. |
| Owner binding | The database refuses any grant or action whose owner is not the designated owner (`owner_binding`). |
| Devices | A trusted device has no permissions of its own and never substitutes for the owner's session or password. |
| Client claims | Every request body is strict: a status, owner, origin, approval or permission claim from a client is rejected (400). |

`read` and `analyse` are defined and enforceable (`requirePermission(db, owner, capability, resource)`); their consumers (memory, files, integrations) arrive in later stages. F2.6 does **not** retroactively gate the owner's own conversation with EVIE: the owner talking to EVIE is the owner acting, not EVIE acting.

## Action lifecycle

```
proposed → prepared → awaiting_approval → approved ─→ executing → completed | failed
                                   └→ rejected
any state before executing → cancelled | expired
a payload change in any state before executing → prepared (the approval is dropped)
```

| Step | Who | Needs |
|---|---|---|
| Propose and prepare (`POST /actions`) | owner (API); `origin: 'assistant'` exists for later stages but has no route | owner session, `prepare` on the resource. Validates the payload against the type's strict schema and computes a canonical SHA-256 **payload hash** and a plain summary. **Never executes.** |
| Change payload (`PUT /actions/:id/payload`) | owner | `prepare`. Returns to `prepared` and drops any approval. |
| Submit (`POST /actions/:id/submit`) | owner | `prepare` |
| Approve (`POST /actions/:id/approve` `{approvalToken}`; F10.12 transition release also `{payloadHash}`) | owner only | **re-authentication within 10 minutes**, the single-use approval token of the exact payload revision shown (consumed by the approval; the server re-checks the stored payload against its hashes), and every capability execution needs (`execute`, plus `delete` for destructive types), enabled at that moment |
| Reject / cancel | owner | owner session |
| Execute (`POST /actions/:id/execute` `{approvalId}`) | owner | the approval, from **the same session lineage**, unexpired, unconsumed, for the current payload, with every permission still enabled **at the approved version** |

**Execution claim.** One atomic batch consumes the approval (single use: `consumed_at` is set once and the database refuses to clear it) and moves the action to `executing`, re-checking all of the above in SQL. Only the request whose claim committed runs the executor. A revocation, an expiry or a concurrent execution always wins over execution.

**Approval security.** Replay is refused (consumed). A payload change after approval invalidates it (hash mismatch; the database refuses to approve or execute an action whose approval belongs to another payload). Concurrent approvals produce exactly one approval. A revoked or changed permission cancels the action at execution (`permission_changed`). An expired approval expires the action. An approval from another session lineage is refused (`approval_session_mismatch`). Only an authenticated, re-authenticated owner HTTP request can approve.

**Concurrency.** Every transition is a compare-and-swap on the action's `revision` (permissions: on `version`), and its audit entry is conditional on a random per-write claim token (`last_claim`), so a request that lost a race can never record or report the winner's change as its own.

## Untrusted content

Messages, model replies, files, e-mail and web content are **data**. There is no code path from the conversation pipeline to permissions or approvals. A model reply or message that "grants" permissions or "approves" an action changes nothing (tested). Instructions inside an action payload are stored and shown verbatim, never obeyed. Executors re-screen preference text with the instruction guard.

## Sensitive-operation policy

From the approved F2 design ("granting a permission; approving an action" are sensitive):

| Operation | Requirement |
|---|---|
| Grant, enable, disable or revoke a permission | owner session + **re-authentication within the window** (`reauth_required` otherwise) |
| Approve an action | owner session + **re-authentication within the window** |
| Execute an approved action | owner session of the approving lineage (the approval itself was re-authenticated) |
| Propose, change, submit, reject, cancel, list | owner session |
| Deleting a conversation or a preference (F3, the F2.8 finding) | owner session + **re-authentication within the window** |

Configurable, within bounds (never open-ended):

| Variable | Default | Range |
|---|---|---|
| `ACTION_APPROVAL_TTL_SECONDS` | 600 | 60 to 3600 |
| `ACTION_TTL_HOURS` | 168 | 1 to 720 |

The re-authentication requirement itself is not configurable.

## Audit

Every change is written in one batch with its F2.5 audit-chain entry: `permission.granted`, `permission.enabled`, `permission.disabled`, `permission.revoked`, `action.proposed`, `action.prepared`, `action.payload_changed`, `action.approval_requested`, `action.approved`, `action.rejected`, `action.cancelled`, `action.expired`, `action.approval_expired`, `action.execution_started`, `action.execution_succeeded`, `action.execution_failed`. Metadata holds types, states, hashes and ids, never payload text. If the audit chain fails its check, the change is refused (`503 audit_integrity_failed`) and nothing happens.

## Limits

- Executors are internal (the owner's preferences) or, from F9, **synthetic** (a local sandbox calendar and task list). There is no external executor. F8 integrations are local mocks with read, analyse and prepare only: **no integration can execute anything** (INTEGRATIONS.md).
- F9 extends this lifecycle (it does not replace it): execution records with idempotency keys and reconciliation of uncertain outcomes, revocation that cancels pending approvals at once, a switch check immediately before the effect, and the digital operator that plans and prepares. See OPERATOR.md.
- If the process stops between `executing` and the final state, the action is never retried automatically (no double execution). F9: once its 2-minute lease has passed, the executor is asked what happened under the idempotency key; if it cannot tell, the owner reconciles it (OPERATOR.md).
- The legacy `permissions` and `actions` tables from 0001 are left untouched and unused.
- Verified on local SQLite only. The triggers, conditional inserts and batch semantics are standard SQLite and expected to match Cloudflare D1, but D1 behaviour is **unverified**.
