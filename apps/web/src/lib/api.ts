import {
  reminderResponseSchema,
  remindersResponseSchema,
  type Reminder,
  briefingSchema,
  evolutionSchema,
  proactiveStatusSchema,
  type ProactiveStatus,
  specialistsResponseSchema,
  type SpecialistId,
  type SpecialistInfo,
  goalReviewSchema,
  goalReviewsResponseSchema,
  type GoalReview,
  type GoalReviewKind,
  type RecordedGoalReview,
  type Evolution,
  type Briefing,
  libraryItemResponseSchema,
  libraryListResponseSchema,
  type LibraryItemDetail,
  messageSearchResponseSchema,
  type MessageSearchResponse,
  continuityStatusSchema,
  type ContinuityStatus,
  evieArchiveSchema,
  familyHistoryResponseSchema,
  familyLifeRecordResponseSchema,
  familyLifeRecordsResponseSchema,
  familyMeResponseSchema,
  familyMemberResponseSchema,
  familyMembersResponseSchema,
  familyMemoriesResponseSchema,
  familySetupIssuedResponseSchema,
  type FamilyGrants,
  type FamilyMemberInfo,
  API_PREFIX,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  BACKGROUND_HEADER,
  BACKGROUND_HEADER_VALUE,
  aiStatusSchema,
  authSessionResponseSchema,
  errorResponseSchema,
  healthResponseSchema,
  meResponseSchema,
  conversationResponseSchema,
  conversationsResponseSchema,
  messagesDeltaResponseSchema,
  type ConversationSummary,
  type MessagesDelta,
  actionResponseSchema,
  actionsResponseSchema,
  permissionsResponseSchema,
  memoriesResponseSchema,
  encryptedExportSchema,
  PLAINTEXT_EXPORT_CONFIRMATION,
  lifeEntitiesResponseSchema,
  lifeEntityResponseSchema,
  lifeExportSchema,
  lifeLinkResponseSchema,
  timelineResponseSchema,
  type LifeDetails,
  type LifeEntityDetail,
  type LifeEntityInfo,
  type LifeEntityType,
  type LifeLinkInfo,
  type LifeRelation,
  type LifeTime,
  type TimelineResponse,
  memoryExportSchema,
  memoryResponseSchema,
  type MemoryCategory,
  type MemoryDetail,
  type MemoryInfo,
  securityStatusSchema,
  type SecurityStatus,
  importResultSchema,
  importedRecordsResponseSchema,
  integrationResponseSchema,
  integrationsResponseSchema,
  notificationPreferencesResponseSchema,
  notificationsResponseSchema,
  type ImportResult,
  type IntegrationAccessEntry,
  integrationHistoryResponseSchema,
  type ImportedRecord,
  type IntegrationCapability,
  type IntegrationInfo,
  type IntegrationsResponse,
  type NotificationInfo,
  type NotificationPreferences,
  operatorPlanResponseSchema,
  operatorPrepareResponseSchema,
  sandboxResponseSchema,
  type OperatorPlan,
  type SandboxItem,
  type ActionInfo,
  type Permission,
  respondResponseSchema,
  devicesResponseSchema,
  recoveryCodesResponseSchema,
  recoveryStatusSchema,
  revokeAllSessionsResponseSchema,
  sessionsResponseSchema,
  type DeviceInfo,
  type RecoveryStatus,
  type AiStatus,
  type AuthSessionResponse,
  type ConversationResponse,
  type HealthResponse,
  type PublicUser,
  type RespondResponse,
  type SessionInfo,
} from '@assistant/shared';
import { notifyUnauthorized } from './session';

// F2.2 one origin: the API is always this page's own origin (/api/...). There is no configurable API host and no
// cross-origin request; the browser attaches the HttpOnly session cookie by itself (credentials: 'same-origin').
const DEFAULT_TIMEOUT_MS = 15_000;
/** Longer than the server's provider timeout plus one retry, so the server's answer arrives before we give up. */
const RESPOND_TIMEOUT_MS = 100_000;

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Whether trying the same request again can help. Server errors say so explicitly in details.retryable. */
  get retryable(): boolean {
    const flag = (this.details as { retryable?: unknown } | undefined)?.retryable;
    return typeof flag === 'boolean' ? flag : this.code === 'network_error' || this.code === 'timeout';
  }

  get retryAfterSeconds(): number | undefined {
    const value = (this.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
    return typeof value === 'number' ? value : undefined;
  }
}

interface Parser<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

/**
 * R4: validates a readable export but returns the server's document EXACTLY as received. Its SHA-256 checksums cover
 * the JSON with the server's key order (docs/ARCHIVE.md), which a parsed copy (reordered, unknown keys dropped) breaks.
 */
function exactly<T>(schema: Parser<T>): Parser<T> {
  return { safeParse: (input) => (schema.safeParse(input).success ? { success: true, data: input as T } : { success: false }) };
}

interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** F6: a file sent as the raw body (instead of JSON), with its own headers. */
  file?: { data: Blob; headers: Record<string, string> };
  signal?: AbortSignal | undefined;
  schema?: Parser<T>;
  /** Sign-in and registration are not authenticated requests. */
  auth?: boolean;
  timeoutMs?: number;
  /** This request itself rotates the session cookie (re-authentication): a 401 from it is final. */
  rotation?: boolean;
  /** R6: made in the background (not the owner's activity): sent with BACKGROUND_HEADER, never extends the session. */
  background?: boolean;
  /** Internal: this is the single retry after a 401 that turned out to be stale. */
  retried?: boolean;
}

