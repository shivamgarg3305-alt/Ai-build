// Owner-only security status (F2.7). Reports configuration and integrity state WITHOUT any secret value: key NAMES,
// version ids (not secret), and how many stored records depend on each version, which is what an owner needs to retire
// a key safely. Everything else is counts and codes.
import type { SecurityStatus } from '@assistant/shared';
import { verifyAuditChain } from '../auth/audit';
import type { Database } from '../db/types';
import type { AppConfig, SessionKey } from '../env';
import { SWITCH_LABELS, listSwitches } from './switches';
import { keyHierarchyStatus } from '../crypto/key-store';
import { loadServerWrappingKeys } from '../crypto/key-wrapping';
import { journalOf } from '../journal/deletion-journal';

/** F10.3: the encryption key hierarchy's state, without any key material. */
async function encryptionStatus(db: Database, config: AppConfig, ownerId: string): Promise<NonNullable<SecurityStatus['encryption']>> {
  let wrapKeys: Awaited<ReturnType<typeof loadServerWrappingKeys>> = [];
  try {
    wrapKeys = await loadServerWrappingKeys(config.contentWrapKeys);
  } catch {
    wrapKeys = [];
  }
  const status = await keyHierarchyStatus({ db, userId: ownerId, wrapKeys });
  const generation = await db.first<{ g: number }>('SELECT recovery_generation AS g FROM content_key_hierarchy WHERE user_id = ?', [ownerId]).catch(() => null);
  const checked = await db
    .first<{ at: string | null }>("SELECT MAX(created_at) AS at FROM audit_logs WHERE user_id = ? AND event IN ('encryption.recovery_key_verified', 'encryption.initialised', 'encryption.recovery_key_replaced', 'encryption.lost_recovery_key_replaced')", [ownerId])
    .catch(() => null);
  return {
    initialised: status.initialised,
    healthy: status.healthy,
    problem: status.initialised ? status.problem : null,
    keyVersions: status.versions.length,
    wrappingKeyConfigured: config.contentWrapKeys.length > 0,
    recoveryGeneration: generation?.g ?? null,
    lastRecoveryCheckAt: status.initialised ? (checked?.at ?? null) : null,
  };
}

type KeyStatus = SecurityStatus['keys'][number];
type Warning = SecurityStatus['warnings'][number];

async function versionCounts(db: Database, sql: string): Promise<Map<string, number>> {
  try {
    const rows = await db.all<{ v: string | null; n: number }>(sql);
    return new Map(rows.filter((r) => r.v !== null).map((r) => [r.v as string, r.n]));
  } catch {
    return new Map(); // table not migrated: nothing depends on any version
  }
}

function keySet(name: string, purpose: string, keys: readonly SessionKey[], ephemeral: boolean, inUse: Map<string, number>): KeyStatus {
  const ids = new Set(keys.map((k) => k.id));
  return {
    name,
    purpose,
    required: true,
    configured: keys.length > 0 && !ephemeral,
    ephemeral,
    versions: keys.map((k, i) => ({ id: k.id, current: i === 0, inUse: inUse.get(k.id) ?? 0 })),
    missingVersions: [...inUse.entries()].filter(([id]) => !ids.has(id)).map(([id, n]) => ({ id, inUse: n })),
  };
}

