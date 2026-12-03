// Owner recovery codes (F2.3; PAPPU F2 v2 §2).
//
// Purpose: reset a forgotten password, and nothing else. The email plus one unused code may set a new password; it
// cannot sign in without the reset, change anything else, or bypass any throttle.
//
//   generation   only by the owner with a re-authentication from the last 10 minutes; 10 codes of 20 base32 characters
//                (100 bits each) from crypto.getRandomValues. A new batch supersedes the previous one in the same batch.
//   display      only in the generating response (no-store). Never logged, never stored in plaintext, never emailed.
//   storage      SHA-256(code) only. At 100 bits per code an offline search is infeasible, so no key is needed.
//   use          single use: one conditional UPDATE claims the code (used_at IS NULL), and every effect of the
//                recovery is conditional on that claim inside the same batch, so concurrent attempts with one code
//                cannot both succeed.
//   effects      in ONE batch: claim, new password hash, a persistent recovery notice, revocation of EVERY session
//                and EVERY trusted device, and the audit entry (whose presence is the transactional proof of success).
import type { RecoveryStatus } from '@assistant/shared';
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey } from '../env';
import { withAuditChain } from './audit';

/** Crockford base32: no I, L, O or U, so codes are easy to read back and type. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_LENGTH = 20;
const encoder = new TextEncoder();

/** One code: 20 symbols, each from one random byte masked to 5 bits (256 is a multiple of 32, so it is unbiased). */
function newCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(RECOVERY_CODE_LENGTH)), (b) => ALPHABET[b & 31]).join('');
}

/** For display: groups of five. */
export const formatCode = (code: string) => code.match(/.{1,5}/g)!.join('-');

/**
 * Normalises what the owner typed: case, spaces and hyphens are ignored, and the Crockford look-alikes O, I and L are
 * read as 0, 1 and 1. Returns null unless exactly 20 alphabet symbols remain.
 */
export function normaliseCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === RECOVERY_CODE_LENGTH && [...code].every((ch) => ALPHABET.includes(ch)) ? code : null;
}

export async function hashCode(code: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`pappu.recovery-code.v1\u0000${code}`)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generates a new batch for the user and supersedes the previous one, in one atomic batch. The partial unique index
 * (one current batch per user) makes concurrent generation safe: exactly one batch is current afterwards.
 * Returns the plaintext codes ONCE; they are not stored anywhere.
 */
export async function generateRecoveryCodes(db: Database, userId: string, now: Date): Promise<{ batchId: string; codes: string[]; createdAt: string }> {
  const batchId = crypto.randomUUID();
  const ts = now.toISOString();
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newCode);
  if (new Set(codes).size !== codes.length) return generateRecoveryCodes(db, userId, now); // astronomically unlikely
  const statements: SqlStatement[] = [
    { sql: 'UPDATE recovery_batches SET superseded_at = ? WHERE user_id = ? AND superseded_at IS NULL', params: [ts, userId] },
    { sql: 'INSERT INTO recovery_batches (id, user_id, created_at) VALUES (?, ?, ?)', params: [batchId, userId, ts] },
  ];
  for (const code of codes) {
    statements.push({ sql: 'INSERT INTO recovery_codes (id, user_id, batch_id, code_hash) VALUES (?, ?, ?, ?)', params: [crypto.randomUUID(), userId, batchId, await hashCode(code)] });
  }
  await db.batch(statements);
  return { batchId, codes: codes.map(formatCode), createdAt: ts };
}

export async function recoveryStatus(db: Database, userId: string): Promise<RecoveryStatus> {
  const batch = await db.first<{ id: string; created_at: string }>('SELECT id, created_at FROM recovery_batches WHERE user_id = ? AND superseded_at IS NULL', [userId]);
  if (!batch) return { generatedAt: null, total: 0, remaining: 0 };
  const counts = await db.first<{ total: number; remaining: number }>(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END) AS remaining FROM recovery_codes WHERE batch_id = ?',
    [batch.id],
  );
  return { generatedAt: batch.created_at, total: counts?.total ?? 0, remaining: counts?.remaining ?? 0 };
}

/** The unused code matching this hash in the user's CURRENT batch, if any (a cheap read; the claim decides). */
export async function findUsableCode(db: Database, userId: string, codeHash: string): Promise<{ id: string; batchId: string } | null> {
  const row = await db.first<{ id: string; batch_id: string }>(
    `SELECT c.id, c.batch_id FROM recovery_codes c JOIN recovery_batches b ON b.id = c.batch_id
     WHERE c.user_id = ? AND c.code_hash = ? AND c.used_at IS NULL AND b.superseded_at IS NULL`,
    [userId, codeHash],
  );
  return row ? { id: row.id, batchId: row.batch_id } : null;
}

/**
 * The recovery itself, as ONE atomic batch. Statement 1 claims the code (only if still unused and its batch still
 * current); every later statement runs only if THIS request's claim is the one recorded, so a concurrent attempt with
 * the same code changes nothing. Returns true when the recovery committed, read from the batch's own audit row
 * (written only under the claim): a later concurrent change cannot make a committed recovery look failed.
 */
export async function recoverWithCode(
  db: Database,
  input: { userId: string; codeId: string; batchId: string; newPasswordHash: string },
  now: Date,
  auditKeys: readonly SessionKey[],
): Promise<boolean> {
  const ts = now.toISOString();
  // F2.5: the audit entry is a chain entry; if another audit write takes its position, the whole batch (claim
  // included) rolls back and is rebuilt with a fresh claim, so the code is never consumed without its audit entry.
  const auditId = await withAuditChain(db, auditKeys, async (link) => {
    const claim = crypto.randomUUID();
    const mine = { sql: 'EXISTS (SELECT 1 FROM recovery_codes WHERE id = ? AND used_claim = ?)', params: [input.codeId, claim] };
    const remaining = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM recovery_codes WHERE batch_id = ? AND used_at IS NULL', [input.batchId]))?.n ?? 0;
    const audit = await link.insert(
      { userId: input.userId, event: 'auth.recovery_used', entityType: 'recovery_code', entityId: input.codeId, metadata: { remainingCodes: Math.max(0, remaining - 1) } },
      now,
      { condition: mine },
    );
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE recovery_codes SET used_at = ?, used_claim = ?
              WHERE id = ? AND user_id = ? AND used_at IS NULL
              AND EXISTS (SELECT 1 FROM recovery_batches WHERE id = recovery_codes.batch_id AND superseded_at IS NULL)`,
        params: [ts, claim, input.codeId, input.userId],
      },
      {
        sql: `UPDATE users SET password_hash = ?, recovery_notice_at = ?, updated_at = ? WHERE id = ? AND ${mine.sql}`,
        params: [input.newPasswordHash, ts, ts, input.userId, ...mine.params],
      },
      { sql: `DELETE FROM sessions WHERE user_id = ? AND ${mine.sql}`, params: [input.userId, ...mine.params] },
      {
        sql: `UPDATE trusted_devices SET revoked_at = ?, revoked_reason = 'recovery' WHERE user_id = ? AND revoked_at IS NULL AND ${mine.sql}`,
        params: [ts, input.userId, ...mine.params],
      },
      audit.statement,
    ];
    return { statements, result: audit.id };
  });
  return (await db.first<{ id: string }>('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}
