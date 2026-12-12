import { MESSAGE_MAX_CHARS } from '@assistant/shared';
import { z } from 'zod';
import { DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_MODEL, type AiConfig } from './ai/config';
import { APP_VERSION } from './version';
import { ConfigError } from './errors';

const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const int = (min: number, max: number, fallback: number) => z.coerce.number().int().min(min).max(max).default(fallback);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  DATABASE_PATH: z.string().min(1).default('./data/assistant.db'),
  STORAGE_DIR: z.string().min(1).default('./data/storage'),
  // The single origin that serves both the PWA and the API (F2.2 one-origin model). State-changing requests must
  // carry exactly this Origin. Required in production; elsewhere it defaults to the Vite dev server. There is no
  // CORS: no other origin is ever allowed to call the API.
  APP_ORIGIN: z.string().min(1).optional(),
  // Node only, optional: serve the built PWA (apps/web/dist) from the same origin as the API. Relative to apps/api.
  WEB_DIST_DIR: z.string().min(1).optional(),
  /** R6: minutes between in-process proactive checks (Node); 0 turns the timer off (checks then run on request only). */
  PROACTIVE_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).default(5),
  // Session-token HMAC keys. SESSION_KEYS="id:secret,id:secret" (the FIRST is current; the others only verify
  // existing sessions until removed). SESSION_SECRET alone is the legacy single key, exposed as key id "v1".
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  SESSION_KEYS: z.string().min(1).optional(),
  // Throttle-key HMAC keys, INDEPENDENT of the session keys: THROTTLE_KEYS="id:secret,id:secret" (the FIRST is
  // current; older keys keep existing throttle records reachable during rotation). Required in every environment
  // except NODE_ENV=test.
  THROTTLE_KEYS: z.string().min(1).optional(),
  // Trusted-device HMAC keys (F2.3), independent of the session and throttle keys: DEVICE_KEYS="id:secret,id:secret"
  // (the FIRST signs new and rotated device tokens; older keys keep existing devices valid until they rotate).
  // Required in every environment except NODE_ENV=test.
  DEVICE_KEYS: z.string().min(1).optional(),
  // Audit-chain HMAC keys (F2.5), independent of every other secret: AUDIT_KEYS="id:secret,id:secret" (the FIRST signs
  // new audit entries; EVERY key that ever signed an entry must stay listed, or verification of that history fails).
  // Required in every environment except NODE_ENV=test.
  AUDIT_KEYS: z.string().min(1).optional(),
  // F10.1: the server wrapping key for encryption at rest (docs/ENCRYPTION.md). Optional and UNUSED by the app so far.
  CONTENT_WRAP_KEYS: z.string().min(1).optional(),
  // The deletion journal (docs/ENCRYPTION.md section 12, decision 5): its own HMAC keys, DELETION_JOURNAL_KEYS=
  // "j1:secret" (the FIRST signs new entries; every key that ever signed an entry must stay listed), and (self-hosted
  // Node) its own SQLite file in a DIFFERENT directory from the database. Without both, deletion is refused (decision 10).
  DELETION_JOURNAL_KEYS: z.string().min(1).optional(),
  DELETION_JOURNAL_PATH: z.string().min(1).optional(),
  // F10.11: backups. BACKUP_KEYS="b2:<base64url of 32 bytes>,b1:<...>" (newest first; its own secret, never a content
  // key); BACKUP_DIR and JOURNAL_BACKUP_DIR: dedicated directories, outside the database and journal directories.
  BACKUP_KEYS: z.string().min(1).optional(),
  BACKUP_DIR: z.string().min(1).optional(),
  JOURNAL_BACKUP_DIR: z.string().min(1).optional(),
  // One-time secret required to create the owner account. Registration is refused when it is not set.
  BOOTSTRAP_TOKEN: z.string().min(32, 'must be at least 32 characters').max(256).optional(),
  // PBKDF2-SHA256 iterations for NEW password hashes. Owner-approved minimum and default: 600,000 (OWASP 2023
  // guidance). A lower value is REJECTED at startup, never clamped or rewritten; higher values are accepted up to the
  // resource-safety bound. Stored hashes keep their own count and are upgraded on the next successful sign-in.
  PASSWORD_PBKDF2_ITERATIONS: z.coerce
    .number()
    .int()
    .min(600_000, 'must be at least 600000 (the approved minimum; it is never lowered automatically)')
    .max(10_000_000)
    .default(600_000),
  // Absolute session lifetime. F2.2 policy: at most 30 days (720 hours); shorter values are allowed.
  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 30, 'must be at most 720 (the approved 30-day absolute session lifetime)')
    .default(24 * 30),
  // F2.6 action policy. An owner approval is valid for this long (and only from the session lineage that gave it);
  // bounded so it can be shortened, never made open-ended. Approving always needs a password proof within the
  // re-authentication window, whatever these values are.
  ACTION_APPROVAL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  // How long a proposed action may wait before it expires unexecuted.
  ACTION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(24 * 7),
  // F2.7 operator override: comma-separated emergency switches forced OFF for this process, whatever the database says
  // (ai_responses, action_execution, permission_grants, device_enrollment). Nothing in the API can undo it. Unknown names
  // are refused at startup.
  EMERGENCY_DISABLE: z.string().optional(),

  // ---- AI provider (Phase 3). Everything is off until the owner turns it on. ----
  AI_ENABLED: flag,
  AI_PROVIDER: z.enum(['gemini']).default('gemini'),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'must be a plain model id such as gemini-3.8-flash').default(DEFAULT_GEMINI_MODEL),
  GEMINI_BASE_URL: z.string().min(1).default(DEFAULT_GEMINI_BASE_URL),
  GEMINI_TERMS_REVIEWED: flag,
  AI_REQUEST_TIMEOUT_MS: int(1000, 120_000, 30_000),
  AI_MAX_RETRIES: int(0, 3, 1),
  AI_RETRY_BACKOFF_MS: int(1, 30_000, 800),
  AI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.7),
  AI_MAX_OUTPUT_TOKENS: int(16, 8192, 2048),
  AI_CONTEXT_MAX_MESSAGES: int(1, 200, 30),
  AI_CONTEXT_MAX_CHARS: int(MESSAGE_MAX_CHARS, 200_000, 24_000),
  AI_REQUESTS_PER_MINUTE: int(1, 1000, 6),
  AI_REQUESTS_PER_DAY: int(1, 100_000, 100),
  AI_TOKENS_PER_DAY: int(1000, 100_000_000, 300_000),
  AI_QUOTA_TIMEZONE: z.string().min(1).default('America/Los_Angeles'),
});

