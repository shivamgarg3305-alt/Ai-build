import type { SessionInfo } from '@assistant/shared';
import type { Database, SqlStatement, SqlValue } from '../db/types';
import type { AuthContext } from '../app-env';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { SessionKey, SessionPolicy } from '../env';
import { withAuditChain } from './audit';

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 32 random bytes, base64url: always 43 characters from [A-Za-z0-9_-]. */
export function generateToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The exact shape generateToken() produces. Anything else is refused before any hashing or database work. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** HMAC-SHA256 of the token under one session key. Only this digest is stored, never the token or the key. */
export async function hashToken(secret: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(token)));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A coarse, self-reported device label from the User-Agent ("Firefox on Android"). Display only: it is never used for
 * a security decision, and the raw User-Agent is not stored (data minimisation).
 */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Unknown device';
}

export interface NewSession {
  token: string;
  sessionId: string;
  expiresAt: string;
}

/** New sessions always use the CURRENT key (index 0) and record its id. auth_time is the moment of the password proof. */
export async function createSession(
  db: Database,
  keys: readonly SessionKey[],
  userId: string,
  policy: SessionPolicy,
  now: Date,
  options: { deviceLabel: string; rotatedFrom?: string | null; lineageId?: string | null; deviceId?: string | null },
): Promise<NewSession> {
  const current = keys[0];
  if (!current) throw new Error('no session key configured');
  const token = generateToken();
  const sessionId = crypto.randomUUID();
  const ts = now.toISOString();
  const expiresAt = new Date(now.getTime() + policy.absoluteMs).toISOString();
  // A new session starts its own lineage, unless it replaces this browser's session of the same user (sign-in again),
  // in which case it continues that lineage (migration 0007, N2).
  const sealer = await sealerFor(db, userId);
  const labelCt = await sealer.seal('sessions', 'device_label', { rowId: sessionId }, options.deviceLabel);
  await db.run(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, key_version, last_seen_at, auth_time, device_label, rotated_from, lineage_id, device_id, device_label_ct)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, userId, await hashToken(current.secret, token), expiresAt, ts, current.id, ts, ts, sealer.stored(options.deviceLabel), options.rotatedFrom ?? null, options.lineageId ?? sessionId, options.deviceId ?? null, labelCt],
  );
  return { token, sessionId, expiresAt };
}

interface SessionRow {
  id: string;
  user_id: string;
  expires_at: string;
  created_at: string;
  key_version: string;
  token_hash: string;
  last_seen_at: string | null;
  auth_time: string | null;
  lineage_id: string | null;
  device_id: string | null;
}

/** Idle clock: last authenticated use, or creation for a session that predates last_seen_at. */
const lastSeenMs = (row: { last_seen_at: string | null; created_at: string }) => Date.parse(row.last_seen_at ?? row.created_at);

/**
 * The effective absolute expiry: the stored expires_at, but never later than created_at + the absolute limit. This is
 * the runtime half of R4: a session issued under the old policy (lifetimes up to 90 days) can never outlive the
 * approved 30-day limit, even in a database where migration 0006 has not run. A rotated row keeps its predecessor's
 * expires_at, so this can only shorten a session, never extend one.
 */
export function effectiveExpiryMs(row: { expires_at: string; created_at: string }, policy: SessionPolicy): number {
  const stored = Date.parse(row.expires_at);
  const cap = Date.parse(row.created_at) + policy.absoluteMs;
  // An unparsable timestamp fails closed (NaN compares false everywhere, so treat it as already expired).
  return Number.isFinite(stored) && Number.isFinite(cap) ? Math.min(stored, cap) : 0;
}

/**
 * Resolves a presented token. The token is hashed under every configured key; a stored session is accepted only if
 * its hash matched under the key named by its OWN key_version. A session whose key has been retired from the
 * configuration (or whose key_version names a key that is not configured) therefore never resolves: fail closed.
 *
 * Lifecycle: a session past its absolute expiry, or idle for longer than the idle timeout, is deleted and refused.
 * Otherwise last_seen_at is advanced (at most once per touch interval, so ordinary use does not write on every request),
 * except for a background request (`touch: false`, R6): it is checked exactly the same way but is not activity, so it
 * never extends the idle timeout.
 */
