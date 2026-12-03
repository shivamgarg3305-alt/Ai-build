// PBKDF2-SHA256 through WebCrypto, which behaves identically on Node and Workers.
//
// Stored formats:
//   v2 (F2.1):  pbkdf2-sha256$v2$<iterations>$<salt b64>$<hash b64>
//   legacy:     pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>        (still verified; upgraded on next sign-in)
// New hashes use the configured policy (default 600,000 iterations, OWASP 2023 guidance for PBKDF2-HMAC-SHA256),
// the SAME on every runtime. If a runtime refuses a derivation (for example a platform iteration cap; workerd has an
// intentional cap whose production value is not verified here), PasswordRuntimeError is thrown: the request fails
// loudly as "authentication unavailable", never silently as a wrong password, and the count is never lowered.
const encoder = new TextEncoder();
const SALT_BYTES = 16;
const HASH_BITS = 256;
/** Upper bound accepted from a stored hash, so a corrupted value cannot cost unbounded CPU. */
const MAX_STORED_ITERATIONS = 10_000_000;

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

/** The runtime refused or failed a PBKDF2 derivation. Never treated as a wrong password. */
export class PasswordRuntimeError extends Error {
  constructor(readonly iterations: number, cause: unknown) {
    super(`PBKDF2 derivation failed in this runtime (iterations ${iterations}): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'PasswordRuntimeError';
  }
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, HASH_BITS);
    return new Uint8Array(bits);
  } catch (error) {
    throw new PasswordRuntimeError(iterations, error);
  }
}

/** Compares every byte regardless of where the first difference is (no early exit). */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export interface ParsedHash {
  format: 'v2' | 'legacy';
  iterations: number;
  salt: string;
  hash: string;
}

export function parseHash(stored: string): ParsedHash | null {
  const parts = stored.split('$');
  let format: ParsedHash['format'];
  let iterations: string | undefined, salt: string | undefined, hash: string | undefined;
  if (parts.length === 5 && parts[0] === 'pbkdf2-sha256' && parts[1] === 'v2') {
    format = 'v2';
    [, , iterations, salt, hash] = parts;
  } else if (parts.length === 4 && parts[0] === 'pbkdf2-sha256') {
    format = 'legacy';
    [, iterations, salt, hash] = parts;
  } else return null;
  const count = Number(iterations);
  if (!Number.isInteger(count) || count < 1 || count > MAX_STORED_ITERATIONS || !salt || !hash) return null;
  return { format, iterations: count, salt, hash };
}

/** Returns a v2 hash with the given iteration count. */
export async function hashPassword(password: string, iterations: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, iterations);
  return `pbkdf2-sha256$v2$${iterations}$${toBase64(salt)}$${toBase64(hash)}`;
}

export interface VerifyResult {
  ok: boolean;
  /** True when the password was correct but the stored hash is legacy-format or below the current policy. */
  needsRehash: boolean;
  parsed: ParsedHash | null;
}

export async function verifyPassword(password: string, stored: string, policyIterations: number): Promise<VerifyResult> {
  const parsed = parseHash(stored);
  if (!parsed) return { ok: false, needsRehash: false, parsed: null };
  let salt: Uint8Array<ArrayBuffer>, expected: Uint8Array;
  try {
    salt = fromBase64(parsed.salt);
    expected = fromBase64(parsed.hash);
  } catch {
    return { ok: false, needsRehash: false, parsed }; // malformed stored data: no match
  }
  // A runtime refusal propagates as PasswordRuntimeError (it is not a wrong password).
  const actual = await derive(password, salt, parsed.iterations);
  const ok = timingSafeEqual(actual, expected);
  return { ok, needsRehash: ok && (parsed.format !== 'v2' || parsed.iterations < policyIterations), parsed };
}

// Verified against when the email is unknown, so an unknown email costs the same PBKDF2 work as a known one.
const decoys = new Map<number, Promise<string>>();
export function decoyHash(iterations: number): Promise<string> {
  let decoy = decoys.get(iterations);
  if (!decoy) {
    decoy = hashPassword(crypto.randomUUID(), iterations);
    decoy.catch(() => decoys.delete(iterations)); // a refused derivation is not cached
    decoys.set(iterations, decoy);
  }
  return decoy;
}
