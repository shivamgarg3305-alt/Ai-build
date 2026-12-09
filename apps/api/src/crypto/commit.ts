// F10.12 Stage C part 4: the IRREVERSIBLE encryption commitment and plaintext purge (`npm run security:commit -w
// @assistant/api`). docs/ENCRYPTION.md, "Stage C part 4". Owner-approved; SYNTHETIC DEVELOPMENT DATA ONLY until the
// owner decides otherwise for real data.
//
// Everything runs under ONE maintenance lock held from the first check to the last (the server cannot start, and is
// not running: the lock refuses while it is), so no application write can happen during the commitment or the purge.
//
//   1  the owner's password; the offline recovery key (checked read-only against every key version and the canary)
//   2  the typed confirmation
//   3  a fresh encrypted backup of exactly the current state, verified end to end (database and journal sets)
//   4  the commitment preflight (crypto/preflight.ts), run UNDER this lock after that backup: every check must pass
//   5  rechecked immediately before: the audit head is still the backup's; no commitment; state verified
//   6  write-ahead commitment: the journal marker (generation 1, naming the current audit head), then ONE audited primary
//      batch with the commitment row and the audit record of the marker; both sides must then agree ('committed')
//   7  the purge (explicit inventory below), in conditional, verified, audited batches; resumable
//   8  verification: no plaintext left in the inventory, every copy and keyed hash verifies from the copies alone (part 2),
//      keyed hashes on the current versions, integrity, foreign keys, owner isolation, audit chain, journal gate
//   9  'encryption.purge_completed'; then remnants: WAL checkpoint, VACUUM (secure_delete during the purge) and a byte
//      scan of the database files for every decrypted value of 8 bytes or more
//   10 a post-commitment backup, verified (the anchor that keeps any older backup from being restored: part 2)
//
// Crashes: before 6 nothing irreversible happened. Between the journal marker and the primary batch the marker is
// PENDING (part 2): running the command again completes the primary half, only if the database is still exactly the
// state the marker names and a verified backup of that state exists. After 6, running it again resumes the purge.
// Every failed check stops with a code and changes nothing further; nothing is ever silently continued.
//
// What this does NOT do: retire or remove any key, recovery material or backup; touch any copy outside the primary
// database (older backups stay, encrypted, refused by restore; exports already given out are outside its reach).
import { readFileSync, existsSync } from 'node:fs';
import { verifyAuditChain, withAuditChain } from '../auth/audit';
import { SqliteDatabase } from '../db/sqlite';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { SessionKey } from '../env';
import type { HeldLock } from '../journal/locks';
import { DeletionJournal } from '../journal/deletion-journal';
import { openNodeJournal } from '../journal/node-journal';
import { gateCheck } from '../journal/rebuild-blocks';
import { createBackup, readSet, verifyBackup, type BackupEnv } from './backup';
import { BackupError } from './backup-format';
import { commitmentVerdict, pendingMarkerOf, recordMarkerInDatabase, writeJournalMarker } from './commitment';
import { CryptoError } from './content-crypto';
import { FIELD_REGISTRY, hashesNotOnCurrentVersion, isCommitted, readEncryptedField, verifyBackfill, type EncryptedFieldSpec } from './encrypted-storage';
import { checkRecoveryKeyReadOnly, loadKeyHierarchy, type KeyHierarchy } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';
import { commitmentPreflight } from './preflight';

export const COMMIT_CONFIRM = 'COMMIT ENCRYPTION AND PURGE PLAINTEXT';
export const PURGE_EVENTS = { progress: 'encryption.purge_progress', completed: 'encryption.purge_completed' } as const;

/**
 * The derived plaintext purged with its source (explicit inventory). Each is set to NULL in the same conditional
 * statement as its source column, once that source has no plaintext left.
 */
