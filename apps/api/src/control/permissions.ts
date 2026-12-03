// Owner permissions (F2.6).
//
// A permission is the owner's explicit grant of ONE capability on ONE resource to EVIE. Capabilities are independent
// (read, analyse, prepare, execute, delete): none implies another, and there is no wildcard resource. Absence, a
// disabled grant, a revoked grant, an unknown capability or an unknown resource all mean DENY.
//
// Every check reads the database at the moment of the check (no cache), so a change takes effect immediately. Every
// change bumps the row's version, and approvals record the versions they relied on, so any change after an approval
// invalidates it. Changes are written in ONE batch with their audit-chain entry (F2.5): no change without its record.
import { CAPABILITIES, PERMISSION_RESOURCES, parseIntegrationResource, type Capability, type Permission, type PermissionResource } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import type { Database } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { capabilityDisabled, isActive, requireActive, sqlActive } from '../security/switches';
import { AppError } from '../errors';

export interface PermissionRef {
  id: string;
  capability: Capability;
  resource: string;
  version: number;
}

interface Row {
  id: string;
  capability: Capability;
  resource: PermissionResource;
  state: 'enabled' | 'disabled' | 'revoked';
  version: number;
  updated_at: string;
}

const isCapability = (value: string): value is Capability => (CAPABILITIES as readonly string[]).includes(value);
const isResource = (value: string): value is PermissionResource => (PERMISSION_RESOURCES as readonly string[]).includes(value);
/**
 * F8: an integration scope is a resource too, named exactly (`integration.<provider>.<scope>`) and only when the
 * catalogue defines it. There is still no wildcard: `integration.*` or an unknown provider or scope is denied.
 */
const isKnownResource = (value: string) => isResource(value) || parseIntegrationResource(value) !== null;

export const permissionDenied = (capability: string, resource: string) =>
  new AppError(403, 'permission_denied', `EVIE does not have the "${capability}" permission for ${resource}. The owner can grant it in Settings.`, { capability, resource });

/** The enabled grant, or null (deny). Unknown capabilities and resources are always denied. */
export async function findEnabledPermission(db: Database, userId: string, capability: string, resource: string): Promise<PermissionRef | null> {
  if (!isCapability(capability) || !isKnownResource(resource)) return null;
  const row = await db.first<{ id: string; version: number }>(
    "SELECT id, version FROM owner_permissions WHERE user_id = ? AND capability = ? AND resource = ? AND state = 'enabled'",
    [userId, capability, resource],
  );
  return row ? { id: row.id, capability, resource, version: row.version } : null;
}

/** Server-side check for every protected operation: returns the grant, or throws 403 permission_denied. */
export async function requirePermission(db: Database, userId: string, capability: string, resource: string): Promise<PermissionRef> {
  const found = await findEnabledPermission(db, userId, capability, resource);
  if (!found) throw permissionDenied(capability, resource);
  return found;
}

/** The owner's live (not revoked) grants for EVIE's own resources. Integration grants are listed per integration (F8). */
export async function listPermissions(db: Database, userId: string): Promise<Permission[]> {
  const rows = await db.all<Row>(
    "SELECT id, capability, resource, state, version, updated_at FROM owner_permissions WHERE user_id = ? AND state <> 'revoked' AND resource NOT LIKE 'integration.%' ORDER BY resource, capability",
    [userId],
  );
  return rows.map((r) => ({ id: r.id, capability: r.capability, resource: r.resource, state: r.state as 'enabled' | 'disabled', version: r.version, updatedAt: r.updated_at }));
}

/**
 * Grants (enabled), enables or disables one capability on one resource. Idempotent when nothing would change (no
 * version bump, no audit entry). A concurrent change of the same grant makes this one report a conflict.
 */
