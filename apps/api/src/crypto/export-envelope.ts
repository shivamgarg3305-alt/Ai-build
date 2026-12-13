// F10.9: the encrypted export (docs/ENCRYPTION.md section 11, decision 9). The approved envelope:
//
//   { format: "evie-encrypted-export", formatVersion: 1, content: "evie-memory-export" | "evie-life-export" | "evie-archive" (R4),
//     kdf: "PBKDF2-SHA256", iterations: >= 600000, salt, nonce, ciphertext }      (salt, nonce, ciphertext: base64url)
//
// AES-256-GCM, its key derived from an EXPORT PASSPHRASE the owner chooses at export time with PBKDF2-SHA256 over a fresh
// random salt. It is independent of the server's keys: no server wrapping key, data key, wrapped key or recovery key is
// inside or needed, so the file opens anywhere with the passphrase alone. Every header field is bound into the
// associated data, so changing the content type, the iteration count or the salt makes it fail to open. The plaintext
// inside is the existing export (evie-memory-export / evie-life-export, unchanged), whose own SHA-256 integrity
// checksum therefore travels inside the encrypted content, as the design requires.
//
// openExport refuses, without returning anything: a malformed or unknown envelope, weakened parameters, a wrong
// passphrase or any tampering (one AES-GCM failure: they cannot be told apart), inner content of another type than the
// header says, and an inner archive whose checksum or structure does not verify (incomplete or altered before sealing).
import { fromBase64Url, toBase64Url } from './content-crypto';

export const EXPORT_FORMAT = 'evie-encrypted-export';
export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_KDF = 'PBKDF2-SHA256';
/** The approved minimum (decision 9: "iterations: >= 600000", the account password policy). */
export const EXPORT_MIN_ITERATIONS = 600_000;
/** An opener refuses more than this, so a crafted file cannot make it run for hours. */
export const EXPORT_MAX_ITERATIONS = 10_000_000;
export type ExportContent = 'evie-memory-export' | 'evie-life-export' | 'evie-archive';
/** R4 (continuity): the whole archive (docs/ARCHIVE.md) travels in the same envelope as the memory and life exports. */
export const EXPORT_CONTENTS: readonly ExportContent[] = ['evie-memory-export', 'evie-life-export', 'evie-archive'];

export interface EncryptedExport {
  format: typeof EXPORT_FORMAT;
  formatVersion: number;
  content: ExportContent;
  kdf: typeof EXPORT_KDF;
  iterations: number;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export type ExportErrorCode = 'malformed_export' | 'unsupported_export' | 'weak_export_parameters' | 'cannot_open_export' | 'export_content_mismatch' | 'export_checksum_mismatch' | 'export_incomplete';
export class ExportError extends Error {
  constructor(readonly code: ExportErrorCode) {
    super(`export error: ${code}`);
    this.name = 'ExportError';
  }
}

const encoder = new TextEncoder();
const header = (e: Pick<EncryptedExport, 'format' | 'formatVersion' | 'content' | 'kdf' | 'iterations' | 'salt'>) =>
  encoder.encode(JSON.stringify(['evie.export.v1', e.format, e.formatVersion, e.content, e.kdf, e.iterations, e.salt]));

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number) {
  const base = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const sha256Hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

/** The text the inner checksum covers, exactly as the exporter computes it (memory/vault.ts, life/graph.ts). */
export const checksummed = (content: ExportContent, archive: Record<string, unknown>) =>
  content === 'evie-memory-export'
    ? JSON.stringify(archive['memories'])
    : content === 'evie-life-export'
      ? JSON.stringify({ entities: archive['entities'], links: archive['links'] })
      : JSON.stringify({
          memory: (archive['memory'] as Record<string, unknown> | undefined)?.['sha256'] ?? null,
          life: (archive['life'] as Record<string, unknown> | undefined)?.['sha256'] ?? null,
          conversations: archive['conversations'],
          preferences: archive['preferences'],
          // F6: the library is covered when present (archives from before F6 have none and verify unchanged).
          ...(archive['library'] !== undefined ? { library: archive['library'] } : {}),
          // Principle 16: recorded goal reviews, when present.
          ...(archive['goalReviews'] !== undefined ? { goalReviews: archive['goalReviews'] } : {}),
          // R6: owner reminders, when present.
          ...(archive['reminders'] !== undefined ? { reminders: archive['reminders'] } : {}),
        });

/** Verifies an inner archive: its type, its required parts and its SHA-256 over them. */
export async function verifyArchive(content: ExportContent, archive: unknown): Promise<void> {
  if (!archive || typeof archive !== 'object') throw new ExportError('export_incomplete');
  const a = archive as Record<string, unknown>;
  if (a['format'] !== content || a['formatVersion'] !== 1) throw new ExportError('export_content_mismatch');
  const parts = content === 'evie-memory-export' ? ['memories'] : content === 'evie-life-export' ? ['entities', 'links'] : ['conversations', 'preferences'];
  if (typeof a['ownerId'] !== 'string' || typeof a['exportedAt'] !== 'string' || typeof a['sha256'] !== 'string' || parts.some((p) => !Array.isArray(a[p]))) {
    throw new ExportError('export_incomplete');
  }
  // The whole archive holds the memory and life exports unchanged: each verifies on its own, then the outer checksum.
  if (content === 'evie-archive') {
    await verifyArchive('evie-memory-export', a['memory']);
    await verifyArchive('evie-life-export', a['life']);
  }
  if ((await sha256Hex(checksummed(content, a))) !== a['sha256']) throw new ExportError('export_checksum_mismatch');
}

/** Seals an export archive under a passphrase (the archive is verified first: an inconsistent one is never sealed). */
export async function sealExport(content: ExportContent, archive: object, passphrase: string, iterations = EXPORT_MIN_ITERATIONS): Promise<EncryptedExport> {
  if (!Number.isInteger(iterations) || iterations < EXPORT_MIN_ITERATIONS || iterations > EXPORT_MAX_ITERATIONS) throw new ExportError('weak_export_parameters');
  await verifyArchive(content, archive);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const head = { format: EXPORT_FORMAT, formatVersion: EXPORT_FORMAT_VERSION, content, kdf: EXPORT_KDF, iterations, salt: toBase64Url(salt) } as const;
  const key = await deriveKey(passphrase, salt, iterations);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: header(head), tagLength: 128 }, key, encoder.encode(JSON.stringify(archive))));
  return { ...head, nonce: toBase64Url(nonce), ciphertext: toBase64Url(sealed) };
}