// ---- 401 handling without false sign-outs (F2.2 review R2) -------------------------------------------------------
// The server rotates the session token on sign-in, registration, re-authentication and password change. A request
// that was already on its way with the OLD cookie is then refused with 401 although the browser now holds a valid new
// cookie. Signing out on that 401 would be wrong, so a 401 is confirmed first: wait until every in-flight rotation has
// finished (its response may still be setting the new cookie), then ask the server once. Only a confirmed 401 signs out.
// A refused request had no effect on the server (authentication runs before any handler work), so it is retried
// once with the browser's current cookie. No token is involved on this side at any point.
const rotations = new Set<Promise<unknown>>();

function trackRotation<T>(pending: Promise<T>): Promise<T> {
  rotations.add(pending);
  const done = () => void rotations.delete(pending);
  pending.then(done, done);
  return pending;
}

/** True only when the server confirms there is no valid session (after in-flight rotations have settled). */
async function sessionConfirmedEnded(): Promise<boolean> {
  await Promise.allSettled([...rotations]);
  try {
    const res = await fetch(`${API_PREFIX}/auth/me`, { headers: { accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
    return res.status === 401;
  } catch {
    return false; // cannot tell (offline): do not sign out; the caller still receives the original error
  }
}

async function apiRequest<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
  const { method = 'GET', body, file, signal, schema, auth = true, timeoutMs = DEFAULT_TIMEOUT_MS, background = false } = options;
  // The CSRF marker goes on every request; the server requires it (with a matching Origin) on state changes.
  const headers: Record<string, string> = { accept: 'application/json', [CSRF_HEADER]: CSRF_HEADER_VALUE };
  // R6: a background check (browser notifications) is not the owner's activity: it never extends the idle timeout.
  if (background) headers[BACKGROUND_HEADER] = BACKGROUND_HEADER_VALUE;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (file) Object.assign(headers, { 'content-type': 'application/octet-stream' }, file.headers);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body !== undefined ? { body: JSON.stringify(body) } : file ? { body: file.data } : {}),
      signal: controller.signal,
    });
  } catch {
    if (timedOut) throw new ApiError('timeout', 'The assistant took too long to answer. Please try again.', undefined, { retryable: true });
    if (signal?.aborted) throw new ApiError('cancelled', 'Cancelled.', undefined, { retryable: true });
    throw new ApiError('network_error', 'Cannot reach the server. Check your connection and try again.', undefined, { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (res.status === 204) return undefined as T;
  const payload: unknown = await res.json().catch(() => null);

  if (!res.ok) {
    const failure = errorResponseSchema.safeParse(payload);
    // A wrong password (invalid_credentials) leaves the session intact. Any other 401 may be stale (see above).
    if (res.status === 401 && auth && !(failure.success && failure.data.error.code === 'invalid_credentials')) {
      // /auth/me's own 401 already IS the server's answer for the current cookie, unless a rotation is in flight.
      const recheck = !options.rotation && !options.retried && (path !== '/auth/me' || rotations.size > 0);
      if (recheck && !(await sessionConfirmedEnded())) return apiRequest(path, { ...options, retried: true });
      notifyUnauthorized();
    }
    throw new ApiError(
      failure.success ? failure.data.error.code : 'bad_response',
      failure.success ? failure.data.error.message : `The server returned an unexpected response (${res.status}).`,
      res.status,
      failure.success ? failure.data.error.details : undefined,
    );
  }
  if (!schema) return undefined as T;
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiError('bad_response', 'The server returned a response this app does not understand.', res.status);
  return parsed.data;
}

// ---- health (detailed report: signed in only; the public /health is liveness only) ---------------------------------
/** A 503 still carries a valid body describing what is wrong, so it is returned, not thrown. */
export async function fetchHealth(signal?: AbortSignal, retried = false): Promise<HealthResponse> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 8000);
  signal?.addEventListener('abort', () => timeout.abort(), { once: true });

  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}/health/details`, { signal: timeout.signal, headers: { accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError('network_error', 'The API did not respond. Start it with npm run dev:api.', undefined, { retryable: true });
  } finally {
    clearTimeout(timer);
  }

  const body: unknown = await res.json().catch(() => null);
  const health = healthResponseSchema.safeParse(body);
  if (health.success && (res.status === 200 || res.status === 503)) return health.data;

  if (res.status === 401) {
    if (!retried && !(await sessionConfirmedEnded())) return fetchHealth(signal, true);
    notifyUnauthorized();
  }
  const failure = errorResponseSchema.safeParse(body);
  throw new ApiError(
    failure.success ? failure.data.error.code : 'bad_response',
    failure.success ? failure.data.error.message : `The API returned an unexpected response (${res.status}).`,
    res.status,
  );
}

// ---- authentication (existing Phase 1 API) ------------------------------------------------------------------------
// Sign-in, registration and re-authentication set a new session cookie: they are tracked as rotations.
export const login = (email: string, password: string): Promise<AuthSessionResponse> =>
  trackRotation(apiRequest('/auth/login', { method: 'POST', body: { email, password }, schema: authSessionResponseSchema, auth: false }));

export const register = (email: string, displayName: string, password: string, bootstrapToken: string): Promise<AuthSessionResponse> =>
  trackRotation(apiRequest('/auth/register', { method: 'POST', body: { email, displayName, password, bootstrapToken }, schema: authSessionResponseSchema, auth: false }));

export const fetchMe = async (): Promise<PublicUser> => (await apiRequest('/auth/me', { schema: meResponseSchema })).user;

export const logout = (): Promise<void> => apiRequest<void>('/auth/logout', { method: 'POST' });

/** Proves the password again; the server rotates the session cookie and opens the 10-minute window for sensitive actions. */
export const reauthenticate = (password: string): Promise<void> =>
  trackRotation(apiRequest<void>('/auth/reauth', { method: 'POST', body: { password }, rotation: true }));

// ---- devices / sessions ------------------------------------------------------------------------------------------
export const fetchSessions = async (signal?: AbortSignal): Promise<SessionInfo[]> =>
  (await apiRequest('/auth/sessions', { schema: sessionsResponseSchema, signal })).sessions;

/** Another device: sensitive, may fail with reauth_required (403). This device: a sign-out, never needs it. */
export const revokeSession = (id: string): Promise<void> => apiRequest<void>(`/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Sensitive: may fail with reauth_required (403). includeCurrent=false signs out every other device. */
export const revokeAllSessions = async (includeCurrent: boolean): Promise<number> =>
  (await apiRequest('/auth/sessions/revoke-all', { method: 'POST', body: { includeCurrent }, schema: revokeAllSessionsResponseSchema })).revoked;

