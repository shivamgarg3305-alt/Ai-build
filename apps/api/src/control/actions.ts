// Action authorization lifecycle (F2.6).
//
//   proposed -> prepared -> awaiting_approval -> approved | rejected -> executing -> completed | failed
//   (cancelled | expired before execution; a payload change returns to 'prepared' and drops any approval)
//
// Rules, each enforced in code AND by migration 0011's triggers:
//   * preparing validates and describes an action; it NEVER executes it;
//   * approval is explicit, from the owner's re-authenticated session, for the exact payload the owner saw (its hash);
//   * the approval records the approving session lineage, the versions of the permissions execution needs, and expiry;
//   * any payload change invalidates the approval; approvals are single-use (consumed atomically, never cleared);
//   * execution re-checks, in the SAME atomic statement that consumes the approval, that the approval is unexpired,
//     unconsumed, from this session lineage, for this payload, and that every needed permission is still enabled at the
//     approved version; so a revocation, an expiry or a concurrent execution always wins over execution;
//   * every transition is a compare-and-swap on `revision`, written in one batch with its audit-chain entry.
//
// F2.6 has NO external integrations: the only executors are internal (the owner's own preferences). Messages, files,
// e-mail and web content are data: nothing they contain can reach this module as an approval or a permission.
import { PREFERENCE_MAX_COUNT, PREFERENCE_MAX_CHARS, type ActionInfo, type Capability, type PermissionResource } from '@assistant/shared';
import { z } from 'zod';
import { screenInstruction } from '../assistant/guard';
import { addPreference, countPreferences, removePreference } from '../assistant/store';
import { withAuditChain } from '../auth/audit';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { requireActive, sqlActive } from '../security/switches';
import { AppError } from '../errors';
import { findEnabledPermission, permissionDenied, requirePermission, type PermissionRef } from './permissions';

// ---- registry ------------------------------------------------------------------------------------------------------

interface ExecContext {
  db: Database;
  userId: string;
  now: Date;
}

interface ActionDefinition {
  type: string;
  resource: PermissionResource;
  /** Deletes the owner's data: execution also needs the 'delete' capability. */
  destructive: boolean;
  payload: z.ZodType<Record<string, unknown>>;
  summarize(payload: Record<string, unknown>): string;
  /** Internal effect only (F2.6). Throws ActionFailure for an expected failure. */
  execute(ctx: ExecContext, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
}

class ActionFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const REGISTRY: Record<string, ActionDefinition> = {
  'preference.add': {
    type: 'preference.add',
    resource: 'preferences',
    destructive: false,
    payload: z.strictObject({ text: z.string().trim().min(1).max(PREFERENCE_MAX_CHARS) }),
    summarize: (p) => `Add the preference: "${String(p['text'])}"`,
    async execute({ db, userId, now }, p) {
      const text = String(p['text']);
      if (!screenInstruction(text).ok) throw new ActionFailure('instruction_conflict');
      if ((await countPreferences(db, userId)) >= PREFERENCE_MAX_COUNT) throw new ActionFailure('preference_limit_reached');
      const preference = await addPreference(db, userId, text, now);
      return { preferenceId: preference.id };
    },
  },
  'preference.remove': {
    type: 'preference.remove',
    resource: 'preferences',
    destructive: true,
    payload: z.strictObject({ preferenceId: z.string().uuid() }),
    summarize: (p) => `Remove the preference ${String(p['preferenceId'])}`,
    async execute({ db, userId }, p) {
      if (!(await removePreference(db, userId, String(p['preferenceId'])))) throw new ActionFailure('not_found');
      return { removed: true };
    },
  },
};

const definitionOf = (type: string): ActionDefinition => {
  const def = REGISTRY[type];
  if (!def) throw new AppError(400, 'unknown_action_type', 'This action type does not exist.');
  return def;
};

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

/** SHA-256 of the domain-separated, canonical (sorted-key) form of type, resource and payload. */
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
  payload_hash: string;
  summary: string;
  approval_id: string | null;
  error_code: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface ApprovalRow {
  id: string;
  action_id: string;
  session_lineage: string;
  payload_hash: string;
  permissions: string;
  expires_at: string;
  consumed_at: string | null;
}

const ACTION_COLUMNS = 'id, user_id, type, resource, origin, status, payload, payload_hash, summary, approval_id, error_code, revision, created_at, updated_at, expires_at';

async function infoOf(db: Database, row: ActionRow): Promise<ActionInfo> {
  const approval = row.approval_id ? await db.first<{ id: string; expires_at: string }>('SELECT id, expires_at FROM action_approvals WHERE id = ?', [row.approval_id]) : null;
  const def = REGISTRY[row.type];
  return {
    id: row.id,
    type: row.type,
    resource: row.resource,
    origin: row.origin,
    status: row.status,
    summary: row.summary,
    payloadHash: row.payload_hash,
    requires: def ? executionCapabilities(def) : ['execute'],
    approval: approval ? { id: approval.id, expiresAt: approval.expires_at } : null,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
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
const conflict = (message = 'The action changed while this request was being handled. Reload and try again.') => new AppError(409, 'action_conflict', message);
const PRE_EXECUTION = ['proposed', 'prepared', 'awaiting_approval', 'approved'] as const;
const isPreExecution = (status: string) => (PRE_EXECUTION as readonly string[]).includes(status);

/** The owner's action, expiring it first if its time is up. Another owner's action reads exactly like a missing one. */
async function load(ctx: ActionContext, id: string): Promise<ActionRow> {
  const row = await ctx.db.first<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM action_requests WHERE id = ? AND user_id = ?`, [id, ctx.userId]);
  if (!row) throw notFound();
  if (isPreExecution(row.status) && Date.parse(row.expires_at) <= ctx.now.getTime()) {
    await transition(ctx, row, { status: 'expired', error_code: 'action_expired' }, 'action.expired', {});
    return (await ctx.db.first<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM action_requests WHERE id = ?`, [id]))!;
  }
  return row;
}

