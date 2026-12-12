// The integration framework (F8). Provider-independent: everything here works through the IntegrationProvider
// interface (providers.ts), and F8 registers local mock providers only.
//
//   identity      one live connection per provider for the single owner (unique index); disconnected is terminal and a
//                 later connection is a new row with a new id.
//   authorisation connecting, reconnecting and granting need the owner's re-authenticated session; nothing connects or
//                 grants itself. A new connection has NO permissions: each capability on each scope is granted
//                 separately (F2.6 owner_permissions, exact resource `integration.<provider>.<scope>`, no wildcard).
//   boundaries    read (import), analyse (deterministic summary of imported data), prepare (an unsent preview) and
//                 execute. No provider supports execute in F8: it cannot be granted and there is no code path for it.
//   switch        the F2.7 `integrations` emergency switch (off by default) gates every operation that touches a
//                 provider or uses integration data, and the database re-checks it inside the statements that connect
//                 and import. Disconnecting, revoking, excluding and deleting always remain possible.
//   credentials   only an opaque reference is stored; the API shows a fingerprint and the expiry, never the reference.
//   health        a check asks the provider whether the credential is still honoured. Expired and rejected move the
//                 connection to `expired` / `error` (audited, one notification) and stop imports until reconnection.
//   imports       every record is classified `imported`, keeps its source, external id, retrieval time and content hash,
//                 is cleaned, bounded and screened as untrusted (screen.ts). Nothing is ever turned into a memory or a
//                 life record automatically: the owner may propose a record as a memory CANDIDATE, which still needs
//                 the owner's confirmation in Memory. Deleting a record erases it (tombstone) and it is not re-imported.
//   availability  (R7) a provider that cannot be reached is not a credential problem: the connection stays connected,
//                 its permissions are unchanged, and the failure is recorded as the connection's health (audited); the
//                 next successful check or import clears it. The Integrations card and the Today briefing report it.
//   declarations  (R7) each scope declares the one record kind it yields; anything else an adapter returns is rejected
//                 and counted, never stored. Repeated external ids in one response are counted and considered once.
//   history       (R7) the access history of a provider is read from the audit chain: ids, scopes and counts only.
//   audit         every connection and permission change, import, record exclusion or deletion is written in one batch
//                 with its F2.5 audit-chain entry. Audit metadata holds ids and counts, never imported content.
import {
  INTEGRATION_CATALOGUE,
  integrationResource,
  type IntegrationAccessEntry,
  type IntegrationAnalysis,
  type IntegrationFailureCode,
  type IntegrationCapability,
  type IntegrationInfo,
  type IntegrationProviderId,
  type ImportResult,
  type ImportedRecord,
  type MemoryCategory,
} from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { findEnabledPermission, permissionDenied, revokePermission, setPermission, type GrantInfo } from '../control/permissions';
import { sealerFor } from '../crypto/dual-write';
import { journaledDeletion } from '../journal/deletion-journal';
import { readerFor } from '../crypto/encrypted-read';
import { integrationContentUnchanged, integrationIdentityCondition, lookupIntegrationRecords } from '../crypto/keyed-lookup';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { AppError } from '../errors';
import { createMemory } from '../memory/vault';
import { getPreferences, notify, type Signal } from '../notifications/service';
import { DEFAULT_PROACTIVE } from '@assistant/shared';
import { capabilityDisabled, isActive, requireActive, sqlActive } from '../security/switches';
import { ProviderCredentialError, ProviderUnavailableError, providerOf, simulateOutage, simulateStatement, type IntegrationProvider } from './providers';
import { BODY_MAX, TITLE_MAX, cleanText, screenImported } from './screen';

export interface IntegrationContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
  forcedOff: readonly EmergencySwitchName[];
}

interface ConnectionRow {
  id: string;
  provider: IntegrationProviderId;
  status: 'connected' | 'expired' | 'error' | 'disconnected';
  credential_ref: string | null;
  credential_expires_at: string | null;
  error_code: string | null;
  last_checked_at: string | null;
  last_import_at: string | null;
  version: number;
  connected_at: string;
  failure_code: IntegrationFailureCode | null;
  last_failure_at: string | null;
  consecutive_failures: number;
}

interface RecordRow {
  id: string;
  connection_id: string;
  provider: IntegrationProviderId;
  scope: string;
  kind: 'event' | 'note';
  external_id: string;
  title: string;
  body: string;
  occurred_at: string | null;
  retrieved_at: string;
  content_hash: string | null;
  screening: 'clean' | 'quarantined';
  screening_rule: string | null;
  supersedes: string | null;
  status: 'available' | 'superseded' | 'deleted';
  excluded: number;
  memory_id: string | null;
}

const CONNECTION_COLUMNS = 'id, provider, status, credential_ref, credential_expires_at, error_code, last_checked_at, last_import_at, version, connected_at, failure_code, last_failure_at, consecutive_failures';
const RECORD_COLUMNS = 'id, connection_id, provider, scope, kind, external_id, title, body, occurred_at, retrieved_at, content_hash, screening, screening_rule, supersedes, status, excluded, memory_id';

const SWITCH: EmergencySwitchName = 'integrations';
const notFound = () => AppError.notFound('Integration not found.');
const conflict = () => new AppError(409, 'integration_conflict', 'This connection was changed by another request. Reload and try again.');

function providerFor(id: string): IntegrationProvider {
  const provider = providerOf(id);
  if (!provider) throw notFound();
  return provider;
}

function scopeOf(provider: IntegrationProvider, scope: string) {
  const def = provider.definition.scopes.find((s) => s.id === scope);
  if (!def) throw AppError.validation([{ path: 'scope', message: `${provider.definition.label} has no scope "${scope}".` }]);
  return def;
}

async function liveConnection(db: Database, userId: string, provider: string): Promise<ConnectionRow | null> {
  // F10.8: the credential reference from its copy while encrypted reads are on.
  return (await readerFor(db, userId)).openOne('integration_connections', await db.first<ConnectionRow>(`SELECT ${CONNECTION_COLUMNS} FROM integration_connections WHERE user_id = ? AND provider = ? AND status <> 'disconnected'`, [userId, provider]));
}

