import type { Database } from '../db/types';
import type { AuthContext } from '../app-env';
import type { SessionKey } from '../env';

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** HMAC-SHA256 of the token under one session key. Only this digest is stored, never the token or the key. */
export async function hashToken(secret: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(token)));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** New sessions always use the CURRENT key (index 0) and record its id. */
export async function createSession(
  db: Database,
  keys: readonly SessionKey[],
  userId: string,
  ttlHours: number,
  now: Date,
): Promise<{ token: string; expiresAt: string }> {
  const current = keys[0];
  if (!current) throw new Error('no session key configured');
  const token = generateToken();
  const expiresAt = new Date(now.getTime() + ttlHours * 3_600_000).toISOString();
  await db.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, key_version) VALUES (?, ?, ?, ?, ?, ?)', [
    crypto.randomUUID(),
    userId,
    await hashToken(current.secret, token),
    expiresAt,
    now.toISOString(),
    current.id,
  ]);
  return { token, expiresAt };
}

/**
 * Resolves a presented token. The token is hashed under every configured key; a stored session is accepted only if
 * its hash matched under the key named by its OWN key_version. A session whose key has been retired from the
 * configuration (or whose key_version names a key that is not configured) therefore never resolves: fail closed.
 */
export async function resolveSession(
  db: Database,
  keys: readonly SessionKey[],
  token: string,
  now: Date,
): Promise<AuthContext | null> {
  if (keys.length === 0) return null;
  const hashes = await Promise.all(keys.map(async (key) => ({ id: key.id, hash: await hashToken(key.secret, token) })));
  const rows = await db.all<{ id: string; user_id: string; expires_at: string; key_version: string; token_hash: string }>(
    `SELECT id, user_id, expires_at, key_version, token_hash FROM sessions WHERE token_hash IN (${hashes.map(() => '?').join(', ')})`,
    hashes.map((h) => h.hash),
  );
  const row = rows.find((r) => hashes.some((h) => h.id === r.key_version && h.hash === r.token_hash));
  if (!row) return null;
  if (Date.parse(row.expires_at) <= now.getTime()) {
    await db.run('DELETE FROM sessions WHERE id = ?', [row.id]);
    return null;
  }
  return { sessionId: row.id, userId: row.user_id };
}

export async function revokeSession(db: Database, sessionId: string): Promise<void> {
  await db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
}
