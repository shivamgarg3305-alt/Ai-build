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
import { emailSchema } from '@assistant/shared';
import { CryptoError, decryptField, encryptField, keyedHash, keyedHashCandidates, keyedHashMatches, type FieldContext } from './content-crypto';
import type { KeyHierarchy } from './key-store';
import { sha256Hex } from '../assistant/layers';
import { lifeSearchText, normalise } from './search-text';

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
  // Family legacy (migration 0027): the owner's label for a family member.
  spec('family_members', 'label'),
  // F6 knowledge library (migration 0028): the item title; each version's text and original file name.
  spec('library_items', 'title'),
  spec('library_versions', 'content', { version: 'version' }),
  spec('library_versions', 'source_name', { version: 'version' }),
  // Principle 16 (migration 0031): the owner's observations in a recorded goal review.
  spec('goal_reviews', 'observations'),
  // F6 (migration 0030): the original PDF or Word file (base64) of an imported document, on version 1.
  spec('library_versions', 'original', { version: 'version' }),
  // R6 (migration 0034): the owner's reminder text, in each recorded version (append-only).
  spec('owner_reminder_versions', 'text'),
];

/**
 * F10.12 Stage C preparation part 2: the encrypted columns that were NOT NULL before migration 0024 (checked by
 * test/f10-12-stage-c2.test.ts against the 0023 schema). Erasure writes '' (or '{}') to them, never NULL; so after
 * commitment one of these with neither plaintext nor copy is a purged value that LOST its copy, never an erased one.
 */
export const PURGE_REQUIRED: ReadonlySet<string> = new Set([
  'users.email', 'users.display_name', 'trusted_devices.label', 'messages.content', 'user_preferences.text', 'personality_settings.settings',
  'notification_preferences.preferences', 'memories.content', 'memories.metadata', 'memory_versions.content', 'life_entities.title',
  'life_entity_versions.title', 'life_entity_versions.details', 'integration_records.title', 'integration_records.body',
  'integration_records.external_id', 'action_requests.payload', 'action_requests.summary', 'operator_sandbox_items.title',
]);

