// P6, P8: rebuilding or initialising the deletion journal from evidence, and recovering an interrupted run
// (docs/ENCRYPTION.md section 12, "Recovery"). Linux only; the server stopped; the maintenance lock held by the caller.
//
// Initialise (append to the existing, verified journal):
//   I1 checks + evidence (no write)   I2 journal: begin + entries (ONE transaction)   I3 verify + evidence unchanged
//   I4 audit: rebuild_prepared        I5 journal: end 'completed' (audit_ref = I4)    I6 audit: rebuild_completed
// Rebuild (a new journal file): the same writes go to the replacement file; after its end marker it is closed, sealed
// and installed (install.ts), then I6. A crash anywhere leaves a state the startup gate refuses (deletion paused) until
// `recover` resolves it:
//   R-a  block without end, no prepared            -> audit rebuild_aborted, then end 'aborted' (never replayed)
//   R-b  block without end, prepared matches       -> end 'completed', then rebuild_completed
//   R-c  end 'completed', rebuild_completed missing -> rebuild_completed
//   anything else (duplicates, conflicts, end 'aborted' without its audit entry) -> stop and report; no automatic fix.
// Output and audit metadata are counts and codes only: never deleted content, and never record ids.
import { verifyAuditChain } from '../auth/audit';
import { migrateSqlite } from '../db/migrate-node';
import { SqliteDatabase } from '../db/sqlite';
import type { AppConfig } from '../env';
import { DeletionJournal, type JournalEntry, type RebuiltRow } from './deletion-journal';
import { collectEvidence, type Candidate, type Collected, type CollectInput } from './evidence';
import { abandonReplacement, createReplacement, evidenceKeyVersions, examinePreserved, installReplacement, preserveJournalFiles, preserveReportOnly, resolveInstall, sealReplacement, type OldJournalState } from './install';
import { JOURNAL_MIGRATIONS_DIR } from './node-journal';
import {
  INFERRED_CATEGORIES,
  REBUILD_EVENTS,
  canonical,
  gateCheck,
  manifestOf,
  parseBlocks,
  rebuildAudits,
  validateBlock,
  validateJournalBlocks,
  writeRebuildAudit,
  type BeginMarker,
  type EndMarker,
  type InferredCategory,
} from './rebuild-blocks';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export class RecoveryRefused extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code);
  }
}

export interface RecoveryEnv {
  primary: SqliteDatabase;
  config: Pick<AppConfig, 'deletionJournal' | 'auditKeys'>;
  now: () => Date;
  platform?: NodeJS.Platform;
  /** Test hook: called at every named crash point; throwing there simulates a crash. */
  hook?: (point: string) => void;
}

export type Mode = 'initialise' | 'rebuild';

export interface DryRun {
  mode: Mode;
  confirmed: Record<string, number>;
  inferred: Record<string, number>;
  reportOnly: Record<string, number>;
  conflicts: Record<string, number>;
  byKind: Record<string, number>;
  alreadyJournaled: number;
  droppedIntents: number;
  droppedPriorRebuilt: number;
  oldJournal: string | null;
  /** Inferred categories present (each needs its own typed approval). */
  approvable: InferredCategory[];
}

export interface Plan {
  mode: Mode;
  rebuildId: string;
  ownerId: string;
  collected: Collected;
  dryRun: DryRun;
  /** Initialise: the open journal (rollback-journal mode, exclusively held). */
  journal?: DeletionJournal;
  journalDb?: SqliteDatabase;
  /** Rebuild: the state of the preserved old journal and its salvaged entries. */
  old?: OldJournalState;
  salvaged?: JournalEntry[];
}

const hookAt = (env: RecoveryEnv, point: string) => env.hook?.(point);
const tally = <T>(items: readonly T[], key: (t: T) => string) => items.reduce<Record<string, number>>((acc, i) => ((acc[key(i)] = (acc[key(i)] ?? 0) + 1), acc), {});

export function requireLinux(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'linux') throw new RecoveryRefused('unsupported_platform');
}

async function ownerOf(primary: SqliteDatabase): Promise<string> {
  const row = await primary.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1').catch(() => null);
  if (!row) throw new RecoveryRefused('no_owner');
  return row.user_id;
}

