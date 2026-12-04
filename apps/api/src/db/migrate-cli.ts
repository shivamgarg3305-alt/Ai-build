import { fileURLToPath } from 'node:url';
import { loadDotEnv } from '../load-env';
import { loadConfig } from '../env';
import { SqliteDatabase } from './sqlite';
import { migrateSqlite, RebuildRefused } from './migrate-node';

loadDotEnv();
const config = loadConfig(process.env);
const db = SqliteDatabase.open(config.databasePath);
const dir = fileURLToPath(new URL('../../migrations', import.meta.url));
let result: ReturnType<typeof migrateSqlite>;
try {
  result = migrateSqlite(db, dir);
} catch (error) {
  // F10.12 Stage B: a table-rebuild migration needs the maintenance command (backup first, server stopped).
  if (!(error instanceof RebuildRefused)) throw error;
  console.error(`Refused: ${error.message}`);
  await db.close();
  process.exit(1);
}
const { applied, skipped } = result;
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'No pending migrations.');
if (skipped.length) console.log(`Already applied: ${skipped.join(', ')}`);
await db.close();
