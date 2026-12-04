// Opening the deletion journal on self-hosted Node: its own SQLite file (DELETION_JOURNAL_PATH, in a different directory
// from the database), its own schema (migrations-journal/), its own keys (DELETION_JOURNAL_KEYS).
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateSqlite } from '../db/migrate-node';
import { SqliteDatabase } from '../db/sqlite';
import type { AppConfig } from '../env';
import { DeletionJournal } from './deletion-journal';

export const JOURNAL_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations-journal', import.meta.url));

/** The journal, or null when it is not configured (keys or path missing): deletion is then refused (decision 10). */
export async function openNodeJournal(config: Pick<AppConfig, 'deletionJournal'>, now = new Date()): Promise<DeletionJournal | null> {
  const { keys, path } = config.deletionJournal;
  if (keys.length === 0 || !path) return null;
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = SqliteDatabase.open(path);
  migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
  const journal = new DeletionJournal(db, keys);
  await journal.ensureHead(now);
  return journal;
}