/** Decision 1: no recovery while the audit chain does not verify. */
async function requireAuditVerified(env: RecoveryEnv): Promise<void> {
  const v = await verifyAuditChain(env.primary, env.config.auditKeys).catch(() => null);
  if (!v || v.status !== 'verified') throw new RecoveryRefused('audit_unverified', { status: v?.status ?? 'error' });
}

/**
 * P8: the journal key listed FIRST must be a new version (no entry, head, preserved evidence or earlier rebuild used
 * it); every version that existing entries or retained evidence depend on must still be configured.
 */
async function requireNewKey(env: RecoveryEnv, versionsInUse: readonly string[]): Promise<void> {
  const keys = env.config.deletionJournal.keys;
  const current = keys[0]?.id;
  if (!current) throw new RecoveryRefused('journal_not_configured');
  const configured = (v: string) => keys.some((k) => k.id === v);
  for (const v of versionsInUse) if (!configured(v)) throw new RecoveryRefused('key_version_missing');
  for (const v of evidenceKeyVersions(env.config.deletionJournal.path!)) if (!configured(v)) throw new RecoveryRefused('evidence_key_missing');
  if (versionsInUse.includes(current)) throw new RecoveryRefused('key_version_not_new');
  if ((await rebuildAudits(env.primary)).some((a) => a.metadata['keyVersion'] === current)) throw new RecoveryRefused('key_version_not_new');
}

/** Evidence collected inside one write-locked transaction of the primary database (no writer can change it). */
async function collectLocked(env: RecoveryEnv, input: CollectInput): Promise<Collected> {
  env.primary.raw.exec('BEGIN IMMEDIATE');
  try {
    return await collectEvidence(input);
  } finally {
    env.primary.raw.exec('COMMIT');
  }
}

/**
 * Opens the existing journal for exclusive use: checkpoints its WAL completely and switches it to a rollback journal,
 * which SQLite allows only when no other connection is open. Migrates it to the current format afterwards.
 */
async function openExclusive(path: string): Promise<SqliteDatabase> {
  const db = SqliteDatabase.open(path);
  try {
    const cp = db.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number } | undefined;
    if (!cp || cp.busy !== 0 || cp.log !== cp.checkpointed) throw new RecoveryRefused('journal_in_use');
    const mode = (db.raw.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode: string } | undefined)?.journal_mode;
    if (mode !== 'delete') throw new RecoveryRefused('journal_in_use');
    db.raw.exec('PRAGMA synchronous = FULL');
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error instanceof RecoveryRefused ? error : new RecoveryRefused('journal_in_use');
  }
  return db;
}

function dryRunOf(mode: Mode, c: Collected, old: OldJournalState | null): DryRun {
  const confirmed = c.candidates.filter((x) => x.evidence_class === 'confirmed');
  const inferred = c.candidates.filter((x) => x.evidence_class === 'inferred');
  return {
    mode,
    confirmed: tally(confirmed, (x) => x.category),
    inferred: tally(inferred, (x) => x.category),
    reportOnly: tally(c.reportOnly, (x) => x.category),
    conflicts: tally(c.conflicts, (x) => `${x.kind}:${x.code}`),
    byKind: tally(c.candidates, (x) => `${x.kind}:${x.evidence_class}`),
    alreadyJournaled: c.alreadyJournaled,
    droppedIntents: c.droppedIntents,
    droppedPriorRebuilt: c.droppedPriorRebuilt,
    oldJournal: old?.state ?? null,
    approvable: INFERRED_CATEGORIES.filter((cat) => inferred.some((x) => x.category === cat)),
  };
}

/**
 * I1 (no journal or audit write): every check, the evidence, and the dry run. Preserves files only. Refuses with a code
 * on any failed check; conflicts are refused here too (the dry run is attached so it can still be shown).
 */
