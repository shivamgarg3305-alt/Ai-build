// F10.12 Stage C preparation part 3: the commitment PREFLIGHT. Read only and fail closed: it reports whether every
// precondition of the (later, separately approved) irreversible commitment holds, and changes nothing. It never writes a
// commitment or a marker, never purges, never writes to the primary database or the deletion journal (both are opened
// read-only), and writes no audit entry. Backup verification decrypts into a scratch directory of the backup folder,
// removed afterwards (as `security:backup verify` does).
//
// Every check reports 'passed', 'failed' (with a code) or 'unavailable' (it could not be performed: a prerequisite failed,
// an input was not given, or the platform cannot run it). READY only when every check passed.
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { verifyAuditChain } from '../auth/audit';
import { SqliteDatabase } from '../db/sqlite';
import { DeletionJournal } from '../journal/deletion-journal';
import { JOURNAL_MIGRATIONS_DIR } from '../journal/node-journal';
import { gateCheck } from '../journal/rebuild-blocks';
import { listBackups, migrationHashes, MIGRATIONS_DIR, readSet, verifyBackup, type BackupEnv } from './backup';
import { BackupError } from './backup-format';
import { commitmentVerdict } from './commitment';
import { CryptoError } from './content-crypto';
import { encryptionState, hashesNotOnCurrentVersion, isCommitted, pendingRekey, verifyBackfill } from './encrypted-storage';
import { checkRecoveryKeyReadOnly, keyHierarchyStatus, loadKeyHierarchy, type KeyHierarchy } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';

export type CheckStatus = 'passed' | 'failed' | 'unavailable';
export interface PreflightCheck {
  id: string;
  status: CheckStatus;
  /** Why it failed or was unavailable (a code; never content). */
  code?: string;
  /** Counts and identifiers only. */
  detail?: Record<string, unknown>;
}
export interface PreflightReport {
  ready: boolean;
  checks: PreflightCheck[];
}

export const PREFLIGHT_CHECKS = [
  'platform',
  'database',
  'schema',
  'integrity',
  'audit_chain',
  'not_committed',
  'deletion_journal',
  'commitment_evidence',
  'encryption_state',
  'wrapping_keys',
  'recovery_key',
  'encrypted_records',
  'keyed_hash_versions',
  'no_pending_operations',
  'no_unresolved_recovery',
  'backup',
] as const;
type CheckId = (typeof PREFLIGHT_CHECKS)[number];

export interface PreflightOptions {
  /** The offline recovery key, typed by the owner. Without it the recovery-key check is unavailable (not ready). */
  recoveryKey?: Uint8Array;
  /** The newest backup must be at most this old (default 24 hours) AND hold exactly the current audit and journal heads. */
  maxBackupAgeMs?: number;
}

