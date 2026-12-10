// F6 context retrieval: the life records relevant to the owner's message, as evidence lines for the session-context
// layer. Called from retrieveForMessage (memory/capture.ts) AFTER its F2.6 check ('read' on 'memories'): the life graph
// is part of the owner's memory and has no separate permission.
//
//   relevance     keyword overlap between the owner's own words and ACTIVE, non-excluded life records (deterministic
//                 and local; no embeddings, no provider: semantic search is not available, docs/LIFE.md).
//   history       each record carries what is believed now AND its earlier states with their dates, so "what was true
//                 then" is never presented as current, and a change is never hidden.
//   relationships only active links whose both ends are retrievable (active, not excluded); each with its evidence
//                 label (an AI interpretation is marked "not verified"); contradictions are marked, both sides kept.
//   decisions     an outcome is labelled as a record, never as proof that the decision caused it.
//   bounded       at most `limit` records and MAX_LINES lines in total, each line capped: the model is not flooded.
//   untrusted     owner-entered text is screened by the F3 instruction guard: a record that reads like an instruction
//                 is left out entirely, and every value is JSON-quoted inside a line the assembler quotes again.
import { screenInstruction } from '../assistant/guard';
import { keepStrong, wordScore } from '../memory/capture';
import { likeContains, readerFor, scan } from '../crypto/encrypted-read';
import { lifeSearchText } from '../crypto/search-text';
import type { Database } from '../db/types';
import {
  contradictionsOf,
  ENTITY_COLUMNS,
  parseDetails as parseDetailsOf,
  LINK_COLUMNS,
  RELATION_LABEL,
  relatedDecisions,
  statesOf,
  VERSION_COLUMNS,
  type EntityRow,
  type LinkRow,
  type VersionRow,
} from './graph';

const MAX_LINES = 10;
const MAX_LINE = 700;
const MAX_LINKS = 6;
const q = (s: string, n = 200) => JSON.stringify(s.length > n ? `${s.slice(0, n)}…` : s);
const cap = (line: string) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line);
const safe = (...texts: (string | null | undefined)[]) => texts.every((t) => !t || screenInstruction(t).ok);

const when = (t: { value: string; precision: string } | null) => (t ? `${t.precision === 'approximate' ? 'around ' : ''}${t.value}` : 'unknown date');