// ---- trusted devices (F2.3) ---------------------------------------------------------------------------------------
export const fetchDevices = async (signal?: AbortSignal): Promise<DeviceInfo[]> =>
  (await apiRequest('/auth/devices', { schema: devicesResponseSchema, signal })).devices;

/** Another device: sensitive, may fail with reauth_required (403). This browser's own device: never needs it. */
export const revokeDevice = (id: string): Promise<void> => apiRequest<void>(`/auth/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ---- recovery codes (F2.3) ----------------------------------------------------------------------------------------
export const fetchRecoveryStatus = (signal?: AbortSignal): Promise<RecoveryStatus> => apiRequest('/auth/recovery-codes', { schema: recoveryStatusSchema, signal });

/** Sensitive: may fail with reauth_required (403). The codes are returned ONCE; this app never stores them. */
export const generateRecoveryCodes = async (): Promise<string[]> =>
  (await apiRequest('/auth/recovery-codes', { method: 'POST', schema: recoveryCodesResponseSchema })).codes;

/** Resets a forgotten password with a recovery code; the server signs this browser in (a new session cookie). */
export const recoverAccount = (email: string, code: string, newPassword: string): Promise<AuthSessionResponse> =>
  trackRotation(apiRequest('/auth/recover', { method: 'POST', body: { email, code, newPassword }, schema: authSessionResponseSchema, auth: false }));

export const acknowledgeRecoveryNotice = (): Promise<void> => apiRequest<void>('/auth/recovery-notice/acknowledge', { method: 'POST' });

// ---- assistant ---------------------------------------------------------------------------------------------------
export const fetchAiStatus = (signal?: AbortSignal): Promise<AiStatus> => apiRequest('/assistant/ai/status', { schema: aiStatusSchema, signal });

/**
 * Sends ONLY the new message and, to continue, the conversation's id (F2.4: the server owns the conversation and loads
 * its history itself). The server builds the system instruction and chooses the provider and model.
 */
export const sendMessage = (message: string, conversationId: string | null, clientRequestId: string, signal?: AbortSignal, specialist?: SpecialistId): Promise<RespondResponse> =>
  apiRequest('/assistant/respond', {
    method: 'POST',
    // F4: the same clientRequestId on every retry of this message makes retries duplicate-safe on the server.
    // Principle 25: the chosen specialist role travels with the message (the server validates it; default general).
    body: { ...(conversationId ? { conversationId } : {}), message, clientRequestId, ...(specialist ? { specialist } : {}) },
    schema: respondResponseSchema,
    signal,
    timeoutMs: RESPOND_TIMEOUT_MS,
  });

/** The owner's most recent stored conversation (empty when there is none). */
export const fetchCurrentConversation = (signal?: AbortSignal): Promise<ConversationResponse> =>
  apiRequest('/assistant/conversations/current', { schema: conversationResponseSchema, signal });

// ---- permissions and actions (F2.6) -----------------------------------------------------------------------------
export const fetchPermissions = async (signal?: AbortSignal): Promise<Permission[]> =>
  (await apiRequest('/permissions', { schema: permissionsResponseSchema, signal })).permissions;

/** Sensitive: may fail with reauth_required (403). */
export const setPermissionState = (capability: string, resource: string, state: 'enabled' | 'disabled'): Promise<void> =>
  apiRequest<void>('/permissions', { method: 'PUT', body: { capability, resource, state } });

export const fetchActions = async (signal?: AbortSignal): Promise<ActionInfo[]> => (await apiRequest('/actions', { schema: actionsResponseSchema, signal })).actions;

/**
 * Sensitive: may fail with reauth_required (403). Approves exactly the payload revision the owner was shown: by its
 * single-use approval token (F10.12), or by its hash when the server sent no token (transition release only).
 */
export const approveAction = async (action: Pick<ActionInfo, 'id' | 'payloadHash' | 'approvalToken'>): Promise<ActionInfo> =>
  (
    await apiRequest(`/actions/${encodeURIComponent(action.id)}/approve`, {
      method: 'POST',
      body: action.approvalToken ? { approvalToken: action.approvalToken } : { payloadHash: action.payloadHash },
      schema: actionResponseSchema,
    })
  ).action;

export const rejectAction = async (id: string): Promise<ActionInfo> =>
  (await apiRequest(`/actions/${encodeURIComponent(id)}/reject`, { method: 'POST', schema: actionResponseSchema })).action;

export const executeAction = async (id: string, approvalId: string): Promise<ActionInfo> =>
  (await apiRequest(`/actions/${encodeURIComponent(id)}/execute`, { method: 'POST', body: { approvalId }, schema: actionResponseSchema })).action;

// ---- security status and emergency switches (F2.7) --------------------------------------------------------------
export const fetchSecurityStatus = (signal?: AbortSignal): Promise<SecurityStatus> => apiRequest('/security/status', { schema: securityStatusSchema, signal });

/** Sensitive (either direction): may fail with reauth_required (403). */
export const setEmergencySwitch = (name: string, enabled: boolean): Promise<void> => apiRequest<void>('/security/switches', { method: 'PUT', body: { name, enabled } });

// ---- conversations and sync (F4) ---------------------------------------------------------------------------------
export const fetchConversations = async (signal?: AbortSignal): Promise<ConversationSummary[]> =>
  (await apiRequest('/assistant/conversations', { schema: conversationsResponseSchema, signal })).conversations;

/** Messages after a sequence number (the sync cursor), one page. */
export const fetchMessagesAfter = (conversationId: string, after: number, signal?: AbortSignal): Promise<MessagesDelta> =>
  apiRequest(`/assistant/conversations/${encodeURIComponent(conversationId)}/messages?after=${after}&limit=200`, { schema: messagesDeltaResponseSchema, signal });

/** F7: `expectedTitle` is the title this device showed; a rename made meanwhile elsewhere fails with stale_version. */
export const renameConversation = (id: string, title: string, expectedTitle?: string | null): Promise<void> =>
  apiRequest<void>(`/assistant/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: expectedTitle === undefined ? { title } : { title, expectedTitle } });

