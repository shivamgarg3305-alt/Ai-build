// The deletion journal (docs/ENCRYPTION.md section 12, decision 5). A backup restored after a deletion would bring the
// deleted record back; this separate, append-only, HMAC-chained journal records every deletion, so a restore can
// re-apply the deletions made after the backup was taken (section 14 step 3; replay.ts).
//
//   Where      its own database: a separate SQLite file in a different directory (Node), or a separate D1 binding
//              (Workers, unverified). Never inside the primary database or its backups.
//   Entry      seq, entry_id, kind, record_id, owner_id, phase ('intent' | 'committed'), deleted_at, prev_mac,
//              key_version, mac. No content, no titles, no hashes of content.
//   Integrity  mac = HMAC-SHA256(DELETION_JOURNAL_KEYS[key_version], canonical entry), chained by prev_mac, with a
//              protected head; its own key set, separate from AUDIT_KEYS and the encryption keys.
//   Order      write-ahead: append 'intent', perform the deletion (its own audited batch), append 'committed'.
//   Refusal    deletion is refused (decision 10) while the journal is unavailable (not configured, cannot be opened,
//              the append fails) or fails integrity verification: 503 deletion_journal_unavailable /
//              deletion_journal_integrity_failed, and the record stays as it was. Before every deletion the head and
//              the newest entry are checked; a full verification runs at startup and on demand, and a failure there
//              refuses all deletions until the journal verifies again.
//   Untouched  only deletion and erasure are refused: excluding, reading and exporting keep working.
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey } from '../env';
import { AppError } from '../errors';

export const JOURNAL_KINDS = ['memory', 'memory_candidate', 'life_entity', 'life_link', 'conversation', 'preference', 'integration_record', 'integration_records_provider', 'library_item', 'goal_review', 'reminder'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];
export type JournalPhase = 'intent' | 'committed';
export type JournalFailureCode = 'mac_invalid' | 'sequence_gap' | 'head_mismatch' | 'unknown_key_version';
/**
 * Why deletion is paused although the chain itself may verify (P3 startup gating): the audit chain does not verify,
 * or a rebuild block is not valid. Set only by a full gate check; never cleared by verify().
 */
export type JournalGateCode =
  | 'audit_unverified'
  | 'rebuild_incomplete'
  | 'rebuild_unrecorded'
  | 'rebuild_audit_duplicate'
  | 'rebuild_audit_conflict'
  | 'rebuild_manifest_mismatch'
  | 'rebuild_block_invalid'
  // F10.12 Stage C preparation part 2: the primary database's commitment records and the journal's commitment markers
  // do not establish one consistent commitment state (crypto/commitment.ts). Fail closed.
  | 'commitment_evidence_invalid'
  | 'commitment_evidence_incomplete'
  | 'commitment_evidence_mismatch'
  | 'commitment_marker_missing'
  | 'commitment_marker_pending'
  | 'commitment_database_behind';
/** A rebuilt (format 2) entry's evidence class. */
export type EvidenceClass = 'confirmed' | 'inferred';

export interface JournalEntry {
  seq: number;
  entry_id: string;
  kind: JournalKind | 'journal_rebuild' | 'encryption_commitment';
  record_id: string;
  owner_id: string;
  phase: JournalPhase | 'begin' | 'end' | 'marker';
  deleted_at: string;
  prev_mac: string;
  key_version: string;
  mac: string;
  /**
   * 1: live (v1 mac). 2: written by the recovery command (v2 mac over every column). Absent before migration 0002.
   * 3: a commitment marker (v3 mac over every column, generation included; journal migration 0003).
   */
  format?: 1 | 2 | 3;
  origin?: 'rebuilt' | 'commitment' | null;
  evidence_class?: EvidenceClass | null;
  category?: string | null;
  evidence?: string | null;
  rebuild_id?: string | null;
  recorded_at?: string | null;
  marker?: string | null;
  /** Format 3 only: the commitment generation (1, 2, ...). Absent before journal migration 0003. */
  generation?: number | null;
}

