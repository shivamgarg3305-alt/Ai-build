// `npm run security:preflight -w @assistant/api` (F10.12 Stage C preparation part 3): the READ-ONLY commitment
// preflight (crypto/preflight.ts). The server stopped (the maintenance lock), an interactive terminal and the owner's
// password; the offline recovery key is asked for (without it the result is NOT READY). It commits nothing, purges
// nothing and writes nothing to the database or the journal. Output: check ids, statuses, codes and counts only.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { runPreflightCommand } from '../crypto/preflight';
import { decodeRecoveryKey } from '../crypto/key-wrapping';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { acquireMaintenanceLock } from '../journal/locks';
import { loadDotEnv } from '../load-env';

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
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const outcome = await runPreflightCommand({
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
  decodeRecoveryKey,
});
rl.close();
process.exit(outcome === 'ready' ? 0 : outcome === 'not_ready' ? 4 : 1);