/** Opens an encrypted export with its passphrase alone; returns the verified inner archive, or throws ExportError. */
export async function openExport(file: string | unknown, passphrase: string): Promise<{ content: ExportContent; archive: Record<string, unknown> }> {
  let e: Record<string, unknown>;
  try {
    e = (typeof file === 'string' ? JSON.parse(file) : file) as Record<string, unknown>;
  } catch {
    throw new ExportError('malformed_export');
  }
  if (!e || typeof e !== 'object') throw new ExportError('malformed_export');
  if (e['format'] !== EXPORT_FORMAT) throw new ExportError(typeof e['format'] === 'string' ? 'unsupported_export' : 'malformed_export');
  if (e['formatVersion'] !== EXPORT_FORMAT_VERSION || e['kdf'] !== EXPORT_KDF || !EXPORT_CONTENTS.includes(e['content'] as ExportContent)) throw new ExportError('unsupported_export');
  const iterations = e['iterations'];
  if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < EXPORT_MIN_ITERATIONS || iterations > EXPORT_MAX_ITERATIONS) throw new ExportError('weak_export_parameters');
  const salt = typeof e['salt'] === 'string' ? fromBase64Url(e['salt']) : null;
  const nonce = typeof e['nonce'] === 'string' ? fromBase64Url(e['nonce']) : null;
  const sealed = typeof e['ciphertext'] === 'string' ? fromBase64Url(e['ciphertext']) : null;
  if (!salt || salt.length !== 16 || !nonce || nonce.length !== 12 || !sealed || sealed.length < 17) throw new ExportError('malformed_export');
  const content = e['content'] as ExportContent;
  const head = { format: EXPORT_FORMAT, formatVersion: EXPORT_FORMAT_VERSION, content, kdf: EXPORT_KDF, iterations, salt: e['salt'] as string } as const;
  let text: string;
  try {
    const key = await deriveKey(passphrase, salt, iterations);
    text = new TextDecoder('utf-8', { fatal: true }).decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: header(head), tagLength: 128 }, key, sealed));
  } catch {
    throw new ExportError('cannot_open_export'); // wrong passphrase, or any change to the header or the ciphertext
  }
  let archive: unknown;
  try {
    archive = JSON.parse(text);
  } catch {
    throw new ExportError('export_incomplete');
  }
  await verifyArchive(content, archive);
  return { content, archive: archive as Record<string, unknown> };
}

/** What an opened archive holds, as counts only (for the host verification command: never any content). */
export function summarizeArchive(content: ExportContent, archive: Record<string, unknown>): { exportedAt: string; counts: Record<string, number> } {
  const list = (k: string) => (Array.isArray(archive[k]) ? (archive[k] as { versions?: unknown[] }[]) : []);
  const versions = (k: string) => list(k).reduce((n, r) => n + (Array.isArray(r.versions) ? r.versions.length : 0), 0);
  return {
    exportedAt: String(archive['exportedAt']),
    counts:
      content === 'evie-memory-export'
        ? { memories: list('memories').length, versions: versions('memories') }
        : content === 'evie-life-export'
          ? { entities: list('entities').length, versions: versions('entities'), links: list('links').length }
          : {
              memories: ((archive['memory'] as { memories?: unknown[] } | undefined)?.memories ?? []).length,
              lifeRecords: ((archive['life'] as { entities?: unknown[] } | undefined)?.entities ?? []).length,
              links: ((archive['life'] as { links?: unknown[] } | undefined)?.links ?? []).length,
              conversations: list('conversations').length,
              messages: list('conversations').reduce((n, c) => n + (Array.isArray((c as { messages?: unknown[] }).messages) ? (c as { messages: unknown[] }).messages.length : 0), 0),
              preferences: list('preferences').length,
              libraryItems: list('library').length,
              reminders: list('reminders').length,
            },
  };
}
