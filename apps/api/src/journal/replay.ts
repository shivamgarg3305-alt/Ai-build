// Re-applying journaled deletions to a database restored from an older backup (docs/ENCRYPTION.md section 14 step 3).
// A building block only: the restore procedure itself (and its commit-stage dependencies) is a later stage.
//
//   1. The whole journal is verified first. A journal that does not verify re-applies NOTHING (fail closed): a
//      tampered or truncated journal cannot be trusted to say what was deleted.
//   2. Selected: every 'committed' entry made at or after the backup time, and EVERY 'intent' (a deletion that was
//      started may have been applied, or may have been interrupted; either way the owner asked for it). One application
//      per (kind, record, owner), in journal order.
//   3. Only the bound owner's entries are applied; any other owner's entry is counted and left alone.
//   4. Each deletion runs through the same domain function as the original (the same erasure, the same audit event in
//      the restored database's chain) on a replay handle, so re-applying does not append to the journal again.
//   5. Idempotent: a record that is already erased counts as already applied; a record the backup never had counts as
//      not present. Re-running after an interruption is safe. Any other error stops the run (reported, not skipped).
import type { Database } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { deleteConversation } from '../assistant/conversations';
import { removePreference } from '../assistant/store';
import { deleteProviderRecords, deleteRecord } from '../integrations/service';
import { deleteEntity, deleteLink } from '../life/graph';
import { deleteItem } from '../library/library';
import { deleteGoalReview } from '../life/goals';
import { deleteReminder } from '../notifications/reminders';
import { deleteMemory, rejectCandidate } from '../memory/vault';
import { verifyAuditChain } from '../auth/audit';
import { isCommitmentMarker, journalIntegrityFailed, replayHandle, type DeletionJournal, type JournalEntry, type JournalFailureCode } from './deletion-journal';
import { parseBlocks, rebuildAudits, validateJournalBlocks } from './rebuild-blocks';

export interface ReplayTarget {
  /** The restored primary database (with its content keys attached, as the app builds it). */
  db: Database;
  auditKeys: readonly SessionKey[];
  /** The owner this database is bound to: only their entries are applied. */
  ownerId: string;
  forcedOff?: readonly EmergencySwitchName[];
  /**
   * The audit chain that records the journal's rebuild blocks (P9). Defaults to the target database. A restore of a
   * backup OLDER than a rebuild must pass the chain of the database it replaces (or a newer verified backup): without
   * the rebuild's audit entries the block is not proven complete and replay refuses entirely.
   */
  auditSource?: Database;
}

export interface ReplayReport {
  status: 'completed' | 'failed';
  /** Entries in the journal. */
  entries: number;
  /** Distinct deletions selected for re-application. */
  selected: number;
  applied: number;
  alreadyApplied: number;
  notPresent: number;
  otherOwner: number;
  /** Of `selected`: rebuilt entries (always re-applied), by evidence class. */
  rebuiltConfirmed: number;
  rebuiltInferred: number;
  /** When status is 'failed': where it stopped (codes and positions only, never content). */
  failure?: { seq: number; code: string };
}

export class JournalReplayRefused extends Error {
  constructor(readonly failures: { code: JournalFailureCode | string; seq?: number }[]) {
    super('deletion journal failed verification: nothing was re-applied');
  }
}

/**
 * The entries to re-apply, one per deletion, in journal order:
 *   live (format 1)   committed at or after `after`, and every intent
 *   rebuilt           ALWAYS (whatever the backup time), but only entries of blocks in `completedBlocks` (valid,
 *                     completed, audited); never markers, never aborted or incomplete blocks
 */
export function selectForReplay(entries: readonly JournalEntry[], after: Date, completedBlocks: ReadonlySet<string> = new Set()): JournalEntry[] {
  const since = after.toISOString();
  const chosen = new Map<string, JournalEntry>();
  for (const e of entries) {
    if (e.kind === 'journal_rebuild') continue;
    if (isCommitmentMarker(e)) continue; // F10.12: a commitment marker is never a deletion
    if ((e.format ?? 1) === 2) {
      if (!e.rebuild_id || !completedBlocks.has(e.rebuild_id)) continue;
    } else if (e.phase === 'committed' && e.deleted_at < since) continue;
    const key = JSON.stringify([e.kind, e.record_id, e.owner_id]);
    if (!chosen.has(key)) chosen.set(key, e);
  }
  return [...chosen.values()].sort((a, b) => a.seq - b.seq);
}

type Outcome = 'applied' | 'already_applied' | 'not_present';

async function statusOf(db: Database, table: string, id: string, ownerId: string): Promise<string | null | undefined> {
  const row = await db.first<{ status: string | null }>(`SELECT status FROM ${table} WHERE id = ? AND user_id = ?`, [id, ownerId]);
  return row === null ? undefined : row.status;
}

