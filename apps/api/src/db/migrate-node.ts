import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from './sqlite';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * F10.12 Stage B: how a TABLE-REBUILD migration (a file whose first line is `-- evie:rebuild`) may run.
 *   'fresh'         nothing else: allowed only when this same call created the database (no _migrations row before),
 *                   so there is no data at risk;
 *   'staging'       a restore's decrypted staging copy (F10.11: under the maintenance lock, from a verified backup);
 *   'host_command'  the maintenance command (security:schema-migrate): server stopped (maintenance lock), owner
 *                   password, a verified backup taken immediately before.
 * Any other caller (db:migrate, the server) is refused before anything is written.
 */
export interface MigrationOptions {
  rebuild?: { authorised: 'staging' | 'host_command'; hook?: (point: string) => void };
}

export class RebuildRefused extends Error {
  constructor(
    readonly code: string,
    readonly detail: string = '',
  ) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.name = 'RebuildRefused';
  }
}

interface Directives {
  tables: string[];
  replace: string[];
  add: string[];
  /** Objects that disappear (automatic indexes of constraints the rebuild removes). */
  drop: string[];
  addColumns: string[];
}

/** The `-- evie:` header lines of a rebuild migration. */
export function rebuildDirectives(sql: string): Directives | null {
  const lines = sql.split('\n');
  if (lines[0]?.trim() !== '-- evie:rebuild') return null;
  const list = (key: string) =>
    lines
      .filter((l) => l.startsWith(`-- evie:${key} `))
      .flatMap((l) => l.slice(`-- evie:${key} `.length).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
  return { tables: list('tables'), replace: list('replace'), add: list('add'), drop: list('drop'), addColumns: list('add-columns') };
}

/**
 * Applies the numbered .sql files in `dir` in filename order, once each, each
 * inside its own transaction. Progress is tracked in the _migrations table.
 * (On Cloudflare D1 use `wrangler d1 migrations apply`, which reads the same files. A rebuild migration needs the
 * guarded path below and is not supported there.)
 */
export function migrateSqlite(db: SqliteDatabase, dir: string, options: MigrationOptions = {}): MigrationResult {
  const { raw } = db;
  raw.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(
    (raw.prepare('SELECT name FROM _migrations').all() as unknown as { name: string }[]).map((row) => row.name),
  );
  const fresh = done.size === 0;
  const files = readdirSync(dir)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  const result: MigrationResult = { applied: [], skipped: [] };
  for (const file of files) {
    if (done.has(file)) {
      result.skipped.push(file);
      continue;
    }
    const sql = readFileSync(join(dir, file), 'utf8');
    const rebuild = rebuildDirectives(sql);
    if (rebuild) {
      if (!fresh && !options.rebuild) throw new RebuildRefused('rebuild_requires_maintenance_command', `${file}: run npm run security:schema-migrate`);
      runRebuild(db, file, sql, rebuild, options.rebuild?.hook);
      result.applied.push(file);
      continue;
    }
    raw.exec('BEGIN');
    try {
      raw.exec(sql);
      raw.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
      raw.exec('COMMIT');
    } catch (error) {
      raw.exec('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    result.applied.push(file);
  }
  return result;
}

// ---- the guarded rebuild path (F10.12 Stage B, decision D2) --------------------------------------------------------

interface SchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}
interface Snapshot {
  objects: Map<string, SchemaObject>;
  columns: Map<string, { name: string; type: string }[]>;
  rows: Map<string, number>;
  /** table -> column -> sha256 over [rowid, value] in rowid order. */
  digests: Map<string, Map<string, string>>;
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

function snapshot(db: SqliteDatabase): Snapshot {
  const { raw } = db;
  const objects = new Map<string, SchemaObject>();
  for (const o of raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_stat%' ORDER BY name").all() as unknown as SchemaObject[]) objects.set(o.name, o);
  const columns = new Map<string, { name: string; type: string }[]>();
  const rows = new Map<string, number>();
  const digests = new Map<string, Map<string, string>>();
  for (const t of [...objects.values()].filter((o) => o.type === 'table' && !o.name.startsWith('sqlite_') && o.name !== '_migrations')) {
    const cols = (raw.prepare(`PRAGMA table_info(${q(t.name)})`).all() as unknown as { name: string; type: string }[]).map((c) => ({ name: c.name, type: c.type }));
    columns.set(t.name, cols);
    const hashes = cols.map(() => createHash('sha256'));
    let n = 0;
    const stmt = raw.prepare(`SELECT rowid AS __rid, ${cols.map((c) => q(c.name)).join(', ')} FROM ${q(t.name)} ORDER BY rowid`);
    for (const r of stmt.iterate() as Iterable<Record<string, unknown>>) {
      n++;
      cols.forEach((c, i) => hashes[i]!.update(`${JSON.stringify([r['__rid'], typeof r[c.name] === 'bigint' ? String(r[c.name]) : r[c.name] instanceof Uint8Array ? Buffer.from(r[c.name] as Uint8Array).toString('base64') : (r[c.name] ?? null)])}\n`));
    }
    rows.set(t.name, n);
    digests.set(t.name, new Map(cols.map((c, i) => [c.name, hashes[i]!.digest('hex')])));
  }
  return { objects, columns, rows, digests };
}

/** Every difference between the two snapshots that the migration's directives do not declare (empty = verified). */
export function unexpectedDifferences(before: Snapshot, after: Snapshot, d: Directives): string[] {
  const problems: string[] = [];
  const rebuilt = new Set(d.tables);
  const replaced = new Set(d.replace);
  const added = new Set(d.add);
  const addCols = new Map<string, string[]>();
  for (const tc of d.addColumns) {
    const [t, c] = tc.split('.');
    addCols.set(t!, [...(addCols.get(t!) ?? []), c!]);
  }
  for (const [name, o] of before.objects) {
    if (name === '_migrations') continue;
    const now = after.objects.get(name);
    if (d.drop.includes(name)) {
      if (now) problems.push(`declared dropped but present: ${name}`);
      continue;
    }
    if (!now) {
      problems.push(`missing ${o.type} ${name}`);
      continue;
    }
    if (now.type !== o.type || now.tbl_name !== o.tbl_name) problems.push(`moved ${o.type} ${name}`);
    const changeAllowed = (o.type === 'table' && rebuilt.has(name)) || replaced.has(name);
    if (!changeAllowed && now.sql !== o.sql) problems.push(`changed ${o.type} ${name}`);
    if (replaced.has(name) && now.sql === o.sql) problems.push(`declared replaced but unchanged: ${name}`);
  }
  for (const name of after.objects.keys()) if (!before.objects.has(name) && !added.has(name)) problems.push(`unexpected new object ${name}`);
  for (const name of added) if (!after.objects.has(name)) problems.push(`declared new object missing: ${name}`);
  for (const name of rebuilt) {
    const o = after.objects.get(name);
    if (!o || o.type !== 'table') problems.push(`rebuilt table missing: ${name}`);
  }
  for (const [t, cols] of before.columns) {
    const now = after.columns.get(t);
    if (!now) continue; // reported above
    const extra = addCols.get(t) ?? [];
    const expected = [...cols.map((c) => c.name), ...extra];
    if (JSON.stringify(now.map((c) => c.name)) !== JSON.stringify(expected)) problems.push(`columns of ${t} differ`);
    for (const c of cols) if (now.find((x) => x.name === c.name)?.type !== c.type) problems.push(`type of ${t}.${c.name} differs`);
    if (after.rows.get(t) !== before.rows.get(t)) problems.push(`row count of ${t} differs`);
    for (const c of cols) if (after.digests.get(t)?.get(c.name) !== before.digests.get(t)?.get(c.name)) problems.push(`data of ${t}.${c.name} (or its rowids) differs`);
  }
  return problems;
}

function runRebuild(db: SqliteDatabase, file: string, sql: string, d: Directives, hook?: (point: string) => void): void {
  const { raw } = db;
  // Foreign-key enforcement can only be switched off OUTSIDE a transaction (inside one the pragma is a no-op). With it
  // on, dropping a parent table runs an implicit DELETE that would fail, or silently apply ON DELETE SET NULL /
  // CASCADE to child rows. legacy_alter_table keeps triggers of OTHER tables untouched while a table is renamed away.
  raw.exec('PRAGMA foreign_keys = OFF');
  raw.exec('PRAGMA legacy_alter_table = ON');
  try {
    const fk = (raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
    const legacy = (raw.prepare('PRAGMA legacy_alter_table').get() as { legacy_alter_table: number }).legacy_alter_table;
    if (fk !== 0 || legacy !== 1) throw new RebuildRefused('rebuild_pragmas_not_set', file);
    raw.exec('BEGIN IMMEDIATE');
    try {
      hook?.('begin');
      const before = snapshot(db);
      const preFk = raw.prepare('PRAGMA foreign_key_check').all();
      if (preFk.length > 0) throw new RebuildRefused('foreign_key_check_failed_before', file);
      // Steps are separated by `-- evie:step <name>` lines so a crash between any two can be tested.
      for (const part of sql.split(/^-- evie:step .*$/m)) {
        raw.exec(part);
        hook?.('step');
      }
      const after = snapshot(db);
      const problems = unexpectedDifferences(before, after, d);
      // A declared new column starts empty in every existing row.
      for (const tc of d.addColumns) {
        const [t, c] = tc.split('.');
        if ((raw.prepare(`SELECT COUNT(*) AS n FROM ${q(t!)} WHERE ${q(c!)} IS NOT NULL`).get() as { n: number }).n > 0) problems.push(`new column ${tc} not empty`);
      }
      if (problems.length > 0) throw new RebuildRefused('rebuild_verification_failed', problems.slice(0, 20).join('; '));
      if (raw.prepare('PRAGMA foreign_key_check').all().length > 0) throw new RebuildRefused('foreign_key_check_failed', file);
      const check = raw.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
      if (check.length !== 1 || check[0]!.integrity_check !== 'ok') throw new RebuildRefused('integrity_check_failed', file);
      hook?.('before_commit');
      raw.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
      raw.exec('COMMIT');
    } catch (error) {
      raw.exec('ROLLBACK');
      if (error instanceof RebuildRefused) throw error;
      throw new RebuildRefused('rebuild_failed', `${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    raw.exec('PRAGMA legacy_alter_table = OFF');
    raw.exec('PRAGMA foreign_keys = ON');
  }
}
