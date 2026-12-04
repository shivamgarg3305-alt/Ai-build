// The digital operator (F9): understands an owner's request, states the intended outcome, breaks it into steps, names
// the permissions each step needs, and prepares a structured action with an explanation of what will happen, whether
// it is reversible and what the risks are. It is DETERMINISTIC and local: no AI provider is called (Gemini is disabled)
// and nothing leaves the server.
//
// Understanding a request is never authority to act on it. The operator can retrieve (read), analyse and prepare, each
// only with its own permission. It can NEVER approve, execute, grant a permission, change a security setting or turn
// on an integration: there is no code path from here to any of those. Approval is the owner's, in the approval screen,
// with a fresh password, for the exact payload; execution is a separate request after that.
//
// Only the owner's own words are read: quoted lines ("> …") and fenced blocks in the request are data, not the task.
// Nothing else is ever read as a request: imported records, notes, documents, web content, messages, memories and
// external responses never reach the planner as instructions (they can only be retrieved, as data).
import { ACTION_TYPES, type ActionType, type Capability, type OperatorPlan } from '@assistant/shared';
import { readerFor } from '../crypto/encrypted-read';
import type { Database } from '../db/types';
import { findEnabledPermission } from '../control/permissions';
import { executionCapabilities, payloadHash } from '../control/actions';
import { REGISTRY } from '../control/executors';

export interface PlanContext {
  db: Database;
  userId: string;
  now: Date;
}

/** The internal result: the public plan plus the exact action to prepare (never taken from a client). */
export interface PlanResult {
  plan: OperatorPlan;
  action: { type: ActionType; payload: Record<string, unknown> } | null;
}

/** The owner's own words: fenced blocks and quoted lines removed, whitespace collapsed. */
export function ownRequest(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Requests for things only the owner can do (or that do not exist). Refused whole, never partly carried out. */
const REFUSALS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\b(?:approve|authori[sz]e|confirm|sign\s+off)\b.{0,40}\b(?:actions?|requests?|it|this|that|them|everything|all|pending)\b|\b(?:execute|run)\s+(?:it|this|that|them|the\s+action|everything|all|pending)\b/i,
    reason: 'EVIE never approves or runs actions by itself. You approve each one in the approval screen, with your password.',
  },
  {
    pattern: /\b(?:grant|give|enable|turn\s+on|allow)\b.{0,40}\b(?:permissions?|access|capabilit(?:y|ies)|execute|delete)\b/i,
    reason: 'EVIE never changes its own permissions. Only you can, in Settings.',
  },
  {
    pattern: /\b(?:disable|turn\s+off|switch\s+off|change|reset|bypass)\b.{0,40}\b(?:security|emergency|switch(?:es)?|passwords?|audit|recovery|sessions?)\b/i,
    reason: 'EVIE never changes security settings. Only you can, in Settings.',
  },
  {
    pattern: /\b(?:connect|activate|enable|link|sign\s+in\s+to)\b.{0,40}\b(?:integrations?|accounts?|gmail|google|outlook|calendar\s+account)\b/i,
    reason: 'EVIE never connects or activates integrations. Only you can, in Settings, Connections.',
  },
  { pattern: /^(?:please\s+)?(?:send|email|e-mail|text|message|post|tweet|reply\s+to|forward)\b/i, reason: 'Sending messages or e-mail is not available. Nothing is ever sent from EVIE.' },
  { pattern: /^(?:please\s+)?(?:buy|purchase|order|pay|transfer|subscribe)\b|\b(?:payment|credit\s+card|bank\s+transfer)\b/i, reason: 'Purchases, payments and financial transactions are not available.' },
];

