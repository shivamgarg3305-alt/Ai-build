// Family legacy (docs/FAMILY.md). Two separate route groups that never share a credential:
//
//   /family-members  the OWNER's management of family accounts (owner session only; requireOwner). Creating a member,
//                    widening a grant or issuing a setup code needs the password within the last 10 minutes; revoking
//                    and narrowing never do (they only remove access).
//   /family          the FAMILY member's own routes (family session only; requireFamily). Sign-in, sign-out and the
//                    read-only views. There is no write route for family: no route here changes any owner record.
//
// The owner's session cookie is never read here for family authority, and the family cookie is never read by any
// owner route (they read SESSION_COOKIE only), so neither credential can stand in for the other.
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  createFamilyMemberRequestSchema,
  FAMILY_NOTICE,
  familyGrantsRequestSchema,
  familyLoginRequestSchema,
  familySetupRequestSchema,
  type FamilyMeResponse,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { normaliseClientIp } from '../../auth/client-ip';
import { clearedFamilyCookie, familyCookie, readFamilyToken } from '../../auth/cookie';
import { decoyHash, hashPassword, timingSafeEqual, verifyPassword } from '../../auth/password';
import { AuthThrottle, keyRef, type ThrottleKey } from '../../auth/throttle';
import { AppError } from '../../errors';
import {
  completeSetup,
  createFamilySession,
  createMember,
  endFamilySession,
  findMemberByHandle,
  hashSetupCode,
  listMembers,
  reissueSetup,
  resolveFamilySession,
  revokeMember,
  setGrants,
  type FamilyContext,
  type FamilyOwnerContext,
} from '../../family/accounts';
import { familyHistory, familyLifeRecord, familyLifeRecords, familyMemories } from '../../family/view';
import { parseJson } from '../../middleware/validate';
import { isRecentlyAuthenticated, reauthRequired } from '../../middleware/reauth';
import { requireOwner } from '../../middleware/require-auth';
import { nowOf, type Services } from '../../services';

const invalidCredentials = () => AppError.unauthorized('The sign-in name or password is incorrect.', 'invalid_credentials');
const invalidSetup = () => AppError.unauthorized('The sign-in name or setup code is incorrect or has expired.', 'invalid_setup');
const tooManyAttempts = (retryAfterSeconds: number) => new AppError(429, 'too_many_attempts', 'Too many attempts. Please wait and try again.', { retryAfterSeconds });
const familySessionEnded = () => AppError.unauthorized('Your family session is invalid or has expired.', 'invalid_family_session');

const encoder = new TextEncoder();

/**
 * A valid FAMILY session (FAMILY_COOKIE only), checked live on every request: the member must still be active, have
 * a password, and belong to the bound owner. Sets `family`, never `auth`: nothing downstream can mistake it for the
 * owner.
 */
export function requireFamily(services: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = readFamilyToken(c.req.header('cookie'));
    const family = token ? await resolveFamilySession(services.db, services.config.sessionKeys, token, nowOf(services), services.config.session) : null;
    if (!family) throw familySessionEnded();
    c.set('family', family);
    c.header('cache-control', 'no-store');
    await next();
  };
}

/** The owner's management of family accounts. */
export function familyMemberRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  routes.use('*', requireOwner(services));
  const ctx = (c: Context<AppEnv>): FamilyOwnerContext => ({ db, userId: c.get('auth')!.userId, auditKeys: config.auditKeys, now: nowOf(services) });
  const recent = (c: Context<AppEnv>) => {
    if (!isRecentlyAuthenticated(c.get('auth'), services)) throw reauthRequired(services);
  };

  routes.get('/', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json({ members: await listMembers(db, c.get('auth')!.userId) });
  });
  routes.post('/', async (c) => {
    const input = await parseJson(c, createFamilyMemberRequestSchema);
    recent(c);
    c.header('cache-control', 'no-store');
    return c.json(await createMember(ctx(c), input), 201);
  });
  routes.put('/:id/grants', async (c) => {
    const input = await parseJson(c, familyGrantsRequestSchema);
    const current = (await listMembers(db, c.get('auth')!.userId)).find((m) => m.id === c.req.param('id'));
    // Widening access needs the password; narrowing it never does.
    if (current && ((input.grants.memories && !current.grants.memories) || (input.grants.life && !current.grants.life))) recent(c);
    return c.json({ member: await setGrants(ctx(c), c.req.param('id'), input.grants) });
  });
  routes.post('/:id/setup-code', async (c) => {
    recent(c);
    c.header('cache-control', 'no-store');
    return c.json(await reissueSetup(ctx(c), c.req.param('id')));
  });
  routes.post('/:id/revoke', async (c) => c.json({ member: await revokeMember(ctx(c), c.req.param('id')) }));
  return routes;
}

