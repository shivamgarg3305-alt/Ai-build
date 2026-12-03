// Tamper-evident audit history (F2.5).
//
// Design
//   chain     Every entry n carries prev_hash = mac(n-1) (64 zeros for n = 1) and
//             mac = HMAC-SHA-256(audit key[key_version], canonical(entry)), where canonical() is a domain-separated JSON
//             array of every field in a fixed order: seq, id, user id, event, entity type, entity id, the exact stored
//             metadata text, timestamp, prev_hash and key_version. JSON arrays of strings, numbers and null are
//             deterministic and unambiguous (every value is quoted or typed), so no two different entries serialise alike.
//   head      audit_chain_head (one row) holds the latest seq and mac. Migration 0010's triggers make it follow the
//             chain: an insert is accepted only as the head's immediate successor (compare-and-swap) and the head is
//             advanced by the same statement, so entry and head commit together or not at all.
//   writes    withAuditChain() reads the head, checks it against the chain (fail closed), computes the mac for the next
//             position and runs the caller's batch. A concurrent writer that took the position first makes the batch
//             abort ('audit_chain_conflict'), and the whole batch, including its business statements, is rebuilt and
//             retried. Nothing is ever partly written.
//   legacy    Rows from before 0010 are sealed once, as chain entry 1 ('audit.legacy_sealed'), whose metadata holds their
//             count and an HMAC digest over all of them. See sealLegacyAudit().
//   keys      AUDIT_KEYS="a2:<new>,a1:<old>": the first signs new entries; every listed key verifies entries that name
//             it. Removing a key that signed history makes verification FAIL (unknown_key_version), never pass.
//
// What verification proves, and what it cannot: see verifyAuditChain().
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';

export interface AuditEntry {
  userId: string | null;
  event: string;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
}

export const AUDIT_GENESIS = '0'.repeat(64);
export const LEGACY_SEAL_EVENT = 'audit.legacy_sealed';
const ENTRY_DOMAIN = 'pappu.audit-entry.v1';
const LEGACY_DOMAIN = 'pappu.audit-legacy.v1';
const MAX_ATTEMPTS = 25;
const encoder = new TextEncoder();

/** The audit chain failed its integrity check: writing more audit history on top of it is refused (fail closed). */
export class AuditIntegrityError extends AppError {
  constructor(readonly reason: string) {
    super(503, 'audit_integrity_failed', 'The security audit log failed its integrity check. Sensitive actions are paused until the owner investigates.');
    this.name = 'AuditIntegrityError';
  }
}

// ---- primitives ---------------------------------------------------------------------------------------------------

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const keyCache = new Map<string, Promise<HmacKey>>();
function importKey(secret: string): Promise<HmacKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, key);
  }
  return key;
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await importKey(secret), encoder.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two hex strings of equal length. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface ChainFields {
  seq: number;
  id: string;
  userId: string | null;
  event: string;
  entityType: string | null;
  entityId: string | null;
  /** The exact stored metadata text. */
  metadata: string;
  createdAt: string;
  prevHash: string;
  keyVersion: string;
}

export function canonicalEntry(e: ChainFields): string {
  return `${ENTRY_DOMAIN}\n${JSON.stringify([e.seq, e.id, e.userId, e.event, e.entityType, e.entityId, e.metadata, e.createdAt, e.prevHash, e.keyVersion])}`;
}

export const entryMac = (secret: string, e: ChainFields) => hmacHex(secret, canonicalEntry(e));

interface LegacyRow {
  id: string;
  user_id: string | null;
  event: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: string;
  created_at: string;
}

/** HMAC over every legacy row, in a rowid-independent order (VACUUM may renumber rowids). */
async function legacyDigest(db: Database, secret: string): Promise<{ count: number; digest: string }> {
  const rows = await db.all<LegacyRow>(
    'SELECT id, user_id, event, entity_type, entity_id, metadata, created_at FROM audit_logs WHERE chain_seq IS NULL ORDER BY created_at, id',
  );
  const body = JSON.stringify(rows.map((r) => [r.id, r.user_id, r.event, r.entity_type, r.entity_id, r.metadata, r.created_at]));
  return { count: rows.length, digest: await hmacHex(secret, `${LEGACY_DOMAIN}\n${body}`) };
}

// ---- head ----------------------------------------------------------------------------------------------------------

interface HeadRow {
  seq: number;
  mac: string;
  legacy_count: number;
}

interface ChainRow extends LegacyRow {
  chain_seq: number | null;
  prev_hash: string | null;
  mac: string | null;
  key_version: string | null;
}

