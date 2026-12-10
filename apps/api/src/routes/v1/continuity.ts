// R4 (docs/CONTINUITY.md): GET /continuity/status, owner only. Sizes, counts and dates; never content or keys.
import { Hono } from 'hono';
import type { AppEnv } from '../../app-env';
import { continuityStatus } from '../../continuity/status';
import { requireOwner } from '../../middleware/require-auth';
import { nowOf, type Services } from '../../services';

export function continuityRoutes(services: Services) {
  const routes = new Hono<AppEnv>();
  routes.get('/status', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    const registered = services.ai.list().includes(services.config.ai.provider);
    return c.json(await continuityStatus(services.db, services.config, c.get('auth')!.userId, nowOf(services), services.hostUsage, registered));
  });
  return routes;
}
