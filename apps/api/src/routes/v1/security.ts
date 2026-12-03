import { Hono } from 'hono';
import { setSwitchRequestSchema } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { SWITCH_LABELS, setSwitch } from '../../security/switches';
import { securityStatus } from '../../security/status';
import { nowOf, type Services } from '../../services';

// F2.7. Owner only: no part of this is visible to anyone else (403/401), and no secret value is ever returned.
// Changing an emergency switch (either direction) needs a password proof within the re-authentication window.
export function securityRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ownerId = (c: { get(key: 'auth'): { userId: string } | undefined }) => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return auth.userId;
  };

  routes.get('/status', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await securityStatus(db, config, ownerId(c), nowOf(services)));
  });

  routes.put('/switches', requireRecentAuth(services), async (c) => {
    const { name, enabled } = await parseJson(c, setSwitchRequestSchema);
    const result = await setSwitch(db, config.auditKeys, config.emergencyDisabled, ownerId(c), name, enabled, nowOf(services));
    const s = result.switch;
    return c.json({ switch: { name: s.name, label: SWITCH_LABELS[s.name], active: s.active, enabled: s.enabled, available: s.available, forcedOff: s.forcedOff, updatedAt: s.updatedAt }, changed: result.changed });
  });

  return routes;
}