async function applyOne(target: ReplayTarget, db: Database, e: JournalEntry): Promise<Outcome> {
  const now = new Date();
  const ctx = { db, auditKeys: target.auditKeys, userId: e.owner_id, now, forcedOff: target.forcedOff ?? [] };
  switch (e.kind) {
    case 'memory':
    case 'memory_candidate': {
      const status = await statusOf(db, 'memories', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted' || status === 'rejected') return 'already_applied';
      // A candidate rejected by the owner is rejected again; anything else they removed is erased.
      if (e.kind === 'memory_candidate' && status === 'candidate') await rejectCandidate(ctx, e.record_id);
      else await deleteMemory(ctx, e.record_id);
      return 'applied';
    }
    case 'life_entity': {
      const status = await statusOf(db, 'life_entities', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteEntity(ctx, e.record_id);
      return 'applied';
    }
    case 'life_link': {
      const status = await statusOf(db, 'life_links', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteLink(ctx, e.record_id);
      return 'applied';
    }
    case 'integration_record': {
      const status = await statusOf(db, 'integration_records', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteRecord(ctx, e.record_id);
      return 'applied';
    }
    case 'integration_records_provider':
      // Only records that existed when the owner deleted them (created at or before the entry).
      return (await deleteProviderRecords(ctx, e.record_id, { createdUpTo: e.deleted_at })) > 0 ? 'applied' : 'already_applied';
    case 'conversation':
      return (await deleteConversation(db, e.owner_id, e.record_id, now)) ? 'applied' : 'not_present';
    case 'preference':
      return (await removePreference(db, e.owner_id, e.record_id, now)) ? 'applied' : 'not_present';
    case 'library_item': {
      const status = await statusOf(db, 'library_items', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteItem(ctx, e.record_id);
      return 'applied';
    }
    case 'goal_review': {
      const status = await statusOf(db, 'goal_reviews', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteGoalReview(ctx, e.record_id);
      return 'applied';
    }
    case 'reminder': {
      const status = await statusOf(db, 'owner_reminders', e.record_id, e.owner_id);
      if (status === undefined) return 'not_present';
      if (status === 'deleted') return 'already_applied';
      await deleteReminder(ctx, e.record_id);
      return 'applied';
    }
    default:
      throw Object.assign(new Error('not a deletion'), { code: 'not_a_deletion' });
  }
}

/**
 * Verifies the journal, then re-applies to `target.db` every journaled deletion of the bound owner made at or after
 * `after` (the backup's time), and every intent. Throws JournalReplayRefused (nothing applied) if the journal does
 * not verify. Returns counts only.
 */
export async function replayDeletions(target: ReplayTarget, journal: DeletionJournal, after: Date): Promise<ReplayReport> {
  const verification = await journal.verify();
  if (verification.status !== 'verified') throw new JournalReplayRefused(verification.failures);
  const entries = await journal.entries();
  // The entries read must be exactly the verified chain (no append slipped in between, unverified).
  if (entries.length !== verification.entries) throw journalIntegrityFailed();
  // P9: rebuild blocks are trusted only when complete and recorded in a VERIFIED audit chain; any invalid block (or a
  // chain that does not verify, when the journal has blocks) refuses the whole replay.
  const completed = new Set<string>();
  if (parseBlocks(entries).blocks.length > 0 || entries.some((e) => (e.format ?? 1) === 2)) {
    const source = target.auditSource ?? target.db;
    const audit = await verifyAuditChain(source, target.auditKeys).catch(() => null);
    if (!audit || audit.status !== 'verified') throw new JournalReplayRefused([{ code: 'audit_unverified' }]);
    const gate = await validateJournalBlocks(entries, await rebuildAudits(source));
    if (!gate.ok) throw new JournalReplayRefused([{ code: gate.code! }]);
    for (const b of gate.blocks) if (b.state === 'completed') completed.add(b.rebuildId);
  }
  const selected = selectForReplay(entries, after, completed);
  const report: ReplayReport = {
    status: 'completed', entries: entries.length, selected: selected.length, applied: 0, alreadyApplied: 0, notPresent: 0, otherOwner: 0,
    rebuiltConfirmed: selected.filter((e) => e.evidence_class === 'confirmed').length,
    rebuiltInferred: selected.filter((e) => e.evidence_class === 'inferred').length,
  };
  const db = replayHandle(target.db);
  for (const e of selected) {
    if (e.owner_id !== target.ownerId) {
      report.otherOwner++;
      continue;
    }
    let outcome: Outcome;
    try {
      outcome = await applyOne(target, db, e);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'replay_error';
      return { ...report, status: 'failed', failure: { seq: e.seq, code } };
    }
    if (outcome === 'applied') report.applied++;
    else if (outcome === 'already_applied') report.alreadyApplied++;
    else report.notPresent++;
  }
  return report;
}
