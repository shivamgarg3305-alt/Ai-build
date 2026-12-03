// Emergency kill switches (F2.7).
//
//   ai_responses        stops every AI reply (/assistant/respond): nothing more is sent to the provider.
//   action_execution    freezes actions: no approval and no execution. Prepared, awaiting and approved actions stay
//                       exactly as they are (nothing is executed, cancelled or rewritten); approvals keep expiring on
//                       their own schedule; turning the switch back on does NOT revive an expired approval.
//   permission_grants   no permission can be granted or (re-)enabled. Disabling and revoking ALWAYS stay possible: an
//                       emergency must be able to reduce privileges, never be prevented from doing so.
//   device_enrollment   no NEW trusted device is registered at sign-in. Existing trusted devices keep working (and
//                       rotating); the owner can still sign in with the password, just without becoming trusted.
//   integrations        F8: the integration framework (local mock providers only). Available since migration 0016 but
//                       OFF by default; while off, nothing connects, imports, analyses or prepares. Disconnecting,
//                       revoking and deleting imported data always stay possible.
//   recording           not built: permanently off and unavailable (the database refuses to turn it on).
//
// State lives in the database (migration 0012) and is read on every check, so a change applies to the next request.
// Where a protected write is a batch (approval, execution claim, permission grant) the switch is ALSO checked inside
// that same atomic statement (sqlEnabled), so switching off can never lose a race with an operation already under way.
// EMERGENCY_DISABLE (server environment) forces switches off for the process; the API cannot undo it. Changing a
// switch needs the owner's re-authenticated session and is written in one batch with its audit-chain entry.
import { withAuditChain } from '../auth/audit';
import type { Database, SqlValue } from '../db/types';
import { EMERGENCY_SWITCHES, type EmergencySwitchName, type SessionKey } from '../env';
import { AppError } from '../errors';

export interface SwitchState {
  name: EmergencySwitchName;
  /** The capability may run: enabled in the database, available, and not forced off by the server. */
  active: boolean;
  enabled: boolean;
  available: boolean;
  forcedOff: boolean;
  version: number;
  updatedAt: string;
}

interface Row {
  name: EmergencySwitchName;
  enabled: number;
  available: number;
  version: number;
  updated_at: string;
}

export const SWITCH_LABELS: Record<EmergencySwitchName, string> = {
  ai_responses: 'AI replies',
  action_execution: 'Approving and running actions',
  permission_grants: 'Granting permissions',
  device_enrollment: 'Registering new trusted browsers',
  integrations: 'Integrations (local mock providers only)',
  recording: 'Recording and ingestion (not built)',
};

const isSwitch = (name: string): name is EmergencySwitchName => (EMERGENCY_SWITCHES as readonly string[]).includes(name);

export async function listSwitches(db: Database, forced: readonly EmergencySwitchName[]): Promise<SwitchState[]> {
  const rows = await db.all<Row>('SELECT name, enabled, available, version, updated_at FROM emergency_switches');
  return EMERGENCY_SWITCHES.map((name) => {
    const row = rows.find((r) => r.name === name);
    // A missing row (schema not migrated) fails closed: off.
    const enabled = row?.enabled === 1;
    const available = row?.available === 1;
    const forcedOff = forced.includes(name);
    return { name, active: enabled && available && !forcedOff, enabled, available, forcedOff, version: row?.version ?? 0, updatedAt: row?.updated_at ?? '' };
  });
}

export async function isActive(db: Database, forced: readonly EmergencySwitchName[], name: EmergencySwitchName): Promise<boolean> {
  if (forced.includes(name)) return false;
  const row = await db.first<{ enabled: number; available: number }>('SELECT enabled, available FROM emergency_switches WHERE name = ?', [name]);
  return row?.enabled === 1 && row.available === 1;
}

export const capabilityDisabled = (name: EmergencySwitchName) =>
  new AppError(503, 'capability_disabled', `${SWITCH_LABELS[name]} is switched off by the owner's emergency controls.`, { switch: name, retryable: false });

/** Server-side gate for a protected operation: throws 503 capability_disabled when the switch is off. */
export async function requireActive(db: Database, forced: readonly EmergencySwitchName[], name: EmergencySwitchName): Promise<void> {
  if (!(await isActive(db, forced, name))) throw capabilityDisabled(name);
}

/** The same check as SQL, for use inside the atomic statement that performs the protected write. */
export const sqlActive = (name: EmergencySwitchName): { sql: string; params: SqlValue[] } => ({
  sql: 'EXISTS (SELECT 1 FROM emergency_switches WHERE name = ? AND enabled = 1 AND available = 1)',
  params: [name],
});

/**
 * Turns a switch on or off (the route requires a re-authenticated owner). Idempotent when nothing changes. Refuses to
 * turn on a capability that does not exist yet, or one the server operator forced off.
 */
export async function setSwitch(
  db: Database,
  auditKeys: readonly SessionKey[],
  forced: readonly EmergencySwitchName[],
  userId: string,
  name: string,
  enabled: boolean,
  now: Date,
): Promise<{ switch: SwitchState; changed: boolean }> {
  if (!isSwitch(name)) throw new AppError(400, 'unknown_switch', 'This emergency switch does not exist.');
  if (enabled && forced.includes(name)) {
    throw new AppError(409, 'forced_off_by_server', `${SWITCH_LABELS[name]} is forced off by the server configuration (EMERGENCY_DISABLE) and cannot be turned on here.`);
  }
  const ts = now.toISOString();
  const auditId = await withAuditChain(db, auditKeys, async (link) => {
    const row = await db.first<Row>('SELECT name, enabled, available, version, updated_at FROM emergency_switches WHERE name = ?', [name]);
    if (!row) throw new AppError(503, 'switches_unavailable', 'The emergency switches are not set up (run the database migrations).');
    if (enabled && row.available !== 1) throw new AppError(409, 'capability_unavailable', `${SWITCH_LABELS[name]} does not exist yet and cannot be turned on.`);
    if ((row.enabled === 1) === enabled) return { statements: [], result: null as string | null };
    const claim = crypto.randomUUID();
    const audit = await link.insert(
      { userId, event: enabled ? 'security.switch_enabled' : 'security.switch_disabled', entityType: 'emergency_switch', entityId: name, metadata: { version: row.version + 1 } },
      now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM emergency_switches WHERE name = ? AND last_claim = ?)', params: [name, claim] } },
    );
    return {
      statements: [
        { sql: 'UPDATE emergency_switches SET enabled = ?, version = ?, last_claim = ?, updated_at = ? WHERE name = ? AND version = ?', params: [enabled ? 1 : 0, row.version + 1, claim, ts, name, row.version] },
        audit.statement,
      ],
      result: audit.id,
    };
  });
  const changed = auditId !== null && (await db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
  if (auditId !== null && !changed) throw new AppError(409, 'switch_conflict', 'This switch was changed by another request. Reload and try again.');
  const state = (await listSwitches(db, forced)).find((s) => s.name === name)!;
  return { switch: state, changed };
}
