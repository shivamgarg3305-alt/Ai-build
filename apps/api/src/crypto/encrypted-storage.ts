// F10.5: encrypted-storage foundation (docs/ENCRYPTION.md sections 8 and 13; migration 0020). NOT USED BY THE
// APPLICATION: normal reads and writes still use the plaintext columns. This module gives a future migration stage:
//
//   FIELD_REGISTRY      every field the approved inventory marks E, with its *_ct column, the row id and owner columns
//                       and the record version that bind its associated data (table, column, row, owner, version).
//   encryptForField /   the storage-layer read and write for one encrypted field, using the F10.1 AES-GCM functions
//   readEncryptedField  and the owner's F10.2 key hierarchy. No second encryption implementation.
//   backfill            fills *_ct from the plaintext in rowid order, in batches, each batch ONE atomic statement group
//                       with its deterministic checkpoint (the last rowid done), so an interruption resumes exactly
//                       where it stopped. Every value is decrypted and compared with the original before it is
//                       written; a write happens only if the plaintext is still the same and the column still empty.
//                       An existing ciphertext is never overwritten: if it does not decrypt to the plaintext, the
//                       backfill stops and reports the row (by id only).
//   verify              decrypts every *_ct and compares it with the plaintext; reports missing, mismatched or
//                       corrupt values by row id and count, never content. Only a clean report moves the state to
//                       'verified'.
//   rollback            before any commit (the only states that exist in this stage): clears the *_ct columns and the
//                       checkpoints and returns to 'plaintext'. The plaintext is never touched, so nothing is lost.
//
// Deliberately readable fields (structure, event dates, statuses, ids, times) are listed in ENCRYPTION.md section 8.
// No plaintext search index is created. Nothing here purges plaintext, runs VACUUM or touches the WAL or backups.
import { withAuditChain } from '../auth/audit';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { SessionKey } from '../env';
import { CryptoError, decryptField, encryptField, type FieldContext } from './content-crypto';
import type { KeyHierarchy } from './key-store';

export interface EncryptedFieldSpec {
  table: string;
  /** The plaintext column (also the "column" bound into the associated data). */
  column: string;
  ctColumn: string;
  /** The column holding the row's identity (bound as the row id). */
  idColumn: string;
  /** The column holding the owner's user id. */
  ownerColumn: string;
  /** The column holding the record version bound into the associated data, or null for unversioned rows. */
  versionColumn: string | null;
}

const spec = (table: string, column: string, opts: { id?: string; owner?: string; version?: string } = {}): EncryptedFieldSpec => ({
  table,
  column,
  ctColumn: `${column}_ct`,
  idColumn: opts.id ?? 'id',
  ownerColumn: opts.owner ?? 'user_id',
  versionColumn: opts.version ?? null,
});

/** Every E field of the approved inventory (ENCRYPTION.md section 8), in backfill order. */
export const FIELD_REGISTRY: readonly EncryptedFieldSpec[] = [
  spec('users', 'email', { owner: 'id' }),
  spec('users', 'display_name', { owner: 'id' }),
  spec('sessions', 'device_label'),
  spec('trusted_devices', 'label'),
  spec('conversations', 'title'),
  spec('messages', 'content'),
  spec('user_preferences', 'text'),
  spec('personality_settings', 'settings', { id: 'user_id' }),
  spec('notification_preferences', 'preferences', { id: 'user_id' }),
  spec('memories', 'content', { version: 'version' }),
  spec('memories', 'subject', { version: 'version' }),
  spec('memories', 'attribute', { version: 'version' }),
  spec('memories', 'metadata', { version: 'version' }),
  spec('memory_versions', 'content', { version: 'version' }),
  spec('memory_versions', 'source_ref', { version: 'version' }),
  spec('memory_versions', 'reason', { version: 'version' }),
  spec('life_entities', 'title', { version: 'version' }),
  spec('life_entity_versions', 'title', { version: 'version' }),
  spec('life_entity_versions', 'details', { version: 'version' }),
  spec('life_entity_versions', 'note', { version: 'version' }),
  spec('life_entity_versions', 'source_ref', { version: 'version' }),
  spec('life_links', 'note'),
  spec('life_links', 'source_ref'),
  spec('integration_records', 'title'),
  spec('integration_records', 'body'),
  spec('integration_records', 'external_id'),
  spec('integration_connections', 'credential_ref'),
  spec('action_requests', 'payload'),
  spec('action_requests', 'summary'),
  spec('action_requests', 'purpose'),
  spec('action_requests', 'result'),
  spec('operator_sandbox_items', 'title'),
];

/**
 * K fields (keyed hashes) created by migration 0020, with what each will hash. They are NOT filled in this stage: each
 * needs its canonical input defined with its consumer (a later stage). Listed so no column exists without its purpose.
 */
