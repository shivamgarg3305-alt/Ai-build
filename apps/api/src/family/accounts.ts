// Family legacy (docs/FAMILY.md; owner decisions D-F1 and D-F2): separate, read-only family accounts.
//
// A family member is never a user and never the owner. They have their own row (family_members), their own password,
// their own sessions (family_sessions) and their own cookie (FAMILY_COOKIE). Nothing here creates, reads or accepts an
// owner session, and the family session context is a different type from the owner's AuthContext, held in a
// different request variable: no owner middleware can ever see it.
//
// Every check is live, per request: the member's status, password and grants are read with the session, so
// revocation, a reset (new setup code) or a narrowed grant takes effect on the very next request.
import type { FamilyGrants, FamilyMemberInfo } from '@assistant/shared';
import { withAuditChain } from '../auth/audit';
import { generateToken, hashToken, TOKEN_PATTERN } from '../auth/sessions';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { Database, SqlStatement } from '../db/types';
import type { SessionKey, SessionPolicy } from '../env';
import { AppError } from '../errors';

export interface FamilyOwnerContext {
  db: Database;
  /** The owner (owner_binding). Only the owner manages family members. */
  userId: string;
  auditKeys: readonly SessionKey[];
  now: Date;
}

/** The family request context. Deliberately NOT an AuthContext: it carries no owner identity or authority. */
export interface FamilyContext {
  sessionId: string;
  memberId: string;
  /** Whose shared records this member may read (never used as an authenticated identity). */
  ownerId: string;
  handle: string;
  grants: FamilyGrants;
  expiresAt: string;
}

/** A setup code lasts 7 days; after that the owner issues a new one. */
export const SETUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HANDLE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const encoder = new TextEncoder();

