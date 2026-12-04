// F10.11: the interactive backup command (`npm run security:backup -w @assistant/api -- <command>`). Linux only; an
// interactive terminal; the owner's password; the server stopped (maintenance lock) for everything that writes; typed
// confirmations; the offline recovery key typed hidden when needed. Output: identifiers, counts and codes only.
//
//   list                                   backup sets and whether each is complete (read-only; no password)
//   verify <id> [--journal]                full end-to-end verification of one set (decrypts into scratch only)
//   key-setup                              recovery copies of the BACKUP_KEYS versions (recovery key required)
//   create                                 a primary set and a separate journal set
//   restore <id> [--journal-backup <id>] [--audit-failure-recovery] [--journal-gap] [--with-recovery-key]
//   restore-recover                        finishes or abandons an interrupted restore installation
import type { HeldLock } from '../journal/locks';
import { BackupError } from './backup-format';
import { createBackup, listBackups, setupBackupKeys, verifyBackup, type BackupEnv } from './backup';
import { decodeRecoveryKey } from './key-wrapping';
import { recoverRestore, restoreBackup } from './restore';

export interface CommandIO {
  write(text: string): void;
  prompt(question: string, secret: boolean): Promise<string>;
}
export interface BackupDeps {
  env: BackupEnv;
  io: CommandIO;
  interactive: boolean;
  checkOwnerPassword(password: string): Promise<boolean>;
  lock(): HeldLock;
}
export const CONFIRM = {
  keySetup: 'CREATE BACKUP KEY RECOVERY COPIES',
  create: 'CREATE BACKUP',
  restore: 'RESTORE DATABASE FROM BACKUP',
  auditFailure: 'RESTORE DESPITE AUDIT FAILURE',
  journalGap: 'ACCEPT JOURNAL GAP',
  recover: 'RECOVER INTERRUPTED RESTORE',
} as const;

export type Outcome = 'completed' | 'refused' | 'cancelled';

