// F10.11: encrypted backups (docs/ENCRYPTION.md section 11; RUNBOOKS 8d). Linux only; the server STOPPED and the
// maintenance lock held by the caller (decision D2: no online backup). Synthetic data only until decision 2.
//
//   key-setup  every BACKUP_KEYS version gets a recovery copy wrapped under the offline recovery key (typed by the owner,
//              checked against the database's recovery-key check value). A backup refuses a key without one.
//   create     1. the live primary database and the live journal are opened READ-ONLY (nothing in them changes)
//              2. both must verify: integrity, audit chain; journal chain and startup gate
//              3. primary snapshot first (VACUUM INTO: consistent, includes uncheckpointed WAL data, one file), then the
//                 journal (so the journal is never behind the primary)
//              4. each snapshot is re-verified, encrypted in authenticated chunks, its plaintext copy removed
//              5. manifest (canonical, HMAC), the set renamed into place, COMPLETE written last; inventory appended
//              The primary set goes to BACKUP_DIR, the journal set to JOURNAL_BACKUP_DIR: never together (section 12).
//   verify     end to end: COMPLETE, manifest MAC, every chunk, every hash, then the decrypted copy's integrity and
//              audit chain (primary) or journal chain (journal), in a scratch directory removed afterwards.
// Nothing is ever deleted automatically (decision D4): only unfinished staging directories are cleared on the next run.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAuditChain, withAuditChain } from '../auth/audit';
import { SqliteDatabase } from '../db/sqlite';
import type { AppConfig } from '../env';
import { DeletionJournal, type JournalEntry } from '../journal/deletion-journal';
import { fsyncDir } from '../journal/locks';
import { JOURNAL_MIGRATIONS_DIR } from '../journal/node-journal';
import { gateCheck } from '../journal/rebuild-blocks';
import { BackupError, backupKeyCheck, canonicalJson, checkManifestMac, decryptFile, deriveBackupKeys, encryptFile, manifestMac, rawFromSecret, sha256File, unwrapBackupKeyWithRecoveryKey, wrapBackupKeyWithRecoveryKey, type BackupKeys } from './backup-format';
import { databaseCommitmentEvidence, journalCommitmentEvidence, type DatabaseCommitmentEvidence, type JournalCommitmentEvidence } from './commitment';
import { verifyBackfill } from './encrypted-storage';
import { loadKeyHierarchy, verifyWithRecoveryKey } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
export type BackupKind = 'primary' | 'journal';

export interface BackupEnv {
  config: Pick<AppConfig, 'databasePath' | 'auditKeys' | 'contentWrapKeys' | 'deletionJournal' | 'backup' | 'storageDir'>;
  now: () => Date;
  platform?: NodeJS.Platform;
  /** Test hook at named points; throwing simulates a crash. */
  hook?: (point: string) => void;
}

export const requireLinux = (platform: NodeJS.Platform = process.platform) => {
  if (platform !== 'linux') throw new BackupError('unsupported_platform');
};
const dirOf = (env: BackupEnv, kind: BackupKind) => {
  const d = kind === 'primary' ? env.config.backup.dir : env.config.backup.journalDir;
  if (!d) throw new BackupError(kind === 'primary' ? 'backup_dir_not_configured' : 'journal_backup_dir_not_configured');
  return d;
};

