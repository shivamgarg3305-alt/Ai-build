// P5: evidence collectors (docs/ENCRYPTION.md section 12, "Recovery"). Read-only. Run only after the audit chain
// verified, inside one read transaction on the primary database, with the server stopped.
//
// Record ids come ONLY from rows (tombstones, references, actions) or audit entity ids: never invented, never derived
// from a count. Nothing here reads content: no titles, bodies, messages, preference text or action payload text (the
// preference.remove payload holds only an id and is parsed for that id alone; preference.add is read from its RESULT,
// which holds only the new id).
//
//   confirmed  tombstone (or absence) PLUS matching evidence in the verified audit chain (same id, exact time)
//   inferred   a reference, a pre-chain audit row, or a reconciliation: each category needs its own owner approval
//   report     unaudited_tombstone, tombstone_audit_mismatch: preserved for investigation, never written or replayed
//   conflict   the evidence contradicts the database (an audit entry names a live record, or a tombstone is missing):
//              the run stops
import type { Database } from '../db/types';
import { isCommitmentMarker, type JournalEntry, type JournalKind } from './deletion-journal';
import { classOf, type EvidenceCategory, type ManifestItem, type ReportOnlyCategory } from './rebuild-blocks';

export interface Candidate extends ManifestItem {
  deleted_at: string;
}
export interface ReportOnly {
  kind: JournalKind;
  record_id: string;
  category: ReportOnlyCategory;
  reason: string;
}
export interface Conflict {
  kind: JournalKind;
  code: 'audit_names_live_record' | 'tombstone_missing' | 'prior_entry_contradicted';
}
export interface Collected {
  candidates: Candidate[];
  reportOnly: ReportOnly[];
  conflicts: Conflict[];
  /** Already covered by a committed entry of the existing journal (initialise mode). */
  alreadyJournaled: number;
  /** Salvage (rebuild mode): prior intents dropped (decision 5) and prior rebuilt entries not carried over. */
  droppedIntents: number;
  droppedPriorRebuilt: number;
}

interface AuditRow {
  chain_seq: number | null;
  event: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: string;
  created_at: string;
}

