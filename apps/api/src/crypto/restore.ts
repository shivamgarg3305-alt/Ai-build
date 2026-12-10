// F10.11: restoring a backup (docs/ENCRYPTION.md section 14; RUNBOOKS 8d). Linux only; the server STOPPED and the
// maintenance lock held by the caller. Everything happens on a STAGING copy next to the live database; installation
// (renames only) is the last step. Any failed check refuses with the live database untouched.
//
//   1  the backup authenticates end to end (COMPLETE, manifest MAC, every chunk, hashes, integrity)
//   2  its schema is known to this code (every applied migration exists here with the same text); newer is refused
//   3  staging: decrypted, migrated in order; its audit chain verifies and matches the manifest
//   4  content keys load under a configured wrapping key, or are recovered with the offline recovery key (into the
//      staging copy, under the configured wrapping key)
//   5  the live database and its side files are COPIED as evidence (never opened), with hashes
//   6  the live audit chain (checked on a copy): verified -> the audit source for replay; failed -> only with typed
//      approval and re-verified evidence hashes (decision D3), recorded as an audit-failure recovery; missing -> the
//      restored chain is the audit source
//   7  the deletion journal: the live journal (checked on a copy), or a journal backup when it is lost (a journal
//      backup older than the database backup needs a typed acceptance of the gap); every rebuild block must be proven
//      by the audit source, otherwise the restore is refused (D3: missing deletion evidence is never bypassed)
//   8  deletions replayed onto staging (every deletion after the backup's time, every intent, every audited rebuilt one)
//   9  encryption: in 'verified' every copy and keyed hash authenticates; in 'backfilling' none is corrupt or stale
//   10 invalidation (D5), in one audited batch with `database.restored`: every session deleted, every trusted device
//      revoked, every recovery-code batch superseded, every non-final action cancelled (executing ones failed and
//      marked for reconciliation: their outcome is unknown); every family session deleted and every family member's
//      password and setup code cleared (the owner issues new setup codes)
//   11 owner isolation, foreign keys, integrity, sign-in lookup; the chain verifies again
//   12 installation: live side files then the live database renamed aside (kept), staging renamed into place, the
//      directory synced after each rename; a lost journal is installed from its backup the same way
// `recoverRestore` finishes or abandons an interrupted installation, deciding from the files alone.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { verifyAuditChain, withAuditChain } from '../auth/audit';
import { findUserByEmail } from '../auth/users';
import { migrateSqlite } from '../db/migrate-node';
import { SqliteDatabase } from '../db/sqlite';
import { attachDeletionJournal, DeletionJournal } from '../journal/deletion-journal';
import { fsyncDir } from '../journal/locks';
import { JOURNAL_MIGRATIONS_DIR } from '../journal/node-journal';
import { gateCheck, rebuildAudits, validateJournalBlocks } from '../journal/rebuild-blocks';
import { replayDeletions } from '../journal/replay';
import { BackupError, sha256File } from './backup-format';
import { keysForManifest, listBackups, MIGRATIONS_DIR, migrationHashes, NO_PRIMARY_COMMITMENT, openSet, primaryCommitmentFacts, readSet, requireLinux, sameFacts, type BackupEnv } from './backup';
import { checkManifestMac } from './backup-format';
import { assessCommitment, databaseCommitmentEvidence, journalCommitmentEvidence } from './commitment';
import { attachContentKeys } from './dual-write';
import { readerFor } from './encrypted-read';
import { catchUpKeyedHashes, encryptionState, verifyBackfill } from './encrypted-storage';
import { keyHierarchyStatus, loadKeyHierarchy, recoverWithRecoveryKey } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';

export interface RestoreOptions {
  backupId: string;
  /** Required when the live journal is lost or fails; optional otherwise. */
  journalBackupId?: string;
  /** Typed by the owner: restore although the live audit chain fails (the failing database is kept as evidence). */
  auditFailureApproved?: boolean;
  /** Typed by the owner: accept a journal backup older than the database backup. */
  journalGapApproved?: boolean;
  /** The offline recovery key: for a lost backup key or lost wrapping key. */
  recoveryKey?: Uint8Array;
}

