// F10.1: the encryption primitives (docs/ENCRYPTION.md sections 3 to 5 and 10). Synthetic data and keys generated per
// test only; nothing here touches the application database or configures a real key.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CryptoError,
  MAX_PLAINTEXT_BYTES,
  dataKeyRing,
  decryptField,
  encryptField,
  fromBase64Url,
  importDataKey,
  importIndexKey,
  indexKeyRing,
  isEncryptedValue,
  keyedHash,
  keyedHashCandidates,
  keyedHashMatches,
  randomKeyBytes,
  toBase64Url,
  type FieldContext,
} from '../src/crypto/content-crypto';
import {
  addServerCopy,
  createWrappedKeyRecord,
  decodeRecoveryKey,
  encodeRecoveryKey,
  generateRecoveryKey,
  importRecoveryWrappingKey,
  importServerWrappingKey,
  keyCheckValue,
  loadServerWrappingKeys,
  rewrapUnderNewServerKey,
  unwrapKey,
  unwrapWithRecoveryKey,
  unwrapWithServerKey,
  verifyRecoveryKey,
  wrapKey,
  type KeyMeta,
  type WrappedKeyRecord,
} from '../src/crypto/key-wrapping';
import { loadConfig } from '../src/env';
import { ConfigError } from '../src/errors';
import { AUDIT_SECRET, BOOTSTRAP, DEVICE_SECRET, SECRET, THROTTLE_SECRET } from './helpers';

const OWNER = 'owner-synthetic-0001';
const CTX: FieldContext = { table: 'memory_versions', column: 'content', rowId: 'row-synthetic-0001', ownerId: OWNER, recordVersion: 3 };
const TEXT = 'Synthetic memory: the owner prefers green tea. Ünïcödé ✓';

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(CryptoError);
    expect((error as Error).message).toBe(`encryption error: ${(error as CryptoError).code}`); // fixed text, no data
    return (error as CryptoError).code;
  }
  throw new Error('expected a CryptoError');
};

async function ring(...versions: string[]) {
  const raw = versions.map(() => randomKeyBytes());
  return { raw, ring: dataKeyRing(await Promise.all(versions.map(async (version, i) => ({ version, key: await importDataKey(raw[i]!) }))), versions[0]!) };
}

/** Flips one bit of the decoded part `index` (3 = nonce, 4 = ciphertext+tag) at byte `at` (negative: from the end). */
function flip(stored: string, index: 3 | 4, at: number): string {
  const parts = stored.split(':');
  const bytes = fromBase64Url(parts[index]!)!;
  bytes[at < 0 ? bytes.length + at : at]! ^= 0x01;
  parts[index] = toBase64Url(bytes);
  return parts.join(':');
}

afterEach(() => vi.restoreAllMocks());