const EVENTS = [
  'memory.deleted',
  'memory.rejected',
  'life.entity_deleted',
  'life.link_deleted',
  'integration.record_deleted',
  'integration.records_deleted',
  'assistant.conversation_deleted',
  'assistant.preference_removed',
  'assistant.preference_added',
  'action.execution_succeeded',
  'action.reconciled',
  // R6: owner reminders (audited with the reminder's id as the entity id).
  'reminder.deleted',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CODES = 20;

function meta(a: AuditRow): Record<string, unknown> {
  try {
    return JSON.parse(a.metadata) as Record<string, unknown>;
  } catch {
    return {};
  }
}
function idFromJson(text: string | null, field: string): string | null {
  if (!text) return null;
  try {
    const v = (JSON.parse(text) as Record<string, unknown>)[field];
    return typeof v === 'string' && UUID.test(v) ? v : null;
  } catch {
    return null;
  }
}
const codes = (list: string[]) => (list.length > MAX_CODES ? [...list.slice(0, MAX_CODES), `+${list.length - MAX_CODES}`] : list).join(';');

export interface CollectInput {
  db: Database;
  ownerId: string;
  now: Date;
  /** Initialise mode: the existing journal (verified), whose committed entries are skipped. */
  existing?: readonly JournalEntry[];
  /** Rebuild mode: independently verified entries salvaged from the old journal (up to its first failure). */
  salvaged?: readonly JournalEntry[];
}

export async function collectEvidence(input: CollectInput): Promise<Collected> {
  const { db, ownerId } = input;
  const nowIso = input.now.toISOString();
  const out: Collected = { candidates: [], reportOnly: [], conflicts: [], alreadyJournaled: 0, droppedIntents: 0, droppedPriorRebuilt: 0 };
  const audits = await db.all<AuditRow>(
    `SELECT chain_seq, event, entity_type, entity_id, metadata, created_at FROM audit_logs WHERE user_id = ? AND event IN (${EVENTS.map(() => '?').join(', ')}) ORDER BY created_at, chain_seq`,
    [ownerId, ...EVENTS],
  );
  const auditsFor = (event: string, entityType: string, id: string) => audits.filter((a) => a.event === event && a.entity_type === entityType && a.entity_id === id);
  const add = (kind: JournalKind, recordId: string, category: EvidenceCategory, evidence: string, deletedAt: string) =>
    out.candidates.push({ kind, record_id: recordId, owner_id: ownerId, evidence_class: classOf(category)!, category, evidence, deleted_at: deletedAt });
  const report = (kind: JournalKind, recordId: string, category: ReportOnlyCategory, reason: string) => out.reportOnly.push({ kind, record_id: recordId, category, reason });

  /** A tombstone plus its own audit entry (same id, exact time). */
  const classifyTombstone = (kind: JournalKind, id: string, erasedAt: string, event: string, entityType: string) => {
    const matches = auditsFor(event, entityType, id);
    const exact = matches.find((a) => a.chain_seq !== null && a.created_at === erasedAt);
    if (exact) return add(kind, id, 'tombstone_audited', `tombstone;audit:${exact.chain_seq}`, erasedAt);
    if (matches.some((a) => a.chain_seq === null)) return add(kind, id, 'inferred_prechain_audit', 'tombstone;prechain_audit', erasedAt);
    if (matches.length) return report(kind, id, 'tombstone_audit_mismatch', 'audit_time_differs');
    return report(kind, id, 'unaudited_tombstone', 'no_audit_entry');
  };

  // ---- memories and rejected candidates ----
  const memories = await db.all<{ id: string; status: string; erased_at: string }>("SELECT id, status, erased_at FROM memories WHERE user_id = ? AND status IN ('deleted', 'rejected')", [ownerId]);
  const memoryTomb = new Map(memories.map((m) => [m.id, m]));
  for (const m of memories) {
    if (m.status === 'deleted') classifyTombstone('memory', m.id, m.erased_at, 'memory.deleted', 'memory');
    else classifyTombstone('memory_candidate', m.id, m.erased_at, 'memory.rejected', 'memory');
  }
  for (const a of audits.filter((x) => (x.event === 'memory.deleted' || x.event === 'memory.rejected') && x.entity_type === 'memory')) {
    const t = memoryTomb.get(a.entity_id ?? '');
    if (t && t.status === (a.event === 'memory.deleted' ? 'deleted' : 'rejected')) continue;
    out.conflicts.push({ kind: a.event === 'memory.deleted' ? 'memory' : 'memory_candidate', code: (await db.first('SELECT id FROM memories WHERE id = ?', [a.entity_id])) ? 'audit_names_live_record' : 'tombstone_missing' });
  }

  // ---- life entities ----
  const entities = await db.all<{ id: string; erased_at: string }>("SELECT id, erased_at FROM life_entities WHERE user_id = ? AND status = 'deleted'", [ownerId]);
  const entityTomb = new Map(entities.map((e) => [e.id, e]));
  for (const e of entities) classifyTombstone('life_entity', e.id, e.erased_at, 'life.entity_deleted', 'life_entity');
  for (const a of audits.filter((x) => x.event === 'life.entity_deleted')) {
    if (entityTomb.has(a.entity_id ?? '')) continue;
    out.conflicts.push({ kind: 'life_entity', code: (await db.first('SELECT id FROM life_entities WHERE id = ?', [a.entity_id])) ? 'audit_names_live_record' : 'tombstone_missing' });
  }

  // ---- Principle 16 recorded goal reviews (tombstones) ----
  const goalReviews = await db.all<{ id: string; erased_at: string }>("SELECT id, erased_at FROM goal_reviews WHERE user_id = ? AND status = 'deleted'", [ownerId]).catch(() => []);
  const reviewTomb = new Set(goalReviews.map((i) => i.id));
  for (const i of goalReviews) classifyTombstone('goal_review', i.id, i.erased_at, 'goal.review_deleted', 'goal_review');
  for (const a of audits.filter((x) => x.event === 'goal.review_deleted')) {
    if (reviewTomb.has(a.entity_id ?? '')) continue;
    out.conflicts.push({ kind: 'goal_review', code: (await db.first('SELECT id FROM goal_reviews WHERE id = ?', [a.entity_id]).catch(() => null)) ? 'audit_names_live_record' : 'tombstone_missing' });
  }
  // ---- R6 owner reminders (tombstones) ----
  const reminders = await db.all<{ id: string; erased_at: string }>("SELECT id, erased_at FROM owner_reminders WHERE user_id = ? AND status = 'deleted'", [ownerId]).catch(() => []);
  const reminderTomb = new Set(reminders.map((r) => r.id));
  for (const r of reminders) classifyTombstone('reminder', r.id, r.erased_at, 'reminder.deleted', 'reminder');
  for (const a of audits.filter((x) => x.event === 'reminder.deleted')) {
    if (reminderTomb.has(a.entity_id ?? '')) continue;
    out.conflicts.push({ kind: 'reminder', code: (await db.first('SELECT id FROM owner_reminders WHERE id = ?', [a.entity_id]).catch(() => null)) ? 'audit_names_live_record' : 'tombstone_missing' });
  }
  // ---- F6 knowledge-library items (tombstones) ----
  const libraryItems = await db.all<{ id: string; erased_at: string }>("SELECT id, erased_at FROM library_items WHERE user_id = ? AND status = 'deleted'", [ownerId]).catch(() => []);
  const libraryTomb = new Set(libraryItems.map((i) => i.id));
  for (const i of libraryItems) classifyTombstone('library_item', i.id, i.erased_at, 'library.item_deleted', 'library_item');
  for (const a of audits.filter((x) => x.event === 'library.item_deleted')) {
    if (libraryTomb.has(a.entity_id ?? '')) continue;
    out.conflicts.push({ kind: 'library_item', code: (await db.first('SELECT id FROM library_items WHERE id = ?', [a.entity_id]).catch(() => null)) ? 'audit_names_live_record' : 'tombstone_missing' });
  }

  // ---- life links (direct, or erased with a deleted entity or memory: same time as the parent's audit entry) ----
  const links = await db.all<{ id: string; from_kind: string; from_id: string; to_kind: string; to_id: string; updated_at: string }>(
    "SELECT id, from_kind, from_id, to_kind, to_id, updated_at FROM life_links WHERE user_id = ? AND status = 'deleted'",
    [ownerId],
  );
  const linkTomb = new Set(links.map((l) => l.id));
  for (const l of links) {
    const direct = auditsFor('life.link_deleted', 'life_link', l.id);
    const exact = direct.find((a) => a.chain_seq !== null && a.created_at === l.updated_at);
    if (exact) {
      add('life_link', l.id, 'tombstone_audited', `tombstone;audit:${exact.chain_seq}`, l.updated_at);
      continue;
    }
    let parent: { kind: string; id: string; seq: number } | null = null;
    for (const [k, id] of [[l.from_kind, l.from_id], [l.to_kind, l.to_id]] as const) {
      const events = k === 'entity' ? [['life.entity_deleted', 'life_entity']] : [['memory.deleted', 'memory'], ['memory.rejected', 'memory']];
      for (const [event, type] of events) {
        const hit = auditsFor(event!, type!, id).find((a) => a.chain_seq !== null && a.created_at === l.updated_at);
        if (hit && !parent) parent = { kind: k === 'entity' ? 'life_entity' : 'memory', id, seq: hit.chain_seq! };
      }
    }
    if (parent) add('life_link', l.id, 'tombstone_cascade_audited', `tombstone;cascade:${parent.kind}:${parent.id};audit:${parent.seq}`, l.updated_at);
    else if (direct.some((a) => a.chain_seq === null)) add('life_link', l.id, 'inferred_prechain_audit', 'tombstone;prechain_audit', l.updated_at);
    else if (direct.length) report('life_link', l.id, 'tombstone_audit_mismatch', 'audit_time_differs');
    else report('life_link', l.id, 'unaudited_tombstone', 'no_audit_entry');
  }
  for (const a of audits.filter((x) => x.event === 'life.link_deleted')) {
    if (linkTomb.has(a.entity_id ?? '')) continue;
    out.conflicts.push({ kind: 'life_link', code: (await db.first('SELECT id FROM life_links WHERE id = ?', [a.entity_id])) ? 'audit_names_live_record' : 'tombstone_missing' });
  }

  // ---- imported records: every deleted row is its own tombstone (all versions); grouped to their audit entry ----
  const records = await db.all<{ id: string; provider: string; scope: string; external_id: string | null; external_id_mac: string | null; erased_at: string; last_claim: string | null }>(
    "SELECT id, provider, scope, external_id, external_id_mac, erased_at, last_claim FROM integration_records WHERE user_id = ? AND status = 'deleted' ORDER BY id",
    [ownerId],
  );
  // F10.12: one provider item by its KEYED identity when both rows carry it under the same key version (the hash binds
  // provider, scope and external id); otherwise (state 'plaintext', a row without the hash, or hashes under different
  // key versions during a rotation) by the legacy plaintext identity, exactly as before. F10.12 Stage B: a purged
  // (NULL) external id is UNKNOWN: it never matches anything, not even another NULL.
  const macVersion = (mac: string) => mac.slice(0, mac.length - 64);
  const sameItem = (x: (typeof records)[number], r: (typeof records)[number]) =>
    x.external_id_mac !== null && r.external_id_mac !== null && macVersion(x.external_id_mac) === macVersion(r.external_id_mac)
      ? x.external_id_mac === r.external_id_mac
      : x.external_id !== null && r.external_id !== null && x.provider === r.provider && x.scope === r.scope && x.external_id === r.external_id;
  const recordById = new Map(records.map((r) => [r.id, r]));
  const claimed = new Set<string>();
  for (const a of audits.filter((x) => x.event === 'integration.record_deleted' && x.entity_type === 'integration_record')) {
    const r = recordById.get(a.entity_id ?? '');
    if (!r) {
      out.conflicts.push({ kind: 'integration_record', code: (await db.first('SELECT id FROM integration_records WHERE id = ?', [a.entity_id])) ? 'audit_names_live_record' : 'tombstone_missing' });
      continue;
    }
    // The single deletion erased every version of the same item in one batch (same time and claim).
    const group = records.filter((x) => !claimed.has(x.id) && sameItem(x, r) && x.erased_at === r.erased_at && x.last_claim === r.last_claim);
    const md = meta(a);
    group.forEach((x) => claimed.add(x.id));
    if (a.chain_seq === null) group.forEach((x) => add('integration_record', x.id, 'inferred_prechain_audit', 'tombstone;prechain_audit', x.erased_at));
    else if (a.created_at === r.erased_at && md['provider'] === r.provider && md['scope'] === r.scope) {
      group.forEach((x) => add('integration_record', x.id, 'tombstone_audited', `tombstone;audit:${a.chain_seq}${x.id === r.id ? '' : `;version_of:${r.id}`}`, x.erased_at));
    } else group.forEach((x) => report('integration_record', x.id, 'tombstone_audit_mismatch', 'audit_time_or_scope_differs'));
  }
  for (const a of audits.filter((x) => x.event === 'integration.records_deleted' && x.entity_type === 'integration')) {
    const n = meta(a)['records'];
    const rows = records.filter((x) => !claimed.has(x.id) && x.provider === a.entity_id && x.erased_at === a.created_at);
    const groups = new Map<string, typeof rows>();
    for (const x of rows) groups.set(x.last_claim ?? '', [...(groups.get(x.last_claim ?? '') ?? []), x]);
    rows.forEach((x) => claimed.add(x.id));
    if (rows.length === 0) {
      if (typeof n === 'number' && n > 0) out.conflicts.push({ kind: 'integration_record', code: 'tombstone_missing' });
      continue;
    }
    const only = groups.size === 1 ? [...groups.values()][0]! : null;
    if (a.chain_seq !== null && only && only.length === n) only.forEach((x) => add('integration_record', x.id, 'tombstone_provider_audited', `tombstone;audit:${a.chain_seq};provider_group`, x.erased_at));
    else if (a.chain_seq === null) rows.forEach((x) => add('integration_record', x.id, 'inferred_prechain_audit', 'tombstone;prechain_audit', x.erased_at));
    else rows.forEach((x) => report('integration_record', x.id, 'tombstone_audit_mismatch', groups.size === 1 ? 'audit_count_differs' : 'several_batches_at_audit_time'));
  }
  for (const r of records) if (!claimed.has(r.id)) report('integration_record', r.id, 'unaudited_tombstone', 'no_audit_entry');

  // ---- conversations (physically deleted: no tombstone) ----
  const confirmedConversation = new Set<string>();
  for (const a of audits.filter((x) => x.event === 'assistant.conversation_deleted' && x.entity_type === 'conversation')) {
    const id = a.entity_id ?? '';
    if (await db.first('SELECT id FROM conversations WHERE id = ?', [id])) {
      out.conflicts.push({ kind: 'conversation', code: 'audit_names_live_record' });
      continue;
    }
    if (confirmedConversation.has(id)) continue;
    confirmedConversation.add(id);
    if (a.chain_seq !== null) add('conversation', id, 'audit_absent', `absent;audit:${a.chain_seq}`, a.created_at);
    else add('conversation', id, 'inferred_prechain_audit', 'absent;prechain_audit', a.created_at);
  }
  const refs = new Map<string, string[]>();
  for (const r of await db.all<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM exchange_requests WHERE user_id = ? AND status = 'completed' AND conversation_id IS NOT NULL AND conversation_id NOT IN (SELECT id FROM conversations) ORDER BY id",
    [ownerId],
  )) refs.set(r.conversation_id, [...(refs.get(r.conversation_id) ?? []), `ref:exchange_request:${r.id}`]);
  for (const r of await db.all<{ id: string; source_conversation_id: string }>(
    'SELECT id, source_conversation_id FROM memory_versions WHERE user_id = ? AND source_conversation_id IS NOT NULL AND source_conversation_id NOT IN (SELECT id FROM conversations) ORDER BY id',
    [ownerId],
  )) refs.set(r.source_conversation_id, [...(refs.get(r.source_conversation_id) ?? []), `ref:memory_version:${r.id}`]);
  for (const [id, list] of [...refs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!confirmedConversation.has(id)) add('conversation', id, 'inferred_conversation_reference', `absent;${codes(list)}`, nowIso);
  }

  // ---- preferences (physically deleted: no tombstone) ----
  const prefDone = new Set<string>();
  const prefExists = async (id: string) => (await db.first('SELECT id FROM user_preferences WHERE id = ?', [id])) !== null;
  const confirmPref = async (id: string, category: EvidenceCategory, evidence: string, at: string) => {
    if (await prefExists(id)) return out.conflicts.push({ kind: 'preference', code: 'audit_names_live_record' });
    if (prefDone.has(id)) return;
    prefDone.add(id);
    add('preference', id, category, evidence, at);
  };
  for (const a of audits.filter((x) => x.event === 'assistant.preference_removed' && x.entity_type === 'user_preference')) {
    await confirmPref(a.entity_id ?? '', a.chain_seq !== null ? 'audit_absent' : 'inferred_prechain_audit', a.chain_seq !== null ? `absent;audit:${a.chain_seq}` : 'absent;prechain_audit', a.created_at);
  }
  // The preference.remove action: its payload is {preferenceId} only (schema-validated when proposed).
  const removals = await db.all<{ id: string; payload: string }>("SELECT id, payload FROM action_requests WHERE user_id = ? AND type = 'preference.remove' AND status = 'completed' ORDER BY id", [ownerId]);
  const reconciled: [string, EvidenceCategory, string, string][] = [];
  for (const act of removals) {
    const prefId = idFromJson(act.payload, 'preferenceId');
    if (!prefId) continue;
    const actionAudits = audits.filter((a) => a.entity_type === 'action' && a.entity_id === act.id && a.chain_seq !== null);
    const ok = actionAudits.find((a) => a.event === 'action.execution_succeeded');
    if (ok) {
      await confirmPref(prefId, 'action_succeeded_absent', `absent;action:${act.id};audit:${ok.chain_seq}`, ok.created_at);
      continue;
    }
    const rec = actionAudits.find((a) => a.event === 'action.reconciled' && meta(a)['outcome'] === 'applied');
    if (rec) reconciled.push([prefId, meta(rec)['by'] === 'owner' ? 'inferred_preference_reconciled_owner' : 'inferred_preference_reconciled_lookup', `absent;action:${act.id};audit:${rec.chain_seq}`, rec.created_at]);
  }
  for (const [id, category, evidence, at] of reconciled) {
    if (prefDone.has(id)) continue;
    if (await prefExists(id)) out.conflicts.push({ kind: 'preference', code: 'audit_names_live_record' });
    else {
      prefDone.add(id);
      add('preference', id, category, evidence, at);
    }
  }
  // Added, and now absent: the route's audit entry, or the preference.add action's RESULT (never its payload).
  const added: [string, string][] = [];
  for (const a of audits.filter((x) => x.event === 'assistant.preference_added' && x.entity_type === 'user_preference')) added.push([a.entity_id ?? '', `absent;added_audit:${a.chain_seq ?? 'prechain'}`]);
  for (const act of await db.all<{ id: string; result: string | null }>("SELECT id, result FROM action_requests WHERE user_id = ? AND type = 'preference.add' AND status = 'completed' ORDER BY id", [ownerId])) {
    const id = idFromJson(act.result, 'preferenceId');
    if (id) added.push([id, `absent;added_action:${act.id}`]);
  }
  for (const [id, evidence] of added) {
    if (!id || prefDone.has(id) || (await prefExists(id))) continue;
    prefDone.add(id);
    add('preference', id, 'inferred_preference_added_absent', evidence, nowIso);
  }

  // ---- salvaged prior-journal entries (rebuild mode): confirmed only if the database agrees ----
  const have = new Set(out.candidates.map((c) => `${c.kind}:${c.record_id}`));
  for (const e of input.salvaged ?? []) {
    // F10.12: a salvaged commitment marker is not deletion evidence (a rebuilt journal carries no marker: the commitment
    // gate then fails closed with commitment_marker_missing; see crypto/commitment.ts).
    if (isCommitmentMarker(e)) continue;
    if ((e.format ?? 1) === 2) {
      out.droppedPriorRebuilt++;
      continue;
    }
    if (e.phase !== 'committed') {
      out.droppedIntents++; // decision 5: salvaged intents are dropped
      continue;
    }
    const kind = e.kind as JournalKind;
    if (e.owner_id !== ownerId) continue;
    const agrees = await priorAgrees(db, kind, e);
    if (agrees === 'conflict') out.conflicts.push({ kind, code: 'prior_entry_contradicted' });
    else if (!have.has(`${kind}:${e.record_id}`)) {
      have.add(`${kind}:${e.record_id}`);
      add(kind, e.record_id, 'prior_journal', `prior_journal:${e.key_version}:${e.seq}`, e.deleted_at);
    }
  }

  // ---- initialise mode: skip what the existing journal already covers ----
  if (input.existing) {
    const covered = new Set<string>();
    const providers: { provider: string; at: string }[] = [];
    for (const e of input.existing) {
      if (e.phase !== 'committed') continue;
      covered.add(`${e.kind}:${e.record_id}`);
      if (e.kind === 'integration_records_provider') providers.push({ provider: e.record_id, at: e.deleted_at });
    }
    const isCovered = (c: { kind: JournalKind; record_id: string; deleted_at?: string }) => {
      if (covered.has(`${c.kind}:${c.record_id}`)) return true;
      if (c.kind === 'integration_record') {
        const r = recordById.get(c.record_id);
        if (r && providers.some((p) => p.provider === r.provider && p.at === r.erased_at)) return true;
      }
      return false;
    };
    const before = out.candidates.length + out.reportOnly.length;
    out.candidates = out.candidates.filter((c) => !isCovered(c));
    out.reportOnly = out.reportOnly.filter((r) => !isCovered(r));
    out.alreadyJournaled = before - out.candidates.length - out.reportOnly.length;
  }
  return out;
}

