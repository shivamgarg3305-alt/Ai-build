#!/usr/bin/env node
// R4 (docs/CONTINUITY.md): runs the continuity drills on SYNTHETIC data and records the result.
//
//   npm run continuity:drills -w @assistant/api
//
// The drills are the automated tests that perform them end to end, each in its own temporary installation:
//   1. a new host restored from the backup sets alone (database, journal, server wrapping key and backup key all lost;
//      the offline recovery key used);
//   2. a full restore onto a new host from the archive export alone (plaintext and encrypted, committed targets),
//      export -> import -> export identical, and the archive read with no EVIE code at all;
//   3. the AI provider swapped (and then removed) with the archive intact.
// The record (docs/drills/<date>-continuity-drills.md) lists each drill, its outcome and duration, and the commit it
// ran on. Nothing real is touched: no real data, provider, host or account.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const api = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(api, '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'evie-drills-'));
const out = join(scratch, 'result.json');
const DRILLS = [
  { file: 'test/f10-backup-restore.test.ts', name: 'R4 drill', title: 'New host from the backup sets alone (everything else lost)' },
  { file: 'test/r4-archive.test.ts', name: 'full restore onto a new host', title: 'New host from the archive export alone' },
  { file: 'test/r4-archive.test.ts', name: 'independent of EVIE', title: 'The archive read without EVIE (Node built-ins only)' },
  { file: 'test/r4-drills.test.ts', name: 'swapping the AI provider', title: 'AI provider swapped, then removed, with the archive intact' },
];
const files = [...new Set(DRILLS.map((d) => d.file))];
const pattern = DRILLS.map((d) => d.name).join('|');
const run = spawnSync('npx', ['vitest', 'run', ...files, '-t', pattern, '--reporter=json', `--outputFile=${out}`], { cwd: api, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
if (!existsSync(out)) {
  console.error('The drills could not run:', run.stderr.slice(-2000));
  process.exit(1);
}
const result = JSON.parse(readFileSync(out, 'utf8'));
rmSync(scratch, { recursive: true, force: true });
const tests = result.testResults.flatMap((f) => f.assertionResults.map((a) => ({ file: f.name.slice(f.name.indexOf('test/')), name: a.fullName, status: a.status, ms: Math.round(a.duration ?? 0) })));
const ran = tests.filter((t) => t.status !== 'skipped' && t.status !== 'pending');
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim() !== '';
const date = new Date().toISOString();
const rows = DRILLS.map((d) => {
  const mine = ran.filter((t) => t.file === d.file && t.name.includes(d.name));
  const status = mine.length === 0 ? 'NOT RUN' : mine.every((t) => t.status === 'passed') ? 'PASSED' : 'FAILED';
  return { ...d, status, tests: mine };
});
const allPassed = rows.every((r) => r.status === 'PASSED');
const md = [
  `# Continuity drills, ${date.slice(0, 10)}`,
  '',
  `Recorded by \`npm run continuity:drills -w @assistant/api\` at ${date}, on commit \`${commit}\`${dirty ? ' (with uncommitted changes)' : ''}. **Synthetic data only**; temporary installations on one machine; stand-in AI providers. No real data, host, provider or account was used.`,
  '',
  `**Result: ${allPassed ? 'all drills passed' : 'NOT all drills passed'}.**`,
  '',
  '| Drill | Result | Tests | Time |',
  '| --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.title} | ${r.status} | ${r.tests.length} | ${(r.tests.reduce((n, t) => n + t.ms, 0) / 1000).toFixed(1)} s |`),
  '',
  '## Tests run',
  '',
  ...ran.map((t) => `- ${t.status === 'passed' ? 'passed' : t.status.toUpperCase()}: \`${t.file}\`: ${t.name}`),
  '',
  'What these drills do not prove: a restore onto a different hosting provider (no host is chosen: gate H), a swap to a real different AI provider (gate G-AI), or behaviour on Cloudflare Workers and D1 (unsupported for backup and restore).',
  '',
].join('\n');
const file = join(repo, 'docs', 'drills', `${date.slice(0, 10)}-continuity-drills.md`);
writeFileSync(file, md);
console.log(`${allPassed ? 'All drills passed' : 'NOT all drills passed'}: ${rows.map((r) => `${r.title}: ${r.status}`).join('; ')}.`);
console.log(`Recorded in docs/drills/${date.slice(0, 10)}-continuity-drills.md`);
process.exit(allPassed ? 0 : 1);
