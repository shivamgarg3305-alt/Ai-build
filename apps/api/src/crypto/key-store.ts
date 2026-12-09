// F10.2: persistent storage and lifecycle of the owner's encryption key hierarchy (docs/ENCRYPTION.md sections 3, 10
// and 15; migration 0018). Nothing in the application uses these keys yet: no record is encrypted by this stage.
//
//   initialise      once per owner: a data key (dk1), an index key (ik1) and a lookup key (lk1), each stored wrapped
//                   TWICE (under the current server wrapping key, and under the offline recovery key the caller
//                   supplies), with key-check values, the recovery key's own key-check value and a canary. ONE atomic
//                   batch with its audit entry: an interruption leaves nothing, and a second hierarchy is impossible
//                   (primary key; a concurrent attempt fails as already_initialised).
//   load            every version of every purpose must be present, numbered without gaps, carry its recovery copy,
//                   unwrap under a configured server wrapping key and match its key-check value; the canary must then
//                   decrypt and match. Anything else fails CLOSED with a CryptoError code: no partial key set is ever
//                   returned, and nothing is silently replaced or regenerated.
//   new version     (dk, ik or lk rotation) needs the recovery key, checked against its key-check value, so the new
//                   version is born with its recovery copy.
//   wrap rotation   a new server wrapping key gets a copy of every version; the keys themselves never change. Resumable
//                   and idempotent. Retiring an old wrapping key's copies (erasing them) is refused while it is the
//                   current key, or while any version would be left without another working server copy.
//   recovery        with the recovery key ONLY: every version is unwrapped from its recovery copy and verified, the
//                   canary is verified, and only then are copies under the new server wrapping key written, in one
//                   batch. Success is reported only if every version verified.
//
// Key material never leaves this module except as non-extractable CryptoKeys in the returned rings. It is never logged,
// never put in audit metadata (ids, purposes, versions and wrapper ids only), never in error messages, and the status
// report contains no wrapped value, key-check value or key.
import { withAuditChain } from '../auth/audit';
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey } from '../env';
import {
  CryptoError,
  dataKeyRing,
  decryptField,
  encryptField,
  importDataKey,
  importIndexKey,
  indexKeyRing,
  keyedHash,
  keyedHashMatches,
  randomKeyBytes,
  toBase64Url,
  type FieldContext,
  type KeyRing,
} from './content-crypto';
import {
  KEY_PURPOSES,
  RECOVERY_WRAPPER_ID,
  createWrappedKeyRecord,
  importRecoveryWrappingKey,
  keyCheckValue,
  unwrapWithRecoveryKey,
  unwrapWithServerKey,
  verifyRecoveryKey,
  wrapKey,
  type KeyPurpose,
  type WrappedKeyRecord,
  type Wrapper,
} from './key-wrapping';

export interface KeyStoreContext {
  db: Database;
  /** The audit-chain keys (every change is written with its audit entry). */
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
  /** The configured server wrapping keys, current (newest) first: loadServerWrappingKeys(config.contentWrapKeys). */
  wrapKeys: readonly Wrapper[];
}

/** The owner's usable keys. The rings hold non-extractable keys only. */
export interface KeyHierarchy {
  ownerId: string;
  dataKeys: KeyRing;
  indexKeys: KeyRing;
  lookupKeys: KeyRing;
}

/** Non-secret description of the stored hierarchy (no wrapped value, key-check value or key). */
export interface KeyHierarchyStatus {
  initialised: boolean;
  healthy: boolean;
  problem: string | null;
  versions: { purpose: KeyPurpose; version: string; current: boolean; serverWrappers: string[]; recoveryCopy: boolean }[];
}

interface VersionRow {
  id: string;
  purpose: KeyPurpose;
  version: string;
  seq: number;
  recovery_copy: string;
  kcv: string;
  created_at: string;
  recovery_generation: number;
}
interface CopyRow {
  key_id: string;
  wrapper_id: string;
  wrapped: string;
  retired_at: string | null;
}
interface HierarchyRow {
  user_id: string;
  recovery_kcv: string;
  canary: string;
  canary_mac: string;
  recovery_generation: number;
}
const HIERARCHY_COLUMNS = 'user_id, recovery_kcv, canary, canary_mac, recovery_generation';