/** A salvaged committed entry is kept only if the database still shows that record erased or absent. */
async function priorAgrees(db: Database, kind: JournalKind, e: JournalEntry): Promise<'ok' | 'conflict'> {
  const status = async (table: string) => (await db.first<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, [e.record_id]))?.status ?? null;
  switch (kind) {
    case 'memory':
    case 'memory_candidate': {
      const s = await status('memories');
      return s === 'deleted' || s === 'rejected' ? 'ok' : 'conflict';
    }
    case 'life_entity':
      return (await status('life_entities')) === 'deleted' ? 'ok' : 'conflict';
    case 'life_link':
      return (await status('life_links')) === 'deleted' ? 'ok' : 'conflict';
    case 'integration_record':
      return (await status('integration_records')) === 'deleted' ? 'ok' : 'conflict';
    case 'integration_records_provider':
      return (await db.first("SELECT id FROM integration_records WHERE provider = ? AND status = 'deleted' AND erased_at = ? LIMIT 1", [e.record_id, e.deleted_at])) ? 'ok' : 'conflict';
    case 'conversation':
      return (await db.first('SELECT id FROM conversations WHERE id = ?', [e.record_id])) ? 'conflict' : 'ok';
    case 'preference':
      return (await db.first('SELECT id FROM user_preferences WHERE id = ?', [e.record_id])) ? 'conflict' : 'ok';
    case 'library_item':
      return (await status('library_items')) === 'deleted' ? 'ok' : 'conflict';
    case 'goal_review':
      return (await status('goal_reviews')) === 'deleted' ? 'ok' : 'conflict';
    case 'reminder':
      return (await status('owner_reminders')) === 'deleted' ? 'ok' : 'conflict';
  }
}
