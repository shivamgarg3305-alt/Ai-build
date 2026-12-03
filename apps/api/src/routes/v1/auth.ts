import { Hono, type Context } from 'hono';
import {
  changePasswordRequestSchema,
  loginRequestSchema,
  reauthRequestSchema,
  recoverRequestSchema,
  registerRequestSchema,
  revokeAllSessionsRequestSchema,
  type AuthSessionResponse,
  type MeResponse,
  type RecoveryStatus,
  type SessionsResponse,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { normaliseClientIp } from '../../auth/client-ip';
import { clearedSessionCookie, readSessionToken, sessionCookie } from '../../auth/cookie';
import {
  clearedDeviceCookie,
  deviceCookie,
  issueDevice,
  listDevices,
  presentDevice,
  recordDeviceFailure,
  revocationStatements,
  revokeDevices,
  rotateDevice,
  touchDevice,
  type IssuedDevice,
} from '../../auth/devices';
import { findUsableCode, generateRecoveryCodes, hashCode, normaliseCode, recoverWithCode, recoveryStatus } from '../../auth/recovery';
import { getOwnerEmail } from '../../auth/owner';
import { decoyHash, hashPassword, timingSafeEqual, verifyPassword } from '../../auth/password';
import {
  createSession,
  deviceLabel,
  listSessions,
  resolveSession,
  revokeSession,
  revokeUserSession,
  rotateSession,
  changePasswordAtomically,
  hasLiveSuccessor,
  type NewSession,
} from '../../auth/sessions';
import { AuthThrottle, keyRef, type ThrottleKey } from '../../auth/throttle';
import { findPasswordHash, findUserByEmail, findUserById, registerOwner } from '../../auth/users';
import { isActive } from '../../security/switches';
import { AppError } from '../../errors';
import { parseJson } from '../../middleware/validate';
import { isRecentlyAuthenticated, reauthRequired, requireRecentAuth } from '../../middleware/reauth';
import { requireAuth, requireOwner } from '../../middleware/require-auth';
import { nowOf, type Services } from '../../services';

// One generic message per outcome. None of them reveals whether an account exists or which throttle applied.
const invalidCredentials = () => AppError.unauthorized('Email or password is incorrect.', 'invalid_credentials');
const tooManyAttempts = (retryAfterSeconds: number) =>
  new AppError(429, 'too_many_attempts', 'Too many attempts. Please wait and try again.', { retryAfterSeconds });
const registrationRefused = () => AppError.forbidden('registration_refused', 'Registration is not available.');
const sessionEnded = () => AppError.unauthorized('Your session is invalid or has expired.', 'invalid_session');
const invalidRecovery = () => AppError.unauthorized('The email or recovery code is incorrect.', 'invalid_recovery');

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
    // The owner's account and recovery buckets are never evicted by the row cap (an attacker cannot flush them).
    const keys = await Promise.all([throttle.key('account', ownerEmail), throttle.keyFor('recovery', ownerEmail)]);
    return keys.flatMap((key) => [key.hash, ...key.previous]);
  });
  const ipKey = (c: Context<AppEnv>) => throttle.key('ip', normaliseClientIp(services.clientIp?.(c)));

  /** Sets the session cookie. The token itself is never placed in a response body. */
  const issueCookie = (c: Context<AppEnv>, session: NewSession, now: Date) => {
    c.header('set-cookie', sessionCookie(session.token, session.expiresAt, now), { append: true });
    c.header('cache-control', 'no-store');
  };
  /** Sets the trusted-device cookie (a second Set-Cookie header). */
  const issueDeviceCookie = (c: Context<AppEnv>, device: IssuedDevice, now: Date) => {
    c.header('set-cookie', deviceCookie(device.deviceId, device.secret, device.expiresAt, now), { append: true });
  };

  /**
   * Atomic admission BEFORE any expensive work: reserves one attempt on every key (a parallel burst cannot slip past
   * the counter). Throws the generic 429 when the attempt must wait. Audits only state transitions.
   */
  async function admit(c: Context<AppEnv>, keys: ThrottleKey[], now: Date, accountUserId: string | null, knownDevice = false): Promise<void> {
    const decision = await throttle.admit(keys, now, { knownDevice });
    if (!decision.allowed) {
      c.get('logger').warn('auth attempt throttled', { reason: decision.reason, keyRefs: keys.map(keyRef), retryAfterSeconds: decision.retryAfterSeconds });
      throw tooManyAttempts(decision.retryAfterSeconds);
    }
    for (const key of decision.engaged) {
      await recordAudit(db, config.auditKeys, { userId: key.kind === 'account' ? accountUserId : null, event: 'auth.throttle_engaged', metadata: { kind: key.kind, keyRef: keyRef(key) } }, now);
    }
    if (decision.globalEngaged) {
      await recordAudit(db, config.auditKeys, { userId: null, event: 'auth.global_valve_engaged', metadata: { attemptsInWindow: decision.globalAttempts } }, now);
    }
  }

  /** A failed attempt was already counted at admission; it is only logged (hashed key references only). */
  const failed = (c: Context<AppEnv>, keys: ThrottleKey[]) => c.get('logger').warn('auth attempt failed', { keyRefs: keys.map(keyRef) });

  /** The session the request already carries, if it is valid (for rotation on sign-in). */
  const presentedSession = async (c: Context<AppEnv>, now: Date) => {
    const token = readSessionToken(c.req.header('cookie'));
    return token ? resolveSession(db, config.sessionKeys, token, now, config.session) : null;
  };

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
    const session = await createSession(db, config.sessionKeys, user.id, config.session, now, { deviceLabel: deviceLabel(c.req.header('user-agent')) });
    await recordAudit(db, config.auditKeys, { userId: user.id, event: 'auth.register', metadata: { ownerBound: true, passwordIterations: policy() } }, now);
    issueCookie(c, session, now);
    const body: AuthSessionResponse = { expiresAt: session.expiresAt, user };
    return c.json(body, 201);
  });

  routes.post('/login', async (c) => {
    const input = await parseJson(c, loginRequestSchema);
    const now = nowOf(services);
    const ip = await ipKey(c);
    const user = await findUserByEmail(db, input.email);
    // F2.3 trusted device. The cookie proves nothing by itself: presentDevice verifies its secret against the stored
    // HMAC. Only a valid device of THIS account changes anything: the attempt is charged to the device's own bucket
    // instead of the account bucket, and is exempt from the global valve. The responses are identical either way.
    const presented = await presentDevice(db, config.deviceKeys, c.req.header('cookie'), now, config.devices);
    if (presented.status === 'replayed') {
      await recordAudit(db, config.auditKeys, { userId: presented.userId, event: 'auth.device_revoked', metadata: { reason: 'reuse_detected' } }, now);
    }
    const device = (presented.status === 'current' || presented.status === 'grace') && user && presented.userId === user.id ? presented : null;
    const keys = [ip, device ? await throttle.keyFor('device', device.deviceId) : await throttle.key('account', input.email)];
    await admit(c, keys, now, user?.id ?? null, device !== null);
    // An unknown email is verified against a decoy hash, so it costs the same PBKDF2 work as a known one.
    const result = await verifyPassword(input.password, user?.passwordHash ?? (await decoyHash(policy())), policy());
    if (!user || !result.ok) {
      failed(c, keys);
      if (device && (await recordDeviceFailure(db, device, now, config.devices))) {
        await recordAudit(db, config.auditKeys, { userId: device.userId, event: 'auth.device_revoked', metadata: { reason: 'failures' } }, now);
      }
      throw invalidCredentials();
    }
    const priorFailures = await throttle.recordSuccess(keys[1]!, keys[0]!);
    if (result.needsRehash && result.parsed) {
      // Upgrade only after a successful sign-in, and only if the stored hash is still the one just verified.
      const upgraded = await hashPassword(input.password, policy());
      const { changes } = await db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?', [upgraded, now.toISOString(), user.id, user.passwordHash]);
      if (changes === 1) {
        await recordAudit(db, config.auditKeys, { userId: user.id, event: 'auth.password_rehashed', metadata: { fromFormat: result.parsed.format, fromIterations: result.parsed.iterations, toIterations: policy() } }, now);
      }
    }
    // The trusted device: rotated on every successful sign-in from it (only the winner of concurrent sign-ins gets
    // the new secret), kept without a new cookie within the grace period, or registered now.
    let deviceId: string | null = null;
    let issuedDevice: IssuedDevice | null = null;
    if (device?.status === 'current') {
      deviceId = device.deviceId;
      issuedDevice = await rotateDevice(db, config.deviceKeys, device, now, config.devices);
      if (!issuedDevice) await touchDevice(db, device.deviceId, now); // lost a concurrent rotation: no cookie
    } else if (device?.status === 'grace') {
      deviceId = device.deviceId;
      await touchDevice(db, device.deviceId, now);
    } else if (await isActive(db, config.emergencyDisabled, 'device_enrollment')) {
      issuedDevice = await issueDevice(db, config.deviceKeys, user.id, deviceLabel(c.req.header('user-agent')), now, config.devices);
      deviceId = issuedDevice.deviceId;
      await recordAudit(db, config.auditKeys, { userId: user.id, event: 'auth.device_registered', entityType: 'trusted_device', entityId: deviceId }, now);
    }
    // Rotation on sign-in: a session this browser already carried is replaced, never reused (session fixation).
    const previous = await presentedSession(c, now);
    const session = await createSession(db, config.sessionKeys, user.id, config.session, now, {
      deviceLabel: deviceLabel(c.req.header('user-agent')),
      rotatedFrom: previous?.userId === user.id ? previous.sessionId : null,
      // Signing in again in this browser continues its rotation lineage (N2); a different account starts a new one.
      lineageId: previous?.userId === user.id ? previous.lineageId : null,
      deviceId,
    });
    if (previous) await revokeSession(db, previous.sessionId);
    await recordAudit(db, config.auditKeys, { userId: user.id, event: 'auth.login', metadata: { priorFailures, rotated: previous !== null, trustedDevice: device !== null } }, now);
    issueCookie(c, session, now);
    if (issuedDevice) issueDeviceCookie(c, issuedDevice, now);
    const { passwordHash: _omit, ...publicUser } = user;
    const body: AuthSessionResponse = { expiresAt: session.expiresAt, user: publicUser };
    return c.json(body);
  });

  // Re-authentication (F2.2): the owner proves the password again; the session token is rotated and auth_time is set,
  // which opens the 10-minute window for sensitive operations. Same throttles and generic errors as sign-in.
  routes.post('/reauth', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const input = await parseJson(c, reauthRequestSchema);
    const now = nowOf(services);
    const account = await findPasswordHash(db, auth.userId);
    if (!account) throw sessionEnded();
    const keys = [await ipKey(c), await throttle.key('account', account.email)];
    await admit(c, keys, now, auth.userId);
    const result = await verifyPassword(input.password, account.passwordHash, policy());
    if (!result.ok) {
      failed(c, keys);
      throw AppError.unauthorized('The password is incorrect.', 'invalid_credentials');
    }
    await throttle.recordSuccess(keys[1]!, keys[0]!);
    const rotated = await rotateSession(db, config.sessionKeys, auth, now);
    if (!rotated) {
      // R2/N2: a concurrent rotation of this same session (one or several: A -> B -> C) won the race. This request
      // also proved the password, and the browser already holds a newer cookie, so the right answer is success WITHOUT
      // a cookie: the old token stays dead and gains nothing, and no token is ever returned. A revoked or expired
      // lineage has no live successor and is still refused.
      if (await hasLiveSuccessor(db, auth, now, config.session)) {
        c.get('logger').info('re-authentication lost a concurrent rotation race; the session was already rotated');
        c.header('cache-control', 'no-store');
        return c.body(null, 204);
      }
      throw sessionEnded();
    }
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.reauthenticated' }, now);
    issueCookie(c, rotated, now);
    return c.body(null, 204);
  });

  // Owner only. The CURRENT password is always required (even right after a re-authentication), and its successful
  // verification is the fresh proof of identity, so there is no separate re-authentication prompt. The password update,
  // the revocation of every other session and the rotation of this one (auth_time = now) are ONE atomic batch.
  routes.post('/password', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const input = await parseJson(c, changePasswordRequestSchema);
    const now = nowOf(services);
    const account = await findPasswordHash(db, auth.userId);
    if (!account) throw sessionEnded();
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
    const outcome = await changePasswordAtomically(db, config.sessionKeys, auth, { verified: account.passwordHash, next: newHash }, now, config.auditKeys);
    // (The batch also revoked every trusted device except the one this change was made from.)
    if (outcome.status === 'session_gone') throw sessionEnded(); // revoked meanwhile: nothing was changed
    if (outcome.status === 'conflict') {
      // Another password change committed first: nothing was changed by this request.
      throw new AppError(409, 'password_change_conflict', 'The password was changed by another request. Sign in again with the current password.');
    }
    // The change committed, and its audit entry was written inside the same batch (N1).
    if (outcome.session) issueCookie(c, outcome.session, now);
    else {
      // The new session was revoked by another request right after the commit. The password change still succeeded;
      // this browser is simply signed out (no cookie is issued for a dead session, and none is cleared: R1).
      c.get('logger').warn('password changed; the new session was revoked concurrently before the response');
      c.header('cache-control', 'no-store');
    }
    return c.body(null, 204);
  });

  // ---- Device / session visibility (F2.2) -----------------------------------------------------------------------
  routes.get('/sessions', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const body: SessionsResponse = { sessions: await listSessions(db, auth.userId, auth.sessionId, nowOf(services), config.session) };
    return c.json(body);
  });

  // Revoking ANOTHER device's session is sensitive (re-authentication within 10 minutes). Revoking THIS device's own
  // session is a sign-out: it only removes access, so it needs no re-authentication (the same as POST /logout).
  routes.delete('/sessions/:id', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const id = c.req.param('id');
    const current = id === auth.sessionId;
    if (!current && !isRecentlyAuthenticated(auth, services)) throw reauthRequired(services);
    if (!(await revokeUserSession(db, auth.userId, id))) throw AppError.notFound('Session not found.');
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.session_revoked', metadata: { current } }, nowOf(services));
    if (current) c.header('set-cookie', clearedSessionCookie());
    return c.body(null, 204);
  });

  // Sign out other devices / everywhere. F2.3: the matching trusted devices are revoked too, in the same batch as the
  // sessions ("other devices" keeps this session's own device; "everywhere" revokes every device).
  routes.post('/sessions/revoke-all', requireRecentAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const { includeCurrent } = await parseJson(c, revokeAllSessionsRequestSchema);
    const now = nowOf(services);
    const ts = now.toISOString();
    const keepDevice = includeCurrent ? null : auth.deviceId;
    const devices = (await db.all<{ id: string }>('SELECT id FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL', [auth.userId])).map((r) => r.id).filter((id) => id !== keepDevice);
    const revoked = (await db.first<{ n: number }>(
      includeCurrent ? 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?' : 'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id <> ?',
      includeCurrent ? [auth.userId] : [auth.userId, auth.sessionId],
    ))!.n;
    await db.batch([
      ...devices.flatMap((id) => revocationStatements(auth.userId, id, 'sign_out', ts)),
      includeCurrent
        ? { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [auth.userId] }
        : { sql: 'DELETE FROM sessions WHERE user_id = ? AND id <> ?', params: [auth.userId, auth.sessionId] },
    ]);
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.sessions_revoked', metadata: { revoked, includeCurrent, devicesRevoked: devices.length } }, now);
    if (includeCurrent) {
      c.header('set-cookie', clearedSessionCookie(), { append: true });
      c.header('set-cookie', clearedDeviceCookie(), { append: true });
    }
    return c.json({ revoked });
  });

  // ---- Trusted devices (F2.3) -----------------------------------------------------------------------------------
  routes.get('/devices', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return c.json({ devices: await listDevices(db, auth.userId, auth.deviceId, nowOf(services), config.devices) });
  });

  // Revoking ANOTHER device needs a re-authentication within 10 minutes; revoking THIS session's own device only
  // removes access (it signs this browser out), so it does not (the same rule as signing out this device's session).
  // Revocation is scoped to the owner's own devices and deletes the device's sessions in the same batch.
  routes.delete('/devices/:id', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const id = c.req.param('id');
    const current = id === auth.deviceId;
    if (!current && !isRecentlyAuthenticated(auth, services)) throw reauthRequired(services);
    const now = nowOf(services);
    if ((await revokeDevices(db, auth.userId, { only: id }, 'owner', now)) === 0) throw AppError.notFound('Device not found.');
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.device_revoked', entityType: 'trusted_device', entityId: id, metadata: { reason: 'owner', current } }, now);
    if (current) {
      c.header('set-cookie', clearedSessionCookie(), { append: true });
      c.header('set-cookie', clearedDeviceCookie(), { append: true });
    }
    return c.body(null, 204);
  });

  // ---- Recovery codes (F2.3) ------------------------------------------------------------------------------------
  routes.get('/recovery-codes', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const body: RecoveryStatus = await recoveryStatus(db, auth.userId);
    return c.json(body);
  });

  // Sensitive: a fresh password proof within 10 minutes. The codes appear in THIS response only (no-store) and are
  // never logged or stored in plaintext; the previous batch stops working in the same transaction.
  routes.post('/recovery-codes', requireRecentAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const now = nowOf(services);
    const batch = await generateRecoveryCodes(db, auth.userId, now);
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.recovery_generated', entityType: 'recovery_batch', entityId: batch.batchId, metadata: { count: batch.codes.length } }, now);
    c.header('cache-control', 'no-store');
    return c.json({ codes: batch.codes, generatedAt: batch.createdAt }, 201);
  });

  routes.post('/recovery-notice/acknowledge', requireOwner(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const now = nowOf(services);
    const { changes } = await db.run('UPDATE users SET recovery_notice_at = NULL WHERE id = ? AND recovery_notice_at IS NOT NULL', [auth.userId]);
    if (changes > 0) await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.recovery_notice_acknowledged' }, now);
    return c.body(null, 204);
  });

  // Recovery: email + one unused code + a new password. Same IP and account throttles as sign-in, plus a recovery
  // bucket (3 per hour per account, doubling to a 6-hour cap) and the global valve's aggregate cap. Every failure is
  // the same generic 401. Success resets the password and revokes EVERY session and trusted device in one batch,
  // sets the persistent recovery notice, then signs this browser in with a fresh session (no trusted device).
  routes.post('/recover', async (c) => {
    const input = await parseJson(c, recoverRequestSchema);
    const now = nowOf(services);
    const ip = await ipKey(c);
    const accountKey = await throttle.key('account', input.email);
    const keys = [ip, accountKey, await throttle.keyFor('recovery', input.email)];
    const user = await findUserByEmail(db, input.email);
    await admit(c, keys, now, user?.id ?? null);
    const code = normaliseCode(input.code);
    const codeHash = await hashCode(code ?? input.code); // always hashed: the same work for every failure
    const found = user && code ? await findUsableCode(db, user.id, codeHash) : null;
    if (!user || !found) {
      failed(c, keys);
      throw invalidRecovery();
    }
    const committed = await recoverWithCode(db, { userId: user.id, codeId: found.id, batchId: found.batchId, newPasswordHash: await hashPassword(input.newPassword, policy()) }, now, config.auditKeys);
    if (!committed) {
      failed(c, keys); // used by a concurrent attempt, or superseded meanwhile: nothing changed
      throw invalidRecovery();
    }
    await throttle.recordSuccess(accountKey, ip); // the recovery bucket is NOT cleared: it keeps limiting code guesses
    const session = await createSession(db, config.sessionKeys, user.id, config.session, now, { deviceLabel: deviceLabel(c.req.header('user-agent')) });
    issueCookie(c, session, now);
    c.header('set-cookie', clearedDeviceCookie(), { append: true }); // every device was revoked
    const fresh = await findUserById(db, user.id);
    const body: AuthSessionResponse = { expiresAt: session.expiresAt, user: fresh! };
    return c.json(body);
  });

  routes.post('/logout', requireAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    await revokeSession(db, auth.sessionId);
    await recordAudit(db, config.auditKeys, { userId: auth.userId, event: 'auth.logout' }, nowOf(services));
    c.header('set-cookie', clearedSessionCookie());
    return c.body(null, 204);
  });

  routes.get('/me', requireAuth(services), async (c) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    const user = await findUserById(db, auth.userId);
    if (!user) throw sessionEnded();
    const body: MeResponse = { user };
    return c.json(body);
  });

  return routes;
}