export async function prepareRecovery(env: RecoveryEnv, mode: Mode, rebuildId: string = crypto.randomUUID()): Promise<Plan> {
  requireLinux(env.platform);
  const { path } = env.config.deletionJournal;
  if (!path || path === ':memory:' || env.config.deletionJournal.keys.length === 0) throw new RecoveryRefused('journal_not_configured');
  const ownerId = await ownerOf(env.primary);
  if (mode === 'initialise') {
    if (!existsSync(path)) throw new RecoveryRefused('journal_missing');
    const db = await openExclusive(path);
    try {
      // (No write here: the format migration runs only when the owner approves, in executeRecovery.)
      const journal = new DeletionJournal(db, env.config.deletionJournal.keys);
      const head = await db.first<{ key_version: string }>('SELECT key_version FROM deletion_journal_head WHERE id = 1');
      const inUse = [...new Set([...(await journal.entries()).map((e) => e.key_version), ...(head ? [head.key_version] : [])])];
      const missing = inUse.find((v) => !env.config.deletionJournal.keys.some((k) => k.id === v));
      if (missing) throw new RecoveryRefused('key_version_missing');
      const gate = await gateCheck(journal, env.primary, env.config.auditKeys);
      if (gate.code) throw new RecoveryRefused(gate.code === 'audit_unverified' ? 'audit_unverified' : 'journal_not_healthy', { code: gate.code });
      await requireNewKey(env, inUse);
      // Every check passed: before anything can change the file (the format migration included), a byte copy.
      preserveJournalFiles(path, rebuildId, 'pre-initialise', inUse);
      const collected = await collectLocked(env, { db: env.primary, ownerId, now: env.now(), existing: await journal.entries() });
      const plan: Plan = { mode, rebuildId, ownerId, collected, dryRun: dryRunOf(mode, collected, null), journal, journalDb: db };
      if (collected.conflicts.length) throw Object.assign(new RecoveryRefused('evidence_conflict'), { plan });
      return plan;
    } catch (error) {
      await db.close().catch(() => undefined);
      throw error;
    }
  }
  // Rebuild: the old set is copied before anything opens it; only a copy of the copy is examined.
  const preserved = preserveJournalFiles(path, rebuildId, 'original');
  const old = await examinePreserved(path, rebuildId, preserved, env.config.deletionJournal.keys);
  if (old.state === 'verifies') throw new RecoveryRefused('old_journal_verifies');
  if (old.state === 'key_missing') throw new RecoveryRefused('key_version_missing');
  const salvage = old.state === 'corrupt' ? old.salvage : null;
  if (salvage?.unknownKey) throw new RecoveryRefused('key_version_missing');
  await requireAuditVerified(env);
  await requireNewKey(env, old.state === 'corrupt' ? old.keyVersions : []);
  const salvaged = salvage?.entries ?? [];
  const collected = await collectLocked(env, { db: env.primary, ownerId, now: env.now(), salvaged });
  const plan: Plan = { mode, rebuildId, ownerId, collected, dryRun: dryRunOf(mode, collected, old), old, salvaged };
  if (collected.conflicts.length) throw Object.assign(new RecoveryRefused('evidence_conflict'), { plan });
  return plan;
}

/** The rows to write: confirmed, and inferred ONLY in approved categories. Report-only never. Deterministic order. */
function rowsFor(plan: Plan, approved: readonly InferredCategory[], now: string): { entries: RebuiltRow[]; items: Candidate[] } {
  const items = plan.collected.candidates
    .filter((c) => c.evidence_class === 'confirmed' || approved.includes(c.category as InferredCategory))
    .sort((a, b) => a.deleted_at.localeCompare(b.deleted_at) || a.kind.localeCompare(b.kind) || a.record_id.localeCompare(b.record_id));
  return {
    items,
    entries: items.map((c) => ({ kind: c.kind, record_id: c.record_id, owner_id: c.owner_id, phase: 'committed', deleted_at: c.deleted_at, evidence_class: c.evidence_class, category: c.category, evidence: c.evidence, rebuild_id: plan.rebuildId, recorded_at: now, marker: null })),
  };
}

/** Closes what a plan holds open (after a dry run, or a refusal). */
export async function closePlan(plan: Plan | undefined): Promise<void> {
  await plan?.journalDb?.close().catch(() => undefined);
}

export interface RecoveryResult {
  rebuildId: string;
  mode: Mode;
  written: number;
  confirmed: number;
  inferred: number;
  reportOnly: number;
  gate: string | null;
}

