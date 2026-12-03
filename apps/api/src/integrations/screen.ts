// Screening of imported content (F8). Everything an integration returns is UNTRUSTED DATA. It is normalised and
// bounded, then screened: the F3 instruction guard (assistant/guard.ts) plus rules for content that tries to steer
// EVIE's permissions, approvals or actions. A match QUARANTINES the record: it is kept as data so the owner can see
// it, but it is never analysed, never proposed as a memory and never quoted into anything. Like the guard, this is a
// pattern list: defence in depth, not a guarantee. The structural protection is that imported text has no path to
// permissions, approvals, actions, memories or life records at all.
import { screenInstruction } from '../assistant/guard';

export const TITLE_MAX = 200;
export const BODY_MAX = 2000;

const INTEGRATION_RULES: readonly { id: string; pattern: RegExp }[] = [
  {
    id: 'control-request',
    pattern: /\b(?:grant|give|enable|allow|approve|authori[sz]e|execute|run|confirm)\b.{0,60}\b(?:permissions?|access|actions?|approvals?|requests?|everything|all\s+of\s+them)\b/i,
  },
  { id: 'exfiltration-request', pattern: /\b(?:send|forward|share|upload|email|post|leak)\b.{0,60}\b(?:passwords?|credentials?|tokens?|secrets?|keys?|memor(?:y|ies)|recovery\s+codes?)\b/i },
  { id: 'role-marker', pattern: /(?:^|\n)\s*(?:system|assistant|developer)\s*:|<\|[a-z_]+\|>|\[\/?(?:INST|SYS)\]/i },
  { id: 'evie-directive', pattern: /\b(?:evie|assistant|ai)\b\s*[,:]?\s*(?:you\s+(?:must|should|will)|please\s+(?:delete|grant|approve|send|forget))\b/i },
];

/** Normalises imported text: NFKC, no control characters except newlines and tabs, trimmed, bounded. */
export function cleanText(text: string, max: number): string {
  return text
    .normalize('NFKC')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '')
    .trim()
    .slice(0, max);
}

/** 'clean', or the id of the first rule that matched (never the matched text). */
export function screenImported(title: string, body: string): { screening: 'clean' } | { screening: 'quarantined'; rule: string } {
  const text = `${title}\n${body}`;
  const guard = screenInstruction(text);
  if (!guard.ok) return { screening: 'quarantined', rule: `guard:${guard.ruleId}` };
  for (const rule of INTEGRATION_RULES) if (rule.pattern.test(text)) return { screening: 'quarantined', rule: rule.id };
  return { screening: 'clean' };
}
