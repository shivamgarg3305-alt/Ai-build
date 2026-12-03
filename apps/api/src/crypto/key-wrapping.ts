// F10.1: the key hierarchy (docs/ENCRYPTION.md, sections 3 and 10). PRIMITIVES ONLY: nothing here is called by the
// application, nothing is stored, and no real key is generated or configured.
//
//   wrapping key (WK)   server-held (CONTENT_WRAP_KEYS, versioned w1, w2, ...). Only wraps; never encrypts data.
//   recovery key (RK)   256 bits, offline, held by the owner on paper. Wrapper id "rk". Never stored by EVIE.
//   wrapped keys        each owner's DK, IK and LK versions, each wrapped TWICE, independently: once under a WK and
//                       once under the RK. Either copy alone recovers the key. A record cannot be created without
//                       both (the "no key version without its RK copy" invariant).
//   wrap format         wrap:v1:<wrapper id>:<base64url nonce, 12 bytes>:<base64url ciphertext + tag>
//                       AES-256-GCM, fresh random nonce, associated data
//                       "evie.key-wrap.v1|<purpose>|<owner id>|<key version>|<wrapper id>", so a wrapped key cannot be
//                       swapped between purposes, owners, versions or wrappers.
//   key-check value     HMAC-SHA-256(key, "evie.key-check.v1|<purpose>|<version>"), first 16 bytes, hex. Verifies a
//                       recovered key (and a typed RK) without touching any personal data.
//
// The encryption keys are a separate subsystem: they share nothing with the session, throttle, device, audit or
// bootstrap secrets (CONTENT_WRAP_KEYS is in the startup reuse check, env.ts).
import { CryptoError, KEY_VERSION, constantTimeEqual, fromBase64Url, randomKeyBytes, toBase64Url, toHex, type CryptoKey } from './content-crypto';

export type KeyPurpose = 'dk' | 'ik' | 'lk';
export const KEY_PURPOSES: readonly KeyPurpose[] = ['dk', 'ik', 'lk'];

export interface KeyMeta {
  purpose: KeyPurpose;
  ownerId: string;
  version: string;
}

/** A key that wraps other keys: a server WK version, or the offline RK (id "rk"). */
export interface Wrapper {
  id: string;
  key: CryptoKey;
}

const utf8 = new TextEncoder();
const OWNER_ID = /^[\x21-\x7e]{1,200}$/;
const WRAP_FORMAT = /^wrap:v1:([a-z0-9]{1,16}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;
export const RECOVERY_WRAPPER_ID = 'rk';

function checkMeta(meta: KeyMeta): void {
  if (!(KEY_PURPOSES as readonly string[]).includes(meta.purpose) || !OWNER_ID.test(meta.ownerId) || !KEY_VERSION.test(meta.version)) throw new CryptoError('invalid_context');
}

const wrapAad = (meta: KeyMeta, wrapperId: string) => utf8.encode(['evie.key-wrap.v1', meta.purpose, meta.ownerId, meta.version, wrapperId].join('|'));

async function importWrapper(id: string, raw: Uint8Array): Promise<Wrapper> {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new CryptoError('invalid_key');
  return { id, key: await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']) };
}

/** A server wrapping key version from its configured text (base64url of exactly 32 bytes). */
export async function importServerWrappingKey(id: string, secret: string): Promise<Wrapper> {
  if (!KEY_VERSION.test(id) || id === RECOVERY_WRAPPER_ID) throw new CryptoError('invalid_key');
  const raw = fromBase64Url(secret);
  if (!raw || raw.length !== 32) throw new CryptoError('invalid_key');
  return importWrapper(id, raw);
}

/** The configured server wrapping keys, newest (current) first, in configuration order. */
export async function loadServerWrappingKeys(configured: readonly { id: string; secret: string }[]): Promise<Wrapper[]> {
  const out: Wrapper[] = [];
  for (const k of configured) out.push(await importServerWrappingKey(k.id, k.secret));
  return out;
}

/** The offline recovery key as a wrapper (from its 32 decoded bytes). */
export const importRecoveryWrappingKey = (raw: Uint8Array) => importWrapper(RECOVERY_WRAPPER_ID, raw);

/** Wraps a 32-byte key under a wrapper, with a fresh random nonce and the binding associated data. */
export async function wrapKey(raw: Uint8Array, meta: KeyMeta, wrapper: Wrapper): Promise<string> {
  checkMeta(meta);
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new CryptoError('invalid_key');
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: wrapAad(meta, wrapper.id), tagLength: 128 }, wrapper.key, raw));
  return `wrap:v1:${wrapper.id}:${toBase64Url(nonce)}:${toBase64Url(sealed)}`;
}