export async function commitmentPreflight(env: BackupEnv, options: PreflightOptions = {}): Promise<PreflightReport> {
  const checks = new Map<CheckId, PreflightCheck>();
  const set = (id: CheckId, status: CheckStatus, code?: string, detail?: Record<string, unknown>) =>
    void checks.set(id, { id, status, ...(code ? { code } : {}), ...(detail ? { detail } : {}) });
  const failed = (id: CheckId, code: string, detail?: Record<string, unknown>) => set(id, 'failed', code, detail);
  const ok = (id: CheckId, detail?: Record<string, unknown>) => set(id, 'passed', undefined, detail);
  /** Runs one check; an exception fails it (fail closed), never the whole preflight. */
  const run = async (id: CheckId, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      failed(id, error instanceof BackupError || error instanceof CryptoError ? error.code : 'error');
    }
  };
  const isLinux = (env.platform ?? process.platform) === 'linux';
  if (isLinux) ok('platform');
  else set('platform', 'unavailable', 'unsupported_platform');

  const dbPath = env.config.databasePath;
  const jpath = env.config.deletionJournal.path;
  let db: SqliteDatabase | null = null;
  let jdb: SqliteDatabase | null = null;
  try {
    if (!existsSync(dbPath)) failed('database', 'no_database');
    else {
      db = SqliteDatabase.openReadOnly(dbPath);
      ok('database');
    }
    if (jpath && jpath !== ':memory:' && existsSync(jpath)) jdb = SqliteDatabase.openReadOnly(jpath);
    const journal = jdb ? new DeletionJournal(jdb, env.config.deletionJournal.keys) : null;
    let owner: string | null = null;
    let keys: KeyHierarchy | null = null;

    if (db) {
      const d = db;
      owner = (await d.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1').catch(() => null))?.user_id ?? null;
      await run('schema', async () => {
        const known = migrationHashes(MIGRATIONS_DIR);
        const applied = (await d.all<{ name: string }>('SELECT name FROM _migrations ORDER BY name')).map((r) => r.name);
        const unknown = applied.filter((n) => known[n] === undefined);
        const pending = Object.keys(known).filter((n) => !applied.includes(n));
        if (unknown.length) return failed('schema', 'unknown_migrations_applied', { unknown });
        if (pending.length) return failed('schema', 'migrations_pending', { pending });
        if (journal) {
          const jknown = Object.keys(migrationHashes(JOURNAL_MIGRATIONS_DIR));
          const japplied = (await jdb!.all<{ name: string }>('SELECT name FROM _migrations ORDER BY name')).map((r) => r.name);
          if (japplied.some((n) => !jknown.includes(n)) || jknown.some((n) => !japplied.includes(n))) return failed('schema', 'journal_migrations_mismatch');
        }
        ok('schema', { migrations: applied.length });
      });
      await run('integrity', async () => {
        if ((await d.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') return failed('integrity', 'integrity_check_failed');
        if ((await d.all('PRAGMA foreign_key_check')).length > 0) return failed('integrity', 'foreign_key_check_failed');
        ok('integrity');
      });
      await run('audit_chain', async () => {
        const a = await verifyAuditChain(d, env.config.auditKeys);
        if (a.status !== 'verified') return failed('audit_chain', `audit_${a.status}`);
        ok('audit_chain', { entries: a.entries });
      });
      await run('not_committed', async () => {
        if (await isCommitted(d)) return failed('not_committed', 'already_committed');
        ok('not_committed');
      });
      await run('deletion_journal', async () => {
        if (!journal) return failed('deletion_journal', 'deletion_journal_unavailable');
        const g = await gateCheck(journal, d, env.config.auditKeys);
        if (g.code) return failed('deletion_journal', `deletion_journal_${g.code}`);
        ok('deletion_journal');
      });
      await run('commitment_evidence', async () => {
        if (!journal) return set('commitment_evidence', 'unavailable', 'deletion_journal_unavailable');
        const v = await commitmentVerdict(d, await journal.entries());
        // Before commitment both sides must establish exactly "never committed".
        if (v.state !== 'none') return failed('commitment_evidence', v.code ?? `commitment_state_${v.state}`);
        ok('commitment_evidence');
      });
      await run('encryption_state', async () => {
        const { state } = await encryptionState(d);
        if (state !== 'verified') return failed('encryption_state', `state_${state}`);
        ok('encryption_state');
      });
      await run('wrapping_keys', async () => {
        if (!owner) return failed('wrapping_keys', 'no_owner');
        const wrapKeys = await loadServerWrappingKeys(env.config.contentWrapKeys).catch(() => []);
        if (wrapKeys.length === 0) return failed('wrapping_keys', 'wrapping_key_not_configured');
        const s = await keyHierarchyStatus({ db: d, userId: owner, wrapKeys });
        if (!s.initialised) return failed('wrapping_keys', 'keys_not_initialised');
        if (!s.healthy) return failed('wrapping_keys', `keys_unhealthy_${s.problem}`);
        if (s.versions.some((v) => !v.recoveryCopy)) return failed('wrapping_keys', 'recovery_copy_missing');
        if (s.versions.some((v) => !v.serverWrappers.includes(wrapKeys[0]!.id))) return failed('wrapping_keys', 'server_copy_missing_under_current_wrapping_key');
        keys = await loadKeyHierarchy({ db: d, userId: owner, wrapKeys });
        ok('wrapping_keys', { versions: s.versions.length, wrapper: wrapKeys[0]!.id });
      });
      await run('recovery_key', async () => {
        if (!owner) return failed('recovery_key', 'no_owner');
        if (!options.recoveryKey) return set('recovery_key', 'unavailable', 'recovery_key_not_provided');
        const r = await checkRecoveryKeyReadOnly({ db: d, userId: owner }, options.recoveryKey);
        ok('recovery_key', { versions: r.versions, generation: r.generation });
      });
      const k = keys as KeyHierarchy | null;
      await run('encrypted_records', async () => {
        if (!k || !owner) return set('encrypted_records', 'unavailable', 'keys_unavailable');
        const v = await verifyBackfill({ db: d, auditKeys: env.config.auditKeys, userId: owner, now: env.now() }, k, { promote: false });
        const count = (xs: { missing: string[]; mismatched: string[]; corrupt: string[]; unexpected: string[]; foreignOwner: string[] }[]) =>
          xs.reduce((n, x) => n + x.missing.length + x.mismatched.length + x.corrupt.length + x.unexpected.length + x.foreignOwner.length, 0);
        const problems = { fields: count(v.fields) + v.fields.reduce((n, f) => n + f.inconsistent.length, 0), keyedHashes: count(v.hashes), searchText: v.searchText.reduce((n, t) => n + t.rowIds.length, 0) };
        if (!v.ok) return failed('encrypted_records', 'verification_failed', problems);
        ok('encrypted_records', { values: v.fields.reduce((n, f) => n + f.verified, 0), keyedHashes: v.hashes.reduce((n, h) => n + h.verified, 0) });
      });
      await run('keyed_hash_versions', async () => {
        if (!k) return set('keyed_hash_versions', 'unavailable', 'keys_unavailable');
        const older = await hashesNotOnCurrentVersion(d, k);
        if (Object.keys(older).length) return failed('keyed_hash_versions', 'older_key_version_present', older);
        ok('keyed_hash_versions', { index: k.indexKeys.current, lookup: k.lookupKeys.current });
      });
      await run('no_pending_operations', async () => {
        const checkpoints = (await d.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status <> 'done'"))!.n;
        if (checkpoints > 0) return failed('no_pending_operations', 'backfill_checkpoint_pending', { checkpoints });
        const rekey = await pendingRekey(d);
        if (rekey) return failed('no_pending_operations', 'rekey_pending', { runId: rekey.runId });
        ok('no_pending_operations');
      });
    } else {
      for (const id of ['schema', 'integrity', 'audit_chain', 'not_committed', 'deletion_journal', 'commitment_evidence', 'encryption_state', 'wrapping_keys', 'recovery_key', 'encrypted_records', 'keyed_hash_versions', 'no_pending_operations'] as const) {
        set(id, 'unavailable', 'no_database');
      }
    }

    await run('no_unresolved_recovery', async () => {
      // An interrupted restore (a staging copy or a journal waiting to be installed) must be resolved first.
      const leftovers: string[] = [];
      const scan = (path: string | null | undefined) => {
        if (!path || path === ':memory:' || !existsSync(dirname(path))) return;
        for (const f of readdirSync(dirname(path))) if (f.startsWith(`${basename(path)}.restore-`) && f.endsWith('.tmp')) leftovers.push(f);
      };
      scan(dbPath);
      scan(jpath);
      if (leftovers.length) return failed('no_unresolved_recovery', 'restore_not_resolved', { files: leftovers.length });
      ok('no_unresolved_recovery');
    });

    await run('backup', async () => {
      if (!isLinux) return set('backup', 'unavailable', 'unsupported_platform');
      if (!db || !jdb) return set('backup', 'unavailable', 'database_or_journal_missing');
      if (!env.config.backup.dir || !env.config.backup.journalDir) return failed('backup', 'backup_dir_not_configured');
      const complete = listBackups(env, 'primary').filter((b) => b.complete);
      if (complete.length === 0) return failed('backup', 'no_backup');
      // Current: a backup holding EXACTLY the live audit head (nothing changed since it was taken). Chosen by that, not
      // by name or time order (two sets taken within one second are not ordered by their ids).
      const head = await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1');
      const current = complete
        .filter((b) => {
          try {
            const m = readSet(env, 'primary', b.id).manifest;
            return head?.seq === m['audit']?.headSeq && head?.mac === m['audit']?.headMac;
          } catch {
            return false;
          }
        })
        .sort((x, y) => Date.parse(y.createdAt ?? '') - Date.parse(x.createdAt ?? ''));
      // Among those, prefer one whose journal set holds exactly the live journal head too (two backups of one database
      // state can differ in their journal: a journal-only entry between them).
      const jhead = await jdb.first<{ seq: number; mac: string }>('SELECT seq, mac FROM deletion_journal_head WHERE id = 1');
      const journalCurrent = (id: string) => {
        try {
          const jm = readSet(env, 'journal', id).manifest['journal']?.['head'];
          return jhead?.seq === jm?.seq && jhead?.mac === jm?.mac;
        } catch {
          return false;
        }
      };
      const newest = current.find((b) => journalCurrent(b.id)) ?? current[0];
      if (!newest) return failed('backup', 'backup_not_current');
      const age = env.now().getTime() - Date.parse(newest.createdAt ?? '');
      if (!(age >= 0 && age <= (options.maxBackupAgeMs ?? 24 * 60 * 60_000))) return failed('backup', 'backup_stale', { backupId: newest.id });
      const journalSet = listBackups(env, 'journal').find((b) => b.id === newest.id && b.complete);
      if (!journalSet) return failed('backup', 'journal_backup_missing', { backupId: newest.id });
      if (!journalCurrent(newest.id)) return failed('backup', 'journal_backup_not_current', { backupId: newest.id });
      await verifyBackup(env, 'primary', newest.id, options.recoveryKey);
      await verifyBackup(env, 'journal', newest.id, options.recoveryKey);
      ok('backup', { backupId: newest.id });
    });
  } finally {
    await db?.close().catch(() => undefined);
    await jdb?.close().catch(() => undefined);
  }
  const ordered = PREFLIGHT_CHECKS.map((id) => checks.get(id) ?? { id, status: 'unavailable' as const, code: 'not_run' });
  return { ready: ordered.every((c) => c.status === 'passed'), checks: ordered };
}

// ---- the host command (`npm run security:preflight -w @assistant/api`) ---------------------------------------------

export interface PreflightCommandDeps {
  env: BackupEnv;
  interactive: boolean;
  io: { write(text: string): void; prompt(question: string, secret: boolean): Promise<string> };
  checkOwnerPassword(password: string): Promise<boolean>;
  /** The maintenance lock: the server must be stopped (the backup and journal checks read the live files). */
  lock(): { release(): void };
  decodeRecoveryKey(text: string): Promise<Uint8Array>;
}

/** Prints the report (ids, statuses, codes and counts only). Exit outcome: ready / not_ready / refused. Changes nothing. */
export async function runPreflightCommand(deps: PreflightCommandDeps): Promise<'ready' | 'not_ready' | 'refused'> {
  const { io } = deps;
  if (!deps.interactive) return (io.write('Refused: not_interactive\n'), 'refused');
  let lock: { release(): void };
  try {
    lock = deps.lock();
  } catch (error) {
    return (io.write(`Refused: ${(error as { code?: string }).code ?? 'lock_failed'}\n`), 'refused');
  }
  try {
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return (io.write('Refused: authentication_failed\n'), 'refused');
    const typed = await io.prompt('Offline recovery key (hidden; leave empty to skip that check, which then makes the result NOT READY): ', true);
    let recoveryKey: Uint8Array | undefined;
    if (typed.trim()) {
      try {
        recoveryKey = await deps.decodeRecoveryKey(typed);
      } catch {
        recoveryKey = new Uint8Array(32); // malformed: checked like a wrong key (the check fails)
      }
    }
    const report = await commitmentPreflight(deps.env, recoveryKey ? { recoveryKey } : {});
    recoveryKey?.fill(0);
    for (const c of report.checks) io.write(`  ${c.status.toUpperCase().padEnd(11)} ${c.id}${c.code ? ` (${c.code})` : ''}${c.detail ? ` ${JSON.stringify(c.detail)}` : ''}\n`);
    io.write(report.ready ? 'READY: every precondition holds. Nothing was changed. (Commitment itself is a separate, owner-approved stage.)\n' : 'NOT READY: see the failed or unavailable checks above. Nothing was changed.\n');
    return report.ready ? 'ready' : 'not_ready';
  } finally {
    lock.release();
  }
}
