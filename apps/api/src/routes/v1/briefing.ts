// F8 (docs/BRIEFING.md): GET /briefing?date=YYYY-MM-DD&tz=Area/City, owner only. Deterministic; nothing is generated.
import { Hono } from 'hono';
import type { AppEnv } from '../../app-env';
import { buildBriefing } from '../../briefing/briefing';
import { requireOwner } from '../../middleware/require-auth';
import { nowOf, type Services } from '../../services';

export function briefingRoutes(services: Services) {
  const routes = new Hono<AppEnv>();
  routes.get('/', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await buildBriefing(
      { db: services.db, userId: c.get('auth')!.userId, now: nowOf(services), forcedOff: services.config.emergencyDisabled },
      { date: c.req.query('date'), timeZone: c.req.query('tz') },
    ));
  });
  return routes;
}