/** F10.12: whether the database is committed (its encryption_commitment row exists; none before migration 0024). */
export async function isCommitted(db: Database): Promise<boolean> {
  if ((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'encryption_commitment'"))?.n !== 1) return false;
  return (await db.first<{ c: number }>('SELECT EXISTS (SELECT 1 FROM encryption_commitment) AS c'))?.c === 1;
}

/**
 * F10.7: the keyed lookup hashes (K fields, migration 0020) that are maintained: HMAC-SHA-256 under the owner's index
 * key (IK) or lookup key (LK), over `evie.<purpose>|<owner>|<input>` (content-crypto keyedHash), stored as
 * `hmac:v1:<key version>:<hex>`. Each is an EQUALITY lookup only (deterministic: equal inputs give equal hashes for
 * one owner and key version); none supports substring or word search.
 *
 * `drivers` are the readable columns of the same row the input is computed from: migration 0022 requires a new hash in
 * the same statement whenever one of them changes (and no hash when `input` gives null), as 0021 does for copies.
 */
export interface KeyedHashSpec {
  table: string;
  /** The hash column. */
  column: string;
  ring: 'index' | 'lookup';
  purpose: string;
  idColumn: string;
  ownerColumn: string;
  drivers: readonly string[];
  /** The hash input from the driver values, or null when there is nothing to hash (no hash is stored). */
  input(values: Readonly<Record<string, string | null>>): string | null;
  /** SQL over a row alias (`{r}`) that is true exactly when `input` gives null (used by migration 0022). */
  absentSql: string;
  /** Inputs that must already be in canonical form (the email): a stored value that is not stops the backfill. */
  canonical?(value: string): boolean;
  /**
   * F10.12: statements that carry a newly written hash to rows bound to this one, in the same batch as the write (the
   * approvals of an action carry its payload hash). Each must be conditional on the hash having landed.
   */
  companions?(row: { rowId: string; hash: string; previous: string | null }): SqlStatement[];
}

const text = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? null : v);
export const KEYED_HASH_REGISTRY: readonly KeyedHashSpec[] = [
  {
    // Sign-in and uniqueness (ENCRYPTION.md 8a): the stored address is already canonical (emailSchema: trimmed,
    // ASCII lower case), and must stay so; the hash is of exactly that form.
    table: 'users', column: 'email_lookup', ring: 'lookup', purpose: 'email.v1', idColumn: 'id', ownerColumn: 'id', drivers: ['email'],
    input: (v) => text(v['email']), absentSql: "COALESCE({r}.email, '') = ''",
    // F10.12: canonical means ASCII only and already ASCII-lower-cased (emailSchema folds exactly as SQLite NOCASE), so
    // equal hashes <=> byte-equal addresses <=> NOCASE-equal addresses, and idx_users_email_lookup is as strict as
    // users.email UNIQUE COLLATE NOCASE.
    canonical: (value) => isNocaseCanonicalEmail(value),
  },
  {
    // Duplicate detection: the normalised content (search_text = normalise(content)).
    table: 'memories', column: 'content_mac', ring: 'index', purpose: 'memory_content.v1', idColumn: 'id', ownerColumn: 'user_id', drivers: ['search_text'],
    input: (v) => text(v['search_text']), absentSql: "COALESCE({r}.search_text, '') = ''",
  },
  {
    // Conflict detection: the normalised subject and attribute keys.
    table: 'memories', column: 'subject_mac', ring: 'index', purpose: 'memory_subject.v1', idColumn: 'id', ownerColumn: 'user_id', drivers: ['subject'],
    input: (v) => text(v['subject']), absentSql: "COALESCE({r}.subject, '') = ''",
  },
  {
    table: 'memories', column: 'attribute_mac', ring: 'index', purpose: 'memory_attribute.v1', idColumn: 'id', ownerColumn: 'user_id', drivers: ['attribute'],
    input: (v) => text(v['attribute']), absentSql: "COALESCE({r}.attribute, '') = ''",
  },
  {
    // Import identity: one provider item, also after deletion (a deleted item is never imported again).
    table: 'integration_records', column: 'external_id_mac', ring: 'index', purpose: 'integration_external_id.v1', idColumn: 'id', ownerColumn: 'user_id',
    drivers: ['provider', 'scope', 'external_id'],
    input: (v) => (text(v['external_id']) === null ? null : JSON.stringify([v['provider'], v['scope'], v['external_id']])),
    absentSql: "COALESCE({r}.external_id, '') = ''",
  },
  {
    // Change detection on re-import: the same inputs as the unkeyed content_hash (kept while plaintext is authoritative).
    table: 'integration_records', column: 'content_mac', ring: 'index', purpose: 'integration_content.v2', idColumn: 'id', ownerColumn: 'user_id',
    drivers: ['kind', 'title', 'body', 'occurred_at', 'content_hash'],
    input: (v) => (v['content_hash'] === null || v['content_hash'] === undefined ? null : JSON.stringify([v['kind'], v['title'], v['body'], v['occurred_at']])),
    absentSql: '{r}.content_hash IS NULL',
  },
  {
    // F10.12 approval binding: the action's type, resource and payload exactly as stored. The approval carries the same
    // hash (action_approvals.payload_mac, copied in the approving statement, never computed from client input), and
    // execution recomputes it from the stored payload before anything runs. Never sent to the browser.
    table: 'action_requests', column: 'payload_mac', ring: 'index', purpose: 'action_payload.v1', idColumn: 'id', ownerColumn: 'user_id',
    drivers: ['type', 'resource', 'payload'],
    input: (v) => (text(v['payload']) === null ? null : JSON.stringify([v['type'], v['resource'], v['payload']])),
    absentSql: "COALESCE({r}.payload, '') = ''",
    companions: ({ rowId, hash, previous }) => [
      {
        // Only approvals of the SAME payload (their unkeyed hash is the action's), and only once the action holds the hash.
        sql: `UPDATE action_approvals SET payload_mac = ?
              WHERE action_id = ? AND payload_mac IS ?
                AND payload_hash = (SELECT payload_hash FROM action_requests WHERE id = ? AND payload_mac = ?)`,
        params: [hash, rowId, previous, rowId, hash],
      },
    ],
  },
];

/**
 * F10.12: keyed hashes the APPLICATION maintains from values that are not stored in the row (so no backfill can compute
 * them), with the same key rings, format and rollback as KEYED_HASH_REGISTRY. Migration 0023 enforces their rules:
 *
 *   exchange_requests.request_mac   the conversation and message of an F4 idempotent request (written at claim time,
 *                                   compared on every retry in preference to the unkeyed request_hash).
 *   action_approvals.payload_mac    the approved action's payload_mac, copied in the approving statement; backfilled
 *                                   with the action's hash (KEYED_HASH_REGISTRY companions).
 */
export interface AppKeyedHashSpec {
  table: string;
  column: string;
  ring: 'index' | 'lookup';
  purpose: string;
  /** Where the value comes from (copied hashes are never computed from client input). */
  source: 'computed' | 'copied';
}
export const APP_KEYED_HASHES: readonly AppKeyedHashSpec[] = [
  { table: 'exchange_requests', column: 'request_mac', ring: 'index', purpose: 'exchange_request.v1', source: 'computed' },
  { table: 'action_approvals', column: 'payload_mac', ring: 'index', purpose: 'action_payload.v1', source: 'copied' },
];
/** Keyed-hash columns created by migration 0020 that are still not maintained: none since F10.12. */
export const DEFERRED_KEYED_HASH_COLUMNS: readonly { table: string; column: string; reason: string }[] = [];

/** F10.12: ASCII only, no ASCII upper case, and accepted as an email address (emailSchema, which folds as NOCASE). */
export const isNocaseCanonicalEmail = (value: string) =>
  /^[\x21-\x7e]+$/.test(value) && !/[A-Z]/.test(value) && emailSchema.safeParse(value).data === value;

const appSpecOf = (table: string, column: string): AppKeyedHashSpec => {
  const k = APP_KEYED_HASHES.find((x) => x.table === table && x.column === column && x.source === 'computed');
  if (!k) throw new Error(`not an application-computed keyed hash: ${table}.${column}`);
  return k;
};
/** An application-computed keyed hash (APP_KEYED_HASHES) of an input, under the current key version. */
export const appKeyedHashFor = (keys: KeyHierarchy, table: string, column: string, ownerId: string, input: string) => {
  const k = appSpecOf(table, column);
  return keyedHash(ringOf(keys, k), k.purpose, ownerId, input);
};
/** Whether a stored application-computed keyed hash is the hash of the input (any key version held; constant time). */
export const appKeyedHashMatches = (keys: KeyHierarchy, table: string, column: string, ownerId: string, input: string, stored: string) => {
  const k = appSpecOf(table, column);
  return keyedHashMatches(ringOf(keys, k), k.purpose, ownerId, input, stored);
};

export const keyedHashSpecOf = (table: string, column: string): KeyedHashSpec => {
  const k = KEYED_HASH_REGISTRY.find((x) => x.table === table && x.column === column);
  if (!k) throw new Error(`not a maintained keyed hash: ${table}.${column}`);
  return k;
};
const ringOf = (keys: KeyHierarchy, k: { ring: 'index' | 'lookup' }) => (k.ring === 'lookup' ? keys.lookupKeys : keys.indexKeys);

/** The keyed hash of an input under the CURRENT key version (owner-scoped by the key and by the owner in the input). */
export const keyedHashFor = (keys: KeyHierarchy, k: KeyedHashSpec, ownerId: string, input: string) => keyedHash(ringOf(keys, k), k.purpose, ownerId, input);
/** The hash of an input under EVERY key version held: an equality lookup matches any of them during a rotation. */
export const keyedHashCandidatesFor = (keys: KeyHierarchy, k: KeyedHashSpec, ownerId: string, input: string) => keyedHashCandidates(ringOf(keys, k), k.purpose, ownerId, input);
/** Whether a stored hash is the hash of the input (under the key version it names; constant time). */
export const keyedHashMatchesFor = (keys: KeyHierarchy, k: KeyedHashSpec, ownerId: string, input: string, stored: string) => keyedHashMatches(ringOf(keys, k), k.purpose, ownerId, input, stored);
/** The key version a stored hash names (null if malformed). */
export const keyedHashVersion = (stored: string) => /^hmac:v1:([a-z0-9]{1,16}):[0-9a-f]{64}$/.exec(stored)?.[1] ?? null;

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

// F10.10a fix: these queries alias the record id as "rowId", and SQLite identifiers are case-insensitive, so an
// "ORDER BY rowid" resolved to that alias (the random id text) instead of the table's rowid: batches came in random
// order and the checkpoint (the last row's rowid) could pass rows never written. Always order by "rid" (the rowid).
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
  // One checkpoint per encrypted field (keyed by its plaintext column) and per keyed hash (keyed by its hash column).
  const checkpoints: SqlStatement[] = [...FIELD_REGISTRY.map((s) => [s.table, s.column]), ...KEYED_HASH_REGISTRY.map((k) => [k.table, k.column])].map(([table, column]) => ({
    sql: "INSERT INTO encryption_backfill_progress (table_name, column_name, status, updated_at) VALUES (?, ?, 'pending', ?) ON CONFLICT(table_name, column_name) DO NOTHING",
    params: [table!, column!, ts],
  }));
  if (state === 'backfilling') {
    await ctx.db.batch(checkpoints);
    return;
  }
  await audited(ctx, 'encryption.backfill_started', { fields: FIELD_REGISTRY.length, keyedHashes: KEYED_HASH_REGISTRY.length, dataKey: keys.dataKeys.current, from: state }, [
    // F10.7: a re-run from 'verified' (for example after a key rotation) starts every checkpoint again: it re-verifies
    // every value and re-keys keyed hashes made under an older key version. Nothing already verified is rewritten.
    ...(state === 'verified' ? [{ sql: "UPDATE encryption_backfill_progress SET status = 'pending', last_rowid = 0, updated_at = ?", params: [ts] }] : []),
    ...checkpoints,
    { sql: "UPDATE encryption_state SET state = 'backfilling', dk_version = ?, updated_at = ? WHERE id = 1 AND state = ?", params: [keys.dataKeys.current, ts, state] },
  ]);
}