export interface SessionKey {
  id: string;
  secret: string;
}

export interface PasswordPolicy {
  /** Iterations used for new hashes, identical on every runtime. Never lowered automatically. */
  iterations: number;
}

export interface ThrottlePolicy {
  free: number;
  windowMs: number;
  baseMs: number;
  capMs: number;
}

/** Login-throttle constants from the approved F2 v2/v2.1 design. Not environment-configurable. */
export interface AuthThrottleConfig {
  ip: ThrottlePolicy;
  account: ThrottlePolicy;
  /** F2.3: a trusted device's own bucket (used INSTEAD of the account bucket when its device is valid). */
  device: ThrottlePolicy;
  /** F2.3: recovery-code attempts per account (in addition to the IP and account buckets). */
  recovery: ThrottlePolicy;
  /**
   * threshold/windowMs: above this many admitted attempts per window the valve engages.
   * unknownDeviceSpacingMs: then, each address waits this long between attempts (F2.1, per address).
   * aggregateSpacingMs: and, F2.3 aggregate cap, attempts WITHOUT a valid trusted device are admitted at most once per
   * this interval ACROSS ALL addresses and identifiers (one atomic global slot).
   */
  global: { threshold: number; windowMs: number; unknownDeviceSpacingMs: number; aggregateSpacingMs: number };
  maxRows: number;
  cleanupEvery: number;
  idleMs: number;
}