/** Sensitive: may fail with reauth_required (403). */
export const deleteConversation = (id: string): Promise<void> => apiRequest<void>(`/assistant/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ---- memory vault (F5) -------------------------------------------------------------------------------------------
export interface MemoryQuery {
  q?: string;
  category?: MemoryCategory | '';
  status?: string;
}

export const fetchMemories = async (query: MemoryQuery = {}, signal?: AbortSignal): Promise<MemoryInfo[]> => (await searchMemories(query, signal)).memories;

/** The memory list with its search bound: `limited` when the server's encrypted search stopped at its limits (F10.8). */
export const searchMemories = async (query: MemoryQuery = {}, signal?: AbortSignal): Promise<{ memories: MemoryInfo[]; limited: boolean }> => {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.category) params.set('category', query.category);
  if (query.status) params.set('status', query.status);
  const qs = params.toString();
  const res = await apiRequest(`/memories${qs ? `?${qs}` : ''}`, { schema: memoriesResponseSchema, signal });
  return { memories: res.memories, limited: res.limited === true };
};
export const fetchMemory = async (id: string, signal?: AbortSignal): Promise<MemoryDetail> =>
  (await apiRequest(`/memories/${encodeURIComponent(id)}`, { schema: memoryResponseSchema, signal })).memory;
export const createMemory = async (category: MemoryCategory, content: string): Promise<MemoryDetail> =>
  (await apiRequest('/memories', { method: 'POST', body: { category, content }, schema: memoryResponseSchema })).memory;
/** F7: `expectedVersion` is the version the owner corrected; a newer one (changed on another device) fails with stale_version. */
export const correctMemory = async (id: string, content: string, reason: string, expectedVersion?: number): Promise<MemoryDetail> =>
  (
    await apiRequest(`/memories/${encodeURIComponent(id)}/corrections`, {
      method: 'POST',
      body: { content, ...(reason ? { reason } : {}), ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
      schema: memoryResponseSchema,
    })
  ).memory;
export const setMemoryStatus = (id: string, status: 'active' | 'outdated' | 'disputed'): Promise<void> =>
  apiRequest<void>(`/memories/${encodeURIComponent(id)}/status`, { method: 'POST', body: { status } });
export const confirmMemory = (id: string): Promise<void> => apiRequest<void>(`/memories/${encodeURIComponent(id)}/confirm`, { method: 'POST' });
export const rejectMemory = (id: string): Promise<void> => apiRequest<void>(`/memories/${encodeURIComponent(id)}/reject`, { method: 'POST' });
export const setMemoryExcluded = (id: string, excluded: boolean): Promise<void> =>
  apiRequest<void>(`/memories/${encodeURIComponent(id)}/retrieval`, { method: 'PUT', body: { excluded } });
/** Family legacy: shareable with family, or private (the default). Sharing asks for the password again. */
export const setMemorySharing = (id: string, sharing: 'private' | 'family'): Promise<void> =>
  apiRequest<void>(`/memories/${encodeURIComponent(id)}/sharing`, { method: 'PUT', body: { sharing } });
/** Sensitive: may fail with reauth_required (403). */
export const deleteMemory = (id: string): Promise<void> => apiRequest<void>(`/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
/** Sensitive: may fail with reauth_required (403). Returns the export document as text, to be saved by the owner. */
/** F10.9: the encrypted export (decision 9), as the file text to save. */
export const exportMemories = async (passphrase: string): Promise<string> =>
  JSON.stringify(await apiRequest('/memories/export', { method: 'POST', body: { passphrase }, schema: encryptedExportSchema }), null, 2);
/** F10.9: the readable export, only through the separate confirmed control. */
export const exportMemoriesPlaintext = async (): Promise<string> =>
  JSON.stringify(await apiRequest('/memories/export/plaintext', { method: 'POST', body: { confirmation: PLAINTEXT_EXPORT_CONFIRMATION }, schema: exactly(memoryExportSchema) }), null, 2);

// ---- life: timeline and knowledge graph (F6) ---------------------------------------------------------------------
const lifeId = (id: string) => encodeURIComponent(id);
export interface TimelineQuery {
  type?: string;
  from?: string;
  to?: string;
  q?: string;
}
export const fetchTimeline = (query: TimelineQuery = {}, signal?: AbortSignal): Promise<TimelineResponse> => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) params.set(k, v);
  const qs = params.toString();
  return apiRequest(`/life/timeline${qs ? `?${qs}` : ''}`, { schema: timelineResponseSchema, signal });
};
export const fetchLifeEntities = async (types: readonly LifeEntityType[], signal?: AbortSignal): Promise<LifeEntityInfo[]> =>
  (await apiRequest(`/life/entities${types.length ? `?type=${types.join(',')}` : ''}`, { schema: lifeEntitiesResponseSchema, signal })).entities;
