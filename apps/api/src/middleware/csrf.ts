import { CSRF_HEADER, CSRF_HEADER_VALUE } from '@assistant/shared';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app-env';
import { AppError } from '../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence for cookie sessions (F2.2), on every state-changing API request, signed in or not:
 *   1. Origin must be present and EXACTLY equal to the app origin (no prefix, suffix or "null" matching);
 *   2. the custom header X-PAPPU-Request: 1 must be present. A cross-site page cannot add a custom header without a
 *      CORS preflight, and the API answers no preflight (there is no CORS), so the browser never sends the request.
 * SameSite=Strict on the cookie is a third, independent layer. Safe methods (GET/HEAD/OPTIONS) change nothing and are
 * not checked. The refusal is identical for both causes.
 */
export function csrfProtection(appOrigin: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header('origin');
      const marker = c.req.header(CSRF_HEADER);
      if (origin !== appOrigin || marker !== CSRF_HEADER_VALUE) {
        c.get('logger').warn('csrf check refused', {
          method: c.req.method,
          path: c.req.path,
          origin: origin === undefined ? 'absent' : origin === appOrigin ? 'match' : 'mismatch',
          marker: marker === CSRF_HEADER_VALUE ? 'present' : 'absent',
        });
        throw AppError.forbidden('csrf_rejected', 'This request was refused because it did not come from the PAPPU app.');
      }
    }
    await next();
  };
}
