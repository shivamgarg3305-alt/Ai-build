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
];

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
}

const text = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? null : v);
export const KEYED_HASH_REGISTRY: readonly KeyedHashSpec[] = [
  {
    // Sign-in and uniqueness (ENCRYPTION.md 8a): the stored address is already canonical (emailSchema: trimmed,
    // ASCII lower case), and must stay so; the hash is of exactly that form.
    table: 'users', column: 'email_lookup', ring: 'lookup', purpose: 'email.v1', idColumn: 'id', ownerColumn: 'id', drivers: ['email'],
    input: (v) => text(v['email']), absentSql: "COALESCE({r}.email, '') = ''",
    canonical: (value) => emailSchema.safeParse(value).data === value,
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
];

/**
 * Keyed-hash columns created by migration 0020 that are NOT maintained yet (ENCRYPTION.md, F10.7): they are integrity
 * and idempotency hashes rather than lookups, and replacing their unkeyed counterparts needs changes this stage does
 * not make. They stay NULL; nothing writes or reads them.
 */
export const DEFERRED_KEYED_HASH_COLUMNS: readonly { table: string; column: string; reason: string }[] = [
  { table: 'action_requests', column: 'payload_mac', reason: 'the unkeyed payload hash is the client-visible approval binding; a keyed one must never reach the browser, so replacing it needs an API change' },
  { table: 'action_approvals', column: 'payload_mac', reason: 'as action_requests.payload_mac; an approval does not store the payload it bound, so existing rows cannot be filled' },
  { table: 'exchange_requests', column: 'request_mac', reason: 'its inputs (the original conversation id and message) are not stored, so existing rows cannot be filled' },
];

export const keyedHashSpecOf = (table: string, column: string): KeyedHashSpec => {
  const k = KEYED_HASH_REGISTRY.find((x) => x.table === table && x.column === column);
  if (!k) throw new Error(`not a maintained keyed hash: ${table}.${column}`);
  return k;
};
const ringOf = (keys: KeyHierarchy, k: KeyedHashSpec) => (k.ring === 'lookup' ? keys.lookupKeys : keys.indexKeys);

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
  constructor(readonly code: 'existing_ciphertext_mismatch' | 'existing_hash_mismatch' | 'non_canonical_value' | 'foreign_owner' | 'not_backfilling', readonly table: string, readonly column: string, readonly rowIds: string[]) {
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
const hashSelect = (k: KeyedHashSpec, where: string) =>
  `SELECT rowid AS rid, ${ident(k.idColumn)} AS rowId, ${ident(k.ownerColumn)} AS ownerId, ${ident(k.column)} AS hash, ${k.drivers.map((d) => `${ident(d)} AS "d_${ident(d)}"`).join(', ')}
   FROM ${ident(k.table)} ${where}`;
const driverValues = (k: KeyedHashSpec, row: HashRow): Record<string, string | null> =>
  Object.fromEntries(k.drivers.map((d) => [d, row[`d_${d}`] === null || row[`d_${d}`] === undefined ? null : String(row[`d_${d}`])]));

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
  const writes: SqlStatement[] = [];
  const stops: Record<'foreign_owner' | 'existing_hash_mismatch' | 'non_canonical_value', string[]> = { foreign_owner: [], existing_hash_mismatch: [], non_canonical_value: [] };
  let skipped = 0;
  for (const row of rows) {
    if (row.ownerId !== keys.ownerId) {
      stops.foreign_owner.push(String(row.rowId));
      continue;
    }
    const values = driverValues(k, row);
    const input = k.input(values);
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
      sql: `UPDATE ${ident(k.table)} SET ${ident(k.column)} = ? WHERE rowid = ? AND ${ident(k.column)} IS ? AND ${k.drivers.map((d) => `${ident(d)} IS ? COLLATE BINARY`).join(' AND ')}`,
      params: [hash, row.rid, row.hash, ...k.drivers.map((d) => values[d] ?? null)] as SqlValue[],
    });
  }
  for (const code of ['foreign_owner', 'non_canonical_value', 'existing_hash_mismatch'] as const) {
    if (stops[code].length > 0) throw new BackfillStopped(code, k.table, k.column, stops[code]);
  }
  await ctx.db.batch([
    ...writes,
    {
      sql: 'UPDATE encryption_backfill_progress SET last_rowid = ?, encrypted = encrypted + ?, skipped = skipped + ?, updated_at = ? WHERE table_name = ? AND column_name = ? AND last_rowid = ?',
      params: [rows.at(-1)!.rid, writes.length, skipped, ts, k.table, k.column, lastRowid],
    },
  ]);
  return { table: k.table, column: k.column, encrypted: writes.length, skipped, done: false };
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

async function verifyHashes(ctx: BackfillContext, keys: KeyHierarchy): Promise<HashVerification[]> {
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
      const input = k.input(driverValues(k, row));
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
async function divergentSearchText(db: Database, ownerId: string): Promise<{ table: string; rowIds: string[] }[]> {
  const memories = await db.all<{ id: string; content: string; search_text: string }>('SELECT id, content, search_text FROM memories WHERE user_id = ? ORDER BY rowid', [ownerId]);
  const entities = await db.all<{ id: string; title: string; search_text: string; details: string | null }>(
    `SELECT e.id, e.title, e.search_text, v.details FROM life_entities e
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
  return [
    { table: 'memories', rowIds: memories.filter((m) => m.search_text !== normalise(m.content)).map((m) => m.id) },
    {
      table: 'life_entities',
      rowIds: entities.filter((e) => {
        const d = details(e.details);
        return d === null || e.search_text !== lifeSearchText(e.title, d);
      }).map((e) => e.id),
    },
  ];
}

export async function verifyBackfill(
  ctx: BackfillContext,
  keys: KeyHierarchy,
  options: { promote?: boolean } = {},
): Promise<{ ok: boolean; fields: FieldVerification[]; hashes: HashVerification[]; searchText: { table: string; rowIds: string[] }[] }> {
  const fields: FieldVerification[] = [];
  for (const s of FIELD_REGISTRY) {
    const report: FieldVerification = { table: s.table, column: s.column, rows: 0, verified: 0, missing: [], mismatched: [], corrupt: [], unexpected: [], foreignOwner: [] };
    for (const row of await ctx.db.all<FieldRow>(`${selectSql(s, '')} ORDER BY rid`)) {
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
  const hashes = await verifyHashes(ctx, keys);
  const searchText = await divergentSearchText(ctx.db, keys.ownerId);
  const clean =
    searchText.every((t) => t.rowIds.length === 0) &&
    fields.every((f) => f.missing.length + f.mismatched.length + f.corrupt.length + f.unexpected.length + f.foreignOwner.length === 0) &&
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
  return { ok, fields, hashes, searchText };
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
    { sql: 'DELETE FROM encryption_backfill_progress' },
    { sql: "UPDATE encryption_state SET state = 'plaintext', dk_version = NULL, updated_at = ? WHERE id = 1 AND state = ?", params: [ts, state] },
  ]);
}