/** F10.12 Stage C preparation part 2: a commitment marker (never a deletion; replay, blocks and evidence skip it). */
export const isCommitmentMarker = (e: Pick<JournalEntry, 'kind' | 'format'>) => e.kind === 'encryption_commitment' || (e.format ?? 1) === 3;

/** A format-2 row to append (the journal fills seq, entry_id, prev_mac, key_version and mac). */
export interface RebuiltRow {
  kind: JournalKind | 'journal_rebuild';
  record_id: string;
  owner_id: string;
  phase: 'committed' | 'begin' | 'end';
  deleted_at: string;
  evidence_class: EvidenceClass | null;
  category: string | null;
  evidence: string | null;
  rebuild_id: string;
  recorded_at: string;
  marker: string | null;
}
interface HeadRow {
  seq: number;
  mac: string;
  key_version: string;
  head_mac: string;
}
export interface JournalVerification {
  status: 'verified' | 'failed';
  entries: number;
  failures: { code: JournalFailureCode; seq?: number }[];
}

export const journalUnavailable = () =>
  new AppError(503, 'deletion_journal_unavailable', 'Deleting is paused: the deletion journal is not available, so a deletion could come back after a restore. Nothing was deleted. You can still exclude records from recall, read and export them.');
export const journalIntegrityFailed = () =>
  new AppError(503, 'deletion_journal_integrity_failed', 'Deleting is paused: the deletion journal failed its integrity check. Nothing was deleted. You can still exclude records from recall, read and export them. See the deletion-journal runbook.');