/** The family member's own routes: sign-in, sign-out and the read-only views. */
export function familyRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const policy = () => config.password.iterations;
  const throttle = new AuthThrottle(db, config.authThrottle, config.throttleKeys);
  const ipKey = (c: Context<AppEnv>) => throttle.key('ip', normaliseClientIp(services.clientIp?.(c)));

  async function admit(c: Context<AppEnv>, keys: ThrottleKey[], now: Date): Promise<void> {
    const decision = await throttle.admit(keys, now, { knownDevice: false });
    if (!decision.allowed) {
      c.get('logger').warn('family auth attempt throttled', { reason: decision.reason, keyRefs: keys.map(keyRef), retryAfterSeconds: decision.retryAfterSeconds });
      throw tooManyAttempts(decision.retryAfterSeconds);
    }
    for (const key of decision.engaged) {
      await recordAudit(db, config.auditKeys, { userId: null, event: 'auth.throttle_engaged', metadata: { kind: key.kind, keyRef: keyRef(key), family: true } }, now);
    }
    if (decision.globalEngaged) {
      await recordAudit(db, config.auditKeys, { userId: null, event: 'auth.global_valve_engaged', metadata: { attemptsInWindow: decision.globalAttempts } }, now);
    }
  }

  /** Starts a family session; a family session this browser already carried is ended first (never reused). */
  async function signIn(c: Context<AppEnv>, member: { id: string; user_id: string }, now: Date, event: string) {
    const presented = readFamilyToken(c.req.header('cookie'));
    const previous = presented ? await resolveFamilySession(db, config.sessionKeys, presented, now, config.session) : null;
    if (previous) await endFamilySession(db, previous.sessionId);
    const session = await createFamilySession(db, config.sessionKeys, member, config.session, now);
    await recordAudit(db, config.auditKeys, { userId: member.user_id, event, entityType: 'family_member', entityId: member.id, metadata: { rotated: previous !== null } }, now);
    c.header('set-cookie', familyCookie(session.token, session.expiresAt, now), { append: true });
    c.header('cache-control', 'no-store');
    return session;
  }

  routes.post('/auth/setup', async (c) => {
    const input = await parseJson(c, familySetupRequestSchema);
    const now = nowOf(services);
    const keys = [await ipKey(c), await throttle.keyFor('recovery', `family:${input.handle}`)];
    await admit(c, keys, now);
    const member = await findMemberByHandle(db, input.handle);
    const presented = encoder.encode(await hashSetupCode(input.setupCode));
    const stored = encoder.encode(member?.setup_code_hash ?? '0'.repeat(64));
    const codeOk = presented.length === stored.length && timingSafeEqual(presented, stored);
    if (!member || member.status !== 'active' || !member.setup_code_hash || !member.setup_expires_at || Date.parse(member.setup_expires_at) <= now.getTime() || !codeOk) {
      c.get('logger').warn('family setup failed', { keyRefs: keys.map(keyRef) });
      throw invalidSetup();
    }
    if (!(await completeSetup(db, member, await hashPassword(input.password, policy()), now))) throw invalidSetup();
    await throttle.recordSuccess(keys[1]!, keys[0]!);
    const session = await signIn(c, member, now, 'family.setup_completed');
    return c.json({ expiresAt: session.expiresAt });
  });

  routes.post('/auth/login', async (c) => {
    const input = await parseJson(c, familyLoginRequestSchema);
    const now = nowOf(services);
    const keys = [await ipKey(c), await throttle.key('account', `family:${input.handle}`)];
    await admit(c, keys, now);
    const member = await findMemberByHandle(db, input.handle);
    // An unknown, revoked or not-yet-set-up member costs the same password work as a real one, and gets the same answer.
    const result = await verifyPassword(input.password, member?.password_hash ?? (await decoyHash(policy())), policy());
    if (!member || member.status !== 'active' || !member.password_hash || !result.ok) {
      c.get('logger').warn('family sign-in failed', { keyRefs: keys.map(keyRef) });
      throw invalidCredentials();
    }
    await throttle.recordSuccess(keys[1]!, keys[0]!);
    const session = await signIn(c, member, now, 'family.signed_in');
    return c.json({ expiresAt: session.expiresAt });
  });

  routes.post('/auth/logout', async (c) => {
    const now = nowOf(services);
    const token = readFamilyToken(c.req.header('cookie'));
    const family = token ? await resolveFamilySession(db, config.sessionKeys, token, now, config.session) : null;
    if (family) {
      await endFamilySession(db, family.sessionId);
      await recordAudit(db, config.auditKeys, { userId: family.ownerId, event: 'family.signed_out', entityType: 'family_member', entityId: family.memberId }, now);
    }
    c.header('set-cookie', clearedFamilyCookie(), { append: true });
    return c.body(null, 204);
  });

  const viewed = (c: Context<AppEnv>, view: string, recordId?: string) => {
    const f = c.get('family')!;
    return recordAudit(db, config.auditKeys, { userId: f.ownerId, event: 'family.viewed', entityType: 'family_member', entityId: f.memberId, metadata: recordId ? { view, recordId } : { view } }, nowOf(services));
  };
  const granted = (f: FamilyContext, type: 'memories' | 'life') => {
    if (!f.grants[type]) throw AppError.forbidden('family_not_granted', 'The owner has not shared this kind of record with you.');
  };

  routes.get('/me', requireFamily(services), (c) => {
    const f = c.get('family')!;
    const body: FamilyMeResponse = { handle: f.handle, grants: f.grants, notice: FAMILY_NOTICE, expiresAt: f.expiresAt };
    return c.json(body);
  });
  routes.get('/history', requireFamily(services), async (c) => {
    const body = await familyHistory(db, c.get('family')!);
    await viewed(c, 'history');
    return c.json(body);
  });
  routes.get('/memories', requireFamily(services), async (c) => {
    granted(c.get('family')!, 'memories');
    const memories = await familyMemories(db, c.get('family')!);
    await viewed(c, 'memories');
    return c.json({ notice: FAMILY_NOTICE, memories });
  });
  routes.get('/life/entities', requireFamily(services), async (c) => {
    granted(c.get('family')!, 'life');
    const records = await familyLifeRecords(db, c.get('family')!);
    await viewed(c, 'life');
    return c.json({ notice: FAMILY_NOTICE, records });
  });
  routes.get('/life/entities/:id', requireFamily(services), async (c) => {
    granted(c.get('family')!, 'life');
    const record = await familyLifeRecord(db, c.get('family')!, c.req.param('id'));
    await viewed(c, 'life_record', record.id);
    return c.json({ notice: FAMILY_NOTICE, record });
  });
  return routes;
}