describe('F10.1 field encryption: AES-256-GCM with a fresh random nonce and bound context', () => {
  it('round-trips text, including empty, Unicode and the 1 MiB limit, in the documented format', async () => {
    const { ring: r } = await ring('dk1');
    const stored = await encryptField(r, CTX, TEXT);
    expect(stored).toMatch(/^enc:v1:dk1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    expect(isEncryptedValue(stored)).toBe(true);
    expect(isEncryptedValue(TEXT)).toBe(false);
    expect(stored).not.toContain('green tea');
    expect(await decryptField(r, CTX, stored)).toBe(TEXT);
    expect(await decryptField(r, CTX, await encryptField(r, CTX, ''))).toBe('');
    const big = 'x'.repeat(MAX_PLAINTEXT_BYTES);
    expect(await decryptField(r, CTX, await encryptField(r, CTX, big))).toBe(big);
    expect(await code(encryptField(r, CTX, `${big}x`))).toBe('plaintext_too_large');
  });

  it('gives a different nonce and ciphertext every time (100,000 encryptions: a sanity check, not a proof)', async () => {
    const { ring: r } = await ring('dk1');
    const nonces = new Set<string>();
    const ciphertexts = new Set<string>();
    for (let i = 0; i < 100_000; i++) {
      const stored = await encryptField(r, CTX, 'same synthetic plaintext');
      const nonce = stored.split(':')[3]!;
      expect(fromBase64Url(nonce)!.length).toBe(12);
      nonces.add(nonce);
      ciphertexts.add(stored.split(':')[4]!);
    }
    expect(nonces.size).toBe(100_000);
    expect(ciphertexts.size).toBe(100_000);
  }, 60_000);

  it('draws each nonce from the platform random source, once per encryption, 12 bytes at a time', async () => {
    const { ring: r } = await ring('dk1');
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    for (let i = 0; i < 5; i++) await encryptField(r, CTX, TEXT);
    expect(spy).toHaveBeenCalledTimes(5);
    for (const [arg] of spy.mock.calls) expect((arg as Uint8Array).length).toBe(12);
  });

  it('a reused nonce would be caught: a fixed random source makes two encryptions identical (mutation check)', async () => {
    const { ring: r } = await ring('dk1');
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((a: Uint8Array) => a) as unknown as typeof crypto.getRandomValues);
    const a = await encryptField(r, CTX, TEXT);
    const b = await encryptField(r, CTX, TEXT);
    expect(a).toBe(b); // this is exactly what the uniqueness test above would detect
  });

  it('writes with the newest key version and still reads every older version it holds', async () => {
    const one = await ring('dk1');
    const old = await encryptField(one.ring, CTX, 'written under dk1');
    const dk2 = randomKeyBytes();
    const both = dataKeyRing([{ version: 'dk2', key: await importDataKey(dk2) }, { version: 'dk1', key: await importDataKey(one.raw[0]!) }], 'dk2');
    const fresh = await encryptField(both, CTX, 'written under dk2');
    expect(fresh.split(':')[2]).toBe('dk2');
    expect(await decryptField(both, CTX, old)).toBe('written under dk1');
    expect(await decryptField(both, CTX, fresh)).toBe('written under dk2');
  });

  it('rejects the wrong key, even under the right version label', async () => {
    const a = await ring('dk1');
    const b = await ring('dk1');
    expect(await code(decryptField(b.ring, CTX, await encryptField(a.ring, CTX, TEXT)))).toBe('authentication_failed');
  });

  it('rejects any change to the ciphertext, the authentication tag or the nonce', async () => {
    const { ring: r } = await ring('dk1');
    const stored = await encryptField(r, CTX, TEXT);
    expect(await code(decryptField(r, CTX, flip(stored, 4, 0)))).toBe('authentication_failed'); // ciphertext body
    expect(await code(decryptField(r, CTX, flip(stored, 4, -1)))).toBe('authentication_failed'); // last tag byte
    expect(await code(decryptField(r, CTX, flip(stored, 4, -16)))).toBe('authentication_failed'); // first tag byte
    expect(await code(decryptField(r, CTX, flip(stored, 3, 5)))).toBe('authentication_failed'); // nonce
    const parts = stored.split(':');
    parts[4] = toBase64Url(fromBase64Url(parts[4]!)!.slice(0, -1)); // truncated tag
    expect(['authentication_failed', 'malformed_ciphertext']).toContain(await code(decryptField(r, CTX, parts.join(':'))));
  });

  it('binds the table, column, row, owner, record version and key version (associated data)', async () => {
    const { ring: r } = await ring('dk1');
    const stored = await encryptField(r, CTX, TEXT);
    for (const other of [
      { ...CTX, table: 'life_entity_versions' },
      { ...CTX, column: 'reason' },
      { ...CTX, rowId: 'row-synthetic-0002' },
      { ...CTX, ownerId: 'owner-synthetic-0002' },
      { ...CTX, recordVersion: 4 },
      { ...CTX, recordVersion: null },
    ]) {
      expect(await code(decryptField(r, other, stored)), JSON.stringify(other)).toBe('authentication_failed');
    }
    // Relabelling the key version (same key under two names) is caught too.
    const raw = randomKeyBytes();
    const twice = dataKeyRing([{ version: 'dk1', key: await importDataKey(raw) }, { version: 'dk9', key: await importDataKey(raw) }], 'dk1');
    const relabelled = (await encryptField(twice, CTX, TEXT)).replace(':dk1:', ':dk9:');
    expect(await code(decryptField(twice, CTX, relabelled))).toBe('authentication_failed');
  });

  it('refuses malformed values, unsupported versions and invalid contexts, with no partial output', async () => {
    const { ring: r } = await ring('dk1');
    const good = await encryptField(r, CTX, TEXT);
    const [, , , nonce, body] = good.split(':');
    for (const bad of [
      TEXT,
      '',
      'enc:',
      'enc:v1',
      'enc:v1:dk1::',
      `enc:v1:dk1:${nonce}`,
      `enc:v1:DK1:${nonce}:${body}`,
      `enc:v1:dk1:${nonce}=:${body}`,
      `enc:v1:dk1:${nonce!.slice(0, 15)}:${body}`,
      `enc:v1:dk1:${nonce}:${body}+`,
      `enc:v1:dk1:${nonce}:AAAA`,
      `${good}:extra`,
      `enc:vx:dk1:${nonce}:${body}`,
    ]) {
      expect(await code(decryptField(r, CTX, bad)), bad.slice(0, 40)).toBe('malformed_ciphertext');
    }
    expect(await code(decryptField(r, CTX, good.replace('enc:v1:', 'enc:v2:')))).toBe('unsupported_format');
    for (const ctx of [
      { ...CTX, rowId: 'row\nwith-newline' },
      { ...CTX, ownerId: '' },
      { ...CTX, table: 'Memory Versions' },
      { ...CTX, column: 'content;drop' },
      { ...CTX, recordVersion: -1 },
      { ...CTX, recordVersion: 1.5 },
    ]) {
      expect(await code(encryptField(r, ctx, TEXT))).toBe('invalid_context');
    }
  });

  it('reports a key version the ring does not hold, and refuses a ring without its current version', async () => {
    const one = await ring('dk1');
    const two = await ring('dk2');
    expect(await code(decryptField(two.ring, CTX, await encryptField(one.ring, CTX, TEXT)))).toBe('unknown_key_version');
    expect(() => dataKeyRing([], 'dk1')).toThrow(CryptoError);
    await expect(importDataKey(new Uint8Array(16))).rejects.toMatchObject({ code: 'invalid_key' });
  });

  it('imports data and index keys as non-extractable: key material cannot be read back out', async () => {
    await expect(crypto.subtle.exportKey('raw', await importDataKey(randomKeyBytes()))).rejects.toThrow();
    await expect(crypto.subtle.exportKey('raw', await importIndexKey(randomKeyBytes()))).rejects.toThrow();
  });
});

