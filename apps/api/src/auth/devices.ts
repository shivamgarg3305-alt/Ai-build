// Trusted devices (F2.3; PAPPU F2 v2 §1 and v2.1 §1).
//
// A trusted device is a browser that completed a full sign-in (correct password, not throttled). It holds an HttpOnly
// __Host- cookie "<device id>.<secret>"; the server stores only HMAC(DEVICE_KEYS[key_version], secret). The cookie is
// NOT a session and grants no access by itself: the password is still required. It only decides which throttle
// bucket an attempt is charged to (its own, instead of the account bucket and the global valve), so the owner's known
// devices keep working while the account is under attack.
//
// The device id in the cookie is never trusted as proof: a device counts only when the secret's HMAC matches the
// stored hash for that id, under the key version recorded on the row, for a device that is not revoked or expired,
// and (at sign-in) belongs to the account whose password is being tried.
import { DEVICE_COOKIE, type DeviceInfo } from '@assistant/shared';
import type { Database, SqlStatement } from '../db/types';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { DevicePolicy, SessionKey } from '../env';
import { timingSafeEqual } from './password';

const encoder = new TextEncoder();
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export type DeviceRevocationReason = 'owner' | 'password_change' | 'sign_out' | 'recovery' | 'failures' | 'reuse_detected' | 'limit';

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`pappu.trusted-device.v1\u0000${message}`)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

const sameHex = (a: string | null, b: string) => a !== null && a.length === b.length && timingSafeEqual(fromHex(a), fromHex(b));

/** The device cookie (same attributes as the session cookie); Max-Age is the device's remaining absolute lifetime. */
export function deviceCookie(deviceId: string, secret: string, expiresAt: string, now: Date): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000));
  return `${DEVICE_COOKIE}=${deviceId}.${secret}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedDeviceCookie(): string {
  return `${DEVICE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/** Parses the device cookie. Anything malformed, or the name present twice, is "no device" (never an error). */
export function readDeviceCookie(cookieHeader: string | null | undefined): { deviceId: string; secret: string } | null {
  if (!cookieHeader) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const at = part.indexOf('=');
    if (at >= 0 && part.slice(0, at).trim() === DEVICE_COOKIE) values.push(part.slice(at + 1).trim());
  }
  if (values.length !== 1) return null;
  const [deviceId, secret, extra] = values[0]!.split('.');
  if (extra !== undefined || !deviceId || !secret || !DEVICE_ID.test(deviceId) || !SECRET.test(secret)) return null;
  return { deviceId, secret };
}

interface DeviceRow {
  id: string;
  user_id: string;
  token_hash: string;
  prev_token_hash: string | null;
  prev_valid_until: string | null;
  key_version: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  revoked_at: string | null;
}

/**
 * The result of presenting a device cookie:
 *   current   the secret matches the device's current hash
 *   grace     the secret is the one replaced moments ago by a concurrent legitimate sign-in (within graceMs): accepted
 *             for throttling only, never rotated again and never given a new cookie
 *   replayed  the secret is a replaced one presented after the grace period: a copy exists, so the device has just
 *             been revoked ('reuse_detected'); treated as no device
 *   none      unknown id, wrong secret, revoked, expired, unused for too long, or a key version no longer configured
 */
export type PresentedDevice =
  | { status: 'current' | 'grace'; deviceId: string; userId: string; presentedHash: string; expiresAt: string }
  | { status: 'replayed'; deviceId: string; userId: string }
  | { status: 'none' };

export async function presentDevice(
  db: Database,
  keys: readonly SessionKey[],
  cookieHeader: string | null | undefined,
  now: Date,
  policy: DevicePolicy,
): Promise<PresentedDevice> {
  const cookie = readDeviceCookie(cookieHeader);
  if (!cookie || keys.length === 0) return { status: 'none' };
  const row = await db.first<DeviceRow>(
    'SELECT id, user_id, token_hash, prev_token_hash, prev_valid_until, key_version, created_at, last_used_at, expires_at, revoked_at FROM trusted_devices WHERE id = ?',
    [cookie.deviceId],
  );
  if (!row || row.revoked_at !== null) return { status: 'none' };
  const t = now.getTime();
  if (Date.parse(row.expires_at) <= t || Date.parse(row.last_used_at) + policy.idleMs <= t) return { status: 'none' };
  const key = keys.find((k) => k.id === row.key_version);
  const presented = key ? await hmacHex(key.secret, cookie.secret) : null;
  // A rotated row is written under the CURRENT key, but the previous hash may be under an older one: check both.
  const presentedAny = await Promise.all(keys.map((k) => hmacHex(k.secret, cookie.secret)));
  if (presented && sameHex(row.token_hash, presented)) {
    return { status: 'current', deviceId: row.id, userId: row.user_id, presentedHash: presented, expiresAt: row.expires_at };
  }
  const previous = presentedAny.find((h) => sameHex(row.prev_token_hash, h));
  if (!previous) return { status: 'none' }; // a wrong or garbage secret never revokes anything
  if (row.prev_valid_until && Date.parse(row.prev_valid_until) > t) {
    return { status: 'grace', deviceId: row.id, userId: row.user_id, presentedHash: previous, expiresAt: row.expires_at };
  }
  // Replay of a rotated secret after the grace period: revoke the device and its sessions.
  const revoked = await revokeDevices(db, row.user_id, { only: row.id }, 'reuse_detected', now);
  return revoked > 0 ? { status: 'replayed', deviceId: row.id, userId: row.user_id } : { status: 'none' };
}

