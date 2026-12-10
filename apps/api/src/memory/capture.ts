// Memory capture and retrieval for conversations (F5). Deterministic and local: no AI provider, no embeddings.
//
// CAPTURE (EVIE proposes, the owner decides)
//   - only from the OWNER's own message, never from replies, documents or quoted material;
//   - only explicit statements ("remember that ...", "my X is Y", "I prefer ...", "my goal is ...", "I decided ...");
//     passing remarks and temporary details ("today", "right now") are not captured;
//   - quoted lines, fenced blocks and quoted speech are removed first, and a message that resembles an attempt to change
//     the rules (the instruction guard) captures nothing: memory poisoning through pasted content is refused;
//   - every capture is a CANDIDATE (owner_stated, sourced to the conversation and message) that the owner must confirm
//     before it is ever used; duplicates are skipped and contradictions are flagged, never overwritten;
//   - requires the owner's 'prepare' permission on 'memories' (F2.6, default deny): off until the owner enables it.
//
// RETRIEVAL (what EVIE may recall in a conversation)
//   - keyword overlap between the owner's message and ACTIVE, non-excluded memories (no semantic search);
//   - memories about the same subject and attribute are resolved with the F3 evidence model, so contradictions are
//     shown as contradictions and every item carries its classification and source;
//   - requires the owner's 'read' permission on 'memories' (default deny);
//   - the lines enter the session-context layer as quoted data and are screened by the instruction guard, so a memory
//     whose text reads like an instruction is never shown to a model.
import type { MemoryCategory } from '@assistant/shared';
import { claimSchema, renderEvidence, resolve, type Claim, type Resolution } from '../assistant/evidence';
import { screenInstruction } from '../assistant/guard';
import { findEnabledPermission } from '../control/permissions';
import type { Database } from '../db/types';
import type { Logger } from '../logger';
import { AppError } from '../errors';
import { recallLife } from '../life/recall';
import { likeContains, readerFor, scan } from '../crypto/encrypted-read';
import { lookupActiveMemoriesByKey } from '../crypto/keyed-lookup';
import { createMemory, normalise, type VaultContext } from './vault';

export interface Candidate {
  category: MemoryCategory;
  content: string;
  subject: string | null;
  attribute: string | null;
}

const TEMPORARY = /\b(?:today|tonight|right now|at the moment|this (?:morning|afternoon|evening|week)|currently feeling)\b/i;
const MAX_PER_MESSAGE = 3;
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clean = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/[,;:]+$/, '');

/** The owner's own words only: quoted lines, fenced blocks and quoted speech are removed. */
export function ownWords(message: string): string {
  return message
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]{12,}'/g, ' ');
}

const ABBREVIATIONS = new Set(['dr', 'mr', 'mrs', 'ms', 'prof', 'st', 'jr', 'sr', 'mt', 'no', 'vs', 'etc', 'e.g', 'i.e']);

/** Sentences, split at line breaks and at . ! ? followed by a space, except after common abbreviations ("Dr. Rao"). */
export function sentencesOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    let start = 0;
    for (const m of line.matchAll(/[.!?](?=\s+)/g)) {
      const before = line.slice(start, m.index).split(/\s+/).pop()?.toLowerCase() ?? '';
      if (m[0] === '.' && ABBREVIATIONS.has(before)) continue;
      out.push(line.slice(start, m.index! + 1));
      start = m.index! + 1;
    }
    out.push(line.slice(start));
  }
  return out.map(clean).filter(Boolean);
}