function writeSynced(path: string, content: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDir(dirname(path));
}
function replaceSynced(path: string, content: string): void {
  const tmp = `${path}.writing-${crypto.randomUUID()}`;
  writeSynced(tmp, content);
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

// ---- backup keys and their recovery copies -------------------------------------------------------------------------

export interface KeyCopy {
  kcv: string;
  recoveryCopy: string;
  createdAt: string;
}
const KEY_FILE = 'backup-keys.json';
export function readKeyCopies(dir: string): Record<string, KeyCopy> {
  const p = join(dir, KEY_FILE);
  if (!existsSync(p)) return {};
  return (JSON.parse(readFileSync(p, 'utf8')) as { versions: Record<string, KeyCopy> }).versions ?? {};
}

/** Recovery copies for every configured BACKUP_KEYS version that lacks one (both backup directories). Audited. */
export async function setupBackupKeys(env: BackupEnv, recoveryKey: Uint8Array): Promise<{ created: string[] }> {
  requireLinux(env.platform);
  const keys = env.config.backup.keys;
  if (keys.length === 0) throw new BackupError('backup_keys_not_configured');
  const primary = SqliteDatabase.open(env.config.databasePath);
  try {
    const owner = await primary.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
    if (!owner) throw new BackupError('no_owner');
    // The recovery key must be THE recovery key of this EVIE (its check value and every key version's recovery copy).
    try {
      await verifyWithRecoveryKey({ db: primary, auditKeys: env.config.auditKeys, userId: owner.user_id, now: env.now(), wrapKeys: await loadServerWrappingKeys(env.config.contentWrapKeys) }, recoveryKey);
    } catch {
      throw new BackupError('recovery_key_wrong');
    }
    const created: string[] = [];
    for (const kind of ['primary', 'journal'] as const) {
      const dir = dirOf(env, kind);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const copies = readKeyCopies(dir);
      for (const k of keys) {
        if (copies[k.id]) continue;
        const raw = rawFromSecret(k.secret);
        copies[k.id] = { kcv: await backupKeyCheck(raw, k.id), recoveryCopy: await wrapBackupKeyWithRecoveryKey(raw, k.id, recoveryKey), createdAt: env.now().toISOString() };
        if (kind === 'primary') created.push(k.id);
      }
      replaceSynced(join(dir, KEY_FILE), JSON.stringify({ format: 'evie-backup-keys', note: 'Backup keys wrapped under the offline recovery key, with key-check values. No key material in the clear.', versions: copies }, null, 2));
    }
    if (created.length) {
      await withAuditChain(primary, env.config.auditKeys, async (link) => ({
        statements: [(await link.insert({ userId: owner.user_id, event: 'backup.key_recovery_copies_created', entityType: 'backup', metadata: { versions: created } }, env.now())).statement],
        result: undefined,
      }));
    }
    return { created };
  } finally {
    await primary.close();
  }
}

/** The backup's key: the configured version (matching its check value), or, with the recovery key, its recovery copy. */
export async function keysForManifest(env: BackupEnv, manifest: Record<string, any>, recoveryKey?: Uint8Array): Promise<BackupKeys> {
  const version = String(manifest['backupKey']?.version ?? '');
  const kcv = String(manifest['backupKey']?.kcv ?? '');
  const configured = env.config.backup.keys.find((k) => k.id === version);
  if (configured) {
    const raw = rawFromSecret(configured.secret);
    if ((await backupKeyCheck(raw, version)) === kcv) return deriveBackupKeys(version, raw);
  }
  if (recoveryKey) return deriveBackupKeys(version, await unwrapBackupKeyWithRecoveryKey(String(manifest['backupKey']?.recoveryCopy ?? ''), version, recoveryKey, kcv));
  throw new BackupError('backup_key_missing', { version });
}

// ---- facts about a database (no content) ---------------------------------------------------------------------------

export function migrationHashes(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort().map((f) => [f, createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')]));
}

async function primaryFacts(db: SqliteDatabase, migrationsDir: string) {
  const applied = (await db.all<{ name: string }>('SELECT name FROM _migrations ORDER BY name')).map((r) => r.name);
  const hashes = migrationHashes(migrationsDir);
  const schema = (await db.all<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")).map((r) => r.sql ?? '').join('\n');
  const tables = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);
  const rows: Record<string, number> = {};
  for (const t of tables) rows[t] = (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`))!.n;
  const owner = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1').catch(() => null);
  const state = await db.first<{ state: string; dk_version: string | null }>('SELECT state, dk_version FROM encryption_state WHERE id = 1').catch(() => null);
  const keyVersions = await db.all<{ purpose: string; version: string; kcv: string }>('SELECT purpose, version, kcv FROM content_key_versions ORDER BY purpose, seq').catch(() => []);
  const wrappers = (await db.all<{ w: string }>('SELECT DISTINCT wrapper_id AS w FROM content_key_server_copies WHERE retired_at IS NULL ORDER BY w').catch(() => [])).map((r) => r.w);
  const generation = await db.first<{ g: number }>('SELECT recovery_generation AS g FROM content_key_hierarchy').catch(() => null);
  const head = await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1').catch(() => null);
  const auditVersions = (await db.all<{ v: string }>('SELECT DISTINCT key_version AS v FROM audit_logs WHERE key_version IS NOT NULL ORDER BY v')).map((r) => r.v);
  const commitment = await databaseCommitmentEvidence(db);
  return {
    // F10.12 Stage C preparation part 2: the database's commitment evidence (identity and generation; ids, positions and
    // macs only). A restore checks it against the decrypted copy, the journal and every other backup's manifest.
    commitment: primaryCommitmentFacts(commitment),
    ownerId: owner?.user_id ?? null,
    schema: { migrations: applied.map((name) => ({ name, sha256: hashes[name] ?? null })), schemaSha256: createHash('sha256').update(schema).digest('hex') },
    encryption: { state: state?.state ?? null, dkVersion: state?.dk_version ?? null, keyVersions, wrappers, recoveryGeneration: generation?.g ?? null },
    audit: { headSeq: head?.seq ?? null, headMac: head?.mac ?? null, keyVersions: auditVersions },
    rows,
  };
}

async function journalFacts(db: SqliteDatabase) {
  const head = await db.first<{ seq: number; mac: string; key_version: string }>('SELECT seq, mac, key_version FROM deletion_journal_head WHERE id = 1');
  const versions = (await db.all<{ v: string }>('SELECT DISTINCT key_version AS v FROM deletion_journal ORDER BY v')).map((r) => r.v);
  const applied = (await db.all<{ name: string }>('SELECT name FROM _migrations ORDER BY name')).map((r) => r.name);
  const entries = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM deletion_journal'))!.n;
  const newest = await db.first<{ t: string | null }>('SELECT MAX(deleted_at) AS t FROM deletion_journal');
  const markers = journalCommitmentEvidence(await db.all<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq'));
  return {
    commitment: journalCommitmentFacts(markers),
    head: head ? { seq: head.seq, mac: head.mac, keyVersion: head.key_version } : null, keyVersions: versions, migrations: applied, entries, newestEntryAt: newest?.t ?? null };
}

/** F10.12: what a primary manifest records of the commitment (compared exactly by restore and verify). */
export const primaryCommitmentFacts = (d: DatabaseCommitmentEvidence) => ({
  committed: d.committed,
  generation: d.records.length,
  commitmentId: d.commitmentId,
  invalid: d.invalid,
  records: d.records.map((r) => ({ generation: r.generation, event: r.event, journalSeq: r.journalSeq, journalMac: r.journalMac })),
});
/** F10.12: what a journal manifest records of the commitment markers. */
export const journalCommitmentFacts = (j: JournalCommitmentEvidence) => ({
  generation: j.markers.length,
  commitmentId: j.markers[0]?.commitmentId ?? null,
  invalid: j.invalid,
  markers: j.markers.map((m) => ({ generation: m.generation, seq: m.seq, mac: m.mac })),
});

// ---- create --------------------------------------------------------------------------------------------------------

export const newBackupId = (now: Date) => `${now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomUUID().slice(0, 8)}`;

/** Clears unfinished staging directories (never a completed or even an un-COMPLETE'd set). Returns how many. */
function clearStaging(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (f.startsWith('.staging-')) {
      rmSync(join(dir, f), { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

async function currentKey(env: BackupEnv, dir: string): Promise<{ keys: BackupKeys; copy: KeyCopy }> {
  const k = env.config.backup.keys[0];
  if (!k) throw new BackupError('backup_keys_not_configured');
  const copy = readKeyCopies(dir)[k.id];
  if (!copy) throw new BackupError('backup_key_recovery_copy_missing', { version: k.id });
  const raw = rawFromSecret(k.secret);
  if ((await backupKeyCheck(raw, k.id)) !== copy.kcv) throw new BackupError('backup_key_check_failed', { version: k.id });
  return { keys: await deriveBackupKeys(k.id, raw), copy };
}

interface SetResult {
  id: string;
  dir: string;
  plaintextSha256: string;
}

async function writeSet(env: BackupEnv, kind: BackupKind, id: string, snapshot: (dest: string) => Promise<Record<string, unknown>>): Promise<SetResult> {
  const dir = dirOf(env, kind);
  const { keys, copy } = await currentKey(env, dir);
  const staging = join(dir, `.staging-${id}`);
  mkdirSync(staging, { mode: 0o700 });
  const file = kind === 'primary' ? 'primary.db' : 'deletion-journal.db';
  const plain = join(staging, file);
  const facts = await snapshot(plain);
  env.hook?.(`${kind}_after_snapshot`);
  const enc = await encryptFile(plain, join(staging, `${file}.enc`), keys, id, file);
  rmSync(plain); // the plaintext snapshot never stays on disk past this point
  fsyncDir(staging);
  env.hook?.(`${kind}_after_encrypt`);
  const manifest: Record<string, unknown> = {
    format: 'evie-backup',
    formatVersion: 1,
    kind,
    backupId: id,
    createdAt: env.now().toISOString(),
    backupKey: { version: keys.version, kcv: copy.kcv, recoveryCopy: copy.recoveryCopy },
    files: [{ name: `${file}.enc`, plaintextSha256: enc.plaintextSha256, encryptedSha256: sha256File(join(staging, `${file}.enc`)), size: enc.size, chunks: enc.chunks }],
    ...facts,
  };
  manifest['mac'] = await manifestMac(keys, manifest);
  writeSynced(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
  env.hook?.(`${kind}_after_manifest`);
  const final = join(dir, id);
  renameSync(staging, final);
  fsyncDir(dir);
  env.hook?.(`${kind}_after_rename`);
  writeSynced(join(final, 'COMPLETE'), sha256File(join(final, 'manifest.json')));
  appendFileSync(join(dir, 'inventory.jsonl'), `${canonicalJson({ id, kind, createdAt: manifest['createdAt'], backupKeyVersion: keys.version, manifestSha256: sha256File(join(final, 'manifest.json')) })}\n`, { mode: 0o600 });
  env.hook?.(`${kind}_after_complete`);
  return { id, dir: final, plaintextSha256: enc.plaintextSha256 };
}

export interface CreateResult {
  primary: SetResult;
  journal: SetResult;
  clearedStaging: number;
}

/** Creates a primary set and a journal set (server stopped; the caller holds the maintenance lock). */
export async function createBackup(env: BackupEnv): Promise<CreateResult> {
  requireLinux(env.platform);
  const jpath = env.config.deletionJournal.path;
  if (!jpath || jpath === ':memory:' || !existsSync(jpath)) throw new BackupError('deletion_journal_unavailable');
  if (!existsSync(env.config.databasePath)) throw new BackupError('no_database');
  const primaryDir = dirOf(env, 'primary');
  const journalDir = dirOf(env, 'journal');
  for (const d of [primaryDir, journalDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const clearedStaging = clearStaging(primaryDir) + clearStaging(journalDir);
  if (existsSync(env.config.storageDir) && readdirSync(env.config.storageDir).length > 0) throw new BackupError('storage_dir_not_empty'); // unclassified files: never silently left out
  // Both keys first (nothing is written if either is missing).
  await currentKey(env, primaryDir);
  await currentKey(env, journalDir);
  const live = SqliteDatabase.openReadOnly(env.config.databasePath);
  const liveJournalDb = SqliteDatabase.openReadOnly(jpath);
  try {
    if ((await live.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') throw new BackupError('database_integrity_failed');
    if ((await verifyAuditChain(live, env.config.auditKeys)).status !== 'verified') throw new BackupError('audit_unverified');
    const liveJournal = new DeletionJournal(liveJournalDb, env.config.deletionJournal.keys);
    const gate = await gateCheck(liveJournal, live, env.config.auditKeys);
    if (gate.code) throw new BackupError(`deletion_journal_${gate.code}`);
    const id = newBackupId(env.now());
    const primary = await writeSet(env, 'primary', id, async (dest) => {
      await live.run(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      const copy = SqliteDatabase.openReadOnly(dest);
      try {
        if ((await copy.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') throw new BackupError('snapshot_integrity_failed');
        if ((await verifyAuditChain(copy, env.config.auditKeys)).status !== 'verified') throw new BackupError('snapshot_audit_unverified');
        return { ...(await primaryFacts(copy, MIGRATIONS_DIR)), storageDirEmpty: true };
      } finally {
        await copy.close();
      }
    });
    const journal = await writeSet(env, 'journal', id, async (dest) => {
      await liveJournalDb.run(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      const copy = SqliteDatabase.openReadOnly(dest);
      try {
        if ((await new DeletionJournal(copy, env.config.deletionJournal.keys).verify()).status !== 'verified') throw new BackupError('snapshot_journal_unverified');
        return { primaryBackupId: id, journal: await journalFacts(copy) };
      } finally {
        await copy.close();
      }
    });
    return { primary, journal, clearedStaging };
  } finally {
    await live.close();
    await liveJournalDb.close();
  }
}

// ---- read and verify -----------------------------------------------------------------------------------------------

export interface BackupSet {
  kind: BackupKind;
  id: string;
  dir: string;
  manifest: Record<string, any>;
}

/** Reads a set: COMPLETE present and matching the manifest file. (The MAC is checked with the key, in openSet.) */
export function readSet(env: BackupEnv, kind: BackupKind, id: string): BackupSet {
  if (!/^[0-9TZ]{16}-[0-9a-f]{8}$/.test(id)) throw new BackupError('invalid_backup_id');
  const dir = join(dirOf(env, kind), id);
  if (!existsSync(dir)) throw new BackupError('backup_not_found');
  if (!existsSync(join(dir, 'COMPLETE'))) throw new BackupError('backup_incomplete');
  if (readFileSync(join(dir, 'COMPLETE'), 'utf8').trim() !== sha256File(join(dir, 'manifest.json'))) throw new BackupError('manifest_tampered');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, any>;
  if (manifest['format'] !== 'evie-backup' || manifest['formatVersion'] !== 1 || manifest['kind'] !== kind || manifest['backupId'] !== id) throw new BackupError('manifest_tampered');
  return { kind, id, dir, manifest };
}

/**
 * Authenticates a set end to end and decrypts its database into `dest` (created exclusively). Refuses a wrong key, a
 * tampered manifest, any tampered, reordered, truncated or swapped chunk, and any hash mismatch.
 */
export async function openSet(env: BackupEnv, set: BackupSet, dest: string | null, recoveryKey?: Uint8Array): Promise<{ keys: BackupKeys }> {
  const keys = await keysForManifest(env, set.manifest, recoveryKey);
  await checkManifestMac(keys, set.manifest);
  const files = set.manifest['files'] as { name: string; plaintextSha256: string; encryptedSha256: string }[];
  if (!Array.isArray(files) || files.length !== 1) throw new BackupError('manifest_tampered');
  const f = files[0]!;
  const path = join(set.dir, f.name);
  if (basename(f.name) !== f.name || !existsSync(path)) throw new BackupError('backup_file_missing');
  if (sha256File(path) !== f.encryptedSha256) throw new BackupError('backup_tampered', { file: f.name });
  const out = await decryptFile(path, dest, keys, set.id, f.name.replace(/\.enc$/, ''));
  if (out.plaintextSha256 !== f.plaintextSha256) throw new BackupError('backup_tampered', { file: f.name });
  return { keys };
}

export interface VerifyReport {
  id: string;
  kind: BackupKind;
  createdAt: string;
  database: 'ok';
  chain: string;
  rows: number;
  /** F10.12: the commitment generation the set holds (0: never committed). */
  commitmentGeneration: number;
}

/** What a manifest from before F10.12 Stage C preparation part 2 is taken to record: no commitment. */
export const NO_PRIMARY_COMMITMENT = { committed: false, generation: 0, commitmentId: null, invalid: false, records: [] };
export const NO_JOURNAL_COMMITMENT = { generation: 0, commitmentId: null, invalid: false, markers: [] };
export const sameFacts = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/**
 * F10.12: a committed copy's encrypted records verify without plaintext (purged values from their copies, keyed hashes
 * and derived search text from the decrypted values). Read only. The content keys load under a configured wrapping
 * key (the recovery key cannot recover them into a read-only copy: restore does that on its staging copy).
 */
async function verifyCommittedRecords(env: BackupEnv, db: SqliteDatabase): Promise<void> {
  const owner = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
  if (!owner) throw new BackupError('no_owner');
  let keys;
  try {
    keys = await loadKeyHierarchy({ db, userId: owner.user_id, wrapKeys: await loadServerWrappingKeys(env.config.contentWrapKeys) });
  } catch {
    throw new BackupError('content_keys_unavailable');
  }
  const v = await verifyBackfill({ db, auditKeys: env.config.auditKeys, userId: owner.user_id, now: env.now() }, keys, { promote: false });
  if (!v.ok) throw new BackupError('encrypted_records_unverified');
}

/** Full verification of one set, without installing anything. */
export async function verifyBackup(env: BackupEnv, kind: BackupKind, id: string, recoveryKey?: Uint8Array): Promise<VerifyReport> {
  requireLinux(env.platform);
  const set = readSet(env, kind, id);
  const scratch = join(dirOf(env, kind), `.verify-${crypto.randomUUID()}`);
  mkdirSync(scratch, { mode: 0o700 });
  try {
    const dest = join(scratch, 'copy.db');
    await openSet(env, set, dest, recoveryKey);
    const db = SqliteDatabase.openReadOnly(dest);
    try {
      if ((await db.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') throw new BackupError('backup_integrity_failed');
      if (kind === 'primary') {
        const audit = await verifyAuditChain(db, env.config.auditKeys);
        if (audit.status !== 'verified') throw new BackupError('backup_audit_unverified', { status: audit.status });
        const head = await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1');
        if (head?.seq !== set.manifest['audit']?.headSeq || head?.mac !== set.manifest['audit']?.headMac) throw new BackupError('manifest_mismatch');
        // F10.12: the copy's commitment evidence is exactly what the manifest records (a manifest from before Part 2
        // records none, and then the copy must hold none); a committed copy's records verify WITHOUT plaintext.
        const commitment = primaryCommitmentFacts(await databaseCommitmentEvidence(db));
        if (commitment.invalid || !sameFacts(commitment, set.manifest['commitment'] ?? NO_PRIMARY_COMMITMENT)) throw new BackupError('manifest_mismatch', { part: 'commitment' });
        if (commitment.committed) await verifyCommittedRecords(env, db);
        const rows = Object.values(set.manifest['rows'] as Record<string, number>).reduce((a, b) => a + b, 0);
        return { id, kind, createdAt: set.manifest['createdAt'], database: 'ok', chain: 'verified', rows, commitmentGeneration: commitment.generation };
      }
      const v = await new DeletionJournal(db, env.config.deletionJournal.keys).verify();
      if (v.status !== 'verified') throw new BackupError('backup_journal_unverified', { code: v.failures[0]?.code });
      const markers = journalCommitmentFacts(journalCommitmentEvidence(await db.all<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq')));
      if (markers.invalid || !sameFacts(markers, set.manifest['journal']?.['commitment'] ?? NO_JOURNAL_COMMITMENT)) throw new BackupError('manifest_mismatch', { part: 'commitment' });
      return { id, kind, createdAt: set.manifest['createdAt'], database: 'ok', chain: 'verified', rows: v.entries, commitmentGeneration: markers.generation };
    } finally {
      await db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every set in a directory: id, kind, time, and whether it is complete (no content). */
export function listBackups(env: BackupEnv, kind: BackupKind): { id: string; complete: boolean; createdAt: string | null }[] {
  const dir = dirOf(env, kind);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^[0-9TZ]{16}-[0-9a-f]{8}$/.test(d.name))
    .map((d) => {
      const complete = existsSync(join(dir, d.name, 'COMPLETE'));
      let createdAt: string | null = null;
      try {
        createdAt = (JSON.parse(readFileSync(join(dir, d.name, 'manifest.json'), 'utf8')) as { createdAt?: string }).createdAt ?? null;
      } catch {
        createdAt = null;
      }
      return { id: d.name, complete, createdAt };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export { JOURNAL_MIGRATIONS_DIR };
