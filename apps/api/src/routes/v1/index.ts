import { Hono } from 'hono';
import type { AppEnv } from '../../app-env';
import type { Services } from '../../services';
import { assistantRoutes } from './assistant';
import { actionRoutes, permissionRoutes } from './control';
import { authRoutes } from './auth';
import { healthRoutes } from './health';
import { securityRoutes } from './security';

export function v1Routes(services: Services) {
  const routes = new Hono<AppEnv>();
  routes.route('/health', healthRoutes(services));
  routes.route('/auth', authRoutes(services));
  routes.route('/assistant', assistantRoutes(services));
  routes.route('/permissions', permissionRoutes(services));
  routes.route('/actions', actionRoutes(services));
  routes.route('/security', securityRoutes(services));
  return routes;
}
