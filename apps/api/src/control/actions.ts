// Action authorization lifecycle (F2.6).
//
//   proposed -> prepared -> awaiting_approval -> approved | rejected -> executing -> completed | failed
//   (cancelled | expired before execution; a payload change returns to 'prepared' and drops any approval)
//
// Rules, each enforced in code AND by migration 0011's triggers:
//   * preparing validates and describes an action; it NEVER executes it;
//   * approval is explicit, from the owner's re-authenticated session, for the exact payload revision the owner saw:
//     F10.12, by that revision's opaque single-use approval token (or, in the transition release only, the payload's
//     unkeyed hash). The server re-checks the stored payload against its hashes before approving and before executing;
//   * the approval records the approving session lineage, the versions of the permissions execution needs, and expiry;
//   * any payload change invalidates the approval; approvals are single-use (consumed atomically, never cleared);
//   * execution re-checks, in the SAME atomic statement that consumes the approval, that the approval is unexpired,
//     unconsumed, from this session lineage, for this payload, and that every needed permission is still enabled at the
//     approved version; so a revocation, an expiry or a concurrent execution always wins over execution;
//   * every transition is a compare-and-swap on `revision`, written in one batch with its audit-chain entry.
//
// F2.6 had NO external integrations: the only executors were internal (the owner's own preferences). F9 adds SYNTHETIC
// executors that act on a local sandbox, and an at-most-once execution record (action_executions) with an idempotency
// key, a lease, and reconciliation of uncertain outcomes; still no external executor (executors.ts). Messages, files,
// e-mail, imported records, memories and web content are data: nothing they contain can reach this module as an
// approval or a permission.
import type { ActionInfo, Capability } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { readerFor } from '../crypto/encrypted-read';
import { isEncryptedField, ownerKeys, sealerFor } from '../crypto/dual-write';
import { actionPayloadMacMatches } from '../crypto/keyed-lookup';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { isActive, requireActive, sqlActive } from '../security/switches';
import { AppError } from '../errors';
import { ActionFailure, REGISTRY, type ActionDefinition, type EffectState } from './executors';
import { findEnabledPermission, permissionDenied, requirePermission, type PermissionRef } from './permissions';

const definitionOf = (type: string): ActionDefinition => {
  const def = (REGISTRY as Record<string, ActionDefinition | undefined>)[type];
  if (!def) throw new AppError(400, 'unknown_action_type', 'This action type does not exist.');
  return def;
};

/** How long an execution may run before an unfinished one is treated as interrupted (its outcome then reconciled). */
export const EXECUTION_LEASE_MS = 2 * 60_000;

/** The capabilities execution needs. Proposing, changing and submitting need 'prepare'. */
export const executionCapabilities = (def: { destructive: boolean }): Capability[] => (def.destructive ? ['execute', 'delete'] : ['execute']);

// ---- canonical payload ---------------------------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 of the domain-separated, canonical (sorted-key) form of type, resource and payload. F10.12: kept as the
 * transition-release binding beside payload_mac; new audit entries record it only while no keyed hash exists.
 */
