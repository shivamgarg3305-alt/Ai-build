import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { API_PREFIX } from '@assistant/shared';
import type { AppEnv } from './app-env';
import { attachContentKeys } from './crypto/dual-write';
import { attachDeletionJournal } from './journal/deletion-journal';
import { applySecurityHeaders, isApiPath } from './http/security-headers';
import { csrfProtection } from './middleware/csrf';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { requestContext } from './middleware/request-context';
import { v1Routes } from './routes/v1';
import type { Services } from './services';

/**
 * Builds the HTTP app. Runtime-agnostic: no Node or Cloudflare APIs are imported here.
 *
 * F2.2 one-origin model: the PWA and the API are served from ONE origin (config.appOrigin). There is deliberately no
 * CORS middleware: no other origin may call the API, and preflights are never answered. Every response, including
 * errors and static assets, carries the security headers from http/security-headers.ts.
 */
export function createApp(services: Services) {
  // F10.6: dual-write finds the server wrapping keys through the database handle (src/crypto/dual-write.ts).
  attachContentKeys(services.db, services.config.contentWrapKeys);
  // The deletion journal travels with the database handle too (src/journal/deletion-journal.ts).
  attachDeletionJournal(services.db, services.deletionJournal);
  const app = new Hono<AppEnv>();

  app.use('*', requestContext(services.logger));
  app.use('*', async (c, next) => {
    await next();
    // Static responses (for example from the Workers asset binding) may have immutable headers: copy before editing.
    if (!isApiPath(c.req.path)) c.res = new Response(c.res.body, c.res);
    applySecurityHeaders(c.res.headers, isApiPath(c.req.path) ? 'api' : 'html');
  });
  app.use('/api/*', csrfProtection(services.config.appOrigin));
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) =>
        c.json(
          { error: { code: 'payload_too_large', message: 'Request body is too large.', requestId: c.get('requestId') } },
          413,
        ),
    }),
  );

  app.route(API_PREFIX, v1Routes(services));

  // The PWA: built files, and index.html for client-side routes. Only GET/HEAD; never under /api.
  const assets = services.staticAssets;
  if (assets) {
    app.on(['GET', 'HEAD'], '*', async (c, next) => {
      if (isApiPath(c.req.path)) return next();
      return assets(c.req.raw);
    });
  }

  app.notFound(notFoundHandler);
  app.onError(errorHandler);
  return app;
}