const CANARY_PURPOSE = 'key_canary.v1';
const canaryContext = (ownerId: string): FieldContext => ({ table: 'content_key_hierarchy', column: 'canary', rowId: ownerId, ownerId, recordVersion: null });

function requireWrapKey(ctx: KeyStoreContext): Wrapper {
  const current = ctx.wrapKeys[0];
  if (!current || current.id === RECOVERY_WRAPPER_ID) throw new CryptoError('no_wrapping_key');
  return current;
}

async function requireBoundOwner(db: Database, userId: string): Promise<void> {
  const bound = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
  if (!bound || bound.user_id !== userId) throw new CryptoError('inconsistent_key_records');
}

/** Turns database refusals into fixed error codes (the database's message is never passed on). */
function refused(error: unknown): never {
  if (error instanceof CryptoError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed: content_key_hierarchy|content_key_hierarchy\.user_id/.test(message)) throw new CryptoError('already_initialised');
  if (/UNIQUE constraint failed|invalid_key_version|invalid_server_copy|PRIMARY KEY/.test(message)) throw new CryptoError('key_conflict');
  throw error;
}

// ---- reading ------------------------------------------------------------------------------------------------------

async function readRecords(db: Database, userId: string): Promise<{ hierarchy: HierarchyRow | null; versions: VersionRow[]; copies: CopyRow[] }> {
  const hierarchy = await db.first<HierarchyRow>(`SELECT ${HIERARCHY_COLUMNS} FROM content_key_hierarchy WHERE user_id = ?`, [userId]);
  const versions = await db.all<VersionRow>('SELECT id, purpose, version, seq, recovery_copy, kcv, created_at, recovery_generation FROM content_key_versions WHERE user_id = ? ORDER BY purpose, seq', [userId]);
  const copies = await db.all<CopyRow>(
    'SELECT c.key_id, c.wrapper_id, c.wrapped, c.retired_at FROM content_key_server_copies c JOIN content_key_versions v ON v.id = c.key_id WHERE v.user_id = ?',
    [userId],
  );
  return { hierarchy, versions, copies };
}

/**
 * Structural checks: every purpose present, numbered 1..n without gaps, with its recovery copy, and (F10.3) every
 * recovery copy from the hierarchy's current recovery-key generation (never a mix of two recovery keys).
 */
function checkStructure(versions: VersionRow[], generation: number): void {
  if (versions.some((v) => v.recovery_generation !== generation)) throw new CryptoError('inconsistent_key_records');
  for (const purpose of KEY_PURPOSES) {
    const mine = versions.filter((v) => v.purpose === purpose);
    if (mine.length === 0) throw new CryptoError('inconsistent_key_records');
    mine.forEach((v, i) => {
      if (v.seq !== i + 1 || v.version !== `${purpose}${v.seq}` || !v.recovery_copy.startsWith('wrap:v1:rk:') || !/^[0-9a-f]{32}$/.test(v.kcv)) {
        throw new CryptoError('inconsistent_key_records');
      }
    });
  }
}

const recordOf = (userId: string, v: VersionRow, copies: CopyRow[]): WrappedKeyRecord => ({
  purpose: v.purpose,
  ownerId: userId,
  version: v.version,
  recoveryCopy: v.recovery_copy,
  kcv: v.kcv,
  serverCopies: Object.fromEntries(copies.filter((c) => c.key_id === v.id && c.retired_at === null).map((c) => [c.wrapper_id, c.wrapped])),
});

async function ringsFrom(userId: string, versions: VersionRow[], raws: Map<string, Uint8Array>): Promise<KeyHierarchy> {
  const build = async (purpose: KeyPurpose, importer: (raw: Uint8Array) => ReturnType<typeof importDataKey>) => {
    const mine = versions.filter((v) => v.purpose === purpose);
    const entries = await Promise.all(mine.map(async (v) => ({ version: v.version, key: await importer(raws.get(v.id)!) })));
    return purpose === 'dk' ? dataKeyRing(entries, mine.at(-1)!.version) : indexKeyRing(entries, mine.at(-1)!.version);
  };
  return { ownerId: userId, dataKeys: await build('dk', importDataKey), indexKeys: await build('ik', importIndexKey), lookupKeys: await build('lk', importIndexKey) };
}