export async function payloadHash(type: string, resource: string, payload: Record<string, unknown>): Promise<string> {
  const text = `pappu.action-payload.v1\n${canonicalJson([type, resource, payload])}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function parsePayload(def: ActionDefinition, payload: unknown): Record<string, unknown> {
  const parsed = def.payload.safeParse(payload);
  if (!parsed.success) throw AppError.validation(parsed.error.issues.map((i) => ({ path: ['payload', ...i.path].join('.'), message: i.message })));
  return parsed.data;
}

// ---- reading -------------------------------------------------------------------------------------------------------

interface ActionRow {
  id: string;
  user_id: string;
  type: string;
  resource: string;
  origin: 'owner' | 'assistant';
  status: ActionInfo['status'];
  payload: string;
  /** NULL once purged (F10.12 Stage B; only after encryption commitment, with payload_mac kept). */
  payload_hash: string | null;
  /** F10.12: keyed hash of type, resource and the stored payload (null in state 'plaintext'). Never sent to the browser. */
  payload_mac: string | null;
  /** F10.12: the single-use approval token of this payload revision (null once consumed). */
  approval_token: string | null;
  summary: string;
  approval_id: string | null;
  error_code: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
  purpose: string | null;
  result: string | null;
}

interface ExecutionRow {
  id: string;
  action_id: string;
  approval_id: string;
  idempotency_key: string;
  executor: 'internal' | 'synthetic';
  state: 'started' | 'succeeded' | 'failed' | 'uncertain' | 'reconciled_completed' | 'reconciled_not_completed';
  outcome_code: string | null;
  started_at: string;
  lease_until: string;
  finished_at: string | null;
}
const EXECUTION_COLUMNS = 'id, action_id, approval_id, idempotency_key, executor, state, outcome_code, started_at, lease_until, finished_at';

interface ApprovalRow {
  id: string;
  action_id: string;
  session_lineage: string;
  payload_hash: string | null;
  payload_mac: string | null;
  permissions: string;
  expires_at: string;
  consumed_at: string | null;
}

const ACTION_COLUMNS = 'id, user_id, type, resource, origin, status, payload, payload_hash, payload_mac, approval_token, summary, approval_id, error_code, revision, created_at, updated_at, expires_at, purpose, result';

async function infoOf(db: Database, row: ActionRow): Promise<ActionInfo> {
  const approval = row.approval_id ? await db.first<{ id: string; expires_at: string; created_at: string }>('SELECT id, expires_at, created_at FROM action_approvals WHERE id = ?', [row.approval_id]) : null;
  const def = (REGISTRY as Record<string, ActionDefinition | undefined>)[row.type];
  const execution = await db.first<ExecutionRow>(`SELECT ${EXECUTION_COLUMNS} FROM action_executions WHERE action_id = ?`, [row.id]);
  let explanation: ActionInfo['explanation'] = null;
  try {
    explanation = def ? def.explain(JSON.parse(row.payload) as Record<string, unknown>) : null;
  } catch {
    explanation = null;
  }
  let resultSummary: string | null = null;
  if (row.status === 'completed' && def) {
    try {
      resultSummary = def.executor.describe(JSON.parse(row.result ?? '{}') as Record<string, unknown>);
    } catch {
      resultSummary = null;
    }
  }
  return {
    id: row.id,
    type: row.type,
    resource: row.resource,
    origin: row.origin,
    status: row.status,
    summary: row.summary,
    payloadHash: row.payload_hash,
    approvalToken: row.status === 'awaiting_approval' ? row.approval_token : null,
    requires: def ? executionCapabilities(def) : ['execute'],
    approval: approval ? { id: approval.id, expiresAt: approval.expires_at } : null,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    purpose: row.purpose,
    explanation,
    approvedAt: execution ? (await db.first<{ created_at: string }>('SELECT created_at FROM action_approvals WHERE id = ?', [execution.approval_id]))?.created_at ?? null : (approval?.created_at ?? null),
    execution: execution
      ? {
          id: execution.id,
          state: execution.state,
          startedAt: execution.started_at,
          finishedAt: execution.finished_at,
          outcomeCode: execution.outcome_code,
          reconciliationRequired: execution.state === 'uncertain',
        }
      : null,
    resultSummary,
  };
}

export interface ActionContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
  policy: { actionTtlMs: number; approvalTtlMs: number };
  /** F2.7: emergency switches forced off by the server (EMERGENCY_DISABLE). */
  forcedOff?: readonly EmergencySwitchName[];
}

/**
 * F2.7: the permission condition plus the action_execution emergency switch, checked inside the same atomic statement
 * that approves or claims an action, so switching actions off can never lose a race with an approval or execution.
 */
function gatedPermissionCondition(refs: PermissionRef[], userId: string): { sql: string; params: SqlValue[] } {
  const perms = permissionCondition(refs, userId);
  const gate = sqlActive('action_execution');
  return { sql: `${perms.sql} AND ${gate.sql}`, params: [...perms.params, ...gate.params] };
}

const notFound = () => AppError.notFound('Action not found.');
const permissionChanged = () => new AppError(403, 'permission_changed', 'A permission this action needed was changed or revoked after approval. The action was cancelled.');
const conflict = (message = 'The action changed while this request was being handled. Reload and try again.') => new AppError(409, 'action_conflict', message);
const PRE_EXECUTION = ['proposed', 'prepared', 'awaiting_approval', 'approved'] as const;
const isPreExecution = (status: string) => (PRE_EXECUTION as readonly string[]).includes(status);

/**
 * The owner's action, brought up to date first. Another owner's action reads exactly like a missing one.
 *   - a pre-execution action whose time is up is expired;
 *   - F9: an approved action whose approval relied on a permission that has since changed or been revoked is
 *     cancelled at once (the approval is no longer valid, whether or not anyone tries to use it);
 *   - F9: an execution whose lease ran out without an outcome (the process was interrupted) is reconciled.
 */
async function load(ctx: ActionContext, id: string): Promise<ActionRow> {
  // F10.8: payload, summary, purpose and result from their copies while encrypted reads are on.
  const read = async () => (await readerFor(ctx.db, ctx.userId)).openOne('action_requests', await ctx.db.first<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM action_requests WHERE id = ? AND user_id = ?`, [id, ctx.userId]));
  const row = await read();
  if (!row) throw notFound();
  if (isPreExecution(row.status) && Date.parse(row.expires_at) <= ctx.now.getTime()) {
    await transition(ctx, row, { status: 'expired', error_code: 'action_expired' }, 'action.expired', {});
    return (await read())!;
  }
  if (row.status === 'approved' && row.approval_id) {
    const approval = await ctx.db.first<{ permissions: string }>('SELECT permissions FROM action_approvals WHERE id = ?', [row.approval_id]);
    const changed = approval ? await changedPermission(ctx, JSON.parse(approval.permissions) as PermissionRef[]) : null;
    if (changed) {
      await transition(ctx, row, { status: 'cancelled', error_code: 'permission_changed' }, 'action.cancelled', { reason: 'permission_changed', capability: changed.capability });
      return (await read())!;
    }
  }
  if (row.status === 'executing') {
    const execution = await ctx.db.first<ExecutionRow>(`SELECT ${EXECUTION_COLUMNS} FROM action_executions WHERE action_id = ?`, [id]);
    if (execution?.state === 'started' && Date.parse(execution.lease_until) <= ctx.now.getTime()) {
      await resolveUncertain(ctx, row, execution, 'interrupted');
      return (await read())!;
    }
  }
  return row;
}

