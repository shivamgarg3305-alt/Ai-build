// Evidence and knowledge model (F3). The reasoning contract in code: how a piece of knowledge is classified, attributed,
// timed, corrected and resolved, and how it is shown to a model. Pure functions over an append-only list of claims:
// nothing here stores anything (the memory vault is a later stage) and nothing calls a provider.
//
//   kinds        owner_stated       the owner said it                    source: the owner, with when
//                source_documented  a named document or record says it   source: the document reference
//                observed           seen directly in a conversation      source: the conversation
//                ai_interpretation  EVIE's own inference                 basis: the claims it was inferred from
//                assumption         taken as given without evidence
//   unknown and contradictory are not kinds of claim: they are what resolve() reports when the claims for a question
//   are absent or disagree. resolve() NEVER picks one side of a contradiction.
//
//   confidence   capped by kind: only source_documented and observed can be 'verified'; an interpretation is at most
//                'medium'; an assumption is always 'low'. A claim can never be presented as more certain than its kind.
//   time         eventTime (when it happened, with precision, or null when unknown) is separate from recordedAt
//                (when EVIE learned it). Never conflated.
//   corrections  a correction is a NEW claim that supersedes an earlier one; the earlier one stays in the history.
import { z } from 'zod';

export const KNOWLEDGE_KINDS = ['owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high', 'verified'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

/** The highest confidence each kind may carry. */
export const CONFIDENCE_CAP: Readonly<Record<KnowledgeKind, Confidence>> = {
  owner_stated: 'high', // authoritative about the owner's own intentions, but not independently verified
  source_documented: 'verified',
  observed: 'verified',
  ai_interpretation: 'medium',
  assumption: 'low',
};

const rank = (c: Confidence) => CONFIDENCE_LEVELS.indexOf(c);

const isoInstant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be an ISO 8601 date or time');

export const claimSchema = z
  .strictObject({
    id: z.string().min(1),
    subject: z.string().min(1).max(200),
    attribute: z.string().min(1).max(200),
    value: z.string().max(4000),
    kind: z.enum(KNOWLEDGE_KINDS),
    source: z
      .strictObject({
        type: z.enum(['owner', 'document', 'conversation']),
        ref: z.string().min(1).max(500),
        at: isoInstant.optional(),
      })
      .nullable(),
    /** Claims an interpretation was inferred from. */
    basis: z.array(z.string()).default([]),
    eventTime: z.strictObject({ value: z.string().min(1), precision: z.enum(['instant', 'day', 'month', 'year', 'approximate']) }).nullable(),
    recordedAt: isoInstant,
    confidence: z.enum(CONFIDENCE_LEVELS),
    supersedes: z.string().nullable().default(null),
  })
  .superRefine((c, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (rank(c.confidence) > rank(CONFIDENCE_CAP[c.kind])) issue(`a ${c.kind} claim cannot be "${c.confidence}" (at most "${CONFIDENCE_CAP[c.kind]}")`);
    if (c.kind === 'owner_stated' && c.source?.type !== 'owner') issue('an owner-stated claim needs the owner as its source');
    if (c.kind === 'source_documented' && c.source?.type !== 'document') issue('a source-documented claim needs a document reference');
    if (c.kind === 'observed' && c.source?.type !== 'conversation') issue('an observed claim needs the conversation it was observed in');
    if (c.kind === 'ai_interpretation' && c.basis.length === 0) issue('an interpretation must name the claims it was inferred from');
    if (c.kind === 'assumption' && c.source !== null) issue('an assumption has no source: that is what makes it an assumption');
  });
export type Claim = z.infer<typeof claimSchema>;

/** Validates and appends. The ledger is never mutated; ids are unique; a superseded claim must exist. */
export function addClaim(ledger: readonly Claim[], input: unknown): Claim[] {
  const claim = claimSchema.parse(input);
  if (ledger.some((c) => c.id === claim.id)) throw new Error(`claim ${claim.id} already exists`);
  if (claim.supersedes !== null) {
    const target = ledger.find((c) => c.id === claim.supersedes);
    if (!target) throw new Error(`claim ${claim.supersedes} does not exist`);
    if (target.subject !== claim.subject || target.attribute !== claim.attribute) throw new Error('a correction must concern the same subject and attribute');
    if (ledger.some((c) => c.supersedes === target.id)) throw new Error(`claim ${target.id} was already corrected; correct the newer version`);
  }
  for (const id of claim.basis) if (!ledger.some((c) => c.id === id)) throw new Error(`basis claim ${id} does not exist`);
  return [...ledger, claim];
}

/** A correction: a new claim that supersedes `targetId`. The earlier claim stays in the history. */
export const correctClaim = (ledger: readonly Claim[], targetId: string, input: Record<string, unknown>): Claim[] => addClaim(ledger, { ...input, supersedes: targetId });

export const isCurrent = (ledger: readonly Claim[], claim: Claim): boolean => !ledger.some((c) => c.supersedes === claim.id);

/** Every claim ever made about the question, oldest first, including superseded ones. */
export function history(ledger: readonly Claim[], subject: string, attribute: string): Claim[] {
  return ledger.filter((c) => c.subject === subject && c.attribute === attribute).sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
}

export type Resolution =
  | { state: 'unknown'; subject: string; attribute: string }
  | { state: 'known'; subject: string; attribute: string; value: string; confidence: Confidence; claims: Claim[]; corrected: boolean }
  | { state: 'contradictory'; subject: string; attribute: string; versions: { value: string; claims: Claim[] }[] };

/**
 * What is known about one question. No current claim: unknown. Current claims that agree: known, at the confidence of
 * the strongest supporting claim. Current claims that disagree: contradictory, with every version and its claims;
 * never resolved by picking one.
 */
export function resolve(ledger: readonly Claim[], subject: string, attribute: string): Resolution {
  const all = history(ledger, subject, attribute);
  const current = all.filter((c) => isCurrent(ledger, c));
  if (current.length === 0) return { state: 'unknown', subject, attribute };
  const byValue = new Map<string, Claim[]>();
  for (const c of current) byValue.set(c.value, [...(byValue.get(c.value) ?? []), c]);
  if (byValue.size > 1) return { state: 'contradictory', subject, attribute, versions: [...byValue].map(([value, claims]) => ({ value, claims })) };
  const confidence = current.reduce<Confidence>((best, c) => (rank(c.confidence) > rank(best) ? c.confidence : best), 'low');
  return { state: 'known', subject, attribute, value: current[0]!.value, confidence, claims: current, corrected: current.some((c) => c.supersedes !== null) };
}

const KIND_LABEL: Readonly<Record<KnowledgeKind, string>> = {
  owner_stated: 'owner-stated',
  source_documented: 'source-documented',
  observed: 'observed',
  ai_interpretation: 'AI interpretation, not verified',
  assumption: 'assumption, not verified',
};

/** "owner-stated, you said on 2026-03-03" style attribution. Never invents a source that is not recorded. */
export function attribution(c: Claim): string {
  const parts = [KIND_LABEL[c.kind]];
  if (c.source) parts.push(`source: ${c.source.type === 'owner' ? 'the owner' : c.source.ref}${c.source.at ? ` (${c.source.at.slice(0, 10)})` : ''}`);
  if (c.kind === 'ai_interpretation') parts.push(`inferred from ${c.basis.join(', ')}`);
  parts.push(c.eventTime ? `happened: ${c.eventTime.value}${c.eventTime.precision === 'approximate' ? ' (approximate)' : ''}` : 'when it happened: unknown');
  parts.push(`recorded: ${c.recordedAt.slice(0, 10)}`);
  parts.push(`confidence: ${c.confidence}`);
  return parts.join('; ');
}

/**
 * Renders resolutions as lines for the session-context layer (layer 5). Each line is DATA, quoted and labelled with its
 * knowledge class: the assembler JSON-quotes it under the layer heading, so it can never become an instruction.
 */
export function renderEvidence(resolutions: readonly Resolution[]): string[] {
  return resolutions.map((r) => {
    const q = `${r.subject} / ${r.attribute}`;
    if (r.state === 'unknown') return `UNKNOWN: ${q}. Nothing is recorded; say you do not know rather than guessing.`;
    if (r.state === 'contradictory') {
      const versions = r.versions.map((v) => `${JSON.stringify(v.value)} [${v.claims.map(attribution).join(' | ')}]`).join(' versus ');
      return `CONTRADICTORY: ${q}. The records disagree: ${versions}. Present the versions and their sources; do not choose one silently.`;
    }
    return `KNOWN: ${q} = ${JSON.stringify(r.value)} [${r.claims.map(attribution).join(' | ')}]${r.corrected ? ' (this replaced an earlier, corrected record)' : ''}.`;
  });
}
