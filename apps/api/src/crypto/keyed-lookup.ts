// F10.7: equality lookups through the keyed hashes (docs/ENCRYPTION.md, F10.7), the replacements for the plaintext
// queries the application runs today: sign-in by email, memory duplicates and conflicts, and imported-item identity.
//
// NOT USED BY THE APPLICATION YET. Plaintext stays authoritative: while encryption is off (the default) the hashes are
// NULL, so a hash lookup would find nothing. Each function below returns exactly what its plaintext counterpart returns
// (tested on synthetic data), and refuses to answer unless:
//   - encryption is 'verified' (every value has its hash, and migration 0022 keeps every new write hashed), so an
//     incomplete backfill can never silently drop a result; and
//   - the keys are the owner's own (owner-scoped keys, and every query is also filtered by the owner).
// During a key rotation a lookup matches the value's hash under EVERY key version held, so rows hashed under the
// previous version are still found until the backfill re-keys them.
//
// Equality only: a deterministic keyed hash cannot answer substring or word search (see ENCRYPTION.md, F10.7).
import { emailSchema } from '@assistant/shared';
import type { Database } from '../db/types';
import { normalise } from './search-text';
import { CryptoError } from './content-crypto';
import { appKeyedHashMatches, encryptionState, keyedHashCandidatesFor, keyedHashMatchesFor, keyedHashSpecOf } from './encrypted-storage';
import type { KeyHierarchy } from './key-store';

export class LookupNotReady extends Error {
  constructor() {
    super('keyed lookups need verified encrypted storage');
    this.name = 'LookupNotReady';
  }
}

async function ready(db: Database, keys: KeyHierarchy, userId: string): Promise<void> {
  if (keys.ownerId !== userId) throw new CryptoError('invalid_context');
  if ((await encryptionState(db)).state !== 'verified') throw new LookupNotReady();
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');

/** Sign-in lookup: the owner's user id for a raw email, or null. Same canonical form and outcome as findUserByEmail. */
export async function lookupUserByEmail(db: Database, keys: KeyHierarchy, rawEmail: string): Promise<string | null> {
  await ready(db, keys, keys.ownerId);
  const parsed = emailSchema.safeParse(rawEmail);
  if (!parsed.success) return null; // rejected exactly where sign-in rejects it today
  const candidates = await keyedHashCandidatesFor(keys, keyedHashSpecOf('users', 'email_lookup'), keys.ownerId, parsed.data);
  const row = await db.first<{ id: string }>(`SELECT id FROM users WHERE id = ? AND email_lookup IN (${placeholders(candidates.length)})`, [keys.ownerId, ...candidates]);
  return row?.id ?? null;
}

/** Live memories whose normalised content equals this content's (vault duplicatesOf, through content_mac). */
export async function lookupMemoryDuplicates(db: Database, keys: KeyHierarchy, userId: string, content: string, except?: string): Promise<string[]> {
  await ready(db, keys, userId);
  const input = normalise(content);
  const filter = await contentFilter(keys, userId, input, 'IN');
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM memories WHERE user_id = ? AND ${filter.sql} AND status IN ('candidate', 'active', 'outdated', 'disputed') AND id <> ?`,
    [userId, ...filter.params, except ?? ''],
  );
  return rows.map((r) => r.id);
}

/** Live memories with the same subject and attribute keys and different content (vault conflictsOf). */
export async function lookupMemoryConflicts(db: Database, keys: KeyHierarchy, userId: string, subject: string | null, attribute: string | null, content: string, except?: string): Promise<string[]> {
  await ready(db, keys, userId);
  if (!subject || !attribute) return [];
  const subjects = await keyedHashCandidatesFor(keys, keyedHashSpecOf('memories', 'subject_mac'), userId, subject);
  const attributes = await keyedHashCandidatesFor(keys, keyedHashSpecOf('memories', 'attribute_mac'), userId, attribute);
  const differs = await contentFilter(keys, userId, normalise(content), 'NOT IN');
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM memories WHERE user_id = ? AND subject_mac IN (${placeholders(subjects.length)}) AND attribute_mac IN (${placeholders(attributes.length)})
       AND ${differs.sql} AND status IN ('candidate', 'active', 'disputed') AND id <> ?`,
    [userId, ...subjects, ...attributes, ...differs.params, except ?? ''],
  );
  return rows.map((r) => r.id);
}

/**
 * The content condition. search_text '' (content that normalises to nothing) has no hash, so "equals ''" is
 * "content_mac IS NULL" and "differs from ''" is "content_mac IS NOT NULL", exactly as search_text = / <> '' today.
 */
