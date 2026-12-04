import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Database, SqlStatement, SqlValue } from './types';

/** Node-only adapter built on the node:sqlite module (Node >= 22.13). */
export class SqliteDatabase implements Database {
  readonly driver = 'sqlite' as const;

  private constructor(readonly raw: DatabaseSync) {}

  /**
   * Opens (creating if needed) a database. WAL by default. `rollbackJournal`: never WAL (a single file, synchronous
   * FULL), for a deletion-journal replacement that is renamed into place (journal/install.ts).
   */
  static open(path: string, options: { rollbackJournal?: boolean } = {}): SqliteDatabase {
    if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
    const raw = new DatabaseSync(path);
    raw.exec(options.rollbackJournal ? 'PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;' : 'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    return new SqliteDatabase(raw);
  }

  /**
   * F10.11: a read-only connection (never writes, never checkpoints, never changes the journal mode on close), for
   * snapshots of a live database (VACUUM INTO reads through its WAL) and for examining evidence copies.
   */
  static openReadOnly(path: string): SqliteDatabase {
    return new SqliteDatabase(new DatabaseSync(path, { readOnly: true }));
  }

  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as unknown as T[];
  }

  async first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return (this.raw.prepare(sql).get(...(params as SQLInputValue[])) as unknown as T | undefined) ?? null;
  }

  async run(sql: string, params: SqlValue[] = []): Promise<{ changes: number }> {
    const result = this.raw.prepare(sql).run(...(params as SQLInputValue[]));
    return { changes: Number(result.changes) };
  }

  async batch(statements: SqlStatement[]): Promise<void> {
    this.raw.exec('BEGIN');
    try {
      for (const { sql, params = [] } of statements) {
        this.raw.prepare(sql).run(...(params as SQLInputValue[]));
      }
      this.raw.exec('COMMIT');
    } catch (error) {
      this.raw.exec('ROLLBACK');
      throw error;
    }
  }

  async ping(): Promise<void> {
    this.raw.prepare('SELECT 1').get();
  }

  async close(): Promise<void> {
    this.raw.close();
  }
}