async function requireConnected(ctx: IntegrationContext, provider: IntegrationProvider): Promise<ConnectionRow> {
  const row = await liveConnection(ctx.db, ctx.userId, provider.definition.id);
  if (!row) throw new AppError(409, 'integration_not_connected', `${provider.definition.label} is not connected.`);
  if (row.status === 'expired') throw new AppError(409, 'integration_expired', `${provider.definition.label}'s authorisation has expired. Reconnect it to continue.`);
  if (row.status === 'error') throw new AppError(409, 'integration_error', `${provider.definition.label} rejected EVIE's access. Reconnect it, or disconnect it.`);
  return row;
}

/** Non-reversible fingerprint of the credential reference: enough to tell two credentials apart, nothing more. */
async function fingerprint(ref: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`evie.integration-credential.v1\n${ref}`)));
  return Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
}

const sha256Hex = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

/** One audited batch, conditional on the claim written by `statements` into the named connection. */
async function auditedConnection(ctx: IntegrationContext, connectionId: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<boolean> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: 'integration', entityId: connectionId, metadata },
      ctx.now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM integration_connections WHERE id = ? AND last_claim = ?)', params: [connectionId, claim] } },
    );
    return { statements: [...build(claim), audit.statement], result: audit.id };
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/integrations_disabled/.test(message)) throw capabilityDisabled(SWITCH);
    if (/UNIQUE constraint failed|invalid_integration_change/.test(message)) throw conflict();
    throw error;
  });
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** Statements revoking every live grant of a provider (disconnect, and leftovers when a new connection starts). */
async function revokeGrantStatements(ctx: IntegrationContext, provider: IntegrationProviderId, claim: string): Promise<{ statements: SqlStatement[]; ids: string[] }> {
  const rows = await ctx.db.all<{ id: string; version: number }>(
    "SELECT id, version FROM owner_permissions WHERE user_id = ? AND resource LIKE ? AND state <> 'revoked'",
    [ctx.userId, `integration.${provider}.%`],
  );
  const ts = ctx.now.toISOString();
  return {
    ids: rows.map((r) => r.id),
    statements: rows.map((r) => ({
      sql: "UPDATE owner_permissions SET state = 'revoked', version = ?, revoked_at = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ?",
      params: [r.version + 1, ts, claim, ts, r.id, ctx.userId, r.version],
    })),
  };
}

// ---- reading ----------------------------------------------------------------------------------------------------

function healthOf(row: ConnectionRow | null): IntegrationInfo['health'] {
  const failure = { failureCode: row?.failure_code ?? null, lastFailureAt: row?.last_failure_at ?? null, consecutiveFailures: row?.consecutive_failures ?? 0 };
  if (!row) return { state: 'not_connected', ...failure };
  if (row.status === 'expired') return { state: 'expired', ...failure };
  if (row.status === 'error') return { state: 'rejected', ...failure };
  if (row.failure_code) return { state: 'unavailable', ...failure };
  return { state: row.last_checked_at || row.last_import_at ? 'ok' : 'unchecked', ...failure };
}

async function infoOf(ctx: Pick<IntegrationContext, 'db' | 'userId'>, provider: IntegrationProvider): Promise<IntegrationInfo> {
  const def = provider.definition;
  const row = await liveConnection(ctx.db, ctx.userId, def.id);
  const grants = await ctx.db.all<{ id: string; capability: IntegrationCapability; resource: string; state: 'enabled' | 'disabled'; version: number; updated_at: string }>(
    "SELECT id, capability, resource, state, version, updated_at FROM owner_permissions WHERE user_id = ? AND resource LIKE ? AND state <> 'revoked' ORDER BY resource, capability",
    [ctx.userId, `integration.${def.id}.%`],
  );
  const counts = await ctx.db.first<{ available: number; quarantined: number; deleted: number }>(
    `SELECT COALESCE(SUM(status = 'available' AND screening = 'clean'), 0) AS available, COALESCE(SUM(status = 'available' AND screening = 'quarantined'), 0) AS quarantined,
            COALESCE(SUM(status = 'deleted'), 0) AS deleted FROM integration_records WHERE user_id = ? AND provider = ?`,
    [ctx.userId, def.id],
  );
  return {
    provider: def.id,
    label: def.label,
    description: def.description,
    kind: def.kind,
    scopes: def.scopes.map((s) => ({ id: s.id, label: s.label, recordKind: s.recordKind, grantable: [...s.grantable] })),
    status: row?.status ?? 'disconnected',
    credential: row?.credential_ref && row.credential_expires_at ? { fingerprint: await fingerprint(row.credential_ref), expiresAt: row.credential_expires_at } : null,
    connectionId: row?.id ?? null,
    errorCode: row?.error_code ?? null,
    connectedAt: row?.connected_at ?? null,
    lastCheckedAt: row?.last_checked_at ?? null,
    lastImportAt: row?.last_import_at ?? null,
    health: healthOf(row),
    grants: grants.map((g) => ({ id: g.id, scope: g.resource.split('.')[2]!, capability: g.capability, state: g.state, version: g.version, updatedAt: g.updated_at })),
    records: { available: counts?.available ?? 0, quarantined: counts?.quarantined ?? 0, deleted: counts?.deleted ?? 0 },
  };
}

export async function listIntegrations(ctx: IntegrationContext): Promise<{ enabled: boolean; integrations: IntegrationInfo[] }> {
  const integrations: IntegrationInfo[] = [];
  for (const def of INTEGRATION_CATALOGUE) integrations.push(await infoOf(ctx, providerFor(def.id)));
  return { enabled: await isActive(ctx.db, ctx.forcedOff, SWITCH), integrations };
}

export const getIntegration = (ctx: IntegrationContext, provider: string) => infoOf(ctx, providerFor(provider));

// ---- connection lifecycle ---------------------------------------------------------------------------------------

