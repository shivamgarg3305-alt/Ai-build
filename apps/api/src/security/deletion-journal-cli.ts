// `npm run security:deletion-journal -w @assistant/api -- verify|status` (docs/ENCRYPTION.md section 12). Opens the
// deletion journal exactly as the server does (DELETION_JOURNAL_KEYS, DELETION_JOURNAL_PATH; fail closed) and:
//   verify  walks the whole chain (every entry's mac and link, no gap, the protected head) and prints the result:
//           counts, failure codes and positions only. Exit 0 verified, 1 failed or not configured.
//   status  prints counts only (entries by phase and by kind, key versions in use). Writes nothing.
// Never prints record ids, owner ids or key values, and never modifies the journal: a journal that fails is reported,
// never repaired (see the deletion-journal runbook).
import { existsSync } from 'node:fs';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { loadDotEnv } from '../load-env';
import { openNodeJournal } from '../journal/node-journal';

const command = process.argv[2];
if (command !== 'verify' && command !== 'status') {
  console.error('Usage: npm run security:deletion-journal -w @assistant/api -- verify|status');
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
const { keys, path } = config.deletionJournal;
if (keys.length === 0 || !path) {
  console.error('Not configured: set DELETION_JOURNAL_KEYS and DELETION_JOURNAL_PATH. Until then the server refuses every deletion.');
  process.exit(1);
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
  if (result.status !== 'verified') console.log('Deleting stays paused. Follow the deletion-journal runbook; do not edit, repair or delete the journal.');
  process.exit(result.status === 'verified' ? 0 : 1);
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
const committed = new Set(entries.filter((e) => e.phase === 'committed').map((e) => `${e.kind}\u0000${e.record_id}\u0000${e.owner_id}`));
const open = entries.filter((e) => e.phase === 'intent' && !committed.has(`${e.kind}\u0000${e.record_id}\u0000${e.owner_id}`)).length;
console.log(`  intents without a committed entry: ${open} (interrupted or refused deletions; a restore re-applies them)`);
process.exit(result.status === 'verified' ? 0 : 1);