export const fetchLifeEntity = async (id: string, asOf?: string, signal?: AbortSignal): Promise<LifeEntityDetail> =>
  (await apiRequest(`/life/entities/${lifeId(id)}${asOf ? `?asOf=${asOf}` : ''}`, { schema: lifeEntityResponseSchema, signal })).entity;
export interface NewLifeEntity {
  type: LifeEntityType;
  title: string;
  details?: LifeDetails;
  note?: string;
  effectiveTime?: LifeTime;
}
export const createLifeEntity = async (input: NewLifeEntity): Promise<LifeEntityDetail> =>
  (await apiRequest('/life/entities', { method: 'POST', body: input, schema: lifeEntityResponseSchema })).entity;
export interface LifeChangeInput {
  change: 'corrected' | 'progress' | 'state' | 'outcome' | 'evolved';
  title?: string;
  details?: LifeDetails;
  note?: string;
  effectiveTime?: LifeTime | null;
  /** F7: the version the owner was looking at (stale_version if it has moved on). */
  expectedVersion?: number;
}
export const addLifeVersion = async (id: string, input: LifeChangeInput): Promise<LifeEntityDetail> =>
  (await apiRequest(`/life/entities/${lifeId(id)}/versions`, { method: 'POST', body: input, schema: lifeEntityResponseSchema })).entity;
export const setLifeStatus = (id: string, status: 'active' | 'outdated' | 'disputed'): Promise<void> =>
  apiRequest<void>(`/life/entities/${lifeId(id)}/status`, { method: 'POST', body: { status } });
export const setLifeExcluded = (id: string, excluded: boolean): Promise<void> =>
  apiRequest<void>(`/life/entities/${lifeId(id)}/retrieval`, { method: 'PUT', body: { excluded } });
export const setLifeSharing = (id: string, sharing: 'private' | 'family'): Promise<void> =>
  apiRequest<void>(`/life/entities/${lifeId(id)}/sharing`, { method: 'PUT', body: { sharing } });
/** Sensitive: may fail with reauth_required (403). */
export const deleteLifeEntity = (id: string): Promise<void> => apiRequest<void>(`/life/entities/${lifeId(id)}`, { method: 'DELETE' });
export const createLifeLink = async (from: { kind: 'entity' | 'memory'; id: string }, to: { kind: 'entity' | 'memory'; id: string }, relation: LifeRelation, note?: string): Promise<LifeLinkInfo> =>
  (await apiRequest('/life/links', { method: 'POST', body: { from, to, relation, ...(note ? { note } : {}) }, schema: lifeLinkResponseSchema })).link;
export const setLifeLinkStatus = (id: string, status: 'active' | 'outdated' | 'disputed'): Promise<void> =>
  apiRequest<void>(`/life/links/${lifeId(id)}/status`, { method: 'POST', body: { status } });
/** Sensitive: may fail with reauth_required (403). */
export const deleteLifeLink = (id: string): Promise<void> => apiRequest<void>(`/life/links/${lifeId(id)}`, { method: 'DELETE' });
/** Sensitive: may fail with reauth_required (403). */
export const exportLife = async (passphrase: string): Promise<string> =>
  JSON.stringify(await apiRequest('/life/export', { method: 'POST', body: { passphrase }, schema: encryptedExportSchema }), null, 2);
