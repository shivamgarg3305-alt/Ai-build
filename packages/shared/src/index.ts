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
export const emailSchema = z.string().trim().toLowerCase().email().max(254);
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
export const respondRequestSchema = z.strictObject({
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

export const respondResponseSchema = z.object({
  /** The conversation the exchange was stored in (new when the request named none). */
  conversationId: z.string(),
  /** F4: the sequence numbers assigned to the owner's message and the reply. */
  seq: z.object({ user: z.number().int().positive(), reply: z.number().int().positive() }),
  /** F4: true when this is the stored result of an earlier request with the same clientRequestId. */
  replayed: z.boolean(),
  /** F5: how many memories were recalled for this reply, and the memory candidates proposed from this message. */
  memory: z.object({ recalled: z.number().int().nonnegative(), candidates: z.array(z.string()) }).optional(),
  message: z.object({ id: z.string(), role: z.literal('assistant'), content: z.string() }),
  /** false when the model stopped early (for example it hit the output limit). Never shown as a finished reply. */
  complete: z.boolean(),
  finishReason: z.enum(['stop', 'length', 'other']),
  trace: responseTraceSchema,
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

export const renameConversationRequestSchema = z.strictObject({ title: z.string().trim().min(1).max(80) });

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
export const ACTION_TYPES = ['preference.add', 'preference.remove'] as const;

export const actionSchema = z.object({
  id: z.string(),
  type: z.string(),
  resource: z.string(),
  origin: z.enum(['owner', 'assistant']),
  status: z.enum(ACTION_STATUSES),
  summary: z.string(),
  payloadHash: z.string(),
  /** Capabilities execution will need, each re-checked immediately before acting. */
  requires: z.array(z.enum(CAPABILITIES)),
  approval: z.object({ id: z.string(), expiresAt: z.string() }).nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type ActionInfo = z.infer<typeof actionSchema>;
export const actionResponseSchema = z.object({ action: actionSchema });
export const actionsResponseSchema = z.object({ actions: z.array(actionSchema) });
export const proposeActionRequestSchema = z.strictObject({ type: z.enum(ACTION_TYPES), payload: z.record(z.string(), z.unknown()) });
export const updateActionPayloadRequestSchema = z.strictObject({ payload: z.record(z.string(), z.unknown()) });
/** The owner approves the exact payload they were shown, identified by its hash. */
export const approveActionRequestSchema = z.strictObject({ payloadHash: z.string().regex(/^[0-9a-f]{64}$/) });
export const executeActionRequestSchema = z.strictObject({ approvalId: z.string().uuid() });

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
export const memoriesResponseSchema = z.object({ memories: z.array(memorySchema) });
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
});
export const memoryStatusRequestSchema = z.strictObject({ status: z.enum(['active', 'outdated', 'disputed']) });
export const memoryRetrievalRequestSchema = z.strictObject({ excluded: z.boolean() });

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