export interface RestoreReport {
  restoreId: string;
  backupId: string;
  mode: 'normal' | 'live_database_missing' | 'audit_failure_recovery';
  journalSource: 'live' | 'backup';
  migrationsApplied: number;
  replay: { selected: number; applied: number; alreadyApplied: number; notPresent: number };
  encryption: string;
  invalidated: { sessions: number; devices: number; recoveryBatches: number; actionsCancelled: number; actionsFailed: number; familySessions: number; familyAccessReset: number };
  keysRecoveredWithRecoveryKey: boolean;
  gate: string | null;
}

const SIDES = ['-wal', '-shm'] as const;
export const stagingPathFor = (dbPath: string, rid: string) => `${dbPath}.restore-${rid}.tmp`;
const asidePathFor = (path: string, rid: string) => `${path}.pre-restore-${rid}`;
const evidenceDirFor = (env: BackupEnv, rid: string) => join(env.config.backup.dir!, 'restore-evidence', rid);

/** Byte copies of a live database set (never opened), with hashes. */
function preserve(path: string, dest: string): { files: { name: string; sha256: string }[] } {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const files: { name: string; sha256: string }[] = [];
  for (const s of ['', ...SIDES]) {
    if (!existsSync(`${path}${s}`)) continue;
    const name = `original${s ? `.db${s}` : '.db'}`;
    copyFileSync(`${path}${s}`, join(dest, name), 1 /* COPYFILE_EXCL */);
    files.push({ name, sha256: sha256File(join(dest, name)) });
  }
  fsyncDir(dest);
  return { files };
}

/** A scratch copy of a set of files (the evidence copies, or a live journal), opened for checking only. */
function scratchCopy(srcBase: string, scratch: string, name: string, sides: readonly string[] = SIDES): string | null {
  if (!existsSync(srcBase)) return null;
  for (const s of ['', ...sides]) if (existsSync(`${srcBase}${s}`)) copyFileSync(`${srcBase}${s}`, join(scratch, `${name}${s}`));
  return join(scratch, name);
}

const nonFinal = ['proposed', 'prepared', 'awaiting_approval', 'approved'];