/** Connects a provider: a new connection with a new credential reference and NO permissions. */
export async function connect(ctx: IntegrationContext, providerId: string): Promise<IntegrationInfo> {
  const provider = providerFor(providerId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  if (await liveConnection(ctx.db, ctx.userId, provider.definition.id)) throw new AppError(409, 'already_connected', `${provider.definition.label} is already connected. Disconnect it first, or reconnect it.`);
  const id = crypto.randomUUID();
  const ref = `mock-credential:${crypto.randomUUID()}`;
  const ts = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + provider.credentialTtlMs).toISOString();
  const gate = sqlActive(SWITCH);
  const connSealer = await sealerFor(ctx.db, ctx.userId);
  const refCt = await connSealer.seal('integration_connections', 'credential_ref', { rowId: id }, ref);
  const ok = await auditedConnection(ctx, id, 'integration.connected', { provider: provider.definition.id, kind: provider.definition.kind }, (claim) => [
    {
      sql: `INSERT INTO integration_connections (id, user_id, provider, status, credential_ref, credential_expires_at, version, last_claim, connected_at, created_at, updated_at, credential_ref_ct)
            SELECT ?, ?, ?, 'connected', ?, ?, 1, ?, ?, ?, ?, ? WHERE ${gate.sql}`,
      params: [id, ctx.userId, provider.definition.id, connSealer.stored(ref), expires, claim, ts, ts, ts, refCt, ...gate.params],
    },
    provider.issue(ref, ctx.now),
  ]);
  if (!ok) throw conflict();
  // Defence in depth: a grant left over from an earlier connection (a race with a disconnect) never carries over.
  const leftovers = await ctx.db.all<{ id: string }>("SELECT id FROM owner_permissions WHERE user_id = ? AND resource LIKE ? AND state <> 'revoked'", [ctx.userId, `integration.${provider.definition.id}.%`]);
  for (const grant of leftovers) await revokePermission(ctx.db, ctx.auditKeys, ctx.userId, grant.id, ctx.now);
  return infoOf(ctx, provider);
}

/** A new credential for an expired or rejected connection (same connection, same permissions). */
export async function reconnect(ctx: IntegrationContext, providerId: string): Promise<IntegrationInfo> {
  const provider = providerFor(providerId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  const row = await liveConnection(ctx.db, ctx.userId, provider.definition.id);
  if (!row) throw new AppError(409, 'integration_not_connected', `${provider.definition.label} is not connected.`);
  if (row.status === 'connected') throw new AppError(409, 'already_connected', `${provider.definition.label} is connected and working.`);
  const ref = `mock-credential:${crypto.randomUUID()}`;
  const ts = ctx.now.toISOString();
  const connSealer = await sealerFor(ctx.db, ctx.userId);
  const refCt = await connSealer.seal('integration_connections', 'credential_ref', { rowId: row.id }, ref);
  const ok = await auditedConnection(ctx, row.id, 'integration.reconnected', { provider: provider.definition.id, from: row.status }, (claim) => [
    provider.withdraw(row.credential_ref!, ctx.now),
    provider.issue(ref, ctx.now),
    {
      sql: `UPDATE integration_connections SET status = 'connected', credential_ref = ?, credential_ref_ct = ?, credential_expires_at = ?, error_code = NULL, last_checked_at = ?, version = ?, last_claim = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND version = ? AND status = ?`,
      params: [connSealer.stored(ref), refCt, new Date(ctx.now.getTime() + provider.credentialTtlMs).toISOString(), ts, row.version + 1, claim, ts, row.id, ctx.userId, row.version, row.status],
    },
  ]);
  if (!ok) throw conflict();
  return infoOf(ctx, provider);
}

/**
 * Disconnects: the connection ends for good, its credential is withdrawn and EVERY permission for this provider is
 * revoked, in one batch. Imported records are kept (they belong to the owner) unless the owner deletes them; nothing
 * else in EVIE changes. Always possible, even while the integrations switch is off.
 */
export async function disconnect(ctx: IntegrationContext, providerId: string): Promise<IntegrationInfo> {
  const provider = providerFor(providerId);
  const row = await liveConnection(ctx.db, ctx.userId, provider.definition.id);
  if (!row) throw new AppError(409, 'integration_not_connected', `${provider.definition.label} is not connected.`);
  const ts = ctx.now.toISOString();
  const ok = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const grants = await revokeGrantStatements(ctx, provider.definition.id, claim);
    const audit = await link.insert(
      { userId: ctx.userId, event: 'integration.disconnected', entityType: 'integration', entityId: row.id, metadata: { provider: provider.definition.id, from: row.status, permissionsRevoked: grants.ids } },
      ctx.now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM integration_connections WHERE id = ? AND last_claim = ?)', params: [row.id, claim] } },
    );
    return {
      statements: [
        ...grants.statements,
        provider.withdraw(row.credential_ref!, ctx.now),
        {
          sql: `UPDATE integration_connections SET status = 'disconnected', credential_ref = NULL, credential_ref_ct = NULL, disconnected_at = ?, version = ?, last_claim = ?, updated_at = ?
                WHERE id = ? AND user_id = ? AND version = ? AND status <> 'disconnected'`,
          params: [ts, row.version + 1, claim, ts, row.id, ctx.userId, row.version],
        },
        audit.statement,
      ],
      result: audit.id,
    };
  }).then(async (auditId) => (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null);
  if (!ok) throw conflict();
  return infoOf(ctx, provider);
}

/** Moves a connected connection to expired / error after the provider refused its credential. Audited, notified. */
async function markProblem(ctx: IntegrationContext, provider: IntegrationProvider, row: ConnectionRow, state: 'expired' | 'invalid'): Promise<void> {
  const status = state === 'expired' ? 'expired' : 'error';
  const errorCode = state === 'expired' ? 'credential_expired' : 'credential_rejected';
  const ts = ctx.now.toISOString();
  const ok = await auditedConnection(ctx, row.id, state === 'expired' ? 'integration.expired' : 'integration.error', { provider: provider.definition.id, errorCode }, (claim) => [
    {
      sql: 'UPDATE integration_connections SET status = ?, error_code = ?, last_checked_at = ?, version = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ? AND status = ?',
      params: [status, errorCode, ts, row.version + 1, claim, ts, row.id, ctx.userId, row.version, 'connected'],
    },
  ]);
  if (ok) await notify(ctx, { signal: state === 'expired' ? 'connection.expired' : 'connection.invalid', ref: row.id, providerLabel: provider.definition.label });
}

