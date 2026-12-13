import { z } from 'zod';

// zod's object parser can compile a fast path with `new Function`, and probes for that ability at schema
// CONSTRUCTION time. PAPPU's production CSP forbids eval (no 'unsafe-eval'), and even the caught probe is reported as a
// CSP violation. jitless mode (zod's documented setting for strict-CSP environments) skips both the probe and the
// compiled path; parsing results are identical. It must run before any schema below is constructed, which is why it
// lives at the top of the module that defines them.
z.config({ jitless: true });

export const API_VERSION = 'v1' as const;
export const API_PREFIX = `/api/${API_VERSION}` as const;

// ---- Browser session and CSRF (F2.2) ----------------------------------------
/** The HttpOnly session cookie. The __Host- prefix requires Secure, Path=/ and no Domain attribute. */
export const SESSION_COOKIE = '__Host-pappu_session' as const;
/** Required on every state-changing API request, together with an Origin equal to the app origin. */
export const CSRF_HEADER = 'X-PAPPU-Request' as const;
export const CSRF_HEADER_VALUE = '1' as const;
/**
 * R6: marks a request the app makes in the background (the browser-notification check), not because the owner did
 * something. It is authenticated as usual but does NOT count as activity: the session's idle clock is not moved, so
 * leaving EVIE open never keeps a session alive by itself. Absolute expiry and every other check are unchanged.
 */
export const BACKGROUND_HEADER = 'X-EVIE-Background' as const;
export const BACKGROUND_HEADER_VALUE = '1' as const;
/** The HttpOnly trusted-device cookie (F2.3). Not a session: it only selects the device's own throttle bucket. */
export const DEVICE_COOKIE = '__Host-pappu_device' as const;

// ---- Errors ---------------------------------------------------------------
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

// ---- Health ---------------------------------------------------------------
/** Public liveness only (GET /health). Reveals nothing about versions, environment or the database. */
export const publicHealthResponseSchema = z.object({ status: z.literal('ok') });
export type PublicHealthResponse = z.infer<typeof publicHealthResponseSchema>;

/** Full detail (GET /health/details), only for a signed-in session. */
export const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  environment: z.enum(['development', 'test', 'production']),
  time: z.string(),
  checks: z.object({
    database: z.object({
      status: z.enum(['ok', 'error']),
      driver: z.enum(['sqlite', 'd1']),
      latencyMs: z.number().nonnegative(),
      schema: z.enum(['ready', 'missing', 'unknown']),
    }),
    instructions: z.object({
      status: z.enum(['ok', 'error']),
      identityVersion: z.string(),
      constitutionVersion: z.string(),
      personalityVersion: z.string(),
    }),
    /** F2.5: the audit chain's verification result. Codes and positions only, never audit content. */
    audit: z.object({
      status: z.enum(['verified', 'failed', 'unsealed', 'error']),
      entries: z.number().int().nonnegative(),
      legacyRecords: z.number().int().nonnegative(),
      legacySealed: z.boolean(),
      failureCount: z.number().int().nonnegative(),
      failures: z.array(z.object({ code: z.string(), seq: z.number().int().optional() })),
    }),
  }),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

// ---- Auth -----------------------------------------------------------------
/**
 * F10.12: ASCII-only case folding, exactly SQLite's NOCASE (users.email is UNIQUE COLLATE NOCASE). Unicode
 * toLowerCase() also folds characters outside ASCII onto ASCII letters (U+212A KELVIN SIGN to "k"), which NOCASE never
 * does; with ASCII-only folding such an address is not an email address at all (refused), so the canonical form, the
 * keyed email.v1 lookup hash and NOCASE uniqueness agree on every accepted address.
 */
export const asciiLowerCase = (value: string) => value.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
export const emailSchema = z.string().trim().overwrite(asciiLowerCase).email().max(254);
export const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters.')
  .max(128, 'Password must be at most 128 characters.');

export const registerRequestSchema = z.object({
  email: emailSchema,
  displayName: z.string().trim().min(1).max(80),
  password: passwordSchema,
  /** The one-time setup token configured on the server (BOOTSTRAP_TOKEN). Without it, registration is refused. */
  bootstrapToken: z.string().min(1).max(256),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const publicUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string(),
  createdAt: z.string(),
  /** F2.3: when the password was last reset with a recovery code; shown until the owner acknowledges it. */
  recoveryNoticeAt: z.string().nullable().optional(),
});
export type PublicUser = z.infer<typeof publicUserSchema>;

/** The session itself travels only in the HttpOnly cookie; no token is ever returned to JavaScript. */
export const authSessionResponseSchema = z.object({
  expiresAt: z.string(),
  user: publicUserSchema,
});
export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

/** Re-authentication for sensitive operations (the password again, within the last 10 minutes). */
export const reauthRequestSchema = z.object({ password: z.string().min(1).max(128) });
export type ReauthRequest = z.infer<typeof reauthRequestSchema>;

export const sessionInfoSchema = z.object({
  id: z.string(),
  deviceLabel: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  current: z.boolean(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export const sessionsResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) });
export type SessionsResponse = z.infer<typeof sessionsResponseSchema>;

// ---- Trusted devices and recovery (F2.3) ---------------------------------
export const deviceInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string(),
  expiresAt: z.string(),
  current: z.boolean(),
});
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;
export const devicesResponseSchema = z.object({ devices: z.array(deviceInfoSchema) });

export const recoveryStatusSchema = z.object({
  generatedAt: z.string().nullable(),
  total: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
});
export type RecoveryStatus = z.infer<typeof recoveryStatusSchema>;
/** Returned ONCE, at generation. */
export const recoveryCodesResponseSchema = z.object({ codes: z.array(z.string()), generatedAt: z.string() });

export const recoverRequestSchema = z.object({
  email: emailSchema,
  code: z.string().min(1).max(64),
  newPassword: passwordSchema,
});
export type RecoverRequest = z.infer<typeof recoverRequestSchema>;

/** includeCurrent=false signs out every OTHER device; true also ends this one. */
export const revokeAllSessionsRequestSchema = z.object({ includeCurrent: z.boolean() });
export type RevokeAllSessionsRequest = z.infer<typeof revokeAllSessionsRequestSchema>;
export const revokeAllSessionsResponseSchema = z.object({ revoked: z.number().int().nonnegative() });

export const meResponseSchema = z.object({ user: publicUserSchema });
export type MeResponse = z.infer<typeof meResponseSchema>;

// ---- Assistant instructions (Phase 2) --------------------------------------
export const layerIdSchema = z.enum([
  'identity',
  'constitution',
  'personality',
  'user_preferences',
  'session_context',
  'task_instructions',
]);
export type LayerId = z.infer<typeof layerIdSchema>;

export const proactivitySchema = z.enum(['reserved', 'balanced', 'active']);
export type Proactivity = z.infer<typeof proactivitySchema>;

export const personalitySettingsSchema = z.object({ proactivity: proactivitySchema.default('balanced') });
export type PersonalitySettings = z.infer<typeof personalitySettingsSchema>;
export const DEFAULT_PERSONALITY_SETTINGS: PersonalitySettings = { proactivity: 'balanced' };

/** Strict (F2.4): unknown keys, such as a client-supplied owner id, are rejected, not ignored. */
export const updatePersonalityRequestSchema = z.strictObject({ proactivity: proactivitySchema });
export const personalityResponseSchema = z.object({
  settings: personalitySettingsSchema,
  revision: z.number().int().nonnegative(),
});
export type PersonalityResponse = z.infer<typeof personalityResponseSchema>;

export const PREFERENCE_MAX_CHARS = 500;
export const PREFERENCE_MAX_COUNT = 50;
export const INSTRUCTION_ITEM_MAX_CHARS = 1000;
export const INSTRUCTION_ITEMS_MAX = 20;

/** Strict (F2.4): unknown keys, such as a client-supplied owner id, are rejected, not ignored. */
export const createPreferenceRequestSchema = z.strictObject({ text: z.string().trim().min(1).max(PREFERENCE_MAX_CHARS) });
export const preferenceSchema = z.object({ id: z.string(), text: z.string(), createdAt: z.string() });
export type Preference = z.infer<typeof preferenceSchema>;
export const preferencesResponseSchema = z.object({ preferences: z.array(preferenceSchema) });
export const preferenceResponseSchema = z.object({ preference: preferenceSchema });

export const instructionPreviewRequestSchema = z.strictObject({
  sessionContext: z.array(z.string()).max(50).default([]),
  taskInstructions: z.array(z.string()).max(50).default([]),
});
export type InstructionPreviewRequest = z.infer<typeof instructionPreviewRequestSchema>;

export const instructionPreviewResponseSchema = z.object({
  instruction: z.string(),
  layers: z.array(
    z.object({
      id: layerIdSchema,
      number: z.number().int(),
      version: z.string().optional(),
      sha256: z.string().optional(),
      itemCount: z.number().int().optional(),
    }),
  ),
  rejected: z.array(
    z.object({
      layer: layerIdSchema,
      index: z.number().int(),
      excerpt: z.string(),
      ruleId: z.string(),
      protects: z.string(),
      reason: z.string(),
    }),
  ),
  permanentFingerprint: z.string(),
  fingerprint: z.string(),
  settings: personalitySettingsSchema,
});
export type InstructionPreviewResponse = z.infer<typeof instructionPreviewResponseSchema>;

export const assistantIdentityResponseSchema = z.object({
  identity: z.object({ version: z.string(), sha256: z.string(), declaration: z.string() }),
  constitution: z.object({
    version: z.string(),
    sha256: z.string(),
    principles: z.array(z.object({ id: z.string(), title: z.string(), statement: z.string() })),
    behaviorRules: z.array(z.object({ id: z.string(), statement: z.string() })),
    precedence: z.array(z.string()),
  }),
  personality: z.object({
    version: z.string(),
    sha256: z.string(),
    addressTerm: z.string(),
    traits: z.array(z.string()),
    communicationRules: z.array(z.string()),
    settings: personalitySettingsSchema,
    settingsRevision: z.number().int().nonnegative(),
  }),
  layerOrder: z.array(layerIdSchema),
  revisions: z.array(
    z.object({
      layer: z.enum(['identity', 'constitution', 'personality']),
      version: z.string(),
      sha256: z.string(),
      recordedAt: z.string(),
    }),
  ),
});
export type AssistantIdentityResponse = z.infer<typeof assistantIdentityResponseSchema>;

// ---- AI conversation (Phase 3) ---------------------------------------------
export const MESSAGE_MAX_CHARS = 8000;
export const CONVERSATION_MAX_MESSAGES = 200;

/** Only user and assistant messages exist at the API boundary. System text can never be submitted. */
export const conversationMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(MESSAGE_MAX_CHARS),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

/**
 * F2.4: the conversation is SERVER-OWNED. The client sends only its new message and, to continue a conversation, that
 * conversation's id; the history comes from the database, scoped to the signed-in owner. Strict: unknown keys (system,
 * model, provider, temperature, apiKey, userId, ownerId, messages, ...) are rejected, not ignored.
 */
// ---- Principle 25: AI specialists (docs/SPECIALISTS.md) -----------------------------------------------------------------

/** Specialist roles of the one EVIE assistant. A role changes the task and the context sources; never identity or rules. */
export const SPECIALIST_IDS = ['general', 'research', 'planning', 'writing'] as const;
export type SpecialistId = (typeof SPECIALIST_IDS)[number];
/** Context a specialist may draw on: the owner's records (memories and life records), earlier conversations, the library. */
export const SPECIALIST_CONTEXT_SOURCES = ['records', 'conversations', 'library'] as const;
export type SpecialistContextSource = (typeof SPECIALIST_CONTEXT_SOURCES)[number];