/** Key configuration and dependency report (no values). Also used by the `security:keys` command. */
export async function keyReport(db: Database, config: AppConfig): Promise<KeyStatus[]> {
  const sessions = await versionCounts(db, 'SELECT key_version AS v, COUNT(*) AS n FROM sessions GROUP BY key_version');
  const throttle = await versionCounts(db, 'SELECT key_id AS v, COUNT(*) AS n FROM auth_throttle GROUP BY key_id');
  const devices = await versionCounts(db, 'SELECT key_version AS v, COUNT(*) AS n FROM trusted_devices WHERE revoked_at IS NULL GROUP BY key_version');
  const audit = await versionCounts(db, 'SELECT key_version AS v, COUNT(*) AS n FROM audit_logs WHERE chain_seq IS NOT NULL GROUP BY key_version');
  // Section 12: the deletion journal lives in its own database; its entries name the journal key version that signed them.
  const journal = journalOf(db);
  const journalUse = journal ? await versionCounts(journal.db, 'SELECT key_version AS v, COUNT(*) AS n FROM deletion_journal GROUP BY key_version') : new Map<string, number>();
  return [
    keySet('SESSION_KEYS / SESSION_SECRET', 'Session token HMAC (sign-in cookies)', config.sessionKeys, false, sessions),
    keySet('THROTTLE_KEYS', 'Sign-in throttle bucket HMAC (email and address privacy)', config.throttleKeys, config.throttleKeysEphemeral, throttle),
    keySet('DEVICE_KEYS', 'Trusted-device token HMAC', config.deviceKeys, config.deviceKeysEphemeral, devices),
    keySet('AUDIT_KEYS', 'Audit-chain HMAC (tamper evidence)', config.auditKeys, config.auditKeysEphemeral, audit),
    keySet('DELETION_JOURNAL_KEYS', 'Deletion-journal HMAC (erased records stay erased after a restore)', config.deletionJournal.keys, false, journalUse),
    { name: 'BOOTSTRAP_TOKEN', purpose: 'One-time owner registration', required: false, configured: config.bootstrapToken !== undefined, ephemeral: false, versions: [], missingVersions: [] },
    { name: 'GEMINI_API_KEY', purpose: 'AI provider credential (used only when live AI is on)', required: false, configured: config.ai.apiKey !== undefined, ephemeral: false, versions: [], missingVersions: [] },
  ];
}

const count = async (db: Database, sql: string, params: (string | number)[] = []) => (await db.first<{ n: number }>(sql, params))?.n ?? 0;

