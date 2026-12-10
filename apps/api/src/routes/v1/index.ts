import { Hono } from 'hono';
import type { AppEnv } from '../../app-env';
import type { Services } from '../../services';
import { archiveRoutes } from './archive';
import { assistantRoutes } from './assistant';
import { continuityRoutes } from './continuity';
import { actionRoutes, permissionRoutes } from './control';
import { authRoutes } from './auth';
import { familyMemberRoutes, familyRoutes } from './family';
import { healthRoutes } from './health';
import { integrationRoutes } from './integrations';
import { libraryRoutes } from './library';
import { lifeRoutes } from './life';
import { memoryRoutes } from './memory';
import { notificationRoutes } from './notifications';
import { operatorRoutes } from './operator';
import { securityRoutes } from './security';

export function v1Routes(services: Services) {
  const routes = new Hono<AppEnv>();
  routes.route('/health', healthRoutes(services));
  routes.route('/auth', authRoutes(services));
  routes.route('/assistant', assistantRoutes(services));
  routes.route('/permissions', permissionRoutes(services));
  routes.route('/actions', actionRoutes(services));
  routes.route('/security', securityRoutes(services));
  routes.route('/memories', memoryRoutes(services));
  routes.route('/life', lifeRoutes(services));
  routes.route('/library', libraryRoutes(services));
  routes.route('/integrations', integrationRoutes(services));
  routes.route('/notifications', notificationRoutes(services));
  routes.route('/operator', operatorRoutes(services));
  routes.route('/archive', archiveRoutes(services));
  routes.route('/continuity', continuityRoutes(services));
  routes.route('/family-members', familyMemberRoutes(services));
  routes.route('/family', familyRoutes(services));
  return routes;
}