export class BackfillStopped extends Error {
  constructor(
    readonly code: 'existing_ciphertext_mismatch' | 'existing_hash_mismatch' | 'non_canonical_value' | 'foreign_owner' | 'not_backfilling' | 'not_verified' | 'unknown_key_version' | 'unique_conflict',
    readonly table: string,
    readonly column: string,
    readonly rowIds: string[],
  ) {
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
  if (!s) {
    // F10.7: the keyed hashes, after every encrypted field.
    const k = KEYED_HASH_REGISTRY.find((x) => progress.some((p) => p.table_name === x.table && p.column_name === x.column));
    return k ? hashBatch(ctx, keys, k, progress.find((p) => p.table_name === k.table && p.column_name === k.column)!.last_rowid, batchSize) : null;
  }
  const checkpoint = progress.find((p) => p.table_name === s.table && p.column_name === s.column)!;
  const rows = await ctx.db.all<FieldRow>(`${selectSql(s, 'WHERE rowid > ?')} ORDER BY rid LIMIT ?`, [checkpoint.last_rowid, batchSize]);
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

interface HashRow {
  rid: number;
  rowId: string;
  ownerId: string;
  hash: string | null;
  [driver: string]: string | number | null;
}
const fieldSpecOf = (table: string, column: string) => FIELD_REGISTRY.find((f) => f.table === table && f.column === column) ?? null;

/**
 * F10.12 Stage C preparation part 2: derived plaintext drivers (purged together with their source) and how they are
 * recomputed from the decrypted source, exactly as the application computes them when writing.
 */
const DERIVED_DRIVERS: Readonly<Record<string, { sources: readonly string[]; derive(v: Readonly<Record<string, string | null>>): Promise<string | null> }>> = {
  // memory/vault.ts: search_text = normalise(content)
  'memories.search_text': { sources: ['content'], derive: async (v) => (v['content'] === null ? null : normalise(v['content']!)) },
  // integrations/service.ts: content_hash = sha256(JSON [kind, title, body, occurred_at])
  'integration_records.content_hash': { sources: ['kind', 'title', 'body', 'occurred_at'], derive: (v) => sha256Hex(JSON.stringify([v['kind'], v['title'], v['body'], v['occurred_at']])) },
};
/** The encrypted columns whose copy can stand in for a purged driver (or a purged source of a derived driver). */
const purgeColumns = (k: KeyedHashSpec): string[] =>
  [...new Set(k.drivers.flatMap((d) => [d, ...(DERIVED_DRIVERS[`${k.table}.${d}`]?.sources ?? [])]))].filter((c) => fieldSpecOf(k.table, c) !== null);
const versionOf = (k: KeyedHashSpec) => purgeColumns(k).map((c) => fieldSpecOf(k.table, c)!.versionColumn).find((v) => v !== null) ?? null;

const hashSelect = (k: KeyedHashSpec, where: string) => {
  const extra = purgeColumns(k).map((c) => `${ident(c)} AS "p_${ident(c)}", ${ident(`${c}_ct`)} AS "ct_${ident(c)}"`);
  const version = versionOf(k);
  return `SELECT rowid AS rid, ${ident(k.idColumn)} AS rowId, ${ident(k.ownerColumn)} AS ownerId, ${ident(k.column)} AS hash, ${k.drivers.map((d) => `${ident(d)} AS "d_${ident(d)}"`).join(', ')}${extra.length ? `, ${extra.join(', ')}` : ''}${version ? `, ${ident(version)} AS "rv"` : ''}
   FROM ${ident(k.table)} ${where}`;
};
const driverValues = (k: KeyedHashSpec, row: HashRow): Record<string, string | null> =>
  Object.fromEntries(k.drivers.map((d) => [d, row[`d_${d}`] === null || row[`d_${d}`] === undefined ? null : String(row[`d_${d}`])]));
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

interface EffectiveInputs {
  /** The driver values a keyed hash is computed from: the stored ones, or (purged) the decrypted copies. */
  values: Record<string, string | null>;
  /** The driver values as stored (what a conditional write compares). */
  raw: Record<string, string | null>;
  /** Columns read from their copy (purged). */
  purged: string[];
  /** A purged value whose copy does not authenticate. */
  corrupt: boolean;
}

/**
 * F10.12 Stage C preparation part 2: the inputs of a keyed hash for one row. Before commitment exactly the stored
 * driver values (unchanged behaviour). After commitment a PURGED driver (plaintext NULL, copy present) is read from its
 * decrypted copy, and a purged derived driver is recomputed from its decrypted source; a value that is merely empty or
 * NULL without a copy (erased, or never set) stays as it is: it is never invented from anything.
 */
async function effectiveInputs(keys: KeyHierarchy, k: KeyedHashSpec, row: HashRow, committed: boolean): Promise<EffectiveInputs> {
  const raw = driverValues(k, row);
  const values = { ...raw };
  const purged: string[] = [];
  let corrupt = false;
  if (!committed) return { values, raw, purged, corrupt };
  const plain: Record<string, string | null> = {};
  for (const c of purgeColumns(k)) {
    const p = str(row[`p_${c}`]);
    const ct = str(row[`ct_${c}`]);
    if (p === null && ct !== null) {
      try {
        plain[c] = await readEncryptedField(keys, fieldSpecOf(k.table, c)!, { rowId: String(row.rowId), ownerId: String(row.ownerId), recordVersion: row['rv'] === null || row['rv'] === undefined ? null : Number(row['rv']) }, ct);
        purged.push(c);
      } catch {
        corrupt = true;
        plain[c] = null;
      }
    } else plain[c] = p;
  }
  for (const d of k.drivers) if (purged.includes(d)) values[d] = plain[d] ?? null;
  for (const d of k.drivers) {
    const rule = DERIVED_DRIVERS[`${k.table}.${d}`];
    if (!rule || values[d] !== null || !rule.sources.some((x) => purged.includes(x))) continue;
    values[d] = await rule.derive(Object.fromEntries(rule.sources.map((x) => [x, x in plain ? plain[x]! : (values[x] ?? str(row[`p_${x}`]))])));
  }
  return { values, raw, purged, corrupt };
}

/** The condition of a conditional hash write: every driver as stored, and (purged) the copy it was read from. */
const unchangedSql = (k: KeyedHashSpec, e: EffectiveInputs) =>
  [...k.drivers.map((d) => `${ident(d)} IS ? COLLATE BINARY`), ...e.purged.filter((c) => !k.drivers.includes(c)).map((c) => `${ident(c)} IS NULL`), ...e.purged.map((c) => `${ident(`${c}_ct`)} IS ?`)].join(' AND ');
const unchangedParams = (k: KeyedHashSpec, e: EffectiveInputs, row: HashRow): SqlValue[] => [...k.drivers.map((d) => e.raw[d] ?? null), ...e.purged.map((c) => str(row[`ct_${c}`]))];

/**
 * One batch of a keyed hash: fills a missing hash, re-keys a hash made under an older key version (rotation), and
 * leaves a current one. A write lands only if every driver column is still the value hashed (byte for byte) and the
 * hash column is still the value read, so a newer application write always wins. A stored hash that is not the hash
 * of its row's input stops the backfill (row ids only); so does a non-canonical email.
 */
async function hashBatch(ctx: BackfillContext, keys: KeyHierarchy, k: KeyedHashSpec, lastRowid: number, batchSize: number) {
  const rows = await ctx.db.all<HashRow>(`${hashSelect(k, 'WHERE rowid > ?')} ORDER BY rid LIMIT ?`, [lastRowid, batchSize]);
  const ts = ctx.now.toISOString();
  if (rows.length === 0) {
    await ctx.db.batch([{ sql: "UPDATE encryption_backfill_progress SET status = 'done', updated_at = ? WHERE table_name = ? AND column_name = ? AND last_rowid = ?", params: [ts, k.table, k.column, lastRowid] }]);
    return { table: k.table, column: k.column, encrypted: 0, skipped: 0, done: true };
  }
  const ring = ringOf(keys, k);
  const committed = await isCommitted(ctx.db);
  const writes: SqlStatement[] = [];
  const companionWrites: SqlStatement[] = [];
  const stops: Record<'foreign_owner' | 'existing_hash_mismatch' | 'non_canonical_value' | 'existing_ciphertext_mismatch', string[]> = { foreign_owner: [], existing_hash_mismatch: [], non_canonical_value: [], existing_ciphertext_mismatch: [] };
  let skipped = 0;
  for (const row of rows) {
    if (row.ownerId !== keys.ownerId) {
      stops.foreign_owner.push(String(row.rowId));
      continue;
    }
    const eff = await effectiveInputs(keys, k, row, committed);
    if (eff.corrupt) {
      stops.existing_ciphertext_mismatch.push(String(row.rowId));
      continue;
    }
    const input = k.input(eff.values);
    if (input === null) {
      if (row.hash !== null) stops.existing_hash_mismatch.push(String(row.rowId));
      else skipped++;
      continue;
    }
    if (k.canonical && !k.canonical(input)) {
      stops.non_canonical_value.push(String(row.rowId));
      continue;
    }
    if (row.hash !== null) {
      const ok = await keyedHashMatchesFor(keys, k, keys.ownerId, input, row.hash).catch(() => false);
      if (!ok) {
        stops.existing_hash_mismatch.push(String(row.rowId));
        continue;
      }
      if (keyedHashVersion(row.hash) === ring.current) {
        skipped++;
        continue;
      }
    }
    const hash = await keyedHashFor(keys, k, keys.ownerId, input);
    writes.push({
      sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = ? WHERE rowid = ? AND ${ident(k.column)} IS ? AND ${unchangedSql(k, eff)}`,
      params: [hash, row.rid, row.hash, ...unchangedParams(k, eff, row)] as SqlValue[],
    });
    if (k.companions) companionWrites.push(...k.companions({ rowId: String(row.rowId), hash, previous: row.hash }));
  }
  for (const code of ['foreign_owner', 'existing_ciphertext_mismatch', 'non_canonical_value', 'existing_hash_mismatch'] as const) {
    if (stops[code].length > 0) throw new BackfillStopped(code, k.table, k.column, stops[code]);
  }
  await ctx.db.batch([
    ...writes,
    ...companionWrites,
    {
      sql: 'UPDATE encryption_backfill_progress SET last_rowid = ?, encrypted = encrypted + ?, skipped = skipped + ?, updated_at = ? WHERE table_name = ? AND column_name = ? AND last_rowid = ?',
      params: [rows.at(-1)!.rid, writes.length, skipped, ts, k.table, k.column, lastRowid],
    },
  ]);
  return { table: k.table, column: k.column, encrypted: writes.length, skipped, done: false };
}

/**
 * F10.12: keyed-hash catch-up. A keyed hash added to KEYED_HASH_REGISTRY after a database was backfilled (F10.12:
 * action_requests.payload_mac) is missing on the rows written before it existed. This fills ONLY those missing hashes,
 * in 'backfilling' or 'verified', without changing the state and without touching any plaintext or encrypted copy:
 * the same conditional writes as the backfill (drivers byte-for-byte unchanged, hash still NULL), the same stops
 * (foreign owner, non-canonical input), and the same companions (an approval of the SAME payload receives its action's
 * hash). Approvals of an action's current payload that still lack its hash are filled last. Audited with counts only.
 */
export async function catchUpKeyedHashes(ctx: BackfillContext, keys: KeyHierarchy, batchSize = 200): Promise<{ filled: number; columns: Record<string, number> }> {
  const { state } = await encryptionState(ctx.db);
  if (state === 'plaintext') throw new BackfillStopped('not_backfilling', '', '', []);
  const columns: Record<string, number> = {};
  let filled = 0;
  const nullApprovals = async () => (await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM action_approvals WHERE payload_mac IS NULL AND user_id = ?', [keys.ownerId]))!.n;
  const approvalsBefore = await nullApprovals();
  const committed = await isCommitted(ctx.db);
  for (const k of KEYED_HASH_REGISTRY) {
    let last = 0;
    for (;;) {
      const rows = await ctx.db.all<HashRow>(`${hashSelect(k, `WHERE rowid > ? AND ${ident(k.column)} IS NULL`)} ORDER BY rid LIMIT ?`, [last, batchSize]);
      if (rows.length === 0) break;
      last = rows.at(-1)!.rid;
      const writes: SqlStatement[] = [];
      const stops: Record<'foreign_owner' | 'non_canonical_value' | 'existing_ciphertext_mismatch', string[]> = { foreign_owner: [], non_canonical_value: [], existing_ciphertext_mismatch: [] };
      for (const row of rows) {
        if (row.ownerId !== keys.ownerId) {
          stops.foreign_owner.push(String(row.rowId));
          continue;
        }
        const eff = await effectiveInputs(keys, k, row, committed);
        if (eff.corrupt) {
          stops.existing_ciphertext_mismatch.push(String(row.rowId));
          continue;
        }
        const input = k.input(eff.values);
        if (input === null) continue;
        if (k.canonical && !k.canonical(input)) {
          stops.non_canonical_value.push(String(row.rowId));
          continue;
        }
        const hash = await keyedHashFor(keys, k, keys.ownerId, input);
        writes.push({
          sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = ? WHERE rowid = ? AND ${ident(k.column)} IS NULL AND ${unchangedSql(k, eff)}`,
          params: [hash, row.rid, ...unchangedParams(k, eff, row)] as SqlValue[],
        });
        if (k.companions) writes.push(...k.companions({ rowId: String(row.rowId), hash, previous: null }));
      }
      for (const code of ['foreign_owner', 'existing_ciphertext_mismatch', 'non_canonical_value'] as const) {
        if (stops[code].length > 0) throw new BackfillStopped(code, k.table, k.column, stops[code]);
      }
      if (writes.length > 0) await ctx.db.batch(writes);
      const n = (await ctx.db.all<{ id: string }>(`SELECT ${ident(k.idColumn)} AS id FROM ${ident(k.table)} WHERE rowid IN (${rows.map(() => '?').join(', ')}) AND ${ident(k.column)} IS NOT NULL`, rows.map((r) => r.rid))).length;
      if (n > 0) columns[`${k.table}.${k.column}`] = (columns[`${k.table}.${k.column}`] ?? 0) + n;
      filled += n;
    }
  }
  // Approvals of an action's current payload that still lack the action's hash (for example approved before the hash existed).
  await ctx.db.run(
    `UPDATE action_approvals SET payload_mac = (SELECT a.payload_mac FROM action_requests a WHERE a.id = action_approvals.action_id AND a.payload_hash = action_approvals.payload_hash)
     WHERE payload_mac IS NULL AND user_id = ?
       AND EXISTS (SELECT 1 FROM action_requests a WHERE a.id = action_approvals.action_id AND a.payload_hash = action_approvals.payload_hash AND a.payload_mac IS NOT NULL)`,
    [keys.ownerId],
  );
  // (Counted here whether filled by a companion statement above or by this one.)
  const approvals = approvalsBefore - (await nullApprovals());
  if (approvals > 0) columns['action_approvals.payload_mac'] = approvals;
  filled += approvals;
  if (filled > 0) await audited(ctx, 'encryption.keyed_hashes_caught_up', { filled, columns, state }, []);
  return { filled, columns };
}

