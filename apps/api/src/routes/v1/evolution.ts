// Principle 13 (docs/EVOLUTION.md): GET /evolution, owner only. Read-only; nothing is generated or inferred.
import { Hono } from 'hono';
import type { AppEnv } from '../../app-env';
import { buildEvolution } from '../../life/evolution';
import { requireOwner } from '../../middleware/require-auth';
import type { Services } from '../../services';

export function evolutionRoutes(services: Services) {
  const routes = new Hono<AppEnv>();
  routes.get('/', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await buildEvolution({ db: services.db, userId: c.get('auth')!.userId }));
  });
  return routes;
}
