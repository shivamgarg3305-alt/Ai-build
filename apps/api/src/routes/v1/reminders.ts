// R6 owner reminders (docs/NOTIFICATIONS.md, "Owner reminders"). Owner session only (cookie + CSRF); every response is
// no-store. Changes are versioned and audited; nothing here deletes a reminder or its history.
//   GET    /reminders?status=scheduled|completed|cancelled   reminders with their history and delivery state
//   POST   /reminders                                        create { text, date, time, timeZone? }
//   GET    /reminders/:id
//   PATCH  /reminders/:id                                    edit { expectedVersion, text?, date?, time?, timeZone? }
//   POST   /reminders/:id/complete                           { expectedVersion }
//   POST   /reminders/:id/cancel                             { expectedVersion }
//   DELETE /reminders/:id                                    erase for good (password within 10 minutes; journaled)
import { Hono, type Context } from 'hono';
import { REMINDER_STATUSES, createReminderRequestSchema, editReminderRequestSchema, reminderStateRequestSchema, type ReminderStatus } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import { requireRecentAuth } from '../../middleware/reauth';
import { requireOwner } from '../../middleware/require-auth';
import { parseJson } from '../../middleware/validate';
import { changeReminder, createReminder, deleteReminder, getReminder, listReminders, type ReminderContext } from '../../notifications/reminders';
import { nowOf, type Services } from '../../services';

export function reminderRoutes(services: Services) {
  const routes = new Hono<AppEnv>();
  const ctx = (c: Context<AppEnv>): ReminderContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db: services.db, auditKeys: services.config.auditKeys, userId: auth.userId, now: nowOf(services) };
  };
  routes.use('*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });

  routes.get('/', requireOwner(services), async (c) => {
    const status = c.req.query('status');
    if (status !== undefined && !REMINDER_STATUSES.includes(status as ReminderStatus)) throw AppError.validation([{ path: 'status', message: 'scheduled, completed or cancelled.' }]);
    return c.json({ reminders: await listReminders(ctx(c), { status: status as ReminderStatus | undefined }) });
  });
  routes.post('/', requireOwner(services), async (c) => {
    const input = await parseJson(c, createReminderRequestSchema);
    return c.json({ reminder: await createReminder(ctx(c), input) }, 201);
  });
  routes.get('/:id', requireOwner(services), async (c) => {
    const reminder = await getReminder(ctx(c), c.req.param('id'));
    if (!reminder) throw AppError.notFound('Reminder not found.');
    return c.json({ reminder });
  });
  routes.patch('/:id', requireOwner(services), async (c) => {
    const { expectedVersion, ...edit } = await parseJson(c, editReminderRequestSchema);
    return c.json({ reminder: await changeReminder(ctx(c), c.req.param('id'), expectedVersion, { kind: 'edit', ...edit }) });
  });
  routes.post('/:id/complete', requireOwner(services), async (c) => {
    const { expectedVersion } = await parseJson(c, reminderStateRequestSchema);
    return c.json({ reminder: await changeReminder(ctx(c), c.req.param('id'), expectedVersion, { kind: 'complete' }) });
  });
  routes.post('/:id/cancel', requireOwner(services), async (c) => {
    const { expectedVersion } = await parseJson(c, reminderStateRequestSchema);
    return c.json({ reminder: await changeReminder(ctx(c), c.req.param('id'), expectedVersion, { kind: 'cancel' }) });
  });
  // Permanent erasure: the text of every version is cleared; only a tombstone remains (docs/NOTIFICATIONS.md).
  routes.delete('/:id', requireRecentAuth(services), async (c) => {
    if (!(await deleteReminder(ctx(c), c.req.param('id')))) throw AppError.notFound('Reminder not found.');
    return c.body(null, 204);
  });
  return routes;
}