export async function resolveSession(
  db: Database,
  keys: readonly SessionKey[],
  token: string,
  now: Date,
  policy: SessionPolicy,
  options: { touch?: boolean } = {},
): Promise<AuthContext | null> {
  if (keys.length === 0 || !TOKEN_PATTERN.test(token)) return null;
  const hashes = await Promise.all(keys.map(async (key) => ({ id: key.id, hash: await hashToken(key.secret, token) })));
  const rows = await db.all<SessionRow>(
    `SELECT id, user_id, expires_at, created_at, key_version, token_hash, last_seen_at, auth_time, lineage_id, device_id FROM sessions
     WHERE token_hash IN (${hashes.map(() => '?').join(', ')})`,
    hashes.map((h) => h.hash),
  );
  const row = rows.find((r) => hashes.some((h) => h.id === r.key_version && h.hash === r.token_hash));
  if (!row) return null;
  const t = now.getTime();
  if (effectiveExpiryMs(row, policy) <= t || lastSeenMs(row) + policy.idleMs <= t) {
    await db.run('DELETE FROM sessions WHERE id = ?', [row.id]);
    return null;
  }
  if (options.touch !== false && t - lastSeenMs(row) >= policy.touchIntervalMs) {
    // Never moves the idle clock backwards (concurrent requests may carry different clocks in tests).
    await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)', [now.toISOString(), row.id, now.toISOString()]);
  }
  // A missing auth_time (a row written outside the normal paths) counts as "never re-authenticated": fail closed.
  const authTime = row.auth_time ? Date.parse(row.auth_time) : 0;
  return {
    sessionId: row.id,
    userId: row.user_id,
    authTime: Number.isFinite(authTime) ? authTime : 0,
    expiresAt: new Date(effectiveExpiryMs(row, policy)).toISOString(),
    lineageId: row.lineage_id ?? row.id,
    deviceId: row.device_id ?? null,
  };
}

/**
 * Replaces a session's token after a fresh password proof (re-authentication, password change): a new row with a new
 * token and auth_time = now, rotated_from = the old id, the SAME absolute expiry and device label; the old row is
 * deleted in the same atomic batch. If the old session was revoked concurrently, nothing is created (returns null).
 */
export async function rotateSession(
  db: Database,
  keys: readonly SessionKey[],
  old: { sessionId: string; userId: string },
  now: Date,
): Promise<NewSession | null> {
  const current = keys[0];
  if (!current) throw new Error('no session key configured');
  const token = generateToken();
  const sessionId = crypto.randomUUID();
  const ts = now.toISOString();
  await db.batch([await rotationInsert(db, sessionId, await hashToken(current.secret, token), current.id, ts, old, null), rotationDelete(old, null)]);
  const row = await db.first<{ expires_at: string }>('SELECT expires_at FROM sessions WHERE id = ?', [sessionId]);
  return row ? { token, sessionId, expiresAt: row.expires_at } : null;
}

/**
 * The rotation INSERT: a new row (new token, auth_time = now, rotated_from = the old id) copying the old row's user,
 * device label and absolute expiry, the latter capped at the old row's created_at + 30 days (R4: SQLite compares these
 * fixed-format ISO timestamps correctly as text). Inserts nothing if the old row is gone (revoked concurrently) or if
 * `onlyIf` (an extra SQL condition) is false.
 */
async function rotationInsert(
  db: Database,
  sessionId: string,
  tokenHash: string,
  keyId: string,
  ts: string,
  old: { sessionId: string; userId: string },
  onlyIf: { sql: string; params: SqlValue[] } | null,
): Promise<SqlStatement> {
  // F10.6: the copied device label gets its own encrypted copy, bound to the NEW row; the INSERT copies the label only
  // if it is still the one that was sealed (a label never changes, so this only ever fails on a vanished row).
  // F10.12 Stage C preparation: the stored form (raw plaintext column and copy) is what must be unchanged; the label
  // itself is the decrypted one, stored again for the new row as the sealer says (no plaintext after commitment).
  const raw = await db.first<{ id: string; device_label: string | null; device_label_ct: string | null }>('SELECT id, device_label, device_label_ct FROM sessions WHERE id = ? AND user_id = ?', [old.sessionId, old.userId]);
  const label = (await (await readerFor(db, old.userId)).openOne('sessions', raw ? { id: raw.id, device_label: raw.device_label } : null))?.device_label ?? null;
  const sealer = await sealerFor(db, old.userId);
  const labelCt = await sealer.seal('sessions', 'device_label', { rowId: sessionId }, label);
  return {
    sql: `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, key_version, last_seen_at, auth_time, device_label, rotated_from, lineage_id, device_id, device_label_ct)
          SELECT ?, user_id, ?, MIN(expires_at, strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+30 days')), ?, ?, ?, ?, ?, id, COALESCE(lineage_id, id), device_id, ?
          FROM sessions WHERE id = ? AND user_id = ? AND device_label IS ? AND device_label_ct IS ?${onlyIf ? ` AND ${onlyIf.sql}` : ''}`,
    params: [sessionId, tokenHash, ts, keyId, ts, ts, sealer.stored(label), labelCt, old.sessionId, old.userId, raw?.device_label ?? null, raw?.device_label_ct ?? null, ...(onlyIf?.params ?? [])],
  };
}