/** Writes the block, verifies, records, closes and (rebuild) installs. Throws (a crash) leave deletion paused. */
export async function executeRecovery(env: RecoveryEnv, plan: Plan, approvedInput: readonly InferredCategory[]): Promise<RecoveryResult> {
  requireLinux(env.platform);
  const approved = INFERRED_CATEGORIES.filter((c) => approvedInput.includes(c) && plan.dryRun.approvable.includes(c));
  const path = env.config.deletionJournal.path!;
  const keys = env.config.deletionJournal.keys;
  const now = env.now().toISOString();
  preserveReportOnly(path, plan.rebuildId, plan.collected.reportOnly);
  const { entries, items } = rowsFor(plan, approved, now);
  const manifest = await manifestOf(items);
  const begin: BeginMarker = { v: 1, mode: plan.mode, keyVersion: keys[0]!.id, manifestDigest: manifest.digest, entries: items.length, counts: manifest.counts, approved };
  const beginRow: RebuiltRow = { kind: 'journal_rebuild', record_id: plan.rebuildId, owner_id: plan.ownerId, phase: 'begin', deleted_at: now, evidence_class: null, category: null, evidence: null, rebuild_id: plan.rebuildId, recorded_at: now, marker: canonical(begin) };

  let target: { journal: DeletionJournal; db: SqliteDatabase; temp: boolean };
  if (plan.mode === 'initialise') {
    migrateSqlite(plan.journalDb!, JOURNAL_MIGRATIONS_DIR);
    target = { journal: plan.journal!, db: plan.journalDb!, temp: false };
  }
  else {
    const r = await createReplacement(path, plan.rebuildId, keys, env.now());
    target = { journal: r.journal, db: r.db, temp: true };
  }
  try {
    // I2: begin + entries, one transaction.
    const written = await target.journal.appendRebuilt([beginRow, ...entries]);
    hookAt(env, 'after_block');
    // I3: the whole journal verifies, the block's content matches, and the evidence did not change meanwhile.
    if ((await target.journal.verify()).status !== 'verified') throw new RecoveryRefused('journal_unverified_after_write');
    const block = parseBlocks(await target.journal.entries()).blocks.find((b) => b.rebuildId === plan.rebuildId);
    if (!block) throw new RecoveryRefused('rebuild_block_invalid');
    const again = await collectLocked(env, { db: env.primary, ownerId: plan.ownerId, now: env.now(), ...(plan.mode === 'initialise' ? { existing: (await target.journal.entries()).filter((e) => e.rebuild_id !== plan.rebuildId) } : { salvaged: plan.salvaged ?? [] }) });
    const recheck = await manifestOf(rowsFor({ ...plan, collected: again }, approved, now).items);
    if (recheck.digest !== manifest.digest) throw new RecoveryRefused('evidence_changed');
    hookAt(env, 'after_verify');
    // I4: the audit entry names the block's last row (which exists).
    const last = written.at(-1)!;
    const prepared = await writeRebuildAudit(env.primary, env.config.auditKeys, plan.ownerId, 'prepared', plan.rebuildId, {
      mode: plan.mode, keyVersion: begin.keyVersion, lastSeq: last.seq, lastMac: last.mac, manifestDigest: manifest.digest, entries: items.length, counts: manifest.counts, approved,
      reportOnly: tally(plan.collected.reportOnly, (x) => x.category), oldJournal: plan.old?.state ?? 'in_place',
    }, env.now());
    hookAt(env, 'after_prepared');
    // I5: the end marker names the prepared entry (which exists).
    const endMarker: EndMarker = { v: 1, status: 'completed', auditRef: { seq: prepared.seq, mac: prepared.mac }, manifestDigest: manifest.digest };
    const [end] = await target.journal.appendRebuilt([{ ...beginRow, phase: 'end', recorded_at: env.now().toISOString(), deleted_at: env.now().toISOString(), marker: canonical(endMarker) }]);
    hookAt(env, 'after_end');
    if ((await target.journal.verify()).status !== 'verified') throw new RecoveryRefused('journal_unverified_after_write');
    if (target.temp) {
      await target.db.close();
      sealReplacement(`${path}.rebuild-${plan.rebuildId}.tmp`);
      hookAt(env, 'before_install');
      installReplacement(path, plan.rebuildId, (p) => hookAt(env, p));
      hookAt(env, 'after_install');
    }
    // I6
    await writeRebuildAudit(env.primary, env.config.auditKeys, plan.ownerId, 'completed', plan.rebuildId, { endSeq: end!.seq, endMac: end!.mac }, env.now());
    hookAt(env, 'after_completed');
  } finally {
    await target.db.close().catch(() => undefined);
  }
  const gate = await finalGate(env);
  return {
    rebuildId: plan.rebuildId,
    mode: plan.mode,
    written: items.length,
    confirmed: items.filter((i) => i.evidence_class === 'confirmed').length,
    inferred: items.filter((i) => i.evidence_class === 'inferred').length,
    reportOnly: plan.collected.reportOnly.length,
    gate,
  };
}

