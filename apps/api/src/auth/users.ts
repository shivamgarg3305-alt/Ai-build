import type { PublicUser } from '@assistant/shared';
import { sealerFor } from '../crypto/dual-write';
import { readerFor, readModeIsEncrypted } from '../crypto/encrypted-read';
import { lookupUserByEmail } from '../crypto/keyed-lookup';
import type { Database } from '../db/types';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: string;
  recovery_notice_at?: string | null;
}

const toPublic = (row: UserRow): PublicUser => ({
  id: row.id,
  email: row.email,
  displayName: row.display_name,
  createdAt: row.created_at,
  recoveryNoticeAt: row.recovery_notice_at ?? null,
});

/**
 * Bootstrap registration of the single PAPPU owner. The user row and the owner binding are written in ONE atomic
 * batch (a transaction on SQLite, a D1 batch on Workers): either both exist afterwards or neither does. The guarded
 * INSERT ... WHERE NOT EXISTS makes "first registration wins" atomic, so concurrent attempts cannot both succeed,
 * and the binding INSERT selects the new row by id, so it binds nothing when the user INSERT inserted nothing.
 * Returns null when registration is closed (an account or a binding already exists).
 */
export async function registerOwner(
  db: Database,
  input: { email: string; displayName: string; passwordHash: string },
  now: Date,
): Promise<PublicUser | null> {
  const id = crypto.randomUUID();
  const ts = now.toISOString();
  // F10.6 dual-write (the new owner's own copies; NULL while encryption is off).
  const sealer = await sealerFor(db, id);
  const ct = await sealer.sealRow('users', { rowId: id }, { email: input.email, display_name: input.displayName });
  const emailLookup = await sealer.hash('users', 'email_lookup', { email: input.email }); // F10.7 (NULL while encryption is off)
  await db.batch([
    {
      sql: `INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, email_ct, display_name_ct, email_lookup)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM owner_binding)`,
      params: [id, sealer.stored(input.email), sealer.stored(input.displayName), input.passwordHash, ts, ts, ct['email_ct'] ?? null, ct['display_name_ct'] ?? null, emailLookup],
    },
    { sql: 'INSERT INTO owner_binding (id, user_id, bound_at) SELECT 1, id, ? FROM users WHERE id = ?', params: [ts, id] },
  ]);
  const bound = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1 AND user_id = ?', [id]);
  if (!bound) return null;
  return { id, email: input.email, displayName: input.displayName, createdAt: ts };
}

export async function findPasswordHash(db: Database, userId: string): Promise<{ email: string; passwordHash: string } | null> {
  const row = await (await readerFor(db, userId)).openOne('users', await db.first<{ id: string; email: string; password_hash: string }>('SELECT id, email, password_hash FROM users WHERE id = ?', [userId]));
  return row ? { email: row.email, passwordHash: row.password_hash } : null;
}

/**
 * Sign-in lookup. While encrypted reads are on (F10.8), the email is matched through the owner's keyed lookup hash
 * (F10.7: the same canonical form and outcome as `email = ? COLLATE NOCASE`), and the row is read from its copies.
 */
export async function findUserByEmail(
  db: Database,
  email: string,
): Promise<(PublicUser & { passwordHash: string }) | null> {
  if (await readModeIsEncrypted(db)) {
    const owner = await db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
    if (!owner) return null;
    const reader = await readerFor(db, owner.user_id);
    const id = await lookupUserByEmail(db, await reader.keys(), email);
    const row = id ? await reader.openOne('users', await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [id])) : null;
    return row ? { ...toPublic(row), passwordHash: row.password_hash } : null;
  }
  const row = await db.first<UserRow>('SELECT * FROM users WHERE email = ?', [email]);
  return row ? { ...toPublic(row), passwordHash: row.password_hash } : null;
}

export async function findUserById(db: Database, id: string): Promise<PublicUser | null> {
  const row = await (await readerFor(db, id)).openOne('users', await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [id]));
  return row ? toPublic(row) : null;
}
