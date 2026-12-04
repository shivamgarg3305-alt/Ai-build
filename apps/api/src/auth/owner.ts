import { readerFor } from '../crypto/encrypted-read';
import type { Database } from '../db/types';

/**
 * The designated PAPPU owner is the single row of owner_binding (migration 0004). It is written in the same
 * transaction as the bootstrap registration and is immutable afterwards. Owner identity is decided here, from the
 * database, never from request bodies or AI-generated content.
 */
export async function getOwnerUserId(db: Database): Promise<string | null> {
  const row = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
  return row?.user_id ?? null;
}

/** The owner's normalised email (to protect the owner's throttle row from cleanup), or null if unbound. */
export async function getOwnerEmail(db: Database): Promise<string | null> {
  const row = await db.first<{ id: string; email: string }>('SELECT u.id, u.email FROM owner_binding b JOIN users u ON u.id = b.user_id WHERE b.id = 1');
  return row ? ((await (await readerFor(db, row.id)).openOne('users', row))?.email ?? null) : null;
}

export type OwnerCheck = { ok: true } | { ok: false; reason: 'unbound' | 'not_owner' };

/** True only when the binding exists AND names exactly this user. A missing binding fails closed. */
export async function checkOwner(db: Database, userId: string): Promise<OwnerCheck> {
  const owner = await getOwnerUserId(db);
  if (owner === null) return { ok: false, reason: 'unbound' };
  return owner === userId ? { ok: true } : { ok: false, reason: 'not_owner' };
}