export async function securityStatus(db: Database, config: AppConfig, ownerId: string, now: Date): Promise<SecurityStatus> {
  const warnings: Warning[] = [];
  const warn = (level: Warning['level'], code: string, message: string) => warnings.push({ level, code, message });

  let audit: SecurityStatus['audit'] = { status: 'error', entries: 0, failureCount: 0 };
  try {
    const result = await verifyAuditChain(db, config.auditKeys);
    audit = { status: result.status, entries: result.entries, failureCount: result.failureCount };
  } catch {
    // reported below as 'error'
  }
  if (audit.status === 'failed') warn('critical', 'audit_failed', `The audit log failed verification (${audit.failureCount} problem${audit.failureCount === 1 ? '' : 's'}). Follow the audit-chain runbook; do not repair it.`);
  else if (audit.status !== 'verified') warn('critical', 'audit_unverified', 'The audit log could not be verified.');

  const keys = await keyReport(db, config);
  for (const key of keys) {
    if (key.ephemeral) warn('warning', 'ephemeral_key', `${key.name} is a temporary per-process key (test mode only). Nothing it protects survives a restart.`);
    for (const missing of key.missingVersions) {
      if (key.name === 'DELETION_JOURNAL_KEYS') warn('critical', 'deletion_journal_key_missing', `${missing.inUse} deletion-journal entr${missing.inUse === 1 ? 'y is' : 'ies are'} signed with key "${missing.id}", which is no longer configured: the journal cannot be verified and deleting is paused.`);
      else if (key.name === 'AUDIT_KEYS') warn('critical', 'audit_key_missing', `Audit entries signed with key "${missing.id}" (${missing.inUse}) cannot be verified: that key is no longer configured.`);
      else warn('info', 'retired_key_in_use', `${missing.inUse} stored record(s) still name ${key.name} version "${missing.id}", which is no longer configured. They no longer work; this is expected after a retirement.`);
    }
  }
  // Section 12: deleting is refused while the journal is not configured or failed its integrity check.
  const journal = journalOf(db);
  if (!journal) warn('critical', 'deletion_journal_unavailable', 'The deletion journal is not configured or could not be opened, so deleting is paused (excluding, reading and exporting still work). Set DELETION_JOURNAL_KEYS and DELETION_JOURNAL_PATH; see the deletion-journal runbook.');
  else {
    const health = journal.health;
    if (!health.ok && health.code === 'audit_unverified') warn('critical', 'deletion_journal_audit_unverified', 'Deleting is paused because the audit log does not verify. It stays paused until the audit log verifies again; there is no way around this yet (a separate audit-recovery procedure is needed). Excluding, reading and exporting still work.');
    else if (!health.ok && health.code.startsWith('rebuild_')) warn('critical', 'deletion_journal_recovery_incomplete', `A deletion-journal recovery is not complete (${health.code}), so deleting is paused. Run the recovery command on the server (npm run security:deletion-journal -w @assistant/api -- recover); see the deletion-journal runbook.`);
    else if (!health.ok) warn('critical', 'deletion_journal_integrity_failed', `The deletion journal failed its integrity check (${health.code}), so deleting is paused. Follow the deletion-journal runbook; do not repair or delete the journal.`);
  }
  if (config.bootstrapToken !== undefined) warn('warning', 'bootstrap_token_set', 'BOOTSTRAP_TOKEN is still configured although the owner exists. Remove it from the server configuration.');
  if (config.ai.activation === 'active') warn('info', 'ai_active', 'Live AI is on: conversation text is sent to the AI provider.');

  const sessions = await count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?', [ownerId, now.toISOString()]);
  const devices = await count(db, 'SELECT COUNT(*) AS n FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?', [ownerId, now.toISOString()]);
  const enabled = await count(db, "SELECT COUNT(*) AS n FROM owner_permissions WHERE user_id = ? AND state = 'enabled'", [ownerId]);
  const disabled = await count(db, "SELECT COUNT(*) AS n FROM owner_permissions WHERE user_id = ? AND state = 'disabled'", [ownerId]);
  const actionCount = (status: string) => count(db, 'SELECT COUNT(*) AS n FROM action_requests WHERE user_id = ? AND status = ?', [ownerId, status]);
  const actions = { awaitingApproval: await actionCount('awaiting_approval'), approved: await actionCount('approved'), executing: await actionCount('executing') };
  if (actions.executing > 0) warn('warning', 'action_unfinished', `${actions.executing} action(s) started but never finished (for example the server stopped). They are never retried automatically; review them.`);

  const recovery = await db.first<{ remaining: number }>(
    `SELECT SUM(CASE WHEN c.used_at IS NULL THEN 1 ELSE 0 END) AS remaining FROM recovery_codes c JOIN recovery_batches b ON b.id = c.batch_id
     WHERE b.user_id = ? AND b.superseded_at IS NULL`,
    [ownerId],
  );
  const remaining = recovery?.remaining ?? 0;
  if (remaining === 0) warn('warning', 'no_recovery_codes', 'You have no unused recovery codes. Generate a set so a forgotten password can be reset.');
  else if (remaining < 3) warn('warning', 'few_recovery_codes', `Only ${remaining} recovery code(s) left. Generate a new set.`);

  const switches = (await listSwitches(db, config.emergencyDisabled)).map((s) => ({
    name: s.name, label: SWITCH_LABELS[s.name], active: s.active, enabled: s.enabled, available: s.available, forcedOff: s.forcedOff, updatedAt: s.updatedAt,
  }));
  for (const s of switches) {
    if (!s.available) continue;
    if (s.forcedOff) warn('info', 'switch_forced_off', `${s.label} is forced off by the server configuration (EMERGENCY_DISABLE).`);
    // F8: integrations is an opt-in capability whose normal state is off, so being off is not worth a warning.
    else if (!s.active && s.name !== 'integrations') warn('info', 'switch_off', `${s.label} is switched off.`);
  }

  let encryption: NonNullable<SecurityStatus['encryption']> | undefined;
  try {
    encryption = await encryptionStatus(db, config, ownerId);
  } catch {
    encryption = undefined; // tables not migrated: nothing to report
  }
  if (encryption?.initialised && !encryption.healthy) {
    warn('critical', 'encryption_keys_unhealthy', `The encryption keys do not load (${encryption.problem}). Follow the encryption recovery runbook; do not re-create keys.`);
  } else if (encryption?.initialised && (!encryption.lastRecoveryCheckAt || now.getTime() - Date.parse(encryption.lastRecoveryCheckAt) > 365 * 24 * 60 * 60 * 1000)) {
    warn('info', 'recovery_key_check_due', 'Check your offline recovery key on the server: npm run security:recovery-key -- verify.');
  }

  return {
    generatedAt: now.toISOString(),
    audit,
    keys,
    sessions: { active: sessions },
    devices: { active: devices },
    permissions: { enabled, disabled },
    actions,
    switches,
    warnings,
    ...(encryption ? { encryption } : {}),
  };
}