/** Unbiased random characters (rejection sampling). */
function randomChars(alphabet: string, length: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

/** EVIE-generated, random sign-in name: not personal data, and it says nothing about who the member is. */
export const generateHandle = () => `family-${randomChars(HANDLE_ALPHABET, 10)}`;
/** 20 characters from a 32-character alphabet (100 bits), shown as four groups of five. */
export const generateSetupCode = () => randomChars(CODE_ALPHABET, 20).match(/.{5}/g)!.join('-');
/** Accepts the code with or without dashes and spaces, in any case. */
export const normaliseSetupCode = (input: string) => input.replace(/[\s-]/g, '').toUpperCase();

/** Only this one-way hash is stored; the code itself is shown to the owner once. */
export async function hashSetupCode(code: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`pappu.family-setup.v1\u0000${normaliseSetupCode(code)}`)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A family token is hashed under its own domain, so it can never match an owner session hash even by accident. */
export const hashFamilyToken = (secret: string, token: string) => hashToken(secret, `pappu.family-session.v1\u0000${token}`);

interface MemberRow {
  id: string;
  user_id: string;
  handle: string;
  label: string | null;
  password_hash: string | null;
  setup_code_hash: string | null;
  setup_expires_at: string | null;
  grant_memories: number;
  grant_life: number;
  status: 'active' | 'revoked';
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}
const MEMBER_COLUMNS = 'id, user_id, handle, label, password_hash, setup_code_hash, setup_expires_at, grant_memories, grant_life, status, created_at, updated_at, revoked_at';

const notFound = () => AppError.notFound('Family member not found.');
const changed = () => new AppError(409, 'family_member_changed', 'This family member was changed by another request. Reload and try again.');

export function memberInfo(row: MemberRow): FamilyMemberInfo {
  return {
    id: row.id,
    label: row.label ?? '',
    handle: row.handle,
    grants: { memories: row.grant_memories === 1, life: row.grant_life === 1 },
    state: row.status === 'revoked' ? 'revoked' : row.password_hash ? 'active' : 'awaiting_setup',
    setupExpiresAt: row.setup_expires_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

async function loadMember(db: Database, ownerId: string, id: string): Promise<MemberRow> {
  // The label through the encrypted reader (fail closed: never the plaintext column once encrypted reads are on).
  const row = await (await readerFor(db, ownerId)).openOne('family_members', await db.first<MemberRow>(`SELECT ${MEMBER_COLUMNS} FROM family_members WHERE id = ? AND user_id = ?`, [id, ownerId]));
  if (!row) throw notFound();
  return row;
}

export async function listMembers(db: Database, ownerId: string): Promise<FamilyMemberInfo[]> {
  const rows = await (await readerFor(db, ownerId)).open('family_members', await db.all<MemberRow>(`SELECT ${MEMBER_COLUMNS} FROM family_members WHERE user_id = ? ORDER BY created_at, rowid`, [ownerId]));
  return rows.map(memberInfo);
}

/** One audited, atomic change: the statements, then the audit entry only if `applied` holds afterwards. */
async function audited(ctx: FamilyOwnerContext, memberId: string, event: string, metadata: Record<string, unknown>, statements: SqlStatement[], applied: { sql: string; params: (string | number)[] }): Promise<boolean> {
  const auditId = await withAuditChain(ctx.db, ctx.auditKeys, async (link) => {
    const audit = await link.insert({ userId: ctx.userId, event, entityType: 'family_member', entityId: memberId, metadata }, ctx.now, { condition: applied });
    return { statements: [...statements, audit.statement], result: audit.id };
  }).catch((error: unknown) => {
    if (/invalid_family_member_change|owner_required|append_only/.test(error instanceof Error ? error.message : String(error))) throw changed();
    throw error;
  });
  return (await ctx.db.first('SELECT id FROM audit_logs WHERE id = ?', [auditId])) !== null;
}

/** Creates a member awaiting setup. Returns the one-time setup code; only its hash is stored. */
export async function createMember(ctx: FamilyOwnerContext, input: { label: string; grants: FamilyGrants }): Promise<{ member: FamilyMemberInfo; setupCode: string }> {
  const id = crypto.randomUUID();
  const handle = generateHandle();
  const setupCode = generateSetupCode();
  const ts = ctx.now.toISOString();
  const sealer = await sealerFor(ctx.db, ctx.userId);
  const labelCt = await sealer.seal('family_members', 'label', { rowId: id }, input.label);
  const ok = await audited(ctx, id, 'family.member_created', { grants: input.grants }, [
    {
      sql: `INSERT INTO family_members (id, user_id, handle, label, password_hash, setup_code_hash, setup_expires_at, grant_memories, grant_life, status, created_at, updated_at, revoked_at, label_ct)
            VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 'active', ?, ?, NULL, ?)`,
      params: [id, ctx.userId, handle, sealer.stored(input.label), await hashSetupCode(setupCode), new Date(ctx.now.getTime() + SETUP_TTL_MS).toISOString(), input.grants.memories ? 1 : 0, input.grants.life ? 1 : 0, ts, ts, labelCt],
    },
  ], { sql: 'EXISTS (SELECT 1 FROM family_members WHERE id = ?)', params: [id] });
  if (!ok) throw changed();
  return { member: memberInfo(await loadMember(ctx.db, ctx.userId, id)), setupCode };
}

export async function setGrants(ctx: FamilyOwnerContext, id: string, grants: FamilyGrants): Promise<FamilyMemberInfo> {
  const row = await loadMember(ctx.db, ctx.userId, id);
  if (row.status !== 'active') throw new AppError(409, 'family_member_revoked', 'This family member’s access was revoked.');
  const m = grants.memories ? 1 : 0;
  const l = grants.life ? 1 : 0;
  if (row.grant_memories === m && row.grant_life === l) return memberInfo(row);
  const ts = ctx.now.toISOString();
  const ok = await audited(ctx, id, 'family.grants_changed', { grants }, [
    { sql: "UPDATE family_members SET grant_memories = ?, grant_life = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'active' AND updated_at = ?", params: [m, l, ts, id, ctx.userId, row.updated_at] },
  ], { sql: 'EXISTS (SELECT 1 FROM family_members WHERE id = ? AND updated_at = ? AND grant_memories = ? AND grant_life = ?)', params: [id, ts, m, l] });
  if (!ok) throw changed();
  return memberInfo(await loadMember(ctx.db, ctx.userId, id));
}

/**
 * A new one-time setup code (for a lost code or a forgotten password). The member's password is cleared and every
 * one of their sessions ends (migration 0027 trigger), so only the holder of the new code can sign in again.
 */
export async function reissueSetup(ctx: FamilyOwnerContext, id: string): Promise<{ member: FamilyMemberInfo; setupCode: string }> {
  const row = await loadMember(ctx.db, ctx.userId, id);
  if (row.status !== 'active') throw new AppError(409, 'family_member_revoked', 'This family member’s access was revoked.');
  const setupCode = generateSetupCode();
  const hash = await hashSetupCode(setupCode);
  const ts = ctx.now.toISOString();
  const ok = await audited(ctx, id, 'family.setup_reissued', {}, [
    {
      sql: "UPDATE family_members SET password_hash = NULL, setup_code_hash = ?, setup_expires_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'active' AND updated_at = ?",
      params: [hash, new Date(ctx.now.getTime() + SETUP_TTL_MS).toISOString(), ts, id, ctx.userId, row.updated_at],
    },
    { sql: 'DELETE FROM family_sessions WHERE member_id = ?', params: [id] },
  ], { sql: 'EXISTS (SELECT 1 FROM family_members WHERE id = ? AND setup_code_hash = ?)', params: [id, hash] });
  if (!ok) throw changed();
  return { member: memberInfo(await loadMember(ctx.db, ctx.userId, id)), setupCode };
}

/** Final: no password, no setup code, no grant, every session ended, in one statement group. Never reversible. */
export async function revokeMember(ctx: FamilyOwnerContext, id: string): Promise<FamilyMemberInfo> {
  const row = await loadMember(ctx.db, ctx.userId, id);
  if (row.status === 'revoked') return memberInfo(row);
  const ts = ctx.now.toISOString();
  const ended = (await ctx.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM family_sessions WHERE member_id = ?', [id]))!.n;
  const ok = await audited(ctx, id, 'family.member_revoked', { sessionsEnded: ended }, [
    {
      sql: `UPDATE family_members SET status = 'revoked', revoked_at = ?, updated_at = ?, password_hash = NULL, setup_code_hash = NULL, setup_expires_at = NULL, grant_memories = 0, grant_life = 0
            WHERE id = ? AND user_id = ? AND status = 'active'`,
      params: [ts, ts, id, ctx.userId],
    },
    { sql: 'DELETE FROM family_sessions WHERE member_id = ?', params: [id] },
  ], { sql: "EXISTS (SELECT 1 FROM family_members WHERE id = ? AND status = 'revoked' AND revoked_at = ?)", params: [id, ts] });
  if (!ok) {
    const again = await loadMember(ctx.db, ctx.userId, id);
    if (again.status === 'revoked') return memberInfo(again);
    throw changed();
  }
  return memberInfo(await loadMember(ctx.db, ctx.userId, id));
}

// ---- family sign-in and sessions -----------------------------------------------------------------------------------

export interface FamilyCredentialRow {
  id: string;
  user_id: string;
  handle: string;
  password_hash: string | null;
  setup_code_hash: string | null;
  setup_expires_at: string | null;
  status: string;
}

/** The member a sign-in name names, if they belong to the bound owner. (Any status: the caller refuses generically.) */
export async function findMemberByHandle(db: Database, handle: string): Promise<FamilyCredentialRow | null> {
  return db.first<FamilyCredentialRow>(
    `SELECT m.id, m.user_id, m.handle, m.password_hash, m.setup_code_hash, m.setup_expires_at, m.status FROM family_members m
     WHERE m.handle = ? AND m.user_id = (SELECT user_id FROM owner_binding WHERE id = 1)`,
    [handle],
  );
}

/** Sets the member's password with their setup code: only if the code is still the outstanding one. */
export async function completeSetup(db: Database, member: FamilyCredentialRow, passwordHash: string, now: Date): Promise<boolean> {
  const { changes } = await db.run(
    `UPDATE family_members SET password_hash = ?, setup_code_hash = NULL, setup_expires_at = NULL, updated_at = ?
     WHERE id = ? AND status = 'active' AND setup_code_hash = ? AND setup_expires_at > ?`,
    [passwordHash, now.toISOString(), member.id, member.setup_code_hash, now.toISOString()],
  );
  return changes === 1;
}

export async function createFamilySession(db: Database, keys: readonly SessionKey[], member: { id: string; user_id: string }, policy: SessionPolicy, now: Date): Promise<{ token: string; sessionId: string; expiresAt: string }> {
  const current = keys[0];
  if (!current) throw new Error('no session key configured');
  const token = generateToken();
  const sessionId = crypto.randomUUID();
  const ts = now.toISOString();
  const expiresAt = new Date(now.getTime() + policy.absoluteMs).toISOString();
  await db.run(
    'INSERT INTO family_sessions (id, member_id, user_id, token_hash, key_version, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [sessionId, member.id, member.user_id, await hashFamilyToken(current.secret, token), current.id, ts, expiresAt, ts],
  );
  return { token, sessionId, expiresAt };
}

/**
 * Resolves a presented family token, with the member's live state. Refused (and the session deleted) when expired or
 * idle, when the member is revoked or has no password (reset), or when the member does not belong to the bound owner.
 */
export async function resolveFamilySession(db: Database, keys: readonly SessionKey[], token: string, now: Date, policy: SessionPolicy): Promise<FamilyContext | null> {
  if (keys.length === 0 || !TOKEN_PATTERN.test(token)) return null;
  const hashes = await Promise.all(keys.map(async (key) => ({ id: key.id, hash: await hashFamilyToken(key.secret, token) })));
  const rows = await db.all<{ id: string; member_id: string; user_id: string; token_hash: string; key_version: string; created_at: string; expires_at: string; last_seen_at: string; handle: string; status: string; password_hash: string | null; grant_memories: number; grant_life: number; m_owner: string; bound: string | null }>(
    `SELECT s.id, s.member_id, s.user_id, s.token_hash, s.key_version, s.created_at, s.expires_at, s.last_seen_at,
            m.handle, m.status, m.password_hash, m.grant_memories, m.grant_life, m.user_id AS m_owner, (SELECT user_id FROM owner_binding WHERE id = 1) AS bound
     FROM family_sessions s JOIN family_members m ON m.id = s.member_id
     WHERE s.token_hash IN (${hashes.map(() => '?').join(', ')})`,
    hashes.map((h) => h.hash),
  );
  const row = rows.find((r) => hashes.some((h) => h.id === r.key_version && h.hash === r.token_hash));
  if (!row) return null;
  const t = now.getTime();
  const expiry = Math.min(Date.parse(row.expires_at), Date.parse(row.created_at) + policy.absoluteMs);
  const live =
    Number.isFinite(expiry) && expiry > t && Date.parse(row.last_seen_at) + policy.idleMs > t &&
    row.status === 'active' && row.password_hash !== null && row.m_owner === row.user_id && row.bound !== null && row.bound === row.user_id;
  if (!live) {
    await db.run('DELETE FROM family_sessions WHERE id = ?', [row.id]);
    return null;
  }
  if (t - Date.parse(row.last_seen_at) >= policy.touchIntervalMs) {
    await db.run('UPDATE family_sessions SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?', [now.toISOString(), row.id, now.toISOString()]);
  }
  return {
    sessionId: row.id,
    memberId: row.member_id,
    ownerId: row.user_id,
    handle: row.handle,
    grants: { memories: row.grant_memories === 1, life: row.grant_life === 1 },
    expiresAt: new Date(expiry).toISOString(),
  };
}

export async function endFamilySession(db: Database, sessionId: string): Promise<void> {
  await db.run('DELETE FROM family_sessions WHERE id = ?', [sessionId]);
}
