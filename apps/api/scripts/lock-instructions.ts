// Records the version and SHA-256 of each permanent layer in src/assistant/instruction-lock.json.
// A test fails if the code and the lock disagree, so changing the identity, constitution or
// personality profile is always a visible, deliberate step. Refuses if content changed but the
// version did not.
//
// F3: also keeps an APPEND-ONLY history of every locked version (src/assistant/instruction-history.json) and archives
// the exact canonical text of each version (src/assistant/history/<layer>-<version>.txt), so earlier identity versions
// and their provenance are preserved, not overwritten. It refuses to change an existing history entry or archive.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getCoreCanonicals, getCoreLayers } from '../src/assistant/core';

const lockPath = fileURLToPath(new URL('../src/assistant/instruction-lock.json', import.meta.url));
const historyPath = fileURLToPath(new URL('../src/assistant/instruction-history.json', import.meta.url));
const archiveDir = fileURLToPath(new URL('../src/assistant/history/', import.meta.url));
type Lock = Record<string, { version: string; sha256: string }>;
interface HistoryEntry { layer: string; version: string; sha256: string; archive: string; note: string }
const previous: Lock = existsSync(lockPath) ? (JSON.parse(readFileSync(lockPath, 'utf8')) as Lock) : {};
const history: HistoryEntry[] = existsSync(historyPath) ? (JSON.parse(readFileSync(historyPath, 'utf8')) as HistoryEntry[]) : [];
const current = await getCoreLayers();
const canonicals = getCoreCanonicals();
const note = process.env.LOCK_NOTE ?? '';

const problems = current
  .filter((layer) => previous[layer.id]?.version === layer.version && previous[layer.id]?.sha256 !== layer.hash)
  .map((layer) => `${layer.id}: content changed but the version is still ${layer.version}. Bump the version constant first.`);
for (const layer of current) {
  const recorded = history.find((h) => h.layer === layer.id && h.version === layer.version);
  if (recorded && recorded.sha256 !== layer.hash) problems.push(`${layer.id} ${layer.version}: the history already records a different text for this version. History is append-only.`);
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

mkdirSync(archiveDir, { recursive: true });
for (const layer of current) {
  if (history.some((h) => h.layer === layer.id && h.version === layer.version)) continue;
  const archive = `history/${layer.id}-${layer.version}.txt`;
  const path = fileURLToPath(new URL(`../src/assistant/${archive}`, import.meta.url));
  const text = canonicals.find((c) => c.id === layer.id)!.canonical;
  if (existsSync(path) && readFileSync(path, 'utf8') !== text) {
    console.error(`${archive} exists with different content. Archives are never overwritten.`);
    process.exit(1);
  }
  writeFileSync(path, text);
  history.push({ layer: layer.id, version: layer.version, sha256: layer.hash, archive, note });
}
writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`);

const next: Lock = Object.fromEntries(current.map((layer) => [layer.id, { version: layer.version, sha256: layer.hash }]));
writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
for (const layer of current) {
  const before = previous[layer.id];
  const status = !before ? 'new' : before.sha256 === layer.hash ? 'unchanged' : `updated ${before.version} -> ${layer.version}`;
  console.log(`${layer.id.padEnd(13)} v${layer.version}  ${layer.hash.slice(0, 16)}...  ${status}`);
}