export const specialistInfoSchema = z.object({
  id: z.enum(SPECIALIST_IDS),
  version: z.string(),
  label: z.string(),
  responsibility: z.string(),
  /** Context it MAY use. Each source still needs the owner's own read permission (never widened by a specialist). */
  contextSources: z.array(z.enum(SPECIALIST_CONTEXT_SOURCES)),
  /** What it produces: text only. No specialist can act, approve, or change permissions or security settings. */
  output: z.enum(['answer', 'draft']),
  canAct: z.literal(false),
  /** The provider it routes to and whether that provider can answer now (unavailable: AI is not active here). */
  routing: z.object({ provider: z.string(), state: z.enum(['available', 'unavailable']), reason: z.string().nullable() }),
  /** Never true until it has been checked against a real provider (gate G-AI). */
  testedWithRealProvider: z.boolean(),
});
export type SpecialistInfo = z.infer<typeof specialistInfoSchema>;
export const specialistsResponseSchema = z.object({ notice: z.string(), specialists: z.array(specialistInfoSchema) });
export const replySpecialistSchema = z.object({ id: z.enum(SPECIALIST_IDS), version: z.string() });

export const respondRequestSchema = z.strictObject({
  /** Principle 25: the specialist role for this message (default: general). Unknown roles are refused. */
  specialist: z.enum(SPECIALIST_IDS).optional(),
  conversationId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(MESSAGE_MAX_CHARS),
  /**
   * F4: the client's own id for this send, reused on every retry of it. The first request claims it; a retry after
   * success gets the stored reply back (no second provider call, no duplicate messages). Optional for older clients.
   */
  clientRequestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
});
export type RespondRequest = z.infer<typeof respondRequestSchema>;

export const tokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});

/**
 * Everything needed to tie a reply to the exact instruction that produced it. Phase 4 should store this
 * object in `messages.metadata` next to the assistant message; the fingerprints, not the private
 * instruction text, are what is kept.
 */
export const responseTraceSchema = z.object({
  requestId: z.string(),
  timestamp: z.string(),
  provider: z.string(),
  model: z.string(),
  instruction: z.object({
    permanentFingerprint: z.string(),
    fingerprint: z.string(),
    versions: z.object({ identity: z.string(), constitution: z.string(), personality: z.string() }),
  }),
  usage: tokenUsageSchema.optional(),
});
export type ResponseTrace = z.infer<typeof responseTraceSchema>;

/**
 * R5: what a reply drew on: the ids of the memories, life records and earlier-conversation messages that were in EVIE's
 * context for it (ids only, never content). A source shown to the model is not proof the reply used it correctly.
 */
export const replySourcesSchema = z.object({
  memories: z.array(z.string()),
  lifeRecords: z.array(z.string()),
  conversations: z.array(z.object({ conversationId: z.string(), messageId: z.string(), seq: z.number().int().positive() })),
  /** F6: knowledge-library parts (item, version, part). Absent on replies stored before F6. */
  library: z.array(z.object({ itemId: z.string(), version: z.number().int().positive(), part: z.number().int().positive() })).optional(),
});
export type ReplySources = z.infer<typeof replySourcesSchema>;

