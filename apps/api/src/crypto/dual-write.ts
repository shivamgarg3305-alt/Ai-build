// F10.6: application dual-write (docs/ENCRYPTION.md, F10.6). While the plaintext columns remain the source of truth,
// every application write to an encrypted (E) field also writes that field's encrypted copy, in the SAME statement,
// so the two can never disagree:
//
//   encryption_state 'plaintext'      (the default) nothing is encrypted: every *_ct written is NULL and the
//                                     application behaves exactly as before. No key is needed or loaded.
//   'backfilling' or 'verified'       every non-empty value is sealed under the owner's current data key, bound to
//                                     its table, column, row, owner and record version, and decrypted and compared
//                                     with the original before it is used. NULL or '' (erasure) gives a NULL copy.
//
// A failure (keys not configured, a damaged key, a copy that does not round-trip) throws BEFORE anything is written,
// so the whole operation is refused: never a plaintext-only write. Migration 0021 enforces the same rule in the
// database (dual_write_required), so a path that forgets to seal fails instead of leaving a stale copy, and a state
// change racing a write (backfill started or rolled back meanwhile) makes that write fail, not drift.
//
// Reads are NOT switched: the application still reads only the plaintext columns.
import type { Database } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';
import { journalOf } from '../journal/deletion-journal';
import { commitmentVerdict } from './commitment';
import { appKeyedHashFor, appKeyedHashMatches, encryptForField, FIELD_REGISTRY, keyedHashFor, keyedHashMatchesFor, keyedHashSpecOf, readEncryptedField, type EncryptedFieldSpec } from './encrypted-storage';
import { loadKeyHierarchy, type KeyHierarchy } from './key-store';
import { loadServerWrappingKeys, type Wrapper } from './key-wrapping';

/**
 * The configured server wrapping keys travel with the database handle (an enumerable symbol property, so wrappers
 * built with `{ ...db }` keep them). Set once where the services are built (createApp); never logged or serialised
 * (JSON.stringify skips symbol keys).
 */
const CONTENT_KEYS = Symbol.for('evie.contentWrapKeys');
interface KeyHolder {
  configured: readonly SessionKey[];
  imported?: Promise<Wrapper[]>;
  /** F10.8: the owner's loaded hierarchy, reused while the owner's key versions are unchanged (fingerprint). */
  loaded?: Map<string, { fingerprint: string; keys: Promise<KeyHierarchy> }>;
}
type KeyedDatabase = Database & { [CONTENT_KEYS]?: KeyHolder };

export class OwnerKeysUnavailable extends Error {
  constructor() {
    super('encrypted storage keys could not be loaded');
    this.name = 'OwnerKeysUnavailable';
  }
}

/**
 * The owner's key hierarchy (F10.2), unwrapped with the configured server wrapping key and checked (structure, key-check
 * values, canary) when first loaded, then reused while the owner's key-version rows are unchanged: a new version (a
 * rotation) or any change to a version row reloads and re-checks everything. Throws OwnerKeysUnavailable (never a
 * partial hierarchy) when the wrapping key is not configured or the keys do not load.
 */
export async function ownerKeys(db: Database, userId: string): Promise<KeyHierarchy> {
  const holder = (db as KeyedDatabase)[CONTENT_KEYS];
  if (!holder || holder.configured.length === 0) throw new OwnerKeysUnavailable();
  const fingerprint =
    (await db.first<{ f: string | null }>("SELECT group_concat(id || ':' || kcv || ':' || seq, ',') AS f FROM (SELECT id, kcv, seq FROM content_key_versions WHERE user_id = ? ORDER BY id)", [userId]))?.f ?? '';
  holder.loaded ??= new Map();
  const cached = holder.loaded.get(userId);
  if (cached && cached.fingerprint === fingerprint) return cached.keys;
  holder.imported ??= loadServerWrappingKeys(holder.configured);
  const keys = (async () => {
    try {
      const loaded = await loadKeyHierarchy({ db, userId, wrapKeys: await holder.imported! });
      if (loaded.ownerId !== userId) throw new OwnerKeysUnavailable();
      return loaded;
    } catch {
      holder.loaded!.delete(userId); // never cache a failure
      throw new OwnerKeysUnavailable();
    }
  })();
  holder.loaded.set(userId, { fingerprint, keys });
  return keys;
}