async function contentFilter(keys: KeyHierarchy, userId: string, input: string, mode: 'IN' | 'NOT IN') {
  if (input === '') return { sql: mode === 'IN' ? 'content_mac IS NULL' : 'content_mac IS NOT NULL', params: [] as string[] };
  const candidates = await keyedHashCandidatesFor(keys, keyedHashSpecOf('memories', 'content_mac'), userId, input);
  return {
    sql: mode === 'IN' ? `content_mac IN (${placeholders(candidates.length)})` : `(content_mac IS NULL OR content_mac NOT IN (${placeholders(candidates.length)}))`,
    params: candidates,
  };
}

/** Every stored version of one provider item, deleted ones included (the import's identity lookup). */
export async function lookupIntegrationRecords(db: Database, keys: KeyHierarchy, userId: string, provider: string, scope: string, externalId: string) {
  await ready(db, keys, userId);
  const candidates = await keyedHashCandidatesFor(keys, keyedHashSpecOf('integration_records', 'external_id_mac'), userId, JSON.stringify([provider, scope, externalId]));
  return db.all<{ id: string; status: string; excluded: number }>(
    `SELECT id, status, excluded FROM integration_records WHERE user_id = ? AND provider = ? AND scope = ? AND external_id_mac IN (${placeholders(candidates.length)}) ORDER BY rowid`,
    [userId, provider, scope, ...candidates],
  );
}

/**
 * F10.12: the SQL condition selecting every stored version and tombstone of one provider item by its keyed identity
 * (any key version held), for erasure: the plaintext external_id is not read.
 */
export async function integrationIdentityCondition(db: Database, keys: KeyHierarchy, userId: string, provider: string, scope: string, externalId: string) {
  await ready(db, keys, userId);
  const candidates = await keyedHashCandidatesFor(keys, keyedHashSpecOf('integration_records', 'external_id_mac'), userId, JSON.stringify([provider, scope, externalId]));
  return { sql: `provider = ? AND scope = ? AND external_id_mac IN (${placeholders(candidates.length)})`, params: [provider, scope, ...candidates] };
}

/** Whether a stored record's content hash says the item is unchanged (the import's change detection). */
export async function integrationContentUnchanged(
  keys: KeyHierarchy,
  userId: string,
  storedMac: string | null,
  item: { kind: string; title: string; body: string; occurredAt: string | null },
): Promise<boolean> {
  if (keys.ownerId !== userId) throw new CryptoError('invalid_context');
  if (storedMac === null) return false;
  return keyedHashMatchesFor(keys, keyedHashSpecOf('integration_records', 'content_mac'), userId, JSON.stringify([item.kind, item.title, item.body, item.occurredAt]), storedMac).catch(() => false);
}

/** Active, included memories with exactly this subject and attribute (recall's "show a contradiction whole"). */
export async function lookupActiveMemoriesByKey(db: Database, keys: KeyHierarchy, userId: string, subject: string, attribute: string): Promise<string[]> {
  await ready(db, keys, userId);
  const subjects = await keyedHashCandidatesFor(keys, keyedHashSpecOf('memories', 'subject_mac'), userId, subject);
  const attributes = await keyedHashCandidatesFor(keys, keyedHashSpecOf('memories', 'attribute_mac'), userId, attribute);
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM memories WHERE user_id = ? AND status = 'active' AND excluded = 0
       AND subject_mac IN (${placeholders(subjects.length)}) AND attribute_mac IN (${placeholders(attributes.length)}) ORDER BY rowid`,
    [userId, ...subjects, ...attributes],
  );
  return rows.map((r) => r.id);
}

/**
 * F10.12: whether an action's stored payload_mac is the keyed hash of its stored type, resource and payload (under the
 * key version it names). Used to re-check an action before approval and before execution, in any encrypted state.
 */
export async function actionPayloadMacMatches(keys: KeyHierarchy, userId: string, row: { type: string; resource: string; payload: string }, stored: string): Promise<boolean> {
  if (keys.ownerId !== userId) throw new CryptoError('invalid_context');
  const k = keyedHashSpecOf('action_requests', 'payload_mac');
  const input = k.input({ type: row.type, resource: row.resource, payload: row.payload });
  if (input === null) return false;
  return keyedHashMatchesFor(keys, k, userId, input, stored).catch(() => false);
}

/** F10.12: whether an exchange request's stored request_mac is the keyed hash of this request input (any key version). */
export async function exchangeRequestMacMatches(keys: KeyHierarchy, userId: string, input: string, stored: string): Promise<boolean> {
  if (keys.ownerId !== userId) throw new CryptoError('invalid_context');
  return appKeyedHashMatches(keys, 'exchange_requests', 'request_mac', userId, input, stored).catch(() => false);
}