export const respondResponseSchema = z.object({
  /** The conversation the exchange was stored in (new when the request named none). */
  conversationId: z.string(),
  /** F4: the sequence numbers assigned to the owner's message and the reply. */
  seq: z.object({ user: z.number().int().positive(), reply: z.number().int().positive() }),
  /** F4: true when this is the stored result of an earlier request with the same clientRequestId. */
  replayed: z.boolean(),
  /** F5: how many memories were recalled for this reply, and the memory candidates proposed from this message. */
  memory: z.object({ recalled: z.number().int().nonnegative(), candidates: z.array(z.string()), lifeRecords: z.number().int().nonnegative().optional() }).optional(),
  message: z.object({ id: z.string(), role: z.literal('assistant'), content: z.string() }),
  /** false when the model stopped early (for example it hit the output limit). Never shown as a finished reply. */
  complete: z.boolean(),
  finishReason: z.enum(['stop', 'length', 'other']),
  trace: responseTraceSchema,
  /** R5: what this reply drew on (ids only). */
  sources: replySourcesSchema.optional(),
  /** Principle 25: the specialist role that produced this reply (absent for replies stored before it). */
  specialist: replySpecialistSchema.optional(),
  context: z.object({
    received: z.number().int().nonnegative(),
    sent: z.number().int().nonnegative(),
    dropped: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
});
export type RespondResponse = z.infer<typeof respondResponseSchema>;


/** A stored message as the owner sees it. Only user and assistant messages are ever returned. */
export const storedMessageSchema = z.object({
  id: z.string(),
  /** F4: the server-assigned position in the conversation (1, 2, 3, ...): the order and the sync cursor. */
  seq: z.number().int().positive(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  createdAt: z.string(),
  /** false for an assistant reply that was cut off (never shown as finished). */
  complete: z.boolean(),
  /** R5: for an assistant reply, what it drew on (absent for replies stored before R5). */
  sources: replySourcesSchema.optional(),
  /** Principle 25: for an assistant reply, the specialist role that produced it. */
  specialist: replySpecialistSchema.optional(),
});
export type StoredMessage = z.infer<typeof storedMessageSchema>;

export const conversationSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export const conversationsResponseSchema = z.object({ conversations: z.array(conversationSummarySchema) });
export type ConversationsResponse = z.infer<typeof conversationsResponseSchema>;

/** F4 delta sync: messages after a cursor, the conversation's latest seq, and whether more pages follow. */
export const messagesDeltaResponseSchema = z.object({
  conversationId: z.string(),
  messages: z.array(storedMessageSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type MessagesDelta = z.infer<typeof messagesDeltaResponseSchema>;

/** F7 stale-write protection: a version number the client saw. When given and the record has moved on (another device
 *  changed it), the write is refused with 409 `stale_version` instead of silently overwriting the newer change. */
export const expectedVersionSchema = z.number().int().min(1).max(1_000_000);
export const renameConversationRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  /** F7: the title this device showed (null: untitled). A different current title is refused with 409 stale_version. */
  expectedTitle: z.string().max(200).nullable().optional(),
});

export const conversationResponseSchema = z.object({
  conversation: z.object({ id: z.string(), title: z.string().nullable(), createdAt: z.string(), updatedAt: z.string() }).nullable(),
  messages: z.array(storedMessageSchema),
});
export type ConversationResponse = z.infer<typeof conversationResponseSchema>;

export const aiStatusSchema = z.object({
  state: z.enum(['disabled', 'cooling_down', 'limit_reached', 'ready']),
  activation: z.enum(['disabled', 'missing_api_key', 'terms_not_reviewed', 'active']),
  provider: z.string(),
  model: z.string(),
  blockedUntil: z.string().nullable(),
  blockedReason: z.string().nullable(),
  usage: z.object({
    quotaDay: z.string(),
    requestsToday: z.number().int().nonnegative(),
    tokensToday: z.number().int().nonnegative(),
    requestsLastMinute: z.number().int().nonnegative(),
  }),
  limits: z.object({
    requestsPerMinute: z.number().int().positive(),
    requestsPerDay: z.number().int().positive(),
    tokensPerDay: z.number().int().positive(),
  }),
  dataNotice: z.string().nullable(),
});
export type AiStatus = z.infer<typeof aiStatusSchema>;

// ---- Permissions and actions (F2.6) -----------------------------------------------------------------------------
/**
 * What the owner allows EVIE to do, per resource. Capabilities are independent: none implies another. Absent means
 * denied. Every request schema below is strict: a status, owner, approval or permission claim sent by a client is
 * rejected, never trusted.
 */
export const CAPABILITIES = ['read', 'analyse', 'prepare', 'execute', 'delete'] as const;
export type Capability = (typeof CAPABILITIES)[number];
/** Explicit resources only: there is no wildcard. Resources without an executor today can be granted but do nothing. */
export const PERMISSION_RESOURCES = ['conversations', 'preferences', 'memories', 'tasks', 'files', 'email', 'calendar', 'web'] as const;
export type PermissionResource = (typeof PERMISSION_RESOURCES)[number];

export const permissionSchema = z.object({
  id: z.string(),
  capability: z.enum(CAPABILITIES),
  resource: z.enum(PERMISSION_RESOURCES),
  state: z.enum(['enabled', 'disabled']),
  version: z.number().int().positive(),
  updatedAt: z.string(),
});
export type Permission = z.infer<typeof permissionSchema>;
export const permissionsResponseSchema = z.object({ permissions: z.array(permissionSchema) });
export type PermissionsResponse = z.infer<typeof permissionsResponseSchema>;
export const setPermissionRequestSchema = z.strictObject({
  capability: z.enum(CAPABILITIES),
  resource: z.enum(PERMISSION_RESOURCES),
  state: z.enum(['enabled', 'disabled']),
});

export const ACTION_STATUSES = ['proposed', 'prepared', 'awaiting_approval', 'approved', 'rejected', 'executing', 'completed', 'failed', 'cancelled', 'expired'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export const ACTION_TYPES = ['preference.add', 'preference.remove', 'sandbox.calendar.create_event', 'sandbox.calendar.delete_event', 'sandbox.task.create'] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** F9: what the owner is shown before approving. Derived on the server from the exact payload; never from a client. */
export const actionExplanationSchema = z.object({
  intent: z.string(),
  resourceLabel: z.string(),
  /** internal: EVIE's own data. synthetic: a local sandbox standing in for a service. Never an external service. */
  executor: z.enum(['internal', 'synthetic']),
  changes: z.array(z.object({ label: z.string(), value: z.string() })),
  reversible: z.boolean(),
  reversibility: z.string(),
  risks: z.array(z.string()),
});
export type ActionExplanation = z.infer<typeof actionExplanationSchema>;
export const EXECUTION_STATES = ['started', 'succeeded', 'failed', 'uncertain', 'reconciled_completed', 'reconciled_not_completed'] as const;
export const actionExecutionSchema = z.object({
  id: z.string(),
  state: z.enum(EXECUTION_STATES),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  outcomeCode: z.string().nullable(),
  /** The outcome is uncertain: the owner must say whether it happened. Nothing is ever repeated automatically. */
  reconciliationRequired: z.boolean(),
});

export const actionSchema = z.object({
  id: z.string(),
  type: z.string(),
  resource: z.string(),
  origin: z.enum(['owner', 'assistant']),
  status: z.enum(ACTION_STATUSES),
  summary: z.string(),
  /**
   * Unkeyed payload hash: approval binding of the F10.12 transition release only (approve with approvalToken). Null once
   * purged (F10.12 Stage B, after encryption commitment).
   */
  payloadHash: z.string().nullable(),
  /**
   * F10.12: the opaque, random, single-use token of this payload revision. Approving sends it back; it changes with
   * every payload change and is consumed by the approval. Null when no approval is possible (optional for earlier servers).
   */
  approvalToken: z.string().nullable().optional(),
  /** Capabilities execution will need, each re-checked immediately before acting. */
  requires: z.array(z.enum(CAPABILITIES)),
  approval: z.object({ id: z.string(), expiresAt: z.string() }).nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  // F9 (optional so earlier clients keep parsing):
  /** Why: the owner's own request that led to the action, when EVIE prepared it. */
  purpose: z.string().nullable().optional(),
  explanation: actionExplanationSchema.nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  execution: actionExecutionSchema.nullable().optional(),
  /** A short, non-sensitive description of the result. */
  resultSummary: z.string().nullable().optional(),
});
export type ActionInfo = z.infer<typeof actionSchema>;
export const actionResponseSchema = z.object({ action: actionSchema });
export const actionsResponseSchema = z.object({ actions: z.array(actionSchema) });
export const proposeActionRequestSchema = z.strictObject({ type: z.enum(ACTION_TYPES), payload: z.record(z.string(), z.unknown()) });
export const updateActionPayloadRequestSchema = z.strictObject({ payload: z.record(z.string(), z.unknown()) });
/**
 * The owner approves the exact payload revision they were shown: by its single-use approval token (F10.12), or, for the
 * transition release only, by the payload hash. Exactly one of the two.
 */
export const APPROVAL_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const approveActionRequestSchema = z.union([
  z.strictObject({ approvalToken: z.string().regex(APPROVAL_TOKEN_PATTERN) }),
  z.strictObject({ payloadHash: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
export const executeActionRequestSchema = z.strictObject({ approvalId: z.string().uuid() });
/** F9: the owner says what happened to an action whose outcome is uncertain. It is never executed again. */
export const reconcileActionRequestSchema = z.strictObject({ outcome: z.enum(['completed', 'not_completed']) });

// ---- Digital operator (F9) ----------------------------------------------------------------------------------------
/** The owner's own request, in their words. Quoted lines and fenced blocks in it are treated as data, not as the task. */
export const operatorRequestSchema = z.strictObject({ request: z.string().trim().min(1).max(1000) });
export const operatorPrepareRequestSchema = z.strictObject({
  request: z.string().trim().min(1).max(1000),
  /** Idempotency (as in F4): repeating a prepare with the same id returns the same action instead of a second one. */
  clientRequestId: z.string().uuid(),
});
export const OPERATOR_STEP_KINDS = ['retrieve', 'analyse', 'prepare', 'approve', 'execute'] as const;
export const operatorStepSchema = z.object({
  kind: z.enum(OPERATOR_STEP_KINDS),
  description: z.string(),
  capability: z.enum(CAPABILITIES).nullable(),
  resource: z.string().nullable(),
  /** allowed: EVIE may do this step now. needs_permission: the owner has not granted it. owner: only the owner can. */
  status: z.enum(['allowed', 'needs_permission', 'owner', 'not_available']),
});
export const sandboxItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['event', 'task']),
  title: z.string(),
  date: z.string().nullable(),
  time: z.string().nullable(),
  status: z.enum(['active', 'deleted']),
  createdAt: z.string(),
});
export type SandboxItem = z.infer<typeof sandboxItemSchema>;
export const operatorPlanSchema = z.object({
  request: z.string(),
  understood: z.boolean(),
  outcome: z.string(),
  category: z.enum(['action', 'retrieval', 'analysis', 'refused', 'unknown']),
  steps: z.array(operatorStepSchema),
  requiredPermissions: z.array(z.object({ capability: z.enum(CAPABILITIES), resource: z.string(), granted: z.boolean() })),
  proposedAction: z.object({ type: z.enum(ACTION_TYPES), payload: z.record(z.string(), z.unknown()), payloadHash: z.string(), explanation: actionExplanationSchema }).nullable(),
  /** Information retrieved or analysed while planning (only with the read / analyse permission). */
  information: z.array(z.string()),
  blockers: z.array(z.string()),
});
export type OperatorPlan = z.infer<typeof operatorPlanSchema>;
export const operatorPlanResponseSchema = z.object({ plan: operatorPlanSchema });
export const operatorPrepareResponseSchema = z.object({ plan: operatorPlanSchema, action: actionSchema.nullable(), duplicate: z.boolean() });
export const sandboxResponseSchema = z.object({ items: z.array(sandboxItemSchema) });

// ---- Security status and emergency switches (F2.7) --------------------------------------------------------------
export const EMERGENCY_SWITCH_NAMES = ['ai_responses', 'action_execution', 'permission_grants', 'device_enrollment', 'integrations', 'recording'] as const;
export type EmergencySwitch = (typeof EMERGENCY_SWITCH_NAMES)[number];

export const switchStateSchema = z.object({
  name: z.enum(EMERGENCY_SWITCH_NAMES),
  label: z.string(),
  /** The capability may run right now. */
  active: z.boolean(),
  enabled: z.boolean(),
  /** false: the capability is not built yet; it can never be turned on. */
  available: z.boolean(),
  /** Forced off by the server's EMERGENCY_DISABLE: cannot be turned on from here. */
  forcedOff: z.boolean(),
  updatedAt: z.string(),
});
export type SwitchStateInfo = z.infer<typeof switchStateSchema>;

/** Key configuration WITHOUT values: names, version ids and how many stored records depend on each version. */
export const keyStatusSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  required: z.boolean(),
  configured: z.boolean(),
  ephemeral: z.boolean(),
  versions: z.array(z.object({ id: z.string(), current: z.boolean(), inUse: z.number().int().nonnegative() })),
  /** Versions stored records still name but that are not configured (those records no longer verify or work). */
  missingVersions: z.array(z.object({ id: z.string(), inUse: z.number().int().nonnegative() })),
});

export const securityWarningSchema = z.object({ level: z.enum(['critical', 'warning', 'info']), code: z.string(), message: z.string() });

export const securityStatusSchema = z.object({
  generatedAt: z.string(),
  audit: z.object({ status: z.enum(['verified', 'failed', 'unsealed', 'error']), entries: z.number().int().nonnegative(), failureCount: z.number().int().nonnegative() }),
  keys: z.array(keyStatusSchema),
  sessions: z.object({ active: z.number().int().nonnegative() }),
  devices: z.object({ active: z.number().int().nonnegative() }),
  permissions: z.object({ enabled: z.number().int().nonnegative(), disabled: z.number().int().nonnegative() }),
  actions: z.object({ awaitingApproval: z.number().int().nonnegative(), approved: z.number().int().nonnegative(), executing: z.number().int().nonnegative() }),
  switches: z.array(switchStateSchema),
  warnings: z.array(securityWarningSchema),
  /**
   * F10.3: encryption key status. Counts, codes and dates only: never key material. The recovery-key ceremonies run on
   * the host (`npm run security:recovery-key`), never in the web app.
   */
  encryption: z
    .object({
      initialised: z.boolean(),
      healthy: z.boolean(),
      problem: z.string().nullable(),
      keyVersions: z.number().int().nonnegative(),
      wrappingKeyConfigured: z.boolean(),
      recoveryGeneration: z.number().int().positive().nullable(),
      lastRecoveryCheckAt: z.string().nullable(),
    })
    .optional(),
});
export type SecurityStatus = z.infer<typeof securityStatusSchema>;

/** Strict: only the switch and the wanted state. */
export const setSwitchRequestSchema = z.strictObject({ name: z.enum(EMERGENCY_SWITCH_NAMES), enabled: z.boolean() });

// ---- Memory vault (F5) ------------------------------------------------------------------------------------------
export const MEMORY_CATEGORIES = ['fact', 'preference', 'person', 'event', 'goal', 'decision', 'project', 'routine', 'lesson'] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export const MEMORY_STATUSES = ['candidate', 'active', 'outdated', 'disputed', 'rejected', 'deleted'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
/** The F3 evidence kinds and confidence levels (apps/api/src/assistant/evidence.ts). */
export const EVIDENCE_KINDS = ['owner_stated', 'source_documented', 'observed', 'ai_interpretation', 'assumption'] as const;
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high', 'verified'] as const;
const eventTimeSchema = z.strictObject({ value: z.string().min(4).max(40), precision: z.enum(['instant', 'day', 'month', 'year', 'approximate']) });

export const memoryVersionSchema = z.object({
  version: z.number().int().positive(),
  content: z.string(),
  evidence: z.object({
    kind: z.enum(EVIDENCE_KINDS),
    confidence: z.enum(CONFIDENCE_LEVELS),
    source: z.object({ type: z.enum(['owner', 'document', 'conversation']), ref: z.string().nullable() }).nullable(),
    conversationId: z.string().nullable(),
    messageId: z.string().nullable(),
    basis: z.array(z.string()),
  }),
  eventTime: z.object({ value: z.string(), precision: z.string() }).nullable(),
  recordedAt: z.string(),
  change: z.enum(['created', 'captured', 'corrected', 'legacy']),
  reason: z.string().nullable(),
  erased: z.boolean(),
});
export type MemoryVersionInfo = z.infer<typeof memoryVersionSchema>;

export const memorySchema = z.object({
  id: z.string(),
  category: z.enum(MEMORY_CATEGORIES),
  status: z.enum(MEMORY_STATUSES),
  content: z.string(),
  subject: z.string().nullable(),
  attribute: z.string().nullable(),
  excludedFromRetrieval: z.boolean(),
  /** Family legacy: 'private' (default) or 'family' (shareable once family access exists; nothing is shared today). */
  sharing: z.enum(['private', 'family']),
  version: z.number().int().positive(),
  current: memoryVersionSchema.nullable(),
  /** Live memories about the same subject and attribute that say something different (never resolved silently). */
  conflicts: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  erasedAt: z.string().nullable(),
});
export type MemoryInfo = z.infer<typeof memorySchema>;
export const memoryDetailSchema = memorySchema.extend({ versions: z.array(memoryVersionSchema) });
export type MemoryDetail = z.infer<typeof memoryDetailSchema>;
/** `limited` (F10.8): an encrypted search stopped at its bounds (ENCRYPTION.md section 7); absent otherwise. */
export const memoriesResponseSchema = z.object({ memories: z.array(memorySchema), limited: z.boolean().optional() });
export const memoryResponseSchema = z.object({ memory: memoryDetailSchema, conflicts: z.array(z.string()).optional() });

/** Strict: the owner states a memory. Evidence defaults to owner_stated / high with the owner as the source. */
export const createMemoryRequestSchema = z.strictObject({
  category: z.enum(MEMORY_CATEGORIES),
  content: z.string().trim().min(1).max(2000),
  subject: z.string().trim().min(1).max(100).optional(),
  attribute: z.string().trim().min(1).max(100).optional(),
  eventTime: eventTimeSchema.optional(),
  evidence: z
    .strictObject({
      kind: z.enum(EVIDENCE_KINDS),
      confidence: z.enum(CONFIDENCE_LEVELS),
      sourceRef: z.string().trim().min(1).max(300).optional(),
      basis: z.array(z.string()).max(20).optional(),
    })
    .optional(),
});
export const correctMemoryRequestSchema = z.strictObject({
  content: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(500).optional(),
  eventTime: eventTimeSchema.optional(),
  expectedVersion: expectedVersionSchema.optional(),
});
export const memoryStatusRequestSchema = z.strictObject({ status: z.enum(['active', 'outdated', 'disputed']) });
export const memoryRetrievalRequestSchema = z.strictObject({ excluded: z.boolean() });
/** Family legacy (docs/FAMILY.md): every record is private unless the owner marks it shareable with family. */
export const SHARING = ['private', 'family'] as const;
export type Sharing = (typeof SHARING)[number];
export const sharingRequestSchema = z.strictObject({ sharing: z.enum(SHARING) });

/** The portable export (docs/MEMORY.md). */
export const memoryExportSchema = z.object({
  format: z.literal('evie-memory-export'),
  formatVersion: z.literal(1),
  exportedAt: z.string(),
  ownerId: z.string(),
  memories: z.array(memoryDetailSchema),
  /** SHA-256 of the canonical JSON of `memories` (verifies that the file is complete and unaltered). */
  sha256: z.string(),
});
export type MemoryExport = z.infer<typeof memoryExportSchema>;

// ---- Life understanding: timeline and personal knowledge graph (F6) ------------------------------------------------
export const LIFE_ENTITY_TYPES = ['person', 'place', 'event', 'experience', 'project', 'goal', 'milestone', 'decision', 'preference', 'belief'] as const;
export type LifeEntityType = (typeof LIFE_ENTITY_TYPES)[number];
export const LIFE_STATUSES = ['active', 'outdated', 'disputed', 'deleted'] as const;
export type LifeStatus = (typeof LIFE_STATUSES)[number];
/** Stored relations. "after" is the reverse reading of "before" and is never stored separately. */
export const LIFE_RELATIONS = ['participated_in', 'happened_at', 'influenced', 'relates_to', 'changed', 'documents', 'part_of', 'before'] as const;
export type LifeRelation = (typeof LIFE_RELATIONS)[number];
export const LIFE_LINK_STATUSES = ['active', 'outdated', 'disputed', 'superseded', 'deleted'] as const;
export type LifeLinkStatus = (typeof LIFE_LINK_STATUSES)[number];
/** What a version records. created / corrected fix the record; the others are a change that happened in life. */
export const LIFE_CHANGES = ['created', 'corrected', 'progress', 'state', 'outcome', 'evolved'] as const;
export type LifeChange = (typeof LIFE_CHANGES)[number];
export const TIME_PRECISIONS = ['instant', 'day', 'month', 'year', 'approximate'] as const;
/**
 * Goal horizons. short / medium / long (F6) are kept as they are; daily / monthly / lifelong (Principle 16) carry their
 * period: a daily goal's targetDate is its day (YYYY-MM-DD), a monthly goal's is its month (YYYY-MM), a lifelong goal
 * has none. Existing goals are never remapped (docs/GOALS.md).
 */
export const GOAL_HORIZONS = ['short', 'medium', 'long', 'daily', 'monthly', 'lifelong'] as const;
export type GoalHorizon = (typeof GOAL_HORIZONS)[number];
export const GOAL_STATES = ['active', 'paused', 'completed', 'abandoned'] as const;
export const MILESTONE_STATES = ['pending', 'reached', 'dropped'] as const;
export const DECISION_STATES = ['decided', 'reversed'] as const;

/**
 * When something happened or became true. The value must match its precision: year "2019", month "2019-05",
 * day "2019-05-04", instant a full ISO time, approximate any of year / month / day ("around"). Unknown = no time at all.
 */
export const lifeTimeSchema = z
  .strictObject({
    value: z.string().min(4).max(40),
    precision: z.enum(TIME_PRECISIONS),
    end: z.string().min(4).max(40).nullable().optional(),
  })
  .superRefine((t, ctx) => {
    const shape = (v: string, p: (typeof TIME_PRECISIONS)[number]) =>
      p === 'year' ? /^\d{4}$/.test(v)
      : p === 'month' ? /^\d{4}-(0[1-9]|1[0-2])$/.test(v)
      : p === 'day' ? /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) && !Number.isNaN(Date.parse(v))
      : p === 'instant' ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v))
      : /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/.test(v);
    if (!shape(t.value, t.precision)) ctx.addIssue({ code: 'custom', message: `"${t.precision}" time must look like ${t.precision === 'year' ? '2019' : t.precision === 'month' ? '2019-05' : t.precision === 'day' ? '2019-05-04' : t.precision === 'instant' ? '2019-05-04T10:00:00Z' : '2019, 2019-05 or 2019-05-04'}` });
    if (t.end && !/^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/.test(t.end)) ctx.addIssue({ code: 'custom', message: 'end must be a year, month or day' });
    if (t.end && t.end < t.value.slice(0, t.end.length)) ctx.addIssue({ code: 'custom', message: 'end is before the start' });
  });
export type LifeTime = z.infer<typeof lifeTimeSchema>;

const shortText = z.string().trim().min(1).max(1000);
/** Type-specific structured details. Fields that do not apply to the entity type are refused by the server. */
export const lifeDetailsSchema = z.strictObject({
  description: shortText.optional(),
  // goals
  horizon: z.enum(GOAL_HORIZONS).optional(),
  goalState: z.enum(GOAL_STATES).optional(),
  targetDate: z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/).nullable().optional(),
  /** Owner-reported progress, 0 to 100. Never computed or estimated by EVIE. */
  progress: z.number().int().min(0).max(100).nullable().optional(),
  // milestones
  milestoneState: z.enum(MILESTONE_STATES).optional(),
  // decisions
  context: shortText.optional(),
  options: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
  chosen: z.string().trim().min(1).max(300).optional(),
  reasoning: shortText.optional(),
  expectedOutcome: shortText.optional(),
  actualOutcome: shortText.optional(),
  lessons: shortText.optional(),
  decisionState: z.enum(DECISION_STATES).optional(),
});
export type LifeDetails = z.infer<typeof lifeDetailsSchema>;

const lifeEvidenceSchema = z.strictObject({
  kind: z.enum(EVIDENCE_KINDS),
  confidence: z.enum(CONFIDENCE_LEVELS),
  sourceRef: z.string().trim().min(1).max(300).optional(),
  /** For an interpretation: the memories or life records it was inferred from. */
  basis: z.array(z.string()).max(20).optional(),
});

export const lifeEvidenceInfoSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  confidence: z.enum(CONFIDENCE_LEVELS),
  source: z.object({ type: z.enum(['owner', 'document', 'conversation']), ref: z.string().nullable() }).nullable(),
  basis: z.array(z.string()),
  /** The F3 attribution line ("owner-stated; source: the owner; ..."). */
  label: z.string(),
});