export async function getAction(ctx: ActionContext, id: string): Promise<ActionInfo> {
  return infoOf(ctx.db, await load(ctx, id));
}

export async function listActions(ctx: ActionContext): Promise<ActionInfo[]> {
  const rows = await ctx.db.all<{ id: string }>('SELECT id FROM action_requests WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50', [ctx.userId]);
  return Promise.all(rows.map((r) => getAction(ctx, r.id)));
}

// ---- transitions ---------------------------------------------------------------------------------------------------

type Changes = { status: ActionInfo['status'] } & Partial<Record<'payload' | 'payload_hash' | 'summary' | 'approval_id' | 'result' | 'error_code', string | null>>;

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
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    // (A trigger refusal below aborts the whole batch: see refusedByDatabase.)
    const columns = Object.keys(changes) as (keyof Changes)[];
    const sets = columns.map((c) => `${c} = ?`).join(', ');
    const values = columns.map((c) => changes[c] ?? null);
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
export async function proposeAction(ctx: ActionContext, input: { type: string; payload: unknown }, origin: 'owner' | 'assistant'): Promise<ActionInfo> {
  const def = definitionOf(input.type);
  await requirePermission(ctx.db, ctx.userId, 'prepare', def.resource);
  const payload = parsePayload(def, input.payload);
  const hash = await payloadHash(def.type, def.resource, payload);
  const id = crypto.randomUUID();
  const ts = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + ctx.policy.actionTtlMs).toISOString();
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const audit = await link.insert({ userId: ctx.userId, event: 'action.proposed', entityType: 'action', entityId: id, metadata: { type: def.type, origin, payloadHash: hash } }, ctx.now);
    return {
      statements: [
        {
          sql: `INSERT INTO action_requests (id, user_id, type, resource, origin, status, payload, payload_hash, summary, revision, created_at, updated_at, expires_at)
                VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, 1, ?, ?, ?)`,
          params: [id, ctx.userId, def.type, def.resource, origin, JSON.stringify(payload), hash, def.summarize(payload), ts, ts, expires],
        },
        audit.statement,
      ],
      result: undefined,
    };
  }).catch(refusedByDatabase);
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
  const changed = await transition(
    ctx,
    row,
    { status: 'prepared', payload: JSON.stringify(parsed), payload_hash: hash, summary: def.summarize(parsed), approval_id: null },
    'action.payload_changed',
    { previousPayloadHash: row.payload_hash, payloadHash: hash, approvalInvalidated: row.approval_id !== null },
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
 * The owner's explicit approval (the route requires a re-authenticated owner session). Bound to the exact payload hash
 * the owner was shown, to this session lineage, to the current permission versions, and to an expiry.
 */
export async function approveAction(ctx: ActionContext, id: string, input: { payloadHash: string; sessionLineage: string }): Promise<ActionInfo> {
  await requireActive(ctx.db, ctx.forcedOff ?? [], 'action_execution'); // frozen: nothing is approved
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  if (row.status !== 'awaiting_approval') throw new AppError(409, 'action_not_awaiting_approval', 'This action is not waiting for approval.');
  if (input.payloadHash !== row.payload_hash) throw new AppError(409, 'payload_changed', 'The action changed after you reviewed it. Review it again before approving.');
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
  const still = `EXISTS (SELECT 1 FROM action_requests WHERE id = ? AND revision = ? AND status = 'awaiting_approval' AND payload_hash = ?) AND ${perms.sql}`;
  const changed = await transition(
    ctx,
    row,
    { status: 'approved', approval_id: approvalId },
    'action.approved',
    { approvalId, payloadHash: row.payload_hash, expiresAt: expires },
    () => [
      {
        sql: `INSERT INTO action_approvals (id, action_id, user_id, session_lineage, payload_hash, permissions, created_at, expires_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${still}`,
        params: [approvalId, id, ctx.userId, input.sessionLineage, row.payload_hash, JSON.stringify(refs), ts, expires, id, row.revision, row.payload_hash, ...perms.params],
      },
    ],
    () => ({ sql: `payload_hash = ? AND ${perms.sql}`, params: [input.payloadHash, ...perms.params] }),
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

/**
 * Executes an approved action exactly once. The approval is consumed in the same atomic batch that moves the action to
 * 'executing', under every check (unconsumed, unexpired, same session lineage, same payload, permissions still enabled
 * at the approved versions). Only the request whose claim committed runs the executor.
 */
export async function executeAction(ctx: ActionContext, id: string, input: { approvalId: string; sessionLineage: string }): Promise<ActionInfo> {
  // F2.7: frozen means nothing runs. The action and its approval are left exactly as they are.
  await requireActive(ctx.db, ctx.forcedOff ?? [], 'action_execution');
  const row = await load(ctx, id);
  const def = definitionOf(row.type);
  if (row.status !== 'approved' || row.approval_id !== input.approvalId) {
    throw new AppError(409, 'action_not_executable', 'This approval cannot be used: the action is not approved with it (already used, changed, or never approved).');
  }
  const approval = await ctx.db.first<ApprovalRow>(
    'SELECT id, action_id, session_lineage, payload_hash, permissions, expires_at, consumed_at FROM action_approvals WHERE id = ? AND action_id = ? AND user_id = ?',
    [input.approvalId, id, ctx.userId],
  );
  if (!approval || approval.consumed_at !== null || approval.payload_hash !== row.payload_hash) throw new AppError(409, 'action_not_executable', 'This approval cannot be used.');
  if (approval.session_lineage !== input.sessionLineage) {
    throw new AppError(403, 'approval_session_mismatch', 'This action was approved on another device. Approve it again here to run it.');
  }
  if (Date.parse(approval.expires_at) <= ctx.now.getTime()) {
    await transition(ctx, row, { status: 'expired', error_code: 'approval_expired' }, 'action.approval_expired', { approvalId: approval.id });
    throw new AppError(409, 'approval_expired', 'The approval has expired. Review and approve the action again.');
  }
  const refs = JSON.parse(approval.permissions) as PermissionRef[];
  for (const ref of refs) {
    const now = await ctx.db.first<{ state: string; version: number }>('SELECT state, version FROM owner_permissions WHERE id = ? AND user_id = ?', [ref.id, ctx.userId]);
    if (!now || now.state !== 'enabled' || now.version !== ref.version) {
      await transition(ctx, row, { status: 'cancelled', error_code: 'permission_changed' }, 'action.cancelled', { reason: 'permission_changed', capability: ref.capability });
      throw new AppError(403, 'permission_changed', 'A permission this action needed was changed or revoked after approval. The action was cancelled.');
    }
  }

  // The claim: consume the approval and start execution in ONE batch, re-checking everything in SQL.
  const ts = ctx.now.toISOString();
  const perms = gatedPermissionCondition(refs, ctx.userId); // permissions AND the action_execution switch, atomically
  let claimed = '';
  const started = await transition(
    ctx,
    row,
    { status: 'executing' },
    'action.execution_started',
    { approvalId: approval.id },
    (claim) => {
      claimed = claim;
      return [
        {
          sql: `UPDATE action_approvals SET consumed_at = ?, consumed_claim = ?
                WHERE id = ? AND action_id = ? AND user_id = ? AND consumed_at IS NULL AND expires_at > ? AND session_lineage = ?
                AND payload_hash = (SELECT payload_hash FROM action_requests WHERE id = ? AND status = 'approved' AND approval_id = ? AND revision = ?)
                AND ${perms.sql}`,
          params: [ts, claim, approval.id, id, ctx.userId, ts, input.sessionLineage, id, approval.id, row.revision, ...perms.params],
        },
      ];
    },
    (claim) => ({ sql: 'EXISTS (SELECT 1 FROM action_approvals WHERE id = ? AND consumed_claim = ?)', params: [approval.id, claim] }),
  );
  if (!started || !(await ctx.db.first('SELECT id FROM action_approvals WHERE id = ? AND consumed_claim = ?', [approval.id, claimed]))) {
    throw new AppError(409, 'action_not_executable', 'This approval was already used or is no longer valid.');
  }

  // Exactly one request reaches this point for a given approval.
  const executing = (await ctx.db.first<ActionRow>(`SELECT ${ACTION_COLUMNS} FROM action_requests WHERE id = ?`, [id]))!;
  let result: Record<string, unknown> | undefined;
  let failure: string | undefined;
  try {
    result = await def.execute({ db: ctx.db, userId: ctx.userId, now: ctx.now }, JSON.parse(executing.payload) as Record<string, unknown>);
  } catch (error) {
    failure = error instanceof ActionFailure ? error.code : 'execution_error';
  }
  const done = failure
    ? await transition(ctx, executing, { status: 'failed', error_code: failure }, 'action.execution_failed', { errorCode: failure })
    : await transition(ctx, executing, { status: 'completed', result: JSON.stringify(result ?? {}) }, 'action.execution_succeeded', {});
  if (!done) throw conflict();
  return getAction(ctx, id);
}