// ---- F10.12 Stage C preparation part 3: re-keying keyed hashes in 'verified' ---------------------------------------

export const REKEY_EVENTS = { started: 'encryption.rekey_started', progress: 'encryption.rekey_progress', completed: 'encryption.rekey_completed' } as const;

export interface RekeyRun {
  runId: string;
  targets: { index: string; lookup: string };
}

/**
 * The re-key run that was started and never completed (the newest 'rekey_started' without its 'rekey_completed'), read
 * from the audit chain. A newer start supersedes an older unfinished one.
 */
export async function pendingRekey(db: Database): Promise<RekeyRun | null> {
  const rows = await db.all<{ event: string; metadata: string }>('SELECT event, metadata FROM audit_logs WHERE event IN (?, ?) ORDER BY chain_seq', [REKEY_EVENTS.started, REKEY_EVENTS.completed]);
  let open: RekeyRun | null = null;
  for (const r of rows) {
    let m: Record<string, any>;
    try {
      m = JSON.parse(r.metadata) as Record<string, any>;
    } catch {
      continue;
    }
    if (r.event === REKEY_EVENTS.started) open = { runId: String(m['runId']), targets: { index: String(m['targets']?.['index']), lookup: String(m['targets']?.['lookup']) } };
    else if (open && m['runId'] === open.runId) open = null;
  }
  return open;
}