/** The first permission an approval relied on that is no longer enabled at the same version, or null. */
async function changedPermission(ctx: ActionContext, refs: PermissionRef[]): Promise<PermissionRef | null> {
  for (const ref of refs) {
    const now = await ctx.db.first<{ state: string; version: number }>('SELECT state, version FROM owner_permissions WHERE id = ? AND user_id = ?', [ref.id, ctx.userId]);
    if (!now || now.state !== 'enabled' || now.version !== ref.version) return ref;
  }
  return null;
}

export async function getAction(ctx: ActionContext, id: string): Promise<ActionInfo> {
  return infoOf(ctx.db, await load(ctx, id));
}

export async function listActions(ctx: ActionContext, limit = 50): Promise<ActionInfo[]> {
  const rows = await ctx.db.all<{ id: string }>('SELECT id FROM action_requests WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', [ctx.userId, Math.min(Math.max(limit, 1), 200)]);
  return Promise.all(rows.map((r) => getAction(ctx, r.id)));
}

// ---- transitions ---------------------------------------------------------------------------------------------------

type Changes = { status: ActionInfo['status'] } & Partial<Record<'payload' | 'payload_hash' | 'payload_mac' | 'approval_token' | 'summary' | 'approval_id' | 'result' | 'error_code', string | null>>;

// ---- F10.12 payload binding ----------------------------------------------------------------------------------------

/** A fresh opaque approval token: 256 random bits, lower-case hex (APPROVAL_TOKEN_PATTERN). */
export function newApprovalToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two equal-format strings (tokens, hashes). */
function sameSecret(a: string | null, b: string | null): boolean {
  if (a === null || b === null || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const payloadMacInput = (row: Pick<ActionRow, 'type' | 'resource' | 'payload'>) => ({ type: row.type, resource: row.resource, payload: row.payload });

/** Audit metadata naming a payload: its keyed hash when one exists, else (state 'plaintext') its unkeyed hash. */
const payloadRef = (mac: string | null, hash: string | null, prefix = '') =>
  mac !== null ? { [`${prefix}${prefix ? 'P' : 'p'}ayloadMac`]: mac } : { [`${prefix}${prefix ? 'P' : 'p'}ayloadHash`]: hash };

/**
 * Re-checks, server side, that the STORED payload (read through the encrypted reader) is the one its hashes describe:
 * the unkeyed payload_hash always, and payload_mac whenever it exists (required while encrypted reads are on).
 * Never trusts anything the client sent. False means the action must not be approved or executed.
 */
async function payloadBindingHolds(ctx: ActionContext, row: ActionRow): Promise<boolean> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.payload) as Record<string, unknown>;
  } catch {
    return false;
  }
  // F10.12 Stage B: once the unkeyed hash is purged, the keyed hash alone binds the payload (and must then exist).
  if (row.payload_hash === null ? row.payload_mac === null : !sameSecret(await payloadHash(row.type, row.resource, parsed), row.payload_hash)) return false;
  const reader = await readerFor(ctx.db, ctx.userId);
  if (row.payload_mac === null) return !reader.encrypted;
  try {
    return await actionPayloadMacMatches(await ownerKeys(ctx.db, ctx.userId), ctx.userId, payloadMacInput(row), row.payload_mac);
  } catch {
    return false;
  }
}

/**
 * One compare-and-swap transition (revision + current status) with its audit entry, atomically. `extra` statements run
 * first in the same batch (they must be conditional themselves). Returns false when another request changed the
 * action first (nothing was written).
 */