export interface IssuedDevice {
  deviceId: string;
  secret: string;
  expiresAt: string;
}

/**
 * Registers a new trusted device after a fully successful sign-in. At most policy.maxActive devices stay active: the
 * device unused for longest is revoked ('limit') in the same batch.
 */
export async function issueDevice(db: Database, keys: readonly SessionKey[], userId: string, label: string, now: Date, policy: DevicePolicy): Promise<IssuedDevice> {
  const key = keys[0];
  if (!key) throw new Error('no device key configured');
  const deviceId = crypto.randomUUID();
  const secret = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const ts = now.toISOString();
  const expiresAt = new Date(now.getTime() + policy.absoluteMs).toISOString();
  const active = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL', [userId]))?.n ?? 0;
  const overflow = Math.max(0, active + 1 - policy.maxActive);
  const statements: SqlStatement[] = [];
  if (overflow > 0) {
    const stale = await db.all<{ id: string }>('SELECT id FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_used_at, created_at LIMIT ?', [userId, overflow]);
    for (const { id } of stale) statements.push(...revocationStatements(userId, id, 'limit', ts));
  }
  const sealer = await sealerFor(db, userId);
  const labelCt = await sealer.seal('trusted_devices', 'label', { rowId: deviceId }, label);
  statements.push({
    sql: `INSERT INTO trusted_devices (id, user_id, token_hash, key_version, label, created_at, last_used_at, expires_at, label_ct)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [deviceId, userId, await hmacHex(key.secret, secret), key.id, sealer.stored(label), ts, ts, expiresAt, labelCt],
  });
  await db.batch(statements);
  return { deviceId, secret, expiresAt };
}

/**
 * Atomic rotation after a successful sign-in from a device (compare-and-swap on the hash that was presented). Only the
 * winner of concurrent sign-ins gets a new secret; a loser (0 rows) gets no cookie, so it cannot overwrite the
 * winner's newer cookie. A revocation that races the rotation always wins (revoked_at IS NULL in the condition).
 */
export async function rotateDevice(
  db: Database,
  keys: readonly SessionKey[],
  device: { deviceId: string; userId: string; presentedHash: string },
  now: Date,
  policy: DevicePolicy,
): Promise<IssuedDevice | null> {
  const key = keys[0];
  if (!key) throw new Error('no device key configured');
  const secret = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const ts = now.toISOString();
  const { changes } = await db.run(
    `UPDATE trusted_devices
     SET token_hash = ?, key_version = ?, prev_token_hash = ?, prev_valid_until = ?, generation = generation + 1, rotated_at = ?,
         last_used_at = ?, fail_count = 0, fail_window_start = NULL
     WHERE id = ? AND user_id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    [await hmacHex(key.secret, secret), key.id, device.presentedHash, new Date(now.getTime() + policy.graceMs).toISOString(), ts, ts, device.deviceId, device.userId, device.presentedHash, ts],
  );
  if (changes !== 1) return null;
  const row = await db.first<{ expires_at: string }>('SELECT expires_at FROM trusted_devices WHERE id = ?', [device.deviceId]);
  return row ? { deviceId: device.deviceId, secret, expiresAt: row.expires_at } : null;
}

/** Marks a device as used (a grace-period sign-in that is not rotated). */
export async function touchDevice(db: Database, deviceId: string, now: Date): Promise<void> {
  await db.run('UPDATE trusted_devices SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND last_used_at < ?', [now.toISOString(), deviceId, now.toISOString()]);
}

/**
 * Counts a failed sign-in through a device. policy.autoRevokeFailures failures within policy.failureWindowMs revoke it
 * ('failures'); later attempts with its cookie then fall back to the account bucket. Returns true if it was revoked.
 */
export async function recordDeviceFailure(db: Database, device: { deviceId: string; userId: string }, now: Date, policy: DevicePolicy): Promise<boolean> {
  const ts = now.toISOString();
  const windowStart = new Date(now.getTime() - policy.failureWindowMs).toISOString();
  await db.run(
    `UPDATE trusted_devices
     SET fail_count = CASE WHEN fail_window_start IS NULL OR fail_window_start <= ? THEN 1 ELSE fail_count + 1 END,
         fail_window_start = CASE WHEN fail_window_start IS NULL OR fail_window_start <= ? THEN ? ELSE fail_window_start END
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    [windowStart, windowStart, ts, device.deviceId, device.userId],
  );
  const row = await db.first<{ fail_count: number }>('SELECT fail_count FROM trusted_devices WHERE id = ? AND revoked_at IS NULL', [device.deviceId]);
  if (!row || row.fail_count < policy.autoRevokeFailures) return false;
  return (await revokeDevices(db, device.userId, { only: device.deviceId }, 'failures', now)) > 0;
}

/** Statements that revoke one device of one user and delete that device's sessions (for use inside a batch). */
/**
 * F7 follow-up: decides whether a REFUSED session cookie may be deleted in the browser. Read-only: it never touches
 * throttles, rotation or reuse detection (presentDevice does those at sign-in only).
 *
 * Deleting the cookie on a 401 is unsafe in general (requireAuth explains the rotation race), so it is allowed only
 * when the server can tell that this browser holds no newer session:
 *   1. the request proves its trusted-device secret (the CURRENT hash; the device may since have been revoked). A
 *      browser without a provable device cookie gets the old behaviour (no clearing), so a forged or garbage cookie
 *      learns nothing about any session;
 *   2. no session of that browser's device exists any more (a rotation copies device_id, a re-sign-in reuses it);
 *   3. no session of that owner was created or rotated in the last `recentMs` (a sign-in that may have issued this
 *      browser a new device, a recovery or registration that creates a session without one, or a rotation that the
 *      refused request raced).
 * What it reveals (whether the device still has a session, and whether a session was created in the last minute) goes
 * only to the holder of that device's secret: the browser itself.
 */
export async function mayClearRefusedSessionCookie(
  db: Database,
  keys: readonly SessionKey[],
  cookieHeader: string | null | undefined,
  now: Date,
  recentMs = 60_000,
): Promise<boolean> {
  const cookie = readDeviceCookie(cookieHeader);
  if (!cookie || keys.length === 0) return false;
  const row = await db.first<{ user_id: string; token_hash: string; key_version: string }>('SELECT user_id, token_hash, key_version FROM trusted_devices WHERE id = ?', [cookie.deviceId]);
  const key = row ? keys.find((k) => k.id === row.key_version) : undefined;
  if (!row || !key || !sameHex(row.token_hash, await hmacHex(key.secret, cookie.secret))) return false;
  const busy = await db.first('SELECT 1 AS hit FROM sessions WHERE user_id = ? AND (device_id = ? OR created_at >= ?) LIMIT 1', [
    row.user_id,
    cookie.deviceId,
    new Date(now.getTime() - recentMs).toISOString(),
  ]);
  return busy === null;
}

export function revocationStatements(userId: string, deviceId: string, reason: DeviceRevocationReason, ts: string): SqlStatement[] {
  return [
    {
      sql: 'UPDATE trusted_devices SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
      params: [ts, reason, deviceId, userId],
    },
    { sql: 'DELETE FROM sessions WHERE device_id = ? AND user_id = ?', params: [deviceId, userId] },
  ];
}

/**
 * Revokes devices of ONE user, and their sessions, in one atomic batch. `only` revokes a single device; `except` keeps
 * one (or none, with null). Every statement is scoped by user_id, so another user's device can never be affected.
 * Returns how many devices were revoked.
 */
export async function revokeDevices(
  db: Database,
  userId: string,
  scope: { only: string } | { except: string | null },
  reason: DeviceRevocationReason,
  now: Date,
): Promise<number> {
  const ts = now.toISOString();
  const ids =
    'only' in scope
      ? (await db.all<{ id: string }>('SELECT id FROM trusted_devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL', [scope.only, userId])).map((r) => r.id)
      : (await db.all<{ id: string }>('SELECT id FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL', [userId])).map((r) => r.id).filter((id) => id !== scope.except);
  if (ids.length === 0) return 0;
  await db.batch(ids.flatMap((id) => revocationStatements(userId, id, reason, ts)));
  const still = await db.all<{ id: string }>(
    `SELECT id FROM trusted_devices WHERE user_id = ? AND revoked_at = ? AND revoked_reason = ? AND id IN (${ids.map(() => '?').join(', ')})`,
    [userId, ts, reason, ...ids],
  );
  return still.length;
}

/** The user's active trusted devices (not revoked, not expired, used within the idle limit), most recently used first. */
export async function listDevices(db: Database, userId: string, currentDeviceId: string | null, now: Date, policy: DevicePolicy): Promise<DeviceInfo[]> {
  const rows = await (await readerFor(db, userId)).open('trusted_devices', await db.all<{ id: string; label: string; created_at: string; last_used_at: string; expires_at: string }>(
    'SELECT id, label, created_at, last_used_at, expires_at FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_used_at DESC',
    [userId],
  ));
  const t = now.getTime();
  return rows
    .filter((r) => Date.parse(r.expires_at) > t && Date.parse(r.last_used_at) + policy.idleMs > t)
    .map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at, current: r.id === currentDeviceId }));
}
