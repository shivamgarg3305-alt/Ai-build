// `npm run security:backup -w @assistant/api -- list | verify <id> [--journal] | key-setup | create |
// restore <id> [--journal-backup <id>] [--audit-failure-recovery] [--journal-gap] [--with-recovery-key] | restore-recover`
// (F10.11; crypto/backup-command.ts). Synthetic data only until production key storage is decided. Linux only.
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { runBackupCommand } from '../crypto/backup-command';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { acquireMaintenanceLock } from '../journal/locks';
import { loadDotEnv } from '../load-env';
import { existsSync } from 'node:fs';

if (process.platform !== 'linux') {
  console.error('Refused: unsupported_platform (backup and restore are Linux-only).');
  process.exit(3);
}
loadDotEnv();
let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
const jpath = config.deletionJournal.path;
if (!jpath || jpath === ':memory:') {
  console.error('Refused: the deletion journal is not configured.');
  process.exit(1);
}
// The owner's password is checked against the live database (a restore after its loss uses the backup's own check).
const passwordHash = existsSync(config.databasePath)
  ? await (async () => {
      const db = SqliteDatabase.openReadOnly(config.databasePath);
      try {
        return (await db.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1'))?.password_hash ?? null;
      } finally {
        await db.close();
      }
    })()
  : null;
// The live database is lost: the password is checked against the BACKUP being restored (after it authenticates).
async function hashFromBackup(): Promise<string | null> {
  const args = process.argv.slice(2);
  if (args[0] !== 'restore') return null;
  const id = args.find((a, i) => i > 0 && !a.startsWith('--') && args[i - 1] !== '--journal-backup');
  if (!id) return null;
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { readSet, openSet } = await import('../crypto/backup');
  const scratch = mkdtempSync(join(config.backup.dir ?? '.', '.auth-'));
  try {
    await openSet({ config, now: () => new Date() }, readSet({ config, now: () => new Date() }, 'primary', id), join(scratch, 'b.db'));
    const db = SqliteDatabase.openReadOnly(join(scratch, 'b.db'));
    try {
      return (await db.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1'))?.password_hash ?? null;
    } finally {
      await db.close();
    }
  } catch {
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const effectiveHash = passwordHash ?? (await hashFromBackup());
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const outcome = await runBackupCommand(process.argv.slice(2), {
  env: { config, now: () => new Date() },
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  io: {
    write: (t) => process.stdout.write(t),
    prompt: (q, secret) =>
      new Promise((resolve) => {
        process.stdout.write(q);
        muted = secret;
        rl.question('', (a) => {
          muted = false;
          if (secret) process.stdout.write('\n');
          resolve(a);
        });
      }),
  },
  checkOwnerPassword: async (pw) => (effectiveHash ? (await verifyPassword(pw, effectiveHash, config.password.iterations)).ok : false),
  lock: () => acquireMaintenanceLock(jpath, config.databasePath),
});
rl.close();
process.exit(outcome === 'completed' ? 0 : 1);