export const DERIVED_PURGE: readonly { table: string; column: string; source: string }[] = [
  { table: 'memories', column: 'search_text', source: 'content' },
  { table: 'life_entities', column: 'search_text', source: 'title' },
  { table: 'integration_records', column: 'content_hash', source: 'title' },
  { table: 'action_requests', column: 'payload_hash', source: 'payload' },
];
/**
 * Also in the inventory, on their own rules:
 *   action_approvals.payload_hash    NULL where the approval carries its keyed hash (payload_mac binds it alone)
 *   exchange_requests.request_hash   cleared ONLY by the 7-day retention rule (owner decision 1); younger ones stay
 *                                    until retention clears them (the application does so at each claim)
 * The encrypted fields themselves: FIELD_REGISTRY (32 columns). Nothing else is touched.
 */

export class PurgeStopped extends Error {
  constructor(readonly code: 'not_committed' | 'foreign_owner' | 'copy_missing' | 'copy_unreadable' | 'copy_mismatch' | 'row_changed', readonly table: string, readonly column: string, readonly rowIds: string[]) {
    super(`purge stopped: ${code}`);
    this.name = 'PurgeStopped';
  }
}

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('invalid identifier');
  return name;
};
const tablesOf = () => [...new Set(FIELD_REGISTRY.map((f) => f.table))];
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
/** An erased record's tombstone: '' or '{}' with no copy (never purged, never a copy). */
const isTombstone = (plain: string | null, ct: string | null) => ct === null && (plain === '' || plain === '{}');

interface PurgeContext {
  db: Database;
  auditKeys: readonly SessionKey[];
  userId: string;
  now: Date;
}

async function auditedBatch(ctx: PurgeContext, event: string, metadata: Record<string, unknown>, statements: SqlStatement[]): Promise<void> {
  await withAuditChain(ctx.db, ctx.auditKeys, async (link) => ({
    statements: [...statements, (await link.insert({ userId: ctx.userId, event, entityType: 'encryption_storage', entityId: ctx.userId, metadata }, ctx.now)).statement],
    result: undefined,
  }));
}

/**
 * The purge. Only on a committed database. Per row, ONE conditional statement: every encrypted column whose plaintext is
 * non-empty is set to NULL, but only after its copy has been decrypted under its full binding and found byte-identical
 * to the plaintext; the statement applies only if every column and copy is still as read. Derived plaintext of the
 * row goes in the same statement once its source has no plaintext left. Each batch's statements and its progress entry
 * are one atomic audited batch. A missing, unreadable or different copy, a foreign owner, or a row that changed
 * meanwhile (impossible under the lock, so treated as a fault) STOPS the purge; nothing of that batch is written.
 * Resumable: rows already purged no longer match.
 */
