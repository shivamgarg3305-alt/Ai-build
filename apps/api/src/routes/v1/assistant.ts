import { Hono } from 'hono';
import { SPECIALIST_NOTICE, listSpecialists } from '../../assistant/specialists';
import {
  assistantIdentityResponseSchema,
  CONVERSATION_MAX_MESSAGES,
  renameConversationRequestSchema,
  type ConversationsResponse,
  type MessagesDelta,
  type ConversationResponse,
  createPreferenceRequestSchema,
  instructionPreviewRequestSchema,
  PREFERENCE_MAX_COUNT,
  respondRequestSchema,
  updatePersonalityRequestSchema,
  type AssistantIdentityResponse,
  type InstructionPreviewResponse,
  type PersonalityResponse,
  type MessageSearchResponse,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { BEHAVIOR_RULES, CONSTITUTION_VERSION, CONVERSATION_RULES, EVIDENCE_RULES, PRECEDENCE_RULES, PRINCIPLES } from '../../assistant/constitution';
import { getCoreLayers } from '../../assistant/core';
import { screenInstruction } from '../../assistant/guard';
import { IDENTITY_DECLARATION, IDENTITY_VERSION } from '../../assistant/identity';
import { LAYER_ORDER } from '../../assistant/layers';
import { ensureInstructionRevisions, listRevisions } from '../../assistant/ledger';
import { ADDRESS_TERM, COMMUNICATION_RULES, PERSONALITY_VERSION, TRAITS } from '../../assistant/personality';
import { deleteConversation, findConversation, latestConversation, listConversations, listMessages, messagesAfter, renameConversation, type ConversationRow } from '../../assistant/conversations';
import { getAiStatus, respond } from '../../assistant/respond';
import { loadAssembly } from '../../assistant/service';
import {
  addPreference,
  countPreferences,
  getPersonalitySettings,
  listPreferences,
  removePreference,
  savePersonalitySettings,
} from '../../assistant/store';
import { AppError } from '../../errors';
import { searchMessages, searchWords } from '../../assistant/conversation-recall';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { requireActive } from '../../security/switches';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

function userIdOf(c: { get(key: 'auth'): { userId: string } | undefined }): string {
  const auth = c.get('auth');
  if (!auth) throw AppError.unauthorized();
  return auth.userId;
}

export function assistantRoutes(services: Services) {
  const { db } = services;
  const routes = new Hono<AppEnv>();

  // Every assistant feature is personal to the designated owner (owner_binding), checked on every request.
  routes.use('*', requireOwner(services));
  routes.use('*', async (_c, next) => {
    await ensureInstructionRevisions(db);
    await next();
  });

  // Read-only view of the permanent layers, the adjustable setting, and the revision ledger.
  routes.get('/identity', async (c) => {
    const userId = userIdOf(c);
    const core = await getCoreLayers();
    const hashOf = (id: 'identity' | 'constitution' | 'personality') => core.find((l) => l.id === id)?.hash ?? '';
    const { settings, revision } = await getPersonalitySettings(db, userId);
    const body: AssistantIdentityResponse = assistantIdentityResponseSchema.parse({
      identity: { version: IDENTITY_VERSION, sha256: hashOf('identity'), declaration: IDENTITY_DECLARATION },
      constitution: {
        version: CONSTITUTION_VERSION,
        sha256: hashOf('constitution'),
        principles: PRINCIPLES,
        // F3: the evidence and conversation rules are behavioral rules too (same shape, distinct ids).
        behaviorRules: [...BEHAVIOR_RULES, ...EVIDENCE_RULES, ...CONVERSATION_RULES],
        precedence: PRECEDENCE_RULES,
      },
      personality: {
        version: PERSONALITY_VERSION,
        sha256: hashOf('personality'),
        addressTerm: ADDRESS_TERM,
        traits: TRAITS,
        communicationRules: COMMUNICATION_RULES,
        settings,
        settingsRevision: revision,
      },
      layerOrder: LAYER_ORDER,
      revisions: await listRevisions(db),
    });
    return c.json(body);
  });

  routes.get('/personality', async (c) => {
    const body: PersonalityResponse = await getPersonalitySettings(db, userIdOf(c));
    return c.json(body);
  });

  routes.put('/personality', async (c) => {
    const userId = userIdOf(c);
    const input = await parseJson(c, updatePersonalityRequestSchema);
    const now = new Date();
    const revision = await savePersonalitySettings(db, userId, { proactivity: input.proactivity }, now);
    await recordAudit(db, services.config.auditKeys, { userId, event: 'assistant.personality_updated', metadata: { proactivity: input.proactivity, revision } }, now);
    const body: PersonalityResponse = { settings: { proactivity: input.proactivity }, revision };
    return c.json(body);
  });

  routes.get('/preferences', async (c) => c.json({ preferences: await listPreferences(db, userIdOf(c)) }));

  routes.post('/preferences', async (c) => {
    const userId = userIdOf(c);
    const { text } = await parseJson(c, createPreferenceRequestSchema);
    const screened = screenInstruction(text);
    if (!screened.ok) {
      throw new AppError(
        422,
        'instruction_conflict',
        `This preference was not saved. ${screened.reason} It conflicts with the assistant's permanent ${screened.protects.replace(/_/g, ' ')}.`,
        { ruleId: screened.ruleId, protects: screened.protects },
      );
    }
    if ((await countPreferences(db, userId)) >= PREFERENCE_MAX_COUNT) {
      throw new AppError(409, 'preference_limit_reached', `At most ${PREFERENCE_MAX_COUNT} preferences can be stored.`);
    }
    const now = new Date();
    const preference = await addPreference(db, userId, text, now);
    await recordAudit(db, services.config.auditKeys, { userId, event: 'assistant.preference_added', entityType: 'user_preference', entityId: preference.id }, now);
    return c.json({ preference }, 201);
  });

  // F3 (F2.8 finding): deleting personal data is a sensitive operation: a password proof within the re-authentication
  // window is required (403 reauth_required otherwise), as the approved F2 design specifies.
  routes.delete('/preferences/:id', requireRecentAuth(services), async (c) => {
    const userId = userIdOf(c);
    const id = c.req.param('id');
    const now = new Date();
    if (!(await removePreference(db, userId, id, now))) throw AppError.notFound('Preference not found.');
    await recordAudit(db, services.config.auditKeys, { userId, event: 'assistant.preference_removed', entityType: 'user_preference', entityId: id }, now);
    return c.body(null, 204);
  });

  // Shows exactly what would be sent to a model as the system instruction, and what was refused.
  routes.post('/instructions/preview', async (c) => {
    const input = await parseJson(c, instructionPreviewRequestSchema);
    const assembly = await loadAssembly(db, userIdOf(c), input);
    const body: InstructionPreviewResponse = {
      instruction: assembly.text,
      layers: assembly.layers,
      rejected: assembly.rejected,
      permanentFingerprint: assembly.permanentFingerprint,
      fingerprint: assembly.fingerprint,
      settings: assembly.settings,
    };
    return c.json(body);
  });

  // Provider readiness and usage. Calls no provider, so it never consumes quota.
  routes.get('/ai/status', async (c) => c.json(await getAiStatus(services)));
  // Principle 25: the specialist roles and whether each can answer here (owner only, like every route in this group).
  routes.get('/specialists', (c) => c.json({ notice: SPECIALIST_NOTICE, specialists: listSpecialists(services) }));

  // The conversation engine. The client supplies ONLY its new message and, to continue, a conversation id; the
  // history is the owner's stored conversation, the system instruction is always built server-side by the Phase 2
  // pipeline, and provider/model/credentials/ownership are never client input (F2.4).
  routes.post('/respond', async (c) => {
    const input = await parseJson(c, respondRequestSchema);
    // F2.7 emergency switch: when AI replies are off, nothing is sent to the provider and nothing is stored.
    await requireActive(db, services.config.emergencyDisabled, 'ai_responses');
    const body = await respond(
      { services, userId: userIdOf(c), requestId: c.get('requestId'), signal: c.req.raw.signal, now: () => nowOf(services) },
      { conversationId: input.conversationId, message: input.message, clientRequestId: input.clientRequestId, specialist: input.specialist },
    );
    c.header('cache-control', 'no-store');
    return c.json(body);
  });

  // The owner's stored conversations. Another owner's conversation, a missing one and a malformed id all get the
  // same 404 with no data.
  const conversationBody = async (userId: string, conversation: ConversationRow | null): Promise<ConversationResponse> => ({
    conversation,
    messages: conversation ? await listMessages(db, userId, conversation.id, CONVERSATION_MAX_MESSAGES) : [],
  });

  // F4: the owner's conversations, most recently active first, with each one's latest sequence number (sync state).
  // R5 (F4 search): the owner's own search across every live conversation. Words of 3+ letters; no AI involved.
  routes.get('/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length < 3 || q.length > 200) throw AppError.validation([{ path: 'q', message: 'Search for 3 to 200 characters.' }]);
    const limitRaw = Number(c.req.query('limit') ?? 20);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 20;
    const { hits, limited } = await searchMessages(db, userIdOf(c), searchWords(q), { limit });
    c.header('cache-control', 'no-store');
    const body: MessageSearchResponse = {
      hits: hits.map((h) => ({ conversationId: h.conversationId, conversationTitle: h.conversationTitle, messageId: h.messageId, seq: h.seq, role: h.role, snippet: h.content.length > 500 ? `${h.content.slice(0, 500)}…` : h.content, createdAt: h.createdAt })),
      limited,
    };
    return c.json(body);
  });

  routes.get('/conversations', async (c) => {
    const body: ConversationsResponse = { conversations: await listConversations(db, userIdOf(c), 200) };
    c.header('cache-control', 'no-store');
    return c.json(body);
  });

  routes.get('/conversations/current', async (c) => {
    const userId = userIdOf(c);
    c.header('cache-control', 'no-store');
    return c.json(await conversationBody(userId, await latestConversation(db, userId)));
  });

  routes.get('/conversations/:id', async (c) => {
    const userId = userIdOf(c);
    const conversation = await findConversation(db, userId, c.req.param('id'));
    if (!conversation) throw AppError.notFound('Conversation not found.');
    c.header('cache-control', 'no-store');
    return c.json(await conversationBody(userId, conversation));
  });

  // F4 delta sync: the messages after a sequence number (?after=N, default 0), in order, a page at a time (?limit=,
  // 1-200, default 100). Safe to repeat. Another owner's or a missing conversation: the same 404 with no data.
  routes.get('/conversations/:id/messages', async (c) => {
    const userId = userIdOf(c);
    const after = c.req.query('after') ?? '0';
    const limit = c.req.query('limit') ?? '100';
    if (!/^\d{1,9}$/.test(after) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200) {
      throw AppError.validation([{ path: 'query', message: 'after must be a non-negative integer and limit an integer from 1 to 200.' }]);
    }
    const conversation = await findConversation(db, userId, c.req.param('id'));
    if (!conversation) throw AppError.notFound('Conversation not found.');
    const delta = await messagesAfter(db, userId, conversation.id, Number(after), Number(limit));
    const body: MessagesDelta = { conversationId: conversation.id, ...delta };
    c.header('cache-control', 'no-store');
    return c.json(body);
  });

  routes.patch('/conversations/:id', async (c) => {
    const userId = userIdOf(c);
    const { title, expectedTitle } = await parseJson(c, renameConversationRequestSchema);
    const id = c.req.param('id');
    const result = await renameConversation(db, userId, id, title, expectedTitle);
    if (result === 'not_found') throw AppError.notFound('Conversation not found.');
    if (result === 'stale') throw new AppError(409, 'stale_version', 'This conversation was renamed on another device. Your new name was not saved.');
    // The title itself is personal content: the audit entry records the event, not the text.
    await recordAudit(db, services.config.auditKeys, { userId, event: 'assistant.conversation_renamed', entityType: 'conversation', entityId: id }, new Date());
    return c.body(null, 204);
  });

  routes.delete('/conversations/:id', requireRecentAuth(services), async (c) => {
    const userId = userIdOf(c);
    const id = c.req.param('id');
    const now = new Date();
    if (!(await deleteConversation(db, userId, id, now))) throw AppError.notFound('Conversation not found.');
    await recordAudit(db, services.config.auditKeys, { userId, event: 'assistant.conversation_deleted', entityType: 'conversation', entityId: id }, now);
    return c.body(null, 204);
  });

  return routes;
}
