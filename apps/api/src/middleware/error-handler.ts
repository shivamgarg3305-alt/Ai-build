import type { ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ErrorResponse } from '@assistant/shared';
import type { AppEnv } from '../app-env';
import { PasswordRuntimeError } from '../auth/password';
import { AppError } from '../errors';

function body(code: string, message: string, requestId: string | undefined, details?: unknown): ErrorResponse {
  return { error: { code, message, ...(requestId ? { requestId } : {}), ...(details !== undefined ? { details } : {}) } };
}

/** The single place errors become HTTP responses. Unknown errors never leak their message. */
export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get('requestId');
  const log = c.get('logger');

  if (err instanceof AppError) {
    (err.status >= 500 ? log.error : log.warn)('request failed', { code: err.code, status: err.status, err });
    const retryAfter = (err.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) c.header('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    return c.json(body(err.code, err.message, requestId, err.details), err.status);
  }
  // The runtime refused a PBKDF2 derivation (for example a platform iteration cap). Fails loudly and identically
  // for every account: never reported as a wrong password, and the iteration count is never lowered automatically.
  if (err instanceof PasswordRuntimeError) {
    log.error('password derivation refused by the runtime', { iterations: err.iterations, err });
    return c.json(body('authentication_unavailable', 'Authentication is temporarily unavailable. Please try again later.', requestId), 503);
  }
  // F10.6/F10.7: the database refused a write whose encrypted copy or keyed hash did not match the encryption state
  // (migrations 0021, 0022):
  // encryption was switched on or off while this request was saving. Nothing was written; a retry is safe.
  if (err instanceof Error && /dual_write_required|keyed_hash_required/.test(err.message)) {
    log.warn('write refused: encryption state changed during the request', { code: 'encryption_state_changed' });
    return c.json(body('encryption_state_changed', 'Encrypted storage changed while this was being saved. Nothing was saved; please try again.', requestId), 409);
  }
  if (err instanceof HTTPException) {
    log.warn('http exception', { status: err.status, err });
    return c.json(body('http_error', err.message || 'Request failed.', requestId), err.status);
  }
  log.error('unhandled error', { err });
  return c.json(body('internal_error', 'Something went wrong on the server.', requestId), 500);
};

export const notFoundHandler: NotFoundHandler<AppEnv> = (c) =>
  c.json(body('not_found', 'The requested resource was not found.', c.get('requestId')), 404);