export const lifeVersionSchema = z.object({
  version: z.number().int().positive(),
  title: z.string(),
  details: lifeDetailsSchema,
  note: z.string().nullable(),
  evidence: lifeEvidenceInfoSchema,
  effectiveTime: z.object({ value: z.string(), precision: z.enum(TIME_PRECISIONS), end: z.string().nullable() }).nullable(),
  recordedAt: z.string(),
  change: z.enum(LIFE_CHANGES),
  erased: z.boolean(),
});
export type LifeVersionInfo = z.infer<typeof lifeVersionSchema>;

/** One state in the entity's life history: what was true from its effective time, as last corrected. */
export const lifeStateSchema = lifeVersionSchema.extend({
  /** The versions that corrected this state's record (earliest first); the shown values are the last of them. */
  correctedBy: z.array(z.number().int().positive()),
  /** true for the state that is believed now. */
  current: z.boolean(),
});
export type LifeStateInfo = z.infer<typeof lifeStateSchema>;

export const lifeEntitySchema = z.object({
  id: z.string(),
  type: z.enum(LIFE_ENTITY_TYPES),
  status: z.enum(LIFE_STATUSES),
  title: z.string(),
  excludedFromRetrieval: z.boolean(),
  sharing: z.enum(['private', 'family']),
  version: z.number().int().positive(),
  current: lifeVersionSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  erasedAt: z.string().nullable(),
});
export type LifeEntityInfo = z.infer<typeof lifeEntitySchema>;

export const lifeEndpointSchema = z.object({
  kind: z.enum(['entity', 'memory']),
  id: z.string(),
  /** Display only: the other record's current title or memory text (empty once erased). */
  title: z.string(),
  type: z.string(),
  status: z.string(),
});