/** Keyed hashes (of KEYED_HASH_REGISTRY) not under their ring's current version, per column. */
export async function hashesNotOnCurrentVersion(db: Database, keys: KeyHierarchy): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const k of KEYED_HASH_REGISTRY) {
    const n = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ident(k.table)} WHERE ${ident(k.column)} IS NOT NULL AND ${ident(k.column)} NOT LIKE ?`, [`hmac:v1:${ringOf(keys, k).current}:%`]))!.n;
    if (n > 0) out[`${k.table}.${k.column}`] = n;
  }
  return out;
}

export interface RekeyResult {
  runId: string;
  resumed: boolean;
  /** Every keyed hash is now under the current version (the run is recorded as completed). */
  finished: boolean;
  batches: number;
  rekeyed: Record<string, number>;
  approvals: number;
  /** Writes that did not land because the row changed meanwhile (left for the next run; never overwritten). */
  concurrent: number;
}

/**
 * F10.12 Stage C preparation part 3 (owner decision 3): re-keys every keyed hash made under an older index or lookup
 * key version to the ring's CURRENT version, in state 'verified', WITHOUT changing the state (startBackfill would move
 * it to 'backfilling'; after commitment that is refused, and reads would fall back to plaintext). Also after a purge:
 * a purged driver's input comes from its decrypted, authenticated copy (effectiveInputs).
 *
 *   per row    the stored hash must be the hash of the row's input under the version it names (constant-time check);
 *              a hash under a version no longer held, a mismatching or malformed hash, a copy that does not
 *              authenticate, a foreign owner or a non-canonical email STOP the run (nothing is invented or overwritten)
 *   write      conditional: the hash still the one read, every driver as stored and (purged) every copy unchanged, so a
 *              concurrent write always wins (its hash is already current); approvals holding the action's old hash
 *              follow it in the same batch
 *   resume     idempotent: rows already on the current version are not touched; an interrupted run is resumed under
 *              its run id (audit chain: rekey_started; rekey_progress IN each batch's own atomic write; rekey_completed;
 *              counts and versions only)
 *   keys       no key is retired or removed: older versions stay until retirement is separately authorised
 */
export async function rekeyKeyedHashes(ctx: BackfillContext, keys: KeyHierarchy, options: { batchSize?: number; maxBatches?: number; hook?: (point: string) => void } = {}): Promise<RekeyResult> {
  if ((await encryptionState(ctx.db)).state !== 'verified') throw new BackfillStopped('not_verified', '', '', []);
  const batchSize = options.batchSize ?? 200;
  const targets = { index: keys.indexKeys.current, lookup: keys.lookupKeys.current };
  const pending = await pendingRekey(ctx.db);
  const resumed = pending !== null && pending.targets.index === targets.index && pending.targets.lookup === targets.lookup;
  const runId = resumed ? pending!.runId : crypto.randomUUID();
  if (!resumed) await audited(ctx, REKEY_EVENTS.started, { runId, targets, keyedHashes: KEYED_HASH_REGISTRY.length, ...(pending ? { supersedes: pending.runId } : {}) }, []);
  const committed = await isCommitted(ctx.db);
  const result: RekeyResult = { runId, resumed, finished: false, batches: 0, rekeyed: {}, approvals: 0, concurrent: 0 };
  for (const k of KEYED_HASH_REGISTRY) {
    const ring = ringOf(keys, k);
    const name = `${k.table}.${k.column}`;
    let last = 0;
    let done = 0;
    for (;;) {
      if (options.maxBatches !== undefined && result.batches >= options.maxBatches) return result;
      const rows = await ctx.db.all<HashRow>(`${hashSelect(k, `WHERE rowid > ? AND ${ident(k.column)} IS NOT NULL AND ${ident(k.column)} NOT LIKE ?`)} ORDER BY rid LIMIT ?`, [last, `hmac:v1:${ring.current}:%`, batchSize]);
      if (rows.length === 0) break;
      last = rows.at(-1)!.rid;
      const writes: SqlStatement[] = [];
      const stops: Record<'foreign_owner' | 'existing_ciphertext_mismatch' | 'existing_hash_mismatch' | 'non_canonical_value' | 'unknown_key_version', string[]> = { foreign_owner: [], existing_ciphertext_mismatch: [], existing_hash_mismatch: [], non_canonical_value: [], unknown_key_version: [] };
      const planned: { rid: number; hash: string }[] = [];
      for (const row of rows) {
        const id = String(row.rowId);
        if (row.ownerId !== keys.ownerId) {
          stops.foreign_owner.push(id);
          continue;
        }
        const eff = await effectiveInputs(keys, k, row, committed);
        if (eff.corrupt) {
          stops.existing_ciphertext_mismatch.push(id);
          continue;
        }
        const input = k.input(eff.values);
        if (input === null) {
          stops.existing_hash_mismatch.push(id); // a hash where there is nothing to hash
          continue;
        }
        if (k.canonical && !k.canonical(input)) {
          stops.non_canonical_value.push(id);
          continue;
        }
        const old = row.hash!;
        let matches: boolean;
        try {
          matches = await keyedHashMatchesFor(keys, k, keys.ownerId, input, old);
        } catch (error) {
          (error instanceof CryptoError && error.code === 'unknown_key_version' ? stops.unknown_key_version : stops.existing_hash_mismatch).push(id);
          continue;
        }
        if (!matches) {
          stops.existing_hash_mismatch.push(id);
          continue;
        }
        const hash = await keyedHashFor(keys, k, keys.ownerId, input);
        writes.push({ sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = ? WHERE rowid = ? AND ${ident(k.column)} IS ? AND ${unchangedSql(k, eff)}`, params: [hash, row.rid, old, ...unchangedParams(k, eff, row)] as SqlValue[] });
        if (k.table === 'action_requests' && k.column === 'payload_mac') {
          // Approvals of exactly this payload (they hold the action's old hash) follow it, only once the action holds the new one.
          writes.push({ sql: 'UPDATE action_approvals SET payload_mac = ? WHERE action_id = ? AND payload_mac IS ? AND EXISTS (SELECT 1 FROM action_requests WHERE id = ? AND payload_mac = ?)', params: [hash, id, old, id, hash] });
        }
        planned.push({ rid: row.rid, hash });
      }
      for (const code of ['foreign_owner', 'existing_ciphertext_mismatch', 'unknown_key_version', 'non_canonical_value', 'existing_hash_mismatch'] as const) {
        if (stops[code].length > 0) throw new BackfillStopped(code, k.table, k.column, stops[code]);
      }
      const approvalsBefore = k.table === 'action_requests' ? (await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM action_approvals WHERE payload_mac LIKE ?', [`hmac:v1:${ring.current}:%`]))!.n : 0;
      if (writes.length > 0) {
        try {
          // The writes and their progress entry are ONE atomic, audited batch: an interruption never loses or doubles
          // either (`written`: conditional writes issued; one that found its row changed lands nothing).
          await audited(ctx, REKEY_EVENTS.progress, { runId, column: name, written: planned.length }, writes);
        } catch (error) {
          if (/UNIQUE/i.test(error instanceof Error ? error.message : String(error))) throw new BackfillStopped('unique_conflict', k.table, k.column, rows.map((r) => String(r.rowId)));
          throw error;
        }
      }
      let landed = 0;
      for (const p of planned) if ((await ctx.db.first<{ h: string | null }>(`SELECT ${ident(k.column)} AS h FROM ${ident(k.table)} WHERE rowid = ?`, [p.rid]))?.h === p.hash) landed++;
      if (k.table === 'action_requests') result.approvals += (await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM action_approvals WHERE payload_mac LIKE ?', [`hmac:v1:${ring.current}:%`]))!.n - approvalsBefore;
      done += landed;
      result.concurrent += planned.length - landed;
      result.batches++;
      options.hook?.('after_batch');
    }
    if (done > 0) result.rekeyed[name] = done;
  }
  if (Object.keys(await hashesNotOnCurrentVersion(ctx.db, keys)).length === 0) {
    await audited(ctx, REKEY_EVENTS.completed, { runId, targets, rekeyed: result.rekeyed, approvals: result.approvals }, []);
    result.finished = true;
  }
  return result;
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
  /**
   * F10.12 (after commitment): values PURGED (plaintext NULL) whose copy authenticates and decrypts; also counted in
   * `verified`. A purged value is never confused with an erased one (no copy) or a lost one (`missing`).
   */
  purged: number;
  /** F10.12 (after commitment): a purged value's copy that decrypts to nothing (a copy is never made of an empty value). */
  inconsistent: string[];
}