export function attachContentKeys(db: Database, configured: readonly SessionKey[]): void {
  Object.defineProperty(db, CONTENT_KEYS, { value: { configured }, enumerable: true, configurable: true, writable: true });
}

const unavailable = () => new AppError(503, 'encryption_unavailable', 'Encrypted storage is active but its keys could not be loaded. Nothing was saved.');

export interface RowRef {
  rowId: string;
  /** The record version bound into the associated data (required exactly for the versioned tables). */
  recordVersion?: number | null;
}

export interface Sealer {
  /** True while encryption_state is 'backfilling' or 'verified'. */
  readonly active: boolean;
  /**
   * F10.12 Stage C preparation: true once encryption is COMMITTED (encryption_commitment holds its row; migration 0024).
   * From then on no plaintext is stored: every write keeps only the encrypted copy (and keyed hashes).
   */
  readonly committed: boolean;
  /**
   * The value to store in a plaintext column: the value itself before commitment; after commitment NULL for any
   * non-empty value (its encrypted copy, written in the same statement, is then the only stored form). Empty values
   * ('' and NULL) carry no content and are stored as they are. Also used for derived plaintext (search text, unkeyed hashes).
   */
  stored<T extends string | null | undefined>(value: T): T | null;
  /** The encrypted copy of one field value: null when inactive, or for NULL and '' (nothing to protect). */
  seal(table: string, column: string, row: RowRef, value: string | null | undefined): Promise<string | null>;
  /** `{ <column>_ct: copy }` for several fields of one row, ready to merge into an INSERT or UPDATE. */
  sealRow(table: string, row: RowRef, values: Record<string, string | null | undefined>): Promise<Record<string, string | null>>;
  /**
   * F10.7: the keyed lookup hash `column` of a row of `table`, from that row's driver values (KEYED_HASH_REGISTRY), under
   * the owner's current index or lookup key: null when inactive or when there is nothing to hash. Every driver of the
   * hash must be given (the values the statement leaves in the row).
   */
  hash(table: string, column: string, drivers: Record<string, string | null | undefined>): Promise<string | null>;
  /**
   * F10.12: an application-computed keyed hash (APP_KEYED_HASHES, e.g. exchange_requests.request_mac) of an input that
   * is not stored in the row: null when inactive.
   */
  appHash(table: string, column: string, input: string): Promise<string | null>;
}

const specs = new Map(FIELD_REGISTRY.map((s) => [`${s.table}.${s.column}`, s]));
export const specOf = (table: string, column: string): EncryptedFieldSpec => {
  const s = specs.get(`${table}.${column}`);
  if (!s) throw new Error(`not an encrypted field: ${table}.${column}`);
  return s;
};
export const isEncryptedField = (table: string, column: string) => specs.has(`${table}.${column}`);

/**
 * F10.12 Stage C preparation part 2: a write proceeds only when the commitment state is established. A committed
 * database needs its journal, holding exactly the markers the database records (crypto/commitment.ts); a database that
 * is NOT committed while its journal holds a marker (a database-only rollback, or an interrupted marker operation) is
 * refused too. Before commitment, with no marker anywhere, writes are exactly as before (a journal that cannot be read
 * is then reported by the deletion gate, as before, and does not stop writes).
 */