export async function setPermission(
  db: Database,
  auditKeys: readonly SessionKey[],
  userId: string,
  input: { capability: Capability; resource: PermissionResource | `integration.${string}`; state: 'enabled' | 'disabled' },
  now: Date,
  forcedOff: readonly EmergencySwitchName[] = [],
): Promise<{ permission: GrantInfo; changed: boolean }> {
  if (!isCapability(input.capability) || !isKnownResource(input.resource)) throw permissionDenied(input.capability, input.resource);
  const ts = now.toISOString();
  // F2.7: granting or re-enabling can be frozen by the emergency switch. Disabling and revoking never can.
  const granting = input.state === 'enabled';
  if (granting) await requireActive(db, forcedOff, 'permission_grants');
  const gate = sqlActive('permission_grants');
  type Outcome = { id: string | null; changed: boolean; audit: string | null };
  const outcome = await withAuditChain<Outcome>(db, auditKeys, async (link) => {
    const current = await db.first<Row>(
      "SELECT id, capability, resource, state, version, updated_at FROM owner_permissions WHERE user_id = ? AND capability = ? AND resource = ? AND state <> 'revoked'",
      [userId, input.capability, input.resource],
    );
    if (current && current.state === input.state) return { statements: [], result: { id: current.id, changed: false, audit: null } };
    if (!current) {
      if (input.state === 'disabled') return { statements: [], result: { id: null, changed: false, audit: null } };
      const id = crypto.randomUUID();
      const claim = crypto.randomUUID();
      const audit = await link.insert(
        { userId, event: 'permission.granted', entityType: 'permission', entityId: id, metadata: { capability: input.capability, resource: input.resource } },
        now,
        { condition: { sql: 'EXISTS (SELECT 1 FROM owner_permissions WHERE id = ? AND last_claim = ?)', params: [id, claim] } },
      );
      return {
        statements: [
          {
            // The switch is re-checked inside the insert itself: a grant can never slip past a concurrent freeze.
            sql: `INSERT INTO owner_permissions (id, user_id, capability, resource, state, version, last_claim, created_at, updated_at)
                  SELECT ?, ?, ?, ?, 'enabled', 1, ?, ?, ? WHERE ${gate.sql}`,
            params: [id, userId, input.capability, input.resource, claim, ts, ts, ...gate.params],
          },
          audit.statement,
        ],
        result: { id, changed: true, audit: audit.id },
      };
    }
    const event = input.state === 'enabled' ? 'permission.enabled' : 'permission.disabled';
    const next = current.version + 1;
    const claim = crypto.randomUUID();
    const applied = { sql: 'EXISTS (SELECT 1 FROM owner_permissions WHERE id = ? AND last_claim = ?)', params: [current.id, claim] };
    const audit = await link.insert(
      { userId, event, entityType: 'permission', entityId: current.id, metadata: { capability: input.capability, resource: input.resource, version: next } },
      now,
      { condition: applied },
    );
    return {
      statements: [
        {
          sql: `UPDATE owner_permissions SET state = ?, version = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ?${granting ? ` AND ${gate.sql}` : ''}`,
          params: [input.state, next, claim, ts, current.id, userId, current.version, ...(granting ? gate.params : [])],
        },
        audit.statement,
      ],
      result: { id: current.id, changed: true, audit: audit.id },
    };
  }).catch((error: unknown) => {
    // Two concurrent first grants of the same capability: the unique index lets exactly one in.
    if (/UNIQUE constraint failed/.test(error instanceof Error ? error.message : String(error))) throw permissionConflict();
    throw error;
  });
  if (outcome.audit && !(await db.first('SELECT id FROM audit_logs WHERE id = ?', [outcome.audit]))) {
    if (granting && !(await isActive(db, forcedOff, 'permission_grants'))) throw capabilityDisabled('permission_grants');
    throw permissionConflict();
  }
  if (!outcome.id) return { permission: { id: '', capability: input.capability, resource: input.resource, state: 'disabled', version: 0, updatedAt: ts }, changed: false };
  const row = (await db.first<Row>('SELECT id, capability, resource, state, version, updated_at FROM owner_permissions WHERE id = ?', [outcome.id]))!;
  return { permission: { id: row.id, capability: row.capability, resource: row.resource, state: row.state as 'enabled' | 'disabled', version: row.version, updatedAt: row.updated_at }, changed: outcome.changed };
}

/** Revokes a grant permanently (a later grant is a new row with a new identity). False when it is not a live grant of this owner. */
export async function revokePermission(db: Database, auditKeys: readonly SessionKey[], userId: string, id: string, now: Date): Promise<boolean> {
  const ts = now.toISOString();
  const auditId = await withAuditChain(db, auditKeys, async (link) => {
    const current = await db.first<Row>("SELECT id, capability, resource, state, version, updated_at FROM owner_permissions WHERE id = ? AND user_id = ? AND state <> 'revoked'", [id, userId]);
    if (!current) return { statements: [], result: null as string | null };
    const next = current.version + 1;
    const claim = crypto.randomUUID();
    const applied = { sql: 'EXISTS (SELECT 1 FROM owner_permissions WHERE id = ? AND last_claim = ?)', params: [id, claim] };
    const audit = await link.insert({ userId, event: 'permission.revoked', entityType: 'permission', entityId: id, metadata: { capability: current.capability, resource: current.resource, version: next } }, now, { condition: applied });
    return {
      statements: [
        { sql: "UPDATE owner_permissions SET state = 'revoked', version = ?, revoked_at = ?, last_claim = ?, updated_at = ? WHERE id = ? AND user_id = ? AND version = ?", params: [next, ts, claim, ts, id, userId, current.version] },
        audit.statement,
      ],
      result: audit.id,
    };
  });
  return auditId !== null && (await db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** A grant as returned by setPermission: an F2.6 resource, or an exact integration resource (F8). */
export type GrantInfo = Omit<Permission, 'resource'> & { resource: string };

const permissionConflict = () => new AppError(409, 'permission_conflict', 'This permission was changed by another request. Reload and try again.');
