// `npm run security:encryption -w @assistant/api -- status | start | run [--batches N] | verify | rollback | rekey [--batches N]` (F10.10a; rekey: F10.12 Stage C preparation part 3, re-keys keyed hashes in 'verified' without changing the state).
// Reversible activation of encrypted storage, SYNTHETIC development data only (crypto/activation.ts). Linux only; an
// interactive terminal, the owner's password and a typed confirmation for every state-changing command; the server
// stopped. There is no commit, no plaintext purge and no key destruction. Output: identifiers and counts only.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { attachContentKeys } from '../crypto/dual-write';
import { SqliteDatabase } from '../db/sqlite';
import { runEncryptionCommand, type Command } from '../crypto/activation';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { acquireMaintenanceLock } from '../journal/locks';
import { loadDotEnv } from '../load-env';

const command = process.argv[2] as Command;
if (!['status', 'start', 'run', 'verify', 'rollback', 'rekey'].includes(command)) {
  console.error('Usage: npm run security:encryption -w @assistant/api -- status | start | run [--batches N] | verify | rollback | rekey [--batches N]');
  process.exit(2);
}
if (process.platform !== 'linux') {
  console.error('Refused: unsupported_platform (activation of encrypted storage is Linux-only).');
  process.exit(3);
}
const batchesArg = process.argv.indexOf('--batches');
const maxBatches = batchesArg > 0 ? Number(process.argv[batchesArg + 1]) : undefined;
if (maxBatches !== undefined && (!Number.isInteger(maxBatches) || maxBatches < 1)) {
  console.error('Refused: --batches must be a positive whole number.');
  process.exit(2);
}
loadDotEnv();
let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
if (!existsSync(config.databasePath)) {
  console.error('Refused: no database at the configured DATABASE_PATH.');
  process.exit(1);
}
const journalPath = config.deletionJournal.path;
if (!journalPath || journalPath === ':memory:') {
  console.error('Refused: the deletion journal is not configured (DELETION_JOURNAL_KEYS, DELETION_JOURNAL_PATH).');
  process.exit(1);
}
const primary = SqliteDatabase.open(config.databasePath);
attachContentKeys(primary, config.contentWrapKeys);
const owner = await primary.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1');
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const outcome = await runEncryptionCommand(command, {
  env: { primary, config, now: () => new Date(), ...(maxBatches ? { maxBatches } : {}) },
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
  checkOwnerPassword: async (pw) => (owner ? (await verifyPassword(pw, owner.password_hash, config.password.iterations)).ok : false),
  lock: () => acquireMaintenanceLock(journalPath, config.databasePath),
});
rl.close();
await primary.close();
process.exit(outcome === 'completed' ? 0 : 1);
