import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { checkOwner } from '../auth/owner';
import { resolveSession } from '../auth/sessions';
import { AppError } from '../errors';
import { nowOf, type Services } from '../services';

/** Any valid, unexpired session whose key is still configured. Grants identity, not owner authority. */
export function requireAuth(services: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
    if (!match?.[1]) throw AppError.unauthorized();
    const auth = await resolveSession(services.db, services.config.sessionKeys, match[1], nowOf(services));
    if (!auth) throw AppError.unauthorized('Your session is invalid or has expired.', 'invalid_session');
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
