import type { MiddlewareHandler } from 'hono';
import type { AppEnv, AuthContext } from '../app-env';
import { AppError } from '../errors';
import { nowOf, type Services } from '../services';
import { requireOwner } from './require-auth';

/**
 * Whether this session proved the password (auth_time) within the re-authentication window (10 minutes). A future
 * auth_time (clock skew or tampering) and an unknown one (0) never count as recent.
 */
export function isRecentlyAuthenticated(auth: AuthContext | undefined, services: Services): boolean {
  if (!auth) return false;
  const age = nowOf(services).getTime() - auth.authTime;
  return age >= 0 && age < services.config.session.reauthMs;
}

export function reauthRequired(services: Services): AppError {
  return new AppError(403, 'reauth_required', 'Please enter your password again to continue.', {
    maxAgeSeconds: Math.floor(services.config.session.reauthMs / 1000),
  });
}

/**
 * The F2.2 re-authentication boundary: the designated owner's session, whose password was proved (auth_time) within
 * the last 10 minutes. Otherwise 403 reauth_required; the client asks for the password (POST /auth/reauth) and retries.
 * Applied to operations that affect OTHER sessions: signing out another device, every other device, or everywhere.
 * (Signing out only this device needs no re-authentication: it only removes access. Password change verifies the
 * current password itself, which is the fresh proof.)
 */
export function requireRecentAuth(services: Services): MiddlewareHandler<AppEnv> {
  const owner = requireOwner(services);
  return async (c, next) => {
    await owner(c, async () => {
      if (!isRecentlyAuthenticated(c.get('auth'), services)) throw reauthRequired(services);
      await next();
    });
  };
}