/**
 * R7: records that the provider could not be reached. The status, credential and permissions are untouched; only the
 * health fields change, with an audit entry (code and count, never a response body). Best effort: if the connection
 * changed meanwhile, nothing is recorded.
 */
async function markUnavailable(ctx: IntegrationContext, provider: IntegrationProvider, row: ConnectionRow, error: unknown): Promise<IntegrationFailureCode> {
  const code: IntegrationFailureCode = error instanceof ProviderUnavailableError ? error.code : 'unexpected';
  const ts = ctx.now.toISOString();
  const ok = await auditedConnection(ctx, row.id, 'integration.unavailable', { provider: provider.definition.id, failureCode: code, consecutiveFailures: row.consecutive_failures + 1 }, (claim) => [
    {
      sql: 'UPDATE integration_connections SET failure_code = ?, last_failure_at = ?, consecutive_failures = consecutive_failures + 1, version = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ? AND status = ?',
      params: [code, ts, row.version + 1, claim, ts, row.id, ctx.userId, row.version, 'connected'],
    },
  ]);
  // R6: only the change from reachable to unreachable is worth telling (repeats are not).
  if (ok && row.consecutive_failures === 0) await notifyAvailability(ctx, { signal: 'connection.unavailable', ref: row.id, providerLabel: provider.definition.label, at: ts });
  return code;
}

/** R6: availability changes of a LIVE connection, when the owner wants them (preferences.proactive.sourceAvailability). */
async function notifyAvailability(ctx: IntegrationContext, signal: Extract<Signal, { signal: 'connection.unavailable' | 'connection.recovered' }>): Promise<void> {
  const { preferences } = await getPreferences(ctx.db, ctx.userId);
  if ((preferences.proactive ?? DEFAULT_PROACTIVE).sourceAvailability) await notify(ctx, signal);
}

const unavailable = (provider: IntegrationProvider) =>
  new AppError(503, 'integration_unavailable', `${provider.definition.label} could not be reached. Nothing was changed; try again later.`, { retryable: true });