/** Explicit, durable statements in the owner's own words. At most three per message. */
export function extractCandidates(message: string): Candidate[] {
  const found: Candidate[] = [];
  const sentences = sentencesOf(ownWords(message));
  for (const sentence of sentences) {
    if (found.length >= MAX_PER_MESSAGE) break;
    if (TEMPORARY.test(sentence)) continue;
    const s = sentence.replace(/[.!?]+$/, '');
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^(?:please\s+)?remember(?:\s+that)?\s+(.{3,300})$/i))) {
      const inner = m[1]!;
      const key = inner.match(/^my ([a-z][a-z' -]{1,40}?) (?:is|are) (.{1,200})$/i);
      found.push({ category: 'fact', content: capitalise(inner), subject: key ? 'owner' : null, attribute: key ? key[1]!.toLowerCase() : null });
    } else if ((m = s.match(/\bmy goal is(?: to)? (.{3,200})$/i))) {
      found.push({ category: 'goal', content: `My goal is to ${m[1]!.replace(/^to /i, '')}`, subject: null, attribute: null });
    } else if ((m = s.match(/\bi(?: have|'ve)? decided (?:to|that) (.{3,200})$/i))) {
      found.push({ category: 'decision', content: `I decided ${s.match(/decided (to|that)/i)![1]!.toLowerCase()} ${m[1]!}`, subject: null, attribute: null });
    } else if ((m = s.match(/\bi (?:always |really )?(prefer|like|love|dislike|hate) (.{3,200})$/i))) {
      found.push({ category: 'preference', content: `I ${m[1]!.toLowerCase()} ${m[2]!}`, subject: null, attribute: null });
    } else if ((m = s.match(/^my ([a-z][a-z' -]{1,40}?) (?:is|are) (.{1,200})$/i))) {
      found.push({ category: 'fact', content: capitalise(s), subject: 'owner', attribute: m[1]!.toLowerCase() });
    }
  }
  return found.filter((c) => screenInstruction(c.content).ok);
}

/**
 * Proposes candidates from the owner's latest message. Returns the ids created. Never throws: capture must not break a
 * reply (problems are logged without content).
 */
export async function captureFromMessage(ctx: VaultContext, source: { message: string; conversationId: string; messageId: string }, logger?: Logger): Promise<string[]> {
  try {
    if (!(await findEnabledPermission(ctx.db, ctx.userId, 'prepare', 'memories'))) return [];
    if (!screenInstruction(source.message).ok) return []; // possible poisoning: capture nothing from this message
    const created: string[] = [];
    for (const candidate of extractCandidates(source.message)) {
      try {
        const result = await createMemory(ctx, {
          ...candidate,
          evidence: { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: `conversation ${source.conversationId}` }, conversationId: source.conversationId, messageId: source.messageId },
          status: 'candidate',
          change: 'captured',
        });
        created.push(result.memory.id);
      } catch (error) {
        if (error instanceof AppError && error.code === 'duplicate_memory') continue; // already remembered
        throw error;
      }
    }
    return created;
  } catch (error) {
    logger?.warn('memory capture failed', { code: error instanceof AppError ? error.code : 'error' });
    return [];
  }
}

const STOPWORDS = new Set(
  'the a an and or but if then so of to in on at for from with about as by is are was were be been being do does did have has had i me my mine you your yours we our it its this that these those what which who whom when where why how can could should would will shall may might must not no yes please tell me know remember still any kind going coming along take use used get got like also just again ever thing things'.split(' '),
);
const SUFFIXES = /^(s|es|ed|d|ing|er|ers|'s)$/;
/**
 * R5 (retrieval precision): whether `text` contains `token` as a WORD (or the same word with a plural or tense ending),
 * never as part of another word: "run" matches "runs" and "running", not "Bruno"; "day" matches "days", not "Thursday".
 */
export function hasWord(text: string, token: string): boolean {
  for (const w of normalise(text).split(/[^a-z0-9']+/)) {
    if (!w) continue;
    if (w === token) return true;
    if (w.startsWith(token) && SUFFIXES.test(w.slice(token.length))) return true;
    if (token.startsWith(w) && w.length >= 3 && SUFFIXES.test(token.slice(w.length))) return true;
  }
  return false;
}
/** How many of the words a text contains, as words. */
export const wordScore = (text: string, words: readonly string[]) => words.filter((w) => hasWord(text, w)).length;
/**
 * R5: drop weak partial matches when much stronger ones exist: keep only what scores at least half of the best score
 * (with one or two words in common nothing is dropped). Order is kept.
 */
export function keepStrong<T extends { score: number }>(scored: T[]): T[] {
  const best = scored.reduce((m, x) => Math.max(m, x.score), 0);
  return scored.filter((x) => x.score > 0 && x.score >= Math.ceil(best / 2));
}

export const tokens = (text: string) => [...new Set(normalise(text).split(/[^a-z0-9']+/).filter((t) => t.length >= 3 && !STOPWORDS.has(t)))].slice(0, 12);

interface ActiveRow {
  id: string;
  kind: string;
  content: string;
  subject: string | null;
  attribute: string | null;
  search_text: string;
  updated_at: string;
  version: number;
}

interface CurrentVersionRow {
  memory_id: string;
  evidence_kind: Claim['kind'];
  confidence: Claim['confidence'];
  source_type: 'owner' | 'document' | 'conversation' | null;
  source_ref: string | null;
  basis: string;
  event_time: string | null;
  event_precision: 'instant' | 'day' | 'month' | 'year' | 'approximate' | null;
  recorded_at: string;
}

/**
 * The memories relevant to the owner's message, as evidence lines for the session-context layer. `permitted` is false
 * when the owner has not granted EVIE 'read' on 'memories'. At most `limit` matching memories, plus every memory that
 * contradicts one of them.
 */
export async function retrieveForMessage(db: Database, userId: string, message: string, limit = 6): Promise<{ permitted: boolean; lines: string[]; memoryIds: string[]; historyIds: string[]; lifeIds: string[] }> {
  if (!(await findEnabledPermission(db, userId, 'read', 'memories'))) return { permitted: false, lines: [], memoryIds: [], historyIds: [], lifeIds: [] };
  const words = tokens(ownWords(message));
  if (words.length === 0) return { permitted: true, lines: [], memoryIds: [], historyIds: [], lifeIds: [] };
  const reader = await readerFor(db, userId);
  const columns = 'id, kind, content, subject, attribute, search_text, updated_at, version';
  let rows: ActiveRow[];
  if (reader.encrypted) {
    // F10.8 decrypt-and-match: the newest 200 active memories containing any word (ASCII-case-insensitive, as LIKE),
    // with the search text derived from the decrypted content (never the plaintext column).
    const found = await scan(
      (offset, n) => db.all<ActiveRow>(`SELECT ${columns} FROM memories WHERE user_id = ? AND status = 'active' AND excluded = 0 ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [userId, n, offset]),
      async (batch) =>
        (await reader.open('memories', batch)).map((m) => ({ ...m, search_text: normalise(m.content) })).filter((m) => words.some((w) => likeContains(m.search_text, w))),
      200,
    );
    rows = found.rows;
  } else {
    const like = words.map(() => "search_text LIKE ? ESCAPE '\\'");
    rows = await db.all<ActiveRow>(
      `SELECT ${columns} FROM memories
       WHERE user_id = ? AND status = 'active' AND excluded = 0 AND (${like.join(' OR ')}) ORDER BY updated_at DESC LIMIT 200`,
      [userId, ...words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)],
    );
  }
  const scored = keepStrong(rows.map((r) => ({ row: r, score: wordScore(r.search_text, words) })))
    .sort((a, b) => b.score - a.score || (a.row.updated_at < b.row.updated_at ? 1 : -1))
    .slice(0, limit)
    .map((s) => s.row);
  // Every active memory sharing a key with a match, so a contradiction is always shown whole.
  const keys = [...new Set(scored.filter((r) => r.subject && r.attribute).map((r) => `${r.subject}\u0000${r.attribute}`))];
  const related: ActiveRow[] = [];
  for (const key of keys) {
    const [subject, attribute] = key.split('\u0000');
    if (reader.encrypted) {
      // F10.8: the keyed subject and attribute hashes (F10.7), then the rows from their copies.
      const ids = await lookupActiveMemoriesByKey(db, await reader.keys(), userId, subject!, attribute!);
      const found = ids.length === 0 ? [] : await db.all<ActiveRow>(`SELECT ${columns} FROM memories WHERE user_id = ? AND id IN (${ids.map(() => '?').join(', ')})`, [userId, ...ids]);
      found.sort((x, y) => ids.indexOf(x.id) - ids.indexOf(y.id)); // rowid order, as the plaintext query returns them
      related.push(...(await reader.open('memories', found)).map((m) => ({ ...m, search_text: normalise(m.content) })));
    } else {
      related.push(...(await db.all<ActiveRow>("SELECT id, kind, content, subject, attribute, search_text, updated_at, version FROM memories WHERE user_id = ? AND status = 'active' AND excluded = 0 AND subject = ? AND attribute = ?", [userId, subject!, attribute!])));
    }
  }
  const all = [...new Map([...scored, ...related].map((r) => [r.id, r])).values()];
  const versions = new Map<string, CurrentVersionRow>();
  for (const r of all) {
    const v = await reader.openOne('memory_versions', await db.first<CurrentVersionRow & { id: string }>(
      'SELECT id, memory_id, evidence_kind, confidence, source_type, source_ref, basis, event_time, event_precision, recorded_at FROM memory_versions WHERE memory_id = ? AND user_id = ? AND version = ?',
      [r.id, userId, r.version],
    ));
    if (v) versions.set(r.id, v);
  }
  const claimOf = (r: ActiveRow): Claim | null => {
    const v = versions.get(r.id);
    if (!v) return null;
    const parsed = claimSchema.safeParse({
      id: r.id,
      subject: r.subject ?? `${r.kind} memory`,
      attribute: r.attribute ?? r.id.slice(0, 8),
      value: r.content,
      kind: v.evidence_kind,
      source: v.source_type ? { type: v.source_type, ref: v.source_ref ?? 'unknown' } : null,
      basis: JSON.parse(v.basis) as string[],
      eventTime: v.event_time ? { value: v.event_time, precision: v.event_precision ?? 'approximate' } : null,
      recordedAt: v.recorded_at,
      confidence: v.confidence,
      supersedes: null,
    });
    return parsed.success ? parsed.data : null;
  };
  const claims = all.map(claimOf).filter((c): c is Claim => c !== null);
  const seen = new Set<string>();
  const resolutions: Resolution[] = [];
  for (const c of claims) {
    const key = `${c.subject}\u0000${c.attribute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolutions.push(resolve(claims, c.subject, c.attribute));
  }
  // R5: how these memories changed over time, and what is no longer current or is disputed.
  const history = await memoryHistory(db, userId, words, all);
  // F6: the life records (timeline and graph) relevant to the same words, under the same permission.
  const life = await recallLife(db, userId, words);
  // memoryIds: the CURRENT memories recalled; historyIds: outdated or disputed ones shown only as labelled history.
  return { permitted: true, lines: [...renderEvidence(resolutions), ...history.lines, ...life.lines], memoryIds: claims.map((c) => c.id), historyIds: history.ids, lifeIds: life.entityIds };
}

const quoteMemory = (text: string) => JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}…` : text);

/**
 * R5 (history and changes over time): for the recalled memories that were corrected, their earlier values (at most two
 * each), and the matching memories the owner marked OUTDATED or DISPUTED (at most three). Each line says plainly that it
 * is history or disputed, never current fact. A record that reads like an attempt to change the rules is never shown.
 */
async function memoryHistory(db: Database, userId: string, words: readonly string[], recalled: readonly ActiveRow[]): Promise<{ lines: string[]; ids: string[] }> {
  const reader = await readerFor(db, userId);
  const lines: string[] = [];
  const ids: string[] = [];
  for (const r of recalled.filter((m) => m.version > 1)) {
    const earlier = await reader.open('memory_versions', await db.all<{ id: string; version: number; content: string; recorded_at: string }>(
      'SELECT id, version, content, recorded_at FROM memory_versions WHERE memory_id = ? AND user_id = ? AND version < ? AND erased_at IS NULL ORDER BY version DESC LIMIT 2',
      [r.id, userId, r.version],
    ));
    const label = r.subject && r.attribute ? `${r.subject} / ${r.attribute}` : 'a memory';
    for (const v of earlier) {
      if (!screenInstruction(v.content).ok) continue;
      lines.push(`EARLIER, CORRECTED: ${label} was recorded as ${quoteMemory(v.content)} on ${v.recorded_at.slice(0, 10)}; the owner later corrected it (the current record is shown above). History, not current fact.`);
    }
  }
  const columns = 'id, kind, content, subject, attribute, search_text, updated_at, version, status';
  type Row = ActiveRow & { status: 'outdated' | 'disputed' };
  let rows: Row[];
  if (reader.encrypted) {
    rows = (await scan(
      (offset, n) => db.all<Row>(`SELECT ${columns} FROM memories WHERE user_id = ? AND status IN ('outdated', 'disputed') AND excluded = 0 ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [userId, n, offset]),
      async (batch) => (await reader.open('memories', batch)).map((m) => ({ ...m, search_text: normalise(m.content) })).filter((m) => words.some((w) => likeContains(m.search_text, w))),
      50,
    )).rows;
  } else {
    rows = await db.all<Row>(
      `SELECT ${columns} FROM memories WHERE user_id = ? AND status IN ('outdated', 'disputed') AND excluded = 0 AND (${words.map(() => "search_text LIKE ? ESCAPE '\\'").join(' OR ')}) ORDER BY updated_at DESC LIMIT 50`,
      [userId, ...words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)],
    );
  }
  const best = keepStrong(rows.map((m) => ({ m, score: wordScore(m.search_text, words) })))
    .filter((x) => screenInstruction(x.m.content).ok)
    .sort((a, b) => b.score - a.score || (a.m.updated_at < b.m.updated_at ? 1 : -1))
    .slice(0, 3);
  for (const { m } of best) {
    lines.push(
      m.status === 'outdated'
        ? `NO LONGER CURRENT: ${quoteMemory(m.content)} (the owner marked this memory outdated on ${m.updated_at.slice(0, 10)}). It was true once; do not present it as current.`
        : `DISPUTED: ${quoteMemory(m.content)} (the owner marked this memory disputed on ${m.updated_at.slice(0, 10)}). Do not rely on it; say that it is disputed.`,
    );
    ids.push(m.id);
  }
  return { lines, ids };
}