export const KEYED_HASH_COLUMNS: readonly { table: string; column: string; purpose: string; input: string }[] = [
  { table: 'users', column: 'email_lookup', purpose: 'email.v1', input: 'canonicalEmail(email): the existing emailSchema parse (ENCRYPTION.md 8a)' },
  { table: 'memories', column: 'subject_mac', purpose: 'memory_subject.v1', input: 'the normalised subject key' },
  { table: 'memories', column: 'attribute_mac', purpose: 'memory_attribute.v1', input: 'the normalised attribute key' },
  { table: 'memories', column: 'content_mac', purpose: 'memory_content.v1', input: 'normalise(content), for duplicate detection' },
  { table: 'integration_records', column: 'external_id_mac', purpose: 'integration_external_id.v1', input: 'provider, scope and external id' },
  { table: 'integration_records', column: 'content_mac', purpose: 'integration_content.v2', input: 'kind, title, body and date (replaces the unkeyed content_hash)' },
  { table: 'action_requests', column: 'payload_mac', purpose: 'action_payload.v2', input: 'the canonical type, resource and payload (replaces the unkeyed payload_hash)' },
  { table: 'action_approvals', column: 'payload_mac', purpose: 'action_payload.v2', input: 'the same value as its action' },
  { table: 'exchange_requests', column: 'request_mac', purpose: 'exchange_request.v2', input: 'conversation id and message (replaces the unkeyed request_hash)' },
];

interface FieldRow {
  rid: number;
  rowId: string;
  ownerId: string;
  recordVersion: number | null;
  plain: string | null;
  ct: string | null;
}

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new CryptoError('invalid_context');
  return name;
};

function selectSql(s: EncryptedFieldSpec, where: string): string {
  const version = s.versionColumn ? ident(s.versionColumn) : 'NULL';
  return `SELECT rowid AS rid, ${ident(s.idColumn)} AS rowId, ${ident(s.ownerColumn)} AS ownerId, ${version} AS recordVersion, ${ident(s.column)} AS plain, ${ident(s.ctColumn)} AS ct
          FROM ${ident(s.table)} ${where}`;
}

/** The associated-data context of one field of one row. */
export const contextOf = (s: EncryptedFieldSpec, row: { rowId: string; ownerId: string; recordVersion: number | null }): FieldContext => ({
  table: s.table,
  column: s.column,
  rowId: String(row.rowId),
  ownerId: String(row.ownerId),
  recordVersion: row.recordVersion === null || row.recordVersion === undefined ? null : Number(row.recordVersion),
});

/** Storage-layer write: the ciphertext for a field value (current data key, fresh nonce, bound context). */
export const encryptForField = (keys: KeyHierarchy, s: EncryptedFieldSpec, row: { rowId: string; ownerId: string; recordVersion: number | null }, plaintext: string) =>
  encryptField(keys.dataKeys, contextOf(s, row), plaintext);

/** Storage-layer read: the plaintext of a stored ciphertext (throws CryptoError on any mismatch or damage). */
export const readEncryptedField = (keys: KeyHierarchy, s: EncryptedFieldSpec, row: { rowId: string; ownerId: string; recordVersion: number | null }, ciphertext: string) =>
  decryptField(keys.dataKeys, contextOf(s, row), ciphertext);

/** Nothing to protect: NULL, or the empty tombstone sentinel (erased records keep '' readable, section 4). */
const nothingToEncrypt = (plain: string | null) => plain === null || plain === '';

export interface BackfillContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
}

export type EncryptionState = 'plaintext' | 'backfilling' | 'verified';

export async function encryptionState(db: Database): Promise<{ state: EncryptionState; dkVersion: string | null }> {
  const row = await db.first<{ state: EncryptionState; dk_version: string | null }>('SELECT state, dk_version FROM encryption_state WHERE id = 1');
  if (!row) throw new CryptoError('inconsistent_key_records');
  return { state: row.state, dkVersion: row.dk_version };
}

async function audited(ctx: BackfillContext, event: string, metadata: Record<string, unknown>, statements: SqlStatement[]): Promise<void> {
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => ({
    statements: [...statements, (await link.insert({ userId: ctx.userId, event, entityType: 'encryption_storage', entityId: ctx.userId, metadata }, ctx.now)).statement],
    result: undefined,
  }));
}

