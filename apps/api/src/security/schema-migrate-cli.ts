// `npm run security:schema-migrate -w @assistant/api` (F10.12 Stage B; crypto/schema-migrate.ts): pending migrations of
// the primary database, including table rebuilds, behind a verified backup. Synthetic data only until production key
// storage is decided. Linux only; the server stopped; the owner's password; a typed confirmation.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { runSchemaMigrate } from '../crypto/schema-migrate';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { acquireMaintenanceLock } from '../journal/locks';
import { loadDotEnv } from '../load-env';

if (process.platform !== 'linux') {
  console.error('Refused: unsupported_platform (schema migration is Linux-only).');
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
if (!jpath || jpath === ':memory:' || !existsSync(config.databasePath)) {
  console.error('Refused: the deletion journal or the database is not configured.');
  process.exit(1);
}
const passwordHash = await (async () => {
  const db = SqliteDatabase.openReadOnly(config.databasePath);
  try {
    return (await db.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1'))?.password_hash ?? null;
  } finally {
    await db.close();
  }
})();
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const outcome = await runSchemaMigrate({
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
  checkOwnerPassword: async (pw) => (passwordHash ? (await verifyPassword(pw, passwordHash, config.password.iterations)).ok : false),
  lock: () => acquireMaintenanceLock(jpath, config.databasePath),
});
rl.close();
process.exit(outcome === 'completed' ? 0 : 1);