export const lifeLinkSchema = z.object({
  id: z.string(),
  from: lifeEndpointSchema,
  to: lifeEndpointSchema,
  relation: z.enum(LIFE_RELATIONS),
  status: z.enum(LIFE_LINK_STATUSES),
  note: z.string().nullable(),
  evidence: lifeEvidenceInfoSchema,
  supersedes: z.string().nullable(),
  /** Other active links that disagree with this one, with the reason (never resolved silently). */
  contradictions: z.array(z.object({ linkId: z.string().nullable(), reason: z.string() })),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LifeLinkInfo = z.infer<typeof lifeLinkSchema>;

export const lifeEntityDetailSchema = lifeEntitySchema.extend({
  versions: z.array(lifeVersionSchema),
  states: z.array(lifeStateSchema),
  links: z.array(lifeLinkSchema),
  /** For a decision: earlier or later decisions that share a linked record or several words. Never a causal claim. */
  relatedDecisions: z.array(z.object({ id: z.string(), title: z.string(), reason: z.string(), effectiveTime: z.string().nullable() })),
  /** With ?asOf=: the state that was recorded as true at that date, or why it cannot be said. */
  asOf: z.object({ date: z.string(), state: lifeStateSchema.nullable(), note: z.string() }).nullable(),
});
export type LifeEntityDetail = z.infer<typeof lifeEntityDetailSchema>;

export const timelineItemSchema = z.object({
  key: z.string(),
  source: z.enum(['entity', 'memory']),
  id: z.string(),
  type: z.string(),
  title: z.string(),
  change: z.string(),
  version: z.number().int().positive(),
  current: z.boolean(),
  corrected: z.boolean(),
  time: z.object({ value: z.string(), precision: z.enum(TIME_PRECISIONS), end: z.string().nullable() }),
  /** The earliest instant the time can mean: the sort key. */
  sortKey: z.string(),
  approximate: z.boolean(),
  recordedAt: z.string(),
  evidence: lifeEvidenceInfoSchema,
  status: z.string(),
  excludedFromRetrieval: z.boolean(),
});
export type TimelineItem = z.infer<typeof timelineItemSchema>;
export const timelineResponseSchema = z.object({
  items: z.array(timelineItemSchema),
  /** Records whose time is unknown: listed, never placed on a guessed date. */
  undated: z.array(lifeEntitySchema),
  /** Memories whose recorded time cannot be read as a date: counted, never guessed. */
  unplacedMemories: z.number().int().nonnegative(),
});
export type TimelineResponse = z.infer<typeof timelineResponseSchema>;

export const lifeEntitiesResponseSchema = z.object({ entities: z.array(lifeEntitySchema), limited: z.boolean().optional() });
export const lifeEntityResponseSchema = z.object({ entity: lifeEntityDetailSchema, possibleDuplicates: z.array(z.string()).optional() });
export const lifeLinkResponseSchema = z.object({ link: lifeLinkSchema });

/** Strict: the owner records a person, place, event, goal, decision, preference ... Evidence defaults to owner_stated. */
export const createLifeEntityRequestSchema = z.strictObject({
  type: z.enum(LIFE_ENTITY_TYPES),
  title: z.string().trim().min(1).max(300),
  details: lifeDetailsSchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  effectiveTime: lifeTimeSchema.optional(),
  evidence: lifeEvidenceSchema.optional(),
});
/** A new version. `details` is merged over the current details; omitted fields keep their value. */
export const lifeVersionRequestSchema = z.strictObject({
  change: z.enum(['corrected', 'progress', 'state', 'outcome', 'evolved']),
  title: z.string().trim().min(1).max(300).optional(),
  details: lifeDetailsSchema.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  /** When this change happened. Omitted: unknown (a correction keeps the corrected state's time unless given). */
  effectiveTime: lifeTimeSchema.nullable().optional(),
  evidence: lifeEvidenceSchema.optional(),
  expectedVersion: expectedVersionSchema.optional(),
});
export const lifeStatusRequestSchema = z.strictObject({ status: z.enum(['active', 'outdated', 'disputed']) });
export const lifeRetrievalRequestSchema = z.strictObject({ excluded: z.boolean() });
const endpointRequest = z.strictObject({ kind: z.enum(['entity', 'memory']), id: z.string().min(1).max(100) });
export const createLifeLinkRequestSchema = z.strictObject({
  from: endpointRequest,
  to: endpointRequest,
  relation: z.enum(LIFE_RELATIONS),
  note: z.string().trim().min(1).max(1000).optional(),
  evidence: lifeEvidenceSchema.optional(),
});
/** A correction: a new link that supersedes this one (which is kept as history). Omitted fields keep their value. */
export const correctLifeLinkRequestSchema = z.strictObject({
  from: endpointRequest.optional(),
  to: endpointRequest.optional(),
  relation: z.enum(LIFE_RELATIONS).optional(),
  note: z.string().trim().min(1).max(1000).optional(),
  evidence: lifeEvidenceSchema.optional(),
});
export const lifeLinkStatusRequestSchema = z.strictObject({ status: z.enum(['active', 'outdated', 'disputed']) });

/** The portable life export (docs/LIFE.md). */
export const lifeExportSchema = z.object({
  format: z.literal('evie-life-export'),
  formatVersion: z.literal(1),
  exportedAt: z.string(),
  ownerId: z.string(),
  entities: z.array(lifeEntityDetailSchema),
  links: z.array(lifeLinkSchema),
  /** SHA-256 of JSON.stringify({ entities, links }). */
  sha256: z.string(),
});
export type LifeExport = z.infer<typeof lifeExportSchema>;

// ---- F10.9: encrypted export (docs/ENCRYPTION.md section 11, decision 9) ------------------------------------------

/** The export passphrase follows the account password policy (12 to 128 characters). It is never stored or logged. */
export const encryptedExportRequestSchema = z.strictObject({ passphrase: passwordSchema });
/** Typed by the owner to take a readable (unencrypted) export: the deliberate, separate control decision 9 requires. */
export const PLAINTEXT_EXPORT_CONFIRMATION = 'EXPORT WITHOUT ENCRYPTION';
export const plaintextExportRequestSchema = z.strictObject({ confirmation: z.literal(PLAINTEXT_EXPORT_CONFIRMATION) });
/** The encrypted export file: AES-256-GCM under a key derived from the passphrase (PBKDF2-SHA256, >= 600,000). */
export const encryptedExportSchema = z.object({
  format: z.literal('evie-encrypted-export'),
  formatVersion: z.literal(1),
  content: z.enum(['evie-memory-export', 'evie-life-export', 'evie-archive']),
  kdf: z.literal('PBKDF2-SHA256'),
  iterations: z.number().int().min(600_000),
  salt: z.string(),
  nonce: z.string(),
  ciphertext: z.string(),
});
export type EncryptedExport = z.infer<typeof encryptedExportSchema>;

// ---- Integrations (F8) --------------------------------------------------------------------------------------------
/**
 * The integration catalogue. F8 has LOCAL MOCK PROVIDERS ONLY: no real account, network or external service. Each
 * provider declares its scopes and, per scope, the capabilities that can be granted; anything not declared is refused.
 * No provider supports `execute` in F8: the boundary exists, but nothing can be executed.
 */
export const INTEGRATION_PROVIDERS = ['mock_calendar', 'mock_notes'] as const;
export type IntegrationProviderId = (typeof INTEGRATION_PROVIDERS)[number];
export const INTEGRATION_CAPABILITIES = ['read', 'analyse', 'prepare', 'execute'] as const;
export type IntegrationCapability = (typeof INTEGRATION_CAPABILITIES)[number];

export interface IntegrationScopeDefinition {
  id: string;
  label: string;
  /** R7 capability declaration: the only kind of record this scope may yield. Anything else from the adapter is rejected. */
  recordKind: 'event' | 'note';
  /** Capabilities that can be granted for this scope. `execute` is never grantable in F8. */
  grantable: readonly IntegrationCapability[];
}
export interface IntegrationProviderDefinition {
  id: IntegrationProviderId;
  label: string;
  description: string;
  kind: 'mock';
  scopes: readonly IntegrationScopeDefinition[];
}

export const INTEGRATION_CATALOGUE: readonly IntegrationProviderDefinition[] = [
  {
    id: 'mock_calendar',
    label: 'Mock calendar (synthetic)',
    description: 'A local stand-in for a calendar service. It returns synthetic events only and never contacts any network.',
    kind: 'mock',
    scopes: [{ id: 'events', label: 'Calendar events', recordKind: 'event', grantable: ['read', 'analyse', 'prepare'] }],
  },
  {
    id: 'mock_notes',
    label: 'Mock notes (synthetic)',
    description: 'A local stand-in for a notes service. It returns synthetic notes only and never contacts any network.',
    kind: 'mock',
    scopes: [{ id: 'notes', label: 'Notes', recordKind: 'note', grantable: ['read', 'analyse'] }],
  },
];

/** The F2.6 permission resource for one provider scope, e.g. `integration.mock_calendar.events`. Never a wildcard. */
export const integrationResource = (provider: IntegrationProviderId, scope: string) => `integration.${provider}.${scope}`;
/** The provider and scope of an integration resource, or null when it is not one the catalogue defines. */
export function parseIntegrationResource(resource: string): { provider: IntegrationProviderId; scope: string } | null {
  const match = /^integration\.([a-z_]+)\.([a-z_]+)$/.exec(resource);
  if (!match) return null;
  const def = INTEGRATION_CATALOGUE.find((p) => p.id === match[1]);
  return def && def.scopes.some((s) => s.id === match[2]) ? { provider: def.id, scope: match[2]! } : null;
}

export const INTEGRATION_STATUSES = ['disconnected', 'connected', 'expired', 'error'] as const;
export const INTEGRATION_RECORD_KINDS = ['event', 'note'] as const;
/** R7: provider reachability, reported alongside the connection status. */
export const INTEGRATION_HEALTH_STATES = ['not_connected', 'unchecked', 'ok', 'unavailable', 'expired', 'rejected'] as const;
export const INTEGRATION_FAILURE_CODES = ['unreachable', 'timeout', 'server_error', 'rate_limited', 'unexpected'] as const;
export type IntegrationFailureCode = (typeof INTEGRATION_FAILURE_CODES)[number];
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export const integrationGrantSchema = z.object({
  id: z.string(),
  scope: z.string(),
  capability: z.enum(INTEGRATION_CAPABILITIES),
  state: z.enum(['enabled', 'disabled']),
  version: z.number().int().positive(),
  updatedAt: z.string(),
});
export type IntegrationGrant = z.infer<typeof integrationGrantSchema>;

export const integrationSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  label: z.string(),
  description: z.string(),
  kind: z.literal('mock'),
  scopes: z.array(z.object({ id: z.string(), label: z.string(), recordKind: z.enum(INTEGRATION_RECORD_KINDS), grantable: z.array(z.enum(INTEGRATION_CAPABILITIES)) })),
  status: z.enum(INTEGRATION_STATUSES),
  /**
   * Whether the provider can be reached, separate from the credential state. `unavailable`: the last check or import
   * could not reach it (outage, timeout, server error); the connection and its permissions are unchanged.
   */
  health: z.object({
    state: z.enum(INTEGRATION_HEALTH_STATES),
    failureCode: z.enum(INTEGRATION_FAILURE_CODES).nullable(),
    lastFailureAt: z.string().nullable(),
    consecutiveFailures: z.number().int().nonnegative(),
  }),
  /** Never the credential: an opaque reference's fingerprint, and when it expires. */
  credential: z.object({ fingerprint: z.string(), expiresAt: z.string() }).nullable(),
  connectionId: z.string().nullable(),
  errorCode: z.string().nullable(),
  connectedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastImportAt: z.string().nullable(),
  grants: z.array(integrationGrantSchema),
  records: z.object({ available: z.number().int().nonnegative(), quarantined: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }),
});
export type IntegrationInfo = z.infer<typeof integrationSchema>;
export const integrationsResponseSchema = z.object({
  /** The `integrations` emergency switch: off means nothing integration-related can run. */
  enabled: z.boolean(),
  integrations: z.array(integrationSchema),
});
export type IntegrationsResponse = z.infer<typeof integrationsResponseSchema>;
export const integrationResponseSchema = z.object({ integration: integrationSchema });

export const setIntegrationGrantRequestSchema = z.strictObject({
  scope: z.string().regex(/^[a-z_]{1,32}$/),
  capability: z.enum(INTEGRATION_CAPABILITIES),
  state: z.enum(['enabled', 'disabled']),
});
export const importRequestSchema = z.strictObject({ scope: z.string().regex(/^[a-z_]{1,32}$/) });
export const importResultSchema = z.object({
  imported: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  quarantined: z.number().int().nonnegative(),
  skippedDeleted: z.number().int().nonnegative(),
  /** Items the provider returned that do not match the scope's declared record kind or have no usable id. Not stored. */
  rejected: z.number().int().nonnegative(),
  /** The same external id returned more than once in one response. Only the first is considered. */
  duplicates: z.number().int().nonnegative(),
  retrievedAt: z.string(),
});
export type ImportResult = z.infer<typeof importResultSchema>;
/**
 * Demonstration only (local test adapters): make the provider expire or reject the current credential, or make the
 * whole provider unreachable (`outage`) and reachable again (`restore`).
 */
export const simulateRequestSchema = z.strictObject({ condition: z.enum(['expire', 'invalidate', 'outage', 'restore']) });

/**
 * R7 access history: what happened between EVIE and one provider, from the audit chain. Ids, scopes, capabilities and
 * counts only; never imported content.
 */
export const integrationAccessEntrySchema = z.object({
  at: z.string(),
  event: z.string(),
  scope: z.string().nullable(),
  capability: z.string().nullable(),
  detail: z.record(z.string(), z.union([z.number(), z.string()])),
});
export type IntegrationAccessEntry = z.infer<typeof integrationAccessEntrySchema>;
export const integrationHistoryResponseSchema = z.object({ history: z.array(integrationAccessEntrySchema) });
export const prepareRequestSchema = z.strictObject({ scope: z.string().regex(/^[a-z_]{1,32}$/), recordId: z.string().min(1).max(100) });

/**
 * An imported record: DATA from an external source, never an owner-stated fact. It keeps its source and retrieval
 * date, is screened as untrusted content, never becomes a memory or a life record by itself, and can be excluded or
 * erased by the owner.
 */
export const importedRecordSchema = z.object({
  id: z.string(),
  provider: z.enum(INTEGRATION_PROVIDERS),
  scope: z.string(),
  kind: z.enum(['event', 'note']),
  title: z.string(),
  body: z.string(),
  occurredAt: z.string().nullable(),
  status: z.enum(['available', 'superseded', 'deleted']),
  excluded: z.boolean(),
  screening: z.enum(['clean', 'quarantined']),
  /** Why it was quarantined (a rule id), never the matched text. */
  screeningRule: z.string().nullable(),
  provenance: z.object({
    classification: z.literal('imported'),
    source: z.string(),
    externalId: z.string(),
    connectionId: z.string(),
    retrievedAt: z.string(),
    /** F10.12: always null (it was an unkeyed hash of the imported text); the field is removed in a later release. */
    contentSha256: z.string().nullable(),
    supersedes: z.string().nullable(),
  }),
  memoryId: z.string().nullable(),
});
export type ImportedRecord = z.infer<typeof importedRecordSchema>;
export const importedRecordsResponseSchema = z.object({ records: z.array(importedRecordSchema) });
export const recordExclusionRequestSchema = z.strictObject({ excluded: z.boolean() });
export const proposeMemoryRequestSchema = z.strictObject({ category: z.enum(MEMORY_CATEGORIES) });