export async function purgePlaintext(ctx: PurgeContext, keys: KeyHierarchy, options: { batchSize?: number; hook?: (point: string) => void } = {}): Promise<{ purged: Record<string, number>; batches: number }> {
  if (!(await isCommitted(ctx.db))) throw new PurgeStopped('not_committed', '', '', []);
  const batchSize = options.batchSize ?? 200;
  const purged: Record<string, number> = {};
  let batches = 0;
  const count = (name: string, n: number) => n > 0 && (purged[name] = (purged[name] ?? 0) + n);
  for (const table of tablesOf()) {
    const specs = FIELD_REGISTRY.filter((f) => f.table === table);
    const derived = DERIVED_PURGE.filter((d) => d.table === table);
    const base = specs[0]!;
    const cols = [
      ...specs.flatMap((s) => [`${ident(s.column)} AS "p_${s.column}"`, `${ident(s.ctColumn)} AS "c_${s.column}"`, `${s.versionColumn ? ident(s.versionColumn) : 'NULL'} AS "v_${s.column}"`]),
      ...derived.map((d) => `${ident(d.column)} AS "d_${d.column}"`),
    ];
    const pending = [
      ...specs.map((s) => `(${ident(s.column)} IS NOT NULL AND ${ident(s.column)} <> '' AND NOT (${ident(s.column)} = '{}' AND ${ident(s.ctColumn)} IS NULL))`),
      ...derived.map((d) => `(${ident(d.column)} IS NOT NULL AND ${ident(d.column)} <> '')`),
    ].join(' OR ');
    let last = 0;
    for (;;) {
      const rows = await ctx.db.all<Record<string, unknown>>(
        `SELECT rowid AS rid, ${ident(base.idColumn)} AS rowId, ${ident(base.ownerColumn)} AS ownerId, ${cols.join(', ')} FROM ${ident(table)} WHERE rowid > ? AND (${pending}) ORDER BY rid LIMIT ?`,
        [last, batchSize],
      );
      if (rows.length === 0) break;
      last = Number(rows.at(-1)!['rid']);
      const writes: SqlStatement[] = [];
      const planned: { rid: number; columns: string[] }[] = [];
      for (const row of rows) {
        const rowId = String(row['rowId']);
        if (str(row['ownerId']) !== keys.ownerId) throw new PurgeStopped('foreign_owner', table, '', [rowId]);
        const sets: string[] = [];
        const guards: string[] = [];
        const params: SqlValue[] = [];
        const nullAfter = new Set<string>();
        for (const s of specs) {
          const plain = str(row[`p_${s.column}`]);
          const ct = str(row[`c_${s.column}`]);
          if (plain === null) nullAfter.add(s.column);
          if (plain === null || plain === '' || isTombstone(plain, ct)) continue;
          if (ct === null) throw new PurgeStopped('copy_missing', table, s.column, [rowId]);
          let value: string;
          try {
            value = await readEncryptedField(keys, s as EncryptedFieldSpec, { rowId, ownerId: keys.ownerId, recordVersion: row[`v_${s.column}`] === null ? null : Number(row[`v_${s.column}`]) }, ct);
          } catch {
            throw new PurgeStopped('copy_unreadable', table, s.column, [rowId]);
          }
          if (value !== plain) throw new PurgeStopped('copy_mismatch', table, s.column, [rowId]);
          sets.push(`${ident(s.column)} = NULL`);
          guards.push(`${ident(s.column)} IS ? COLLATE BINARY`, `${ident(s.ctColumn)} IS ?`);
          params.push(plain, ct);
          nullAfter.add(s.column);
        }
        for (const d of derived) {
          const v = str(row[`d_${d.column}`]);
          if (v === null || v === '' || !nullAfter.has(d.source)) continue;
          sets.push(`${ident(d.column)} = NULL`);
          guards.push(`${ident(d.column)} IS ? COLLATE BINARY`);
          params.push(v);
        }
        if (sets.length === 0) continue;
        writes.push({ sql: `UPDATE ${ident(table)} SET ${sets.join(', ')} WHERE rowid = ? AND ${guards.join(' AND ')}`, params: [Number(row['rid']), ...params] });
        planned.push({ rid: Number(row['rid']), columns: sets.map((x) => x.split(' ')[0]!) });
      }
      if (writes.length === 0) continue;
      await auditedBatch(ctx, PURGE_EVENTS.progress, { table, rows: writes.length }, writes);
      // Every planned statement must have landed (under the lock nothing else writes): otherwise stop.
      const changed: string[] = [];
      for (const p of planned) {
        const now = await ctx.db.first<Record<string, unknown>>(`SELECT ${base.idColumn} AS id, ${p.columns.map((c) => `${ident(c)} AS "${c}"`).join(', ')} FROM ${ident(table)} WHERE rowid = ?`, [p.rid]);
        if (!now || p.columns.some((c) => now[c] !== null)) changed.push(String(now?.['id'] ?? p.rid));
      }
      if (changed.length) throw new PurgeStopped('row_changed', table, '', changed);
      for (const p of planned) for (const c of p.columns) count(`${table}.${c}`, 1);
      batches++;
      options.hook?.('purge_after_batch');
    }
  }
  // Approvals bound by their keyed hash alone; exchange requests past retention.
  const approvals = await ctx.db.all<{ rid: number; h: string }>('SELECT rowid AS rid, payload_hash AS h FROM action_approvals WHERE payload_hash IS NOT NULL AND payload_mac IS NOT NULL AND user_id = ? ORDER BY rowid', [keys.ownerId]);
  if (approvals.length) {
    await auditedBatch(ctx, PURGE_EVENTS.progress, { table: 'action_approvals', rows: approvals.length }, approvals.map((a) => ({ sql: 'UPDATE action_approvals SET payload_hash = NULL WHERE rowid = ? AND payload_hash IS ? AND payload_mac IS NOT NULL', params: [a.rid, a.h] })));
    count('action_approvals.payload_hash', approvals.length);
    batches++;
  }
  const ts = ctx.now.toISOString();
  const expired = await ctx.db.all<{ rid: number }>(
    'SELECT rowid AS rid FROM exchange_requests WHERE request_hash IS NOT NULL AND request_hash_cleared_at IS NULL AND user_id = ? AND julianday(?) >= julianday(updated_at) + 7 ORDER BY rowid',
    [keys.ownerId, ts],
  );
  if (expired.length) {
    await auditedBatch(ctx, PURGE_EVENTS.progress, { table: 'exchange_requests', rows: expired.length }, expired.map((e) => ({ sql: 'UPDATE exchange_requests SET request_hash = NULL, request_hash_cleared_at = ? WHERE rowid = ? AND request_hash IS NOT NULL AND request_hash_cleared_at IS NULL', params: [ts, e.rid] })));
    count('exchange_requests.request_hash', expired.length);
    batches++;
  }
  return { purged, batches };
}