describe('F10.1 keyed hashes: owner-scoped index and lookup keys, never unkeyed', () => {
  it('is deterministic for one key, and differs by owner, purpose and key', async () => {
    const ik = indexKeyRing([{ version: 'ik1', key: await importIndexKey(randomKeyBytes()) }], 'ik1');
    const other = indexKeyRing([{ version: 'ik1', key: await importIndexKey(randomKeyBytes()) }], 'ik1');
    const h = await keyedHash(ik, 'email.v1', OWNER, 'owner@example.test');
    expect(h).toMatch(/^hmac:v1:ik1:[0-9a-f]{64}$/);
    expect(await keyedHash(ik, 'email.v1', OWNER, 'owner@example.test')).toBe(h);
    expect(await keyedHash(ik, 'email.v1', 'owner-synthetic-0002', 'owner@example.test')).not.toBe(h);
    expect(await keyedHash(ik, 'memory_content.v1', OWNER, 'owner@example.test')).not.toBe(h);
    expect(await keyedHash(other, 'email.v1', OWNER, 'owner@example.test')).not.toBe(h);
    // Not an unkeyed hash: it differs from SHA-256 of the same input.
    const unkeyed = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`evie.email.v1|${OWNER}|owner@example.test`))), (b) => b.toString(16).padStart(2, '0')).join('');
    expect(h.endsWith(unkeyed)).toBe(false);
    expect(await keyedHashMatches(ik, 'email.v1', OWNER, 'owner@example.test', h)).toBe(true);
    expect(await keyedHashMatches(ik, 'email.v1', OWNER, 'other@example.test', h)).toBe(false);
    await expect(keyedHash(ik, 'no-version', OWNER, 'x')).rejects.toMatchObject({ code: 'invalid_context' });
  });

  it('supports lookups across key versions during a rotation, and names the version it used', async () => {
    const raw1 = randomKeyBytes();
    const v1 = indexKeyRing([{ version: 'ik1', key: await importIndexKey(raw1) }], 'ik1');
    const old = await keyedHash(v1, 'email.v1', OWNER, 'owner@example.test');
    const both = indexKeyRing([{ version: 'ik2', key: await importIndexKey(randomKeyBytes()) }, { version: 'ik1', key: await importIndexKey(raw1) }], 'ik2');
    const candidates = await keyedHashCandidates(both, 'email.v1', OWNER, 'owner@example.test');
    expect(candidates).toHaveLength(2);
    expect(candidates).toContain(old);
    expect(await keyedHashMatches(both, 'email.v1', OWNER, 'owner@example.test', old)).toBe(true);
    expect((await keyedHash(both, 'email.v1', OWNER, 'x')).split(':')[2]).toBe('ik2');
    await expect(keyedHashMatches(indexKeyRing([{ version: 'ik3', key: await importIndexKey(randomKeyBytes()) }], 'ik3'), 'email.v1', OWNER, 'x', old)).rejects.toMatchObject({ code: 'unknown_key_version' });
  });
});

