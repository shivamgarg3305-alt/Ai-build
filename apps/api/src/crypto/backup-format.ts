// F10.11: the backup file format (docs/ENCRYPTION.md section 11, "Backups"). Synthetic data only until decision 2.
//
//   keys       BACKUP_KEYS versions (32 random bytes each), separate from every content key. From each, HKDF derives an
//              AES-256-GCM file key and an HMAC-SHA-256 manifest key. Each version also has a RECOVERY COPY: the key
//              wrapped under the offline recovery key (AES-256-GCM, bound to its version), with a key-check value, so a
//              backup can be opened with the recovery key alone when BACKUP_KEYS is lost.
//   files      encrypted in 1 MiB chunks: [u32 length][12-byte nonce][ciphertext + tag]. Each chunk's associated data
//              binds the backup id, the file name, the chunk index and whether it is the final chunk, so truncation,
//              reordering, splicing between files or backups and trailing data are all detected.
//   manifest   canonical JSON (keys sorted) authenticated by HMAC under the manifest key. No content, no key material
//              (only key ids, key-check values and the wrapped recovery copy).
//   COMPLETE   written last; holds the SHA-256 of manifest.json. A set without it is never restorable.
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs';
import { constantTimeEqual, fromBase64Url, toBase64Url, toHex } from './content-crypto';

export const CHUNK = 1024 * 1024;
const utf8 = new TextEncoder();

export class BackupError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code);
  }
}

export interface BackupKeys {
  version: string;
  enc: CryptoKey;
  mac: CryptoKey;
  raw: Uint8Array;
}
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export async function deriveBackupKeys(version: string, raw: Uint8Array): Promise<BackupKeys> {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new BackupError('invalid_backup_key');
  const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const params = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode('evie.backup.v1'), info: utf8.encode(`${info}|${version}`) });
  const enc = await crypto.subtle.deriveKey(params('enc'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const mac = await crypto.subtle.deriveKey(params('mac'), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
  return { version, raw, enc, mac };
}

export const rawFromSecret = (secret: string): Uint8Array => {
  const raw = fromBase64Url(secret);
  if (!raw || raw.length !== 32) throw new BackupError('invalid_backup_key');
  return raw;
};

/** The key-check value of a backup key version (16 bytes, hex): reveals nothing useful about the key. */
export async function backupKeyCheck(raw: Uint8Array, version: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8.encode(`evie.backup-key-check.v1|${version}`))).slice(0, 16));
}

// ---- recovery copies (offline recovery key) ------------------------------------------------------------------------

const rkAad = (version: string) => utf8.encode(`evie.backup-key-wrap.v1|${version}`);
export async function wrapBackupKeyWithRecoveryKey(raw: Uint8Array, version: string, recoveryKey: Uint8Array): Promise<string> {
  const rk = await crypto.subtle.importKey('raw', recoveryKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: rkAad(version), tagLength: 128 }, rk, raw));
  return `bkwrap:v1:${toBase64Url(nonce)}:${toBase64Url(sealed)}`;
}
export async function unwrapBackupKeyWithRecoveryKey(wrapped: string, version: string, recoveryKey: Uint8Array, kcv: string): Promise<Uint8Array> {
  const m = /^bkwrap:v1:([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/.exec(wrapped);
  if (!m) throw new BackupError('malformed_recovery_copy');
  const rk = await crypto.subtle.importKey('raw', recoveryKey, { name: 'AES-GCM' }, false, ['decrypt']);
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(m[1]!)!, additionalData: rkAad(version), tagLength: 128 }, rk, fromBase64Url(m[2]!)!));
  } catch {
    throw new BackupError('recovery_key_wrong');
  }
  if (!constantTimeEqual(await backupKeyCheck(raw, version), kcv)) throw new BackupError('backup_key_check_failed');
  return raw;
}

// ---- canonical manifest --------------------------------------------------------------------------------------------

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function manifestMac(keys: BackupKeys, manifest: Record<string, unknown>): Promise<string> {
  const { mac: _ignored, ...body } = manifest;
  void _ignored;
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', keys.mac, utf8.encode(`evie.backup.manifest.v1\n${canonicalJson(body)}`))));
}