/** Asks the provider whether the connection still works. Updates the state; never throws for a provider refusal. */
export async function checkHealth(ctx: IntegrationContext, providerId: string): Promise<IntegrationInfo> {
  const provider = providerFor(providerId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  const row = await liveConnection(ctx.db, ctx.userId, provider.definition.id);
  if (!row) throw new AppError(409, 'integration_not_connected', `${provider.definition.label} is not connected.`);
  if (row.status !== 'connected') return infoOf(ctx, provider); // expired or rejected stays so until reconnected
  let state;
  try {
    state = await provider.check(ctx.db, row.credential_ref!, ctx.now);
  } catch (error) {
    await markUnavailable(ctx, provider, row, error);
    return infoOf(ctx, provider);
  }
  if (state === 'ok') {
    const cleared = await ctx.db.run(
      'UPDATE integration_connections SET last_checked_at = ?, failure_code = NULL, consecutive_failures = 0, version = version + 1, updated_at = ? WHERE id = ? AND user_id = ? AND version = ?',
      [ctx.now.toISOString(), ctx.now.toISOString(), row.id, ctx.userId, row.version],
    );
    if (cleared.changes === 1 && row.failure_code) await notifyAvailability(ctx, { signal: 'connection.recovered', ref: row.id, providerLabel: provider.definition.label });
  } else {
    await markProblem(ctx, provider, row, state);
  }
  return infoOf(ctx, provider);
}

/** Demonstration only (mock providers): the mock service expires or rejects the current credential on its side. */
export async function simulate(ctx: IntegrationContext, providerId: string, condition: 'expire' | 'invalidate' | 'outage' | 'restore'): Promise<IntegrationInfo> {
  const provider = providerFor(providerId);
  if (provider.definition.kind !== 'mock') throw notFound();
  if (condition === 'outage' || condition === 'restore') {
    simulateOutage(provider.definition.id, condition === 'outage');
    return infoOf(ctx, provider);
  }
  const row = await liveConnection(ctx.db, ctx.userId, provider.definition.id);
  if (!row?.credential_ref) throw new AppError(409, 'integration_not_connected', `${provider.definition.label} is not connected.`);
  await ctx.db.batch([simulateStatement(provider.definition.id, row.credential_ref, condition, ctx.now)]);
  return infoOf(ctx, provider);
}

// ---- permissions ------------------------------------------------------------------------------------------------

/** Grants, enables or disables ONE capability on ONE scope. Granting needs a working connection and the switch on. */
export async function setGrant(ctx: IntegrationContext, providerId: string, input: { scope: string; capability: IntegrationCapability; state: 'enabled' | 'disabled' }): Promise<{ grant: GrantInfo; changed: boolean }> {
  const provider = providerFor(providerId);
  const scope = scopeOf(provider, input.scope);
  if (!scope.grantable.includes(input.capability)) {
    throw new AppError(400, 'capability_not_supported', `${provider.definition.label} does not support "${input.capability}" for ${scope.label}.${input.capability === 'execute' ? ' Nothing can be executed through an integration in this version.' : ''}`);
  }
  if (input.state === 'enabled') {
    await requireActive(ctx.db, ctx.forcedOff, SWITCH);
    await requireConnected(ctx, provider);
  }
  const { permission, changed } = await setPermission(ctx.db, ctx.auditKeys, ctx.userId, { capability: input.capability, resource: integrationResource(provider.definition.id, scope.id) as `integration.${string}`, state: input.state }, ctx.now, ctx.forcedOff);
  return { grant: permission, changed };
}

/** Revokes one integration grant for good. Always possible. */
export async function revokeGrant(ctx: IntegrationContext, providerId: string, permissionId: string): Promise<void> {
  const provider = providerFor(providerId);
  const row = await ctx.db.first<{ resource: string }>("SELECT resource FROM owner_permissions WHERE id = ? AND user_id = ? AND state <> 'revoked'", [permissionId, ctx.userId]);
  if (!row || !row.resource.startsWith(`integration.${provider.definition.id}.`)) throw AppError.notFound('Permission not found.');
  if (!(await revokePermission(ctx.db, ctx.auditKeys, ctx.userId, permissionId, ctx.now))) throw AppError.notFound('Permission not found.');
}

/** The enabled grant for one capability on one scope, or 403. Unknown scopes and capabilities are denied. */
async function requireGrant(ctx: IntegrationContext, provider: IntegrationProvider, scope: string, capability: IntegrationCapability) {
  const resource = integrationResource(provider.definition.id, scope);
  const grant = await findEnabledPermission(ctx.db, ctx.userId, capability, resource);
  if (!grant) throw permissionDenied(capability, resource);
  return grant;
}

// ---- import (read) ----------------------------------------------------------------------------------------------

/**
 * Imports one scope (needs `read`). Each item is cleaned, hashed and screened. Unchanged items are skipped; a changed
 * item becomes a new record that supersedes the previous one (kept as history); an item the owner deleted is never
 * re-imported. The whole import is one batch with its audit entry, and the database re-checks, inside it, that the
 * connection is still connected, the switch is on and the read grant is still enabled at the version checked.
 */
export async function importScope(ctx: IntegrationContext, providerId: string, scopeId: string): Promise<ImportResult> {
  const provider = providerFor(providerId);
  const scope = scopeOf(provider, scopeId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  const row = await requireConnected(ctx, provider);
  const grant = await requireGrant(ctx, provider, scope.id, 'read');
  let state;
  try {
    state = await provider.check(ctx.db, row.credential_ref!, ctx.now);
  } catch (error) {
    await markUnavailable(ctx, provider, row, error);
    throw unavailable(provider);
  }
  if (state !== 'ok') {
    await markProblem(ctx, provider, row, state);
    throw state === 'expired'
      ? new AppError(409, 'integration_expired', `${provider.definition.label}'s authorisation has expired. Reconnect it to continue.`)
      : new AppError(409, 'integration_error', `${provider.definition.label} rejected EVIE's access. Reconnect it, or disconnect it.`);
  }
  let items;
  try {
    items = await provider.fetch(ctx.db, row.credential_ref!, scope.id, ctx.now);
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      await markProblem(ctx, provider, row, error.state);
      throw new AppError(409, error.state === 'expired' ? 'integration_expired' : 'integration_error', `${provider.definition.label} refused the request.`);
    }
    await markUnavailable(ctx, provider, row, error);
    throw unavailable(provider);
  }

  const ts = ctx.now.toISOString();
  const result: ImportResult = { imported: 0, unchanged: 0, updated: 0, quarantined: 0, skippedDeleted: 0, rejected: 0, duplicates: 0, retrievedAt: ts };
  const gate = sqlActive(SWITCH);
  let newlyQuarantined = 0;
  // F10.6 dual-write: every imported record is written with copies of its title, body and external id.
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const reader = await readerFor(ctx.db, ctx.userId);
  const ok = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    Object.assign(result, { imported: 0, unchanged: 0, updated: 0, quarantined: 0, skippedDeleted: 0, rejected: 0, duplicates: 0 });
    newlyQuarantined = 0;
    const claim = crypto.randomUUID();
    const applied = { sql: 'EXISTS (SELECT 1 FROM integration_connections WHERE id = ? AND last_claim = ?)', params: [row.id, claim] as SqlValue[] };
    const statements: SqlStatement[] = [
      {
        // Moves first: everything after it is conditional on this claim, so a revoked grant, a turned-off switch or a
        // changed connection makes the whole import a no-op.
        sql: `UPDATE integration_connections SET last_import_at = ?, failure_code = NULL, consecutive_failures = 0, version = ?, last_claim = ?, updated_at = ?
              WHERE id = ? AND user_id = ? AND version = ? AND status = 'connected' AND ${gate.sql}
                AND EXISTS (SELECT 1 FROM owner_permissions WHERE id = ? AND user_id = ? AND state = 'enabled' AND version = ?)`,
        params: [ts, row.version + 1, claim, ts, row.id, ctx.userId, row.version, ...gate.params, grant.id, ctx.userId, grant.version],
      },
    ];
    const seen = new Set<string>();
    for (const item of items.slice(0, 500)) {
      const externalId = typeof item.externalId === 'string' ? cleanText(item.externalId, 200) : '';
      // R7: the scope's declaration is the contract; an adapter cannot widen it.
      if (!externalId || item.kind !== scope.recordKind || typeof item.title !== 'string' || typeof item.body !== 'string') {
        result.rejected++;
        continue;
      }
      if (seen.has(externalId)) {
        result.duplicates++;
        continue;
      }
      seen.add(externalId);
      const title = cleanText(item.title, TITLE_MAX) || '(untitled)';
      const body = cleanText(item.body, BODY_MAX);
      const occurredAt = item.occurredAt && !Number.isNaN(Date.parse(item.occurredAt)) ? new Date(item.occurredAt).toISOString() : null;
      const hash = await sha256Hex(JSON.stringify([item.kind, title, body, occurredAt]));
      // F10.8: identity and "unchanged" through the keyed hashes (F10.7) while encrypted reads are on.
      const keys = reader.encrypted ? await reader.keys() : null;
      const existing = keys
        ? await lookupIntegrationRecords(ctx.db, keys, ctx.userId, provider.definition.id, scope.id, externalId)
        : await ctx.db.all<{ id: string; status: string; content_hash: string | null; excluded: number }>(
            'SELECT id, status, content_hash, excluded FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND external_id = ?',
            [ctx.userId, provider.definition.id, scope.id, externalId],
          );
      const current = existing.find((r) => r.status === 'available');
      if (!current && existing.some((r) => r.status === 'deleted')) {
        result.skippedDeleted++;
        continue;
      }
      const unchanged = !current
        ? false
        : keys
          ? await integrationContentUnchanged(keys, ctx.userId, (await ctx.db.first<{ content_mac: string | null }>('SELECT content_mac FROM integration_records WHERE id = ?', [current.id]))?.content_mac ?? null, { kind: item.kind, title, body, occurredAt })
          : (current as unknown as { content_hash: string | null }).content_hash === hash;
      if (unchanged) {
        result.unchanged++;
        continue;
      }
      const screen = screenImported(title, body);
      const id = crypto.randomUUID();
      if (current) {
        statements.push({
          sql: `UPDATE integration_records SET status = 'superseded', last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'available' AND ${applied.sql}`,
          params: [claim, ts, current.id, ctx.userId, ...applied.params],
        });
        result.updated++;
      } else {
        result.imported++;
      }
      if (screen.screening === 'quarantined') {
        result.quarantined++;
        newlyQuarantined++;
      }
      const ct = await sealer.sealRow('integration_records', { rowId: id }, { title, body, external_id: externalId });
      // F10.7: the import-identity and change-detection lookup hashes.
      const externalIdMac = await sealer.hash('integration_records', 'external_id_mac', { provider: provider.definition.id, scope: scope.id, external_id: externalId });
      const contentMac = await sealer.hash('integration_records', 'content_mac', { kind: item.kind, title, body, occurred_at: occurredAt, content_hash: hash });
      statements.push({
        sql: `INSERT INTO integration_records (id, user_id, connection_id, provider, scope, kind, external_id, title, body, occurred_at, retrieved_at, content_hash, screening, screening_rule, supersedes, status, excluded, import_claim, last_claim, created_at, updated_at, title_ct, body_ct, external_id_ct, external_id_mac, content_mac)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${applied.sql}`,
        params: [
          // (After commitment the plaintext and the unkeyed content hash are not stored; the keyed hashes are.)
          id, ctx.userId, row.id, provider.definition.id, scope.id, item.kind, sealer.stored(externalId), sealer.stored(title), sealer.stored(body), occurredAt, ts, sealer.stored(hash),
          screen.screening, screen.screening === 'quarantined' ? screen.rule : null, current?.id ?? null, current?.excluded ?? 0, claim, claim, ts, ts,
          ct['title_ct'] ?? null, ct['body_ct'] ?? null, ct['external_id_ct'] ?? null, externalIdMac, contentMac, ...applied.params,
        ],
      });
    }
    const audit = await link.insert(
      {
        userId: ctx.userId,
        event: 'integration.imported',
        entityType: 'integration',
        entityId: row.id,
        metadata: { provider: provider.definition.id, scope: scope.id, permissionId: grant.id, permissionVersion: grant.version, imported: result.imported, updated: result.updated, unchanged: result.unchanged, quarantined: result.quarantined, skippedDeleted: result.skippedDeleted, rejected: result.rejected, duplicates: result.duplicates },
      },
      ctx.now,
      { condition: applied },
    );
    statements.push(audit.statement);
    return { statements, result: audit.id };
  }).then(async (auditId) => (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null);
  if (!ok) {
    // Find out what stopped it, in the order an owner would want to hear it.
    await requireActive(ctx.db, ctx.forcedOff, SWITCH);
    await requireGrant(ctx, provider, scope.id, 'read');
    await requireConnected(ctx, provider);
    throw conflict();
  }
  if (newlyQuarantined > 0) await notify(ctx, { signal: 'content.quarantined', ref: row.id, providerLabel: provider.definition.label, count: newlyQuarantined });
  if (row.failure_code) await notifyAvailability(ctx, { signal: 'connection.recovered', ref: row.id, providerLabel: provider.definition.label });
  return result;
}