async function transition(
  ctx: ActionContext,
  row: ActionRow,
  changes: Changes,
  event: string,
  metadata: Record<string, unknown>,
  extra: (claim: string) => SqlStatement[] = () => [],
  extraCondition?: (claim: string) => { sql: string; params: SqlValue[] },
): Promise<boolean> {
  const ts = ctx.now.toISOString();
  // F10.6 dual-write: every encrypted column this transition changes (payload, summary, result) gets its new copy in
  // the same UPDATE. Action rows are unversioned: the copy is bound to the row, column and owner.
  const encrypted = (Object.keys(changes) as (keyof Changes)[]).filter((c) => isEncryptedField('action_requests', c));
  // F10.12 Stage C preparation: after commitment the plaintext (and the unkeyed payload hash) is not stored.
  const plain = new Set<string>([...encrypted, 'payload_hash']);
  const sealer = encrypted.length > 0 || 'payload_hash' in changes ? await sealerFor(ctx.db, ctx.userId) : null;
  const sealed = encrypted.length > 0 ? await sealer!.sealRow('action_requests', { rowId: row.id }, Object.fromEntries(encrypted.map((c) => [c, changes[c] ?? null]))) : {};
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    // (A trigger refusal below aborts the whole batch: see refusedByDatabase.)
    const columns = [...(Object.keys(changes) as string[]), ...Object.keys(sealed)];
    const sets = columns.map((c) => `${c} = ?`).join(', ');
    const values = columns.map((c) => (c in sealed ? sealed[c] : sealer && plain.has(c) ? sealer.stored(changes[c as keyof Changes] ?? null) : changes[c as keyof Changes]) ?? null);
    const next = row.revision + 1;
    const cond = extraCondition?.(claim);
    const where = `id = ? AND user_id = ? AND revision = ? AND status = ?${cond ? ` AND ${cond.sql}` : ''}`;
    // Proves THIS request's write (not a concurrent winner's identical-looking one): the claim is unique to this attempt.
    const applied = { sql: 'EXISTS (SELECT 1 FROM action_requests WHERE id = ? AND last_claim = ?)', params: [row.id, claim] as SqlValue[] };
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: 'action', entityId: row.id, metadata: { type: row.type, from: row.status, to: changes.status, ...metadata } },
      ctx.now,
      { condition: applied },
    );
    return {
      statements: [
        ...extra(claim),
        {
          sql: `UPDATE action_requests SET ${sets}, revision = ?, last_claim = ?, updated_at = ? WHERE ${where}`,
          params: [...values, next, claim, ts, row.id, ctx.userId, row.revision, row.status, ...(cond?.params ?? [])],
        },
        audit.statement,
      ],
      result: audit.id,
    };
  }).catch(refusedByDatabase);
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** A transition the database's own rules refused (migration 0011 triggers): nothing was written. */
function refusedByDatabase(error: unknown): never {
  if (/invalid_transition|invalid_approval|invalid_permission_change|owner_required/.test(error instanceof Error ? error.message : String(error))) throw conflict();
  throw error;
}

// ---- lifecycle -----------------------------------------------------------------------------------------------------

/**
 * Proposes and prepares an action: validates the payload, computes its canonical hash and a plain summary. Needs the
 * 'prepare' permission on the action's resource. Never executes anything.
 */
