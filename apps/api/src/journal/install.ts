// P7: SQLite-safe preservation and installation of a deletion journal (Linux only; docs/ENCRYPTION.md section 12).
//
// The journal normally exists as J, J-wal and J-shm (WAL mode). Moving them independently is NOT automatically safe:
// a stale J-wal next to a different J could be applied to it by SQLite and corrupt it. So:
//
//   preserve   the old set is COPIED byte for byte into <dir>/evidence/<id>/ (with SHA-256s, synced) BEFORE anything
//              opens it. A possibly corrupt journal is never opened in place (opening could replay its WAL into it).
//   verify     only a further copy of the preserved files is opened, in a scratch directory.
//   replace    the replacement is created next to J (same directory and filesystem) in rollback-journal mode
//              (journal_mode=DELETE, synchronous=FULL): one file, no WAL. It is closed, checked for side files and
//              synced before installation.
//   install    rename J-wal, J-shm, J (each if present) into evidence/<id>/moved.*, then rename the replacement to J.
//              Side files first, so no stale WAL is ever next to the new J. Each rename is atomic on one filesystem;
//              the directory is synced after each.
//   authority  after a crash, resolveInstall() decides from the files alone (never from times or the state hint):
//              the replacement is authoritative only if it verifies and holds this rebuild's block; the old set is
//              identified by its preserved hashes. Any other combination stops: nothing is deleted or overwritten.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { migrateSqlite } from '../db/migrate-node';
import { SqliteDatabase } from '../db/sqlite';
import type { SessionKey } from '../env';
import { DeletionJournal } from './deletion-journal';
import { fsyncDir } from './locks';
import { JOURNAL_MIGRATIONS_DIR } from './node-journal';

export const SIDE = ['-wal', '-shm'] as const;
export const evidenceDir = (journalPath: string, rebuildId: string) => join(dirname(journalPath), 'evidence', rebuildId);
export const tempPathFor = (journalPath: string, rebuildId: string) => `${journalPath}.rebuild-${rebuildId}.tmp`;

