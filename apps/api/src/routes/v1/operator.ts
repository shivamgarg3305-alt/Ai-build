import { readerFor } from '../../crypto/encrypted-read';
import { Hono } from 'hono';
import { operatorPrepareRequestSchema, operatorRequestSchema, type SandboxItem } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { getAction, proposeAction, submitAction, type ActionContext } from '../../control/actions';
import { AppError } from '../../errors';
import { requireOwner } from '../../middleware/require-auth';
import { parseJson } from '../../middleware/validate';
import { planRequest } from '../../operator/planner';
import { nowOf, type Services } from '../../services';

// F9 digital operator. Owner session (cookie + CSRF) on every route. The operator plans (no side effects), and prepares
// an action from the owner's own request (needs the "prepare" permission; the action is sent for the owner's approval).
// It has no route to approve, execute, grant, change security settings or activate integrations: those stay with the
// owner, through the existing F2.6 / F2.7 / F8 routes and their safeguards. Every response is no-store.
export function operatorRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: { get(key: 'auth'): { userId: string } | undefined }): ActionContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db, auditKeys: config.auditKeys, userId: auth.userId, now: nowOf(services), policy: config.actions, forcedOff: config.emergencyDisabled };
  };
  routes.use('*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });

  routes.post('/plan', requireOwner(services), async (c) => {
    const { request } = await parseJson(c, operatorRequestSchema);
    const { plan } = await planRequest(ctx(c), request);
    return c.json({ plan });
  });

  routes.post('/prepare', requireOwner(services), async (c) => {
    const { request, clientRequestId } = await parseJson(c, operatorPrepareRequestSchema);
    const action = ctx(c);
    // The plan is made again here from the owner's request: a client never supplies the payload it wants prepared.
    const { plan, action: proposal } = await planRequest(action, request);
    if (!proposal) return c.json({ plan, action: null, duplicate: false });
    const prepared = await proposeAction(action, proposal, 'assistant', { purpose: request, clientRequestId });
    if (prepared.duplicate) return c.json({ plan, action: await getAction(action, prepared.id), duplicate: true });
    // Preparation is automated up to asking for approval; approving and running stay with the owner.
    const submitted = await submitAction(action, prepared.id);
    return c.json({ plan, action: submitted, duplicate: false }, 201);
  });

  // What the synthetic executors changed (the sandbox), for the owner to verify results. Reading it needs no permission:
  // it is the owner looking at their own sandbox, not EVIE retrieving it.
  routes.get('/sandbox', requireOwner(services), async (c) => {
    const owner = ctx(c).userId;
    const rows = await (await readerFor(db, owner)).open('operator_sandbox_items', await db.all<{ id: string; kind: 'event' | 'task'; title: string; date: string | null; time: string | null; status: 'active' | 'deleted'; created_at: string }>(
      'SELECT id, kind, title, date, time, status, created_at FROM operator_sandbox_items WHERE user_id = ? ORDER BY created_at, rowid',
      [owner],
    ));
    const items: SandboxItem[] = rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, date: r.date, time: r.time, status: r.status, createdAt: r.created_at }));
    return c.json({ items });
  });

  return routes;
}