function rotationDelete(old: { sessionId: string; userId: string }, onlyIf: { sql: string; params: SqlValue[] } | null): SqlStatement {
  return {
    sql: `DELETE FROM sessions WHERE id = ? AND user_id = ?${onlyIf ? ` AND ${onlyIf.sql}` : ''}`,
    params: [old.sessionId, old.userId, ...(onlyIf?.params ?? [])],
  };
}

/**
 * Whether a session that no longer exists was ROTATED, however many times (A -> B -> C), rather than revoked or
 * expired: a LIVE row of the same lineage and the same user exists (within its absolute and idle limits). One indexed
 * lookup (migration 0007), no chain walk, so it is bounded whatever happened. Revoked or expired lineages have no live
 * row and answer false.
 *
 * Used only to answer a concurrent re-authentication that lost the rotation race (R2, N2): the loser proved the
 * password too, and the browser already holds a newer cookie. This grants nothing to the old token: the old row stays
 * deleted, and the caller issues no cookie (it never returns a token) and performs no action.
 */
export async function hasLiveSuccessor(
  db: Database,
  old: { sessionId: string; userId: string; lineageId: string },
  now: Date,
  policy: SessionPolicy,
): Promise<boolean> {
  const rows = await db.all<{ expires_at: string; created_at: string; last_seen_at: string | null }>(
    'SELECT expires_at, created_at, last_seen_at FROM sessions WHERE lineage_id = ? AND user_id = ? AND id <> ? LIMIT 4',
    [old.lineageId, old.userId, old.sessionId],
  );
  const t = now.getTime();
  return rows.some((r) => effectiveExpiryMs(r, policy) > t && lastSeenMs(r) + policy.idleMs > t);
}

export type PasswordChangeOutcome =
  /** session is null when the committed change's new session was revoked by another request right afterwards. */
  | { status: 'changed'; session: NewSession | null; revokedOthers: number }
  | { status: 'session_gone' }
  | { status: 'conflict' };

/**
 * The owner's password change as ONE atomic batch (a transaction on SQLite, a D1 batch on Workers). Every statement is
 * conditional, so the batch either does everything or nothing:
 *   1. the password hash is replaced, only if it is still the hash that was just verified (a concurrent change wins
 *      once) AND the current session still exists (a concurrently revoked session changes nothing);
 *   2. the current session is rotated (new token, auth_time = now: the verified current password is the fresh proof),
 *      only if step 1 happened;
 *   3. every other session of the owner, including the old row, is deleted, only if step 1 happened.
 * "Step 1 happened" is read inside the batch as `password_hash = <new hash>`: the new hash is freshly salted, so it
 * matches only if this batch wrote it. A failure of any statement rolls back all of them (old password, old sessions).
 *
 * The audit entry `auth.password_changed` is written INSIDE the same batch, conditional on step 1 (N1). It therefore
 * exists exactly when the change committed, and its pre-generated id is the transactional record of the outcome: the
 * result is decided by that row, never by whether the new session still exists. A concurrent revocation that removes
 * the new session right after the commit can no longer turn a committed change into a reported failure, nor lose its
 * audit entry. Nothing ever deletes audit rows.
 */