export interface HashVerification {
  table: string;
  column: string;
  rows: number;
  verified: number;
  /** A value to hash but no hash. */
  missing: string[];
  /** A well-formed hash under a held key version that is not the hash of the row's input (stale). */
  mismatched: string[];
  /** Malformed, or under a key version no longer held. */
  corrupt: string[];
  /** A hash where there is nothing to hash (an erased record). */
  unexpected: string[];
  foreignOwner: string[];
  /** Correct, but under an older key version (still found by lookups; the next backfill re-keys it). Not a failure. */
  olderKeyVersion: number;
}

async function verifyHashes(ctx: BackfillContext, keys: KeyHierarchy, committed: boolean): Promise<HashVerification[]> {
  const out: HashVerification[] = [];
  for (const k of KEYED_HASH_REGISTRY) {
    const report: HashVerification = { table: k.table, column: k.column, rows: 0, verified: 0, missing: [], mismatched: [], corrupt: [], unexpected: [], foreignOwner: [], olderKeyVersion: 0 };
    const current = ringOf(keys, k).current;
    for (const row of await ctx.db.all<HashRow>(`${hashSelect(k, '')} ORDER BY rid`)) {
      report.rows++;
      if (row.ownerId !== keys.ownerId) {
        report.foreignOwner.push(String(row.rowId));
        continue;
      }
      const eff = await effectiveInputs(keys, k, row, committed);
      if (eff.corrupt) {
        report.corrupt.push(String(row.rowId));
        continue;
      }
      const input = k.input(eff.values);
      if (input === null) {
        if (row.hash !== null) report.unexpected.push(String(row.rowId));
        continue;
      }
      if (row.hash === null) {
        report.missing.push(String(row.rowId));
        continue;
      }
      try {
        if (!(await keyedHashMatchesFor(keys, k, keys.ownerId, input, row.hash))) {
          report.mismatched.push(String(row.rowId));
          continue;
        }
        report.verified++;
        if (keyedHashVersion(row.hash) !== current) report.olderKeyVersion++;
      } catch {
        report.corrupt.push(String(row.rowId));
      }
    }
    out.push(report);
  }
  // F10.12: every approval of an action's CURRENT payload carries exactly the action's payload hash (so a valid approval
  // stays valid once the action is hashed); approvals of a superseded payload are dead and keep what they had.
  const approvals: HashVerification = { table: 'action_approvals', column: 'payload_mac', rows: 0, verified: 0, missing: [], mismatched: [], corrupt: [], unexpected: [], foreignOwner: [], olderKeyVersion: 0 };
  for (const row of await ctx.db.all<{ id: string; user_id: string; mac: string | null; action_mac: string | null }>(
    // F10.12 (after commitment): an approval whose unkeyed hash was purged with its action's is bound by the keyed hash
    // alone; one holding exactly the action's hash is of the current payload (one holding another is of a superseded
    // payload: dead, and refused at execution, which recomputes the hash from the decrypted payload).
    `SELECT p.id, p.user_id, p.payload_mac AS mac, a.payload_mac AS action_mac FROM action_approvals p JOIN action_requests a ON a.id = p.action_id
     WHERE p.payload_hash = a.payload_hash${committed ? ' OR (p.payload_hash IS NULL AND a.payload_hash IS NULL AND (p.payload_mac IS NULL OR p.payload_mac = a.payload_mac))' : ''} ORDER BY p.rowid`,
  )) {
    approvals.rows++;
    if (row.user_id !== keys.ownerId) approvals.foreignOwner.push(row.id);
    else if (row.action_mac === null) {
      if (row.mac !== null) approvals.unexpected.push(row.id);
    } else if (row.mac === null) approvals.missing.push(row.id);
    else if (row.mac !== row.action_mac) approvals.mismatched.push(row.id);
    else approvals.verified++;
  }
  out.push(approvals);
  return out;
}

