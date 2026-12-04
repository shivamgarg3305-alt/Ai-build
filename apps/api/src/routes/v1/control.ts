import { Hono } from 'hono';
import {
  approveActionRequestSchema,
  executeActionRequestSchema,
  proposeActionRequestSchema,
  reconcileActionRequestSchema,
  setPermissionRequestSchema,
  updateActionPayloadRequestSchema,
  type PermissionsResponse,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import {
  approveAction,
  cancelAction,
  executeAction,
  getAction,
  listActions,
  proposeAction,
  reconcileAction,
  rejectAction,
  submitAction,
  updateActionPayload,
  type ActionContext,
} from '../../control/actions';
import { listPermissions, revokePermission, setPermission } from '../../control/permissions';
import { AppError } from '../../errors';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

// F2.6 owner control. Every route needs the designated owner's session (cookie + CSRF, as everywhere). A trusted device
// alone grants nothing: without a session there is no access, and device trust never substitutes for the password.
//
// Sensitive-operation policy (docs/PERMISSIONS.md), from the approved F2 design ("granting a permission; approving an
// action" need auth_time within the re-authentication window):
//   re-authentication required   granting, enabling, disabling or revoking a permission; approving an action
//   owner session required       listing; proposing, changing, submitting, rejecting, cancelling and executing
//                                (execution needs an approval from this same session lineage, itself re-authenticated)

function authOf(c: { get(key: 'auth'): { userId: string; lineageId: string } | undefined }) {
  const auth = c.get('auth');
  if (!auth) throw AppError.unauthorized();
  return auth;
}

export function permissionRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();

  routes.get('/', requireOwner(services), async (c) => {
    const body: PermissionsResponse = { permissions: await listPermissions(db, authOf(c).userId) };
    c.header('cache-control', 'no-store');
    return c.json(body);
  });

  routes.put('/', requireRecentAuth(services), async (c) => {
    const input = await parseJson(c, setPermissionRequestSchema);
    const { permission, changed } = await setPermission(db, config.auditKeys, authOf(c).userId, input, nowOf(services), config.emergencyDisabled);
    return c.json({ permission, changed });
  });

  routes.delete('/:id', requireRecentAuth(services), async (c) => {
    if (!(await revokePermission(db, config.auditKeys, authOf(c).userId, c.req.param('id'), nowOf(services)))) throw AppError.notFound('Permission not found.');
    return c.body(null, 204);
  });

  return routes;
}

export function actionRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: Parameters<typeof authOf>[0]): ActionContext => ({ db, auditKeys: config.auditKeys, userId: authOf(c).userId, now: nowOf(services), policy: config.actions, forcedOff: config.emergencyDisabled });
  const reply = (c: { header(name: string, value: string): void; json(body: unknown, status?: 200 | 201): Response }, action: unknown, status: 200 | 201 = 200) => {
    c.header('cache-control', 'no-store');
    return c.json({ action }, status);
  };

  routes.get('/', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    const limit = c.req.query('limit');
    if (limit !== undefined && !/^\d{1,3}$/.test(limit)) throw AppError.validation([{ path: 'limit', message: 'A number up to 200.' }]);
    return c.json({ actions: await listActions(ctx(c), limit ? Number(limit) : 50) });
  });
  routes.get('/:id', requireOwner(services), async (c) => reply(c, await getAction(ctx(c), c.req.param('id'))));

  // Proposed by the owner through this API. (AI output has no route to this module; see docs/PERMISSIONS.md.)
  routes.post('/', requireOwner(services), async (c) => {
    const input = await parseJson(c, proposeActionRequestSchema);
    return reply(c, await proposeAction(ctx(c), input, 'owner'), 201);
  });
  routes.put('/:id/payload', requireOwner(services), async (c) => {
    const { payload } = await parseJson(c, updateActionPayloadRequestSchema);
    return reply(c, await updateActionPayload(ctx(c), c.req.param('id'), payload));
  });
  routes.post('/:id/submit', requireOwner(services), async (c) => reply(c, await submitAction(ctx(c), c.req.param('id'))));
  routes.post('/:id/approve', requireRecentAuth(services), async (c) => {
    // F10.12 transition release: the approval token, or (earlier clients) the payload hash; exactly one.
    const body = await parseJson(c, approveActionRequestSchema);
    const sessionLineage = authOf(c).lineageId;
    const input = 'approvalToken' in body ? { approvalToken: body.approvalToken, sessionLineage } : { payloadHash: body.payloadHash, sessionLineage };
    return reply(c, await approveAction(ctx(c), c.req.param('id'), input));
  });
  routes.post('/:id/reject', requireOwner(services), async (c) => reply(c, await rejectAction(ctx(c), c.req.param('id'))));
  routes.post('/:id/cancel', requireOwner(services), async (c) => reply(c, await cancelAction(ctx(c), c.req.param('id'))));
  routes.post('/:id/execute', requireOwner(services), async (c) => {
    const { approvalId } = await parseJson(c, executeActionRequestSchema);
    return reply(c, await executeAction(ctx(c), c.req.param('id'), { approvalId, sessionLineage: authOf(c).lineageId }));
  });

  // F9: the owner says what happened to an action whose outcome is uncertain. Never re-executes anything.
  routes.post('/:id/reconcile', requireRecentAuth(services), async (c) => {
    const { outcome } = await parseJson(c, reconcileActionRequestSchema);
    return reply(c, await reconcileAction(ctx(c), c.req.param('id'), outcome));
  });

  // F9: the owner says what happened to an action whose outcome is uncertain. Never re-executes anything.
  routes.post('/:id/reconcile', requireRecentAuth(services), async (c) => {
    const { outcome } = await parseJson(c, reconcileActionRequestSchema);
    return reply(c, await reconcileAction(ctx(c), c.req.param('id'), outcome));
  });

  return routes;
}