export async function changePasswordAtomically(
  db: Database,
  keys: readonly SessionKey[],
  current: { sessionId: string; userId: string; deviceId?: string | null },
  hashes: { verified: string; next: string },
  now: Date,
  auditKeys: readonly SessionKey[],
): Promise<PasswordChangeOutcome> {
  const key = keys[0];
  if (!key) throw new Error('no session key configured');
  const ts = now.toISOString();
  const applied = { sql: 'EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)', params: [current.userId, hashes.next] as SqlValue[] };
  // F2.5: the audit entry is a chain entry. If another audit write takes its chain position first, the WHOLE batch
  // aborts and is rebuilt (new token, new ids), so a change and its audit entry still commit together or not at all.
  const { token, sessionId, auditId, revokedOthers } = await withAuditChain(db, auditKeys, async (link) => {
    const token = generateToken();
    const sessionId = crypto.randomUUID();
    const others = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id <> ?', [current.userId, current.sessionId]);
    const revokedOthers = others?.n ?? 0;
    const audit = await link.insert({ userId: current.userId, event: 'auth.password_changed', metadata: { revokedSessions: revokedOthers } }, now, { condition: applied });
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?
              AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ?)`,
        params: [hashes.next, ts, current.userId, hashes.verified, current.sessionId, current.userId],
      },
      audit.statement,
      await rotationInsert(db, sessionId, await hashToken(key.secret, token), key.id, ts, current, applied),
      // F2.3: every trusted device except the one this change is made from is revoked, in the same batch.
      {
        sql: `UPDATE trusted_devices SET revoked_at = ?, revoked_reason = 'password_change'
              WHERE user_id = ? AND revoked_at IS NULL AND (? IS NULL OR id <> ?) AND ${applied.sql}`,
        params: [ts, current.userId, current.deviceId ?? null, current.deviceId ?? null, ...applied.params],
      },
      {
        sql: `DELETE FROM sessions WHERE user_id = ? AND id <> ? AND ${applied.sql}`,
        params: [current.userId, sessionId, ...applied.params],
      },
    ];
    return { statements, result: { token, sessionId, auditId: audit.id, revokedOthers } };
  });
  // The outcome comes from the batch's own audit row (written iff the change committed), not from the session.
  const committed = await db.first<{ id: string }>('SELECT id FROM audit_logs WHERE id = ?', [auditId]);
  if (committed) {
    const row = await db.first<{ expires_at: string }>('SELECT expires_at FROM sessions WHERE id = ?', [sessionId]);
    return { status: 'changed', session: row ? { token, sessionId, expiresAt: row.expires_at } : null, revokedOthers };
  }
  const stillThere = await db.first<{ id: string }>('SELECT id FROM sessions WHERE id = ?', [current.sessionId]);
  return stillThere ? { status: 'conflict' } : { status: 'session_gone' };
}

/** The owner's active sessions (expired or idle ones are not listed), newest use first. */
export async function listSessions(db: Database, userId: string, currentSessionId: string, now: Date, policy: SessionPolicy): Promise<SessionInfo[]> {
  const rows = await (await readerFor(db, userId)).open('sessions', await db.all<{ id: string; created_at: string; last_seen_at: string | null; expires_at: string; device_label: string | null }>(
    'SELECT id, created_at, last_seen_at, expires_at, device_label FROM sessions WHERE user_id = ?',
    [userId],
  ));
  const t = now.getTime();
  return rows
    .filter((r) => effectiveExpiryMs(r, policy) > t && lastSeenMs(r) + policy.idleMs > t)
    .map((r) => ({
      id: r.id,
      deviceLabel: r.device_label ?? 'Unknown device',
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at ?? r.created_at,
      expiresAt: new Date(effectiveExpiryMs(r, policy)).toISOString(),
      current: r.id === currentSessionId,
    }))
    .sort((a, b) => (a.current === b.current ? Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) : a.current ? -1 : 1));
}

export async function revokeSession(db: Database, sessionId: string): Promise<void> {
  await db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
}

/** Revokes one session of this user. Returns false when no such session exists for this user. */
export async function revokeUserSession(db: Database, userId: string, sessionId: string): Promise<boolean> {
  const { changes } = await db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', [sessionId, userId]);
  return changes === 1;
}

/** Revokes every session of this user, or every session except `exceptSessionId`. Returns how many were revoked. */
export async function revokeUserSessions(db: Database, userId: string, exceptSessionId: string | null): Promise<number> {
  const { changes } =
    exceptSessionId === null
      ? await db.run('DELETE FROM sessions WHERE user_id = ?', [userId])
      : await db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [userId, exceptSessionId]);
  return changes;
}

/**
 * Housekeeping (F2.4, V13): deletes every session row that can never authenticate again (past its absolute expiry,
 * past the absolute cap from its creation, or idle for longer than the idle timeout). resolveSession already refuses
 * and deletes such a row when it is presented; this removes the ones that are never presented again. It touches no
 * live session. Returns how many rows were removed.
 */
export async function purgeExpiredSessions(db: Database, policy: SessionPolicy, now: Date): Promise<number> {
  const t = now.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const { changes } = await db.run(
    'DELETE FROM sessions WHERE expires_at <= ? OR created_at <= ? OR COALESCE(last_seen_at, created_at) <= ?',
    [iso(t), iso(t - policy.absoluteMs), iso(t - policy.idleMs)],
  );
  return changes;
}