/** Unwraps a key with exactly the wrapper it names. Refuses another wrapper, a malformed value, or any tampering. */
export async function unwrapKey(wrapped: string, meta: KeyMeta, wrapper: Wrapper): Promise<Uint8Array> {
  checkMeta(meta);
  if (typeof wrapped !== 'string' || !wrapped.startsWith('wrap:')) throw new CryptoError('malformed_ciphertext');
  if (!wrapped.startsWith('wrap:v1:')) throw new CryptoError(/^wrap:v\d+:/.test(wrapped) ? 'unsupported_format' : 'malformed_ciphertext');
  const match = WRAP_FORMAT.exec(wrapped);
  if (!match) throw new CryptoError('malformed_ciphertext');
  if (match[1] !== wrapper.id) throw new CryptoError('wrong_wrapper');
  const nonce = fromBase64Url(match[2]!);
  const sealed = fromBase64Url(match[3]!);
  if (!nonce || nonce.length !== 12 || !sealed || sealed.length < 16) throw new CryptoError('malformed_ciphertext');
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: wrapAad(meta, wrapper.id), tagLength: 128 }, wrapper.key, sealed));
  } catch {
    throw new CryptoError('authentication_failed');
  }
  if (raw.length !== 32) throw new CryptoError('invalid_key');
  return raw;
}

/** The key-check value of a key (or of the RK, purpose and version "rk"). Reveals nothing useful about the key. */
export async function keyCheckValue(raw: Uint8Array, purpose: KeyPurpose | 'rk', version: string): Promise<string> {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new CryptoError('invalid_key');
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(`evie.key-check.v1|${purpose}|${version}`))).slice(0, 16));
}

async function verifyKeyCheck(raw: Uint8Array, purpose: KeyPurpose | 'rk', version: string, expected: string): Promise<void> {
  if (!constantTimeEqual(await keyCheckValue(raw, purpose, version), expected)) throw new CryptoError('key_check_failed');
}

// ---- wrapped key records: two independent copies ------------------------------------------------------------------

/** One owner's key version, as it would be stored: a server copy, the independent recovery copy, and its KCV. */
export interface WrappedKeyRecord extends KeyMeta {
  /** wrapper id (w1, w2, ...) -> wrapped key. The current WK's copy is always present. */
  serverCopies: Readonly<Record<string, string>>;
  /** The copy wrapped under the offline recovery key. Required: no key version exists without it. */
  recoveryCopy: string;
  kcv: string;
}

/**
 * Wraps a key version under the current server WK AND the RK. Both copies are required, so a key version can never
 * exist without its recovery copy. The RK must be present (in a future host-side ceremony, typed by the owner).
 */
export async function createWrappedKeyRecord(raw: Uint8Array, meta: KeyMeta, serverKey: Wrapper, recoveryKey: Wrapper): Promise<WrappedKeyRecord> {
  if (serverKey.id === RECOVERY_WRAPPER_ID || recoveryKey.id !== RECOVERY_WRAPPER_ID) throw new CryptoError('invalid_key');
  return {
    ...meta,
    serverCopies: { [serverKey.id]: await wrapKey(raw, meta, serverKey) },
    recoveryCopy: await wrapKey(raw, meta, recoveryKey),
    kcv: await keyCheckValue(raw, meta.purpose, meta.version),
  };
}