export async function proposeAction(
  ctx: ActionContext,
  input: { type: string; payload: unknown },
  origin: 'owner' | 'assistant',
  options: { purpose?: string | null; clientRequestId?: string | null } = {},
): Promise<ActionInfo & { duplicate?: boolean }> {
  const def = definitionOf(input.type);
  await requirePermission(ctx.db, ctx.userId, 'prepare', def.resource);
  const payload = parsePayload(def, input.payload);
  const hash = await payloadHash(def.type, def.resource, payload);
  // F9 idempotency (as in F4): the same client request id returns the action it already created, never a second one.
  if (options.clientRequestId) {
    const existing = await ctx.db.first<{ id: string }>('SELECT id FROM action_requests WHERE user_id = ? AND client_request_id = ?', [ctx.userId, options.clientRequestId]);
    if (existing) return { ...(await getAction(ctx, existing.id)), duplicate: true };
  }
  const id = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + ctx.policy.actionTtlMs).toISOString();
  const payloadJson = JSON.stringify(payload);
  const summary = def.summarize(payload);
  const purpose = options.purpose ?? null;
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const ct = await sealer.sealRow('action_requests', { rowId: id }, { payload: payloadJson, summary, purpose });
  const mac = await sealer.hash('action_requests', 'payload_mac', { type: def.type, resource: def.resource, payload: payloadJson });
  const token = newApprovalToken();
  try {
    await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
      const audit = await link.insert({ userId: ctx.userId, event: 'action.proposed', entityType: 'action', entityId: id, metadata: { type: def.type, origin, ...payloadRef(mac, hash) } }, ctx.now);
      return {
        statements: [
          {
            sql: `INSERT INTO action_requests (id, user_id, type, resource, origin, status, payload, payload_hash, payload_mac, approval_token, summary, revision, created_at, updated_at, expires_at, purpose, client_request_id, payload_ct, summary_ct, purpose_ct)
                  VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [id, ctx.userId, def.type, def.resource, origin, sealer.stored(payloadJson), sealer.stored(hash), mac, token, sealer.stored(summary), ts, ts, expires, sealer.stored(purpose), options.clientRequestId ?? null, ct['payload_ct'] ?? null, ct['summary_ct'] ?? null, ct['purpose_ct'] ?? null],
          },
          audit.statement,
        ],
        result: undefined,
      };
    });
  } catch (error) {
    // A concurrent duplicate of the same client request: the unique index let exactly one in (checked just below).
    if (!(options.clientRequestId && /UNIQUE constraint failed/.test(error instanceof Error ? error.message : String(error)))) refusedByDatabase(error);
  }
  if (options.clientRequestId) {
    const winner = (await ctx.db.first<{ id: string }>('SELECT id FROM action_requests WHERE user_id = ? AND client_request_id = ?', [ctx.userId, options.clientRequestId]))!;
    if (winner.id !== id) return { ...(await getAction(ctx, winner.id)), duplicate: true };
  }
  const row = await load(ctx, id);
  if (!(await transition(ctx, row, { status: 'prepared' }, 'action.prepared', {}))) throw conflict();
  return getAction(ctx, id);
}

/** Replaces the payload. Any approval is dropped and the action returns to 'prepared'. */
export async function updateActionPayload(ctx: ActionContext, id: string, payload: unknown): Promise<ActionInfo> {
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  await requirePermission(ctx.db, ctx.userId, 'prepare', def.resource);
  if (!isPreExecution(row.status)) throw new AppError(409, 'action_not_editable', 'This action can no longer be changed.');
  const parsed = parsePayload(def, payload);
  const hash = await payloadHash(def.type, def.resource, parsed);
  const payloadJson = JSON.stringify(parsed);
  // F10.12: a new payload is a new revision: new keyed hash, new approval token (the old one can never approve it).
  const mac = await (await sealerFor(ctx.db, ctx.userId)).hash('action_requests', 'payload_mac', { type: row.type, resource: row.resource, payload: payloadJson });
  const changed = await transition(
    ctx,
    row,
    { status: 'prepared', payload: payloadJson, payload_hash: hash, payload_mac: mac, approval_token: newApprovalToken(), summary: def.summarize(parsed), approval_id: null },
    'action.payload_changed',
    { ...payloadRef(row.payload_mac, row.payload_hash, 'previous'), ...payloadRef(mac, hash), approvalInvalidated: row.approval_id !== null },
  );
  if (!changed) throw conflict();
  return getAction(ctx, id);
}

/** Asks the owner for approval. */
export async function submitAction(ctx: ActionContext, id: string): Promise<ActionInfo> {
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  await requirePermission(ctx.db, ctx.userId, 'prepare', def.resource);
  if (row.status !== 'prepared') throw new AppError(409, 'action_not_prepared', 'Only a prepared action can be sent for approval.');
  if (!(await transition(ctx, row, { status: 'awaiting_approval' }, 'action.approval_requested', {}))) throw conflict();
  return getAction(ctx, id);
}

const permissionCondition = (refs: PermissionRef[], userId: string): { sql: string; params: SqlValue[] } => ({
  sql: refs.map(() => "EXISTS (SELECT 1 FROM owner_permissions WHERE id = ? AND user_id = ? AND state = 'enabled' AND version = ?)").join(' AND ') || '1',
  params: refs.flatMap((r) => [r.id, userId, r.version]),
});

/**
 * The owner's explicit approval (the route requires a re-authenticated owner session). Bound to the exact payload
 * revision the owner was shown (F10.12: its single-use approval token, consumed by this approval; or, in the transition
 * release, the payload hash), to this session lineage, to the current permission versions, and to an expiry. The stored
 * payload is re-checked against payload_hash and payload_mac first, and the approval copies the action's payload_mac.
 */
export async function approveAction(
  ctx: ActionContext,
  id: string,
  input: ({ approvalToken: string; payloadHash?: undefined } | { payloadHash: string; approvalToken?: undefined }) & { sessionLineage: string },
): Promise<ActionInfo> {
  await requireActive(ctx.db, ctx.forcedOff ?? [], 'action_execution'); // frozen: nothing is approved
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  if (row.status !== 'awaiting_approval') throw new AppError(409, 'action_not_awaiting_approval', 'This action is not waiting for approval.');
  const stale = () => new AppError(409, 'payload_changed', 'The action changed after you reviewed it. Review it again before approving.');
  const byToken = input.approvalToken !== undefined;
  if (byToken ? !sameSecret(input.approvalToken, row.approval_token) : !sameSecret(input.payloadHash ?? null, row.payload_hash)) throw stale();
  if (!(await payloadBindingHolds(ctx, row))) throw new AppError(409, 'action_not_approvable', 'This action cannot be approved: its stored payload does not match its record.');
  const refs: PermissionRef[] = [];
  for (const capability of executionCapabilities(def)) {
    const found = await findEnabledPermission(ctx.db, ctx.userId, capability, def.resource);
    if (!found) throw permissionDenied(capability, def.resource);
    refs.push(found);
  }
  const approvalId = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + ctx.policy.approvalTtlMs).toISOString();
  const perms = gatedPermissionCondition(refs, ctx.userId);
  // The token (or, transition release, hash) the owner presented and the hashes just re-checked, all in the SAME atomic
  // statements: a concurrent payload change, approval or token use makes this one write nothing.
  const presented = byToken ? { sql: 'approval_token = ?', value: input.approvalToken } : { sql: 'approval_token IS ?', value: row.approval_token };
  // (IS, not =: a purged payload_hash is NULL; payloadBindingHolds above then required the keyed hash.)
  const bound = `revision = ? AND status = 'awaiting_approval' AND payload_hash IS ? AND payload_mac IS ? AND (payload_hash IS NOT NULL OR payload_mac IS NOT NULL) AND ${presented.sql}`;
  const boundParams: SqlValue[] = [row.revision, row.payload_hash, row.payload_mac, presented.value];
  const still = `EXISTS (SELECT 1 FROM action_requests WHERE id = ? AND ${bound}) AND ${perms.sql}`;
  const changed = await transition(
    ctx,
    row,
    { status: 'approved', approval_id: approvalId, approval_token: null },
    'action.approved',
    { approvalId, binding: byToken ? 'approval_token' : 'payload_hash', ...payloadRef(row.payload_mac, row.payload_hash), expiresAt: expires },
    () => [
      {
        sql: `INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, payload_mac, permissions, created_at, expires_at)
              SELECT ?, ?, ?, ?, ?, (SELECT payload_mac FROM action_requests WHERE id = ?), ?, ?, ? WHERE ${still}`,
        params: [approvalId, id, ctx.userId, input.sessionLineage, row.payload_hash, id, JSON.stringify(refs), ts, expires, id, ...boundParams, ...perms.params],
      },
    ],
    () => ({ sql: `payload_hash IS ? AND payload_mac IS ? AND (payload_hash IS NOT NULL OR payload_mac IS NOT NULL) AND ${presented.sql} AND ${perms.sql}`, params: [row.payload_hash, row.payload_mac, presented.value, ...perms.params] }),
  );
  if (!changed) throw conflict();
  return getAction(ctx, id);
}

export async function rejectAction(ctx: ActionContext, id: string): Promise<ActionInfo> {
  const row = await load(ctx, id);
  if (row.status !== 'awaiting_approval') throw new AppError(409, 'action_not_awaiting_approval', 'This action is not waiting for approval.');
  if (!(await transition(ctx, row, { status: 'rejected' }, 'action.rejected', {}))) throw conflict();
  return getAction(ctx, id);
}

export async function cancelAction(ctx: ActionContext, id: string): Promise<ActionInfo> {
  const row = await load(ctx, id);
  if (!isPreExecution(row.status)) throw new AppError(409, 'action_not_cancellable', 'This action can no longer be cancelled.');
  if (!(await transition(ctx, row, { status: 'cancelled', error_code: 'cancelled_by_owner' }, 'action.cancelled', { reason: 'owner' }))) throw conflict();
  return getAction(ctx, id);
}

/** The idempotency key handed to the executor: derived from the action and its single-use approval. */
async function idempotencyKey(actionId: string, approvalId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`evie.action-execution.v1\n${actionId}\n${approvalId}`)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Executes an approved action at most once. Before anything runs, in this order:
 *   1. the action_execution emergency switch (F2.7);
 *   2. the approval: this action's, unconsumed, unexpired, for the current payload, from this session lineage;
 *   3. every permission execution needs, still enabled at the version approved (a change cancels the action);
 *   4. the CLAIM, one atomic batch that re-checks all of the above in SQL (plus the switch, and that the approving
 *      session lineage still has a live session), consumes the approval, moves the action to `executing` and creates the
 *      execution record with its idempotency key and lease. Only the request whose claim committed continues;
 *   5. the switch once more, immediately before the executor runs (switched off in between: nothing runs, and the
 *      action fails as "stopped before execution", which is certain because nothing was attempted).
 * Then the executor runs once, under the idempotency key:
 *   - success: completed; an expected failure (ActionFailure, certainly no effect): failed;
 *   - anything else: the outcome is UNKNOWN. The executor is asked what happened under the key; applied or not applied
 *     settles it, otherwise the action waits for the owner to reconcile it. It is never run again.
 */
export async function executeAction(ctx: ActionContext, id: string, input: { approvalId: string; sessionLineage: string }): Promise<ActionInfo> {
  await claimExecution(ctx, id, input);
  return runClaimed(ctx, id);
}

/** Steps 1 to 4 above: everything up to and including the atomic claim. Nothing has run when this returns. */
export async function claimExecution(ctx: ActionContext, id: string, input: { approvalId: string; sessionLineage: string }): Promise<void> {
  // F2.7: frozen means nothing runs. The action and its approval are left exactly as they are.
  await requireActive(ctx.db, ctx.forcedOff ?? [], 'action_execution');
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  if (row.status === 'cancelled' && row.error_code === 'permission_changed' && row.approval_id === input.approvalId) throw permissionChanged();
  if (row.status !== 'approved' || row.approval_id !== input.approvalId) {
    throw new AppError(409, 'action_not_executable', 'This approval cannot be used: the action is not approved with it (already used, changed, or never approved).');
  }
  const approval = await ctx.db.first<ApprovalRow>(
    'SELECT id, action_id, session_lineage, payload_hash, payload_mac, permissions, expires_at, consumed_at FROM action_approvals WHERE id = ? AND action_id = ? AND user_id = ?',
    [input.approvalId, id, ctx.userId],
  );
  if (!approval || approval.consumed_at !== null || approval.payload_hash !== row.payload_hash || approval.payload_mac !== row.payload_mac) {
    throw new AppError(409, 'action_not_executable', 'This approval cannot be used.');
  }
  // F10.12: the stored payload must still be exactly the approved one (recomputed, never taken from the request).
  if (!(await payloadBindingHolds(ctx, row))) throw new AppError(409, 'action_not_executable', 'This approval cannot be used: the stored payload does not match what was approved.');
  if (approval.session_lineage !== input.sessionLineage) {
    throw new AppError(403, 'approval_session_mismatch', 'This action was approved on another device. Approve it again here to run it.');
  }
  if (Date.parse(approval.expires_at) <= ctx.now.getTime()) {
    await transition(ctx, row, { status: 'expired', error_code: 'approval_expired' }, 'action.approval_expired', { approvalId: approval.id });
    throw new AppError(409, 'approval_expired', 'The approval has expired. Review and approve the action again.');
  }
  const refs = JSON.parse(approval.permissions) as PermissionRef[];
  const changed = await changedPermission(ctx, refs);
  if (changed) {
    await transition(ctx, row, { status: 'cancelled', error_code: 'permission_changed' }, 'action.cancelled', { reason: 'permission_changed', capability: changed.capability });
    throw permissionChanged();
  }

  // The claim: consume the approval, start execution and record it, in ONE batch that re-checks everything in SQL.
  const ts = ctx.now.toISOString();
  const perms = gatedPermissionCondition(refs, ctx.userId); // permissions AND the action_execution switch, atomically
  const liveSession = 'SELECT 1 FROM sessions WHERE user_id = ? AND lineage_id = ? AND expires_at > ?';
  const session = { sql: `EXISTS (${liveSession})`, params: [ctx.userId, input.sessionLineage, ts] as SqlValue[] };
  const key = await idempotencyKey(id, approval.id);
  const executionId = crypto.randomUUID();
  let claimed = '';
  const started = await transition(
    ctx,
    row,
    { status: 'executing' },
    'action.execution_started',
    { approvalId: approval.id, executionId, executor: def.executor.kind },
    (claim) => {
      claimed = claim;
      return [
        {
          sql: `UPDATE action_approvals SET consumed_at = ?, consumed_claim = ?
                WHERE id = ? AND action_id = ? AND user_id = ? AND consumed_at IS NULL AND expires_at > ? AND session_lineage = ?
                AND payload_hash IS (SELECT payload_hash FROM action_requests WHERE id = ? AND status = 'approved' AND approval_id = ? AND revision = ?)
                AND (payload_hash IS NOT NULL OR payload_mac IS NOT NULL)
                AND payload_mac IS (SELECT payload_mac FROM action_requests WHERE id = ? AND status = 'approved' AND approval_id = ? AND revision = ?)
                AND payload_mac IS ?
                AND ${perms.sql} AND ${session.sql}`,
          params: [ts, claim, approval.id, id, ctx.userId, ts, input.sessionLineage, id, approval.id, row.revision, id, approval.id, row.revision, row.payload_mac, ...perms.params, ...session.params],
        },
        {
          sql: `INSERT INTO action_executions (id, action_id, approval_id, user_id, idempotency_key, executor, state, started_at, lease_until, updated_at)
                SELECT ?, ?, ?, ?, ?, ?, 'started', ?, ?, ? WHERE EXISTS (SELECT 1 FROM action_approvals WHERE id = ? AND consumed_claim = ?)`,
          params: [executionId, id, approval.id, ctx.userId, key, def.executor.kind, ts, new Date(ctx.now.getTime() + EXECUTION_LEASE_MS).toISOString(), ts, approval.id, claim],
        },
      ];
    },
    (claim) => ({ sql: 'EXISTS (SELECT 1 FROM action_approvals WHERE id = ? AND consumed_claim = ?)', params: [approval.id, claim] }),
  );
  if (!started || !(await ctx.db.first('SELECT id FROM action_approvals WHERE id = ? AND consumed_claim = ?', [approval.id, claimed]))) {
    if (!(await ctx.db.first(liveSession, session.params))) {
      throw new AppError(401, 'invalid_session', 'Your session ended before the action could run. Sign in, then approve it again.');
    }
    throw new AppError(409, 'action_not_executable', 'This approval was already used or is no longer valid.');
  }
}

/** Step 5 and the execution: runs the executor for a claimed action at most once. */
export async function runClaimed(ctx: ActionContext, id: string): Promise<ActionInfo> {
  const executing = (await (await readerFor(ctx.db, ctx.userId)).openOne('action_requests', await ctx.db.first<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM action_requests WHERE id = ? AND user_id = ?`, [id, ctx.userId])))!;
  const execution = (await ctx.db.first<ExecutionRow>(`SELECT ${EXECUTION_COLUMNS} FROM action_executions WHERE action_id = ?`, [id]))!;
  if (executing.status !== 'executing' || execution.state !== 'started') return getAction(ctx, id);
  const def = definitionOf(executing.type);

  // Immediately before the effect: the emergency switch once more.
  if (!(await isActive(ctx.db, ctx.forcedOff ?? [], 'action_execution'))) {
    await finish(ctx, executing, execution, 'failed', { status: 'failed', error_code: 'stopped_before_execution' }, 'action.execution_failed', { errorCode: 'stopped_before_execution' });
    return getAction(ctx, id);
  }

  // F10.12: once more, immediately before the effect, the stored payload against its hashes (certain: nothing ran).
  if (!(await payloadBindingHolds(ctx, executing))) {
    await finish(ctx, executing, execution, 'failed', { status: 'failed', error_code: 'payload_binding_failed' }, 'action.execution_failed', { errorCode: 'payload_binding_failed' });
    return getAction(ctx, id);
  }
  const payload = JSON.parse(executing.payload) as Record<string, unknown>;
  let result: Record<string, unknown> | undefined;
  let failure: string | undefined;
  let unknown = false;
  try {
    result = await def.executor.perform({ db: ctx.db, userId: ctx.userId, now: ctx.now }, execution.idempotency_key, payload);
  } catch (error) {
    if (error instanceof ActionFailure) failure = error.code;
    else unknown = true;
  }
  if (unknown) {
    await resolveUncertain(ctx, executing, execution, 'executor_error');
    return getAction(ctx, id);
  }
  const done = failure
    ? await finish(ctx, executing, execution, 'failed', { status: 'failed', error_code: failure }, 'action.execution_failed', { errorCode: failure })
    : await finish(ctx, executing, execution, 'succeeded', { status: 'completed', result: JSON.stringify(result ?? {}) }, 'action.execution_succeeded', {});
  if (!done) throw conflict();
  return getAction(ctx, id);
}