/** Starts (or resumes) the backfill: state 'backfilling', one pending checkpoint per field. Idempotent. */
export async function startBackfill(ctx: BackfillContext, keys: KeyHierarchy): Promise<void> {
  const { state } = await encryptionState(ctx.db);
  const ts = ctx.now.toISOString();
  const checkpoints: SqlStatement[] = FIELD_REGISTRY.map((s) => ({
    sql: "INSERT INTO encryption_backfill_progress (table_name, column_name, status, updated_at) VALUES (?, ?, 'pending', ?) ON CONFLICT(table_name, column_name) DO NOTHING",
    params: [s.table, s.column, ts],
  }));
  if (state === 'backfilling') {
    await ctx.db.batch(checkpoints);
    return;
  }
  await audited(ctx, 'encryption.backfill_started', { fields: FIELD_REGISTRY.length, dataKey: keys.dataKeys.current, from: state }, [
    ...checkpoints,
    { sql: "UPDATE encryption_state SET state = 'backfilling', dk_version = ?, updated_at = ? WHERE id = 1 AND state = ?", params: [keys.dataKeys.current, ts, state] },
  ]);
}

export class BackfillStopped extends Error {
  constructor(readonly code: 'existing_ciphertext_mismatch' | 'foreign_owner' | 'not_backfilling', readonly table: string, readonly column: string, readonly rowIds: string[]) {
    super(`backfill stopped: ${code}`);
    this.name = 'BackfillStopped';
  }
}

/**
 * One batch of the backfill for the next unfinished field: up to `batchSize` rows after the checkpoint, in rowid order.
 * The ciphertext writes and the new checkpoint are ONE atomic batch. Returns what it did, or null when every field is
 * done.
 */
export async function runBackfillBatch(ctx: BackfillContext, keys: KeyHierarchy, batchSize = 200): Promise<{ table: string; column: string; encrypted: number; skipped: number; done: boolean } | null> {
  if ((await encryptionState(ctx.db)).state !== 'backfilling') throw new BackfillStopped('not_backfilling', '', '', []);
  const progress = await ctx.db.all<{ table_name: string; column_name: string; last_rowid: number }>("SELECT table_name, column_name, last_rowid FROM encryption_backfill_progress WHERE status = 'pending'");
  const s = FIELD_REGISTRY.find((f) => progress.some((p) => p.table_name === f.table && p.column_name === f.column));
  if (!s) return null;
  const checkpoint = progress.find((p) => p.table_name === s.table && p.column_name === s.column)!;
  const rows = await ctx.db.all<FieldRow>(`${selectSql(s, 'WHERE rowid > ?')} ORDER BY rowid LIMIT ?`, [checkpoint.last_rowid, batchSize]);
  const ts = ctx.now.toISOString();
  if (rows.length === 0) {
    await ctx.db.batch([{ sql: "UPDATE encryption_backfill_progress SET status = 'done', updated_at = ? WHERE table_name = ? AND column_name = ? AND last_rowid = ?", params: [ts, s.table, s.column, checkpoint.last_rowid] }]);
    return { table: s.table, column: s.column, encrypted: 0, skipped: 0, done: true };
  }
  const writes: SqlStatement[] = [];
  const mismatched: string[] = [];
  const foreign: string[] = [];
  let skipped = 0;
  for (const row of rows) {
    // The hierarchy is one owner's: a row of any other owner (or of none) is never encrypted under it.
    if (row.ownerId !== keys.ownerId) {
      foreign.push(String(row.rowId));
      continue;
    }
    if (nothingToEncrypt(row.plain)) {
      skipped++;
      continue;
    }
    if (row.ct !== null) {
      // Already migrated (a repeated attempt): accepted only if it decrypts to exactly the current plaintext.
      const ok = await readEncryptedField(keys, s, row, row.ct).then((p) => p === row.plain, () => false);
      if (ok) skipped++;
      else mismatched.push(String(row.rowId));
      continue;
    }
    const ct = await encryptForField(keys, s, row, row.plain!);
    // Verified against the original before anything is written.
    if ((await readEncryptedField(keys, s, row, ct)) !== row.plain) throw new CryptoError('authentication_failed');
    // Lands only if the plaintext (compared byte for byte), the bound record version and the empty copy are all still
    // as read: a newer application write (F10.6 dual-write) always wins, and stale plaintext is never sealed over it.
    const versionGuard = s.versionColumn ? ` AND ${ident(s.versionColumn)} IS ?` : '';
    writes.push({
      sql: `UPDATE ${ident(s.table)} SET ${ident(s.ctColumn)} = ? WHERE rowid = ? AND ${ident(s.column)} IS ? COLLATE BINARY AND ${ident(s.ctColumn)} IS NULL${versionGuard}`,
      params: [ct, row.rid, row.plain, ...(s.versionColumn ? [row.recordVersion] : [])] as SqlValue[],
    });
  }
  if (foreign.length > 0) throw new BackfillStopped('foreign_owner', s.table, s.column, foreign);
  if (mismatched.length > 0) throw new BackfillStopped('existing_ciphertext_mismatch', s.table, s.column, mismatched);
  const last = rows.at(-1)!.rid;
  await ctx.db.batch([
    ...writes,
    {
      // The checkpoint moves only from where this batch started (a concurrent run cannot both advance it).
      sql: 'UPDATE encryption_backfill_progress SET last_rowid = ?, encrypted = encrypted + ?, skipped = skipped + ?, updated_at = ? WHERE table_name = ? AND column_name = ? AND last_rowid = ?',
      params: [last, writes.length, skipped, ts, s.table, s.column, checkpoint.last_rowid],
    },
  ]);
  return { table: s.table, column: s.column, encrypted: writes.length, skipped, done: false };
}