// ---- imported records ---------------------------------------------------------------------------------------------

function recordInfo(r: RecordRow, label: string): ImportedRecord {
  return {
    id: r.id,
    provider: r.provider,
    scope: r.scope,
    kind: r.kind,
    title: r.title,
    body: r.body,
    occurredAt: r.occurred_at,
    status: r.status,
    excluded: r.excluded === 1,
    screening: r.screening,
    screeningRule: r.screening_rule,
    provenance: {
      classification: 'imported',
      source: label,
      externalId: r.external_id,
      connectionId: r.connection_id,
      retrievedAt: r.retrieved_at,
      // F10.12 (approved decision 8): never the unkeyed content hash; the field goes in a later release.
      contentSha256: null,
      supersedes: r.supersedes,
    },
    memoryId: r.memory_id,
  };
}

const labelOf = (provider: string) => INTEGRATION_CATALOGUE.find((p) => p.id === provider)?.label ?? provider;

/** The owner's imported records. Reading what is already stored is always allowed (it is the owner's data). */
export async function listRecords(ctx: Pick<IntegrationContext, 'db' | 'userId'>, filters: { provider?: string; history?: boolean }): Promise<ImportedRecord[]> {
  const where = ['user_id = ?'];
  const params: SqlValue[] = [ctx.userId];
  if (filters.provider) {
    where.push('provider = ?');
    params.push(filters.provider);
  }
  if (!filters.history) where.push("status = 'available'");
  const rows = await (await readerFor(ctx.db, ctx.userId)).open('integration_records', await ctx.db.all<RecordRow>(`SELECT ${RECORD_COLUMNS} FROM integration_records WHERE ${where.join(' AND ')} ORDER BY COALESCE(occurred_at, retrieved_at), rowid LIMIT 500`, params));
  return rows.map((r) => recordInfo(r, labelOf(r.provider)));
}

async function loadRecord(ctx: Pick<IntegrationContext, 'db' | 'userId'>, id: string): Promise<RecordRow> {
  const row = await (await readerFor(ctx.db, ctx.userId)).openOne('integration_records', await ctx.db.first<RecordRow>(`SELECT ${RECORD_COLUMNS} FROM integration_records WHERE id = ? AND user_id = ?`, [id, ctx.userId]));
  if (!row) throw AppError.notFound('Imported record not found.');
  return row;
}