describe('F10.1 key hierarchy: two independent wrapped copies (server key and offline recovery key)', () => {
  const META: KeyMeta = { purpose: 'dk', ownerId: OWNER, version: 'dk1' };

  async function setup() {
    const dk = randomKeyBytes();
    const w1 = await importServerWrappingKey('w1', toBase64Url(randomKeyBytes()));
    const rkRaw = generateRecoveryKey();
    const rk = await importRecoveryWrappingKey(rkRaw);
    const record = await createWrappedKeyRecord(dk, META, w1, rk);
    return { dk, w1, rkRaw, rk, record };
  }

  it('stores a server copy, an independent recovery copy and a key-check value; either copy alone recovers the key', async () => {
    const { dk, w1, rk, record } = await setup();
    expect(Object.keys(record.serverCopies)).toEqual(['w1']);
    expect(record.serverCopies.w1).toMatch(/^wrap:v1:w1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    expect(record.recoveryCopy).toMatch(/^wrap:v1:rk:/);
    expect(record.kcv).toMatch(/^[0-9a-f]{32}$/);
    expect(await unwrapWithServerKey(record, [w1])).toEqual(dk);
    expect(await unwrapWithRecoveryKey(record, rk)).toEqual(dk);
    // Independent: damaging one copy does not affect the other.
    const noServer: WrappedKeyRecord = { ...record, serverCopies: { w1: record.serverCopies.w1!.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) } };
    await expect(unwrapWithServerKey(noServer, [w1])).rejects.toBeInstanceOf(CryptoError);
    expect(await unwrapWithRecoveryKey(noServer, rk)).toEqual(dk);
    const noRecovery: WrappedKeyRecord = { ...record, recoveryCopy: record.recoveryCopy.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) };
    expect(await unwrapWithServerKey(noRecovery, [w1])).toEqual(dk);
    await expect(unwrapWithRecoveryKey(noRecovery, rk)).rejects.toBeInstanceOf(CryptoError);
  });

  it('recovers after the server wrapping key is lost, with the recovery key only, and the recovered key still decrypts old data', async () => {
    const { dk, w1, rk, record } = await setup();
    const keyRing = dataKeyRing([{ version: 'dk1', key: await importDataKey(dk) }], 'dk1');
    const stored = await encryptField(keyRing, CTX, TEXT);
    // The server wrapping key is lost: only a NEW one exists.
    const w2 = await importServerWrappingKey('w2', toBase64Url(randomKeyBytes()));
    expect(await code(unwrapWithServerKey(record, [w2]))).toBe('unknown_key_version');
    const recovered = await rewrapUnderNewServerKey(record, rk, w2);
    expect(Object.keys(recovered.serverCopies)).toEqual(['w2']);
    expect(recovered.recoveryCopy).toBe(record.recoveryCopy); // unchanged
    expect(recovered.kcv).toBe(record.kcv); // the same key, verified
    const again = await unwrapWithServerKey(recovered, [w2]);
    expect(again).toEqual(dk);
    expect(await decryptField(dataKeyRing([{ version: 'dk1', key: await importDataKey(again) }], 'dk1'), CTX, stored)).toBe(TEXT);
    void w1;
  });

  it('rotates the server wrapping key without the recovery key, keeping the old copy until it is retired', async () => {
    const { dk, w1, record } = await setup();
    const w2 = await importServerWrappingKey('w2', toBase64Url(randomKeyBytes()));
    const rotated = await addServerCopy(record, [w1], w2);
    expect(Object.keys(rotated.serverCopies).sort()).toEqual(['w1', 'w2']);
    expect(await unwrapWithServerKey(rotated, [w2])).toEqual(dk);
    expect(await unwrapWithServerKey(rotated, [w1])).toEqual(dk);
  });

  it('refuses a wrong recovery key, a wrong server key, another wrapper, and any swapped purpose, owner or version', async () => {
    const { w1, rk, record } = await setup();
    const otherRk = await importRecoveryWrappingKey(generateRecoveryKey());
    expect(await code(unwrapWithRecoveryKey(record, otherRk))).toBe('authentication_failed');
    const otherW1 = await importServerWrappingKey('w1', toBase64Url(randomKeyBytes()));
    expect(await code(unwrapWithServerKey(record, [otherW1]))).toBe('authentication_failed');
    expect(await code(unwrapKey(record.recoveryCopy, META, w1))).toBe('wrong_wrapper');
    for (const meta of [{ ...META, purpose: 'ik' as const }, { ...META, ownerId: 'owner-synthetic-0002' }, { ...META, version: 'dk2' }]) {
      expect(await code(unwrapKey(record.serverCopies.w1!, meta, w1)), JSON.stringify(meta)).toBe('authentication_failed');
      expect(await code(unwrapKey(record.recoveryCopy, meta, rk)), JSON.stringify(meta)).toBe('authentication_failed');
    }
    expect(await code(unwrapKey(record.serverCopies.w1!.replace('wrap:v1:', 'wrap:v2:'), META, w1))).toBe('unsupported_format');
    expect(await code(unwrapKey('wrap:v1:w1:short:x', META, w1))).toBe('malformed_ciphertext');
  });

  it('never lets a key version exist without its recovery copy, and checks the key-check value on every unwrap', async () => {
    const { dk, w1, rk, record } = await setup();
    await expect(createWrappedKeyRecord(dk, META, w1, w1)).rejects.toMatchObject({ code: 'invalid_key' }); // the RK slot must be the RK
    await expect(createWrappedKeyRecord(dk, META, rk, rk)).rejects.toMatchObject({ code: 'invalid_key' });
    expect(await code(unwrapWithServerKey({ ...record, recoveryCopy: '' }, [w1]))).toBe('missing_recovery_copy');
    expect(await code(unwrapWithRecoveryKey({ ...record, recoveryCopy: '' }, rk))).toBe('missing_recovery_copy');
    // A different (validly wrapped) key under the same record is caught by the key-check value.
    const impostor = await wrapKey(randomKeyBytes(), META, w1);
    expect(await code(unwrapWithServerKey({ ...record, serverCopies: { w1: impostor } }, [w1]))).toBe('key_check_failed');
  });

  it('cannot recover when both the server key and the recovery key are lost: it fails, it never claims success', async () => {
    const { record } = await setup();
    const newW = await importServerWrappingKey('w9', toBase64Url(randomKeyBytes()));
    const guessedRk = await importRecoveryWrappingKey(generateRecoveryKey());
    await expect(unwrapWithServerKey(record, [newW])).rejects.toBeInstanceOf(CryptoError);
    await expect(unwrapWithRecoveryKey(record, guessedRk)).rejects.toBeInstanceOf(CryptoError);
    await expect(rewrapUnderNewServerKey(record, guessedRk, newW)).rejects.toBeInstanceOf(CryptoError);
  });

  it('wraps with a fresh nonce each time, and the server key must be exactly 256 bits', async () => {
    const { dk, w1 } = await setup();
    expect(await wrapKey(dk, META, w1)).not.toBe(await wrapKey(dk, META, w1));
    await expect(importServerWrappingKey('w1', toBase64Url(new Uint8Array(16)))).rejects.toMatchObject({ code: 'invalid_key' });
    await expect(importServerWrappingKey('rk', toBase64Url(randomKeyBytes()))).rejects.toMatchObject({ code: 'invalid_key' });
    await expect(importServerWrappingKey('w1', 'not base64url!')).rejects.toMatchObject({ code: 'invalid_key' });
    const loaded = await loadServerWrappingKeys([{ id: 'w2', secret: toBase64Url(randomKeyBytes()) }, { id: 'w1', secret: toBase64Url(randomKeyBytes()) }]);
    expect(loaded.map((k) => k.id)).toEqual(['w2', 'w1']);
  });
});