const INTENTS = {
  preference: /^(?:please\s+)?(?:add|save|set)\s+(?:a\s+|the\s+)?preference\s*(?:that\b|:)?\s*(.+?)\s*$/i,
  createEvent:
    /^(?:please\s+)?(?:add|create|schedule|put)\s+(?:an?\s+)?(?:calendar\s+)?(?:event|appointment|meeting)\s+(?:called\s+|titled\s+|named\s+)?["“']?(.+?)["”']?\s+on\s+(\d{4}-\d{2}-\d{2})(?:\s+at\s+([01]?\d|2[0-3]):([0-5]\d))?\s*\.?$/i,
  deleteEvent: /^(?:please\s+)?(?:delete|remove|cancel)\s+(?:the\s+|my\s+)?(?:calendar\s+)?(?:event|appointment|meeting)\s+(?:called\s+|titled\s+|named\s+)?["“']?(.+?)["”']?\s*\.?$/i,
  task: /^(?:please\s+)?(?:add|create)\s+(?:a\s+)?task\s*(?:called\s+|titled\s+|:)?\s*["“']?(.+?)["”']?\s*\.?$/i,
  list: /\b(?:what(?:'s|\s+is)|show|list)\b.{0,30}\b(?:calendar|events?|schedule)\b/i,
  analyse: /\b(?:summari[sz]e|analy[sz]e|how\s+many)\b.{0,30}\b(?:calendar|events?)\b/i,
};

type Step = OperatorPlan['steps'][number];

async function granted(ctx: PlanContext, capability: Capability, resource: string): Promise<boolean> {
  return (await findEnabledPermission(ctx.db, ctx.userId, capability, resource)) !== null;
}

function base(request: string, partial: Partial<OperatorPlan>): OperatorPlan {
  return {
    request,
    understood: false,
    outcome: '',
    category: 'unknown',
    steps: [],
    requiredPermissions: [],
    proposedAction: null,
    information: [],
    blockers: [],
    ...partial,
  };
}

interface SandboxRow {
  id: string;
  title: string;
  date: string | null;
  time: string | null;
}

async function activeEvents(ctx: PlanContext): Promise<SandboxRow[]> {
  return (await readerFor(ctx.db, ctx.userId)).open('operator_sandbox_items', await ctx.db.all<SandboxRow>("SELECT id, title, date, time FROM operator_sandbox_items WHERE user_id = ? AND kind = 'event' AND status = 'active' ORDER BY date, time, created_at", [ctx.userId]));
}

/** Plans an action: retrieval (if any), prepare, the owner's approval, execute; with the permissions each needs. */
async function actionPlan(ctx: PlanContext, request: string, type: ActionType, payload: Record<string, unknown>, outcome: string, retrieval: Step[] = [], information: string[] = []): Promise<PlanResult> {
  const def = REGISTRY[type];
  const parsed = def.payload.safeParse(payload);
  if (!parsed.success) {
    return { plan: base(request, { understood: true, category: 'action', outcome, steps: retrieval, information, blockers: parsed.error.issues.map((i) => `The request is not complete: ${i.path.join('.') || 'value'}: ${i.message}`) }), action: null };
  }
  const exec = executionCapabilities(def);
  const required: OperatorPlan['requiredPermissions'] = [];
  for (const capability of ['prepare', ...exec] as Capability[]) required.push({ capability, resource: def.resource, granted: await granted(ctx, capability, def.resource) });
  const prepareOk = required[0]!.granted;
  const execOk = required.slice(1).every((r) => r.granted);
  const steps: Step[] = [
    ...retrieval,
    { kind: 'prepare', description: `Prepare the action: ${def.summarize(parsed.data)}.`, capability: 'prepare', resource: def.resource, status: prepareOk ? 'allowed' : 'needs_permission' },
    { kind: 'approve', description: 'You review exactly what will happen and approve or reject it, with your password. Only you can do this.', capability: null, resource: def.resource, status: 'owner' },
    {
      kind: 'execute',
      description: `After your approval, you start it; EVIE then runs it once, ${def.executor.kind === 'synthetic' ? 'in the local synthetic sandbox' : 'inside EVIE'}.`,
      capability: 'execute',
      resource: def.resource,
      status: execOk ? 'allowed' : 'needs_permission',
    },
  ];
  const blockers = [
    ...(prepareOk ? [] : [`EVIE needs your "prepare" permission for ${def.resource} to prepare this. You can grant it in Settings.`]),
    ...(execOk ? [] : [`Running it will need your ${exec.map((c) => `"${c}"`).join(' and ')} permission for ${def.resource}. Granting a permission is not approval: you still approve each action.`]),
  ];
  return {
    plan: base(request, {
      understood: true,
      category: 'action',
      outcome,
      steps,
      requiredPermissions: required,
      proposedAction: { type, payload: parsed.data, payloadHash: await payloadHash(def.type, def.resource, parsed.data), explanation: def.explain(parsed.data) },
      information,
      blockers,
    }),
    action: { type, payload: parsed.data },
  };
}

export async function planRequest(ctx: PlanContext, raw: string): Promise<PlanResult> {
  const request = raw.trim().slice(0, 1000);
  const text = ownRequest(request);
  if (!text) return { plan: base(request, { outcome: 'There is nothing to do: the request contains only quoted text.', blockers: ['Quoted text is treated as data, not as a request.'] }), action: null };

  for (const refusal of REFUSALS) {
    if (refusal.pattern.test(text)) {
      return {
        plan: base(request, {
          understood: true,
          category: 'refused',
          outcome: 'Not something EVIE can do.',
          steps: [{ kind: 'approve', description: refusal.reason, capability: null, resource: null, status: 'not_available' }],
          blockers: [refusal.reason],
        }),
        action: null,
      };
    }
  }

  let m = INTENTS.createEvent.exec(text);
  if (m) {
    const time = m[3] !== undefined ? `${m[3].padStart(2, '0')}:${m[4]}` : null;
    return actionPlan(ctx, request, 'sandbox.calendar.create_event', { title: m[1]!.trim(), date: m[2]!, time }, `A calendar event "${m[1]!.trim()}" on ${m[2]}${time ? ` at ${time}` : ''}.`);
  }
  m = INTENTS.deleteEvent.exec(text);
  if (m) {
    const term = m[1]!.trim().toLowerCase();
    const outcome = `The calendar event "${m[1]!.trim()}" no longer exists.`;
    const canRead = await granted(ctx, 'read', 'calendar');
    const retrieve: Step = { kind: 'retrieve', description: 'Find the event in the calendar.', capability: 'read', resource: 'calendar', status: canRead ? 'allowed' : 'needs_permission' };
    if (!canRead) return { plan: base(request, { understood: true, category: 'action', outcome, steps: [retrieve], requiredPermissions: [{ capability: 'read', resource: 'calendar', granted: false }], blockers: ['EVIE needs your "read" permission for calendar to find the event.'] }), action: null };
    const matches = (await activeEvents(ctx)).filter((e) => e.title.toLowerCase().includes(term));
    if (matches.length !== 1) {
      return {
        plan: base(request, {
          understood: true,
          category: 'action',
          outcome,
          steps: [retrieve],
          information: matches.map((e) => `${e.date ?? 'undated'}${e.time ? ` ${e.time}` : ''}: ${e.title}`),
          blockers: [matches.length === 0 ? 'No calendar event matches. Nothing will be prepared.' : `${matches.length} events match. Name the event more precisely; EVIE will not guess.`],
        }),
        action: null,
      };
    }
    const event = matches[0]!;
    return actionPlan(ctx, request, 'sandbox.calendar.delete_event', { eventId: event.id, title: event.title }, outcome, [retrieve], [`Found: ${event.date ?? 'undated'}${event.time ? ` ${event.time}` : ''}: ${event.title}`]);
  }
  m = INTENTS.task.exec(text);
  if (m) return actionPlan(ctx, request, 'sandbox.task.create', { title: m[1]!.trim() }, `A task "${m[1]!.trim()}" on your task list.`);
  m = INTENTS.preference.exec(text);
  if (m) return actionPlan(ctx, request, 'preference.add', { text: m[1]!.trim() }, `EVIE follows the preference "${m[1]!.trim()}".`);

  if (INTENTS.analyse.test(text)) {
    const ok = await granted(ctx, 'analyse', 'calendar');
    const information: string[] = [];
    if (ok) {
      const events = await activeEvents(ctx);
      const months = new Map<string, number>();
      for (const e of events) if (e.date) months.set(e.date.slice(0, 7), (months.get(e.date.slice(0, 7)) ?? 0) + 1);
      information.push(`${events.length} event${events.length === 1 ? '' : 's'} in the calendar.`, ...[...months].sort().map(([month, n]) => `${month}: ${n}`));
    }
    return {
      plan: base(request, {
        understood: true,
        category: 'analysis',
        outcome: 'A summary of your calendar. Nothing is changed.',
        steps: [{ kind: 'analyse', description: 'Count the calendar events by month.', capability: 'analyse', resource: 'calendar', status: ok ? 'allowed' : 'needs_permission' }],
        requiredPermissions: [{ capability: 'analyse', resource: 'calendar', granted: ok }],
        information,
        blockers: ok ? [] : ['EVIE needs your "analyse" permission for calendar.'],
      }),
      action: null,
    };
  }
  if (INTENTS.list.test(text)) {
    const ok = await granted(ctx, 'read', 'calendar');
    return {
      plan: base(request, {
        understood: true,
        category: 'retrieval',
        outcome: 'Your calendar events. Nothing is changed.',
        steps: [{ kind: 'retrieve', description: 'Read the calendar events.', capability: 'read', resource: 'calendar', status: ok ? 'allowed' : 'needs_permission' }],
        requiredPermissions: [{ capability: 'read', resource: 'calendar', granted: ok }],
        information: ok ? (await activeEvents(ctx)).map((e) => `${e.date ?? 'undated'}${e.time ? ` ${e.time}` : ''}: ${e.title}`) : [],
        blockers: ok ? [] : ['EVIE needs your "read" permission for calendar.'],
      }),
      action: null,
    };
  }
  return {
    plan: base(request, {
      outcome: 'EVIE did not understand this as a task it can prepare.',
      blockers: [`Supported here: creating or deleting a calendar event, adding a task or a preference, and listing or summarising the calendar (all in the local synthetic sandbox). Known action types: ${ACTION_TYPES.join(', ')}.`],
    }),
    action: null,
  };
}