export const AUTH_THROTTLE_DEFAULTS: AuthThrottleConfig = {
  ip: { free: 10, windowMs: 15 * 60_000, baseMs: 2_000, capMs: 60 * 60_000 },
  account: { free: 5, windowMs: 24 * 60 * 60_000, baseMs: 1_000, capMs: 15 * 60_000 },
  device: { free: 5, windowMs: 24 * 60 * 60_000, baseMs: 1_000, capMs: 15 * 60_000 },
  recovery: { free: 3, windowMs: 60 * 60_000, baseMs: 60_000, capMs: 6 * 60 * 60_000 },
  global: { threshold: 300, windowMs: 60_000, unknownDeviceSpacingMs: 5_000, aggregateSpacingMs: 1_000 },
  maxRows: 20_000,
  cleanupEvery: 50,
  idleMs: 24 * 60 * 60_000,
};

/** Session lifecycle from the approved F2.2 design. Only the absolute lifetime can be shortened by configuration. */
export interface SessionPolicy {
  absoluteMs: number;
  /** Signed out after this long without an authenticated request. */
  idleMs: number;
  /** Sensitive operations require a password proof (auth_time) within this window. */
  reauthMs: number;
  /** last_seen_at is written at most this often per session. */
  touchIntervalMs: number;
}

export const SESSION_POLICY_DEFAULTS: Omit<SessionPolicy, 'absoluteMs'> = {
  idleMs: 7 * 24 * 60 * 60_000,
  reauthMs: 10 * 60_000,
  touchIntervalMs: 60_000,
};

/** Trusted-device policy (F2 v2 §1, v2.1 §1; decisions U2 and U7 as recommended). Not environment-configurable. */
export interface DevicePolicy {
  absoluteMs: number;
  /** A device unused for this long no longer counts as trusted. */
  idleMs: number;
  /** A just-rotated device secret is still accepted (for throttling only, never rotated again) for this long. */
  graceMs: number;
  /** At most this many active devices per owner; the device unused for longest is revoked on overflow. */
  maxActive: number;
  /** This many failed sign-ins through one device within failureWindowMs revoke it automatically. */
  autoRevokeFailures: number;
  failureWindowMs: number;
}

export const DEVICE_POLICY: DevicePolicy = {
  absoluteMs: 180 * 24 * 60 * 60_000,
  idleMs: 60 * 24 * 60 * 60_000,
  graceMs: 60_000,
  maxActive: 20,
  autoRevokeFailures: 20,
  failureWindowMs: 24 * 60 * 60_000,
};

const SESSION_KEY_ID = /^[a-z0-9]{1,16}$/;

function parseKeyList(name: string, keys: string, problems: string[]): SessionKey[] {
  const parsed: SessionKey[] = [];
  for (const entry of keys.split(',')) {
    const at = entry.indexOf(':');
    const id = entry.slice(0, at).trim();
    const value = entry.slice(at + 1).trim();
    if (at < 1 || !SESSION_KEY_ID.test(id)) problems.push(`${name}: each entry must be id:secret with an id of 1-16 lowercase letters or digits`);
    else if (value.length < 32) problems.push(`${name}: the secret for key "${id}" must be at least 32 characters`);
    else if (parsed.some((k) => k.id === id)) problems.push(`${name}: key id "${id}" is listed twice`);
    else parsed.push({ id, secret: value });
  }
  return parsed;
}

/**
 * Throttle keys. THROTTLE_KEYS is required in development AND production (fail safe: the API does not start without
 * it, so a self-hosted server whose NODE_ENV defaulted to "development" cannot silently run on a throwaway key).
 * Only NODE_ENV=test may fall back to a per-process random key (reported through `ephemeral`).
 */