describe('F10.1 the offline recovery key', () => {
  it('encodes 256 bits as 52 characters plus a 4-character checksum, and reads it back as typed', async () => {
    const raw = generateRecoveryKey();
    const text = await encodeRecoveryKey(raw);
    expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(await decodeRecoveryKey(text)).toEqual(raw);
    expect(await decodeRecoveryKey(text.toLowerCase().replace(/-/g, ' '))).toEqual(raw);
    expect(await decodeRecoveryKey(text.replace(/0/g, 'O').replace(/1/g, 'I'))).toEqual(raw);
  });

  it('catches typing mistakes and non-canonical forms', async () => {
    const raw = generateRecoveryKey();
    const text = (await encodeRecoveryKey(raw)).replace(/-/g, '');
    const swap = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
    let caught = 0;
    for (let i = 0; i < 52; i++) {
      try {
        await decodeRecoveryKey(swap(text, i));
      } catch (error) {
        if ((error as CryptoError).code === 'invalid_recovery_key') caught++;
      }
    }
    expect(caught).toBe(52); // every single-character change in the key part is detected
    for (const bad of ['', text.slice(0, 55), `${text}0`, text.replace(/^./, 'U')]) {
      expect(await code(decodeRecoveryKey(bad))).toBe('invalid_recovery_key');
    }
  });

  it('is checked against its key-check value before use; a different key fails', async () => {
    const raw = generateRecoveryKey();
    const kcv = await keyCheckValue(raw, 'rk', 'rk');
    await expect(verifyRecoveryKey(raw, kcv)).resolves.toBeUndefined();
    expect(await code(verifyRecoveryKey(generateRecoveryKey(), kcv))).toBe('key_check_failed');
  });
});