export async function checkManifestMac(keys: BackupKeys, manifest: Record<string, unknown>): Promise<void> {
  if (typeof manifest['mac'] !== 'string' || !constantTimeEqual(await manifestMac(keys, manifest), manifest['mac'])) throw new BackupError('manifest_tampered');
}

// ---- chunked file encryption ---------------------------------------------------------------------------------------

const chunkAad = (backupId: string, file: string, index: number, final: boolean) => utf8.encode(JSON.stringify(['evie.backup.chunk.v1', backupId, file, index, final]));

/** Encrypts `src` into `dest` (created exclusively, synced). Returns the plaintext SHA-256 and chunk count. */
export async function encryptFile(src: string, dest: string, keys: BackupKeys, backupId: string, file: string): Promise<{ plaintextSha256: string; chunks: number; size: number }> {
  const hash = createHash('sha256');
  const fin = openSync(src, 'r');
  const fout = openSync(dest, 'wx', 0o600);
  try {
    const buf = Buffer.alloc(CHUNK);
    let index = 0;
    let size = 0;
    let n = readSync(fin, buf, 0, CHUNK, null);
    for (;;) {
      const chunk = Buffer.from(buf.subarray(0, n));
      size += n;
      hash.update(chunk);
      // Look ahead one read to know whether this chunk is the final one.
      const next = Buffer.alloc(CHUNK);
      const m = n === CHUNK ? readSync(fin, next, 0, CHUNK, null) : 0;
      const final = m === 0;
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: chunkAad(backupId, file, index, final), tagLength: 128 }, keys.enc, chunk));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(sealed.length);
      writeSync(fout, len);
      writeSync(fout, nonce);
      writeSync(fout, sealed);
      index++;
      if (final) break;
      next.copy(buf);
      n = m;
    }
    fsyncSync(fout);
    return { plaintextSha256: hash.digest('hex'), chunks: index, size };
  } finally {
    closeSync(fin);
    closeSync(fout);
  }
}

/** Decrypts `src` into `dest` (or only hashes when dest is null). Refuses any tampering, truncation or trailing data. */
export async function decryptFile(src: string, dest: string | null, keys: BackupKeys, backupId: string, file: string): Promise<{ plaintextSha256: string; chunks: number }> {
  const hash = createHash('sha256');
  const fin = openSync(src, 'r');
  const fout = dest ? openSync(dest, 'wx', 0o600) : null;
  try {
    let index = 0;
    for (;;) {
      const head = Buffer.alloc(16);
      const got = readSync(fin, head, 0, 16, null);
      if (got === 0) throw new BackupError('backup_truncated', { file }); // the final chunk never came
      if (got !== 16) throw new BackupError('backup_truncated', { file });
      const len = head.readUInt32BE(0);
      if (len < 16 || len > CHUNK + 16) throw new BackupError('backup_corrupt', { file });
      const sealed = Buffer.alloc(len);
      if (readSync(fin, sealed, 0, len, null) !== len) throw new BackupError('backup_truncated', { file });
      const nonce = new Uint8Array(head.subarray(4, 16));
      let plain: Uint8Array | null = null;
      for (const final of [false, true]) {
        try {
          plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: chunkAad(backupId, file, index, final), tagLength: 128 }, keys.enc, sealed));
          hash.update(plain);
          if (fout !== null) writeSync(fout, plain);
          index++;
          if (final) {
            if (readSync(fin, Buffer.alloc(1), 0, 1, null) !== 0) throw new BackupError('backup_trailing_data', { file });
            if (fout !== null) fsyncSync(fout);
            return { plaintextSha256: hash.digest('hex'), chunks: index };
          }
          break;
        } catch (error) {
          if (error instanceof BackupError) throw error;
          plain = null;
        }
      }
      if (plain === null) throw new BackupError('backup_tampered', { file, chunk: index });
    }
  } finally {
    closeSync(fin);
    if (fout !== null) closeSync(fout);
  }
}

export const sha256File = (path: string): string => {
  const h = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(CHUNK);
    let n: number;
    while ((n = readSync(fd, buf, 0, CHUNK, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest('hex');
};
