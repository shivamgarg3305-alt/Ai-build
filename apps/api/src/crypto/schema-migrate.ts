// `npm run security:schema-migrate -w @assistant/api` (F10.12 Stage B, decision D2): applies pending migrations of the
// primary database, including TABLE-REBUILD migrations (0024), which `db:migrate` and the server refuse. Linux only; an
// interactive terminal; the owner's password; the server stopped (the deletion journal's maintenance lock, which the
// server refuses to start under); the audit chain and the deletion-journal gate must pass; enough free space; a typed
// confirmation; and a FRESH ENCRYPTED BACKUP (F10.11) that verifies, taken immediately before. The rebuild itself runs
// in one transaction on the guarded path (src/db/migrate-node.ts) and is verified before COMMIT; afterwards the
// integrity, foreign keys, audit chain, encrypted storage and journal gate are checked again. Rollback: restore the
// backup printed here (`security:backup restore <id>`) with the code version that matches it. Output: identifiers and
// counts only.
import { readdirSync, readFileSync, statSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAuditChain } from '../auth/audit';
import { migrateSqlite, rebuildDirectives, RebuildRefused } from '../db/migrate-node';
import { SqliteDatabase } from '../db/sqlite';
import { gateCheck } from '../journal/rebuild-blocks';
import type { HeldLock } from '../journal/locks';
import { openNodeJournal } from '../journal/node-journal';
import { createBackup, verifyBackup, type BackupEnv } from './backup';
import { BackupError } from './backup-format';
import { encryptionState, verifyBackfill } from './encrypted-storage';
import { loadKeyHierarchy } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';

export const SCHEMA_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
export const SCHEMA_CONFIRM = 'REBUILD THE DATABASE SCHEMA';

export interface SchemaMigrateDeps {
  env: BackupEnv & { migrationsDir?: string; freeBytes?: (dir: string) => number };
  interactive: boolean;
  io: { write(text: string): void; prompt(question: string, secret: boolean): Promise<string> };
  checkOwnerPassword(password: string): Promise<boolean>;
  lock(): HeldLock;
}
export type SchemaOutcome = 'completed' | 'refused' | 'cancelled';

const freeBytesOf = (dir: string) => {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};
const sizeOf = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

export async function runSchemaMigrate(deps: SchemaMigrateDeps): Promise<SchemaOutcome> {
  const { io, env } = deps;
  const refuse = (code: string) => (io.write(`Refused: ${code}\n`), 'refused' as const);
  if ((env.platform ?? process.platform) !== 'linux') return refuse('unsupported_platform');
  if (!deps.interactive) return refuse('not_interactive');
  const dir = env.migrationsDir ?? SCHEMA_MIGRATIONS_DIR;
  let lock: HeldLock;
  try {
    lock = deps.lock();
  } catch (error) {
    return refuse((error as { code?: string }).code ?? 'lock_failed');
  }
  let backupId: string | null = null;
  let committed = false;
  try {
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    const dbPath = env.config.databasePath;
    // Pending migrations (read-only look).
    const ro = SqliteDatabase.open(dbPath);
    let pending: string[];
    try {
      const done = new Set((await ro.all<{ name: string }>('SELECT name FROM _migrations').catch(() => [])).map((r) => r.name));
      pending = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && !done.has(f)).sort();
      if (pending.length === 0) {
        io.write('No pending migrations.\n');
        return 'completed';
      }
      // Gates: the audit chain and the deletion-journal startup gate.
      const audit = await verifyAuditChain(ro, env.config.auditKeys).catch(() => null);
      if (!audit || audit.status !== 'verified') return refuse('audit_unverified');
      const journal = await openNodeJournal(env.config).catch(() => null);
      if (!journal) return refuse('deletion_journal_unavailable');
      try {
        const gate = await gateCheck(journal, ro, env.config.auditKeys);
        if (gate.code) return refuse(`deletion_journal_${gate.code}`);
      } finally {
        await (journal.db as SqliteDatabase).close().catch(() => undefined);
      }
      if ((await ro.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') return refuse('integrity_check_failed');
      if ((await ro.all('PRAGMA foreign_key_check')).length > 0) return refuse('foreign_key_check_failed');
    } finally {
      await ro.close();
    }
    const rebuilds = pending.filter((f) => rebuildDirectives(readFileSync(join(dir, f), 'utf8')) !== null);
    // Space: the rebuild copies every rebuilt table inside one transaction, next to the backup's staging.
    const need = 3 * (sizeOf(dbPath) + sizeOf(`${dbPath}-wal`));
    if ((env.freeBytes ?? freeBytesOf)(dirname(dbPath)) < need) return refuse('insufficient_disk_space');
    io.write(`Pending: ${pending.join(', ')}${rebuilds.length ? ` (table rebuild: ${rebuilds.join(', ')})` : ''}.\n`);
    io.write('A verified encrypted backup is taken first. The rebuild runs in one transaction and is verified before it is committed; any difference rolls it back.\n');
    if ((await io.prompt(`Type "${SCHEMA_CONFIRM}" to continue: `, false)) !== SCHEMA_CONFIRM) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
    lock.update({ phase: 'schema_backup' });
    const backup = await createBackup(env);
    backupId = backup.primary.id;
    const verified = await verifyBackup(env, 'primary', backupId);
    io.write(`Backup ${verified.id}: verified (${verified.rows} rows).\n`);
    lock.update({ phase: 'schema_migrate' });
    env.hook?.('before_migrate');
    const db = SqliteDatabase.open(dbPath);
    try {
      const r = migrateSqlite(db, dir, { rebuild: { authorised: 'host_command', ...(env.hook ? { hook: env.hook } : {}) } });
      committed = true;
      env.hook?.('after_migrate');
      // After COMMIT: everything once more.
      if ((await db.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') return refuse(`integrity_check_failed_after (restore backup ${backupId})`);
      if ((await db.all('PRAGMA foreign_key_check')).length > 0) return refuse(`foreign_key_check_failed_after (restore backup ${backupId})`);
      const audit = await verifyAuditChain(db, env.config.auditKeys);
      if (audit.status !== 'verified') return refuse(`audit_unverified_after (restore backup ${backupId})`);
      const { state } = await encryptionState(db);
      if (state !== 'plaintext') {
        const owner = (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1'))!.user_id;
        const keys = await loadKeyHierarchy({ db, userId: owner, wrapKeys: await loadServerWrappingKeys(env.config.contentWrapKeys) });
        const v = await verifyBackfill({ db, auditKeys: env.config.auditKeys, userId: owner, now: env.now() }, keys, { promote: false });
        if (!v.ok) return refuse(`encrypted_storage_unverified_after (restore backup ${backupId})`);
      }
      const journal = await openNodeJournal(env.config);
      try {
        const gate = await gateCheck(journal!, db, env.config.auditKeys);
        if (gate.code) return refuse(`deletion_journal_${gate.code}_after (restore backup ${backupId})`);
      } finally {
        await (journal!.db as SqliteDatabase).close().catch(() => undefined);
      }
      io.write(`Applied: ${r.applied.join(', ') || 'none'}. Verified before and after commit. Rollback backup: ${backupId}.\n`);
      return 'completed';
    } finally {
      await db.close();
    }
  } catch (error) {
    const code = error instanceof RebuildRefused || error instanceof BackupError ? error.code : 'interrupted';
    io.write(`Refused: ${code}${backupId ? (committed ? `. The migration was committed but a check after it failed: restore backup ${backupId}.` : `. Nothing was committed; the database is as it was. Backup ${backupId} is available.`) : ''}\n`);
    return 'refused';
  } finally {
    lock.release();
  }
}