const encoder = new TextEncoder();
const keyCache = new WeakMap<SessionKey, Promise<CryptoKey>>();
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const keyOf = (k: SessionKey) => {
  let p = keyCache.get(k);
  if (!p) {
    p = crypto.subtle.importKey('raw', encoder.encode(k.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(k, p);
  }
  return p;
};
const hmacHex = async (k: SessionKey, parts: readonly (string | number)[]) =>
  Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', await keyOf(k), encoder.encode(JSON.stringify(parts)))), (b) => b.toString(16).padStart(2, '0')).join('');

/** The canonical entry the mac covers: every field but the mac itself, in a fixed order, domain-separated. */
const entryParts = (e: Omit<JournalEntry, 'mac'>): (string | number)[] =>
  (e.format ?? 1) === 3
    ? ['evie.deletion-journal.v3', e.seq, e.entry_id, e.kind, e.record_id, e.owner_id, e.phase, e.deleted_at, e.prev_mac, e.key_version, 3,
       e.origin ?? '', e.evidence_class ?? '', e.category ?? '', e.evidence ?? '', e.rebuild_id ?? '', e.recorded_at ?? '', e.marker ?? '', e.generation ?? '']
    : (e.format ?? 1) === 2
    ? ['evie.deletion-journal.v2', e.seq, e.entry_id, e.kind, e.record_id, e.owner_id, e.phase, e.deleted_at, e.prev_mac, e.key_version, 2,
       e.origin ?? '', e.evidence_class ?? '', e.category ?? '', e.evidence ?? '', e.rebuild_id ?? '', e.recorded_at ?? '', e.marker ?? '']
    : ['evie.deletion-journal.v1', e.seq, e.entry_id, e.kind, e.record_id, e.owner_id, e.phase, e.deleted_at, e.prev_mac, e.key_version];
/** The mac an entry must carry (exported for the field-coverage test). */
export const entryMac = (key: SessionKey, e: Omit<JournalEntry, 'mac'>) => hmacHex(key, entryParts(e));
const headParts = (seq: number, mac: string, keyVersion: string) => ['evie.deletion-journal.head.v1', seq, mac, keyVersion];

/** Constant-time comparison of two hex strings. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class DeletionJournal {
  /** Set by a failed verification (full or tail): every deletion is refused until a full verification succeeds. */
  private failed: JournalFailureCode | null = null;
  /** P3: set by the startup gate (audit chain, rebuild blocks). verify() never clears it; only a passing gate does. */
  private gate: JournalGateCode | null = null;

  constructor(
    readonly db: Database,
    private readonly keys: readonly SessionKey[],
  ) {
    if (keys.length === 0) throw new Error('the deletion journal needs at least one key');
  }

  get health(): { ok: true } | { ok: false; code: JournalFailureCode | JournalGateCode } {
    if (this.failed) return { ok: false, code: this.failed };
    return this.gate ? { ok: false, code: this.gate } : { ok: true };
  }

  /** P3: the result of the full startup gate (null = every condition holds). */
  setGate(code: JournalGateCode | null): void {
    this.gate = code;
  }

  /** The configured key versions (ids only), newest first. */
  get keyVersions(): string[] {
    return this.keys.map((k) => k.id);
  }

  private keyFor(version: string) {
    return this.keys.find((k) => k.id === version);
  }

  /** Creates the empty head (seq 0) on first use. Idempotent. */
  async ensureHead(now: Date): Promise<void> {
    const current = this.keys[0]!;
    await this.db.run('INSERT OR IGNORE INTO deletion_journal_head (id, seq, mac, key_version, head_mac, updated_at) VALUES (1, 0, ?, ?, ?, ?)', [
      '',
      current.id,
      await hmacHex(current, headParts(0, '', current.id)),
      now.toISOString(),
    ]);
  }

  private async headValid(head: HeadRow): Promise<JournalFailureCode | null> {
    const key = this.keyFor(head.key_version);
    if (!key) return 'unknown_key_version';
    return same(head.head_mac, await hmacHex(key, headParts(head.seq, head.mac, head.key_version))) ? null : 'head_mismatch';
  }

  private async entryValid(e: JournalEntry): Promise<JournalFailureCode | null> {
    const key = this.keyFor(e.key_version);
    if (!key) return 'unknown_key_version';
    return same(e.mac, await hmacHex(key, entryParts(e))) ? null : 'mac_invalid';
  }

  /**
   * Before every deletion: the head and the newest entry (its mac, its seq, and the head pointing at it). Any failure
   * marks the journal failed (all deletions refused until a full verification succeeds).
   */
  async checkTail(): Promise<void> {
    if (this.failed || this.gate) throw journalIntegrityFailed();
    let head: HeadRow | null;
    let newest: JournalEntry | null;
    try {
      head = await this.db.first<HeadRow>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head WHERE id = 1');
      newest = await this.db.first<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq DESC LIMIT 1');
    } catch {
      throw journalUnavailable();
    }
    if (!head && !newest) {
      // A journal that has never been written (its head is created at startup; this covers a journal opened without
      // it). Not weaker than startup: entries and the head can never be removed, so "no head, no entries" is only ever
      // a new journal file.
      await this.ensureHead(new Date()).catch(() => {
        throw journalUnavailable();
      });
      return this.checkTail();
    }
    let problem: JournalFailureCode | null = head ? await this.headValid(head) : 'head_mismatch';
    if (!problem && head) {
      if (newest === null) problem = head.seq === 0 && head.mac === '' ? null : 'head_mismatch';
      else problem = newest.seq !== head.seq || !same(newest.mac, head.mac) ? 'head_mismatch' : await this.entryValid(newest);
    }
    if (problem) {
      this.failed = problem;
      throw journalIntegrityFailed();
    }
  }

  /**
   * Walks the whole chain: every entry in seq order (no gap, none skipped), its mac and its link to the previous one,
   * and the head. Reports codes and positions only. Sets (or, when verified, clears) the failed state.
   */
  async verify(): Promise<JournalVerification> {
    const failures: JournalVerification['failures'] = [];
    const rows = await this.db.all<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq');
    let prevMac = '';
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i]!;
      if (e.seq !== i + 1) {
        failures.push({ code: 'sequence_gap', seq: e.seq });
        break; // positions after a gap cannot be trusted
      }
      const bad = await this.entryValid(e);
      if (bad) failures.push({ code: bad, seq: e.seq });
      else if (!same(e.prev_mac, prevMac)) failures.push({ code: 'mac_invalid', seq: e.seq }); // a broken link (reordered, replayed or removed)
      prevMac = e.mac;
    }
    const head = await this.db.first<HeadRow>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head WHERE id = 1');
    if (!head) failures.push({ code: 'head_mismatch' });
    else {
      const bad = await this.headValid(head);
      if (bad) failures.push({ code: bad });
      else if (head.seq !== rows.length || !same(head.mac, prevMac)) failures.push({ code: 'head_mismatch' }); // truncated or extended
    }
    this.failed = failures[0]?.code ?? null;
    return { status: failures.length === 0 ? 'verified' : 'failed', entries: rows.length, failures };
  }

  /**
   * Appends one entry, chained to the head, in one atomic batch with the head's move (retried if a concurrent append
   * took the position). Throws deletion_journal_unavailable if it cannot be written.
   */
  append(entry: { kind: JournalKind; recordId: string; ownerId: string; phase: JournalPhase; deletedAt: Date }): Promise<JournalEntry> {
    // Appends from this process run one at a time (a deletion's position never races another's); the retry below
    // covers another process appending to the same journal.
    const next = this.queue.then(() => this.appendNow(entry));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private queue: Promise<unknown> = Promise.resolve();

  private async appendNow(entry: { kind: JournalKind; recordId: string; ownerId: string; phase: JournalPhase; deletedAt: Date }): Promise<JournalEntry> {
    const key = this.keys[0]!;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await this.ensureHead(entry.deletedAt);
        const head = (await this.db.first<HeadRow>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head WHERE id = 1'))!;
        const base = {
          seq: head.seq + 1,
          entry_id: crypto.randomUUID(),
          kind: entry.kind,
          record_id: entry.recordId,
          owner_id: entry.ownerId,
          phase: entry.phase,
          deleted_at: entry.deletedAt.toISOString(),
          prev_mac: head.mac,
          key_version: key.id,
        };
        const row: JournalEntry = { ...base, mac: await hmacHex(key, entryParts(base)) };
        const statements: SqlStatement[] = [
          {
            sql: 'INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            params: [row.seq, row.entry_id, row.kind, row.record_id, row.owner_id, row.phase, row.deleted_at, row.prev_mac, row.key_version, row.mac],
          },
          {
            sql: 'UPDATE deletion_journal_head SET seq = ?, mac = ?, key_version = ?, head_mac = ?, updated_at = ? WHERE id = 1 AND seq = ?',
            params: [row.seq, row.mac, key.id, await hmacHex(key, headParts(row.seq, row.mac, key.id)), row.deleted_at, head.seq],
          },
        ];
        await this.db.batch(statements);
        return row;
      } catch (error) {
        if (/UNIQUE|journal_out_of_order|journal_head_forward_only|constraint/i.test(error instanceof Error ? error.message : String(error)) && attempt < 4) continue;
        throw journalUnavailable();
      }
    }
    throw journalUnavailable();
  }

  /**
   * Appends format-2 rows (a rebuild block's begin and entries, or one marker) in ONE transaction of the journal
   * database, each chained to the previous and the head moved row by row. All or nothing. Throws if the position was
   * taken (the recovery command holds the maintenance lock, so that means something else wrote: stop).
   */
  async appendRebuilt(rows: readonly RebuiltRow[]): Promise<JournalEntry[]> {
    const key = this.keys[0]!;
    const head = await this.db.first<HeadRow>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head WHERE id = 1');
    if (!head) throw journalUnavailable();
    const statements: SqlStatement[] = [];
    const written: JournalEntry[] = [];
    let seq = head.seq;
    let prev = head.mac;
    for (const r of rows) {
      seq += 1;
      const base: Omit<JournalEntry, 'mac'> = {
        seq,
        entry_id: crypto.randomUUID(),
        kind: r.kind,
        record_id: r.record_id,
        owner_id: r.owner_id,
        phase: r.phase,
        deleted_at: r.deleted_at,
        prev_mac: prev,
        key_version: key.id,
        format: 2,
        origin: 'rebuilt',
        evidence_class: r.evidence_class,
        category: r.category,
        evidence: r.evidence,
        rebuild_id: r.rebuild_id,
        recorded_at: r.recorded_at,
        marker: r.marker,
      };
      const row: JournalEntry = { ...base, mac: await hmacHex(key, entryParts(base)) };
      statements.push(
        {
          sql: `INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, evidence_class, category, evidence, rebuild_id, recorded_at, marker)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 'rebuilt', ?, ?, ?, ?, ?, ?)`,
          params: [row.seq, row.entry_id, row.kind, row.record_id, row.owner_id, row.phase, row.deleted_at, row.prev_mac, row.key_version, row.mac, r.evidence_class, r.category, r.evidence, r.rebuild_id, r.recorded_at, r.marker],
        },
        {
          sql: 'UPDATE deletion_journal_head SET seq = ?, mac = ?, key_version = ?, head_mac = ?, updated_at = ? WHERE id = 1 AND seq = ?',
          params: [row.seq, row.mac, key.id, await hmacHex(key, headParts(row.seq, row.mac, key.id)), r.recorded_at, seq - 1],
        },
      );
      written.push(row);
      prev = row.mac;
    }
    await this.db.batch(statements);
    return written;
  }

  /**
   * Salvage (rebuild mode): the entries that verify, in order, up to the FIRST failure (mac, link or gap); nothing after
   * it is trusted. `unknownKey` is set when an entry names a key version that is not configured: then nothing may be
   * salvaged at all (the caller refuses; P8).
   */
  async verifiedPrefix(): Promise<{ entries: JournalEntry[]; total: number; stoppedAt: number | null; unknownKey: string | null }> {
    const rows = await this.db.all<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq');
    const out: JournalEntry[] = [];
    let prevMac = '';
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i]!;
      if (!this.keyFor(e.key_version)) return { entries: [], total: rows.length, stoppedAt: e.seq, unknownKey: e.key_version };
      if (e.seq !== i + 1 || (await this.entryValid(e)) || !same(e.prev_mac, prevMac)) return { entries: out, total: rows.length, stoppedAt: e.seq, unknownKey: null };
      out.push(e);
      prevMac = e.mac;
    }
    return { entries: out, total: rows.length, stoppedAt: null, unknownKey: null };
  }

  async entries(): Promise<JournalEntry[]> {
    return this.db.all<JournalEntry>('SELECT * FROM deletion_journal ORDER BY seq');
  }

  /**
   * F10.12 Stage C preparation part 2: the commitment markers, in generation order (read through the unique index).
   * Their macs are checked by verify(); a journal from before migration 0003 has none.
   */
  async commitmentMarkers(): Promise<JournalEntry[]> {
    const columns = await this.db.all<{ name: string }>('PRAGMA table_info(deletion_journal)');
    if (!columns.some((c) => c.name === 'generation')) return [];
    return this.db.all<JournalEntry>('SELECT * FROM deletion_journal WHERE generation IS NOT NULL ORDER BY generation');
  }

  /**
   * Appends ONE commitment marker (format 3), chained to the head, in one atomic batch with the head's move. The journal
   * rules require the next generation and the same commitment and owner as generation 1. Never retried: a marker that
   * cannot be written leaves the journal as it was, and the caller stops.
   *
   * Only the (separately approved) commitment stage and synthetic tests write markers; nothing in this stage does.
   */
  async appendCommitmentMarker(m: { commitmentId: string; ownerId: string; generation: number; marker: string; recordedAt: Date }): Promise<JournalEntry> {
    const key = this.keys[0]!;
    await this.ensureHead(m.recordedAt);
    const head = await this.db.first<HeadRow>('SELECT seq, mac, key_version, head_mac FROM deletion_journal_head WHERE id = 1');
    if (!head) throw journalUnavailable();
    const at = m.recordedAt.toISOString();
    const base: Omit<JournalEntry, 'mac'> = {
      seq: head.seq + 1,
      entry_id: crypto.randomUUID(),
      kind: 'encryption_commitment',
      record_id: m.commitmentId,
      owner_id: m.ownerId,
      phase: 'marker',
      deleted_at: at,
      prev_mac: head.mac,
      key_version: key.id,
      format: 3,
      origin: 'commitment',
      evidence_class: null,
      category: null,
      evidence: null,
      rebuild_id: null,
      recorded_at: at,
      marker: m.marker,
      generation: m.generation,
    };
    const row: JournalEntry = { ...base, mac: await hmacHex(key, entryParts(base)) };
    await this.db.batch([
      {
        sql: `INSERT INTO deletion_journal (seq, entry_id, kind, record_id, owner_id, phase, deleted_at, prev_mac, key_version, mac, format, origin, recorded_at, marker, generation)
              VALUES (?, ?, 'encryption_commitment', ?, ?, 'marker', ?, ?, ?, ?, 3, 'commitment', ?, ?, ?)`,
        params: [row.seq, row.entry_id, row.record_id, row.owner_id, at, row.prev_mac, row.key_version, row.mac, at, m.marker, m.generation],
      },
      {
        sql: 'UPDATE deletion_journal_head SET seq = ?, mac = ?, key_version = ?, head_mac = ?, updated_at = ? WHERE id = 1 AND seq = ?',
        params: [row.seq, row.mac, key.id, await hmacHex(key, headParts(row.seq, row.mac, key.id)), at, head.seq],
      },
    ]);
    return row;
  }
}

