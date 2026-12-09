// `npm run security:commit -w @assistant/api` (F10.12 Stage C part 4): the IRREVERSIBLE encryption commitment and
// plaintext purge (crypto/commit.ts). The server stopped (the maintenance lock, held throughout), an interactive terminal,
// the owner's password, the offline recovery key and a typed confirmation. Synthetic development data only (owner
// decision). Output: codes and counts only; never content, keys or hashes.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { runCommitCommand } from '../crypto/commit';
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
const outcome = await runCommitCommand({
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
process.exit(outcome === 'completed' ? 0 : outcome === 'stopped' ? 4 : 1);