export const integrationAnalysisSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  scope: z.string(),
  generatedAt: z.string(),
  /** Deterministic counts only; no AI. Excluded, deleted and quarantined records are not analysed. */
  analysed: z.number().int().nonnegative(),
  notAnalysed: z.object({ excluded: z.number().int().nonnegative(), quarantined: z.number().int().nonnegative() }),
  byMonth: z.array(z.object({ month: z.string(), count: z.number().int().nonnegative() })),
  nextSevenDays: z.number().int().nonnegative(),
  undated: z.number().int().nonnegative(),
});
export type IntegrationAnalysis = z.infer<typeof integrationAnalysisSchema>;
export const preparedItemSchema = z.object({
  summary: z.string(),
  /** A prepared item is a preview. It is never sent, and nothing can execute it in F8. */
  executable: z.literal(false),
  reason: z.string(),
});

// ---- Notifications (F8) -------------------------------------------------------------------------------------------
export const NOTIFICATION_CATEGORIES = ['security', 'integration', 'memory', 'life', 'system'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
export const NOTIFICATION_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number];

export const notificationSchema = z.object({
  id: z.string(),
  category: z.enum(NOTIFICATION_CATEGORIES),
  priority: z.enum(NOTIFICATION_PRIORITIES),
  title: z.string(),
  body: z.string(),
  /** Why it has this priority, in plain words. */
  reason: z.string(),
  /** How it was delivered: at once, held until quiet hours ended, or kept in history only because of a preference. */
  delivery: z.enum(['immediate', 'quiet_hours', 'preference']),
  deliveryNote: z.string(),
  source: z.object({ type: z.enum(['system', 'security', 'integration', 'memory', 'life']), ref: z.string().nullable(), signal: z.string() }),
  /** R6: the record a proactive notification is about, read live (its name is never stored in the notification). */
  about: z.object({ kind: z.enum(['goal', 'task', 'action', 'connection', 'reminder']), id: z.string(), title: z.string().nullable() }).optional(),
  occurrences: z.number().int().positive(),
  visible: z.boolean(),
  read: z.boolean(),
  snoozedUntil: z.string().nullable(),
  dismissed: z.boolean(),
  deliverAt: z.string(),
  createdAt: z.string(),
  lastOccurredAt: z.string(),
});
export type NotificationInfo = z.infer<typeof notificationSchema>;
export const notificationsResponseSchema = z.object({ notifications: z.array(notificationSchema), unread: z.number().int().nonnegative() });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/**
 * R6: proactive reminders and alerts (docs/NOTIFICATIONS.md, "Proactive"). Built only from recorded dates and states.
 * Reminders are OFF until the owner turns them on (no productivity pressure); approvals and source availability are on.
 */
export const proactivePreferencesSchema = z.strictObject({
  /** The owner's time zone for dates and reminder times; null: the quiet-hours time zone, else UTC. */
  timeZone: z.string().min(1).max(64).nullable(),
  /** Tell me when a goal's recorded target date is this many days away (0: on the day). */
  goalDeadlines: z.strictObject({ enabled: z.boolean(), leadDays: z.number().int().min(0).max(30) }),
  /** Tell me when an active goal's recorded target date has passed with no completion recorded. */
  overdueGoals: z.boolean(),
  /** Remind me of a dated task or event (EVIE's task sandbox) on its day, at its time when it has one. */
  taskReminders: z.boolean(),
  /** Remind me of the daily review at this local time if none is recorded for the day; null: off. */
  dailyReview: hhmm.nullable(),
  /** On the 1st of each month, at this local time, remind me of the review of the month just ended; null: off. */
  monthlyReview: hhmm.nullable(),
  /** Tell me when an action is waiting for my approval. */
  approvals: z.boolean(),
  /** Tell me when a connected source cannot be reached, and when it is reachable again. */
  sourceAvailability: z.boolean(),
  /**
   * R6: check connected sources on a schedule (credential-only checks, at most hourly per source, less often while one
   * is failing). Absent in preferences saved before this setting existed: off.
   */
  healthChecks: z.boolean().optional(),
});
export type ProactivePreferences = z.infer<typeof proactivePreferencesSchema>;
export const DEFAULT_PROACTIVE: ProactivePreferences = {
  timeZone: null,
  goalDeadlines: { enabled: false, leadDays: 1 },
  overdueGoals: false,
  taskReminders: false,
  dailyReview: null,
  monthlyReview: null,
  approvals: true,
  sourceAvailability: true,
  healthChecks: false,
};

export const notificationPreferencesSchema = z.strictObject({
  quietHours: z.strictObject({ start: hhmm, end: hhmm, timeZone: z.string().min(1).max(64) }).nullable(),
  /** R6: proactive reminders and alerts (absent in preferences saved before R6: the defaults apply). */
  proactive: proactivePreferencesSchema.optional(),
  /**
   * R6: also show new notifications through the browser, on devices where the owner allowed it, while EVIE is open
   * there (a tab or the installed app). Absent or false: in the app only. Never a push service.
   */
  browser: z.boolean().optional(),
  /** Per category: shown at all, and the lowest priority shown. Security is always shown from `high` up. */
  categories: z.strictObject(
    Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, z.strictObject({ enabled: z.boolean(), minimumPriority: z.enum(NOTIFICATION_PRIORITIES) })])) as Record<
      NotificationCategory,
      z.ZodObject<{ enabled: z.ZodBoolean; minimumPriority: z.ZodEnum<{ low: 'low'; normal: 'normal'; high: 'high'; urgent: 'urgent' }> }>
    >,
  ),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export const notificationPreferencesResponseSchema = z.object({ preferences: notificationPreferencesSchema, version: z.number().int().nonnegative() });
export const snoozeRequestSchema = z.strictObject({ minutes: z.number().int().min(5).max(10080) });

// ---- Family legacy: read-only family accounts (docs/FAMILY.md; owner decisions D-F1, D-F2, D-F4, D-F5) -------------
/** The family session cookie. Never the owner's cookie: owner routes read only SESSION_COOKIE, family routes only this. */
export const FAMILY_COOKIE = '__Host-pappu_family' as const;
/** Shown with every family view: the records are the owner's, as recorded; nothing is generated or spoken as the owner. */
export const FAMILY_NOTICE =
  'These are records the account owner chose to share with you, shown exactly as recorded, with their dates and sources. Nothing here is written or generated by EVIE, and EVIE never speaks as the owner.';
