// F10.1: field encryption and keyed hashes (docs/ENCRYPTION.md, sections 3 to 5). PRIMITIVES ONLY: nothing in the
// application calls these yet, no column is encrypted, and no key is generated or configured by the app.
//
//   field encryption   AES-256-GCM (WebCrypto), 128-bit tag, a FRESH 96-bit nonce from crypto.getRandomValues for
//                      every single encryption. Never a counter, a timestamp, a row id or anything derived from content.
//                      Random nonces avoid collisions with overwhelming probability, not with mathematical certainty;
//                      the rotation threshold in ENCRYPTION.md section 5 keeps that probability negligible.
//   stored form        enc:v1:<DK version>:<base64url nonce, 12 bytes>:<base64url ciphertext + tag>
//   associated data    evie.field.v1 \n table \n column \n row id \n owner id \n record version or "-" \n DK version
//                      so a ciphertext moved to another row, column, record version, owner or key version fails.
//   keyed hashes       HMAC-SHA-256 under an owner-scoped index or lookup key:
//                      hmac:v1:<key version>:<hex>, over "evie.<purpose>|<owner id>|<value>" (purpose like "email.v1").
//
// Failures are CryptoError with a code and a fixed message: never the plaintext, the ciphertext or any key material.
// No custom cryptography: only AES-GCM, HMAC-SHA-256 and the platform's random source, all from WebCrypto (available
// identically on Node and Cloudflare Workers; Workers behaviour is NOT verified here).

export type CryptoErrorCode =
  | 'malformed_ciphertext'
  | 'unsupported_format'
  | 'unknown_key_version'
  | 'authentication_failed'
  | 'invalid_context'
  | 'plaintext_too_large'
  | 'invalid_key'
  | 'key_check_failed'
  | 'wrong_wrapper'
  | 'invalid_recovery_key'
  | 'missing_recovery_copy'
  // F10.2: the persistent key hierarchy (key-store.ts).
  | 'not_initialised'
  | 'already_initialised'
  | 'no_wrapping_key'
  | 'no_usable_server_copy'
  | 'inconsistent_key_records'
  | 'canary_failed'
  | 'key_conflict'
  | 'wrapping_key_in_use';

/** A refused cryptographic operation. The message is fixed per code and never contains data or keys. */
export class CryptoError extends Error {
  constructor(readonly code: CryptoErrorCode) {
    super(`encryption error: ${code}`);
    this.name = 'CryptoError';
  }
}

/** The platform's WebCrypto key type (the API's TypeScript setup has no DOM library, so it is derived). */
export type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

// ---- encoding -----------------------------------------------------------------------------------------------------

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Strict: only the base64url alphabet, no padding, and canonical (re-encoding gives the same text). */
export function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  let binary: string;
  try {
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return toBase64Url(bytes) === text ? bytes : null;
}

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** Constant-time comparison of two strings of equal length (lengths are not secret here). */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** 32 fresh random bytes (a 256-bit key) from the platform's cryptographically secure source. */
export function randomKeyBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// ---- keys and key rings -------------------------------------------------------------------------------------------

/** Key version ids: 1 to 16 lowercase letters or digits (as for every other EVIE key set), e.g. dk1, ik2. */
export const KEY_VERSION = /^[a-z0-9]{1,16}$/;

export interface KeyRing {
  /** The version new writes use. */
  current: string;
  keys: ReadonlyMap<string, CryptoKey>;
}

function ringOf(entries: readonly { version: string; key: CryptoKey }[], current: string): KeyRing {
  const keys = new Map<string, CryptoKey>();
  for (const { version, key } of entries) {
    if (!KEY_VERSION.test(version) || keys.has(version)) throw new CryptoError('invalid_key');
    keys.set(version, key);
  }
  if (!keys.has(current)) throw new CryptoError('unknown_key_version');
  return { current, keys };
}

function requireKeyBytes(raw: Uint8Array): void {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new CryptoError('invalid_key');
}

