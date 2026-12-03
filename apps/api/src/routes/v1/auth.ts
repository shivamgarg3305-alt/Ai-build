import { Hono, type Context } from 'hono';
import {
  changePasswordRequestSchema,
  loginRequestSchema,
  registerRequestSchema,
  type AuthSessionResponse,
  type MeResponse,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { normaliseClientIp } from '../../auth/client-ip';
import { getOwnerEmail } from '../../auth/owner';
import { decoyHash, hashPassword, timingSafeEqual, verifyPassword } from '../../auth/password';
import { createSession, revokeSession } from '../../auth/sessions';
import { AuthThrottle, keyRef, type ThrottleKey } from '../../auth/throttle';
import { findPasswordHash, findUserByEmail, findUserById, registerOwner } from '../../auth/users';
import { AppError } from '../../errors';
import { parseJson } from '../../middleware/validate';
import { requireAuth, requireOwner } from '../../middleware/require-auth';
import { nowOf, type Services } from '../../services';

// One generic message per outcome. None of them reveals whether an account exists or which throttle applied.
const invalidCredentials = () => AppError.unauthorized('Email or password is incorrect.', 'invalid_credentials');
const tooManyAttempts = (retryAfterSeconds: number) =>
  new AppError(429, 'too_many_attempts', 'Too many attempts. Please wait and try again.', { retryAfterSeconds });
const registrationRefused = () => AppError.forbidden('registration_refused', 'Registration is not available.');

const encoder = new TextEncoder();
const compareKey = crypto.getRandomValues(new Uint8Array(32));
/** Constant-time string equality: both sides are MACed first, so neither length nor content leaks through timing. */
async function secretsEqual(a: string, b: string): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', compareKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(s)))));
  return timingSafeEqual(x!, y!);
}