export async function runBackupCommand(args: string[], deps: BackupDeps): Promise<Outcome> {
  const { io, env } = deps;
  const refuse = (code: string) => (io.write(`Refused: ${code}\n`), 'refused' as const);
  const [command, ...rest] = args;
  const flag = (name: string) => rest.includes(name);
  const value = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if ((env.platform ?? process.platform) !== 'linux') return refuse('unsupported_platform');
  if (command === 'list') {
    for (const kind of ['primary', 'journal'] as const) {
      try {
        const sets = listBackups(env, kind);
        io.write(`${kind} backups: ${sets.length}\n`);
        for (const s of sets) io.write(`  ${s.id}  ${s.createdAt ?? '?'}  ${s.complete ? 'complete' : 'INCOMPLETE (never restorable)'}\n`);
      } catch (error) {
        io.write(`${kind} backups: ${error instanceof BackupError ? error.code : 'unavailable'}\n`);
      }
    }
    return 'completed';
  }
  if (!['verify', 'key-setup', 'create', 'restore', 'restore-recover'].includes(command ?? '')) return refuse('unknown_command');
  if (!deps.interactive) return refuse('not_interactive');
  const writes = command !== 'verify';
  let lock: HeldLock | null = null;
  if (writes) {
    try {
      lock = deps.lock();
    } catch (error) {
      return refuse((error as { code?: string }).code ?? 'lock_failed');
    }
  }
  let releaseLock = true;
  try {
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    const recoveryKey = async () => {
      try {
        return await decodeRecoveryKey(await io.prompt('Offline recovery key (hidden): ', true));
      } catch {
        throw new BackupError('recovery_key_malformed');
      }
    };
    const confirm = async (phrase: string) => (await io.prompt(`Type "${phrase}" to continue: `, false)) === phrase;
    if (command === 'verify') {
      const id = rest.find((a) => !a.startsWith('--'));
      if (!id) return refuse('backup_id_required');
      const r = await verifyBackup(env, flag('--journal') ? 'journal' : 'primary', id, flag('--with-recovery-key') ? await recoveryKey() : undefined);
      io.write(`Backup ${r.id} (${r.kind}, ${r.createdAt}): authenticated; database ${r.database}; chain ${r.chain}; ${r.kind === 'primary' ? 'rows' : 'entries'} ${r.rows}.\n`);
      return 'completed';
    }
    if (command === 'key-setup') {
      const rk = await recoveryKey();
      if (!(await confirm(CONFIRM.keySetup))) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
      const r = await setupBackupKeys(env, rk);
      rk.fill(0);
      io.write(`Recovery copies created: ${r.created.join(', ') || 'none needed'}.\n`);
      return 'completed';
    }
    if (command === 'create') {
      if (!(await confirm(CONFIRM.create))) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
      lock?.update({ phase: 'backup_create' });
      const r = await createBackup(env);
      io.write(`Backup created: ${r.primary.id} (database) and its separate journal backup.${r.clearedStaging ? ` Cleared ${r.clearedStaging} unfinished staging director${r.clearedStaging === 1 ? 'y' : 'ies'}.` : ''}\n`);
      return 'completed';
    }
    if (command === 'restore-recover') {
      if (!(await confirm(CONFIRM.recover))) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
      const r = await recoverRestore(env);
      io.write(`Recovery actions: ${r.actions.join(', ') || 'none needed'}. Startup gate: ${r.gate ?? 'passes'}.\n`);
      releaseLock = r.gate === null;
      return r.gate === null ? 'completed' : 'refused';
    }
    // restore
    const id = rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--journal-backup');
    if (!id) return refuse('backup_id_required');
    const journalBackupId = value('--journal-backup');
    const rk = flag('--with-recovery-key') ? await recoveryKey() : undefined;
    let auditFailureApproved = false;
    if (flag('--audit-failure-recovery')) {
      io.write('The live audit log does not verify. Restoring replaces it with the backup\'s; the failing database is kept as evidence and the restore is recorded as an audit-failure recovery.\n');
      auditFailureApproved = await confirm(CONFIRM.auditFailure);
      if (!auditFailureApproved) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
    }
    let journalGapApproved = false;
    if (flag('--journal-gap')) {
      io.write('The journal backup is older than the database backup: deletions made between the two cannot be re-applied.\n');
      journalGapApproved = await confirm(CONFIRM.journalGap);
      if (!journalGapApproved) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
    }
    io.write('Restoring replaces everything written since the backup. Every session, trusted device, recovery code and unfinished action is invalidated; sign in again with the password that was valid at backup time.\n');
    if (!(await confirm(CONFIRM.restore))) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
    lock?.update({ phase: 'restore' });
    releaseLock = false; // from here a failure keeps the lock until `restore-recover` runs
    const r = await restoreBackup(env, { backupId: id, ...(journalBackupId ? { journalBackupId } : {}), auditFailureApproved, journalGapApproved, ...(rk ? { recoveryKey: rk } : {}) });
    rk?.fill(0);
    io.write(
      `Restored ${r.backupId} (${r.mode}; journal from ${r.journalSource}; ${r.migrationsApplied} migration(s) applied).\n` +
        `Deletions replayed: ${r.replay.applied} applied, ${r.replay.alreadyApplied} already applied, ${r.replay.notPresent} not present (of ${r.replay.selected}).\n` +
        `Invalidated: ${r.invalidated.sessions} session(s), ${r.invalidated.devices} device(s), ${r.invalidated.recoveryBatches} recovery-code batch(es), ${r.invalidated.actionsCancelled} action(s) cancelled, ${r.invalidated.actionsFailed} executing action(s) marked for reconciliation.\n` +
        `Encryption: ${r.encryption}${r.keysRecoveredWithRecoveryKey ? ' (keys recovered with the recovery key)' : ''}. Startup gate: ${r.gate ?? 'passes'}.\n`,
    );
    releaseLock = r.gate === null;
    return r.gate === null ? 'completed' : 'refused';
  } catch (error) {
    // A refusal before installation leaves the live database untouched; the lock is released then.
    if (error instanceof BackupError && command === 'restore') releaseLock = true;
    return refuse(error instanceof BackupError ? error.code : 'interrupted');
  } finally {
    if (releaseLock) lock?.release();
  }
}