/**
 * Plaintext left in the inventory, per column (0 everywhere after a complete purge). `retained` counts the unkeyed
 * exchange-request hashes still inside their 7-day retention (kept by owner decision 1; not a failure).
 */
export async function remainingPlaintext(db: Database, now: Date): Promise<{ remaining: Record<string, number>; retained: number }> {
  const remaining: Record<string, number> = {};
  const add = (k: string, n: number) => n > 0 && (remaining[k] = n);
  for (const s of FIELD_REGISTRY) {
    // ('{}' is the fixed erasure tombstone of metadata and details: no content. Erasure after commitment still writes it,
    // with its copy, by design (part 1); it is never plaintext to purge or report.)
    add(`${s.table}.${s.column}`, (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ident(s.table)} WHERE ${ident(s.column)} IS NOT NULL AND ${ident(s.column)} <> '' AND ${ident(s.column)} <> '{}'`))!.n);
  }
  for (const d of DERIVED_PURGE) add(`${d.table}.${d.column}`, (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ident(d.table)} WHERE ${ident(d.column)} IS NOT NULL AND ${ident(d.column)} <> ''`))!.n);
  add('action_approvals.payload_hash', (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM action_approvals WHERE payload_hash IS NOT NULL'))!.n);
  const ts = now.toISOString();
  add('exchange_requests.request_hash', (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_requests WHERE request_hash IS NOT NULL AND julianday(?) >= julianday(updated_at) + 7', [ts]))!.n);
  const retained = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM exchange_requests WHERE request_hash IS NOT NULL AND julianday(?) < julianday(updated_at) + 7', [ts]))!.n;
  return { remaining, retained };
}

export interface PurgeVerification {
  ok: boolean;
  /** Check id -> failure code (empty when ok). */
  failures: Record<string, string>;
  remaining: Record<string, number>;
  retained: number;
  values: number;
  purgedValues: number;
}

/** Step 8: everything that must hold after the purge (codes and counts only). */
export async function verifyPurged(db: Database, journal: DeletionJournal, keys: KeyHierarchy, auditKeys: readonly SessionKey[], now: Date): Promise<PurgeVerification> {
  const failures: Record<string, string> = {};
  const { remaining, retained } = await remainingPlaintext(db, now);
  if (Object.keys(remaining).length) failures['plaintext'] = 'plaintext_remaining';
  const v = await verifyBackfill({ db, auditKeys, userId: keys.ownerId, now }, keys, { promote: false });
  if (!v.ok || !v.committed) failures['encrypted_records'] = v.committed ? 'verification_failed' : 'not_committed';
  if (Object.keys(await hashesNotOnCurrentVersion(db, keys)).length) failures['keyed_hash_versions'] = 'older_key_version_present';
  if ((await db.first<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check !== 'ok') failures['integrity'] = 'integrity_check_failed';
  if ((await db.all('PRAGMA foreign_key_check')).length) failures['foreign_keys'] = 'foreign_key_check_failed';
  if ((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM owner_binding'))!.n !== 1) failures['owner_isolation'] = 'owner_binding';
  for (const t of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map((r) => r.name)) {
    const c = (await db.all<{ name: string }>(`PRAGMA table_info("${t}")`)).map((x) => x.name);
    if (c.includes('user_id') && (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id IS NOT NULL AND user_id <> ?`, [keys.ownerId]))!.n > 0) failures['owner_isolation'] = `foreign_rows_${t}`;
  }
  if ((await verifyAuditChain(db, auditKeys)).status !== 'verified') failures['audit_chain'] = 'audit_unverified';
  const gate = await gateCheck(journal, db, auditKeys);
  if (gate.code) failures['deletion_journal'] = `deletion_journal_${gate.code}`;
  const verdict = await commitmentVerdict(db, await journal.entries());
  if (verdict.state !== 'committed') failures['commitment_evidence'] = verdict.code ?? `commitment_state_${verdict.state}`;
  return { ok: Object.keys(failures).length === 0, failures, remaining, retained, values: v.fields.reduce((n, f) => n + f.verified, 0), purgedValues: v.fields.reduce((n, f) => n + f.purged, 0) };
}

/**
 * Encrypted fields whose value is ALSO held, by design, in a readable column outside the inventory, and so excluded from
 * the byte scan (reported, never silently): the mock provider's own synthetic credential table
 * (integration_mock_credentials.ref, classified R in ENCRYPTION.md section 8: it stands in for the external provider's
 * side and holds no personal data). Purging it is outside this stage's boundary.
 */
export const BYTE_SCAN_EXEMPT: ReadonlySet<string> = new Set(['integration_connections.credential_ref']);

/** Every decrypted value of at least `min` bytes (for the byte scan; held in memory only, never written or printed). */
async function decryptedValues(db: Database, keys: KeyHierarchy, min = 8): Promise<{ values: Buffer[]; short: number; exempt: number }> {
  const values: Buffer[] = [];
  let short = 0;
  let exempt = 0;
  for (const s of FIELD_REGISTRY) {
    const version = s.versionColumn ? ident(s.versionColumn) : 'NULL';
    for (const r of await db.all<{ id: string; owner: string; v: number | null; ct: string }>(`SELECT ${ident(s.idColumn)} AS id, ${ident(s.ownerColumn)} AS owner, ${version} AS v, ${ident(s.ctColumn)} AS ct FROM ${ident(s.table)} WHERE ${ident(s.ctColumn)} IS NOT NULL`)) {
      const value = await readEncryptedField(keys, s, { rowId: String(r.id), ownerId: String(r.owner), recordVersion: r.v === null ? null : Number(r.v) }, r.ct);
      const b = Buffer.from(value, 'utf8');
      if (BYTE_SCAN_EXEMPT.has(`${s.table}.${s.column}`)) exempt++;
      else if (b.length >= min) values.push(b);
      else short++;
    }
  }
  return { values, short, exempt };
}

/** The byte scan: how many of the values occur anywhere in the given files (0 after a clean purge and VACUUM). */
export function byteScan(paths: readonly string[], values: readonly Buffer[]): number {
  const files = paths.filter((p) => existsSync(p)).map((p) => readFileSync(p));
  return values.filter((v) => files.some((f) => f.indexOf(v) !== -1)).length;
}

/** Step 9: remnants in the database file: WAL checkpointed and truncated, the file rebuilt (VACUUM), checkpointed again. */
export async function scrubRemnants(db: SqliteDatabase): Promise<void> {
  await db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  await db.run('VACUUM');
  await db.run('PRAGMA wal_checkpoint(TRUNCATE)');
}

// ---- the host command ------------------------------------------------------------------------------------------------

export interface CommitCommandDeps {
  env: BackupEnv;
  interactive: boolean;
  io: { write(text: string): void; prompt(question: string, secret: boolean): Promise<string> };
  checkOwnerPassword(password: string): Promise<boolean>;
  lock(): HeldLock;
  decodeRecoveryKey(text: string): Promise<Uint8Array>;
  batchSize?: number;
}
export type CommitOutcome = 'completed' | 'refused' | 'cancelled' | 'stopped';

class Refused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export async function runCommitCommand(deps: CommitCommandDeps): Promise<CommitOutcome> {
  const { io, env } = deps;
  const refuse = (code: string) => (io.write(`Refused: ${code}\n`), 'refused' as const);
  if ((env.platform ?? process.platform) !== 'linux') return refuse('unsupported_platform');
  if (!deps.interactive) return refuse('not_interactive');
  const jpath = env.config.deletionJournal.path;
  if (!jpath || jpath === ':memory:') return refuse('deletion_journal_not_configured');
  if (!existsSync(env.config.databasePath)) return refuse('no_database');
  let lock: HeldLock;
  try {
    lock = deps.lock();
  } catch (error) {
    return refuse((error as { code?: string }).code ?? 'lock_failed');
  }
  let recoveryKey: Uint8Array | null = null;
  let db: SqliteDatabase | null = null;
  let journal: DeletionJournal | null = null;
  const closeAll = async () => {
    await db?.close().catch(() => undefined);
    await (journal?.db as SqliteDatabase | undefined)?.close().catch(() => undefined);
    db = null;
    journal = null;
  };
  try {
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    const typed = await io.prompt('Offline recovery key (hidden; required): ', true);
    if (!typed.trim()) return refuse('recovery_key_required');
    try {
      recoveryKey = await deps.decodeRecoveryKey(typed);
    } catch {
      return refuse('recovery_key_wrong');
    }
    const owner = await ownerOf(env);
    const wrapKeys = await loadServerWrappingKeys(env.config.contentWrapKeys).catch(() => []);
    if (wrapKeys.length === 0) return refuse('wrapping_key_not_configured');

    // Where are we? (read only)
    const state = await (async () => {
      const ro = SqliteDatabase.openReadOnly(env.config.databasePath);
      const jro = SqliteDatabase.openReadOnly(jpath);
      try {
        try {
          await checkRecoveryKeyReadOnly({ db: ro, userId: owner }, recoveryKey!);
        } catch {
          throw new Refused('recovery_key_wrong');
        }
        return await commitmentVerdict(ro, await new DeletionJournal(jro, env.config.deletionJournal.keys).entries());
      } finally {
        await ro.close();
        await jro.close();
      }
    })();

    if (state.state === 'inconsistent') return refuse(state.code ?? 'commitment_evidence_inconsistent');
    if (state.state === 'none') {
      io.write('This COMMITS encrypted storage and PURGES the plaintext of every encrypted field and its derived copies from the primary database. It cannot be undone.\n');
      io.write('Before: a fresh verified backup and the full preflight, under this lock. Keys, recovery material and existing backups are kept.\n');
      if ((await io.prompt(`Type "${COMMIT_CONFIRM}" to continue: `, false)) !== COMMIT_CONFIRM) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
      lock.update({ phase: 'commit_backup' });
      env.hook?.('commit_before_backup');
      const backup = await createBackup(env);
      await verifyBackup(env, 'primary', backup.primary.id, recoveryKey);
      await verifyBackup(env, 'journal', backup.journal.id, recoveryKey);
      io.write(`Backup ${backup.primary.id}: verified.\n`);
      lock.update({ phase: 'commit_preflight' });
      const report = await commitmentPreflight(env, { recoveryKey });
      if (!report.ready) {
        for (const c of report.checks.filter((x) => x.status !== 'passed')) io.write(`  ${c.status.toUpperCase()} ${c.id}${c.code ? ` (${c.code})` : ''}\n`);
        return refuse('preflight_not_ready');
      }
      io.write('Preflight: every check passed (under this lock).\n');
      db = SqliteDatabase.open(env.config.databasePath);
      journal = (await openNodeJournal(env.config))!;
      // Rechecked immediately before: nothing changed since the backup the preflight accepted.
      const head = await db.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1');
      const manifest = readSet(env, 'primary', backup.primary.id).manifest;
      if (head?.seq !== manifest['audit']?.headSeq || head?.mac !== manifest['audit']?.headMac) throw new Refused('changed_since_backup');
      if (await isCommitted(db)) throw new Refused('already_committed');
      if ((await db.first<{ state: string }>('SELECT state FROM encryption_state WHERE id = 1'))?.state !== 'verified') throw new Refused('state_not_verified');
      if ((await commitmentVerdict(db, await journal.entries())).state !== 'none') throw new Refused('commitment_evidence_changed');
      lock.update({ phase: 'commit_marker' });
      env.hook?.('commit_before_marker');
      const marker = await writeJournalMarker(db, journal, env.now());
      env.hook?.('commit_after_marker');
      await recordMarkerInDatabase(db, env.config.auditKeys, env.now(), marker);
      env.hook?.('commit_after_commit');
      io.write(`Committed: ${marker.commitmentId} (generation 1). Commitment is irreversible from here.\n`);
    } else if (state.state === 'pending') {
      io.write('An interrupted commitment was found: the journal holds its marker, the database does not yet record it.\n');
      if ((await io.prompt(`Type "${COMMIT_CONFIRM}" to complete it: `, false)) !== COMMIT_CONFIRM) return (io.write('Cancelled: nothing changed.\n'), 'cancelled');
      await completePending(env, recoveryKey);
      db = SqliteDatabase.open(env.config.databasePath);
      journal = (await openNodeJournal(env.config))!;
      const marker = pendingMarkerOf(await journal.entries());
      if (!marker || marker.generation !== 1) throw new Refused('commitment_marker_pending_not_generation_1');
      await recordMarkerInDatabase(db, env.config.auditKeys, env.now(), marker);
      io.write(`Committed: ${marker.commitmentId} (generation 1, completed after an interruption).\n`);
    } else {
      io.write('Encryption is already committed: resuming the purge and its verification.\n');
      db = SqliteDatabase.open(env.config.databasePath);
      journal = (await openNodeJournal(env.config))!;
      const gate = await gateCheck(journal, db, env.config.auditKeys);
      if (gate.code) throw new Refused(`deletion_journal_${gate.code}`);
    }

    // Committed, both sides agreeing.
    const verdict = await commitmentVerdict(db!, await journal!.entries());
    if (verdict.state !== 'committed') throw new Refused(verdict.code ?? 'commitment_not_established');
    const keys = await loadKeyHierarchy({ db: db!, userId: owner, wrapKeys });
    lock.update({ phase: 'purge' });
    await db!.run('PRAGMA secure_delete = ON');
    const ctx = { db: db!, auditKeys: env.config.auditKeys, userId: owner, now: env.now() };
    const result = await purgePlaintext(ctx, keys, { ...(deps.batchSize ? { batchSize: deps.batchSize } : {}), ...(env.hook ? { hook: env.hook } : {}) });
    for (const [c, n] of Object.entries(result.purged)) io.write(`  ${c}: ${n} purged\n`);
    lock.update({ phase: 'purge_verify' });
    const v = await verifyPurged(db!, journal!, keys, env.config.auditKeys, env.now());
    if (!v.ok) {
      for (const [k, code] of Object.entries(v.failures)) io.write(`  FAILED ${k} (${code})\n`);
      return (io.write('Stopped: verification after the purge failed. Commitment stays; nothing further was done. Investigate.\n'), 'stopped');
    }
    if (!(await db!.first(`SELECT id FROM audit_logs WHERE event = ? LIMIT 1`, [PURGE_EVENTS.completed]))) {
      await auditedBatch(ctx, PURGE_EVENTS.completed, { purged: result.purged, verifiedValues: v.values, purgedValues: v.purgedValues, retainedRequestHashes: v.retained }, []);
    }
    env.hook?.('commit_before_scrub');
    lock.update({ phase: 'purge_remnants' });
    await scrubRemnants(db!);
    const scan = await decryptedValues(db!, keys);
    const found = byteScan([env.config.databasePath, `${env.config.databasePath}-wal`], scan.values);
    scan.values.forEach((b) => b.fill(0));
    if (found > 0) return (io.write(`Stopped: ${found} value(s) still found in the database files after VACUUM. Investigate.\n`), 'stopped');
    io.write(`Remnants: WAL checkpointed, file rebuilt; byte scan of ${scan.values.length} values: none found (${scan.short} values under 8 bytes not scanned; ${scan.exempt} mock credential reference(s) also held by the mock provider's own table, outside the purge boundary).\n`);
    await closeAll();
    lock.update({ phase: 'commit_anchor_backup' });
    const anchor = await createBackup(env);
    await verifyBackup(env, 'primary', anchor.primary.id, recoveryKey);
    await verifyBackup(env, 'journal', anchor.journal.id, recoveryKey);
    io.write(`Post-commitment backup ${anchor.primary.id}: verified. Older backups are kept (encrypted; restore refuses them now).\n`);
    io.write(`Done: committed and purged. Verified ${v.values} values from their copies alone; unkeyed request hashes still inside their 7-day retention: ${v.retained}.\n`);
    return 'completed';
  } catch (error) {
    if (error instanceof PurgeStopped) return (io.write(`Stopped: ${error.code}${error.table ? ` in ${error.table}${error.column ? `.${error.column}` : ''}` : ''}; rows: ${error.rowIds.slice(0, 20).join(', ')}. Nothing of that batch was written.\n`), 'stopped');
    const code = error instanceof Refused || error instanceof BackupError || error instanceof CryptoError ? error.code : 'interrupted';
    io.write(`Refused: ${code}\n`);
    return 'refused';
  } finally {
    recoveryKey?.fill(0);
    await closeAll();
    lock.release();
  }
}

async function ownerOf(env: BackupEnv): Promise<string> {
  const ro = SqliteDatabase.openReadOnly(env.config.databasePath);
  try {
    const o = await ro.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
    if (!o) throw new Refused('no_owner');
    return o.user_id;
  } finally {
    await ro.close();
  }
}

/**
 * Completing an interrupted commitment (marker written, database half not): only if every preflight check passes except
 * exactly the ones the pending marker itself causes, and a verified backup holds EXACTLY this database state with the
 * journal exactly one entry (that marker) behind.
 */
async function completePending(env: BackupEnv, recoveryKey: Uint8Array): Promise<void> {
  const report = await commitmentPreflight(env, { recoveryKey });
  const allowed: Record<string, string> = { deletion_journal: 'deletion_journal_commitment_marker_pending', commitment_evidence: 'commitment_marker_pending', backup: 'journal_backup_not_current' };
  for (const c of report.checks) if (c.status !== 'passed' && allowed[c.id] !== c.code) throw new Refused(`preflight_${c.id}_${c.code ?? c.status}`);
  const ro = SqliteDatabase.openReadOnly(env.config.databasePath);
  const jro = SqliteDatabase.openReadOnly(env.config.deletionJournal.path!);
  try {
    const head = (await ro.first<{ seq: number; mac: string }>('SELECT seq, mac FROM audit_chain_head WHERE id = 1'))!;
    const entries = await new DeletionJournal(jro, env.config.deletionJournal.keys).entries();
    const marker = pendingMarkerOf(entries)!;
    const { listBackups } = await import('./backup');
    const match = listBackups(env, 'primary')
      .filter((b) => b.complete)
      .map((b) => ({ b, m: readSet(env, 'primary', b.id).manifest }))
      .filter(({ m }) => m['audit']?.headSeq === head.seq && m['audit']?.headMac === head.mac)
      .at(-1);
    if (!match) throw new Refused('no_backup_of_this_state');
    const jm = readSet(env, 'journal', match.b.id).manifest['journal']?.['head'];
    if (marker.entry.seq !== Number(jm?.seq) + 1 || marker.entry.prev_mac !== jm?.mac) throw new Refused('journal_not_one_marker_ahead_of_backup');
    await verifyBackup(env, 'primary', match.b.id, recoveryKey);
    await verifyBackup(env, 'journal', match.b.id, recoveryKey);
  } finally {
    await ro.close();
    await jro.close();
  }
}