/** A data key (DK) as a NON-extractable AES-256-GCM key: once imported it cannot be read back out. */
export async function importDataKey(raw: Uint8Array): Promise<CryptoKey> {
  requireKeyBytes(raw);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** An index key (IK) or lookup key (LK) as a NON-extractable HMAC-SHA-256 key. */
export async function importIndexKey(raw: Uint8Array): Promise<CryptoKey> {
  requireKeyBytes(raw);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export const dataKeyRing = (entries: readonly { version: string; key: CryptoKey }[], current: string) => ringOf(entries, current);
export const indexKeyRing = (entries: readonly { version: string; key: CryptoKey }[], current: string) => ringOf(entries, current);

// ---- field encryption ---------------------------------------------------------------------------------------------

/** Where a value lives. Every part is bound into the associated data. */
export interface FieldContext {
  table: string;
  column: string;
  rowId: string;
  ownerId: string;
  /** The record version the value belongs to (memory and life versions), or null for unversioned rows. */
  recordVersion: number | null;
}

/** 1 MiB of UTF-8 plaintext per value (ENCRYPTION.md section 4). */
export const MAX_PLAINTEXT_BYTES = 1024 * 1024;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,63}$/;
// Ids are opaque, but must be unambiguous inside the newline-separated associated data.
const OPAQUE_ID = /^[\x21-\x7e]{1,200}$/;
const FIELD_FORMAT = /^enc:v1:([a-z0-9]{1,16}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;

function fieldAad(ctx: FieldContext, keyVersion: string): Uint8Array {
  const versionOk = ctx.recordVersion === null || (Number.isSafeInteger(ctx.recordVersion) && ctx.recordVersion >= 0);
  if (!IDENTIFIER.test(ctx.table) || !IDENTIFIER.test(ctx.column) || !OPAQUE_ID.test(ctx.rowId) || !OPAQUE_ID.test(ctx.ownerId) || !versionOk) {
    throw new CryptoError('invalid_context');
  }
  return utf8.encode(['evie.field.v1', ctx.table, ctx.column, ctx.rowId, ctx.ownerId, ctx.recordVersion === null ? '-' : String(ctx.recordVersion), keyVersion].join('\n'));
}

/** True when a stored value is in the encrypted form (any version); used to tell plaintext and ciphertext apart. */
export const isEncryptedValue = (stored: string) => stored.startsWith('enc:');

/** Encrypts one field with the ring's current data key and a fresh random nonce. */
export async function encryptField(ring: KeyRing, ctx: FieldContext, plaintext: string): Promise<string> {
  const key = ring.keys.get(ring.current);
  if (!key) throw new CryptoError('unknown_key_version');
  const data = utf8.encode(plaintext);
  if (data.length > MAX_PLAINTEXT_BYTES) throw new CryptoError('plaintext_too_large');
  const aad = fieldAad(ctx, ring.current);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, data));
  return `enc:v1:${ring.current}:${toBase64Url(nonce)}:${toBase64Url(sealed)}`;
}

/**
 * Decrypts one field. Refuses, with a CryptoError and never partial output: anything not in the exact v1 form
 * (malformed_ciphertext), another format version (unsupported_format), a key version the ring does not hold
 * (unknown_key_version), and any ciphertext, tag, nonce or context that does not authenticate (authentication_failed).
 */
export async function decryptField(ring: KeyRing, ctx: FieldContext, stored: string): Promise<string> {
  if (typeof stored !== 'string' || !stored.startsWith('enc:')) throw new CryptoError('malformed_ciphertext');
  if (!stored.startsWith('enc:v1:')) throw new CryptoError(/^enc:v\d+:/.test(stored) ? 'unsupported_format' : 'malformed_ciphertext');
  const match = FIELD_FORMAT.exec(stored);
  if (!match) throw new CryptoError('malformed_ciphertext');
  const [, version, nonceText, sealedText] = match as unknown as [string, string, string, string];
  const nonce = fromBase64Url(nonceText);
  const sealed = fromBase64Url(sealedText);
  if (!nonce || nonce.length !== 12 || !sealed || sealed.length < 16) throw new CryptoError('malformed_ciphertext');
  const key = ring.keys.get(version);
  if (!key) throw new CryptoError('unknown_key_version');
  const aad = fieldAad(ctx, version);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, sealed);
  } catch {
    throw new CryptoError('authentication_failed');
  }
  try {
    return strictUtf8.decode(plain);
  } catch {
    throw new CryptoError('malformed_ciphertext');
  }
}

// ---- keyed hashes (index key / lookup key) ------------------------------------------------------------------------

/** "email.v1", "memory_content.v1", "payload.v2": a purpose with its own version. */
const PURPOSE = /^[a-z][a-z0-9_]{0,47}\.v[0-9]{1,4}$/;
const KEYED_HASH = /^hmac:v1:([a-z0-9]{1,16}):([0-9a-f]{64})$/;

async function hmac(key: CryptoKey, purpose: string, ownerId: string, value: string): Promise<string> {
  if (!PURPOSE.test(purpose) || !OPAQUE_ID.test(ownerId)) throw new CryptoError('invalid_context');
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(`evie.${purpose}|${ownerId}|${value}`))));
}

/** A keyed hash under the ring's current (owner-scoped) key. Never an unkeyed hash. */
export async function keyedHash(ring: KeyRing, purpose: string, ownerId: string, value: string): Promise<string> {
  const key = ring.keys.get(ring.current);
  if (!key) throw new CryptoError('unknown_key_version');
  return `hmac:v1:${ring.current}:${await hmac(key, purpose, ownerId, value)}`;
}

/** Every keyed hash of the value under each key version the ring holds (lookups during a key rotation). */
export async function keyedHashCandidates(ring: KeyRing, purpose: string, ownerId: string, value: string): Promise<string[]> {
  const out: string[] = [];
  for (const [version, key] of ring.keys) out.push(`hmac:v1:${version}:${await hmac(key, purpose, ownerId, value)}`);
  return out;
}

/** Whether a stored keyed hash matches the value (constant-time; the stored value names its key version). */
export async function keyedHashMatches(ring: KeyRing, purpose: string, ownerId: string, value: string, stored: string): Promise<boolean> {
  const match = KEYED_HASH.exec(stored);
  if (!match) throw new CryptoError('malformed_ciphertext');
  const key = ring.keys.get(match[1]!);
  if (!key) throw new CryptoError('unknown_key_version');
  return constantTimeEqual(match[2]!, await hmac(key, purpose, ownerId, value));
}