const CHAIN_COLUMNS = 'id, user_id, event, entity_type, entity_id, metadata, created_at, chain_seq, prev_hash, mac, key_version';

const fieldsOf = (r: ChainRow): ChainFields => ({
  seq: r.chain_seq ?? -1,
  id: r.id,
  userId: r.user_id,
  event: r.event,
  entityType: r.entity_type,
  entityId: r.entity_id,
  metadata: r.metadata,
  createdAt: r.created_at,
  prevHash: r.prev_hash ?? '',
  keyVersion: r.key_version ?? '',
});

async function readHead(db: Database): Promise<HeadRow> {
  const head = await db.first<HeadRow>('SELECT seq, mac, legacy_count FROM audit_chain_head WHERE id = 1');
  if (!head) throw new AuditIntegrityError('head_missing');
  return head;
}

/**
 * The cheap check made before every write (fail closed): the head names the newest chain entry, that entry's mac is
 * what the head says, and the mac is genuine under its key. A full walk is verifyAuditChain().
 */
async function checkedHead(db: Database, keys: readonly SessionKey[]): Promise<HeadRow> {
  // ONE statement, so the head, the newest entry and the maximum position come from the same snapshot: a concurrent
  // commit can never make a consistent chain look broken here.
  const row = await db.first<HeadRow & { max_seq: number | null } & { [K in keyof ChainRow as `a_${K & string}`]: ChainRow[K] }>(
    `SELECT h.seq, h.mac, h.legacy_count, (SELECT MAX(chain_seq) FROM audit_logs) AS max_seq,
            a.id AS a_id, a.user_id AS a_user_id, a.event AS a_event, a.entity_type AS a_entity_type, a.entity_id AS a_entity_id,
            a.metadata AS a_metadata, a.created_at AS a_created_at, a.chain_seq AS a_chain_seq, a.prev_hash AS a_prev_hash,
            a.mac AS a_mac, a.key_version AS a_key_version
     FROM audit_chain_head h LEFT JOIN audit_logs a ON a.chain_seq = h.seq WHERE h.id = 1`,
  );
  if (!row) throw new AuditIntegrityError('head_missing');
  const head: HeadRow = { seq: row.seq, mac: row.mac, legacy_count: row.legacy_count };
  const max = row.max_seq ?? 0;
  if (max !== head.seq) throw new AuditIntegrityError(max > head.seq ? 'head_behind' : 'head_ahead');
  if (head.seq === 0) {
    if (head.mac !== AUDIT_GENESIS) throw new AuditIntegrityError('head_mismatch');
    return head;
  }
  if (row.a_id === null || row.a_mac === null || !sameHex(row.a_mac, head.mac)) throw new AuditIntegrityError('head_mismatch');
  const entry: ChainRow = {
    id: row.a_id, user_id: row.a_user_id, event: row.a_event, entity_type: row.a_entity_type, entity_id: row.a_entity_id,
    metadata: row.a_metadata, created_at: row.a_created_at, chain_seq: row.a_chain_seq, prev_hash: row.a_prev_hash, mac: row.a_mac, key_version: row.a_key_version,
  };
  const key = keys.find((k) => k.id === entry.key_version);
  if (!key) throw new AuditIntegrityError('unknown_key_version');
  if (!sameHex(await entryMac(key.secret, fieldsOf(entry)), row.a_mac)) throw new AuditIntegrityError('mac_invalid');
  return head;
}

// ---- writing -------------------------------------------------------------------------------------------------------

/** Builds chain entries for ONE batch, at the positions after the head it was created from. */
export class AuditLink {
  private seq: number;
  private prev: string;
  private closed = false;

  constructor(head: { seq: number; mac: string }, private readonly key: SessionKey) {
    this.seq = head.seq;
    this.prev = head.mac;
  }

