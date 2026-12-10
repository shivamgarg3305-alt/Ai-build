import { Hono } from 'hono';
import {
  importRequestSchema,
  prepareRequestSchema,
  proposeMemoryRequestSchema,
  recordExclusionRequestSchema,
  setIntegrationGrantRequestSchema,
  simulateRequestSchema,
  INTEGRATION_PROVIDERS,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import {
  analyse,
  checkHealth,
  connect,
  deleteProviderRecords,
  deleteRecord,
  disconnect,
  getIntegration,
  importScope,
  listIntegrations,
  listRecords,
  prepare,
  proposeMemory,
  reconnect,
  revokeGrant,
  setGrant,
  setRecordExcluded,
  simulate,
  accessHistory,
  type IntegrationContext,
} from '../../integrations/service';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

// F8 integrations (local mock providers only). Owner session (cookie + CSRF) on every route; there is no other caller.
// Sensitive (password proof within the re-authentication window), as for F2.6 permissions:
//   connecting, reconnecting, granting / enabling / disabling / revoking a permission, deleting imported records.
// Owner session only (they reduce what EVIE can do, or only read the owner's own data):
//   listing, health checks, disconnecting, excluding a record, importing, analysing, preparing, proposing a memory
//   candidate. Importing, analysing and preparing additionally need the matching granted capability.
// Every response is no-store.
export function integrationRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: { get(key: 'auth'): { userId: string } | undefined }): IntegrationContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db, auditKeys: config.auditKeys, userId: auth.userId, now: nowOf(services), forcedOff: config.emergencyDisabled };
  };
  const provider = (c: { req: { param(name: 'provider'): string } }) => {
    const id = c.req.param('provider');
    if (!(INTEGRATION_PROVIDERS as readonly string[]).includes(id)) throw AppError.notFound('Integration not found.');
    return id;
  };
  routes.use('*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });

  routes.get('/', requireOwner(services), async (c) => c.json(await listIntegrations(ctx(c))));

  // Imported records (registered before /:provider).
  routes.get('/records', requireOwner(services), async (c) => {
    const p = c.req.query('provider');
    if (p !== undefined && !(INTEGRATION_PROVIDERS as readonly string[]).includes(p)) throw AppError.validation([{ path: 'provider', message: 'Unknown provider.' }]);
    return c.json({ records: await listRecords(ctx(c), { provider: p, history: c.req.query('history') === '1' }) });
  });
  routes.put('/records/:id/exclusion', requireOwner(services), async (c) => {
    const { excluded } = await parseJson(c, recordExclusionRequestSchema);
    return c.json({ record: await setRecordExcluded(ctx(c), c.req.param('id'), excluded) });
  });
  routes.post('/records/:id/propose-memory', requireOwner(services), async (c) => {
    const { category } = await parseJson(c, proposeMemoryRequestSchema);
    return c.json(await proposeMemory(ctx(c), c.req.param('id'), category), 201);
  });
  routes.delete('/records/:id', requireRecentAuth(services), async (c) => {
    await deleteRecord(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });

  routes.get('/:provider', requireOwner(services), async (c) => c.json({ integration: await getIntegration(ctx(c), provider(c)) }));
  routes.post('/:provider/connect', requireRecentAuth(services), async (c) => c.json({ integration: await connect(ctx(c), provider(c)) }, 201));
  routes.post('/:provider/reconnect', requireRecentAuth(services), async (c) => c.json({ integration: await reconnect(ctx(c), provider(c)) }));
  routes.post('/:provider/disconnect', requireOwner(services), async (c) => c.json({ integration: await disconnect(ctx(c), provider(c)) }));
  routes.get('/:provider/history', requireOwner(services), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ history: await accessHistory(ctx(c), provider(c)) });
  });
  routes.post('/:provider/check', requireOwner(services), async (c) => c.json({ integration: await checkHealth(ctx(c), provider(c)) }));
  // Demonstration only: the MOCK service expires or rejects its credential, so the expired / error paths can be seen.
  routes.post('/:provider/simulate', requireOwner(services), async (c) => {
    const { condition } = await parseJson(c, simulateRequestSchema);
    return c.json({ integration: await simulate(ctx(c), provider(c), condition) });
  });

  routes.put('/:provider/permissions', requireRecentAuth(services), async (c) => {
    const input = await parseJson(c, setIntegrationGrantRequestSchema);
    return c.json(await setGrant(ctx(c), provider(c), input));
  });
  routes.delete('/:provider/permissions/:id', requireRecentAuth(services), async (c) => {
    await revokeGrant(ctx(c), provider(c), c.req.param('id'));
    return c.body(null, 204);
  });

  routes.post('/:provider/import', requireOwner(services), async (c) => {
    const { scope } = await parseJson(c, importRequestSchema);
    return c.json(await importScope(ctx(c), provider(c), scope));
  });
  routes.get('/:provider/analysis', requireOwner(services), async (c) => {
    const scope = c.req.query('scope') ?? '';
    if (!/^[a-z_]{1,32}$/.test(scope)) throw AppError.validation([{ path: 'scope', message: 'A scope is required.' }]);
    return c.json(await analyse(ctx(c), provider(c), scope));
  });
  routes.post('/:provider/prepare', requireOwner(services), async (c) => {
    const { scope, recordId } = await parseJson(c, prepareRequestSchema);
    return c.json({ prepared: await prepare(ctx(c), provider(c), scope, recordId) });
  });
  routes.delete('/:provider/records', requireRecentAuth(services), async (c) => c.json({ deleted: await deleteProviderRecords(ctx(c), provider(c)) }));

  return routes;
}
