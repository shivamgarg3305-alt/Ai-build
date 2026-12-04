// `npm run security:deletion-journal -w @assistant/api -- <command>` (docs/ENCRYPTION.md section 12). Opens the
// deletion journal exactly as the server does (DELETION_JOURNAL_KEYS, DELETION_JOURNAL_PATH; fail closed):
//   verify                 the whole chain, then the startup gate (audit chain and rebuild blocks): codes only.
//   status                 counts only (entries by phase and kind, key versions in use and needed by evidence).
//   dry-run <initialise|rebuild>, initialise, rebuild, recover
//                          the recovery procedure (journal/recovery-command.ts): Linux only, interactive, the owner's
//                          password, the server stopped. Counts and codes only.
// Never prints record ids, owner ids, deleted content or key values. verify and status never repair anything.
import { existsSync } from 'node:fs';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { loadDotEnv } from '../load-env';
import { createInterface } from 'node:readline';
import { verifyPassword } from '../auth/password';
import { SqliteDatabase } from '../db/sqlite';
import { evidenceKeyVersions } from '../journal/install';
import { acquireMaintenanceLock } from '../journal/locks';
import { openNodeJournal } from '../journal/node-journal';
import { gateCheck } from '../journal/rebuild-blocks';
import { runRecoveryCommand } from '../journal/recovery-command';

const command = process.argv[2];
const RECOVERY = ['dry-run', 'initialise', 'rebuild', 'recover'];
if (command !== 'verify' && command !== 'status' && !RECOVERY.includes(command ?? '')) {
  console.error('Usage: npm run security:deletion-journal -w @assistant/api -- verify | status | dry-run <initialise|rebuild> | initialise | rebuild | recover');
  process.exit(2);
}
if (RECOVERY.includes(command!) && process.platform !== 'linux') {
  console.error('Refused: unsupported_platform (journal recovery is Linux-only).');
  process.exit(3);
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
const { keys, path } = config.deletionJournal;
if (keys.length === 0 || !path) {
  console.error('Not configured: set DELETION_JOURNAL_KEYS and DELETION_JOURNAL_PATH. Until then the server refuses every deletion.');
  process.exit(1);
}
if (RECOVERY.includes(command!)) {
  const mode = (command === 'dry-run' ? process.argv[3] : command) as 'initialise' | 'rebuild' | 'recover';
  if (command === 'dry-run' && mode !== 'initialise' && mode !== 'rebuild') {
    console.error('Usage: ... -- dry-run <initialise|rebuild>');
    process.exit(2);
  }
  if (!existsSync(config.databasePath)) {
    console.error('Refused: no database at the configured DATABASE_PATH.');
    process.exit(1);
  }
  const primary = SqliteDatabase.open(config.databasePath);
  const owner = await primary.first<{ password_hash: string }>('SELECT u.password_hash FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
    if (!muted) process.stdout.write(s);
  };
  const outcome = await runRecoveryCommand(command as 'dry-run' | 'initialise' | 'rebuild' | 'recover', (mode === 'recover' ? 'initialise' : mode), {
    env: { primary, config, now: () => new Date() },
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
    lock: () => acquireMaintenanceLock(path, config.databasePath),
  });
  rl.close();
  await primary.close();
  process.exit(outcome === 'completed' || outcome === 'dry_run' ? 0 : 1);
}
if (path !== ':memory:' && !existsSync(path)) {
  console.error('No journal file at DELETION_JOURNAL_PATH. The server creates it at its first start; nothing was created here.');
  process.exit(1);
}
const journal = (await openNodeJournal(config))!;
const result = await journal.verify();
if (command === 'verify') {
  console.log(`Deletion journal: ${result.status.toUpperCase()} (${result.entries} entries)`);
  for (const f of result.failures) console.log(`  ${f.code}${f.seq === undefined ? '' : ` at entry ${f.seq}`}`);
  let gateCode: string | null = result.status === 'verified' ? null : 'journal_failed';
  if (result.status === 'verified') {
    if (!existsSync(config.databasePath)) gateCode = 'no_primary_database';
    else {
      const primary = SqliteDatabase.open(config.databasePath);
      const gate = await gateCheck(journal, primary, config.auditKeys);
      gateCode = gate.code;
      console.log(`Audit chain: ${gate.audit}; rebuild blocks: ${gate.gate ? `${gate.gate.blocks.length} (${gate.gate.blocks.map((b) => b.state).join(', ') || 'none'})` : 'not checked'}`);
      await primary.close();
    }
  }
  console.log(`Startup gate: ${gateCode ?? 'passes (deletion can resume)'}`);
  if (gateCode) console.log('Deleting stays paused. Follow the deletion-journal runbook; do not edit, repair or delete the journal.');
  process.exit(gateCode ? 1 : 0);
}
const entries = await journal.entries();
const tally = (pick: (e: (typeof entries)[number]) => string) => {
  const m = new Map<string, number>();
  for (const e of entries) m.set(pick(e), (m.get(pick(e)) ?? 0) + 1);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
};
console.log(`Deletion journal: ${result.status} (${result.entries} entries)`);
console.log(`  by phase: ${tally((e) => e.phase)}`);
console.log(`  by kind: ${tally((e) => e.kind)}`);
console.log(`  key versions: ${tally((e) => e.key_version)} (current: ${keys[0]!.id})`);
console.log(`  key versions retained evidence depends on: ${evidenceKeyVersions(path).join(', ') || 'none'} (keep them configured)`);
console.log(`  rebuilt entries: ${entries.filter((e) => e.format === 2 && e.kind !== 'journal_rebuild').length} (by class: ${tally((e) => (e.kind === 'journal_rebuild' ? 'marker' : e.format === 2 ? e.evidence_class ?? '?' : 'live'))})`);
const committed = new Set(entries.filter((e) => e.phase === 'committed').map((e) => `${e.kind}\u0000${e.record_id}\u0000${e.owner_id}`));
const open = entries.filter((e) => e.phase === 'intent' && !committed.has(`${e.kind}\u0000${e.record_id}\u0000${e.owner_id}`)).length;
console.log(`  intents without a committed entry: ${open} (interrupted or refused deletions; a restore re-applies them)`);
process.exit(result.status === 'verified' ? 0 : 1);
