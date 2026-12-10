// `npm run continuity:archive -w @assistant/api -- verify <file> | import <file>` (R4; continuity/archive-command.ts).
// Synthetic data only until production key storage and hosting are decided. Linux only (the maintenance lock).
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { acquireMaintenanceLock } from '../journal/locks';
import { loadDotEnv } from '../load-env';
import { runArchiveCommand } from './archive-command';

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
const db = SqliteDatabase.open(config.databasePath);
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const outcome = await runArchiveCommand(process.argv.slice(2), {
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
  readFile: (p) => readFileSync(p, 'utf8'),
  ownerId: async () => (await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1'))?.user_id ?? null,
  checkOwnerPassword: async (pw) => {
    const row = await db.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1');
    return row ? (await verifyPassword(pw, row.password_hash, config.password.iterations)).ok : false;
  },
  lock: () => {
    const jpath = config.deletionJournal.path;
    if (!jpath || jpath === ':memory:') throw Object.assign(new Error('journal'), { code: 'deletion_journal_not_configured' });
    return acquireMaintenanceLock(jpath, config.databasePath);
  },
  context: (ownerId) => ({ db, userId: ownerId, auditKeys: config.auditKeys, now: new Date() }),
});
rl.close();
await db.close();
process.exit(outcome === 'completed' ? 0 : 1);
