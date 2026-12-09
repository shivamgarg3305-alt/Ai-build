// Action definitions and executors (F2.6, extended in F9).
//
// Every action type names its resource, whether it is destructive, its strict payload schema, how it is explained to
// the owner, and its EXECUTOR. Executors are provider-independent:
//
//   perform(ctx, key, payload)  carries out the effect at most once under the idempotency key. Called only after the
//                               approval was consumed in the atomic claim (actions.ts). Throws ActionFailure for an
//                               expected failure that certainly had no effect; any other error means "unknown".
//   lookup(ctx, key, payload)   what became of the effect under that key: applied, not_applied, or unknown. Used after an
//                               interruption or an unknown failure, so an outcome is RECONCILED, never repeated.
//
// F9 has two executor kinds and no other: `internal` (EVIE's own data: the owner's preferences) and `synthetic` (the
// local sandbox in operator_sandbox_items, standing in for a calendar and a task list). There is no external executor:
// nothing sends a message or an e-mail, changes a real account, deletes real information or spends money. The registry
// is closed; a type that is not listed here does not exist (tested).
import { PREFERENCE_MAX_COUNT, PREFERENCE_MAX_CHARS, type ActionExplanation, type ActionType, type PermissionResource } from '@assistant/shared';
import { z } from 'zod';
import { screenInstruction } from '../assistant/guard';
import { addPreference, countPreferences, removePreference } from '../assistant/store';
import { sealerFor } from '../crypto/dual-write';
import type { Database } from '../db/types';
import { screenImported } from '../integrations/screen';

export interface ExecContext {
  db: Database;
  userId: string;
  now: Date;
}

export type EffectState = 'applied' | 'not_applied' | 'unknown';

