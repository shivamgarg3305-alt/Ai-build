// F10.8: the encrypted read path (docs/ENCRYPTION.md, F10.8; sections 7 and 13).
//
// Reads come from the encrypted copies exactly when encryption_state is 'verified': every value has its copy and its
// keyed hashes (verifyBackfill), and migrations 0021 and 0022 keep every later write that way. In any other state the
// plaintext columns remain authoritative and this module changes nothing (no key is loaded, no query is added).
//
// When verified, there is NO plaintext fallback. Every encrypted field a read returns is replaced by its decrypted copy,
// bound to its table, column, row, owner and record version (AES-GCM associated data); any failure refuses the read:
//   - keys not configured or not loadable            503 encryption_unavailable
//   - malformed copy, failed authentication tag, a copy under a key version not held, a row of another owner, or a
//     missing copy for a non-empty value              500 encryption_integrity_error (no content in the response or log)
//   - the row changed or vanished between the read and the copy read (or a versioned row's version moved)
//                                                     409 record_changed (nothing was shown; a retry is safe)
// A NULL copy means the value is empty: the plaintext column then only says which empty form it is (NULL or ''); a
// non-empty plaintext with no copy is an integrity error, never shown.
//
// Searches that matched plaintext text (search_text LIKE) are answered by decrypt-and-match in memory (section 7):
// candidates narrowed and ordered by readable columns only, read in bounded batches, decrypted for the request and
// dropped, matched with exactly the semantics of the SQL they replace. At most SEARCH_LIMITS.maxCandidates are decrypted
// and SEARCH_LIMITS.budgetMs spent per search; past either, the result says so (`limited`), never silently truncated.
import type { Database } from '../db/types';
import { AppError } from '../errors';
import { OwnerKeysUnavailable, ownerKeys } from './dual-write';
import { FIELD_REGISTRY, readEncryptedField, type EncryptedFieldSpec } from './encrypted-storage';
import type { KeyHierarchy } from './key-store';

export const encryptionUnavailable = () => new AppError(503, 'encryption_unavailable', 'Encrypted storage is active but its keys could not be loaded.');
export const integrityError = () => new AppError(500, 'encryption_integrity_error', 'Stored data failed its integrity check, so it was not shown.');
export const recordChanged = () => new AppError(409, 'record_changed', 'This changed while it was being read. Please try again.');

/** Per-search bounds (section 7). Mutable only through setSearchLimits (tests). */
export const SEARCH_LIMITS = { maxCandidates: 5000, budgetMs: 1000, batch: 200 };
export function setSearchLimits(limits: Partial<typeof SEARCH_LIMITS>): () => void {
  const before = { ...SEARCH_LIMITS };
  Object.assign(SEARCH_LIMITS, limits);
  return () => void Object.assign(SEARCH_LIMITS, before);
}

