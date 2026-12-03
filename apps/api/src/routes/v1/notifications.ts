import { Hono } from 'hono';
import { notificationPreferencesSchema, snoozeRequestSchema } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import { requireOwner } from '../../middleware/require-auth';
import { parseJson } from '../../middleware/validate';
import { dismiss, getPreferences, listNotifications, markRead, setPreferences, snooze, type NotifyContext } from '../../notifications/service';
import { nowOf, type Services } from '../../services';

// F8 notifications: in-app only. Owner session (cookie + CSRF). There is no route that creates a notification: only
// server-side signals do (notifications/service.ts). Changing preferences is audited; read / snooze / dismiss are not
// security events and are not audited. Every response is no-store.
export function notificationRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: { get(key: 'auth'): { userId: string } | undefined }): NotifyContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db, userId: auth.userId, now: nowOf(services) };
  };
  routes.use('*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });

  routes.get('/', requireOwner(services), async (c) => {
    const view = c.req.query('view') ?? 'inbox';
    if (view !== 'inbox' && view !== 'history') throw AppError.validation([{ path: 'view', message: 'inbox or history.' }]);
    return c.json(await listNotifications(ctx(c), view));
  });
  routes.get('/preferences', requireOwner(services), async (c) => c.json(await getPreferences(db, ctx(c).userId)));
  routes.put('/preferences', requireOwner(services), async (c) => {
    const preferences = await parseJson(c, notificationPreferencesSchema);
    const n = ctx(c);
    return c.json(await setPreferences(db, config.auditKeys, n.userId, preferences, n.now));
  });
  routes.post('/:id/read', requireOwner(services), async (c) => c.json({ notification: await markRead(ctx(c), c.req.param('id'), true) }));
  routes.post('/:id/unread', requireOwner(services), async (c) => c.json({ notification: await markRead(ctx(c), c.req.param('id'), false) }));
  routes.post('/:id/snooze', requireOwner(services), async (c) => {
    const { minutes } = await parseJson(c, snoozeRequestSchema);
    return c.json({ notification: await snooze(ctx(c), c.req.param('id'), minutes) });
  });
  routes.post('/:id/dismiss', requireOwner(services), async (c) => c.json({ notification: await dismiss(ctx(c), c.req.param('id')) }));

  return routes;
}
