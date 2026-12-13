import { Hono } from 'hono';
import { notificationPreferencesSchema, snoozeRequestSchema } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import { requireOwner } from '../../middleware/require-auth';
import { parseJson } from '../../middleware/validate';
import { dismiss, getPreferences, listNotifications, markRead, setPreferences, snooze, type NotifyContext } from '../../notifications/service';
import { nowOf, type Services } from '../../services';
import { lastRun, ownerTimeZone, runProactive } from '../../notifications/proactive';
import { HEALTH_CHECK_MAX_INTERVAL_MINUTES, HEALTH_CHECK_MIN_INTERVAL_MINUTES } from '../../integrations/scheduled-health';
import { DEFAULT_PROACTIVE } from '@assistant/shared';

// F8 notifications (R6: also shown by the browser while EVIE is open, when the owner allowed it). Owner session (cookie + CSRF). There is no route that creates a notification: only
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
    // R6: catch up first (anything due since the last check, exactly once), so opening notifications never misses one.
    await runProactive(ctx(c), 'request');
    return c.json(await listNotifications(ctx(c), view));
  });
  // R6: how proactive checks run and which delivery channels exist here. In-app works; the browser shows notifications
  // only while EVIE is open in it (and the owner allowed it on that device); push and Android are blocked.
  routes.get('/proactive', requireOwner(services), async (c) => {
    const n = ctx(c);
    const minutes = services.proactiveScheduler?.intervalMinutes ?? 0;
    const { preferences } = await getPreferences(db, n.userId);
    return c.json({
      scheduler: { mode: minutes > 0 ? 'in_process' : 'on_request_only', intervalMinutes: minutes },
      lastRun: await lastRun(db, n.userId),
      channels: { inApp: 'working', browser: 'while_open', webPush: 'blocked', android: 'blocked' },
      // Scheduled source checks need the in-process scheduler: with checks on request only, none run.
      healthChecks: { enabled: minutes > 0 && Boolean((preferences.proactive ?? DEFAULT_PROACTIVE).healthChecks), minIntervalMinutes: HEALTH_CHECK_MIN_INTERVAL_MINUTES, maxIntervalMinutes: HEALTH_CHECK_MAX_INTERVAL_MINUTES },
      timeZone: await ownerTimeZone(db, n.userId),
    });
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