export async function recallLife(db: Database, userId: string, words: readonly string[], limit = 4): Promise<{ lines: string[]; entityIds: string[] }> {
  if (words.length === 0) return { lines: [], entityIds: [] };
  const reader = await readerFor(db, userId);
  let rows: (EntityRow & { search_text: string })[];
  if (reader.encrypted) {
    // F10.8 decrypt-and-match: the newest 200 active entities whose derived search text (decrypted title and current
    // details) contains any word, ASCII-case-insensitively as LIKE.
    const found = await scan(
      (offset, n) => db.all<EntityRow>(`SELECT ${ENTITY_COLUMNS} FROM life_entities WHERE user_id = ? AND status = 'active' AND excluded = 0 ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [userId, n, offset]),
      async (batch) => {
        const out: (EntityRow & { search_text: string })[] = [];
        for (const e of await reader.open('life_entities', batch)) {
          const v = await reader.openOne('life_entity_versions', await db.first<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? AND version = ?`, [e.id, userId, e.version]));
          const search_text = v ? lifeSearchText(e.title, parseDetailsOf(v.details)) : '';
          if (words.some((w) => likeContains(search_text, w))) out.push({ ...e, search_text });
        }
        return out;
      },
      200,
    );
    rows = found.rows;
  } else {
    const like = words.map(() => "search_text LIKE ? ESCAPE '\\'");
    rows = await db.all<EntityRow & { search_text: string }>(
      `SELECT ${ENTITY_COLUMNS}, search_text FROM life_entities WHERE user_id = ? AND status = 'active' AND excluded = 0 AND (${like.join(' OR ')}) ORDER BY updated_at DESC LIMIT 200`,
      [userId, ...words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)],
    );
  }
  const ranked = keepStrong(rows.map((r) => ({ row: r, score: wordScore(r.search_text, words) })))
    .sort((a, b) => b.score - a.score || (a.row.updated_at < b.row.updated_at ? 1 : -1));

  const lines: string[] = [];
  const ids: string[] = [];
  for (const { row } of ranked) {
    if (ids.length >= limit || lines.length >= MAX_LINES) break;
    const versions = await reader.open('life_entity_versions', await db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? ORDER BY version`, [row.id, userId]));
    const states = statesOf(versions);
    const now = states.at(-1);
    if (!now) continue;
    const texts = states.flatMap((s) => [s.title, s.note, ...Object.values(s.details).flat().map((v) => (typeof v === 'string' ? v : null))]);
    if (!safe(...texts)) continue; // poisoned record: never shown to a model
    const d = now.details;
    const facts: string[] = [];
    if (d.description) facts.push(`description ${q(d.description)}`);
    if (row.type === 'goal') facts.push(`state ${d.goalState ?? 'active'}`, `horizon ${d.horizon ?? 'unknown'}`, d.targetDate ? `target ${d.targetDate}` : 'no target date', d.progress != null ? `progress ${d.progress}% (owner-reported)` : 'progress not recorded');
    if (row.type === 'milestone') facts.push(`state ${d.milestoneState ?? 'pending'}`);
    if (row.type === 'project' && d.progress != null) facts.push(`progress ${d.progress}% (owner-reported)`);
    if (row.type === 'decision') {
      facts.push(`state ${d.decisionState ?? 'decided'}`);
      if (d.context) facts.push(`context ${q(d.context)}`);
      if (d.options?.length) facts.push(`options ${d.options.map((o) => q(o, 60)).join(', ')}`);
      if (d.chosen) facts.push(`chosen ${q(d.chosen)}`);
      if (d.reasoning) facts.push(`owner's reasoning ${q(d.reasoning)}`);
      if (d.expectedOutcome) facts.push(`expected ${q(d.expectedOutcome)}`);
      if (d.actualOutcome) facts.push(`recorded outcome ${q(d.actualOutcome)} (a record of what followed, not proof that the decision caused it)`);
      if (d.lessons) facts.push(`lessons ${q(d.lessons)}`);
    }
    const earlier = states.slice(0, -1).slice(-3).map((s) => `${q(s.title, 80)} from ${when(s.effectiveTime)} (${s.change}${s.correctedBy.length ? ', corrected' : ''})`);
    lines.push(
      cap(
        `LIFE RECORD (${row.type}): ${q(now.title)}${facts.length ? `; ${facts.join('; ')}` : ''} [${now.evidence.label}]` +
          (earlier.length ? `. EARLIER, NOT CURRENT: ${earlier.join(' then ')}; now since ${when(now.effectiveTime)}` : '') +
          (row.version > 1 && states.some((s) => s.correctedBy.length) ? '. Some records were corrected; the corrected values are shown' : '') +
          '.',
      ),
    );
    ids.push(row.id);
  }

  // R5 decision analysis: for a recalled decision, the related earlier decisions (linked, sharing a linked record, or
  // sharing words: graph.ts relatedDecisions) with what was recorded as following them. Never a causal claim.
  for (const id of [...ids]) {
    if (lines.length >= MAX_LINES) break;
    const row = ranked.find((r) => r.row.id === id)?.row;
    if (!row || row.type !== 'decision') continue;
    const own = await db.all<LinkRow>(`SELECT ${LINK_COLUMNS} FROM life_links WHERE user_id = ? AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?))`, [userId, id, id]);
    const related = (await relatedDecisions({ db, userId }, row, own)).filter((r) => !ids.includes(r.id)).slice(-2);
    for (const r of related) {
      if (lines.length >= MAX_LINES) break;
      const states = statesOf(await reader.open('life_entity_versions', await db.all<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM life_entity_versions WHERE entity_id = ? AND user_id = ? ORDER BY version`, [r.id, userId])));
      const current = states.at(-1);
      if (!current || !safe(current.title, current.details.actualOutcome, current.details.lessons, current.details.chosen)) continue;
      const d = current.details;
      lines.push(
        cap(
          `RELATED EARLIER DECISION: ${q(current.title)} (${r.effectiveTime ?? 'unknown date'}; ${r.reason.replace(/\.$/, '')})` +
            (d.chosen ? `; chosen ${q(d.chosen)}` : '') +
            (d.actualOutcome ? `; recorded outcome ${q(d.actualOutcome)}` : '; no outcome recorded') +
            (d.lessons ? `; lessons ${q(d.lessons)}` : '') +
            '. A record of what followed an earlier decision, not proof of cause; the situations may differ.',
        ),
      );
      ids.push(r.id);
    }
  }

  // Relationships of the recalled records, both ends retrievable, with evidence and contradictions.
  const seen = new Set<string>();
  let linkLines = 0;
  for (const id of ids) {
    if (lines.length >= MAX_LINES || linkLines >= MAX_LINKS) break;
    const links = await reader.open('life_links', await db.all<LinkRow>(
      `SELECT ${LINK_COLUMNS} FROM life_links WHERE user_id = ? AND status = 'active' AND ((from_kind = 'entity' AND from_id = ?) OR (to_kind = 'entity' AND to_id = ?)) ORDER BY created_at, rowid`,
      [userId, id, id],
    ));
    for (const l of links) {
      if (seen.has(l.id) || lines.length >= MAX_LINES || linkLines >= MAX_LINKS) continue;
      seen.add(l.id);
      const a = await retrievable(db, userId, l.from_kind, l.from_id);
      const b = await retrievable(db, userId, l.to_kind, l.to_id);
      if (!a || !b || !safe(l.note)) continue;
      const contra = await contradictionsOf(db, userId, l);
      const label = l.evidence_kind === 'ai_interpretation' ? `AI interpretation, not verified; confidence: ${l.confidence}` : `${l.evidence_kind.replace('_', '-')}; confidence: ${l.confidence}`;
      lines.push(
        cap(
          `${contra.length ? 'CONTRADICTORY RELATIONSHIP' : 'RELATIONSHIP'}: ${q(a, 100)} ${RELATION_LABEL[l.relation]} ${q(b, 100)} [${label}]` +
            (contra.length ? `. ${contra.map((c) => c.reason).join(' ')} Present both; do not choose one silently` : '') +
            '.',
        ),
      );
      linkLines++;
    }
  }
  return { lines, entityIds: ids };
}

/** The display text of a link end if it may be shown to a model: active, not excluded, not reading like an instruction. */
async function retrievable(db: Database, userId: string, kind: 'entity' | 'memory', id: string): Promise<string | null> {
  const reader = await readerFor(db, userId);
  if (kind === 'entity') {
    const r = await reader.openOne('life_entities', await db.first<{ id: string; title: string; type: string }>("SELECT id, title, type FROM life_entities WHERE id = ? AND user_id = ? AND status = 'active' AND excluded = 0", [id, userId]));
    return r && safe(r.title) ? `${r.title} (${r.type})` : null;
  }
  const r = await reader.openOne('memories', await db.first<{ id: string; content: string }>("SELECT id, content FROM memories WHERE id = ? AND user_id = ? AND status = 'active' AND excluded = 0", [id, userId]));
  return r && safe(r.content) ? `memory: ${r.content}` : null;
}
