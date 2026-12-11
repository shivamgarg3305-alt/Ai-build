// Principle 13 (docs/EVOLUTION.md): the owner's recorded preferences and beliefs over time. READ-ONLY: it reads the
// existing memories (category `preference`) and life records (types `preference`, `belief`) with their versions, and
// creates, changes or infers nothing. Specifically:
//   - every version is shown with its own dates, evidence and source; nothing is merged or rewritten;
//   - the support of each value is named (owner-confirmed, documented, observed, AI interpretation, assumption);
//   - earlier and current values are put side by side ONLY when both are confirmed, documented or observed;
//   - a memory correction is shown as "the record was corrected" (EVIE does not decide whether the preference changed
//     or an earlier mistake was fixed); a life record separates corrections from changes that happened (statesOf);
//   - contradictions between live records are listed on both sides and never resolved;
//   - no trait, label, diagnosis, profile or summary is produced, and a single record is never called a pattern.
// Deleted, rejected and erased content is never shown; excluded records are shown (it is the owner's own view) and
// flagged, so the existing correction, exclusion and deletion controls keep their meaning.
import { EVOLUTION_NOTICE, type Evolution, type EvolutionEntry, type EvolutionRecord } from '@assistant/shared';
import type { Database } from '../db/types';
import { getMemory, listMemories } from '../memory/vault';
import { getEntity, searchEntities } from './graph';

const LIMIT = 200;
type Kind = 'owner_stated' | 'source_documented' | 'observed' | 'ai_interpretation' | 'assumption';
const SUPPORT: Record<Kind, EvolutionEntry['support']> = {
  owner_stated: 'owner_confirmed',
  source_documented: 'documented',
  observed: 'observed',
  ai_interpretation: 'ai_interpretation',
  assumption: 'assumption',
};
const COMPARABLE = new Set<EvolutionEntry['support']>(['owner_confirmed', 'documented', 'observed']);
const supportLabel = (s: EvolutionEntry['support']) => s.replace('_', ' ');

/** Earlier and current side by side, or why not. `kind` says what the difference means and does not mean. */
function compare(history: EvolutionEntry[], kind: 'corrected_record' | 'changed_over_time'): Pick<EvolutionRecord, 'comparison' | 'note'> {
  const current = history.find((h) => h.current) ?? null;
  if (!current) return { comparison: null, note: 'No current value.' };
  const earlier = [...history].reverse().find((h) => !h.current && h.value !== current.value) ?? null;
  if (!earlier) return { comparison: null, note: history.length === 1 ? 'One record only: it says what was recorded, not a lasting pattern.' : 'The recorded value has not changed.' };
  const weak = [earlier, current].filter((h) => !COMPARABLE.has(h.support));
  if (weak.length > 0) {
    return { comparison: null, note: `Not compared: the ${weak.map((w) => (w === current ? 'current' : 'earlier')).join(' and ')} value is only ${weak.map((w) => supportLabel(w.support)).join(' and ')}, not confirmed or documented.` };
  }
  return {
    comparison: { earlier, current, kind },
    note:
      kind === 'corrected_record'
        ? 'The record was corrected. This may be a change of preference or the fix of an earlier mistake; EVIE does not decide which.'
        : 'Recorded as a change that happened over time. It describes this preference or belief only, not you as a person.',
  };
}

const withDisputed = (c: Pick<EvolutionRecord, 'comparison' | 'note'>, disputed: boolean) =>
  disputed ? { ...c, note: `You marked this record disputed: it is shown as recorded, not as settled. ${c.note}` } : c;

const byTime = (a: { effectiveTime: EvolutionEntry['effectiveTime']; recordedAt: string }, b: typeof a) =>
  (a.effectiveTime?.value ?? a.recordedAt).localeCompare(b.effectiveTime?.value ?? b.recordedAt) || a.recordedAt.localeCompare(b.recordedAt);

export async function buildEvolution(ctx: { db: Database; userId: string }): Promise<Evolution> {
  const records: EvolutionRecord[] = [];
  // Memories: preferences, live or unconfirmed (never rejected or deleted); excluded ones included and flagged.
  const memories = await listMemories(ctx, { category: 'preference', status: ['candidate', 'active', 'outdated', 'disputed'], excluded: 'include', limit: LIMIT });
  const memoryValue = new Map<string, string>();
  for (const m of memories) memoryValue.set(m.id, m.content);
  for (const m of memories) {
    const detail = await getMemory(ctx, m.id);
    const history: EvolutionEntry[] = detail.versions
      .filter((v) => !v.erased)
      .map((v) => ({
        version: v.version,
        value: v.content,
        support: SUPPORT[v.evidence.kind as Kind],
        evidence: { kind: v.evidence.kind, confidence: v.evidence.confidence, source: v.evidence.source },
        effectiveTime: v.eventTime,
        recordedAt: v.recordedAt,
        change: v.change,
        reason: v.reason,
        correctedBy: [],
        current: v.version === detail.version,
      }));
    records.push({
      key: `memory:${m.id}`,
      source: 'memory',
      id: m.id,
      kind: 'preference',
      label: m.subject ? `${m.subject}${m.attribute ? `: ${m.attribute}` : ''}` : m.content.slice(0, 80),
      status: m.status,
      excludedFromRetrieval: m.excludedFromRetrieval,
      unconfirmed: m.status === 'candidate',
      contradictions: m.conflicts.map((id) => ({ key: `memory:${id}`, value: memoryValue.get(id) ?? '' })),
      history,
      ...(m.status === 'candidate'
        ? { comparison: null, note: 'Unconfirmed: proposed from a conversation and not confirmed by you. Confirm or reject it in Memory.' }
        : compare(history, 'corrected_record')),
    });
  }
  // Life records: preferences and beliefs (any live status; deleted never), with corrections separated from changes.
  const life = await searchEntities(ctx, { type: ['preference', 'belief'], status: ['active', 'outdated', 'disputed'], excluded: 'include', limit: LIMIT });
  for (const e of life.entities) {
    const detail = await getEntity(ctx, e.id);
    const history: EvolutionEntry[] = detail.states
      .filter((st) => !st.erased)
      .map((st) => ({
        version: st.version,
        value: st.title,
        support: SUPPORT[st.evidence.kind as Kind],
        evidence: { kind: st.evidence.kind, confidence: st.evidence.confidence, source: st.evidence.source },
        effectiveTime: st.effectiveTime ? { value: st.effectiveTime.value, precision: st.effectiveTime.precision } : null,
        recordedAt: st.recordedAt,
        change: st.change,
        reason: st.note,
        correctedBy: st.correctedBy,
        current: st.current,
      }));
    records.push({
      key: `life:${e.id}`,
      source: 'life',
      id: e.id,
      kind: e.type === 'belief' ? 'belief' : 'preference',
      label: e.title,
      status: e.status,
      excludedFromRetrieval: e.excludedFromRetrieval,
      unconfirmed: false,
      contradictions: [],
      history,
      ...withDisputed(compare(history, 'changed_over_time'), e.status === 'disputed'),
    });
  }
  for (const r of records) r.history.sort(byTime);
  records.sort((a, b) => byTime(a.history[0] ?? { effectiveTime: null, recordedAt: '' }, b.history[0] ?? { effectiveTime: null, recordedAt: '' }));
  return { notice: EVOLUTION_NOTICE, records, limited: memories.length >= LIMIT || life.entities.length >= LIMIT || life.limited };
}