export async function restoreBackup(env: BackupEnv, options: RestoreOptions): Promise<RestoreReport> {
  requireLinux(env.platform);
  const dbPath = env.config.databasePath;
  const jpath = env.config.deletionJournal.path;
  if (!jpath || jpath === ':memory:') throw new BackupError('deletion_journal_not_configured');
  if (!env.config.backup.dir) throw new BackupError('backup_dir_not_configured');
  const rid = crypto.randomUUID();
  const set = readSet(env, 'primary', options.backupId);
  const staging = stagingPathFor(dbPath, rid);
  const scratch = join(env.config.backup.dir, `.restore-scratch-${rid}`);
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const open: SqliteDatabase[] = [];
  const track = (db: SqliteDatabase) => (open.push(db), db);
  let report: RestoreReport | null = null;
  let installJournalFrom: string | null = null;
  try {
    // 1. authenticate and decrypt into staging (next to the live database: same filesystem for the final rename)
    await openSet(env, set, staging, options.recoveryKey);
    env.hook?.('after_decrypt');
    // 2. schema: every applied migration must be known to this code, with the same text
    const known = migrationHashes(MIGRATIONS_DIR);
    for (const m of set.manifest['schema']?.migrations ?? []) if (known[m.name] === undefined || known[m.name] !== m.sha256) throw new BackupError('backup_schema_unknown', { migration: m.name });
    // 3. staging: integrity, chain (matches the manifest), then the code's migrations in order
    const st = track(SqliteDatabase.open(staging, { rollbackJournal: true }));
    attachContentKeys(st, env.config.contentWrapKeys);
    if ((await st.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') throw new BackupError('backup_integrity_failed');
    const audit0 = await verifyAuditChain(st, env.config.auditKeys);
    if (audit0.status !== 'verified') throw new BackupError('backup_audit_unverified', { status: audit0.status });
    const head0 = await st.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1');
    if (head0?.seq !== set.manifest['audit']?.headSeq || head0?.mac !== set.manifest['audit']?.headMac) throw new BackupError('manifest_mismatch');
    // F10.12 Stage B: a backup from before a table-rebuild migration is migrated forward on the guarded path (this is a
    // staging copy, under the maintenance lock, from a verified backup); the rebuild verifies itself before COMMIT.
    const migrated = migrateSqlite(st, MIGRATIONS_DIR, { rebuild: { authorised: 'staging', ...(env.hook ? { hook: (p: string) => env.hook!(`migrate_${p}`) } : {}) } });
    const owner = await st.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
    if (!owner) throw new BackupError('no_owner');
    const ownerId = owner.user_id;
    // 4. content keys
    const wrapKeys = await loadServerWrappingKeys(env.config.contentWrapKeys).catch(() => []);
    let recovered = false;
    let status = await keyHierarchyStatus({ db: st, userId: ownerId, wrapKeys });
    if (status.initialised && !status.healthy) {
      if (!options.recoveryKey || wrapKeys.length === 0) throw new BackupError('content_keys_unavailable', { problem: status.problem });
      try {
        await recoverWithRecoveryKey({ db: st, auditKeys: env.config.auditKeys, userId: ownerId, now: env.now(), wrapKeys }, options.recoveryKey);
      } catch {
        throw new BackupError('recovery_key_wrong');
      }
      status = await keyHierarchyStatus({ db: st, userId: ownerId, wrapKeys });
      if (!status.healthy) throw new BackupError('content_keys_unavailable', { problem: status.problem });
      recovered = true;
    }
    env.hook?.('after_keys');
    // 5. preserve the live database (byte copies, never opened)
    const evidence = evidenceDirFor(env, rid);
    const preserved = preserve(dbPath, evidence);
    env.hook?.('after_preserve');
    // 6. the live audit chain, checked on a copy of the evidence
    let mode: RestoreReport['mode'] = 'normal';
    let auditSource: SqliteDatabase = st;
    let liveDb: SqliteDatabase | null = null;
    const liveCopy = scratchCopy(join(evidence, 'original.db'), scratch, 'live.db', ['-wal', '-shm'].map((s) => s));
    if (preserved.files.length === 0 || !liveCopy) mode = 'live_database_missing';
    else {
      // The evidence sides are named original.db-wal / -shm: copy them under the live copy's name.
      for (const s of SIDES) if (existsSync(join(evidence, `original.db${s}`))) copyFileSync(join(evidence, `original.db${s}`), `${liveCopy}${s}`);
      const live = track(SqliteDatabase.open(liveCopy));
      liveDb = live;
      const audit = await verifyAuditChain(live, env.config.auditKeys).catch(() => null);
      if (audit?.status === 'verified') auditSource = live;
      else {
        if (!options.auditFailureApproved) throw new BackupError('audit_failure_requires_approval');
        for (const f of preserved.files) if (sha256File(join(evidence, f.name)) !== f.sha256) throw new BackupError('evidence_hash_mismatch');
        mode = 'audit_failure_recovery';
      }
    }
    // 7. the deletion journal
    let journal: DeletionJournal | null = null;
    let journalSource: RestoreReport['journalSource'] = 'live';
    const liveJournalCopy = scratchCopy(jpath, scratch, 'journal.db');
    if (liveJournalCopy) {
      const j = new DeletionJournal(track(SqliteDatabase.open(liveJournalCopy)), env.config.deletionJournal.keys);
      if ((await j.verify()).status === 'verified') journal = j;
    }
    if (!journal) {
      if (!options.journalBackupId) throw new BackupError(liveJournalCopy ? 'live_journal_unverified' : 'live_journal_missing');
      if (liveJournalCopy) throw new BackupError('live_journal_unverified'); // a failing journal is investigated, never replaced by a restore
      const jset = readSet(env, 'journal', options.journalBackupId);
      const jdest = join(scratch, 'journal-backup.db');
      await openSet(env, jset, jdest, options.recoveryKey);
      if (Date.parse(jset.manifest['createdAt']) < Date.parse(set.manifest['createdAt']) && !options.journalGapApproved) throw new BackupError('journal_backup_older_than_database_backup');
      const j = new DeletionJournal(track(SqliteDatabase.open(jdest, { rollbackJournal: true })), env.config.deletionJournal.keys);
      migrateSqlite(j.db as SqliteDatabase, JOURNAL_MIGRATIONS_DIR);
      if ((await j.verify()).status !== 'verified') throw new BackupError('journal_backup_unverified');
      journal = j;
      journalSource = 'backup';
      installJournalFrom = jdest;
    }
    const blocks = await validateJournalBlocks(await journal.entries(), await rebuildAudits(auditSource));
    if (!blocks.ok) throw new BackupError('deletion_evidence_unprovable', { code: blocks.code });
    // 7b. F10.12 Stage C preparation part 2: commitment. Never restore a database older than the commitment the
    // evidence establishes (live database, journal, every backup manifest), and never pair it with a journal that does
    // not establish exactly its own commitment state.
    await checkRestoreCommitment(env, { staging: st, manifest: set.manifest, liveDb, liveAuthenticated: mode === 'normal', journalEntries: await journal.entries(), recoveryKey: options.recoveryKey });
    // (A committed staging copy needs its journal for any write through the application's sealer during replay.)
    attachDeletionJournal(st, journal);
    env.hook?.('after_journal');
    // 8. replay
    const replay = await replayDeletions({ db: st, auditKeys: env.config.auditKeys, ownerId, auditSource }, journal, new Date(set.manifest['createdAt']));
    if (replay.status !== 'completed') throw new BackupError('replay_failed', { seq: replay.failure?.seq, code: replay.failure?.code });
    env.hook?.('after_replay');
    // 9. encryption
    const { state } = await encryptionState(st);
    let keyedHashesCaughtUp = 0;
    if (state !== 'plaintext') {
      const keys = await loadKeyHierarchy({ db: st, userId: ownerId, wrapKeys });
      // F10.12: a backup from before a keyed hash existed (migrated forward above) gets its missing hashes first.
      keyedHashesCaughtUp = (await catchUpKeyedHashes({ db: st, auditKeys: env.config.auditKeys, userId: ownerId, now: env.now() }, keys)).filled;
      const v = await verifyBackfill({ db: st, auditKeys: env.config.auditKeys, userId: ownerId, now: env.now() }, keys, { promote: false });
      const bad = (xs: { mismatched: string[]; corrupt: string[]; unexpected: string[]; foreignOwner: string[]; missing: string[] }[]) =>
        xs.some((x) => x.mismatched.length + x.corrupt.length + x.unexpected.length + x.foreignOwner.length + (state === 'verified' ? x.missing.length : 0) > 0);
      if (bad(v.fields) || bad(v.hashes) || (state === 'verified' && !v.ok)) throw new BackupError('encrypted_records_unverified');
    }
    // 10. invalidation + the restore record, one audited batch
    const ts = env.now().toISOString();
    const n = async (sql: string) => (await st.first<{ n: number }>(sql))!.n;
    const counts = {
      sessions: await n('SELECT COUNT(*) AS n FROM sessions'),
      devices: await n('SELECT COUNT(*) AS n FROM trusted_devices WHERE revoked_at IS NULL'),
      recoveryBatches: await n('SELECT COUNT(*) AS n FROM recovery_batches WHERE superseded_at IS NULL'),
      actionsCancelled: await n(`SELECT COUNT(*) AS n FROM action_requests WHERE status IN (${nonFinal.map((s) => `'${s}'`).join(', ')})`),
      actionsFailed: await n("SELECT COUNT(*) AS n FROM action_requests WHERE status = 'executing'"),
      // Family legacy: a backup may predate a revocation or a password reset, so no family access survives a restore.
      familySessions: await n('SELECT COUNT(*) AS n FROM family_sessions'),
      familyAccessReset: await n("SELECT COUNT(*) AS n FROM family_members WHERE status = 'active' AND (password_hash IS NOT NULL OR setup_code_hash IS NOT NULL)"),
    };
    await withAuditChain(st, env.config.auditKeys, async (link) => ({
      statements: [
        { sql: 'DELETE FROM sessions' },
        // Family legacy: every family session ends and every active member needs a NEW setup code from the owner
        // (password and any outstanding code cleared). A revocation made after the backup therefore cannot be undone
        // by restoring it: nobody signs in again until the owner decides.
        { sql: 'DELETE FROM family_sessions' },
        { sql: "UPDATE family_members SET password_hash = NULL, setup_code_hash = NULL, setup_expires_at = NULL, updated_at = ? WHERE status = 'active' AND (password_hash IS NOT NULL OR setup_code_hash IS NOT NULL)", params: [ts] },
        { sql: "UPDATE trusted_devices SET revoked_at = ?, revoked_reason = 'recovery' WHERE revoked_at IS NULL", params: [ts] },
        { sql: 'UPDATE recovery_batches SET superseded_at = ? WHERE superseded_at IS NULL', params: [ts] },
        { sql: `UPDATE action_requests SET status = 'cancelled', error_code = 'cancelled_by_restore', revision = revision + 1, updated_at = ? WHERE status IN (${nonFinal.map(() => '?').join(', ')})`, params: [ts, ...nonFinal] },
        { sql: "UPDATE action_executions SET state = 'uncertain', outcome_code = 'restored', updated_at = ? WHERE state = 'started'", params: [ts] },
        { sql: "UPDATE action_requests SET status = 'failed', error_code = 'restore_outcome_unknown', revision = revision + 1, updated_at = ? WHERE status = 'executing'", params: [ts] },
        (await link.insert({
          userId: ownerId,
          event: 'database.restored',
          entityType: 'backup',
          entityId: rid,
          metadata: {
            backupId: set.id, backupCreatedAt: set.manifest['createdAt'], mode, journalSource, migrationsApplied: migrated.applied.length,
            replay: { selected: replay.selected, applied: replay.applied }, keysRecoveredWithRecoveryKey: recovered, invalidated: counts, keyedHashesCaughtUp,
            evidence: preserved.files.map((f) => ({ name: f.name, sha256: f.sha256 })),
          },
        }, env.now())).statement,
      ],
      result: undefined,
    }));
    env.hook?.('after_invalidate');
    // 11. owner isolation, foreign keys, integrity, sign-in, chain
    if ((await n('SELECT COUNT(*) AS n FROM owner_binding')) !== 1) throw new BackupError('owner_isolation_failed');
    for (const t of (await st.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map((r) => r.name)) {
      const cols = (await st.all<{ name: string }>(`PRAGMA table_info("${t}")`)).map((c) => c.name);
      if (cols.includes('user_id') && (await n(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id IS NOT NULL AND user_id <> '${ownerId.replace(/'/g, "''")}'`)) > 0) throw new BackupError('owner_isolation_failed', { table: t });
    }
    if ((await st.all('PRAGMA foreign_key_check')).length > 0) throw new BackupError('foreign_key_check_failed');
    if ((await st.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') throw new BackupError('restored_integrity_failed');
    const user = await (await readerFor(st, ownerId)).openOne('users', await st.first<{ id: string; email: string }>('SELECT id, email FROM users WHERE id = ?', [ownerId]));
    if (!user || (await findUserByEmail(st, user.email))?.id !== ownerId) throw new BackupError('sign_in_lookup_failed');
    if ((await verifyAuditChain(st, env.config.auditKeys)).status !== 'verified') throw new BackupError('restored_audit_unverified');
    report = {
      restoreId: rid, backupId: set.id, mode, journalSource, migrationsApplied: migrated.applied.length,
      replay: { selected: replay.selected, applied: replay.applied, alreadyApplied: replay.alreadyApplied, notPresent: replay.notPresent },
      encryption: state, invalidated: counts, keysRecoveredWithRecoveryKey: recovered, gate: null,
    };
  } catch (error) {
    for (const db of open) await db.close().catch(() => undefined);
    rmSync(scratch, { recursive: true, force: true });
    rmSync(staging, { force: true }); // never installed: the live database is untouched
    for (const s of ['-journal', ...SIDES]) rmSync(`${staging}${s}`, { force: true });
    throw error;
  }
  for (const db of open) await db.close().catch(() => undefined);
  // 12. installation
  for (const s of [...SIDES, '-journal']) if (existsSync(`${staging}${s}`)) throw new BackupError('staging_has_side_files');
  if (installJournalFrom) {
    const jtemp = `${jpath}.restore-${rid}.tmp`;
    mkdirSync(dirname(jpath), { recursive: true });
    copyFileSync(installJournalFrom, jtemp, 1);
    fsyncDir(dirname(jpath));
  }
  rmSync(scratch, { recursive: true, force: true });
  env.hook?.('before_install');
  installRestore(env, rid);
  env.hook?.('after_install');
  report.gate = await postGate(env);
  return report;
}

/** The renames: live side files, then the live database, aside (kept); staging into place; then a lost journal. */
export function installRestore(env: BackupEnv, rid: string, hint: (p: string) => void = (p) => env.hook?.(p)): void {
  const dbPath = env.config.databasePath;
  const staging = stagingPathFor(dbPath, rid);
  if (!existsSync(staging)) throw new BackupError('staging_missing');
  for (const s of [...SIDES, '']) {
    const src = `${dbPath}${s}`;
    if (!existsSync(src)) continue;
    const dest = asidePathFor(src, rid);
    if (existsSync(dest)) throw new BackupError('unexpected_files');
    hint(`install_move${s || '_db'}`);
    renameSync(src, dest);
    fsyncDir(dirname(dbPath));
  }
  hint('install_rename');
  renameSync(staging, dbPath);
  fsyncDir(dirname(dbPath));
  const jpath = env.config.deletionJournal.path!;
  const jtemp = `${jpath}.restore-${rid}.tmp`;
  if (existsSync(jtemp)) {
    if (existsSync(jpath)) throw new BackupError('unexpected_files');
    hint('install_journal');
    renameSync(jtemp, jpath);
    fsyncDir(dirname(jpath));
  }
}

// ---- F10.12 Stage C preparation part 2: commitment ------------------------------------------------------------------

/**
 * The highest commitment generation recorded by any backup manifest in either backup directory that authenticates
 * (with a configured backup key, or the recovery key). A manifest that CLAIMS a commitment but cannot be authenticated
 * makes the evidence unverifiable (fail closed); one that claims none and cannot be authenticated is ignored, as before.
 */
export async function commitmentInBackups(env: BackupEnv, recoveryKey?: Uint8Array): Promise<{ generation: number; commitmentIds: string[]; unverifiable: boolean }> {
  let generation = 0;
  const ids = new Set<string>();
  let unverifiable = false;
  for (const kind of ['primary', 'journal'] as const) {
    if (!(kind === 'primary' ? env.config.backup.dir : env.config.backup.journalDir)) continue;
    for (const b of listBackups(env, kind)) {
      if (!b.complete) continue;
      const dir = join(kind === 'primary' ? env.config.backup.dir! : env.config.backup.journalDir!, b.id);
      let raw: Record<string, any> | null = null;
      try {
        raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, any>;
      } catch {
        raw = null;
      }
      const facts = kind === 'primary' ? raw?.['commitment'] : raw?.['journal']?.['commitment'];
      const claim = Number(facts?.generation ?? 0) || 0;
      const claimsSomething = claim !== 0 || facts?.commitmentId != null || facts?.committed === true || facts?.invalid === true;
      let authenticated = false;
      try {
        const set = readSet(env, kind, b.id);
        await checkManifestMac(await keysForManifest(env, set.manifest, recoveryKey), set.manifest);
        authenticated = true;
      } catch {
        authenticated = false;
      }
      if (!authenticated) {
        if (claimsSomething) unverifiable = true;
        continue;
      }
      if (facts?.invalid === true) unverifiable = true;
      if (claim > 0) {
        generation = Math.max(generation, claim);
        if (typeof facts?.commitmentId === 'string') ids.add(facts.commitmentId);
      }
    }
  }
  return { generation, commitmentIds: [...ids], unverifiable };
}

/** Step 7b: the restore's commitment rules (codes only; nothing of the content). */
async function checkRestoreCommitment(
  env: BackupEnv,
  r: { staging: SqliteDatabase; manifest: Record<string, any>; liveDb: SqliteDatabase | null; liveAuthenticated: boolean; journalEntries: Awaited<ReturnType<DeletionJournal['entries']>>; recoveryKey?: Uint8Array | undefined },
): Promise<void> {
  // The decrypted copy holds exactly the evidence its (authenticated) manifest records.
  const staged = await databaseCommitmentEvidence(r.staging);
  const stagedFacts = primaryCommitmentFacts(staged);
  if (stagedFacts.invalid || !sameFacts(stagedFacts, r.manifest['commitment'] ?? NO_PRIMARY_COMMITMENT)) throw new BackupError('manifest_mismatch', { part: 'commitment' });
  const claims: { generation: number; commitmentId: string | null }[] = [];
  // The live database: its records count only when its audit chain verified; unverified, any commitment it shows is
  // evidence that cannot be established (fail closed).
  if (r.liveDb) {
    const live = await databaseCommitmentEvidence(r.liveDb).catch(() => null);
    if (!live) throw new BackupError('commitment_evidence_unverifiable', { source: 'live_database' });
    if (!r.liveAuthenticated) {
      if (live.committed || live.records.length > 0 || live.invalid) throw new BackupError('commitment_evidence_unverifiable', { source: 'live_database' });
    } else {
      if (live.invalid) throw new BackupError('commitment_evidence_invalid', { source: 'live_database' });
      if (live.committed !== live.records.length > 0) throw new BackupError('commitment_evidence_incomplete', { source: 'live_database' });
      if (live.records.length > 0) claims.push({ generation: live.records.length, commitmentId: live.commitmentId });
    }
  }
  // The journal this restore installs with the database (its chain verified in step 7).
  const journal = journalCommitmentEvidence(r.journalEntries);
  if (journal.invalid) throw new BackupError('commitment_evidence_invalid', { source: 'journal' });
  if (journal.markers.length > 0) claims.push({ generation: journal.markers.length, commitmentId: journal.markers[0]!.commitmentId });
  // Every backup manifest.
  const backups = await commitmentInBackups(env, r.recoveryKey);
  if (backups.unverifiable) throw new BackupError('commitment_evidence_unverifiable', { source: 'backups' });
  for (const id of backups.commitmentIds) claims.push({ generation: backups.generation, commitmentId: id });
  const ids = new Set([...claims.filter((c) => c.generation > 0).map((c) => c.commitmentId), ...(stagedFacts.generation > 0 ? [stagedFacts.commitmentId] : [])]);
  if (ids.size > 1) throw new BackupError('commitment_evidence_mismatch');
  const established = Math.max(0, ...claims.map((c) => c.generation));
  if (stagedFacts.generation < established) throw new BackupError(stagedFacts.generation === 0 ? 'backup_precedes_commitment' : 'backup_commitment_stale', { backupGeneration: stagedFacts.generation, establishedGeneration: established });
  // The database and its journal establish one state: none, or this commitment at this generation.
  const v = assessCommitment(staged, journal);
  if (v.state !== (stagedFacts.generation > 0 ? 'committed' : 'none')) throw new BackupError(v.code ?? 'commitment_evidence_mismatch');
}

/** Crash recovery: before a prepared copy is installed, the same rules against the journal that will be live with it. */
async function checkInstallCommitment(env: BackupEnv, stagingPath: string, rid: string): Promise<void> {
  const jpath = env.config.deletionJournal.path!;
  const jtemp = `${jpath}.restore-${rid}.tmp`;
  const journalPath = existsSync(jtemp) ? jtemp : jpath;
  if (!existsSync(journalPath)) throw new BackupError('live_journal_missing');
  const st = SqliteDatabase.open(stagingPath, { rollbackJournal: true });
  const jdb = SqliteDatabase.openReadOnly(journalPath);
  try {
    const journal = new DeletionJournal(jdb, env.config.deletionJournal.keys);
    if ((await journal.verify()).status !== 'verified') throw new BackupError('live_journal_unverified');
    const staged = await databaseCommitmentEvidence(st);
    const entries = journalCommitmentEvidence(await journal.entries());
    const backups = await commitmentInBackups(env);
    if (staged.invalid || entries.invalid || backups.unverifiable) throw new BackupError('commitment_evidence_unverifiable');
    const established = Math.max(entries.markers.length, backups.generation);
    if (staged.records.length < established) throw new BackupError(staged.records.length === 0 ? 'backup_precedes_commitment' : 'backup_commitment_stale');
    const v = assessCommitment(staged, entries);
    if (v.state !== (staged.records.length > 0 ? 'committed' : 'none')) throw new BackupError(v.code ?? 'commitment_evidence_mismatch');
  } finally {
    await st.close();
    await jdb.close();
  }
}

async function postGate(env: BackupEnv): Promise<string | null> {
  const db = SqliteDatabase.open(env.config.databasePath);
  const jdb = SqliteDatabase.open(env.config.deletionJournal.path!);
  try {
    migrateSqlite(jdb, JOURNAL_MIGRATIONS_DIR);
    return (await gateCheck(new DeletionJournal(jdb, env.config.deletionJournal.keys), db, env.config.auditKeys)).code;
  } finally {
    await db.close();
    await jdb.close();
  }
}

/**
 * After an interruption. A staging file that holds its own `database.restored` entry (and verifies) was fully prepared:
 * the installation is resumed. One without it was never prepared: it is moved aside (kept) and the live database is
 * left as it is. Anything else (a live file that is neither the original nor absent, an occupied aside name) stops.
 */
export async function recoverRestore(env: BackupEnv): Promise<{ actions: string[]; gate: string | null }> {
  requireLinux(env.platform);
  const dbPath = env.config.databasePath;
  const actions: string[] = [];
  const prefix = `${basename(dbPath)}.restore-`;
  for (const f of readdirSync(dirname(dbPath))) {
    if (!f.startsWith(prefix) || !f.endsWith('.tmp')) continue;
    const rid = f.slice(prefix.length, -'.tmp'.length);
    const staging = join(dirname(dbPath), f);
    let prepared = false;
    try {
      const db = SqliteDatabase.open(staging, { rollbackJournal: true });
      try {
        const chain = await verifyAuditChain(db, env.config.auditKeys);
        prepared = chain.status === 'verified' && (await db.first("SELECT id FROM audit_logs WHERE event = 'database.restored' AND entity_id = ?", [rid])) !== null;
      } finally {
        await db.close();
      }
    } catch {
      prepared = false;
    }
    if (!prepared) {
      const dest = asidePathFor(staging, 'abandoned');
      if (existsSync(dest)) throw new BackupError('unexpected_files');
      renameSync(staging, dest);
      fsyncDir(dirname(dbPath));
      rmSync(`${env.config.deletionJournal.path}.restore-${rid}.tmp`, { force: true });
      actions.push('abandoned_unprepared_staging');
      continue;
    }
    // The live set, if still in place, must be exactly the preserved original (by hash).
    const evidence = evidenceDirFor(env, rid);
    const recorded = existsSync(join(evidence, 'original.db')) ? sha256File(join(evidence, 'original.db')) : null;
    if (existsSync(dbPath) && recorded !== null && sha256File(dbPath) !== recorded) throw new BackupError('unexpected_files', { file: 'database' });
    if (existsSync(dbPath) && recorded === null) throw new BackupError('unexpected_files', { file: 'database' });
    // F10.12: the prepared copy is installed only if the commitment evidence still allows it (crash recovery never
    // installs a database older than the established commitment, nor one its journal disagrees with).
    await checkInstallCommitment(env, staging, rid);
    installRestore(env, rid, () => undefined);
    actions.push('install_resumed');
  }
  // A journal left by a restore whose database was installed (crash between the two renames).
  const jpath = env.config.deletionJournal.path!;
  for (const f of existsSync(dirname(jpath)) ? readdirSync(dirname(jpath)) : []) {
    if (!f.startsWith(`${basename(jpath)}.restore-`) || !f.endsWith('.tmp')) continue;
    if (existsSync(jpath)) throw new BackupError('unexpected_files', { file: 'journal' });
    renameSync(join(dirname(jpath), f), jpath);
    fsyncDir(dirname(jpath));
    actions.push('journal_install_resumed');
  }
  return { actions, gate: existsSync(dbPath) && existsSync(jpath) ? await postGate(env) : 'database_or_journal_missing' };
}

export { readFileSync };