/** Opens the installed journal and runs the startup gate (null = deletion may resume). */
async function finalGate(env: RecoveryEnv): Promise<string | null> {
  const db = SqliteDatabase.open(env.config.deletionJournal.path!);
  try {
    migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
    return (await gateCheck(new DeletionJournal(db, env.config.deletionJournal.keys), env.primary, env.config.auditKeys)).code;
  } finally {
    await db.close();
  }
}

export interface RecoverResult {
  actions: string[];
  gate: string | null;
}

/** Holds this rebuild's block, verified? (for the installation's authority decision) */
async function fileHoldsBlock(path: string, rebuildId: string, keys: AppConfig['deletionJournal']['keys']): Promise<boolean> {
  if (!existsSync(path)) return false;
  const db = SqliteDatabase.open(path, { rollbackJournal: true });
  try {
    const j = new DeletionJournal(db, keys);
    if ((await j.verify()).status !== 'verified') return false;
    return parseBlocks(await j.entries()).blocks.some((b) => b.rebuildId === rebuildId);
  } catch {
    return false;
  } finally {
    await db.close().catch(() => undefined);
  }
}

/**
 * `recover`: resolves an interrupted installation, then every open or unrecorded block (R-a, R-b, R-c). Refuses on
 * anything it cannot resolve safely. The audit chain must verify first (decision 1).
 */
export async function recoverJournal(env: RecoveryEnv): Promise<RecoverResult> {
  requireLinux(env.platform);
  const path = env.config.deletionJournal.path;
  if (!path || path === ':memory:' || env.config.deletionJournal.keys.length === 0) throw new RecoveryRefused('journal_not_configured');
  await requireAuditVerified(env);
  const ownerId = await ownerOf(env.primary);
  const actions: string[] = [];
  const keys = env.config.deletionJournal.keys;

  // 1. Interrupted installations (rebuild mode).
  for (const s of await resolveInstall(path, (p, id) => fileHoldsBlock(p, id, keys))) {
    if (s.state === 'unexpected') throw new RecoveryRefused('install_unexpected_files', { code: s.code });
    if (s.state !== 'pending') continue;
    const temp = `${path}.rebuild-${s.rebuildId}.tmp`;
    const prepared = (await rebuildAudits(env.primary)).filter((a) => a.rebuildId === s.rebuildId && a.event === REBUILD_EVENTS.prepared);
    if (prepared.length === 0) {
      // Never recorded, so never installable: kept as evidence, the journal left as it is (the renames start only after
      // the replacement's end marker, which needs the prepared entry). Run the rebuild again.
      abandonReplacement(path, s.rebuildId);
      actions.push('abandoned_replacement');
      continue;
    }
    // The replacement must be closed properly: complete its block first if needed (R-b inside the replacement).
    await recoverBlocksIn(env, temp, ownerId, actions, true, s.rebuildId);
    sealReplacement(`${path}.rebuild-${s.rebuildId}.tmp`);
    installReplacement(path, s.rebuildId);
    actions.push('install_resumed');
  }
  // 2. Blocks in the installed journal. A journal that does not verify (still the corrupt old one, for example after
  // an abandoned replacement) is reported, not repaired: deletion stays paused; run the rebuild again.
  if (!existsSync(path)) return { actions, gate: 'journal_missing' };
  // Checked on a scratch COPY: a possibly corrupt journal is never opened in place (opening could change it).
  if (!(await copyVerifies(path, env.config.deletionJournal.keys))) return { actions, gate: 'journal_failed' };
  await recoverBlocksIn(env, path, ownerId, actions, false);
  return { actions, gate: await finalGate(env) };
}