/**
 * Decrypts every stored ciphertext and compares it with the plaintext, and recomputes every keyed hash. Reports by row
 * id and count only. A clean report with every checkpoint done moves the state to 'verified' (audited); anything else
 * leaves it as it is.
 */
/**
 * F10.8: rows whose stored search text is not the one derived from their content. Encrypted reads search the DERIVED
 * text (search_text is not encrypted and goes at commit), so a divergent row (for example a memory from before
 * migration 0014, whose search_text is lower(content)) would be found differently: such rows block 'verified'.
 */
async function divergentSearchText(db: Database, keys: KeyHierarchy, committed: boolean): Promise<{ table: string; rowIds: string[] }[]> {
  const ownerId = keys.ownerId;
  const memories = await db.all<{ id: string; content: string | null; content_ct: string | null; version: number; search_text: string | null }>(
    'SELECT id, content, content_ct, version, search_text FROM memories WHERE user_id = ? ORDER BY rowid',
    [ownerId],
  );
  const entities = await db.all<{ id: string; title: string | null; title_ct: string | null; version: number; search_text: string | null; vid: string | null; details: string | null; details_ct: string | null }>(
    `SELECT e.id, e.title, e.title_ct, e.version, e.search_text, v.id AS vid, v.details, v.details_ct FROM life_entities e
       LEFT JOIN life_entity_versions v ON v.entity_id = e.id AND v.user_id = e.user_id AND v.version = e.version
     WHERE e.user_id = ? ORDER BY e.rowid`,
    [ownerId],
  );
  const details = (raw: string | null) => {
    try {
      return raw === null ? null : (JSON.parse(raw) as Parameters<typeof lifeSearchText>[1]);
    } catch {
      return null;
    }
  };
  /**
   * F10.12 (after commitment): a PURGED value is read from its decrypted copy. Its stored search text must then be
   * purged too (NULL) or still be exactly the derived one (a row not yet purged); a value with neither plaintext nor copy,
   * or a copy that does not authenticate, never verifies. Before commitment: exactly the stored values, as before.
   */
  const open = async (table: string, column: string, row: { id: string; version: number | null }, plain: string | null, ct: string | null): Promise<{ value: string | null; purged: boolean; bad: boolean }> => {
    if (!committed || plain !== null || ct === null) return { value: plain, purged: false, bad: committed && plain === null };
    try {
      return { value: await readEncryptedField(keys, fieldSpecOf(table, column)!, { rowId: row.id, ownerId, recordVersion: row.version }, ct), purged: true, bad: false };
    } catch {
      return { value: null, purged: true, bad: true };
    }
  };
  const memoryIds: string[] = [];
  for (const m of memories) {
    const c = await open('memories', 'content', m, m.content, m.content_ct);
    if (c.bad || c.value === null) memoryIds.push(m.id);
    else if (c.purged ? m.search_text !== null && m.search_text !== normalise(c.value) : m.search_text !== normalise(c.value)) memoryIds.push(m.id);
  }
  const entityIds: string[] = [];
  for (const e of entities) {
    const t = await open('life_entities', 'title', e, e.title, e.title_ct);
    const dv = e.vid === null ? { value: e.details, purged: false, bad: false } : await open('life_entity_versions', 'details', { id: e.vid, version: e.version }, e.details, e.details_ct);
    const d = details(dv.value);
    if (t.bad || dv.bad || t.value === null || d === null) entityIds.push(e.id);
    else if (t.purged || dv.purged ? e.search_text !== null && e.search_text !== lifeSearchText(t.value, d) : e.search_text !== lifeSearchText(t.value, d)) entityIds.push(e.id);
  }
  return [
    { table: 'memories', rowIds: memoryIds },
    { table: 'life_entities', rowIds: entityIds },
  ];
}