async function verifyCanary(hierarchy: HierarchyRow, keys: KeyHierarchy): Promise<void> {
  try {
    const value = await decryptField(keys.dataKeys, canaryContext(hierarchy.user_id), hierarchy.canary);
    if (!(await keyedHashMatches(keys.indexKeys, CANARY_PURPOSE, hierarchy.user_id, value, hierarchy.canary_mac))) throw new CryptoError('canary_failed');
  } catch {
    throw new CryptoError('canary_failed');
  }
}

const wipe = (raws: Iterable<Uint8Array>) => {
  for (const raw of raws) raw.fill(0);
};

/**
 * Loads and fully validates the owner's keys with the configured server wrapping keys. Fails closed: not_initialised,
 * inconsistent_key_records, no_usable_server_copy (no configured wrapping key has a copy: recovery is needed),
 * authentication_failed / key_check_failed (a damaged or substituted copy), or canary_failed.
 */
export async function loadKeyHierarchy(ctx: Pick<KeyStoreContext, 'db' | 'userId' | 'wrapKeys'>): Promise<KeyHierarchy> {
  const { keys, raws } = await unwrapAllWithServerKey(ctx);
  wipe(raws.values());
  return keys;
}

/**
 * Every version unwrapped from its SERVER copy (each one independently) and checked against its key-check value, plus
 * the structure and the canary. Writes nothing. Returns the raw keys too (the caller wipes them).
 */
async function unwrapAllWithServerKey(ctx: Pick<KeyStoreContext, 'db' | 'userId' | 'wrapKeys'>): Promise<{ hierarchy: HierarchyRow; versions: VersionRow[]; raws: Map<string, Uint8Array>; keys: KeyHierarchy }> {
  const { hierarchy, versions, copies } = await readRecords(ctx.db, ctx.userId);
  if (!hierarchy) {
    if (versions.length > 0 || copies.length > 0) throw new CryptoError('inconsistent_key_records');
    throw new CryptoError('not_initialised');
  }
  checkStructure(versions, hierarchy.recovery_generation);
  const raws = new Map<string, Uint8Array>();
  try {
    for (const v of versions) {
      const record = recordOf(ctx.userId, v, copies);
      if (!ctx.wrapKeys.some((wk) => record.serverCopies[wk.id])) throw new CryptoError('no_usable_server_copy');
      raws.set(v.id, await unwrapWithServerKey(record, ctx.wrapKeys));
    }
    const keys = await ringsFrom(ctx.userId, versions, raws);
    await verifyCanary(hierarchy, keys);
    return { hierarchy, versions, raws, keys };
  } catch (error) {
    wipe(raws.values());
    throw error;
  }
}

/** A non-secret report of the stored hierarchy and whether it loads with the configured wrapping keys. */
export async function keyHierarchyStatus(ctx: Pick<KeyStoreContext, 'db' | 'userId' | 'wrapKeys'>): Promise<KeyHierarchyStatus> {
  const { hierarchy, versions, copies } = await readRecords(ctx.db, ctx.userId);
  const current = new Map<string, number>();
  for (const v of versions) current.set(v.purpose, Math.max(current.get(v.purpose) ?? 0, v.seq));
  const report = versions.map((v) => ({
    purpose: v.purpose,
    version: v.version,
    current: current.get(v.purpose) === v.seq,
    serverWrappers: copies.filter((c) => c.key_id === v.id && c.retired_at === null).map((c) => c.wrapper_id).sort(),
    recoveryCopy: v.recovery_copy.startsWith('wrap:v1:rk:'),
  }));
  if (!hierarchy && versions.length === 0) return { initialised: false, healthy: false, problem: 'not_initialised', versions: [] };
  try {
    await loadKeyHierarchy(ctx);
    return { initialised: true, healthy: true, problem: null, versions: report };
  } catch (error) {
    return { initialised: hierarchy !== null, healthy: false, problem: error instanceof CryptoError ? error.code : 'error', versions: report };
  }
}

