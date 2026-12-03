import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { AppError } from '../errors';
import { nowOf, type Services } from '../services';
import { requireOwner } from './require-auth';

/**
 * The F2.2 re-authentication boundary: the designated owner's session, whose password was proved (auth_time) within
 * the last 10 minutes. Otherwise 403 reauth_required; the client asks for the password (POST /auth/reauth) and retries.
 * Applied to sensitive operations: password change and session revocation (F2.2); later milestones add theirs.
 */
export function requireRecentAuth(services: Services): MiddlewareHandler<AppEnv> {
  const owner = requireOwner(services);
  return async (c, next) => {
    await owner(c, async () => {
      const auth = c.get('auth');
      const windowMs = services.config.session.reauthMs;
      const age = auth ? nowOf(services).getTime() - auth.authTime : Number.POSITIVE_INFINITY;
      // A future auth_time (clock skew or tampering) is not "recent" either.
      if (!auth || !(age >= 0 && age < windowMs)) {
        throw new AppError(403, 'reauth_required', 'Please enter your password again to continue.', { maxAgeSeconds: Math.floor(windowMs / 1000) });
      }
      await next();
    });
  };
}