export const exportLifePlaintext = async (): Promise<string> =>
  JSON.stringify(await apiRequest('/life/export/plaintext', { method: 'POST', body: { confirmation: PLAINTEXT_EXPORT_CONFIRMATION }, schema: exactly(lifeExportSchema) }), null, 2);

// R4 (docs/ARCHIVE.md): the whole archive, encrypted by default; readable only with the typed confirmation.
export const exportArchive = async (passphrase: string): Promise<string> =>
  JSON.stringify(await apiRequest('/archive/export', { method: 'POST', body: { passphrase }, schema: encryptedExportSchema }), null, 2);
export const exportArchivePlaintext = async (): Promise<string> =>
  JSON.stringify(await apiRequest('/archive/export/plaintext', { method: 'POST', body: { confirmation: PLAINTEXT_EXPORT_CONFIRMATION }, schema: exactly(evieArchiveSchema) }), null, 2);

// ---- integrations (F8: local mock providers only) ----------------------------------------------------------------
const provider = (id: string) => encodeURIComponent(id);
export const fetchIntegrations = (signal?: AbortSignal): Promise<IntegrationsResponse> => apiRequest('/integrations', { schema: integrationsResponseSchema, signal });
const integrationCall = async (id: string, action: string, body?: unknown): Promise<IntegrationInfo> =>
  (await apiRequest(`/integrations/${provider(id)}/${action}`, { method: 'POST', body, schema: integrationResponseSchema })).integration;
export const connectIntegration = (id: string) => integrationCall(id, 'connect');
export const reconnectIntegration = (id: string) => integrationCall(id, 'reconnect');
export const disconnectIntegration = (id: string) => integrationCall(id, 'disconnect');
export const checkIntegration = (id: string) => integrationCall(id, 'check');
export const simulateIntegration = (id: string, condition: 'expire' | 'invalidate' | 'outage' | 'restore') => integrationCall(id, 'simulate', { condition });
export const fetchIntegrationHistory = async (id: string, signal?: AbortSignal): Promise<IntegrationAccessEntry[]> =>
  (await apiRequest(`/integrations/${provider(id)}/history`, { schema: integrationHistoryResponseSchema, signal })).history;
export const setIntegrationGrant = (id: string, scope: string, capability: IntegrationCapability, state: 'enabled' | 'disabled'): Promise<void> =>
  apiRequest<void>(`/integrations/${provider(id)}/permissions`, { method: 'PUT', body: { scope, capability, state } });
export const importIntegration = (id: string, scope: string): Promise<ImportResult> =>
  apiRequest(`/integrations/${provider(id)}/import`, { method: 'POST', body: { scope }, schema: importResultSchema });
export const fetchImportedRecords = async (signal?: AbortSignal): Promise<ImportedRecord[]> =>
  (await apiRequest('/integrations/records', { schema: importedRecordsResponseSchema, signal })).records;
export const setImportedRecordExcluded = (id: string, excluded: boolean): Promise<void> =>
  apiRequest<void>(`/integrations/records/${encodeURIComponent(id)}/exclusion`, { method: 'PUT', body: { excluded } });
export const deleteImportedRecord = (id: string): Promise<void> => apiRequest<void>(`/integrations/records/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const proposeImportedRecord = (id: string, category: MemoryCategory): Promise<void> =>
  apiRequest<void>(`/integrations/records/${encodeURIComponent(id)}/propose-memory`, { method: 'POST', body: { category } });

// ---- notifications (F8: in-app only) -----------------------------------------------------------------------------
export const fetchNotifications = (view: 'inbox' | 'history', signal?: AbortSignal, options: { background?: boolean } = {}): Promise<{ notifications: NotificationInfo[]; unread: number }> =>
  apiRequest(`/notifications?view=${view}`, { schema: notificationsResponseSchema, signal, background: options.background === true });
export const markNotification = (id: string, read: boolean): Promise<void> => apiRequest<void>(`/notifications/${encodeURIComponent(id)}/${read ? 'read' : 'unread'}`, { method: 'POST' });
export const snoozeNotification = (id: string, minutes: number): Promise<void> => apiRequest<void>(`/notifications/${encodeURIComponent(id)}/snooze`, { method: 'POST', body: { minutes } });
export const dismissNotification = (id: string): Promise<void> => apiRequest<void>(`/notifications/${encodeURIComponent(id)}/dismiss`, { method: 'POST' });
export const fetchNotificationPreferences = (signal?: AbortSignal) => apiRequest('/notifications/preferences', { schema: notificationPreferencesResponseSchema, signal });
export const saveNotificationPreferences = (preferences: NotificationPreferences): Promise<void> => apiRequest<void>('/notifications/preferences', { method: 'PUT', body: preferences });

// ---- digital operator (F9: local synthetic executors only) -------------------------------------------------------
export const planTask = async (request: string): Promise<OperatorPlan> =>
  (await apiRequest('/operator/plan', { method: 'POST', body: { request }, schema: operatorPlanResponseSchema })).plan;
export const prepareTask = (request: string, clientRequestId: string) =>
  apiRequest('/operator/prepare', { method: 'POST', body: { request, clientRequestId }, schema: operatorPrepareResponseSchema });
export const fetchActionHistory = async (signal?: AbortSignal): Promise<ActionInfo[]> =>
  (await apiRequest('/actions?limit=100', { schema: actionsResponseSchema, signal })).actions;
export const cancelAction = async (id: string): Promise<ActionInfo> =>
  (await apiRequest(`/actions/${encodeURIComponent(id)}/cancel`, { method: 'POST', schema: actionResponseSchema })).action;
export const reconcileAction = async (id: string, outcome: 'completed' | 'not_completed'): Promise<ActionInfo> =>
  (await apiRequest(`/actions/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: { outcome }, schema: actionResponseSchema })).action;