  /**
   * The INSERT for the next chain entry. With `condition`, the row is inserted only if the condition holds when the
   * statement runs (its presence then proves the batch's outcome); because a skipped conditional entry leaves its
   * position unused, it must be the LAST audit entry of its batch.
   */
  async insert(entry: AuditEntry, now: Date, options: { id?: string; condition?: { sql: string; params: SqlValue[] } } = {}): Promise<{ id: string; statement: SqlStatement }> {
    if (this.closed) throw new Error('an audit entry cannot follow a conditional audit entry in the same batch');
    const fields: ChainFields = {
      seq: this.seq + 1,
      id: options.id ?? crypto.randomUUID(),
      userId: entry.userId,
      event: entry.event,
      entityType: entry.entityType ?? null,
      entityId: entry.entityId ?? null,
      metadata: JSON.stringify(entry.metadata ?? {}),
      createdAt: now.toISOString(),
      prevHash: this.prev,
      keyVersion: this.key.id,
    };
    const mac = await entryMac(this.key.secret, fields);
    const values: SqlValue[] = [fields.id, fields.userId, fields.event, fields.entityType, fields.entityId, fields.metadata, fields.createdAt, fields.seq, fields.prevHash, mac, fields.keyVersion];
    const columns = '(id, user_id, event, entity_type, entity_id, metadata, created_at, chain_seq, prev_hash, mac, key_version)';
    const statement: SqlStatement = options.condition
      ? { sql: `INSERT INTO audit_logs ${columns} SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${options.condition.sql}`, params: [...values, ...options.condition.params] }
      : { sql: `INSERT INTO audit_logs ${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, params: values };
    this.seq = fields.seq;
    this.prev = mac;
    if (options.condition) this.closed = true;
    return { id: fields.id, statement };
  }
}

const isChainConflict = (error: unknown) => /audit_chain_conflict/.test(error instanceof Error ? error.message : String(error));
const pause = () => new Promise((resolve) => setTimeout(resolve, 1 + Math.random() * 4));

function currentKey(keys: readonly SessionKey[]): SessionKey {
  const key = keys[0];
  if (!key) throw new AuditIntegrityError('no_audit_key');
  return key;
}

/**
 * Runs a batch that writes audit entries. `build` is called afresh for every attempt (so ids, claims and timestamps are
 * new each time); if another writer took the chain position first, the batch aborted as a whole and is rebuilt.
 */
export async function withAuditChain<T>(
  db: Database,
  keys: readonly SessionKey[],
  build: (link: AuditLink) => Promise<{ statements: SqlStatement[]; result: T }>,
  now: () => Date = () => new Date(),
): Promise<T> {
  const key = currentKey(keys);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let head = await checkedHead(db, keys);
    if (head.seq === 0) {
      await sealLegacyAudit(db, keys, now());
      head = await checkedHead(db, keys);
    }
    const { statements, result } = await build(new AuditLink(head, key));
    if (statements.length === 0) return result; // nothing to write (for example an unchanged setting)
    try {
      await db.batch(statements);
      return result;
    } catch (error) {
      if (!isChainConflict(error)) throw error;
      await pause();
    }
  }
  throw new AppError(503, 'audit_busy', 'The security audit log is busy. Please try again.', { retryable: true });
}

/** Writes one audit entry. */
export async function recordAudit(db: Database, keys: readonly SessionKey[], entry: AuditEntry, now: Date): Promise<void> {
  await withAuditChain(db, keys, async (link) => ({ statements: [(await link.insert(entry, now)).statement], result: undefined }));
}

/**
 * Legacy baseline. Seals every row written before migration 0010 as chain entry 1, whose metadata records the frozen
 * legacy count and an HMAC digest of those rows. One atomic insert: it either exists (sealed) or not (verification
 * reports 'unsealed'); an interrupted attempt leaves nothing behind. Concurrent sealers race for position 1 and the
 * losers see it sealed. Refuses if the legacy rows no longer match the count frozen by the migration.
 *
 * Proves: the legacy rows have not changed since sealing. Does NOT prove they were authentic before it.
 */
export async function sealLegacyAudit(db: Database, keys: readonly SessionKey[], now: Date): Promise<boolean> {
  const key = currentKey(keys);
  const head = await readHead(db);
  if (head.seq > 0) return false;
  const legacy = await legacyDigest(db, key.secret);
  if (legacy.count !== head.legacy_count) throw new AuditIntegrityError('legacy_count_mismatch');
  const { statement } = await new AuditLink(head, key).insert(
    { userId: null, event: LEGACY_SEAL_EVENT, metadata: { legacyCount: legacy.count, legacyDigest: legacy.digest } },
    now,
  );
  try {
    await db.batch([statement]);
    return true;
  } catch (error) {
    if (isChainConflict(error)) return false; // another instance sealed first
    throw error;
  }
}

// ---- verification --------------------------------------------------------------------------------------------------

export type AuditFailureCode =
  | 'head_missing'
  | 'head_mismatch'
  | 'head_ahead'
  | 'head_behind'
  | 'incomplete_entry'
  | 'sequence_gap'
  | 'prev_hash_mismatch'
  | 'unknown_key_version'
  | 'mac_invalid'
  | 'legacy_seal_missing'
  | 'legacy_seal_mismatch'
  | 'legacy_count_mismatch';

export interface AuditVerification {
  /** 'verified' only when every check passed. 'unsealed': not yet sealed, so nothing is proven. */
  status: 'verified' | 'failed' | 'unsealed';
  entries: number;
  headSeq: number | null;
  legacy: { count: number; sealed: boolean };
  /** At most 20, each with the chain position where it was found. No audit content. */
  failures: { code: AuditFailureCode; seq?: number }[];
  failureCount: number;
}

/**
 * Walks the whole chain. Detects: altered entries (mac), deleted or missing entries (sequence gaps, head ahead),
 * reordered entries and broken links (prev_hash, mac covers seq), forged entries without the key (mac), rows outside
 * the chain, a head that disagrees with the chain (rollback, truncation), unknown key versions, and a missing,
 * incomplete or no-longer-matching legacy seal.
 *
 * Proves, for an attacker WITHOUT the audit key: no chained entry was altered, removed, inserted or reordered, and the
 * legacy rows are unchanged since sealing. Cannot prove: anything against someone holding the audit key AND write access
 * to the database (they can rebuild the chain and head consistently); that legacy rows were genuine before sealing;
 * that an event the application never wrote happened (the chain records what was written, not what was not).
 */
export async function verifyAuditChain(db: Database, keys: readonly SessionKey[]): Promise<AuditVerification> {
  const failures: { code: AuditFailureCode; seq?: number }[] = [];
  const fail = (code: AuditFailureCode, seq?: number) => failures.push(seq === undefined ? { code } : { code, seq });

  const head = await db.first<HeadRow>('SELECT seq, mac, legacy_count FROM audit_chain_head WHERE id = 1');
  const rows = await db.all<ChainRow>(`SELECT ${CHAIN_COLUMNS} FROM audit_logs WHERE chain_seq IS NOT NULL ORDER BY chain_seq`);
  const legacyCount = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM audit_logs WHERE chain_seq IS NULL'))?.n ?? 0;
  if (!head) fail('head_missing');

  let prev = AUDIT_GENESIS;
  let expected = 1;
  for (const row of rows) {
    const seq = row.chain_seq!;
    if (row.prev_hash === null || row.mac === null || row.key_version === null) {
      fail('incomplete_entry', seq);
      expected = seq + 1;
      continue;
    }
    if (seq !== expected) fail('sequence_gap', seq);
    if (!sameHex(row.prev_hash, prev)) fail('prev_hash_mismatch', seq);
    const key = keys.find((k) => k.id === row.key_version);
    if (!key) fail('unknown_key_version', seq);
    else if (!sameHex(await entryMac(key.secret, fieldsOf(row)), row.mac)) fail('mac_invalid', seq);
    prev = row.mac;
    expected = seq + 1;
  }

  const last = rows.at(-1);
  if (head) {
    const lastSeq = last?.chain_seq ?? 0;
    if (head.seq > lastSeq) fail('head_ahead'); // entries after the last one were removed (truncation)
    else if (head.seq < lastSeq) fail('head_behind'); // the head was rolled back
    else if (!sameHex(head.mac, last?.mac ?? AUDIT_GENESIS)) fail('head_mismatch');
    if (legacyCount !== head.legacy_count) fail('legacy_count_mismatch');
  }

  // The legacy seal: entry 1 must be it, and must still match the legacy rows.
  const first = rows[0];
  let sealed = false;
  if (first && first.chain_seq === 1) {
    if (first.event !== LEGACY_SEAL_EVENT) fail('legacy_seal_missing', 1);
    else {
      sealed = true;
      const key = keys.find((k) => k.id === first.key_version);
      let meta: { legacyCount?: unknown; legacyDigest?: unknown } = {};
      try {
        meta = JSON.parse(first.metadata) as typeof meta;
      } catch {
        // an unparsable seal cannot match
      }
      if (!key) fail('unknown_key_version', 1);
      else {
        const now = await legacyDigest(db, key.secret);
        if (meta.legacyCount !== now.count || typeof meta.legacyDigest !== 'string' || !sameHex(meta.legacyDigest, now.digest)) fail('legacy_seal_mismatch', 1);
      }
    }
  } else if (rows.length > 0) {
    fail('legacy_seal_missing');
  }

  const status: AuditVerification['status'] = failures.length > 0 ? 'failed' : rows.length === 0 ? 'unsealed' : 'verified';
  return {
    status,
    entries: rows.length,
    headSeq: head?.seq ?? null,
    legacy: { count: legacyCount, sealed },
    failures: failures.slice(0, 20),
    failureCount: failures.length,
  };
}