export async function verifyBackfill(
  ctx: BackfillContext,
  keys: KeyHierarchy,
  options: { promote?: boolean } = {},
): Promise<{ ok: boolean; fields: FieldVerification[]; hashes: HashVerification[]; searchText: { table: string; rowIds: string[] }[]; committed: boolean }> {
  const fields: FieldVerification[] = [];
  const committed = await isCommitted(ctx.db);
  for (const s of FIELD_REGISTRY) {
    const report: FieldVerification = { table: s.table, column: s.column, rows: 0, verified: 0, missing: [], mismatched: [], corrupt: [], unexpected: [], foreignOwner: [], purged: 0, inconsistent: [] };
    for (const row of await ctx.db.all<FieldRow>(`${selectSql(s, '')} ORDER BY rid`)) {
      report.rows++;
      if (row.ownerId !== keys.ownerId) {
        report.foreignOwner.push(String(row.rowId));
        continue;
      }
      // F10.12 Stage C preparation part 2: plaintext NULL with a copy is a PURGED value, which only commitment allows.
      // Before commitment it stays what it always was here: a copy where there is nothing to protect.
      if (committed && row.plain === null && row.ct !== null) {
        try {
          const value = await readEncryptedField(keys, s, row, row.ct);
          if (value === '') report.inconsistent.push(String(row.rowId));
          else {
            report.verified++;
            report.purged++;
          }
        } catch {
          report.corrupt.push(String(row.rowId));
        }
        continue;
      }
      if (nothingToEncrypt(row.plain)) {
        if (row.ct !== null) report.unexpected.push(String(row.rowId));
        // After commitment: a required value with neither plaintext nor copy lost its copy (erasure writes '' instead).
        else if (committed && row.plain === null && PURGE_REQUIRED.has(`${s.table}.${s.column}`)) report.missing.push(String(row.rowId));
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
  const hashes = await verifyHashes(ctx, keys, committed);
  const searchText = await divergentSearchText(ctx.db, keys, committed);
  const clean =
    searchText.every((t) => t.rowIds.length === 0) &&
    fields.every((f) => f.missing.length + f.mismatched.length + f.corrupt.length + f.unexpected.length + f.foreignOwner.length + f.inconsistent.length === 0) &&
    hashes.every((h) => h.missing.length + h.mismatched.length + h.corrupt.length + h.unexpected.length + h.foreignOwner.length === 0);
  const pending = (await ctx.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status <> 'done'"))!.n;
  const { state } = await encryptionState(ctx.db);
  const ok = clean && pending === 0 && state !== 'plaintext';
  // F10.10a: `promote: false` checks only (the host command checks search and lookup equivalence before promoting).
  if (ok && state === 'backfilling' && options.promote !== false) {
    await audited(ctx, 'encryption.backfill_verified', { fields: fields.length, values: fields.reduce((n, f) => n + f.verified, 0), keyedHashes: hashes.reduce((n, h) => n + h.verified, 0) }, [
      { sql: "UPDATE encryption_state SET state = 'verified', updated_at = ? WHERE id = 1 AND state = 'backfilling'", params: [ctx.now.toISOString()] },
    ]);
  }
  return { ok, fields, hashes, searchText, committed };
}

/**
 * Rollback before any commit: clears every *_ct column, every keyed hash and every checkpoint and returns to 'plaintext', in one audited batch.
 * The plaintext columns are not touched, so no data is lost.
 */
export async function rollbackBackfill(ctx: BackfillContext): Promise<void> {
  const { state } = await encryptionState(ctx.db);
  if (state === 'plaintext') return;
  const ts = ctx.now.toISOString();
  await audited(ctx, 'encryption.backfill_rolled_back', { from: state }, [
    ...FIELD_REGISTRY.map((s) => ({ sql: `UPDATE ${ident(s.table)} SET ${ident(s.ctColumn)} = NULL WHERE ${ident(s.ctColumn)} IS NOT NULL` })),
    ...KEYED_HASH_REGISTRY.map((k) => ({ sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = NULL WHERE ${ident(k.column)} IS NOT NULL` })),
    ...APP_KEYED_HASHES.map((k) => ({ sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = NULL WHERE ${ident(k.column)} IS NOT NULL` })),
    { sql: 'DELETE FROM encryption_backfill_progress' },
    { sql: "UPDATE encryption_state SET state = 'plaintext', dk_version = NULL, updated_at = ? WHERE id = 1 AND state = ?", params: [ts, state] },
  ]);
}
