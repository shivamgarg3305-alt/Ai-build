// `npm run security:keys -w @assistant/api`: validates the key configuration exactly as the server does at startup
// (fail closed: exit 1 with the problem, never the value) and reports, per key set, the configured version ids and how
// many stored records depend on each, so a retirement can be checked BEFORE a key is removed. Prints no secret values.
// Read-only: it opens the database only to count, and only if the file exists.
import { existsSync } from 'node:fs';
import { SqliteDatabase } from '../db/sqlite';
import { loadConfig } from '../env';
import { ConfigError } from '../errors';
import { loadDotEnv } from '../load-env';
import { keyReport } from './status';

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

const db = existsSync(config.databasePath) ? SqliteDatabase.open(config.databasePath) : null;
if (!db) console.log(`(No database at the configured DATABASE_PATH: dependency counts are 0.)`);
const report = db
  ? await keyReport(db, config)
  : await keyReport({ driver: 'sqlite', all: async () => [], first: async () => null, run: async () => ({ changes: 0 }), batch: async () => {}, ping: async () => {} }, config);
for (const key of report) {
  console.log(`\n${key.name}: ${key.configured ? 'configured' : key.ephemeral ? 'TEMPORARY (test mode only)' : key.required ? 'MISSING' : 'not set'}`);
  console.log(`  ${key.purpose}`);
  for (const v of key.versions) console.log(`  - ${v.id}${v.current ? ' (current: signs new records)' : ''}: ${v.inUse} stored record(s) depend on it`);
  for (const m of key.missingVersions) console.log(`  ! ${m.id}: NOT configured, but ${m.inUse} stored record(s) name it`);
}
console.log('\nConfiguration is valid. No secret values were printed.');
await db?.close();
