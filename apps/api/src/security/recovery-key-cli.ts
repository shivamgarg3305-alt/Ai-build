// `npm run security:recovery-key -w @assistant/api -- <setup | verify | replace | replace-lost | status>` (F10.3, F10.4).
// HOST-SIDE ONLY, by design (docs/ENCRYPTION.md section 10): the recovery key never crosses the network and never
// enters the web app. It must run in an INTERACTIVE terminal: it refuses when input or output is redirected, so the key
// cannot end up in a file, a pipe or a log. It asks for the owner's account password, and typed secrets are not echoed.
// It prints no key material except the one-time reveal of a NEW recovery key during setup or replace.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { loadServerWrappingKeys } from '../crypto/key-wrapping';
import { keyHierarchyStatus } from '../crypto/key-store';
import { runReplaceCeremony, runReplaceLostCeremony, runSetupCeremony, runVerifyCeremony, type CeremonyDeps, type CeremonyIO } from '../crypto/ceremony';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { loadDotEnv } from '../load-env';

const command = process.argv[2];
if (!['setup', 'verify', 'replace', 'replace-lost', 'status'].includes(command ?? '')) {
  console.error('Usage: npm run security:recovery-key -w @assistant/api -- <setup | verify | replace | replace-lost | status>');
  process.exit(2);
}
if (command !== 'status' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
  console.error('Refused: this must run in an interactive terminal. Input or output is redirected, so a recovery key could be captured.');
  process.exit(1);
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
const db = SqliteDatabase.open(config.databasePath);
const owner = await db.first<{ user_id: string; password_hash: string }>('SELECT b.user_id, u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1');
if (!owner) {
  console.error('Refused: no owner account exists yet.');
  process.exit(1);
}
const ctx = { db, auditKeys: config.auditKeys, userId: owner.user_id, now: new Date(), wrapKeys: await loadServerWrappingKeys(config.contentWrapKeys) };

if (command === 'status') {
  const s = await keyHierarchyStatus(ctx);
  console.log(s.initialised ? `Encryption keys: ${s.healthy ? 'healthy' : `NOT healthy (${s.problem})`}` : 'Encryption keys: not set up');
  for (const v of s.versions) console.log(`  ${v.version}${v.current ? ' (current)' : ''}: server copies ${v.serverWrappers.join(', ') || 'none'}; recovery copy ${v.recoveryCopy ? 'present' : 'MISSING'}`);
  await db.close();
  process.exit(s.initialised && !s.healthy ? 1 : 0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
// While a secret is typed, nothing is echoed (the line editor's output is suppressed).
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
const io: CeremonyIO = {
  write: (text) => process.stdout.write(text),
  prompt: (question, secret) =>
    new Promise((resolve) => {
      process.stdout.write(question);
      muted = secret;
      rl.question('', (answer) => {
        muted = false;
        if (secret) process.stdout.write('\n');
        resolve(answer);
      });
    }),
  clear: () => process.stdout.write('\x1b[2J\x1b[3J\x1b[H'),
};
const deps: CeremonyDeps = {
  ctx,
  io,
  checkOwnerPassword: async (password) => (await verifyPassword(password, owner.password_hash, config.password.iterations)).ok,
};
const outcome =
  command === 'setup' ? await runSetupCeremony(deps)
  : command === 'verify' ? await runVerifyCeremony(deps)
  : command === 'replace' ? await runReplaceCeremony(deps)
  : await runReplaceLostCeremony(deps);
rl.close();
await db.close();
process.exit(outcome === 'completed' ? 0 : 1);