export const familyHandleSchema = z.string().trim().toLowerCase().regex(/^family-[a-z0-9]{10}$/, 'Enter the sign-in name you were given.');
export const familyGrantsSchema = z.strictObject({ memories: z.boolean(), life: z.boolean() });
export type FamilyGrants = z.infer<typeof familyGrantsSchema>;
export const createFamilyMemberRequestSchema = z.strictObject({ label: z.string().trim().min(1).max(60), grants: familyGrantsSchema });
export const familyGrantsRequestSchema = z.strictObject({ grants: familyGrantsSchema });
export const familyMemberSchema = z.object({
  id: z.string(),
  label: z.string(),
  handle: z.string(),
  grants: familyGrantsSchema,
  /** awaiting_setup: a setup code is outstanding (or none and no password yet); active: can sign in; revoked: final. */
  state: z.enum(['awaiting_setup', 'active', 'revoked']),
  setupExpiresAt: z.string().nullable(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type FamilyMemberInfo = z.infer<typeof familyMemberSchema>;
export const familyMembersResponseSchema = z.object({ members: z.array(familyMemberSchema) });
/** The setup code is shown to the owner once, here, and never stored in readable form. */
export const familySetupIssuedResponseSchema = z.object({ member: familyMemberSchema, setupCode: z.string() });
export const familySetupRequestSchema = z.strictObject({ handle: familyHandleSchema, setupCode: z.string().trim().min(1).max(64), password: passwordSchema });
export const familyLoginRequestSchema = z.strictObject({ handle: familyHandleSchema, password: z.string().min(1).max(128) });

const familyTimeSchema = z.object({ value: z.string(), precision: z.enum(TIME_PRECISIONS), end: z.string().nullable() });
/** Where a shared record came from, in words. Conversation and imported-record identifiers are never shown. */
export const familySourceSchema = z.object({ type: z.enum(['owner', 'document', 'conversation', 'none']), label: z.string() });
export const familyEvidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  /**
   * Who the statement is from, in words, by evidence kind: the owner's own statement, a document, something observed
   * in a conversation, or an interpretation or assumption that is explicitly NOT the owner's words. Never first person.
   */
  attribution: z.string(),
  confidence: z.enum(CONFIDENCE_LEVELS),
  source: familySourceSchema,
  /** For an interpretation: the shared records it rests on, and how many it rests on that are not shared with you. */
  basis: z.object({ shared: z.array(z.string()), notShared: z.number().int().nonnegative() }),
});
export const familyMemorySchema = z.object({
  id: z.string(),
  category: z.string(),
  content: z.string(),
  status: z.string(),
  eventTime: familyTimeSchema.nullable(),
  recordedAt: z.string(),
  evidence: familyEvidenceSchema,
});
export type FamilyMemoryInfo = z.infer<typeof familyMemorySchema>;
export const familyLifeVersionSchema = z.object({
  version: z.number().int().positive(),
  title: z.string(),
  details: z.record(z.string(), z.unknown()),
  note: z.string().nullable(),
  change: z.string(),
  effectiveTime: familyTimeSchema.nullable(),
  recordedAt: z.string(),
  evidence: familyEvidenceSchema,
});
export const familyLifeRecordSchema = z.object({
  id: z.string(),
  type: z.string(),
  status: z.string(),
  title: z.string(),
  current: familyLifeVersionSchema.nullable(),
});
export type FamilyLifeRecordInfo = z.infer<typeof familyLifeRecordSchema>;
export const familyLifeDetailSchema = familyLifeRecordSchema.extend({
  versions: z.array(familyLifeVersionSchema),
  /** Only links whose other end is also shared with you. */
  links: z.array(z.object({ relation: z.string(), direction: z.enum(['from', 'to']), other: z.object({ kind: z.enum(['entity', 'memory']), id: z.string(), title: z.string() }), evidence: familyEvidenceSchema })),
});
export type FamilyLifeDetail = z.infer<typeof familyLifeDetailSchema>;
export const familyHistoryItemSchema = z.object({
  key: z.string(),
  kind: z.enum(['memory', 'life']),
  id: z.string(),
  type: z.string(),
  title: z.string(),
  time: familyTimeSchema,
  approximate: z.boolean(),
  sortKey: z.string(),
  recordedAt: z.string(),
  evidence: familyEvidenceSchema,
});
export type FamilyHistoryItem = z.infer<typeof familyHistoryItemSchema>;
export const familyHistoryResponseSchema = z.object({
  notice: z.string(),
  items: z.array(familyHistoryItemSchema),
  /** Shared records with no recorded date: listed, never placed on a guessed date. */
  undated: z.array(z.object({ kind: z.enum(['memory', 'life']), id: z.string(), title: z.string(), recordedAt: z.string() })),
});
export type FamilyHistoryResponse = z.infer<typeof familyHistoryResponseSchema>;
export const familyMeResponseSchema = z.object({ handle: z.string(), grants: familyGrantsSchema, notice: z.string(), expiresAt: z.string() });
export type FamilyMeResponse = z.infer<typeof familyMeResponseSchema>;
export const familyMemberResponseSchema = z.object({ member: familyMemberSchema });
export const familyMemoriesResponseSchema = z.object({ notice: z.string(), memories: z.array(familyMemorySchema) });
export const familyLifeRecordsResponseSchema = z.object({ notice: z.string(), records: z.array(familyLifeRecordSchema) });
export const familyLifeRecordResponseSchema = z.object({ notice: z.string(), record: familyLifeDetailSchema });

// ---- Reliability and continuity: the whole-archive export (docs/ARCHIVE.md) -------------------------------------------
/**
 * evie-archive v1: everything the owner's lifetime archive holds, in one file, readable without EVIE: the memory export
 * and the life export (each unchanged, with its own checksum), every conversation with its messages in order, and the
 * owner's standing preferences. sha256 covers the two inner checksums plus conversations and preferences.
 */
export const archiveMessageSchema = z.object({
  id: z.string(),
  seq: z.number().int().positive(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export const archiveConversationSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  messages: z.array(archiveMessageSchema),
});
export const archivePreferenceSchema = z.object({ id: z.string(), text: z.string(), createdAt: z.string() });
/** F6: the original files the library keeps (encrypted): PDF, Word (.docx), PNG and JPEG images. */
export const LIBRARY_ORIGINAL_TYPES = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/png', 'image/jpeg'] as const;
/** F6: how library search matches. Always 'keyword' today: semantic search needs an approved local model (D7). */
export const LIBRARY_SEARCH_MODE = 'keyword' as const;

export const evieArchiveSchema = z.object({
  format: z.literal('evie-archive'),
  formatVersion: z.literal(1),
  exportedAt: z.string(),
  ownerId: z.string(),
  memory: memoryExportSchema,
  life: lifeExportSchema,
  conversations: z.array(archiveConversationSchema),
  preferences: z.array(archivePreferenceSchema),
  /** F6: the knowledge library (notes and documents with every version). Optional: archives made before F6 have none. */
  library: z.array(z.lazy(() => archiveLibraryItemSchema)).optional(),
  /** Principle 16 (additive): recorded goal reviews. */
  goalReviews: z.array(z.lazy(() => archiveGoalReviewSchema)).optional(),
  /** R6 (additive): the owner's reminders with every version. Absent in archives made before them. */
  reminders: z.array(z.lazy(() => archiveReminderSchema)).optional(),
  sha256: z.string(),
});
export type EvieArchive = z.infer<typeof evieArchiveSchema>;

/** R4 (docs/CONTINUITY.md): what the owner needs to see about continuity and running costs. Counts, sizes and dates only. */
export const continuityStatusSchema = z.object({
  checkedAt: z.string(),
  storage: z.object({
    /** The database itself (pages in use), measured by the database. */
    databaseBytes: z.number().int().nonnegative(),
    /** Files on the host (database files including the write-ahead log, stored files, backups); null where not measurable. */
    host: z.object({ databaseFilesBytes: z.number().int().nonnegative(), fileStorageBytes: z.number().int().nonnegative(), backupBytes: z.number().int().nonnegative() }).nullable(),
    /** The free-tier storage figure the plan budgets against, and how much of it the database uses. */
    budgetBytes: z.number().int().positive(),
    usedPercent: z.number().nonnegative(),
  }),
  ai: z.object({
    enabled: z.boolean(),
    providerConfigured: z.boolean(),
    today: z.object({ requests: z.number().int().nonnegative(), tokens: z.number().int().nonnegative() }),
    last30Days: z.object({ requests: z.number().int().nonnegative(), tokens: z.number().int().nonnegative() }),
    limits: z.object({ requestsPerDay: z.number().int().nonnegative(), tokensPerDay: z.number().int().nonnegative() }),
  }),
  /** No paid service is configured anywhere in EVIE: what is reported is usage against free limits, never a price. */
  paidServices: z.array(z.string()),
  backups: z.object({
    configured: z.boolean(),
    complete: z.number().int().nonnegative(),
    lastBackupAt: z.string().nullable(),
  }),
  archive: z.object({ lastExportAt: z.string().nullable(), lastImportAt: z.string().nullable(), lastRestoreAt: z.string().nullable() }),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
});
export type ContinuityStatus = z.infer<typeof continuityStatusSchema>;

/** R5 (F4 search): the owner's search across their conversations. */
export const messageSearchResponseSchema = z.object({
  hits: z.array(z.object({
    conversationId: z.string(),
    conversationTitle: z.string().nullable(),
    messageId: z.string(),
    seq: z.number().int().positive(),
    role: z.enum(['user', 'assistant']),
    /** The message, shortened to 500 characters around the start. */
    snippet: z.string(),
    createdAt: z.string(),
  })),
  /** Encrypted storage: the search stopped at its limits before examining every message (newest were searched first). */
  limited: z.boolean(),
});
export type MessageSearchResponse = z.infer<typeof messageSearchResponseSchema>;

// ---- F6: the knowledge library (docs/LIBRARY.md) ----------------------------------------------------------------------
export const LIBRARY_KINDS = ['note', 'document'] as const;
export const libraryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(LIBRARY_KINDS),
  title: z.string(),
  mediaType: z.enum(['text/plain', 'text/markdown']),
  version: z.number().int().positive(),
  sizeBytes: z.number().int().nonnegative(),
  /** How many parts the current text has (every excerpt cites one). */
  parts: z.number().int().nonnegative(),
  /** For an imported document: the original file name. */
  sourceName: z.string().nullable(),
  /** F6: for an imported PDF or Word document, the original file's type (the file is kept and can be downloaded). */
  originalType: z.enum(LIBRARY_ORIGINAL_TYPES).nullable().optional(),
  /** F6: 'ocr' when (some of) the text was read by OCR from an image or a scanned page; otherwise 'text'. */
  extraction: z.enum(['text', 'ocr']).optional(),
  excludedFromRetrieval: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LibraryItemInfo = z.infer<typeof libraryItemSchema>;
export const libraryItemDetailSchema = libraryItemSchema.extend({
  content: z.string(),
  partList: z.array(z.object({ n: z.number().int().positive(), startLine: z.number().int().positive(), endLine: z.number().int().positive(), chars: z.number().int().nonnegative() })),
  versions: z.array(z.object({ version: z.number().int().positive(), change: z.enum(['created', 'imported', 'corrected']), sizeBytes: z.number().int().nonnegative(), recordedAt: z.string() })),
});
export type LibraryItemDetail = z.infer<typeof libraryItemDetailSchema>;
export const librarySearchHitSchema = z.object({
  itemId: z.string(),
  kind: z.enum(LIBRARY_KINDS),
  title: z.string(),
  version: z.number().int().positive(),
  part: z.number().int().positive(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  snippet: z.string(),
});
export type LibrarySearchHit = z.infer<typeof librarySearchHitSchema>;
export const libraryListResponseSchema = z.object({
  items: z.array(libraryItemSchema),
  hits: z.array(librarySearchHitSchema).optional(),
  limited: z.boolean().optional(),
  /** F6: with a search, how it matched: whole words ('keyword'). Not semantic: that needs D7. */
  mode: z.literal('keyword').optional(),
});
export const libraryItemResponseSchema = z.object({ item: libraryItemDetailSchema });
export const createNoteRequestSchema = z.strictObject({ title: z.string().trim().min(1).max(200), content: z.string().min(1).max(1_100_000) });
export const importDocumentRequestSchema = z.strictObject({ fileName: z.string().trim().min(1).max(200), content: z.string().min(1).max(1_100_000), title: z.string().trim().min(1).max(200).optional() });
export const renameLibraryItemRequestSchema = z.strictObject({ title: z.string().trim().min(1).max(200) });
export const correctLibraryItemRequestSchema = z.strictObject({ content: z.string().min(1).max(1_100_000), expectedVersion: z.number().int().positive().optional() });
export const proposeFromLibraryRequestSchema = z.strictObject({ part: z.number().int().positive(), excerpt: z.string().trim().min(1).max(2000), category: z.enum(MEMORY_CATEGORIES) });
export const archiveLibraryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(LIBRARY_KINDS),
  title: z.string(),
  mediaType: z.enum(['text/plain', 'text/markdown']),
  excludedFromRetrieval: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  versions: z.array(
    z.object({
      version: z.number().int().positive(),
      change: z.enum(['created', 'imported', 'corrected']),
      content: z.string(),
      sourceName: z.string().nullable(),
      sizeBytes: z.number().int().nonnegative(),
      recordedAt: z.string(),
      /** F6 (additive): the original PDF or Word file of an imported document, base64, on version 1 only. */
      original: z
        .object({ type: z.enum(LIBRARY_ORIGINAL_TYPES), base64: z.string().max(1_048_576).regex(/^[A-Za-z0-9+/]*={0,2}$/) })
        .optional(),
    }),
  ),
});

// ---- F8: the daily briefing (docs/BRIEFING.md) ------------------------------------------------------------------------
/** Built only from records already stored in EVIE: never generated, never guessed. */
export const BRIEFING_NOTICE =
  'Built only from what is stored in EVIE, with the source and time of each item. Nothing here is generated or guessed: if a source is not available, it says so instead.';
export const briefingSourceSchema = z.object({
  /** For example "mock_calendar.events". */
  id: z.string(),
  label: z.string(),
  status: z.enum(['connected', 'expired', 'error', 'disconnected']),
  /** Whether its items are in this briefing. */
  included: z.boolean(),
  /** Why not, or why they may be out of date (null when included and current). */
  reason: z.string().nullable(),
  lastImportAt: z.string().nullable(),
});
export const briefingItemSchema = z.object({
  key: z.string(),
  section: z.enum(['imported', 'tasks', 'life', 'memory']),
  title: z.string(),
  /** A timed item (its instant and the local time it shows as) or an all-day item. */
  time: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('at'), at: z.string(), local: z.string() }),
    /** A time entered without a time zone (EVIE's task sandbox): shown exactly as entered, never converted. */
    z.object({ kind: z.literal('local_time'), local: z.string() }),
    z.object({ kind: z.literal('all_day') }),
  ]),
  /** Where it comes from, in words, and when EVIE got it. */
  source: z.object({ label: z.string(), retrievedAt: z.string().nullable(), recordedAt: z.string().nullable() }),
  /** Set when its source is not current (expired, rejected or not refreshed recently). */
  caution: z.string().nullable(),
});
export type BriefingItem = z.infer<typeof briefingItemSchema>;
export const briefingSchema = z.object({
  date: z.string(),
  timeZone: z.string(),
  generatedAt: z.string(),
  notice: z.string(),
  items: z.array(briefingItemSchema),
  sources: z.array(briefingSourceSchema),
  /** Sources whose items are NOT in this briefing, with the reason (the plan: "names disconnected services"). */
  unavailable: z.array(z.object({ label: z.string(), reason: z.string() })),
  /** Items left out, by reason (never shown, only counted). */
  leftOut: z.object({ excluded: z.number().int().nonnegative(), quarantined: z.number().int().nonnegative(), unreadableDate: z.number().int().nonnegative() }),
  waiting: z.object({ approvals: z.number().int().nonnegative(), unreadNotifications: z.number().int().nonnegative() }),
});
export type Briefing = z.infer<typeof briefingSchema>;

// ---- Principle 13: preferences and beliefs over time (docs/EVOLUTION.md) ---------------------------------------------

export const EVOLUTION_NOTICE =
  "Your own recorded preferences and beliefs, and how their records changed. EVIE does not infer personality traits, does not diagnose, label or profile you, and never treats a single record as a lasting pattern. Nothing here was created for this view.";

/** How a value is supported: confirmed by the owner, documented, observed, or only an AI interpretation or assumption. */
export const EVOLUTION_SUPPORT = ['owner_confirmed', 'documented', 'observed', 'ai_interpretation', 'assumption'] as const;