describe('F10.1 the encryption keys are their own subsystem', () => {
  const base = { NODE_ENV: 'test', SESSION_SECRET: SECRET, BOOTSTRAP_TOKEN: BOOTSTRAP, THROTTLE_KEYS: `t1:${THROTTLE_SECRET}`, DEVICE_KEYS: `d1:${DEVICE_SECRET}`, AUDIT_KEYS: `a1:${AUDIT_SECRET}` };
  const configError = (env: Record<string, string>) => {
    try {
      loadConfig(env);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as Error).message;
    }
    throw new Error('expected a ConfigError');
  };

  it('is optional and unused by default: the app config has no wrapping key unless one is set', () => {
    expect(loadConfig(base).contentWrapKeys).toEqual([]);
    const wk = toBase64Url(randomKeyBytes());
    expect(loadConfig({ ...base, CONTENT_WRAP_KEYS: `w1:${wk}` }).contentWrapKeys).toEqual([{ id: 'w1', secret: wk }]);
  });

  it('refuses a wrapping key that reuses any other subsystem secret, or is listed twice', () => {
    // Secrets of exactly 43 base64url characters, so only the separation rule can fail.
    const shared = 'A'.repeat(43);
    for (const [name, env] of [
      ['AUDIT_KEYS', { AUDIT_KEYS: `a1:${shared}` }],
      ['DEVICE_KEYS', { DEVICE_KEYS: `d1:${shared}` }],
      ['THROTTLE_KEYS', { THROTTLE_KEYS: `t1:${shared}` }],
      ['SESSION_SECRET', { SESSION_SECRET: shared }],
      ['BOOTSTRAP_TOKEN', { BOOTSTRAP_TOKEN: shared }],
    ] as const) {
      const message = configError({ ...base, ...env, CONTENT_WRAP_KEYS: `w1:${shared}` });
      expect(message, name).toMatch(/must not reuse a secret already used by/);
      expect(message).not.toContain(shared); // names, never values
    }
    expect(configError({ ...base, CONTENT_WRAP_KEYS: `w2:${shared},w1:${shared}` })).toMatch(/CONTENT_WRAP_KEYS: the same secret is listed under two key ids/);
  });

  it('refuses malformed wrapping keys and the reserved recovery id', () => {
    expect(configError({ ...base, CONTENT_WRAP_KEYS: `w1:${'x'.repeat(40)}` })).toMatch(/CONTENT_WRAP_KEYS: the key "w1" must be base64url of exactly 32 bytes/);
    expect(configError({ ...base, CONTENT_WRAP_KEYS: `w1:${'x'.repeat(44)}` })).toMatch(/exactly 32 bytes/);
    expect(configError({ ...base, CONTENT_WRAP_KEYS: `rk:${toBase64Url(randomKeyBytes())}` })).toMatch(/"rk" is reserved/);
    expect(configError({ ...base, CONTENT_WRAP_KEYS: `W1:${toBase64Url(randomKeyBytes())}` })).toMatch(/CONTENT_WRAP_KEYS: each entry must be id:secret/);
  });

  it('keeps data, index and lookup keys apart: a wrapped key of one purpose never unwraps as another', async () => {
    const w1 = await importServerWrappingKey('w1', toBase64Url(randomKeyBytes()));
    const rk = await importRecoveryWrappingKey(generateRecoveryKey());
    const ikRecord = await createWrappedKeyRecord(randomKeyBytes(), { purpose: 'ik', ownerId: OWNER, version: 'ik1' }, w1, rk);
    for (const purpose of ['dk', 'lk'] as const) {
      expect(await code(unwrapKey(ikRecord.serverCopies.w1!, { purpose, ownerId: OWNER, version: 'ik1' }, w1))).toBe('authentication_failed');
    }
    expect(await keyCheckValue(fromBase64Url(toBase64Url(new Uint8Array(32).fill(7)))!, 'dk', 'v1')).not.toBe(await keyCheckValue(new Uint8Array(32).fill(7), 'ik', 'v1'));
  });
});