const CHUNK = 200;
const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad identifier ${name}`);
  return name;
};
const empty = (v: unknown) => v === null || v === undefined || v === '';

export interface Reader {
  /** True when reads come from the encrypted copies ('verified'). */
  readonly encrypted: boolean;
  readonly userId: string;
  /**
   * Replaces every encrypted field of `table` present in the rows (as a property named like its column) with its
   * decrypted copy. Rows are identified by the table's id column, or by `id(row)`. Returns new row objects; the input
   * is untouched. In plaintext mode returns the rows unchanged.
   */
  open<T extends object>(table: string, rows: readonly T[], options?: { id?: (row: T) => string }): Promise<T[]>;
  openOne<T extends object>(table: string, row: T | null | undefined, options?: { id?: (row: T) => string }): Promise<T | null>;
  /** The owner's keys (encrypted mode only): for keyed lookups (F10.7). */
  keys(): Promise<KeyHierarchy>;
}

export async function readModeIsEncrypted(db: Database): Promise<boolean> {
  return (await db.first<{ state: string }>('SELECT state FROM encryption_state WHERE id = 1'))?.state === 'verified';
}

/** The reader for one operation by `userId`. Reads the state once; loads the owner's keys at most once, lazily. */
export async function readerFor(db: Database, userId: string): Promise<Reader> {
  const encrypted = await readModeIsEncrypted(db);
  let loaded: Promise<KeyHierarchy> | null = null;
  const keys = () => {
    if (!encrypted) throw new Error('keys are only used in encrypted read mode');
    loaded ??= ownerKeys(db, userId).catch((error: unknown) => {
      throw error instanceof OwnerKeysUnavailable ? encryptionUnavailable() : error;
    });
    return loaded;
  };
  const open = async <T extends object>(table: string, rows: readonly T[], options: { id?: (row: T) => string } = {}): Promise<T[]> => {
    if (!encrypted || rows.length === 0) return [...rows];
    const present = (s: EncryptedFieldSpec) => rows.some((r) => s.column in r);
    const specs = FIELD_REGISTRY.filter((s) => s.table === table && present(s));
    if (specs.length === 0) return [...rows];
    const first = specs[0]!;
    const idOf = options.id ?? ((r: T) => {
      const v = (r as Record<string, unknown>)[first.idColumn];
      if (v === undefined || v === null) throw new Error(`encrypted read of ${table} needs its ${first.idColumn}`);
      return String(v);
    });
    const ids = [...new Set(rows.map((r) => idOf(r)))];
    const version = first.versionColumn ? ident(first.versionColumn) : 'NULL';
    const snaps = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const cols = specs.map((s) => `${ident(s.column)} AS "p_${s.column}", ${ident(s.ctColumn)} AS "c_${s.column}"`).join(', ');
      for (const snap of await db.all<Record<string, unknown>>(
        `SELECT ${ident(first.idColumn)} AS __id, ${ident(first.ownerColumn)} AS __owner, ${version} AS __v, ${cols} FROM ${ident(table)} WHERE ${ident(first.idColumn)} IN (${part.map(() => '?').join(', ')})`,
        part,
      )) {
        snaps.set(String(snap['__id']), snap);
      }
    }
    const k = await keys();
    const out: T[] = [];
    for (const row of rows) {
      const snap = snaps.get(idOf(row));
      if (!snap) throw recordChanged(); // deleted between the read and the copy read
      if (snap['__owner'] !== userId) throw integrityError(); // never another owner's row, under any key
      const rec = row as Record<string, unknown>;
      if (first.versionColumn && first.versionColumn in rec && Number(rec[first.versionColumn]) !== Number(snap['__v'])) throw recordChanged();
      const next: Record<string, unknown> = { ...rec };
      for (const s of specs) {
        if (!(s.column in rec)) continue;
        const ct = snap[`c_${s.column}`];
        const plain = snap[`p_${s.column}`];
        if (ct === null || ct === undefined) {
          if (!empty(plain)) throw integrityError(); // a value without its copy: refused, never shown from plaintext
          next[s.column] = plain; // the empty form (NULL or '')
          continue;
        }
        const bound = { rowId: String(snap['__id']), ownerId: userId, recordVersion: s.versionColumn ? Number(snap['__v']) : null };
        try {
          next[s.column] = await readEncryptedField(k, s, bound, String(ct));
        } catch {
          throw integrityError();
        }
      }
      out.push(next as T);
    }
    return out;
  };
  return {
    encrypted,
    userId,
    open,
    openOne: async <T extends object>(table: string, row: T | null | undefined, options?: { id?: (row: T) => string }) => (row ? ((await open(table, [row], options))[0] ?? null) : null),
    keys,
  };
}

/** SQLite's LIKE (no ICU) folds ASCII case only; lower() too. */
export const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
/** `haystack LIKE '%' || needle || '%' ESCAPE '\'` with the needle's wildcards escaped: an ASCII-case-insensitive substring test. */
export const likeContains = (haystack: string, needle: string) => asciiLower(haystack).includes(asciiLower(needle));

/**
 * Decrypt-and-match over candidates read in pages (in the order the SQL it replaces used), keeping those `keep` returns,
 * until `want` are found or the candidates end. Past SEARCH_LIMITS (candidates or time) with candidates left, stops and
 * reports `limited: true`.
 */
export async function scan<T, U = T>(
  page: (offset: number, n: number) => Promise<T[]>,
  keep: (rows: T[]) => Promise<U[]>,
  want: number,
  clock: () => number = () => performance.now(),
): Promise<{ rows: U[]; limited: boolean }> {
  const out: U[] = [];
  const start = clock();
  let offset = 0;
  while (out.length < want) {
    const room = SEARCH_LIMITS.maxCandidates - offset;
    if (room <= 0 || clock() - start > SEARCH_LIMITS.budgetMs) {
      // Stopped by a limit: limited only if some candidate was left unexamined.
      return { rows: out, limited: (await page(offset, 1)).length > 0 };
    }
    const batch = await page(offset, Math.min(SEARCH_LIMITS.batch, room));
    if (batch.length === 0) break;
    offset += batch.length;
    for (const r of await keep(batch)) {
      if (out.length < want) out.push(r);
    }
  }
  return { rows: out, limited: false };
}
