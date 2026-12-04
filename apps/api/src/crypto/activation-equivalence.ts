// F10.10a: before application reads switch to the encrypted copies, the encrypted read path must give exactly the same
// answers as the plaintext path: search, equality lookup (sign-in email, import identity), duplicate detection and
// conflict detection. Both paths are the application's own functions; the encrypted one is run against a read-only
// view that reports the state as 'verified' (nothing is written through it, and the real state is not changed).
// Reports counts per check only: never content, never the query terms.
import { findUserByEmail } from '../auth/users';
import { lookupIntegrationRecords } from './keyed-lookup';
import type { KeyHierarchy } from './key-store';
import { normalise } from './search-text';
import type { Database } from '../db/types';
import { searchEntities } from '../life/graph';
import { conflictsOf, duplicatesOf, searchMemories } from '../memory/vault';

export interface EquivalenceCheck {
  check: string;
  compared: number;
  mismatched: number;
}
export interface EquivalenceReport {
  ok: boolean;
  checks: EquivalenceCheck[];
  /** The encrypted path refused (integrity or availability): never equivalent. */
  errors: number;
}

/** A read-only view of the database in which reads behave as in the 'verified' state. Writes are refused. */
export function asIfVerified(db: Database): Database {
  const refuse = async () => {
    throw new Error('the equivalence view is read-only');
  };
  return {
    ...db,
    driver: db.driver,
    all: db.all.bind(db),
    first: (async (sql: string, params?: unknown[]) =>
      /FROM encryption_state/.test(sql) ? { state: 'verified', dk_version: null } : db.first(sql, params as never)) as Database['first'],
    run: refuse as unknown as Database['run'],
    batch: refuse as unknown as Database['batch'],
    ping: db.ping.bind(db),
  };
}

const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id).join(',');
/** Query terms taken from the data itself (in memory only; never reported): words and fragments, plus a miss. */
function termsOf(texts: readonly string[], cap = 40): string[] {
  const out = new Set<string>(['zz-no-such-term-zz']);
  for (const t of texts) {
    const words = normalise(t).split(' ').filter((w) => w.length >= 3);
    for (const w of words.slice(0, 2)) {
      out.add(w);
      out.add(w.slice(1, -1));
    }
    if (words.length >= 2) out.add(`${words[0]} ${words[1]}`);
    if (out.size >= cap) break;
  }
  return [...out].filter((t) => t.length > 0);
}

export async function checkEquivalence(db: Database, keys: KeyHierarchy, ownerId: string): Promise<EquivalenceReport> {
  const enc = asIfVerified(db);
  const checks: EquivalenceCheck[] = [];
  let errors = 0;
  const compare = async (check: string, cases: (() => Promise<[string, string]>)[]) => {
    const c: EquivalenceCheck = { check, compared: 0, mismatched: 0 };
    for (const run of cases) {
      c.compared++;
      try {
        const [plain, encrypted] = await run();
        if (plain !== encrypted) c.mismatched++;
      } catch {
        errors++;
        c.mismatched++;
      }
    }
    checks.push(c);
  };
  const memories = await db.all<{ id: string; content: string; subject: string | null; attribute: string | null; status: string }>(
    "SELECT id, content, subject, attribute, status FROM memories WHERE user_id = ? AND status IN ('candidate', 'active', 'outdated', 'disputed') ORDER BY rowid",
    [ownerId],
  );
  const entities = await db.all<{ title: string }>("SELECT title FROM life_entities WHERE user_id = ? AND status <> 'deleted' ORDER BY rowid", [ownerId]);
  const owner = await db.first<{ email: string }>('SELECT email FROM users WHERE id = ?', [ownerId]);
  const records = await db.all<{ provider: string; scope: string; external_id: string }>(
    'SELECT DISTINCT provider, scope, external_id FROM integration_records WHERE user_id = ? ORDER BY provider, scope, external_id',
    [ownerId],
  );

  await compare('sign_in_email_lookup', owner ? [owner.email, owner.email.toUpperCase(), `zz-${owner.email}`].map((e) => async () => [String((await findUserByEmail(db, e))?.id ?? null), String((await findUserByEmail(enc, e))?.id ?? null)] as [string, string]) : []);
  await compare('memory_search', termsOf(memories.map((m) => m.content)).flatMap((q) => [false, true].map((includeHistory) => async () => {
    const a = await searchMemories({ db, userId: ownerId }, { q, includeHistory });
    const b = await searchMemories({ db: enc, userId: ownerId }, { q, includeHistory });
    return [`${ids(a.memories)}|${a.limited}`, `${ids(b.memories)}|${b.limited}`] as [string, string];
  })));
  await compare('life_search', termsOf(entities.map((e) => e.title)).map((q) => async () => {
    const a = await searchEntities({ db, userId: ownerId }, { q });
    const b = await searchEntities({ db: enc, userId: ownerId }, { q });
    return [`${ids(a.entities)}|${a.limited}`, `${ids(b.entities)}|${b.limited}`] as [string, string];
  }));
  await compare('memory_duplicates', memories.map((m) => async () => [(await duplicatesOf(db, ownerId, m.content, m.id)).sort().join(','), (await duplicatesOf(enc, ownerId, m.content, m.id)).sort().join(',')] as [string, string]));
  await compare('memory_conflicts', memories.filter((m) => m.subject && m.attribute).map((m) => async () => [
    (await conflictsOf(db, ownerId, m.subject, m.attribute, m.content, m.id)).sort().join(','),
    (await conflictsOf(enc, ownerId, m.subject, m.attribute, m.content, m.id)).sort().join(','),
  ] as [string, string]));
  await compare('import_identity_lookup', records.map((r) => async () => {
    const plain = await db.all<{ id: string }>('SELECT id FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND external_id = ? ORDER BY id', [ownerId, r.provider, r.scope, r.external_id]);
    const encrypted = (await lookupIntegrationRecords(enc, keys, ownerId, r.provider, r.scope, r.external_id)) as { id: string }[];
    return [plain.map((x) => x.id).join(','), [...encrypted].map((x) => x.id).sort().join(',')] as [string, string];
  }));
  return { ok: errors === 0 && checks.every((c) => c.mismatched === 0), checks, errors };
}