/** Runs batches until every field is done (or `maxBatches` is reached: the checkpoints make stopping anywhere safe). */
export async function runBackfill(ctx: BackfillContext, keys: KeyHierarchy, options: { batchSize?: number; maxBatches?: number } = {}): Promise<{ batches: number; finished: boolean }> {
  let batches = 0;
  while (batches < (options.maxBatches ?? Number.POSITIVE_INFINITY)) {
    const result = await runBackfillBatch(ctx, keys, options.batchSize);
    if (!result) return { batches, finished: true };
    batches++;
  }
  return { batches, finished: false };
}

export interface FieldVerification {
  table: string;
  column: string;
  rows: number;
  verified: number;
  /** Plaintext present but no ciphertext. */
  missing: string[];
  /** Ciphertext authenticates but decrypts to something else (stale: the plaintext changed after the backfill). */
  mismatched: string[];
  /** Ciphertext that does not authenticate (damaged, moved from another row, or under an unknown key). */
  corrupt: string[];
  /** Ciphertext where there is nothing to protect (an erased record). */
  unexpected: string[];
  /** Rows of another owner (or of none): not this hierarchy's to encrypt or read. */
  foreignOwner: string[];
}

/**
 * Decrypts every stored ciphertext and compares it with the plaintext. Reports by row id and count only. A clean
 * report with every checkpoint done moves the state to 'verified' (audited); anything else leaves it as it is.
 */
export async function verifyBackfill(ctx: BackfillContext, keys: KeyHierarchy): Promise<{ ok: boolean; fields: FieldVerification[] }> {
  const fields: FieldVerification[] = [];
  for (const s of FIELD_REGISTRY) {
    const report: FieldVerification = { table: s.table, column: s.column, rows: 0, verified: 0, missing: [], mismatched: [], corrupt: [], unexpected: [], foreignOwner: [] };
    for (const row of await ctx.db.all<FieldRow>(`${selectSql(s, '')} ORDER BY rowid`)) {
      report.rows++;
      if (row.ownerId !== keys.ownerId) {
        report.foreignOwner.push(String(row.rowId));
        continue;
      }
      if (nothingToEncrypt(row.plain)) {
        if (row.ct !== null) report.unexpected.push(String(row.rowId));
        continue;
      }
      if (row.ct === null) {
        report.missing.push(String(row.rowId));
        continue;
      }
      try {
        if ((await readEncryptedField(keys, s, row, row.ct)) === row.plain) report.verified++;
        else report.mismatched.push(String(row.rowId));
      } catch {
        report.corrupt.push(String(row.rowId));
      }
    }
    fields.push(report);
  }
  const clean = fields.every((f) => f.missing.length + f.mismatched.length + f.corrupt.length + f.unexpected.length + f.foreignOwner.length === 0);
  const pending = (await ctx.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status <> 'done'"))!.n;
  const { state } = await encryptionState(ctx.db);
  const ok = clean && pending === 0 && state !== 'plaintext';
  if (ok && state === 'backfilling') {
    await audited(ctx, 'encryption.backfill_verified', { fields: fields.length, values: fields.reduce((n, f) => n + f.verified, 0) }, [
      { sql: "UPDATE encryption_state SET state = 'verified', updated_at = ? WHERE id = 1 AND state = 'backfilling'", params: [ctx.now.toISOString()] },
    ]);
  }
  return { ok, fields };
}

/**
 * Rollback before any commit: clears every *_ct column and checkpoint and returns to 'plaintext', in one audited batch.
 * The plaintext columns are not touched, so no data is lost.
 */
export async function rollbackBackfill(ctx: BackfillContext): Promise<void> {
  const { state } = await encryptionState(ctx.db);
  if (state === 'plaintext') return;
  const ts = ctx.now.toISOString();
  await audited(ctx, 'encryption.backfill_rolled_back', { from: state }, [
    ...FIELD_REGISTRY.map((s) => ({ sql: `UPDATE ${ident(s.table)} SET ${ident(s.ctColumn)} = NULL WHERE ${ident(s.ctColumn)} IS NOT NULL` })),
    { sql: 'DELETE FROM encryption_backfill_progress' },
    { sql: "UPDATE encryption_state SET state = 'plaintext', dk_version = NULL, updated_at = ? WHERE id = 1 AND state = ?", params: [ts, state] },
  ]);
}