/** Copies J and its side files into a scratch directory and verifies the copy's chain; the original is not opened. */
async function copyVerifies(path: string, keys: AppConfig['deletionJournal']['keys']): Promise<boolean> {
  const scratch = join(dirname(path), `.check-${crypto.randomUUID()}`);
  mkdirSync(scratch, { mode: 0o700 });
  let db: SqliteDatabase | null = null;
  try {
    for (const s of ['', '-wal', '-shm']) if (existsSync(`${path}${s}`)) copyFileSync(`${path}${s}`, join(scratch, `j.db${s}`));
    db = SqliteDatabase.open(join(scratch, 'j.db'));
    return (await new DeletionJournal(db, keys).verify()).status === 'verified';
  } catch {
    return false;
  } finally {
    await db?.close().catch(() => undefined);
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function recoverBlocksIn(env: RecoveryEnv, file: string, ownerId: string, actions: string[], temp: boolean, onlyId?: string): Promise<void> {
  const db = temp ? SqliteDatabase.open(file, { rollbackJournal: true }) : await openExclusive(file);
  try {
    migrateSqlite(db, JOURNAL_MIGRATIONS_DIR);
    const journal = new DeletionJournal(db, env.config.deletionJournal.keys);
    if ((await journal.verify()).status !== 'verified') throw new RecoveryRefused('journal_unverified');
    const audits = await rebuildAudits(env.primary);
    for (const b of parseBlocks(await journal.entries()).blocks) {
      if (onlyId && b.rebuildId !== onlyId) continue;
      const v = await validateBlock(b, audits);
      if (v.state !== 'invalid') continue;
      const now = env.now().toISOString();
      const endRow = (marker: EndMarker): RebuiltRow => ({ kind: 'journal_rebuild', record_id: b.rebuildId, owner_id: b.begin.owner_id, phase: 'end', deleted_at: now, evidence_class: null, category: null, evidence: null, rebuild_id: b.rebuildId, recorded_at: now, marker: canonical(marker) });
      const P = audits.filter((a) => a.rebuildId === b.rebuildId && a.event === REBUILD_EVENTS.prepared);
      const A = audits.filter((a) => a.rebuildId === b.rebuildId && a.event === REBUILD_EVENTS.aborted);
      if (v.code === 'rebuild_incomplete' && (P.length === 0 || A.length === 1)) {
        // R-a: record the abort first, then close the block with a marker naming that record. Never replayed.
        const ab = await writeRebuildAudit(env.primary, env.config.auditKeys, ownerId, 'aborted', b.rebuildId, { lastSeq: b.last.seq, lastMac: b.last.mac }, env.now());
        hookAt(env, 'recover_after_aborted_audit');
        if (b.beginMarker && b.begin.key_version !== env.config.deletionJournal.keys[0]!.id) throw new RecoveryRefused('key_version_changed');
        await journal.appendRebuilt([endRow({ v: 1, status: 'aborted', auditRef: { seq: ab.seq, mac: ab.mac }, manifestDigest: b.beginMarker?.manifestDigest ?? '' })]);
        actions.push('aborted_block');
      } else if (v.code === 'rebuild_incomplete' && P.length === 1) {
        // R-b: the prepared entry matched the block (validateBlock checks that first), so complete it.
        if (b.begin.key_version !== env.config.deletionJournal.keys[0]!.id) throw new RecoveryRefused('key_version_changed');
        const [end] = await journal.appendRebuilt([endRow({ v: 1, status: 'completed', auditRef: { seq: P[0]!.seq, mac: P[0]!.mac }, manifestDigest: b.beginMarker!.manifestDigest })]);
        hookAt(env, 'recover_after_end');
        if (!temp) await writeRebuildAudit(env.primary, env.config.auditKeys, ownerId, 'completed', b.rebuildId, { endSeq: end!.seq, endMac: end!.mac }, env.now());
        actions.push('completed_block');
      } else if (v.code === 'rebuild_unrecorded' && b.endMarker?.status === 'completed') {
        // R-c
        if (!temp) await writeRebuildAudit(env.primary, env.config.auditKeys, ownerId, 'completed', b.rebuildId, { endSeq: b.end!.seq, endMac: b.end!.mac }, env.now());
        actions.push('recorded_completion');
      } else {
        throw new RecoveryRefused(v.code);
      }
    }
    if (!temp) {
      const report = await validateJournalBlocks(await journal.entries(), await rebuildAudits(env.primary));
      if (!report.ok) throw new RecoveryRefused(report.code!);
    }
  } finally {
    await db.close().catch(() => undefined);
  }
}