async function auditedRecord(ctx: IntegrationContext, recordId: string, event: string, metadata: Record<string, unknown>, build: (claim: string) => SqlStatement[]): Promise<boolean> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: 'integration_record', entityId: recordId, metadata },
      ctx.now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM integration_records WHERE id = ? AND last_claim = ?)', params: [recordId, claim] } },
    );
    return { statements: [...build(claim), audit.statement], result: audit.id };
  }).catch((error: unknown) => {
    if (/invalid_record_change/.test(error instanceof Error ? error.message : String(error))) throw new AppError(409, 'record_conflict', 'This record was changed by another request. Reload and try again.');
    throw error;
  });
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** Excludes a record (and its later versions) from analysis and memory proposals, or includes it again. */
export async function setRecordExcluded(ctx: IntegrationContext, id: string, excluded: boolean): Promise<ImportedRecord> {
  const row = await loadRecord(ctx, id);
  if (row.status === 'deleted') throw new AppError(409, 'record_deleted', 'This record was deleted.');
  if ((row.excluded === 1) !== excluded) {
    const ok = await auditedRecord(ctx, id, excluded ? 'integration.record_excluded' : 'integration.record_included', { provider: row.provider }, (claim) => [
      { sql: 'UPDATE integration_records SET excluded = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND excluded = ? AND status = ?', params: [excluded ? 1 : 0, claim, ctx.now.toISOString(), id, ctx.userId, row.excluded, row.status] },
    ]);
    if (!ok) throw new AppError(409, 'record_conflict', 'This record was changed by another request. Reload and try again.');
  }
  return recordInfo(await loadRecord(ctx, id), labelOf(row.provider));
}

const eraseSql = `UPDATE integration_records SET status = 'deleted', title = '', body = '', title_ct = NULL, body_ct = NULL, content_mac = NULL, occurred_at = NULL, content_hash = NULL, erased_at = ?, last_claim = ?, updated_at = ?
                  WHERE user_id = ? AND status <> 'deleted'`;

/**
 * Deletes an imported item: every stored version of it is erased (tombstones keep only ids, provider, scope, external
 * id and times), and it will not be imported again. A memory the owner already made from it is a separate memory and
 * is not changed (delete it in Memory if wanted).
 */
export async function deleteRecord(ctx: IntegrationContext, id: string): Promise<void> {
  const row = await loadRecord(ctx, id);
  if (row.status === 'deleted') return;
  const ts = ctx.now.toISOString();
  // F10.12: while encrypted reads are on, every version is found by its keyed identity (any key version), not by the
  // plaintext external_id; otherwise by the plaintext identity, as before.
  const reader = await readerFor(ctx.db, ctx.userId);
  const identity = reader.encrypted
    ? await integrationIdentityCondition(ctx.db, await reader.keys(), ctx.userId, row.provider, row.scope, row.external_id)
    : { sql: 'provider = ? AND scope = ? AND external_id = ?', params: [row.provider, row.scope, row.external_id] };
  // Section 12: journaled write-ahead (intent, this erasure, committed); refused while the journal is unavailable.
  const ok = await journaledDeletion(ctx.db, { kind: 'integration_record', recordId: id, ownerId: ctx.userId }, ctx.now, () => auditedRecord(ctx, id, 'integration.record_deleted', { provider: row.provider, scope: row.scope }, (claim) => [
    { sql: `${eraseSql} AND ${identity.sql}`, params: [ts, claim, ts, ctx.userId, ...identity.params] },
  ]), (done) => done);
  if (!ok) throw new AppError(409, 'record_conflict', 'This record was changed by another request. Reload and try again.');
}