export class InstallError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeSynced(path: string, content: string): void {
  const tmp = `${path}.writing`;
  const fd = openSync(tmp, 'w', 0o400 | 0o200);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

export interface PreservedFile {
  name: string;
  source: string;
  sha256: string;
  size: number;
}

/**
 * Copies J, J-wal and J-shm (those that exist) into the evidence directory, never overwriting (fails if a copy exists),
 * synced, with an evidence.json describing them. Never opens the database. Returns what was preserved.
 */
export function preserveJournalFiles(journalPath: string, rebuildId: string, label: 'original' | 'pre-initialise', keyVersions: string[] = []): PreservedFile[] {
  const dir = evidenceDir(journalPath, rebuildId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out: PreservedFile[] = [];
  for (const suffix of ['', ...SIDE]) {
    const src = `${journalPath}${suffix}`;
    if (!existsSync(src)) continue;
    const name = `${label}.db${suffix}`;
    const dest = join(dir, name);
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
    chmodSync(dest, 0o600); // evidence is readable by the owner only (the directory is 0700)
    syncFile(dest);
    out.push({ name, source: `${basename(journalPath)}${suffix}`, sha256: sha256File(dest), size: readFileSync(dest).length });
  }
  fsyncDir(dir);
  const manifest = join(dir, `${label}.json`);
  if (existsSync(manifest)) throw new InstallError('evidence_exists');
  writeSynced(manifest, JSON.stringify({ rebuildId, label, files: out, keyVersions, preservedAt: new Date().toISOString(), retention: 'until every relevant backup has expired and every investigation is closed; never deleted automatically' }, null, 2));
  return out;
}

/** Records the key versions the preserved evidence depends on (kept configured while the evidence is retained). */
export function evidenceKeyVersions(journalPath: string): string[] {
  const root = join(dirname(journalPath), 'evidence');
  if (!existsSync(root)) return [];
  const versions = new Set<string>();
  for (const id of readdirSync(root)) {
    for (const f of readdirSync(join(root, id))) {
      if (!f.endsWith('.json') || f === 'report-only.json') continue;
      try {
        for (const v of (JSON.parse(readFileSync(join(root, id, f), 'utf8')) as { keyVersions?: string[] }).keyVersions ?? []) versions.add(v);
      } catch {
        versions.add('(unreadable evidence manifest)');
      }
    }
  }
  return [...versions].sort();
}

/** Writes the report-only evidence (ids and reason codes, never content) for investigation. */
export function preserveReportOnly(journalPath: string, rebuildId: string, items: unknown[]): void {
  const dir = evidenceDir(journalPath, rebuildId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'report-only.json');
  if (existsSync(path)) return;
  writeSynced(path, JSON.stringify({ rebuildId, note: 'Report-only evidence: never written to the journal, never replayed. Ids and reason codes only.', items }, null, 2));
}

export type OldJournalState =
  | { state: 'missing' }
  | { state: 'verifies'; keyVersions: string[] }
  | { state: 'key_missing'; keyVersion: string }
  | { state: 'corrupt'; salvage: Awaited<ReturnType<DeletionJournal['verifiedPrefix']>> | null; keyVersions: string[] };

/**
 * Examines the PRESERVED copy (never the original): copies it again into a scratch directory, opens that, verifies.
 * 'verifies' means the recovery must stop and keep the original (decision 8).
 */
export async function examinePreserved(journalPath: string, rebuildId: string, preserved: PreservedFile[], keys: readonly SessionKey[]): Promise<OldJournalState> {
  if (!preserved.some((p) => p.name === 'original.db')) return { state: 'missing' };
  const work = join(evidenceDir(journalPath, rebuildId), '..', '..', `.work-${rebuildId}`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  for (const p of preserved) copyFileSync(join(evidenceDir(journalPath, rebuildId), p.name), join(work, p.name.replace('original', 'copy')));
  let db: SqliteDatabase | null = null;
  try {
    db = SqliteDatabase.open(join(work, 'copy.db'));
    const versions = (await db.all<{ v: string }>('SELECT DISTINCT key_version AS v FROM deletion_journal UNION SELECT key_version FROM deletion_journal_head')).map((r) => r.v);
    const journal = new DeletionJournal(db, keys);
    const missing = versions.find((v) => !keys.some((k) => k.id === v));
    if (missing) return { state: 'key_missing', keyVersion: missing };
    const v = await journal.verify();
    if (v.status === 'verified') return { state: 'verifies', keyVersions: versions };
    return { state: 'corrupt', salvage: await journal.verifiedPrefix(), keyVersions: versions };
  } catch {
    return { state: 'corrupt', salvage: null, keyVersions: [] }; // not readable as a journal at all: nothing salvaged
  } finally {
    await db?.close().catch(() => undefined);
    rmSync(work, { recursive: true, force: true }); // a scratch copy of the preserved files; the evidence stays
  }
}

/** Creates the replacement (rollback-journal mode, never WAL), migrated, with its genesis head under the NEW key. */
export async function createReplacement(journalPath: string, rebuildId: string, keys: readonly SessionKey[], now: Date): Promise<{ db: SqliteDatabase; journal: DeletionJournal; path: string }> {
  const path = tempPathFor(journalPath, rebuildId);
  if (existsSync(path)) throw new InstallError('replacement_exists');
  const db = SqliteDatabase.open(path, { rollbackJournal: true });
  migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
  const journal = new DeletionJournal(db, keys);
  await journal.ensureHead(now);
  return { db, journal, path };
}

/** After the replacement is closed: one file, no side files, synced. */
export function sealReplacement(path: string): void {
  for (const s of [...SIDE, '-journal']) if (existsSync(`${path}${s}`)) throw new InstallError('replacement_has_side_files');
  syncFile(path);
  fsyncDir(dirname(path));
}

/** The installation renames, resumable from any point (each step is skipped if already done). */
export function installReplacement(journalPath: string, rebuildId: string, hint: (phase: string) => void = () => {}): void {
  const dir = evidenceDir(journalPath, rebuildId);
  const temp = tempPathFor(journalPath, rebuildId);
  if (!existsSync(temp)) throw new InstallError('replacement_missing');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [suffix, name] of [['-wal', 'moved.db-wal'], ['-shm', 'moved.db-shm'], ['', 'moved.db']] as const) {
    const src = `${journalPath}${suffix}`;
    if (!existsSync(src)) continue;
    const dest = join(dir, name);
    if (existsSync(dest)) throw new InstallError('unexpected_files');
    hint(`install_move${suffix || '_db'}`);
    renameSync(src, dest);
    fsyncDir(dirname(journalPath));
    fsyncDir(dir);
  }
  hint('install_rename');
  renameSync(temp, journalPath);
  fsyncDir(dirname(journalPath));
}

export type InstallState =
  | { state: 'none' }
  | { state: 'pending'; rebuildId: string }
  | { state: 'installed'; rebuildId: string }
  | { state: 'unexpected'; rebuildId: string; code: string };

/**
 * After an interruption: which file is authoritative? Looks only at the files and their content.
 *   replacement present and J is the old set (by preserved hash) or absent  -> pending (resume the renames)
 *   no replacement, J holds this rebuild's block                            -> installed
 *   anything else (J unknown, replacement unverifiable, old set lost)      -> unexpected (stop)
 * `holdsBlock` checks a database file for this rebuild's verified block (supplied by the caller).
 */
export async function resolveInstall(journalPath: string, holdsBlock: (path: string, rebuildId: string) => Promise<boolean>): Promise<InstallState[]> {
  const dir = dirname(journalPath);
  const prefix = `${basename(journalPath)}.rebuild-`;
  const out: InstallState[] = [];
  const ids = new Set<string>();
  for (const f of readdirSync(dir)) if (f.startsWith(prefix) && f.endsWith('.tmp')) ids.add(f.slice(prefix.length, -'.tmp'.length));
  for (const id of ids) {
    const temp = tempPathFor(journalPath, id);
    const ev = evidenceDir(journalPath, id);
    // Checked BEFORE the replacement is opened: it is a rollback-journal file, so a -wal or -shm beside it is foreign
    // (opening could apply or discard it). Its own -journal is SQLite's crash recovery for that file and is allowed.
    if (SIDE.some((s) => existsSync(`${temp}${s}`))) {
      out.push({ state: 'unexpected', rebuildId: id, code: 'replacement_has_side_files' });
      continue;
    }
    const originalHash = existsSync(join(ev, 'original.json')) ? (JSON.parse(readFileSync(join(ev, 'original.json'), 'utf8')) as { files: PreservedFile[] }).files.find((f) => f.name === 'original.db')?.sha256 ?? null : null;
    const jExists = existsSync(journalPath);
    const jIsOld = jExists && originalHash !== null && sha256File(journalPath) === originalHash;
    const movedOld = existsSync(join(ev, 'moved.db'));
    if (!(await holdsBlock(temp, id).catch(() => false))) {
      out.push({ state: 'unexpected', rebuildId: id, code: 'replacement_unverifiable' });
      continue;
    }
    if (!jExists || jIsOld) {
      // The old J may still be there (renames not started or side files moved), or already moved (only the final
      // rename is left). A J that is neither the old set nor this replacement is unexpected.
      if (!jExists && !movedOld && originalHash !== null) out.push({ state: 'unexpected', rebuildId: id, code: 'old_journal_lost' });
      else out.push({ state: 'pending', rebuildId: id });
    } else out.push({ state: 'unexpected', rebuildId: id, code: 'journal_unknown' });
  }
  return out;
}

/** An unrecorded replacement is never installed: it is moved into the evidence directory (kept, never deleted). */
export function abandonReplacement(journalPath: string, rebuildId: string): void {
  const dir = evidenceDir(journalPath, rebuildId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, 'abandoned-replacement.db');
  if (existsSync(dest)) throw new InstallError('unexpected_files');
  renameSync(tempPathFor(journalPath, rebuildId), dest);
  fsyncDir(dirname(journalPath));
  fsyncDir(dir);
}