async function commitmentGuard(db: Database, committed: boolean): Promise<void> {
  const journal = journalOf(db);
  if (!journal) {
    if (committed) throw unavailable();
    return;
  }
  let markers: Awaited<ReturnType<typeof journal.commitmentMarkers>>;
  try {
    markers = await journal.commitmentMarkers();
  } catch {
    if (committed) throw unavailable();
    return;
  }
  if (!committed) {
    if (markers.length > 0) throw unavailable();
    return;
  }
  const v = await commitmentVerdict(db, markers).catch(() => null);
  if (v?.state !== 'committed') throw unavailable();
}

/** The sealer for one operation by `userId` (the owner whose rows are written). Reads the state once. */
export async function sealerFor(db: Database, userId: string): Promise<Sealer> {
  const row = await db.first<{ state: string }>('SELECT state FROM encryption_state WHERE id = 1');
  if (!row) throw unavailable();
  const active = row.state !== 'plaintext';
  // F10.12 Stage C preparation. (A database from before migration 0024 has no encryption_commitment table, so it cannot
  // be committed.) A commitment racing this write is caught by the 0024 rules (the write is refused, never mixed).
  const committed =
    (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'encryption_commitment'"))?.n === 1 &&
    (await db.first<{ c: number }>('SELECT EXISTS (SELECT 1 FROM encryption_commitment) AS c'))?.c === 1;
  // (Commitment requires 'verified' and keeps it: migration 0024. A committed sealer is therefore always active.)
  if (committed && !active) throw unavailable();
  await commitmentGuard(db, committed);
  let keys: Promise<KeyHierarchy> | null = null;
  const hierarchy = () => {
    keys ??= ownerKeys(db, userId).catch(() => {
      throw unavailable();
    });
    return keys;
  };
  const seal: Sealer['seal'] = async (table, column, ref, value) => {
    const spec = specOf(table, column);
    if (!active || value === null || value === undefined || value === '') return null;
    if (spec.versionColumn ? typeof ref.recordVersion !== 'number' : ref.recordVersion !== undefined && ref.recordVersion !== null) {
      throw new Error(`record version binding mismatch for ${table}.${column}`);
    }
    const k = await hierarchy();
    const bound = { rowId: ref.rowId, ownerId: userId, recordVersion: spec.versionColumn ? ref.recordVersion! : null };
    const ct = await encryptForField(k, spec, bound, value);
    // Verified before it is used: the copy must decrypt, under the same binding, to exactly the value written.
    if ((await readEncryptedField(k, spec, bound, ct).catch(() => null)) !== value) throw unavailable();
    return ct;
  };
  const hash: Sealer['hash'] = async (table, column, drivers) => {
    const k = keyedHashSpecOf(table, column);
    const missing = k.drivers.filter((d) => !(d in drivers));
    if (missing.length > 0) throw new Error(`keyed hash ${table}.${column} needs ${missing.join(', ')}`);
    if (!active) return null;
    const input = k.input(Object.fromEntries(k.drivers.map((d) => [d, drivers[d] ?? null])));
    if (input === null) return null;
    if (k.canonical && !k.canonical(input)) throw new Error(`non-canonical input for ${table}.${column}`);
    const keys = await hierarchy();
    const value = await keyedHashFor(keys, k, userId, input);
    if (!(await keyedHashMatchesFor(keys, k, userId, input, value).catch(() => false))) throw unavailable();
    return value;
  };
  const appHash: Sealer['appHash'] = async (table, column, input) => {
    if (!active) return null;
    const keys = await hierarchy();
    const value = await appKeyedHashFor(keys, table, column, userId, input);
    if (!(await appKeyedHashMatches(keys, table, column, userId, input, value).catch(() => false))) throw unavailable();
    return value;
  };
  return {
    active,
    committed,
    stored: (value) => (committed && value !== null && value !== undefined && value !== '' ? null : (value ?? null)) as never,
    seal,
    hash,
    appHash,
    async sealRow(table, ref, values) {
      const out: Record<string, string | null> = {};
      for (const [column, value] of Object.entries(values)) out[specOf(table, column).ctColumn] = await seal(table, column, ref, value);
      return out;
    },
  };
}