// ---- writing ------------------------------------------------------------------------------------------------------

const versionInsert = (id: string, userId: string, record: WrappedKeyRecord, seq: number, generation: number, ts: string): SqlStatement => ({
  sql: 'INSERT INTO content_key_versions (id, user_id, purpose, version, seq, recovery_copy, kcv, created_at, recovery_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  params: [id, userId, record.purpose, record.version, seq, record.recoveryCopy, record.kcv, ts, generation],
});
const copyInsert = (keyId: string, wrapperId: string, wrapped: string, ts: string): SqlStatement => ({
  sql: 'INSERT INTO content_key_server_copies (key_id, wrapper_id, wrapped, created_at) VALUES (?, ?, ?, ?)',
  params: [keyId, wrapperId, wrapped, ts],
});

/** One atomic batch: the statements and their audit entry. */
async function commit(ctx: KeyStoreContext, event: string, metadata: Record<string, unknown>, statements: SqlStatement[]): Promise<void> {
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => ({
    statements: [...statements, (await link.insert({ userId: ctx.userId, event, entityType: 'encryption_keys', entityId: ctx.userId, metadata }, ctx.now)).statement],
    result: undefined,
  })).catch(refused);
}

/**
 * First-time initialisation for the bound owner. `recoveryKey` is the offline recovery key's 32 bytes: generated by
 * the caller (a future host-side ceremony), shown to the owner once, and never stored here. Returns the loaded,
 * verified hierarchy.
 */