export const evolutionEntrySchema = z.object({
  version: z.number().int().positive(),
  value: z.string(),
  support: z.enum(EVOLUTION_SUPPORT),
  evidence: z.object({ kind: z.enum(EVIDENCE_KINDS), confidence: z.enum(CONFIDENCE_LEVELS), source: z.object({ type: z.string(), ref: z.string().nullable() }).nullable() }),
  /** When it was true according to the record (null: not recorded), and when it was recorded. */
  effectiveTime: z.object({ value: z.string(), precision: z.string() }).nullable(),
  recordedAt: z.string(),
  /** corrected: the record was fixed; evolved / state: a change that happened in life (life records only). */
  change: z.string(),
  reason: z.string().nullable(),
  /** Life records: later versions that corrected this one (it is shown as last corrected). */
  correctedBy: z.array(z.number().int().positive()),
  current: z.boolean(),
});
export type EvolutionEntry = z.infer<typeof evolutionEntrySchema>;

export const evolutionRecordSchema = z.object({
  key: z.string(),
  source: z.enum(['memory', 'life']),
  id: z.string(),
  kind: z.enum(['preference', 'belief']),
  /** The memory's subject and attribute, or the life record's title. */
  label: z.string(),
  status: z.string(),
  excludedFromRetrieval: z.boolean(),
  /** Unconfirmed: a memory candidate the owner has not confirmed. */
  unconfirmed: z.boolean(),
  /** Other live records that say something different about the same thing (never resolved here). */
  contradictions: z.array(z.object({ key: z.string(), value: z.string() })),
  /** Every version, oldest first. */
  history: z.array(evolutionEntrySchema),
  /** Earlier and current values side by side, only when both are confirmed, documented or observed. */
  comparison: z.object({ earlier: evolutionEntrySchema, current: evolutionEntrySchema, kind: z.enum(['corrected_record', 'changed_over_time']) }).nullable(),
  /** Why there is no comparison, or what it can and cannot tell. */
  note: z.string(),
});
export type EvolutionRecord = z.infer<typeof evolutionRecordSchema>;

export const evolutionSchema = z.object({
  notice: z.string(),
  records: z.array(evolutionRecordSchema),
  /** true when more records exist than were read (the list is bounded). */
  limited: z.boolean(),
});
export type Evolution = z.infer<typeof evolutionSchema>;

// ---- Principle 16: goal reviews (docs/GOALS.md) ----------------------------------------------------------------------

export const GOAL_REVIEW_KINDS = ['daily', 'monthly', 'lifelong'] as const;
export type GoalReviewKind = (typeof GOAL_REVIEW_KINDS)[number];
/** A daily period is a date, a monthly period a month; a lifelong review has the period "lifelong". */
export const goalReviewPeriodSchema = z.string().regex(/^(\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?|lifelong)$/);

export const GOAL_REVIEW_NOTICE =
  'Built from what you recorded: goal states, your progress reports and target periods. EVIE does not judge success, infer motivation or estimate progress. "Not completed in its period" only means no completion was recorded by the end of the period.';

export const goalReviewGoalSchema = z.object({
  id: z.string(),
  title: z.string(),
  horizon: z.enum(GOAL_HORIZONS),
  /** The goal's period (its day or month), or null for a lifelong goal. */
  period: z.string().nullable(),
  state: z.enum(GOAL_STATES),
  /** The owner's last reported progress (0 to 100), or null when never reported. Never computed. */
  progress: z.number().int().nullable(),
  /** Progress and state changes recorded in the reviewed period (lifelong: all), oldest first. */
  updates: z.array(z.object({ version: z.number().int().positive(), change: z.string(), note: z.string().nullable(), progress: z.number().int().nullable(), state: z.string().nullable(), recordedAt: z.string(), localDate: z.string() })),
});
export const goalReviewGroupsSchema = z.object({
  completed: z.array(goalReviewGoalSchema),
  ongoing: z.array(goalReviewGoalSchema),
  /** Active, and the period has ended (in the review's time zone) with no completion recorded. */
  notCompletedInPeriod: z.array(goalReviewGoalSchema),
  paused: z.array(goalReviewGoalSchema),
  /** Recorded as abandoned (cancelled). */
  cancelled: z.array(goalReviewGoalSchema),
});
export const goalReviewSchema = z.object({
  kind: z.enum(GOAL_REVIEW_KINDS),
  period: z.string(),
  timeZone: z.string(),
  /** The owner's local date when this was built (decides whether a period has ended). */
  today: z.string(),
  notice: z.string(),
  groups: goalReviewGroupsSchema,
});
export type GoalReview = z.infer<typeof goalReviewSchema>;

export const recordGoalReviewRequestSchema = z.strictObject({
  kind: z.enum(GOAL_REVIEW_KINDS),
  period: goalReviewPeriodSchema,
  observations: z.string().trim().min(1).max(4000).optional(),
  timeZone: z.string().min(1).max(64).optional(),
});

/** A recorded review: the owner's observations and which goals were in which group then (ids only; titles live). */
export const recordedGoalReviewSchema = z.object({
  id: z.string(),
  kind: z.enum(GOAL_REVIEW_KINDS),
  period: z.string(),
  timeZone: z.string(),
  observations: z.string().nullable(),
  snapshot: z.object({
    completed: z.array(z.string()),
    ongoing: z.array(z.string()),
    notCompletedInPeriod: z.array(z.string()),
    paused: z.array(z.string()),
    cancelled: z.array(z.string()),
  }),
  /** The goals' current titles (a goal deleted since shows as null). */
  titles: z.record(z.string(), z.string().nullable()),
  recordedAt: z.string(),
});
export type RecordedGoalReview = z.infer<typeof recordedGoalReviewSchema>;
export const goalReviewsResponseSchema = z.object({ reviews: z.array(recordedGoalReviewSchema) });

/** Archive (R4 format, additive): recorded reviews; absent in archives made before Principle 16. */
export const archiveGoalReviewSchema = z.object({
  id: z.string(),
  kind: z.enum(GOAL_REVIEW_KINDS),
  period: goalReviewPeriodSchema,
  timeZone: z.string(),
  observations: z.string().nullable(),
  snapshot: recordedGoalReviewSchema.shape.snapshot,
  recordedAt: z.string(),
});
export type ArchivedGoalReview = z.infer<typeof archiveGoalReviewSchema>;

// ---- R6: proactive status (docs/NOTIFICATIONS.md) ---------------------------------------------------------------------

export const proactiveStatusSchema = z.object({
  /** How checks run: on a timer inside the server process, or only when the owner opens notifications. */
  scheduler: z.object({ mode: z.enum(['in_process', 'on_request_only']), intervalMinutes: z.number().int().nonnegative() }),
  lastRun: z.object({ at: z.string(), trigger: z.enum(['scheduler', 'request']), created: z.number().int().nonnegative(), error: z.string().nullable() }).nullable(),
  /**
   * What each delivery channel can do here. in_app: built and tested. browser: built; shown by the browser only while
   * EVIE is open in it (a tab or the installed app), after the owner allowed it on that device. web_push and android:
   * blocked (a push service, or the native app).
   */
  channels: z.object({
    inApp: z.literal('working'),
    browser: z.literal('while_open'),
    webPush: z.literal('blocked'),
    android: z.literal('blocked'),
  }),
  /** R6: scheduled checks of connected sources (credential-only), when the owner turned them on. */
  healthChecks: z.object({ enabled: z.boolean(), minIntervalMinutes: z.number().int().positive(), maxIntervalMinutes: z.number().int().positive() }),
  timeZone: z.string(),
});
export type ProactiveStatus = z.infer<typeof proactiveStatusSchema>;

// ---- R6: owner reminders (docs/NOTIFICATIONS.md, "Owner reminders") ------------------------------------------------------

const reminderDate = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);
export const REMINDER_TEXT_MAX = 500;
export const REMINDER_STATUSES = ['scheduled', 'completed', 'cancelled'] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

/** A new reminder: the owner's own words, at a date and local time in a time zone (default: the owner's). */
export const createReminderRequestSchema = z.strictObject({
  text: z.string().trim().min(1).max(REMINDER_TEXT_MAX),
  date: reminderDate,
  time: hhmm,
  timeZone: z.string().min(1).max(64).optional(),
});
/** An edit of a scheduled reminder: any of text, date, time and time zone; the version the owner saw. */
export const editReminderRequestSchema = z
  .strictObject({
    expectedVersion: z.number().int().min(1),
    text: z.string().trim().min(1).max(REMINDER_TEXT_MAX).optional(),
    date: reminderDate.optional(),
    time: hhmm.optional(),
    timeZone: z.string().min(1).max(64).optional(),
  })
  .refine((v) => v.text !== undefined || v.date !== undefined || v.time !== undefined || v.timeZone !== undefined, { message: 'Nothing to change.' });
export const reminderStateRequestSchema = z.strictObject({ expectedVersion: z.number().int().min(1) });

export const reminderSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
  status: z.enum(REMINDER_STATUSES),
  text: z.string(),
  date: z.string(),
  time: z.string(),
  timeZone: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * The notification for the CURRENT date and time. waiting: its time has not come. due: its time has come and it is
   * sent at the next check. sent: notified (late when EVIE did not check at the time). missed: its time passed more than
   * 7 days before EVIE next checked; never sent late. not_sent: completed or cancelled before it was sent.
   */
  delivery: z.object({
    state: z.enum(['waiting', 'due', 'sent', 'missed', 'not_sent']),
    at: z.string().nullable(),
    late: z.boolean(),
    notificationId: z.string().nullable(),
  }),
  /** Every recorded change, oldest first, with the full state at that moment. */
  history: z.array(
    z.object({
      version: z.number().int().min(1),
      change: z.enum(['created', 'edited', 'completed', 'cancelled']),
      status: z.enum(REMINDER_STATUSES),
      text: z.string(),
      date: z.string(),
      time: z.string(),
      timeZone: z.string(),
      at: z.string(),
    }),
  ),
});
export type Reminder = z.infer<typeof reminderSchema>;
export const remindersResponseSchema = z.object({ reminders: z.array(reminderSchema) });

/**
 * Archive (R4 format, additive; docs/ARCHIVE.md): one owner reminder with every recorded version, oldest first. Erased
 * reminders are never exported. `delivery` says whether the CURRENT date and time was already sent (or missed) on the
 * host that made the export, so a restored reminder is not sent a second time.
 */
export const archiveReminderSchema = z.object({
  id: z.string().min(1).max(64),
  source: z.literal('owner'),
  status: z.enum(REMINDER_STATUSES),
  date: reminderDate,
  time: hhmm,
  timeZone: z.string().min(1).max(64),
  createdAt: z.string(),
  updatedAt: z.string(),
  versions: z
    .array(
      z.object({
        version: z.number().int().min(1),
        change: z.enum(['created', 'edited', 'completed', 'cancelled']),
        status: z.enum(REMINDER_STATUSES),
        text: z.string().min(1).max(REMINDER_TEXT_MAX),
        date: reminderDate,
        time: hhmm,
        timeZone: z.string().min(1).max(64),
        recordedAt: z.string(),
      }),
    )
    .min(1),
  delivery: z.object({ outcome: z.enum(['sent', 'missed']), at: z.string(), late: z.boolean() }).nullable(),
});
export type ArchivedReminder = z.infer<typeof archiveReminderSchema>;
export const reminderResponseSchema = z.object({ reminder: reminderSchema });
