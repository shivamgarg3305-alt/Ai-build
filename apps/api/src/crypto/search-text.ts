// The derived search text of memories and life entities (moved here unchanged from memory/vault.ts and life/graph.ts in
// F10.8, so the encrypted read path and verifyBackfill can derive it without an import cycle). The plaintext
// `search_text` columns hold exactly these values for every row the application wrote; F10.8's decrypt-and-match
// recomputes them from the decrypted content, and verifyBackfill refuses 'verified' where a stored value differs.
import type { LifeDetails } from '@assistant/shared';

/** Lower case, NFKC, whitespace collapsed, surrounding punctuation removed. */
export const normalise = (text: string) => text.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').replace(/^[\s.,;:!?"'()-]+|[\s.,;:!?"'()-]+$/g, '').trim();

/** A life entity's search text: its title and the text fields of its current details. */
export const lifeSearchText = (title: string, d: LifeDetails) =>
  normalise([title, d.description, d.context, d.chosen, d.reasoning, d.actualOutcome, d.lessons, ...(d.options ?? [])].filter(Boolean).join(' '));