export async function initialiseKeyHierarchy(ctx: KeyStoreContext, recoveryKey: Uint8Array, options: { ceremony?: 'retyped_confirmation' } = {}): Promise<KeyHierarchy> {
  const wk = requireWrapKey(ctx);
  await requireBoundOwner(ctx.db, ctx.userId);
  if (await ctx.db.first('SELECT 1 FROM content_key_hierarchy WHERE user_id = ?', [ctx.userId])) throw new CryptoError('already_initialised');
  if ((await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM content_key_versions WHERE user_id = ?', [ctx.userId]))!.n > 0) throw new CryptoError('inconsistent_key_records');
  const rk = await importRecoveryWrappingKey(recoveryKey);
  const ts = ctx.now.toISOString();
  const raws = new Map<KeyPurpose, Uint8Array>(KEY_PURPOSES.map((p) => [p, randomKeyBytes()]));
  try {
    const statements: SqlStatement[] = [];
    const versionIds: string[] = [];
    const records: WrappedKeyRecord[] = [];
    for (const purpose of KEY_PURPOSES) {
      const record = await createWrappedKeyRecord(raws.get(purpose)!, { purpose, ownerId: ctx.userId, version: `${purpose}1` }, wk, rk);
      records.push(record);
      versionIds.push(crypto.randomUUID());
    }
    // The canary: a random value under dk1, with its keyed hash under ik1. It proves both keys after any reload.
    const dk = dataKeyRing([{ version: 'dk1', key: await importDataKey(raws.get('dk')!) }], 'dk1');
    const ik = indexKeyRing([{ version: 'ik1', key: await importIndexKey(raws.get('ik')!) }], 'ik1');
    const canaryValue = toBase64Url(randomKeyBytes());
    statements.push({
      sql: 'INSERT INTO content_key_hierarchy (user_id, format, recovery_kcv, canary, canary_mac, created_at, recovery_generation) VALUES (?, 1, ?, ?, ?, ?, 1)',
      params: [ctx.userId, await keyCheckValue(recoveryKey, 'rk', 'rk'), await encryptField(dk, canaryContext(ctx.userId), canaryValue), await keyedHash(ik, CANARY_PURPOSE, ctx.userId, canaryValue), ts],
    });
    records.forEach((record, i) => {
      statements.push(versionInsert(versionIds[i]!, ctx.userId, record, 1, 1, ts), copyInsert(versionIds[i]!, wk.id, record.serverCopies[wk.id]!, ts));
    });
    await commit(ctx, 'encryption.initialised', { versions: records.map((r) => r.version), wrapper: wk.id, recoveryCopies: records.length, recoveryGeneration: 1, ...(options.ceremony ? { ceremony: options.ceremony } : {}) }, statements);
  } finally {
    wipe(raws.values());
  }
  return loadKeyHierarchy(ctx);
}

/**
 * A new version of one key (dk, ik or lk rotation). Needs the recovery key (checked against its key-check value) so
 * the new version is created WITH its recovery copy; the current server wrapping key wraps the server copy. Older
 * versions stay, so everything they protect still decrypts.
 */
export async function addKeyVersion(ctx: KeyStoreContext, purpose: KeyPurpose, recoveryKey: Uint8Array): Promise<{ version: string }> {
  const wk = requireWrapKey(ctx);
  await loadKeyHierarchy(ctx); // the existing hierarchy must be complete and healthy first
  const hierarchy = (await ctx.db.first<HierarchyRow>(`SELECT ${HIERARCHY_COLUMNS} FROM content_key_hierarchy WHERE user_id = ?`, [ctx.userId]))!;
  await verifyRecoveryKey(recoveryKey, hierarchy.recovery_kcv);
  const last = (await ctx.db.first<{ seq: number }>('SELECT MAX(seq) AS seq FROM content_key_versions WHERE user_id = ? AND purpose = ?', [ctx.userId, purpose]))!.seq;
  const seq = last + 1;
  const raw = randomKeyBytes();
  try {
    const record = await createWrappedKeyRecord(raw, { purpose, ownerId: ctx.userId, version: `${purpose}${seq}` }, wk, await importRecoveryWrappingKey(recoveryKey));
    const id = crypto.randomUUID();
    const ts = ctx.now.toISOString();
    await commit(ctx, 'encryption.key_version_added', { purpose, version: record.version, wrapper: wk.id }, [versionInsert(id, ctx.userId, record, seq, hierarchy.recovery_generation, ts), copyInsert(id, wk.id, record.serverCopies[wk.id]!, ts)]);
    return { version: record.version };
  } finally {
    raw.fill(0);
  }
}

/**
 * Server wrapping-key rotation: every version gets a copy under the CURRENT configured wrapping key (wrapKeys[0]),
 * unwrapped from an older configured one and verified first. The keys themselves do not change, so no encrypted value
 * or keyed hash changes. Idempotent and resumable: versions that already have a copy are skipped.
 */
export async function rotateServerWrappingKey(ctx: KeyStoreContext): Promise<{ added: number }> {
  const wk = requireWrapKey(ctx);
  const { versions, copies } = await readRecords(ctx.db, ctx.userId);
  await loadKeyHierarchy(ctx); // everything must load and verify before anything is written
  const ts = ctx.now.toISOString();
  const statements: SqlStatement[] = [];
  const done: string[] = [];
  for (const v of versions) {
    const record = recordOf(ctx.userId, v, copies);
    if (record.serverCopies[wk.id]) continue;
    const raw = await unwrapWithServerKey(record, ctx.wrapKeys.slice(1));
    try {
      statements.push(copyInsert(v.id, wk.id, await wrapKey(raw, record, wk), ts));
      done.push(v.version);
    } finally {
      raw.fill(0);
    }
  }
  if (statements.length > 0) await commit(ctx, 'encryption.wrapping_key_rotated', { wrapper: wk.id, versions: done }, statements);
  return { added: statements.length };
}

/**
 * Retires a server wrapping key's copies (their ciphertext is erased). Refused for the current wrapping key, and
 * refused unless every version keeps another live copy under a configured wrapping key that unwraps and verifies.
 */
export async function retireServerWrappingKey(ctx: KeyStoreContext, wrapperId: string): Promise<{ retired: number }> {
  const wk = requireWrapKey(ctx);
  if (wrapperId === wk.id) throw new CryptoError('wrapping_key_in_use');
  const { versions, copies } = await readRecords(ctx.db, ctx.userId);
  if (versions.length === 0) throw new CryptoError('not_initialised');
  const others = ctx.wrapKeys.filter((k) => k.id !== wrapperId);
  for (const v of versions) {
    const record = recordOf(ctx.userId, v, copies);
    const remaining: WrappedKeyRecord = { ...record, serverCopies: Object.fromEntries(Object.entries(record.serverCopies).filter(([id]) => id !== wrapperId)) };
    if (!others.some((k) => remaining.serverCopies[k.id])) throw new CryptoError('wrapping_key_in_use');
    (await unwrapWithServerKey(remaining, others)).fill(0); // proves the remaining copy works
  }
  const ts = ctx.now.toISOString();
  const targets = copies.filter((c) => c.wrapper_id === wrapperId && c.retired_at === null);
  if (targets.length === 0) return { retired: 0 };
  await commit(ctx, 'encryption.wrapping_key_retired', { wrapper: wrapperId, copies: targets.length }, targets.map((c) => ({
    sql: "UPDATE content_key_server_copies SET wrapped = '', retired_at = ? WHERE key_id = ? AND wrapper_id = ? AND retired_at IS NULL",
    params: [ts, c.key_id, c.wrapper_id],
  })));
  return { retired: targets.length };
}

/**
 * Recovery after the server wrapping key is lost, with the offline recovery key ONLY. In order: the recovery key is
 * checked against its key-check value; EVERY version is unwrapped from its recovery copy and verified; the canary is
 * verified; only then are copies under the current configured wrapping key (wrapKeys[0], the replacement) written, in
 * one batch with the audit entry. Any failure writes nothing. An existing copy under the replacement key is never
 * overwritten: if it does not verify, recovery stops (inconsistent_key_records).
 */
export async function recoverWithRecoveryKey(ctx: KeyStoreContext, recoveryKey: Uint8Array): Promise<{ versions: number }> {
  const wk = requireWrapKey(ctx);
  const { hierarchy, versions, copies } = await readRecords(ctx.db, ctx.userId);
  if (!hierarchy) throw new CryptoError('not_initialised');
  checkStructure(versions, hierarchy.recovery_generation);
  await verifyRecoveryKey(recoveryKey, hierarchy.recovery_kcv);
  const rk = await importRecoveryWrappingKey(recoveryKey);
  const raws = new Map<string, Uint8Array>();
  try {
    for (const v of versions) raws.set(v.id, await unwrapWithRecoveryKey(recordOf(ctx.userId, v, copies), rk));
    await verifyCanary(hierarchy, await ringsFrom(ctx.userId, versions, raws));
    const ts = ctx.now.toISOString();
    const statements: SqlStatement[] = [];
    for (const v of versions) {
      const existing = copies.find((c) => c.key_id === v.id && c.wrapper_id === wk.id && c.retired_at === null);
      if (existing) {
        // Never silently replaced: an existing copy under the replacement key must already be the same, verified key.
        await unwrapWithServerKey(recordOf(ctx.userId, v, copies), [wk]).then((raw) => raw.fill(0), () => {
          throw new CryptoError('inconsistent_key_records');
        });
        continue;
      }
      statements.push(copyInsert(v.id, wk.id, await wrapKey(raws.get(v.id)!, recordOf(ctx.userId, v, copies), wk), ts));
    }
    await commit(ctx, 'encryption.recovered', { wrapper: wk.id, versionsVerified: versions.length, copiesAdded: statements.length }, statements);
  } finally {
    wipe(raws.values());
  }
  await loadKeyHierarchy(ctx); // the hierarchy must now load with the replacement key alone
  return { versions: versions.length };
}

// ---- F10.3: recovery-key verification and replacement -------------------------------------------------------------

/**
 * Unwraps every version from its recovery copy and verifies its key-check value and the canary, after checking the
 * recovery key against its own key-check value. Writes nothing. Returns the unwrapped raw keys (caller wipes them).
 */
async function unwrapAllWithRecoveryKey(ctx: Pick<KeyStoreContext, 'db' | 'userId'>, recoveryKey: Uint8Array): Promise<{ hierarchy: HierarchyRow; versions: VersionRow[]; raws: Map<string, Uint8Array> }> {
  const { hierarchy, versions, copies } = await readRecords(ctx.db, ctx.userId);
  if (!hierarchy) throw new CryptoError('not_initialised');
  checkStructure(versions, hierarchy.recovery_generation);
  await verifyRecoveryKey(recoveryKey, hierarchy.recovery_kcv);
  const rk = await importRecoveryWrappingKey(recoveryKey);
  const raws = new Map<string, Uint8Array>();
  try {
    for (const v of versions) raws.set(v.id, await unwrapWithRecoveryKey(recordOf(ctx.userId, v, copies), rk));
    await verifyCanary(hierarchy, await ringsFrom(ctx.userId, versions, raws));
    return { hierarchy, versions, raws };
  } catch (error) {
    wipe(raws.values());
    throw error;
  }
}

/**
 * F10.12 Stage C preparation part 3: the same check as the yearly drill (the recovery key against its check value, then
 * EVERY key version and the canary through it), READ ONLY: no audit entry, nothing written (the commitment preflight).
 * Throws CryptoError on any failure.
 */
export async function checkRecoveryKeyReadOnly(ctx: Pick<KeyStoreContext, 'db' | 'userId'>, recoveryKey: Uint8Array): Promise<{ versions: number; generation: number }> {
  const { hierarchy, versions, raws } = await unwrapAllWithRecoveryKey(ctx, recoveryKey);
  wipe(raws.values());
  return { versions: versions.length, generation: hierarchy.recovery_generation };
}

/**
 * The owner's recovery-key check (the yearly drill): verifies the recovery key and, through it, EVERY key version and
 * the canary. Changes no key and no data. One metadata-only audit entry records the outcome (counts and a failure
 * code; never key material). Throws the failure after recording it.
 */
export async function verifyWithRecoveryKey(ctx: KeyStoreContext, recoveryKey: Uint8Array): Promise<{ versions: number; generation: number }> {
  try {
    const { hierarchy, versions, raws } = await unwrapAllWithRecoveryKey(ctx, recoveryKey);
    wipe(raws.values());
    await commit(ctx, 'encryption.recovery_key_verified', { versionsVerified: versions.length, recoveryGeneration: hierarchy.recovery_generation }, []);
    return { versions: versions.length, generation: hierarchy.recovery_generation };
  } catch (error) {
    const reason = error instanceof CryptoError ? error.code : 'error';
    await commit(ctx, 'encryption.recovery_key_verification_failed', { reason }, []).catch(() => undefined);
    throw error;
  }
}

/**
 * Replaces the offline recovery key, given the CURRENT one (a lost recovery key is never replaced here). In order:
 * the hierarchy must load with the server wrapping key; the current recovery key must verify every version and the
 * canary; every version is wrapped under the new key and those copies are verified; then ONE atomic batch moves the
 * hierarchy and every version to the next recovery generation, with the audit entry. The data and index keys are
 * unchanged. Any failure, including a concurrent replacement, writes nothing and leaves the current recovery key valid.
 */
export async function replaceRecoveryKey(ctx: KeyStoreContext, currentRecoveryKey: Uint8Array, newRecoveryKey: Uint8Array): Promise<{ versions: number; generation: number }> {
  await loadKeyHierarchy(ctx);
  const { hierarchy, versions, raws } = await unwrapAllWithRecoveryKey(ctx, currentRecoveryKey);
  try {
    await commitNewRecoveryGeneration(ctx, hierarchy, versions, raws, newRecoveryKey, (generation) => ({
      event: 'encryption.recovery_key_replaced',
      metadata: { recoveryGeneration: generation, versionsRewrapped: versions.length },
    }));
  } finally {
    wipe(raws.values());
  }
  return confirmNewRecoveryGeneration(ctx, newRecoveryKey);
}

/**
 * F10.4: replaces a LOST recovery key, without it, using the server wrapping key (docs/ENCRYPTION.md section 10,
 * "Recovery key lost, wrapping key intact"). Every version is unwrapped from its own server copy and checked against
 * its key-check value, the structure and the canary are verified, and every version is wrapped under the new recovery
 * key and verified, all BEFORE anything is written. Then one atomic batch advances the recovery generation by exactly
 * one, with a metadata-only audit entry. The data, index and lookup keys, and every server copy, are unchanged. Any
 * missing or damaged server copy, any failed check, or a concurrent replacement aborts with nothing written, so the
 * previous recovery generation stays valid. Nothing is ever regenerated: a key that cannot be unwrapped stops it.
 */
export async function replaceLostRecoveryKey(ctx: KeyStoreContext, newRecoveryKey: Uint8Array): Promise<{ versions: number; generation: number }> {
  const { hierarchy, versions, raws } = await unwrapAllWithServerKey(ctx);
  try {
    await commitNewRecoveryGeneration(ctx, hierarchy, versions, raws, newRecoveryKey, (generation) => ({
      event: 'encryption.lost_recovery_key_replaced',
      metadata: { recoveryGeneration: generation, versionsRewrapped: versions.length, method: 'server_wrapping_key' },
    }));
  } finally {
    wipe(raws.values());
  }
  return confirmNewRecoveryGeneration(ctx, newRecoveryKey);
}

/**
 * Wraps every version under the new recovery key, verifies each new copy, then writes the whole new generation in ONE
 * atomic batch whose audit entry exists only if THIS batch took effect (the new key-check value is unique to it).
 */
async function commitNewRecoveryGeneration(
  ctx: KeyStoreContext,
  hierarchy: HierarchyRow,
  versions: VersionRow[],
  raws: Map<string, Uint8Array>,
  newRecoveryKey: Uint8Array,
  describe: (generation: number) => { event: string; metadata: Record<string, unknown> },
): Promise<void> {
  const newRk = await importRecoveryWrappingKey(newRecoveryKey);
  const newKcv = await keyCheckValue(newRecoveryKey, 'rk', 'rk');
  if (newKcv === hierarchy.recovery_kcv) throw new CryptoError('key_conflict'); // the "new" key is the current one
  const generation = hierarchy.recovery_generation + 1;
  const newCopies = new Map<string, string>();
  for (const v of versions) {
    const raw = raws.get(v.id);
    if (!raw) throw new CryptoError('inconsistent_key_records');
    const meta = { purpose: v.purpose, ownerId: ctx.userId, version: v.version };
    const copy = await wrapKey(raw, meta, newRk);
    // Verified before anything is written: the new copy must unwrap to the same key (same key-check value).
    (await unwrapWithRecoveryKey({ ...meta, serverCopies: {}, recoveryCopy: copy, kcv: v.kcv }, newRk)).fill(0);
    newCopies.set(v.id, copy);
  }
  if (newCopies.size !== versions.length) throw new CryptoError('inconsistent_key_records');
  const statements: SqlStatement[] = [
    {
      sql: 'UPDATE content_key_hierarchy SET recovery_kcv = ?, recovery_generation = ? WHERE user_id = ? AND recovery_generation = ? AND recovery_kcv = ?',
      params: [newKcv, generation, ctx.userId, hierarchy.recovery_generation, hierarchy.recovery_kcv],
    },
    ...versions.map((v) => ({
      sql: 'UPDATE content_key_versions SET recovery_copy = ?, recovery_generation = ? WHERE id = ? AND user_id = ? AND recovery_generation = ?',
      params: [newCopies.get(v.id)!, generation, v.id, ctx.userId, hierarchy.recovery_generation],
    })),
  ];
  const { event, metadata } = describe(generation);
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const audit = await link.insert(
      { userId: ctx.userId, event, entityType: 'encryption_keys', entityId: ctx.userId, metadata },
      ctx.now,
      { condition: { sql: 'EXISTS (SELECT 1 FROM content_key_hierarchy WHERE user_id = ? AND recovery_kcv = ? AND recovery_generation = ?)', params: [ctx.userId, newKcv, generation] } },
    );
    return { statements: [...statements, audit.statement], result: audit.id };
  }).catch(refused);
  if (!(await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId]))) throw new CryptoError('key_conflict');
}

/** After a replacement: the new recovery key must verify everything on its own, and the server path must still load. */
async function confirmNewRecoveryGeneration(ctx: KeyStoreContext, newRecoveryKey: Uint8Array): Promise<{ versions: number; generation: number }> {
  const after = await unwrapAllWithRecoveryKey(ctx, newRecoveryKey);
  wipe(after.raws.values());
  await loadKeyHierarchy(ctx);
  return { versions: after.versions.length, generation: after.hierarchy.recovery_generation };
}
