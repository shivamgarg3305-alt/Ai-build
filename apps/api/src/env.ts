import { MESSAGE_MAX_CHARS } from '@assistant/shared';
import { z } from 'zod';
import { DEFAULT_GEMINI_BASE_URL, DEFAULT_GEMINI_MODEL, type AiConfig } from './ai/config';
import { APP_VERSION } from './version';
import { ConfigError } from './errors';

const csv = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);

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
  CORS_ORIGINS: csv.default(['http://localhost:5173']),
  // Session-token HMAC keys. SESSION_KEYS="id:secret,id:secret" (the FIRST is current; the others only verify
  // existing sessions until removed). SESSION_SECRET alone is the legacy single key, exposed as key id "v1".
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  SESSION_KEYS: z.string().min(1).optional(),
  // Throttle-key HMAC keys, INDEPENDENT of the session keys: THROTTLE_KEYS="id:secret,id:secret" (the FIRST is
  // current; older keys keep existing throttle records reachable during rotation). Required in every environment
  // except NODE_ENV=test.
  THROTTLE_KEYS: z.string().min(1).optional(),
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
  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 90)
    .default(24 * 30),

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

/** Login-throttle constants from the approved F2 v2/v2.1 design. Not environment-configurable. */
export interface AuthThrottleConfig {
  ip: { free: number; windowMs: number; baseMs: number; capMs: number };
  account: { free: number; windowMs: number; baseMs: number; capMs: number };
  global: { threshold: number; windowMs: number; unknownDeviceSpacingMs: number };
  maxRows: number;
  cleanupEvery: number;
  idleMs: number;
}

export const AUTH_THROTTLE_DEFAULTS: AuthThrottleConfig = {
  ip: { free: 10, windowMs: 15 * 60_000, baseMs: 2_000, capMs: 60 * 60_000 },
  account: { free: 5, windowMs: 24 * 60 * 60_000, baseMs: 1_000, capMs: 15 * 60_000 },
  global: { threshold: 300, windowMs: 60_000, unknownDeviceSpacingMs: 5_000 },
  maxRows: 20_000,
  cleanupEvery: 50,
  idleMs: 24 * 60 * 60_000,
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
function parseThrottleKeys(keys: string | undefined, env: string, problems: string[]): { keys: SessionKey[]; ephemeral: boolean } {
  if (keys !== undefined) return { keys: parseKeyList('THROTTLE_KEYS', keys, problems), ephemeral: false };
  if (env !== 'test') {
    problems.push(`THROTTLE_KEYS: required (NODE_ENV=${env}); for example t1:<at least 32 random characters>. Run \`npm run setup\` for a local .env`);
    return { keys: [], ephemeral: false };
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  return { keys: [{ id: 'ephemeral', secret: random }], ephemeral: true };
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

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  host: string;
  port: number;
  databasePath: string;
  storageDir: string;
  corsOrigins: string[];
  /** Session-token HMAC keys; index 0 is the current key. Never logged or returned. */
  sessionKeys: SessionKey[];
  sessionTtlHours: number;
  /** Throttle-key HMAC keys, independent of sessionKeys; index 0 is current. Never logged or returned. */
  throttleKeys: SessionKey[];
  /** True only when NODE_ENV=test and THROTTLE_KEYS is unset (a per-process random key). */
  throttleKeysEphemeral: boolean;
  /** Absent: registration is refused. */
  bootstrapToken: string | undefined;
  password: PasswordPolicy;
  authThrottle: AuthThrottleConfig;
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
    corsOrigins: e.CORS_ORIGINS,
    sessionKeys,
    throttleKeys: throttle.keys,
    throttleKeysEphemeral: throttle.ephemeral,
    sessionTtlHours: e.SESSION_TTL_HOURS,
    bootstrapToken: e.BOOTSTRAP_TOKEN,
    password,
    authThrottle: structuredClone(AUTH_THROTTLE_DEFAULTS),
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