export interface Executor {
  kind: 'internal' | 'synthetic';
  perform(ctx: ExecContext, key: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  lookup(ctx: ExecContext, key: string, payload: Record<string, unknown>): Promise<EffectState>;
  /** A short, non-sensitive description of a result (shown in the action history). */
  describe(result: Record<string, unknown>): string;
}

export interface ActionDefinition {
  type: ActionType;
  resource: PermissionResource;
  /** Deletes or removes data: execution also needs the 'delete' capability. */
  destructive: boolean;
  payload: z.ZodType<Record<string, unknown>>;
  summarize(payload: Record<string, unknown>): string;
  explain(payload: Record<string, unknown>): ActionExplanation;
  executor: Executor;
}

/** An expected failure: the effect certainly did not happen. */
export class ActionFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Risk notes for text that will be stored: it is data, and instructions in it are never followed. */
function textRisks(text: string): string[] {
  const screened = screenImported(text, '');
  return screened.screening === 'quarantined'
    ? ['The text looks like instructions to EVIE. It will be stored as plain text only; nothing in it is ever followed.']
    : [];
}

const SANDBOX = 'the synthetic sandbox (no real calendar, account or service)';

const sandboxCreate = (kind: 'event' | 'task'): Executor => ({
  kind: 'synthetic',
  async perform({ db, userId, now }, key, p) {
    const ts = now.toISOString();
    const itemId = crypto.randomUUID();
    const title = String(p['title']);
    // F10.6 dual-write: the title's copy is bound to this new item id (unused if the key already created an item).
    const sealer = await sealerFor(db, userId);
    const titleCt = await sealer.seal('operator_sandbox_items', 'title', { rowId: itemId }, title);
    // Idempotent: a second call with the same key changes nothing (the key is unique), and returns the same item.
    await db.run(
      `INSERT INTO operator_sandbox_items (id, user_id, kind, title, date, time, status, created_by_key, created_at, updated_at, title_ct)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?) ON CONFLICT(created_by_key) DO NOTHING`,
      [itemId, userId, kind, sealer.stored(title), (p['date'] as string | undefined) ?? null, (p['time'] as string | null | undefined) ?? null, key, ts, ts, titleCt],
    );
    const row = (await db.first<{ id: string }>('SELECT id FROM operator_sandbox_items WHERE created_by_key = ? AND user_id = ?', [key, userId]))!;
    return { itemId: row.id };
  },
  async lookup({ db, userId }, key) {
    return (await db.first('SELECT id FROM operator_sandbox_items WHERE created_by_key = ? AND user_id = ?', [key, userId])) ? 'applied' : 'not_applied';
  },
  describe: (r) => `Created sandbox ${kind} ${String(r['itemId'] ?? '')}.`,
});

export const REGISTRY: Readonly<Record<ActionType, ActionDefinition>> = {
  'preference.add': {
    type: 'preference.add',
    resource: 'preferences',
    destructive: false,
    payload: z.strictObject({ text: z.string().trim().min(1).max(PREFERENCE_MAX_CHARS) }),
    summarize: (p) => `Add the preference: "${String(p['text'])}"`,
    explain: (p) => ({
      intent: 'Add a preference that EVIE follows in conversations.',
      resourceLabel: 'Your preferences (inside EVIE)',
      executor: 'internal',
      changes: [{ label: 'New preference', value: String(p['text']) }],
      reversible: true,
      reversibility: 'You can remove the preference later.',
      risks: textRisks(String(p['text'])),
    }),
    executor: {
      kind: 'internal',
      async perform({ db, userId, now }, _key, p) {
        const text = String(p['text']);
        if (!screenInstruction(text).ok) throw new ActionFailure('instruction_conflict');
        if ((await countPreferences(db, userId)) >= PREFERENCE_MAX_COUNT) throw new ActionFailure('preference_limit_reached');
        const preference = await addPreference(db, userId, text, now);
        return { preferenceId: preference.id };
      },
      // Preferences do not record the key that created them: after an interruption the owner must say what happened.
      lookup: async () => 'unknown',
      describe: () => 'Preference added.',
    },
  },
  'preference.remove': {
    type: 'preference.remove',
    resource: 'preferences',
    destructive: true,
    payload: z.strictObject({ preferenceId: z.string().uuid() }),
    summarize: (p) => `Remove the preference ${String(p['preferenceId'])}`,
    explain: (p) => ({
      intent: 'Remove one of your preferences.',
      resourceLabel: 'Your preferences (inside EVIE)',
      executor: 'internal',
      changes: [{ label: 'Preference removed', value: String(p['preferenceId']) }],
      reversible: false,
      reversibility: 'Removal cannot be undone; you could add the same text again.',
      risks: ['EVIE stops following this preference at once.'],
    }),
    executor: {
      kind: 'internal',
      async perform({ db, userId, now }, _key, p) {
        if (!(await removePreference(db, userId, String(p['preferenceId']), now))) throw new ActionFailure('not_found');
        return { removed: true };
      },
      async lookup({ db, userId }, _key, p) {
        // Gone means the removal (or an earlier one) applied; still there means it did not.
        return (await db.first('SELECT id FROM user_preferences WHERE id = ? AND user_id = ?', [String(p['preferenceId']), userId])) ? 'not_applied' : 'applied';
      },
      describe: () => 'Preference removed.',
    },
  },
  'sandbox.calendar.create_event': {
    type: 'sandbox.calendar.create_event',
    resource: 'calendar',
    destructive: false,
    payload: z.strictObject({
      title: z.string().trim().min(1).max(200),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a date.'),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
    }),
    summarize: (p) => `Create the sandbox calendar event "${String(p['title'])}" on ${String(p['date'])}${p['time'] ? ` at ${String(p['time'])}` : ''}`,
    explain: (p) => ({
      intent: 'Create a calendar event.',
      resourceLabel: `Calendar: ${SANDBOX}`,
      executor: 'synthetic',
      changes: [
        { label: 'Title', value: String(p['title']) },
        { label: 'Date', value: String(p['date']) },
        { label: 'Time', value: p['time'] ? String(p['time']) : 'All day' },
      ],
      reversible: true,
      reversibility: 'The event can be deleted later (that is a separate action needing its own approval).',
      risks: [...textRisks(String(p['title'])), 'Nothing is sent to anyone: the sandbox is local and synthetic.'],
    }),
    executor: sandboxCreate('event'),
  },
  'sandbox.calendar.delete_event': {
    type: 'sandbox.calendar.delete_event',
    resource: 'calendar',
    destructive: true,
    payload: z.strictObject({ eventId: z.string().uuid(), title: z.string().min(1).max(200) }),
    summarize: (p) => `Delete the sandbox calendar event "${String(p['title'])}"`,
    explain: (p) => ({
      intent: 'Delete a calendar event.',
      resourceLabel: `Calendar: ${SANDBOX}`,
      executor: 'synthetic',
      changes: [{ label: 'Event deleted', value: `${String(p['title'])} (${String(p['eventId'])})` }],
      reversible: false,
      reversibility: 'Irreversible: a deleted event cannot be restored.',
      risks: ['The event is gone for good once this runs.'],
    }),
    executor: {
      kind: 'synthetic',
      async perform({ db, userId, now }, key, p) {
        const ts = now.toISOString();
        const changed = await db.run("UPDATE operator_sandbox_items SET status = 'deleted', deleted_by_key = ?, updated_at = ? WHERE id = ? AND user_id = ? AND kind = 'event' AND status = 'active'", [
          key, ts, String(p['eventId']), userId,
        ]);
        if (changed.changes === 0 && !(await db.first('SELECT id FROM operator_sandbox_items WHERE deleted_by_key = ?', [key]))) throw new ActionFailure('not_found');
        return { deleted: String(p['eventId']) };
      },
      async lookup({ db, userId }, key) {
        return (await db.first('SELECT id FROM operator_sandbox_items WHERE deleted_by_key = ? AND user_id = ?', [key, userId])) ? 'applied' : 'not_applied';
      },
      describe: () => 'Sandbox event deleted.',
    },
  },
  'sandbox.task.create': {
    type: 'sandbox.task.create',
    resource: 'tasks',
    destructive: false,
    payload: z.strictObject({ title: z.string().trim().min(1).max(200) }),
    summarize: (p) => `Create the sandbox task "${String(p['title'])}"`,
    explain: (p) => ({
      intent: 'Add a task to your task list.',
      resourceLabel: `Tasks: ${SANDBOX}`,
      executor: 'synthetic',
      changes: [{ label: 'Task', value: String(p['title']) }],
      reversible: true,
      reversibility: 'The task stays in the sandbox and can be ignored; it has no effect outside EVIE.',
      risks: textRisks(String(p['title'])),
    }),
    executor: sandboxCreate('task'),
  },
};