export function authRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const policy = () => config.password.iterations;
  // Throttle keys are their own versioned key set (THROTTLE_KEYS), independent of the session keys.
  const throttle: AuthThrottle = new AuthThrottle(db, config.authThrottle, config.throttleKeys, async () => {
    const ownerEmail = await getOwnerEmail(db);
    if (!ownerEmail) return [];
    const key = await throttle.key('account', ownerEmail);
    return [key.hash, ...key.previous];
  });
  const ipKey = (c: Context<AppEnv>) => throttle.key('ip', normaliseClientIp(services.clientIp?.(c)));

  /**
   * Atomic admission BEFORE any expensive work: reserves one attempt on every key (a parallel burst cannot slip past
   * the counter). Throws the generic 429 when the attempt must wait. Audits only state transitions.
   */
  async function admit(c: Context<AppEnv>, keys: ThrottleKey[], now: Date, accountUserId: string | null): Promise<void> {
    const decision = await throttle.admit(keys, now);
    if (!decision.allowed) {
      c.get('logger').warn('auth attempt throttled', { reason: decision.reason, keyRefs: keys.map(keyRef), retryAfterSeconds: decision.retryAfterSeconds });
      throw tooManyAttempts(decision.retryAfterSeconds);
    }
    for (const key of decision.engaged) {
      await recordAudit(db, { userId: key.kind === 'account' ? accountUserId : null, event: 'auth.throttle_engaged', metadata: { kind: key.kind, keyRef: keyRef(key) } }, now);
    }
    if (decision.globalEngaged) {
      await recordAudit(db, { userId: null, event: 'auth.global_valve_engaged', metadata: { attemptsInWindow: decision.globalAttempts } }, now);
    }
  }

  /** A failed attempt was already counted at admission; it is only logged (hashed key references only). */
  const failed = (c: Context<AppEnv>, keys: ThrottleKey[]) => c.get('logger').warn('auth attempt failed', { keyRefs: keys.map(keyRef) });

  routes.post('/register', async (c) => {
    const input = await parseJson(c, registerRequestSchema);
    const now = nowOf(services);
    const ip = await ipKey(c);
    await admit(c, [ip], now, null);
    // Every refusal is identical: no token configured, wrong token, or an owner already exists (token reuse).
    const tokenOk = config.bootstrapToken !== undefined && (await secretsEqual(input.bootstrapToken, config.bootstrapToken));
    const closed = (await db.first<{ n: number }>('SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM owner_binding) AS n'))!.n > 0;
    if (!tokenOk || closed) {
      failed(c, [ip]);
      throw registrationRefused();
    }
    const user = await registerOwner(db, { email: input.email, displayName: input.displayName, passwordHash: await hashPassword(input.password, policy()) }, now);
    if (!user) {
      failed(c, [ip]);
      throw registrationRefused();
    }
    await throttle.recordSuccess(null, ip);
    const session = await createSession(db, config.sessionKeys, user.id, config.sessionTtlHours, now);
    await recordAudit(db, { userId: user.id, event: 'auth.register', metadata: { ownerBound: true, passwordIterations: policy() } }, now);
    const body: AuthSessionResponse = { ...session, user };
    return c.json(body, 201);
  });

  routes.post('/login', async (c) => {
    const input = await parseJson(c, loginRequestSchema);
    const now = nowOf(services);
    const keys = [await ipKey(c), await throttle.key('account', input.email)];
    const user = await findUserByEmail(db, input.email);
    await admit(c, keys, now, user?.id ?? null);
    // An unknown email is verified against a decoy hash, so it costs the same PBKDF2 work as a known one.
    const result = await verifyPassword(input.password, user?.passwordHash ?? (await decoyHash(policy())), policy());
    if (!user || !result.ok) {
      failed(c, keys);
      throw invalidCredentials();
    }
    const priorFailures = await throttle.recordSuccess(keys[1]!, keys[0]!);
    if (result.needsRehash && result.parsed) {
      // Upgrade only after a successful sign-in, and only if the stored hash is still the one just verified.
      const upgraded = await hashPassword(input.password, policy());
      const { changes } = await db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?', [upgraded, now.toISOString(), user.id, user.passwordHash]);
      if (changes === 1) {
        await recordAudit(db, { userId: user.id, event: 'auth.password_rehashed', metadata: { fromFormat: result.parsed.format, fromIterations: result.parsed.iterations, toIterations: policy() } }, now);
      }
    }
    const session = await createSession(db, config.sessionKeys, user.id, config.sessionTtlHours, now);
    await recordAudit(db, { userId: user.id, event: 'auth.login', metadata: { priorFailures } }, now);
    const { passwordHash: _omit, ...publicUser } = user;
    const body: AuthSessionResponse = { ...session, user: publicUser };
    return c.json(body);
  });

  // Owner only. The current password is required (re-authentication); success revokes every OTHER session.
  routes.post('/password', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const input = await parseJson(c, changePasswordRequestSchema);
    const now = nowOf(services);
    const account = await findPasswordHash(db, auth.userId);
    if (!account) throw AppError.unauthorized('Your session is invalid or has expired.', 'invalid_session');
    const keys = [await ipKey(c), await throttle.key('account', account.email)];
    await admit(c, keys, now, auth.userId);
    const current = await verifyPassword(input.currentPassword, account.passwordHash, policy());
    if (!current.ok) {
      failed(c, keys);
      throw AppError.unauthorized('The current password is incorrect.', 'invalid_credentials');
    }
    await throttle.recordSuccess(keys[1]!, keys[0]!); // the current password was right: release the reservation
    if (input.newPassword === input.currentPassword) {
      throw new AppError(400, 'password_unchanged', 'Choose a new password that differs from the current one.');
    }
    const newHash = await hashPassword(input.newPassword, policy());
    const revoked = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id <> ?', [auth.userId, auth.sessionId]))!.n;
    await db.batch([
      { sql: 'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', params: [newHash, now.toISOString(), auth.userId] },
      { sql: 'DELETE FROM sessions WHERE user_id = ? AND id <> ?', params: [auth.userId, auth.sessionId] },
    ]);
    await recordAudit(db, { userId: auth.userId, event: 'auth.password_changed', metadata: { revokedSessions: revoked } }, now);
    return c.body(null, 204);
  });

  routes.post('/logout', requireAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    await revokeSession(db, auth.sessionId);
    await recordAudit(db, { userId: auth.userId, event: 'auth.logout' }, nowOf(services));
    return c.body(null, 204);
  });

  routes.get('/me', requireAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const user = await findUserById(db, auth.userId);
    if (!user) throw AppError.unauthorized('Your session is invalid or has expired.', 'invalid_session');
    const body: MeResponse = { user };
    return c.json(body);
  });

  return routes;
}