export const fetchSandbox = async (signal?: AbortSignal): Promise<SandboxItem[]> => (await apiRequest('/operator/sandbox', { schema: sandboxResponseSchema, signal })).items;

// ---- family legacy (docs/FAMILY.md) --------------------------------------------------------------------------------
// The owner's management of family accounts (owner session). Creating a member, widening access and issuing a setup
// code may fail with reauth_required (403).
export const fetchFamilyMembers = async (signal?: AbortSignal): Promise<FamilyMemberInfo[]> => (await apiRequest('/family-members', { schema: familyMembersResponseSchema, signal })).members;
export const createFamilyMember = (label: string, grants: FamilyGrants) => apiRequest('/family-members', { method: 'POST', body: { label, grants }, schema: familySetupIssuedResponseSchema });
export const setFamilyGrants = async (id: string, grants: FamilyGrants): Promise<FamilyMemberInfo> =>
  (await apiRequest(`/family-members/${encodeURIComponent(id)}/grants`, { method: 'PUT', body: { grants }, schema: familyMemberResponseSchema })).member;
export const reissueFamilySetup = (id: string) => apiRequest(`/family-members/${encodeURIComponent(id)}/setup-code`, { method: 'POST', schema: familySetupIssuedResponseSchema });
export const revokeFamilyMember = async (id: string): Promise<FamilyMemberInfo> =>
  (await apiRequest(`/family-members/${encodeURIComponent(id)}/revoke`, { method: 'POST', schema: familyMemberResponseSchema })).member;

// The family member's own requests (family session cookie). auth: false: a 401 here concerns the FAMILY session and
// must never sign the owner out of this browser.
export const familySetup = (handle: string, setupCode: string, password: string): Promise<void> =>
  apiRequest<void>('/family/auth/setup', { method: 'POST', body: { handle, setupCode, password }, auth: false });
export const familySignIn = (handle: string, password: string): Promise<void> => apiRequest<void>('/family/auth/login', { method: 'POST', body: { handle, password }, auth: false });
export const familySignOut = (): Promise<void> => apiRequest<void>('/family/auth/logout', { method: 'POST', auth: false });
export const fetchFamilyMe = (signal?: AbortSignal) => apiRequest('/family/me', { schema: familyMeResponseSchema, signal, auth: false });
export const fetchFamilyHistory = (signal?: AbortSignal) => apiRequest('/family/history', { schema: familyHistoryResponseSchema, signal, auth: false });
export const fetchFamilyMemories = (signal?: AbortSignal) => apiRequest('/family/memories', { schema: familyMemoriesResponseSchema, signal, auth: false });
export const fetchFamilyLifeRecords = (signal?: AbortSignal) => apiRequest('/family/life/entities', { schema: familyLifeRecordsResponseSchema, signal, auth: false });
export const fetchFamilyLifeRecord = (id: string, signal?: AbortSignal) => apiRequest(`/family/life/entities/${encodeURIComponent(id)}`, { schema: familyLifeRecordResponseSchema, signal, auth: false });

// ---- R4 continuity and costs (owner) ----------------------------------------------------------------------------------
export const fetchContinuityStatus = (signal?: AbortSignal): Promise<ContinuityStatus> => apiRequest('/continuity/status', { schema: continuityStatusSchema, signal });

// ---- R5: the owner's conversation search ---------------------------------------------------------------------------
export const searchConversations = (q: string, signal?: AbortSignal): Promise<MessageSearchResponse> =>
  apiRequest(`/assistant/search?q=${encodeURIComponent(q)}`, { schema: messageSearchResponseSchema, signal });

// ---- F6: the knowledge library (docs/LIBRARY.md) ----------------------------------------------------------------------
export const fetchLibrary = (options: { kind?: 'note' | 'document' | undefined; q?: string | undefined } = {}, signal?: AbortSignal) => {
  const params = new URLSearchParams();
  if (options.kind) params.set('kind', options.kind);
  if (options.q) params.set('q', options.q);
  const qs = params.toString();
  return apiRequest(`/library${qs ? `?${qs}` : ''}`, { schema: libraryListResponseSchema, signal });
};
const libraryItem = async (path: string, method: 'GET' | 'POST' | 'PUT', body?: unknown): Promise<LibraryItemDetail> =>
  (await apiRequest(path, { method, ...(body !== undefined ? { body } : {}), schema: libraryItemResponseSchema })).item;
export const fetchLibraryItem = (id: string) => libraryItem(`/library/${encodeURIComponent(id)}`, 'GET');
export const createLibraryNote = (title: string, content: string) => libraryItem('/library/notes', 'POST', { title, content });
export const importLibraryDocument = (fileName: string, content: string) => libraryItem('/library/documents', 'POST', { fileName, content });
/** F6: a PDF or Word (.docx) file, sent as it is; the server extracts the text and keeps the original. */
export const importLibraryFile = async (file: File): Promise<LibraryItemDetail> =>
  (await apiRequest('/library/documents/file', { method: 'POST', file: { data: file, headers: { 'x-file-name': encodeURIComponent(file.name) } }, schema: libraryItemResponseSchema, timeoutMs: 60_000 })).item;