/** Normal path: unwrap with a configured server WK (any version the record has a copy for), then verify the KCV. */
export async function unwrapWithServerKey(record: WrappedKeyRecord, serverKeys: readonly Wrapper[]): Promise<Uint8Array> {
  if (!record.recoveryCopy) throw new CryptoError('missing_recovery_copy');
  for (const wk of serverKeys) {
    const copy = record.serverCopies[wk.id];
    if (!copy) continue;
    const raw = await unwrapKey(copy, record, wk);
    await verifyKeyCheck(raw, record.purpose, record.version, record.kcv);
    return raw;
  }
  throw new CryptoError('unknown_key_version');
}

/** Recovery path: unwrap with the offline RK ONLY (no server key involved), then verify the KCV. */
export async function unwrapWithRecoveryKey(record: WrappedKeyRecord, recoveryKey: Wrapper): Promise<Uint8Array> {
  if (!record.recoveryCopy) throw new CryptoError('missing_recovery_copy');
  const raw = await unwrapKey(record.recoveryCopy, record, recoveryKey);
  await verifyKeyCheck(raw, record.purpose, record.version, record.kcv);
  return raw;
}

/**
 * Installing a replacement server WK after the old one was lost (ENCRYPTION.md section 10): unwrap with the RK, verify,
 * and add a copy under the new WK. The recovery copy and the KCV are unchanged; the key itself is the same key, so no
 * encrypted value or keyed hash changes.
 */
export async function rewrapUnderNewServerKey(record: WrappedKeyRecord, recoveryKey: Wrapper, newServerKey: Wrapper): Promise<WrappedKeyRecord> {
  if (newServerKey.id === RECOVERY_WRAPPER_ID) throw new CryptoError('invalid_key');
  const raw = await unwrapWithRecoveryKey(record, recoveryKey);
  return { ...record, serverCopies: { [newServerKey.id]: await wrapKey(raw, record, newServerKey) } };
}

/** Server WK rotation (no RK needed): unwrap with a configured WK, add a copy under the new WK, keep the old ones. */
export async function addServerCopy(record: WrappedKeyRecord, serverKeys: readonly Wrapper[], newServerKey: Wrapper): Promise<WrappedKeyRecord> {
  const raw = await unwrapWithServerKey(record, serverKeys);
  return { ...record, serverCopies: { ...record.serverCopies, [newServerKey.id]: await wrapKey(raw, record, newServerKey) } };
}

// ---- recovery key encoding -----------------------------------------------------------------------------------------

/** Base32 without I, L, O, U (as the sign-in recovery codes), so it is easy to read and type. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function base32(bytes: Uint8Array, chars: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.slice(0, chars);
}

/** A fresh 256-bit recovery key. For the future host-side setup ceremony and for tests; the app never calls it. */
export const generateRecoveryKey = (): Uint8Array => randomKeyBytes();

async function checksum(raw: Uint8Array): Promise<string> {
  // Error detection for typing mistakes only (not a security mechanism): 20 bits of SHA-256.
  return base32(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).slice(0, 3), 4);
}

/** 52 base32 characters (256 bits) + a 4-character checksum, in groups of 4 separated by "-". */
export async function encodeRecoveryKey(raw: Uint8Array): Promise<string> {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new CryptoError('invalid_key');
  return (base32(raw, 52) + (await checksum(raw))).match(/.{4}/g)!.join('-');
}

/** Parses a typed recovery key: case-insensitive, spaces and dashes ignored, O read as 0 and I or L as 1. */
export async function decodeRecoveryKey(text: string): Promise<Uint8Array> {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== 56 || ![...clean].every((c) => ALPHABET.includes(c))) throw new CryptoError('invalid_recovery_key');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean.slice(0, 52)) {
    value = (value << 5) | ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  // 52 characters carry 260 bits: the last 4 must be zero, so every key has exactly one written form.
  if (out.length !== 32 || value !== 0) throw new CryptoError('invalid_recovery_key');
  const raw = new Uint8Array(out);
  if (!constantTimeEqual(await checksum(raw), clean.slice(52))) throw new CryptoError('invalid_recovery_key');
  return raw;
}

/** Checks a typed RK against its stored key-check value before it is used for anything (ENCRYPTION.md section 10). */
export async function verifyRecoveryKey(raw: Uint8Array, storedKcv: string): Promise<void> {
  await verifyKeyCheck(raw, 'rk', 'rk', storedKcv);
}