function parseThrottleKeys(keys: string | undefined, env: string, problems: string[], name = 'THROTTLE_KEYS', example = 't1'): { keys: SessionKey[]; ephemeral: boolean } {
  if (keys !== undefined) return { keys: parseKeyList(name, keys, problems), ephemeral: false };
  if (env !== 'test') {
    problems.push(`${name}: required (NODE_ENV=${env}); for example ${example}:<at least 32 random characters>. Run \`npm run setup\` for a local .env`);
    return { keys: [], ephemeral: false };
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  return { keys: [{ id: 'ephemeral', secret: random }], ephemeral: true };
}

/**
 * F10.1: CONTENT_WRAP_KEYS="w2:<base64url of 32 bytes>,w1:<...>". Optional. When set, every entry must be a valid id
 * and exactly 256 bits of key material (43 base64url characters); "rk" is reserved for the offline recovery key.
 */
function parseContentWrapKeys(keys: string | undefined, problems: string[]): SessionKey[] {
  if (keys === undefined) return [];
  const parsed = parseKeyList('CONTENT_WRAP_KEYS', keys, problems);
  for (const k of parsed) {
    if (k.id === 'rk') problems.push('CONTENT_WRAP_KEYS: the key id "rk" is reserved for the offline recovery key');
    if (!/^[A-Za-z0-9_-]{43}$/.test(k.secret)) problems.push(`CONTENT_WRAP_KEYS: the key "${k.id}" must be base64url of exactly 32 bytes (43 characters)`);
  }
  return parsed;
}

/** F10.11: BACKUP_KEYS, like CONTENT_WRAP_KEYS: each base64url of exactly 32 bytes; "rk" reserved. */
function parseBackupKeys(keys: string | undefined, problems: string[]): SessionKey[] {
  if (keys === undefined) return [];
  const parsed = parseKeyList('BACKUP_KEYS', keys, problems);
  for (const k of parsed) {
    if (k.id === 'rk') problems.push('BACKUP_KEYS: the key id "rk" is reserved for the offline recovery key');
    if (!/^[A-Za-z0-9_-]{43}$/.test(k.secret)) problems.push(`BACKUP_KEYS: the key "${k.id}" must be base64url of exactly 32 bytes (43 characters)`);
  }
  return parsed;
}

function parseSessionKeys(keys: string | undefined, secret: string | undefined, problems: string[]): SessionKey[] {
  if (keys !== undefined && secret !== undefined) {
    problems.push('SESSION_KEYS and SESSION_SECRET: set one, not both (move the old secret into SESSION_KEYS as v1)');
    return [];
  }
  if (keys === undefined) {
    if (secret === undefined) problems.push('SESSION_SECRET: one of SESSION_KEYS or SESSION_SECRET is required');
    return secret === undefined ? [] : [{ id: 'v1', secret }];
  }
  return parseKeyList('SESSION_KEYS', keys, problems);
}

/** F2.7 emergency switches (migration 0012). integrations and recording are not built: always off. */
export const EMERGENCY_SWITCHES = ['ai_responses', 'action_execution', 'permission_grants', 'device_enrollment', 'integrations', 'recording'] as const;
export type EmergencySwitchName = (typeof EMERGENCY_SWITCHES)[number];

function checkSecretSeparation(groups: [string, string[]][], problems: string[]): void {
  const owner = new Map<string, string>();
  for (const [name, secrets] of groups) {
    const seenHere = new Set<string>();
    for (const secret of secrets) {
      if (seenHere.has(secret)) problems.push(`${name}: the same secret is listed under two key ids`);
      seenHere.add(secret);
      const previous = owner.get(secret);
      if (previous && previous !== name) problems.push(`${name}: must not reuse a secret already used by ${previous}`);
      else owner.set(secret, name);
    }
  }
}

function parseEmergencyDisable(value: string | undefined, problems: string[]): EmergencySwitchName[] {
  if (value === undefined || value.trim() === '') return [];
  const names = value.split(',').map((n) => n.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(EMERGENCY_SWITCHES as readonly string[]).includes(n));
  if (unknown.length > 0) problems.push(`EMERGENCY_DISABLE: unknown switch name(s) ${unknown.join(', ')}; known: ${EMERGENCY_SWITCHES.join(', ')}`);
  return [...new Set(names.filter((n): n is EmergencySwitchName => (EMERGENCY_SWITCHES as readonly string[]).includes(n)))];
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  host: string;
  port: number;
  databasePath: string;
  storageDir: string;
  /** The one origin of the PWA and API (scheme://host[:port]). */
  appOrigin: string;
  /** Node only: directory of the built PWA to serve from the same origin, if configured. */
  webDistDir: string | undefined;
  /** R6: minutes between in-process proactive checks; 0: off. */
  proactiveIntervalMinutes: number;
  /** Session-token HMAC keys; index 0 is the current key. Never logged or returned. */
  sessionKeys: SessionKey[];
  session: SessionPolicy;
  /** Throttle-key HMAC keys, independent of sessionKeys; index 0 is current. Never logged or returned. */
  throttleKeys: SessionKey[];
  /** True only when NODE_ENV=test and THROTTLE_KEYS is unset (a per-process random key). */
  throttleKeysEphemeral: boolean;
  /** Trusted-device HMAC keys (F2.3), independent of the session and throttle keys; index 0 is current. */
  deviceKeys: SessionKey[];
  /** True only when NODE_ENV=test and DEVICE_KEYS is unset (a per-process random key). */
  deviceKeysEphemeral: boolean;
  /** Audit-chain HMAC keys (F2.5), independent of all other secrets; index 0 signs new entries. Never logged or returned. */
  auditKeys: SessionKey[];
  /** True only when NODE_ENV=test and AUDIT_KEYS is unset (a per-process random key). */
  auditKeysEphemeral: boolean;
  /**
   * F10.1: server wrapping keys for encryption at rest (CONTENT_WRAP_KEYS), newest first. Each is base64url of exactly
   * 32 bytes. Optional and NOT used by the application yet (no field is encrypted); validated and kept separate from
   * every other subsystem's secrets. Never logged or returned.
   */
  contentWrapKeys: SessionKey[];
  /** The deletion journal's keys and (Node) file. Empty keys or no path: the journal is unavailable, deletion refused. */
  deletionJournal: { keys: SessionKey[]; path: string | null };
  /** F10.11: backup keys (newest first) and the dedicated backup directories (null when not configured). */
  backup: { keys: SessionKey[]; dir: string | null; journalDir: string | null };
  devices: DevicePolicy;
  /** Absent: registration is refused. */
  bootstrapToken: string | undefined;
  password: PasswordPolicy;
  authThrottle: AuthThrottleConfig;
  /** F2.6: approval and action lifetimes. */
  actions: { approvalTtlMs: number; actionTtlMs: number };
  /** F2.7: emergency switches forced off by the operator (EMERGENCY_DISABLE). */
  emergencyDisabled: EmergencySwitchName[];
  ai: AiConfig;
  version: string;
}

/**
 * Parses raw environment values into typed config. Non-string values (such as
 * Cloudflare bindings in a Worker `env`) are ignored. Error messages name the
 * offending variables but never echo their values.
 */
export function loadConfig(raw: Record<string, unknown>): AppConfig {
  const strings = Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''),
  );
  const parsed = envSchema.safeParse(strings);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`);
    throw new ConfigError(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
  }
  const e = parsed.data;

  const extra: string[] = [];
  const sessionKeys = parseSessionKeys(e.SESSION_KEYS, e.SESSION_SECRET, extra);
  const baseUrl = validateBaseUrl(e.GEMINI_BASE_URL, e.NODE_ENV, extra);
  const throttle = parseThrottleKeys(e.THROTTLE_KEYS, e.NODE_ENV, extra);
  const device = parseThrottleKeys(e.DEVICE_KEYS, e.NODE_ENV, extra, 'DEVICE_KEYS', 'd1');
  const audit = parseThrottleKeys(e.AUDIT_KEYS, e.NODE_ENV, extra, 'AUDIT_KEYS', 'a1');
  const contentWrapKeys = parseContentWrapKeys(e.CONTENT_WRAP_KEYS, extra);
  const journalKeys = e.DELETION_JOURNAL_KEYS === undefined ? [] : parseKeyList('DELETION_JOURNAL_KEYS', e.DELETION_JOURNAL_KEYS, extra);
  if (e.DELETION_JOURNAL_PATH !== undefined && e.DELETION_JOURNAL_PATH !== ':memory:') {
    // Compared after normalising separators, "./" and repeated slashes ("data/x.db" and "./data//y.db" are one directory).
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/(^|\/)(\.\/)+/g, '$1');
    const dir = (p: string) => (norm(p).includes('/') ? norm(p).replace(/\/[^/]*$/, '') : '.') || '/';
    if (norm(e.DELETION_JOURNAL_PATH) === norm(e.DATABASE_PATH)) extra.push('DELETION_JOURNAL_PATH: must not be the database file (the journal is a separate database)');
    else if (dir(e.DELETION_JOURNAL_PATH) === dir(e.DATABASE_PATH)) extra.push('DELETION_JOURNAL_PATH: must be in a different directory from DATABASE_PATH (so the database backups never include it)');
  }
  const backupKeys = parseBackupKeys(e.BACKUP_KEYS, extra);
  {
    // F10.11: backup directories are dedicated: never the database's or the journal's directory, nor inside them.
    const abs = (p: string) => p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/(^|\/)(\.\/)+/g, '$1').replace(/\/$/, '');
    const parent = (p: string) => (abs(p).includes('/') ? abs(p).replace(/\/[^/]*$/, '') : '.') || '/';
    // "." (or an empty path) contains every relative path.
    const inside = (child: string, dir: string) => (abs(dir) === '.' || abs(dir) === '' ? !abs(child).startsWith('/') : abs(child) === abs(dir) || abs(child).startsWith(`${abs(dir)}/`));
    const live = [e.DATABASE_PATH ? parent(e.DATABASE_PATH) : null, e.DELETION_JOURNAL_PATH && e.DELETION_JOURNAL_PATH !== ':memory:' ? parent(e.DELETION_JOURNAL_PATH) : null].filter((d): d is string => d !== null);
    for (const [name, value] of [['BACKUP_DIR', e.BACKUP_DIR], ['JOURNAL_BACKUP_DIR', e.JOURNAL_BACKUP_DIR]] as const) {
      if (value === undefined) continue;
      if (live.some((d) => inside(value, d) || inside(d, value))) extra.push(`${name}: must be a dedicated directory outside (and not containing) the database and deletion-journal directories`);
    }
    if (e.BACKUP_DIR && e.JOURNAL_BACKUP_DIR && (inside(e.BACKUP_DIR, e.JOURNAL_BACKUP_DIR) || inside(e.JOURNAL_BACKUP_DIR, e.BACKUP_DIR))) {
      extra.push('JOURNAL_BACKUP_DIR: must be separate from BACKUP_DIR (journal backups are never stored with database backups)');
    }
  }
  // F2.7: every subsystem has its OWN secrets. A secret appearing in two subsystems (or twice in one key list) is
  // refused at startup (fail closed). Messages name variables only, never values.
  checkSecretSeparation(
    [
      [e.SESSION_KEYS !== undefined ? 'SESSION_KEYS' : 'SESSION_SECRET', sessionKeys.map((k) => k.secret)],
      ['THROTTLE_KEYS', throttle.ephemeral ? [] : throttle.keys.map((k) => k.secret)],
      ['DEVICE_KEYS', device.ephemeral ? [] : device.keys.map((k) => k.secret)],
      ['AUDIT_KEYS', audit.ephemeral ? [] : audit.keys.map((k) => k.secret)],
      ['CONTENT_WRAP_KEYS', contentWrapKeys.map((k) => k.secret)],
      ['BACKUP_KEYS', backupKeys.map((k) => k.secret)],
      ['DELETION_JOURNAL_KEYS', journalKeys.map((k) => k.secret)],
      ['BOOTSTRAP_TOKEN', e.BOOTSTRAP_TOKEN ? [e.BOOTSTRAP_TOKEN] : []],
      ['GEMINI_API_KEY', e.GEMINI_API_KEY ? [e.GEMINI_API_KEY] : []],
    ],
    extra,
  );
  const emergencyDisabled = parseEmergencyDisable(e.EMERGENCY_DISABLE, extra);
  const appOrigin = parseAppOrigin(e.APP_ORIGIN, e.NODE_ENV, extra);
  const password: PasswordPolicy = { iterations: e.PASSWORD_PBKDF2_ITERATIONS };
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: e.AI_QUOTA_TIMEZONE });
  } catch {
    extra.push('AI_QUOTA_TIMEZONE: not a valid IANA time zone');
  }
  if (extra.length > 0) throw new ConfigError(`Invalid configuration:\n  - ${extra.join('\n  - ')}`);

  const activation: AiConfig['activation'] = !e.AI_ENABLED
    ? 'disabled'
    : !e.GEMINI_API_KEY
      ? 'missing_api_key'
      : !e.GEMINI_TERMS_REVIEWED
        ? 'terms_not_reviewed'
        : 'active';

  return {
    env: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    host: e.API_HOST,
    port: e.API_PORT,
    databasePath: e.DATABASE_PATH,
    storageDir: e.STORAGE_DIR,
    appOrigin,
    webDistDir: e.WEB_DIST_DIR,
    proactiveIntervalMinutes: e.PROACTIVE_INTERVAL_MINUTES,
    sessionKeys,
    throttleKeys: throttle.keys,
    throttleKeysEphemeral: throttle.ephemeral,
    deviceKeys: device.keys,
    deviceKeysEphemeral: device.ephemeral,
    auditKeys: audit.keys,
    auditKeysEphemeral: audit.ephemeral,
    contentWrapKeys,
    deletionJournal: { keys: journalKeys, path: e.DELETION_JOURNAL_PATH ?? null },
    backup: { keys: backupKeys, dir: e.BACKUP_DIR ?? null, journalDir: e.JOURNAL_BACKUP_DIR ?? null },
    devices: { ...DEVICE_POLICY },
    session: { absoluteMs: e.SESSION_TTL_HOURS * 3_600_000, ...SESSION_POLICY_DEFAULTS },
    bootstrapToken: e.BOOTSTRAP_TOKEN,
    password,
    authThrottle: structuredClone(AUTH_THROTTLE_DEFAULTS),
    actions: { approvalTtlMs: e.ACTION_APPROVAL_TTL_SECONDS * 1000, actionTtlMs: e.ACTION_TTL_HOURS * 3_600_000 },
    emergencyDisabled,
    ai: {
      provider: e.AI_PROVIDER,
      activation,
      apiKey: e.GEMINI_API_KEY,
      model: e.GEMINI_MODEL,
      baseUrl,
      timeoutMs: e.AI_REQUEST_TIMEOUT_MS,
      maxRetries: e.AI_MAX_RETRIES,
      retryBackoffMs: e.AI_RETRY_BACKOFF_MS,
      temperature: e.AI_TEMPERATURE,
      maxOutputTokens: e.AI_MAX_OUTPUT_TOKENS,
      context: { maxMessages: e.AI_CONTEXT_MAX_MESSAGES, maxChars: e.AI_CONTEXT_MAX_CHARS },
      limits: { requestsPerMinute: e.AI_REQUESTS_PER_MINUTE, requestsPerDay: e.AI_REQUESTS_PER_DAY, tokensPerDay: e.AI_TOKENS_PER_DAY },
      quotaTimeZone: e.AI_QUOTA_TIMEZONE,
    },
    version: APP_VERSION,
  };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export const DEV_APP_ORIGIN = 'http://localhost:5173';

/**
 * The app origin, exactly as a browser sends it in the Origin header: scheme://host[:port], nothing else. https is
 * required, except plain http on a loopback host outside production (local development and the local browser tests).
 * Required in production: the CSRF check needs it, and guessing it from request headers is not safe.
 */
function parseAppOrigin(raw: string | undefined, env: string, problems: string[]): string {
  if (raw === undefined) {
    if (env === 'production') problems.push('APP_ORIGIN: required in production (for example https://pappu.example.com)');
    return DEV_APP_ORIGIN;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('APP_ORIGIN: not a valid URL');
    return raw;
  }
  if (url.origin !== raw) problems.push('APP_ORIGIN: must be an origin only (scheme://host[:port]) with no path, query or trailing slash');
  const httpsOk = url.protocol === 'https:';
  const loopbackOk = url.protocol === 'http:' && LOOPBACK.has(url.hostname) && env !== 'production';
  if (!httpsOk && !loopbackOk) problems.push('APP_ORIGIN: must be https (plain http only for a loopback host outside production)');
  return url.origin;
}

/** HTTPS only. Plain http is accepted solely for loopback and never in production (used to test against a local fake). */
function validateBaseUrl(raw: string, env: string, problems: string[]): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('GEMINI_BASE_URL: not a valid URL');
    return raw;
  }
  const httpsOk = url.protocol === 'https:';
  const loopbackOk = url.protocol === 'http:' && LOOPBACK.has(url.hostname) && env !== 'production';
  if (!httpsOk && !loopbackOk) problems.push('GEMINI_BASE_URL: must be an https URL');
  if (url.username || url.password) problems.push('GEMINI_BASE_URL: must not contain credentials');
  if (url.search || url.hash) problems.push('GEMINI_BASE_URL: must not contain a query string or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
