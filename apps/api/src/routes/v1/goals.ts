// Principle 16 (docs/GOALS.md): goal reviews, owner only. Goals themselves are life records (/life/entities).
//   GET    /goals/review?kind=daily|monthly|lifelong&period=&tz=   a review built from the recorded goals (read-only)
//   GET    /goals/reviews?kind=&period=                             recorded reviews, newest first
//   POST   /goals/reviews                                           record a review (never replaces an earlier one)
//   DELETE /goals/reviews/:id                                       erase one recorded review (recent password; journaled)
import { Hono, type Context } from 'hono';
import { GOAL_REVIEW_KINDS, recordGoalReviewRequestSchema, type GoalReviewKind } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import { buildGoalReview, deleteGoalReview, listGoalReviews, recordGoalReview, type GoalContext } from '../../life/goals';
import { requireRecentAuth } from '../../middleware/reauth';
import { requireOwner } from '../../middleware/require-auth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

const kindOf = (v: string | undefined, required: boolean): GoalReviewKind | undefined => {
  if (v === undefined && !required) return undefined;
  if (!GOAL_REVIEW_KINDS.includes(v as GoalReviewKind)) throw AppError.validation([{ path: 'kind', message: 'daily, monthly or lifelong.' }]);
  return v as GoalReviewKind;
};

export function goalRoutes(services: Services) {
  const routes = new Hono<AppEnv>();
  const ctx = (c: Context<AppEnv>): GoalContext => ({ db: services.db, userId: c.get('auth')!.userId, auditKeys: services.config.auditKeys, now: nowOf(services) });
  routes.get('/review', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await buildGoalReview(ctx(c), { kind: kindOf(c.req.query('kind'), true)!, period: c.req.query('period'), timeZone: c.req.query('tz') }));
  });
  routes.get('/reviews', requireOwner(services), async (c) => {
    c.header('cache-control', 'no-store');
    return c.json({ reviews: await listGoalReviews(ctx(c), { kind: kindOf(c.req.query('kind'), false), period: c.req.query('period') }) });
  });
  routes.post('/reviews', requireOwner(services), async (c) => {
    const input = await parseJson(c, recordGoalReviewRequestSchema);
    return c.json({ review: await recordGoalReview(ctx(c), input) }, 201);
  });
  routes.delete('/reviews/:id', requireRecentAuth(services), async (c) => {
    if (!(await deleteGoalReview(ctx(c), c.req.param('id')))) throw AppError.notFound('Review not found.');
    return c.body(null, 204);
  });
  return routes;
}
