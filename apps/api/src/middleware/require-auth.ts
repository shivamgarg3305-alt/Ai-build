import type { MiddlewareHandler } from 'hono';
import { BACKGROUND_HEADER, BACKGROUND_HEADER_VALUE } from '@assistant/shared';
import type { AppEnv } from '../app-env';
import { clearedSessionCookie, readSessionToken } from '../auth/cookie';
import { mayClearRefusedSessionCookie } from '../auth/devices';
import { checkOwner } from '../auth/owner';
import { resolveSession } from '../auth/sessions';
import { AppError } from '../errors';
import { nowOf, type Services } from '../services';

/**
 * Any valid session whose key is still configured, presented ONLY as the HttpOnly session cookie (F2.2). There is no
 * Authorization/bearer path: a token never has to exist where page script could read it. Grants identity, not owner
 * authority. Absolute and idle expiry are enforced by resolveSession.
 *
 * A refused token gets a plain 401, normally with NO Set-Cookie. Clearing the cookie blindly would be unsafe: a request that still
 * carried the old token when the session was rotated (sign-in, re-authentication, password change) can finish AFTER
 * the rotation response, and its clearing header would then delete the browser's NEW, valid cookie. A dead cookie is
 * harmless (it authenticates nothing) and is replaced by the next sign-in. Cookies are cleared by deliberate session
 * removal (sign-out, revoking this device, signing out everywhere), and (F7 follow-up) a refused cookie is deleted
 * only when mayClearRefusedSessionCookie proves this browser holds no newer session (see devices.ts). The 401 body is
 * the same either way.
 *
 * R6: a request marked as background (BACKGROUND_HEADER, sent by the browser-notification check) is authenticated the
 * same way but does not move the idle clock: an open tab alone never keeps a session alive.
 */
export function requireAuth(services: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = readSessionToken(c.req.header('cookie'));
    if (!token) throw AppError.unauthorized();
    const background = c.req.header(BACKGROUND_HEADER) === BACKGROUND_HEADER_VALUE;
    const auth = await resolveSession(services.db, services.config.sessionKeys, token, nowOf(services), services.config.session, { touch: !background });
    if (!auth) {
      const header = c.req.header('cookie');
      if (await mayClearRefusedSessionCookie(services.db, services.config.deviceKeys, header, nowOf(services))) {
        c.header('set-cookie', clearedSessionCookie(), { append: true });
      }
      throw AppError.unauthorized('Your session is invalid or has expired.', 'invalid_session');
    }
    c.set('auth', auth);
    await next();
  };
}

/**
 * A valid session that belongs to the designated PAPPU owner (owner_binding). Checked against the database on every
 * request. A session of any other account, or a missing owner binding, is refused: owner authority fails closed.
 */
export function requireOwner(services: Services): MiddlewareHandler<AppEnv> {
  const auth = requireAuth(services);
  return async (c, next) => {
    await auth(c, async () => {
      const userId = c.get('auth')?.userId;
      const result = userId ? await checkOwner(services.db, userId) : ({ ok: false, reason: 'not_owner' } as const);
      if (!result.ok) {
        c.get('logger').warn('owner authority refused', { reason: result.reason });
        throw AppError.forbidden('owner_required', 'This action is only available to the PAPPU owner.');
      }
      await next();
    });
  };
}