/** F6: where the original PDF or Word file of an item downloads from (same origin, owner session). */
export const libraryOriginalUrl = (id: string) => `${API_PREFIX}/library/${encodeURIComponent(id)}/original`;
export const renameLibraryItem = (id: string, title: string) => libraryItem(`/library/${encodeURIComponent(id)}/title`, 'PUT', { title });
export const correctLibraryItem = (id: string, content: string, expectedVersion: number) => libraryItem(`/library/${encodeURIComponent(id)}/corrections`, 'POST', { content, expectedVersion });
export const setLibraryExcluded = (id: string, excluded: boolean) => libraryItem(`/library/${encodeURIComponent(id)}/retrieval`, 'PUT', { excluded });
/** Sensitive: may fail with reauth_required (403). */
export const deleteLibraryItem = (id: string): Promise<void> => apiRequest<void>(`/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const fetchLibraryVersion = async (id: string, version: number): Promise<string> => {
  const r = await apiRequest(`/library/${encodeURIComponent(id)}/versions/${version}`, { schema: { safeParse: (x: unknown) => (x && typeof (x as { content?: unknown }).content === 'string' ? { success: true as const, data: x as { content: string } } : { success: false as const }) } });
  return r!.content;
};
export const proposeFromLibrary = (id: string, part: number, excerpt: string, category: MemoryCategory): Promise<void> =>
  apiRequest<void>(`/library/${encodeURIComponent(id)}/memories`, { method: 'POST', body: { part, excerpt, category } });

// ---- F8: the daily briefing (docs/BRIEFING.md) ------------------------------------------------------------------------
export const fetchBriefing = (date: string | undefined, timeZone: string, signal?: AbortSignal): Promise<Briefing> => {
  const params = new URLSearchParams({ tz: timeZone });
  if (date) params.set('date', date);
  return apiRequest(`/briefing?${params.toString()}`, { schema: briefingSchema, signal });
};

/** Principle 13: the owner's recorded preferences and beliefs over time (read-only). */
export const fetchEvolution = (signal?: AbortSignal): Promise<Evolution> => apiRequest('/evolution', { schema: evolutionSchema, signal });

// ---- Principle 16: goal reviews ----------------------------------------------------------------------------------------
export const fetchGoalReview = (kind: GoalReviewKind, period: string | undefined, timeZone: string, signal?: AbortSignal): Promise<GoalReview> => {
  const params = new URLSearchParams({ kind, tz: timeZone });
  if (period) params.set('period', period);
  return apiRequest(`/goals/review?${params.toString()}`, { schema: goalReviewSchema, signal });
};
export const fetchGoalReviews = async (kind: GoalReviewKind, signal?: AbortSignal): Promise<RecordedGoalReview[]> =>
  (await apiRequest(`/goals/reviews?kind=${kind}`, { schema: goalReviewsResponseSchema, signal })).reviews;
export const recordGoalReview = (input: { kind: GoalReviewKind; period: string; observations?: string; timeZone: string }): Promise<unknown> =>
  apiRequest('/goals/reviews', { method: 'POST', body: input });
/** Sensitive: may fail with reauth_required (403). */
export const deleteGoalReview = (id: string): Promise<void> => apiRequest<void>(`/goals/reviews/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Principle 25: the specialist roles and whether each can answer on this server. */
export const fetchSpecialists = async (signal?: AbortSignal): Promise<{ notice: string; specialists: SpecialistInfo[] }> =>
  apiRequest('/assistant/specialists', { schema: specialistsResponseSchema, signal });

/** R6: how proactive checks run here and which delivery channels exist (only in-app is built). */
export const fetchProactiveStatus = (signal?: AbortSignal): Promise<ProactiveStatus> => apiRequest('/notifications/proactive', { schema: proactiveStatusSchema, signal });

// ---- R6 owner reminders ---------------------------------------------------------------------------------------------
export const fetchReminders = (signal?: AbortSignal): Promise<Reminder[]> => apiRequest('/reminders', { schema: remindersResponseSchema, signal }).then((r) => r.reminders);
export const createReminder = (input: { text: string; date: string; time: string; timeZone?: string }): Promise<Reminder> =>
  apiRequest('/reminders', { method: 'POST', body: input, schema: reminderResponseSchema }).then((r) => r.reminder);
export const editReminder = (id: string, input: { expectedVersion: number; text?: string; date?: string; time?: string; timeZone?: string }): Promise<Reminder> =>
  apiRequest(`/reminders/${encodeURIComponent(id)}`, { method: 'PATCH', body: input, schema: reminderResponseSchema }).then((r) => r.reminder);
/** Erases a reminder for good (every version's text; journaled). Needs the password within 10 minutes. */
export const eraseReminder = (id: string): Promise<void> => apiRequest<void>(`/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const setReminderState = (id: string, action: 'complete' | 'cancel', expectedVersion: number): Promise<Reminder> =>
  apiRequest(`/reminders/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: { expectedVersion }, schema: reminderResponseSchema }).then((r) => r.reminder);