// ---- the journal of a primary database, and journaled deletions ----------------------------------------------------

/** Travels with the primary database handle (like the content keys, F10.6): set once where the services are built. */
const JOURNAL = Symbol.for('evie.deletionJournal');
const REPLAY = Symbol.for('evie.deletionJournal.replay');
type JournaledDatabase = Database & { [JOURNAL]?: DeletionJournal | null; [REPLAY]?: true };

export function attachDeletionJournal(db: Database, journal: DeletionJournal | null | undefined): void {
  Object.defineProperty(db, JOURNAL, { value: journal ?? null, enumerable: true, configurable: true, writable: true });
}
export const journalOf = (db: Database): DeletionJournal | null => (db as JournaledDatabase)[JOURNAL] ?? null;

/** A handle on which deletions run WITHOUT appending to the journal: only for re-applying journaled deletions (replay). */
export function replayHandle(db: Database): Database {
  const handle = { ...db, all: db.all.bind(db), first: db.first.bind(db), run: db.run.bind(db), batch: db.batch.bind(db), ping: db.ping.bind(db), driver: db.driver } as Database;
  Object.defineProperty(handle, REPLAY, { value: true, enumerable: true });
  return handle;
}

export interface JournalRef {
  kind: JournalKind;
  recordId: string;
  ownerId: string;
}

/**
 * Runs a deletion under the journal's write-ahead order: check the journal, append 'intent', run the deletion (its own
 * audited batch), append 'committed' if it took effect (`applied(result)`, default: it returned without throwing).
 * Refused, with the record unchanged, when the journal is unavailable or fails integrity. A crash or failure after the
 * intent leaves an intent, which a restore re-applies (safe: the owner asked for that deletion).
 */
export async function journaledDeletion<T>(db: Database, ref: JournalRef, now: Date, run: () => Promise<T>, applied: (result: T) => boolean = () => true): Promise<T> {
  if ((db as JournaledDatabase)[REPLAY]) return run(); // re-applying an entry that is already journaled
  const journal = journalOf(db);
  if (!journal) throw journalUnavailable();
  await journal.checkTail();
  await journal.append({ ...ref, phase: 'intent', deletedAt: now });
  const result = await run();
  if (applied(result)) {
    // A failure here leaves the intent (re-applied by a restore); the next deletion's tail check sees the journal state.
    await journal.append({ ...ref, phase: 'committed', deletedAt: now }).catch(() => undefined);
  }
  return result;
}