/** Deletes every record imported from one provider. Nothing else in EVIE is touched. */
export async function deleteProviderRecords(ctx: IntegrationContext, providerId: string, options: { createdUpTo?: string } = {}): Promise<number> {
  const provider = providerFor(providerId);
  // Re-applying a journaled provider deletion (section 14) erases only what existed when the owner deleted it.
  const upTo = options.createdUpTo === undefined ? { sql: '', params: [] as string[] } : { sql: ' AND created_at <= ?', params: [options.createdUpTo] };
  const count = (await ctx.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM integration_records WHERE user_id = ? AND provider = ? AND status <> 'deleted'${upTo.sql}`, [ctx.userId, provider.definition.id, ...upTo.params]))!.n;
  if (count === 0) return 0;
  const ts = ctx.now.toISOString();
  await journaledDeletion(ctx.db, { kind: 'integration_records_provider', recordId: provider.definition.id, ownerId: ctx.userId }, ctx.now, () => withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const audit = await link.insert({ userId: ctx.userId, event: 'integration.records_deleted', entityType: 'integration', entityId: provider.definition.id, metadata: { provider: provider.definition.id, records: count } }, ctx.now);
    return { statements: [{ sql: `${eraseSql} AND provider = ?${upTo.sql}`, params: [ts, crypto.randomUUID(), ts, ctx.userId, provider.definition.id, ...upTo.params] }, audit.statement], result: undefined };
  }));
  return count;
}

/**
 * The owner proposes an imported record as a memory. It becomes a CANDIDATE classified `source_documented` with the
 * integration as its document source and the retrieval date: it is not used until the owner confirms it in Memory.
 * Quarantined, excluded, superseded and deleted records cannot be proposed.
 */
export async function proposeMemory(ctx: IntegrationContext, id: string, category: MemoryCategory): Promise<{ memoryId: string }> {
  const row = await loadRecord(ctx, id);
  if (row.status !== 'available') throw new AppError(409, 'record_unavailable', 'Only the current version of an imported record can be proposed.');
  if (row.screening === 'quarantined') throw new AppError(409, 'record_quarantined', 'Quarantined content is never proposed as a memory.');
  if (row.excluded === 1) throw new AppError(409, 'record_excluded', 'This record is excluded. Include it again first.');
  if (row.memory_id) throw new AppError(409, 'already_proposed', 'This record was already proposed as a memory.', { memoryId: row.memory_id });
  const date = row.occurred_at ? ` (${row.occurred_at.slice(0, 10)})` : '';
  const content = `${row.title}${date}${row.body ? `: ${row.body}` : ''}`.slice(0, 2000);
  const { memory } = await createMemory(ctx, {
    category,
    content,
    status: 'candidate',
    change: 'captured',
    eventTime: row.occurred_at ? { value: row.occurred_at, precision: 'instant' } : null,
    evidence: {
      kind: 'source_documented',
      confidence: 'medium',
      source: { type: 'document', ref: `${labelOf(row.provider)} item ${row.external_id}, retrieved ${row.retrieved_at}` },
    },
  });
  await auditedRecord(ctx, id, 'integration.record_proposed', { provider: row.provider, memoryId: memory.id }, (claim) => [
    { sql: 'UPDATE integration_records SET memory_id = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND memory_id IS NULL AND status = ?', params: [memory.id, claim, ctx.now.toISOString(), id, ctx.userId, 'available'] },
  ]);
  return { memoryId: memory.id };
}

// ---- analyse and prepare ----------------------------------------------------------------------------------------

/** A deterministic summary of stored records (needs `analyse`). No AI; excluded and quarantined records are skipped. */
export async function analyse(ctx: IntegrationContext, providerId: string, scopeId: string): Promise<IntegrationAnalysis> {
  const provider = providerFor(providerId);
  const scope = scopeOf(provider, scopeId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  await requireGrant(ctx, provider, scope.id, 'analyse');
  const rows = await ctx.db.all<{ occurred_at: string | null; excluded: number; screening: string }>(
    "SELECT occurred_at, excluded, screening FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND status = 'available'",
    [ctx.userId, provider.definition.id, scope.id],
  );
  const used = rows.filter((r) => r.excluded === 0 && r.screening === 'clean');
  const months = new Map<string, number>();
  for (const r of used) if (r.occurred_at) months.set(r.occurred_at.slice(0, 7), (months.get(r.occurred_at.slice(0, 7)) ?? 0) + 1);
  const now = ctx.now.getTime();
  return {
    provider: provider.definition.id,
    scope: scope.id,
    generatedAt: ctx.now.toISOString(),
    analysed: used.length,
    notAnalysed: { excluded: rows.filter((r) => r.excluded === 1).length, quarantined: rows.filter((r) => r.excluded === 0 && r.screening === 'quarantined').length },
    byMonth: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, count]) => ({ month, count })),
    nextSevenDays: used.filter((r) => r.occurred_at && Date.parse(r.occurred_at) >= now && Date.parse(r.occurred_at) < now + 7 * 24 * 60 * 60 * 1000).length,
    undated: used.filter((r) => !r.occurred_at).length,
  };
}

/**
 * Prepares (needs `prepare`): a preview of what EVIE would do with a record. It is never sent and cannot be executed:
 * no provider supports execute in F8, and there is no execution path for integrations at all.
 */
export async function prepare(ctx: IntegrationContext, providerId: string, scopeId: string, recordId: string): Promise<{ summary: string; executable: false; reason: string }> {
  const provider = providerFor(providerId);
  const scope = scopeOf(provider, scopeId);
  await requireActive(ctx.db, ctx.forcedOff, SWITCH);
  await requireGrant(ctx, provider, scope.id, 'prepare');
  const row = await loadRecord(ctx, recordId);
  if (row.provider !== provider.definition.id || row.scope !== scope.id || row.status !== 'available') throw AppError.notFound('Imported record not found.');
  if (row.screening === 'quarantined') throw new AppError(409, 'record_quarantined', 'Quarantined content is never used to prepare anything.');
  if (row.excluded === 1) throw new AppError(409, 'record_excluded', 'This record is excluded.');
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => ({
    statements: [(await link.insert({ userId: ctx.userId, event: 'integration.prepared', entityType: 'integration_record', entityId: row.id, metadata: { provider: row.provider, scope: row.scope } }, ctx.now)).statement],
    result: undefined,
  }));
  return {
    summary: `Prepared, not sent: a reply to "${row.title}"${row.occurred_at ? ` on ${row.occurred_at.slice(0, 10)}` : ''} could be drafted here.`,
    executable: false,
    reason: 'Integrations cannot execute anything in this version. A future executor would need its own permission, your approval of the exact action, and a fresh password.',
  };
}

// ---- access history (R7) --------------------------------------------------------------------------------------------

const HISTORY_DETAIL_KEYS = ['imported', 'updated', 'unchanged', 'quarantined', 'skippedDeleted', 'rejected', 'duplicates', 'failureCode', 'consecutiveFailures', 'errorCode', 'from', 'deleted', 'records', 'version'] as const;

/**
 * What happened between EVIE and one provider, newest first, from the audit chain: connecting, reconnecting,
 * disconnecting, credential problems, unavailability, imports and every permission change on its scopes. Only ids,
 * scopes, capabilities and counts are kept in audit metadata, so imported content never appears here.
 */
export async function accessHistory(ctx: Pick<IntegrationContext, 'db' | 'userId'>, providerId: string, limit = 100): Promise<IntegrationAccessEntry[]> {
  const provider = providerFor(providerId);
  const rows = await ctx.db.all<{ event: string; metadata: string; created_at: string }>(
    `SELECT event, metadata, created_at FROM audit_logs
      WHERE user_id = ? AND (
        (entity_type = 'integration' AND json_extract(metadata, '$.provider') = ?)
        OR (entity_type = 'permission' AND json_extract(metadata, '$.resource') LIKE ?)
        OR (event LIKE 'integration.record%' AND json_extract(metadata, '$.provider') = ?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    [ctx.userId, provider.definition.id, `integration.${provider.definition.id}.%`, provider.definition.id, Math.min(Math.max(limit, 1), 500)],
  );
  return rows.map((r) => {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(r.metadata) as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const resourceScope = typeof meta['resource'] === 'string' ? (meta['resource'] as string).split('.')[2] ?? null : null;
    const detail: Record<string, number | string> = {};
    for (const key of HISTORY_DETAIL_KEYS) {
      const v = meta[key];
      if (typeof v === 'number' || (typeof v === 'string' && v.length <= 64)) detail[key] = v;
    }
    return {
      at: r.created_at,
      event: r.event,
      scope: typeof meta['scope'] === 'string' ? (meta['scope'] as string) : resourceScope,
      capability: typeof meta['capability'] === 'string' ? (meta['capability'] as string) : null,
      detail,
    };
  });
}