/** Ends an execution: the action's final transition and the execution record, in one batch. */
function finish(
  ctx: ActionContext,
  row: ActionRow,
  execution: ExecutionRow,
  state: ExecutionRow['state'],
  changes: Changes,
  event: string,
  metadata: Record<string, unknown>,
): Promise<boolean> {
  const ts = ctx.now.toISOString();
  return transition(ctx, row, changes, event, { executionId: execution.id, ...metadata }, () => [
    {
      sql: `UPDATE action_executions SET state = ?, outcome_code = ?, finished_at = ?, updated_at = ?
            WHERE id = ? AND state = ? AND EXISTS (SELECT 1 FROM action_requests WHERE id = ? AND revision = ? AND status = 'executing')`,
      params: [state, changes.error_code ?? (state === 'reconciled_completed' ? 'reconciled_applied' : null), ts, ts, execution.id, execution.state, row.id, row.revision],
    },
  ]);
}

/**
 * The outcome of an execution is unknown (interrupted, or the executor failed in an unknown way). Ask the executor what
 * happened under the idempotency key: applied -> completed, not applied -> failed; unknown -> the owner must reconcile.
 * Nothing is ever executed again.
 */
async function resolveUncertain(ctx: ActionContext, row: ActionRow, execution: ExecutionRow, cause: 'interrupted' | 'executor_error'): Promise<void> {
  const def = definitionOf(row.type);
  let effect: EffectState = 'unknown';
  try {
    effect = await def.executor.lookup({ db: ctx.db, userId: ctx.userId, now: ctx.now }, execution.idempotency_key, JSON.parse(row.payload) as Record<string, unknown>);
  } catch {
    effect = 'unknown';
  }
  if (effect === 'applied') {
    await finish(ctx, row, execution, 'reconciled_completed', { status: 'completed', result: JSON.stringify({ reconciled: true }) }, 'action.reconciled', { cause, outcome: 'applied', by: 'executor_lookup' });
  } else if (effect === 'not_applied') {
    await finish(ctx, row, execution, 'reconciled_not_completed', { status: 'failed', error_code: `${cause}_not_applied` }, 'action.reconciled', { cause, outcome: 'not_applied', by: 'executor_lookup' });
  } else {
    // The action stays `executing`; the record says why, and the owner decides. Audited once.
    const ts = ctx.now.toISOString();
    await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
      const audit = await link.insert(
        { userId: ctx.userId, event: 'action.reconciliation_required', entityType: 'action', entityId: row.id, metadata: { type: row.type, executionId: execution.id, cause } },
        ctx.now,
        { condition: { sql: "EXISTS (SELECT 1 FROM action_executions WHERE id = ? AND state = 'uncertain' AND outcome_code = ?)", params: [execution.id, cause] } },
      );
      return {
        statements: [
          { sql: "UPDATE action_executions SET state = 'uncertain', outcome_code = ?, updated_at = ? WHERE id = ? AND state = 'started'", params: [cause, ts, execution.id] },
          audit.statement,
        ],
        result: undefined,
      };
    });
  }
}

/**
 * The owner settles an uncertain outcome (the route requires a re-authenticated owner): it happened (completed) or it
 * did not (failed). Recorded, audited, and never executed again; to try again, the owner approves a new action.
 */
export async function reconcileAction(ctx: ActionContext, id: string, outcome: 'completed' | 'not_completed'): Promise<ActionInfo> {
  const row = await load(ctx, id);
  const execution = await ctx.db.first<ExecutionRow>(`SELECT ${EXECUTION_COLUMNS} FROM action_executions WHERE action_id = ?`, [id]);
  if (row.status !== 'executing' || execution?.state !== 'uncertain') throw new AppError(409, 'not_reconcilable', 'This action does not need reconciliation.');
  const ok =
    outcome === 'completed'
      ? await finish(ctx, row, execution, 'reconciled_completed', { status: 'completed', result: JSON.stringify({ reconciled: true }) }, 'action.reconciled', { outcome: 'applied', by: 'owner' })
      : await finish(ctx, row, execution, 'reconciled_not_completed', { status: 'failed', error_code: 'reconciled_not_completed' }, 'action.reconciled', { outcome: 'not_applied', by: 'owner' });
  if (!ok) throw conflict();
  return getAction(ctx, id);
}
