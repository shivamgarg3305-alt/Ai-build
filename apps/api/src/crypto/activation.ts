// F10.10a (encryption/command, kept in src/crypto: only the crypto layer touches encrypted storage): the reversible encryption activation command (`npm run security:encryption -w @assistant/api -- status |
// start | run | verify | rollback`). Synthetic data only until decision 2 is settled. Linux only; the server stopped
// (the deletion journal's maintenance lock, which the server refuses to start under); the owner's password and a typed
// confirmation for every state-changing command; refused unless the audit chain and the deletion-journal startup gate
// pass and every key version is loadable with its recovery-key copy.
//
//   start     plaintext   -> backfilling   (audited: encryption.backfill_started)
//   run       backfilling -> backfilling   resumable batches; each batch and its checkpoint are one atomic write; an
//                                          existing ciphertext is never overwritten (a mismatch stops the run)
//   verify    backfilling -> verified      every copy decrypted and compared, every keyed hash recomputed, search and
//                                          lookup equivalence checked BEFORE the switch (audited:
//                                          encryption.backfill_verified); application reads then come from the copies
//                                          with no plaintext fallback
//   rollback  backfilling | verified -> plaintext   clears only the copies, keyed hashes and checkpoints (audited:
//                                          encryption.backfill_rolled_back); the plaintext is compared byte for byte
//                                          before and after and must be identical
// There is no committed state, no plaintext purge and no key destruction here. Output: identifiers and counts only.
import { createHash } from 'node:crypto';
import { verifyAuditChain } from '../auth/audit';
import { FIELD_REGISTRY, KEYED_HASH_REGISTRY, BackfillStopped, catchUpKeyedHashes, rekeyKeyedHashes, encryptionState, rollbackBackfill, runBackfill, startBackfill, verifyBackfill, type BackfillContext } from './encrypted-storage';
import { keyHierarchyStatus, loadKeyHierarchy, type KeyHierarchy } from './key-store';
import { loadServerWrappingKeys } from './key-wrapping';
import type { SqliteDatabase } from '../db/sqlite';
import type { AppConfig } from '../env';
import { openNodeJournal } from '../journal/node-journal';
import { gateCheck } from '../journal/rebuild-blocks';
import type { HeldLock } from '../journal/locks';
import { checkEquivalence } from './activation-equivalence';

export type Command = 'status' | 'start' | 'run' | 'verify' | 'rollback' | 'rekey';
export const CONFIRM: Record<Exclude<Command, 'status'>, string> = {
  start: 'START ENCRYPTION BACKFILL',
  run: 'RUN ENCRYPTION BACKFILL',
  verify: 'SWITCH READS TO ENCRYPTED COPIES',
  rollback: 'ROLL BACK TO PLAINTEXT READS',
  rekey: 'RE-KEY KEYED HASHES',
};

export interface EncryptionEnv {
  primary: SqliteDatabase;
  config: Pick<AppConfig, 'auditKeys' | 'contentWrapKeys' | 'deletionJournal'>;
  now: () => Date;
  platform?: NodeJS.Platform;
  /** Batches per `run` (default: until done). The checkpoints make stopping anywhere safe. */
  maxBatches?: number;
  batchSize?: number;
  /** Test hook at named points; throwing simulates a crash. */
  hook?: (point: string) => void;
}

export interface CommandIO {
  write(text: string): void;
  prompt(question: string, secret: boolean): Promise<string>;
}

export interface CommandDeps {
  env: EncryptionEnv;
  io: CommandIO;
  interactive: boolean;
  checkOwnerPassword(password: string): Promise<boolean>;
  lock(): HeldLock;
}

export type Outcome = 'completed' | 'refused' | 'cancelled' | 'stopped';

class Refused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** SHA-256 over every row of every table holding an encrypted field, EXCLUDING the *_ct and keyed-hash columns. */
export async function plaintextDigest(db: SqliteDatabase): Promise<{ digest: string; rows: number }> {
  const tables = [...new Set(FIELD_REGISTRY.map((s) => s.table))].sort();
  const excluded = new Set([...FIELD_REGISTRY.map((s) => `${s.table}.${s.ctColumn}`), ...KEYED_HASH_REGISTRY.map((k) => `${k.table}.${k.column}`)]);
  const hash = createHash('sha256');
  let rows = 0;
  for (const t of tables) {
    const cols = (await db.all<{ name: string }>(`PRAGMA table_info(${t})`)).map((c) => c.name).filter((c) => !excluded.has(`${t}.${c}`)).sort();
    hash.update(`${t}\u0000${cols.join(',')}\u0000`);
    for (const r of await db.all<Record<string, unknown>>(`SELECT rowid AS _rid, ${cols.map((c) => `"${c}"`).join(', ')} FROM ${t} ORDER BY rowid`)) {
      rows++;
      hash.update(JSON.stringify([r['_rid'], ...cols.map((c) => r[c] ?? null)]));
      hash.update('\n');
    }
  }
  return { digest: hash.digest('hex'), rows };
}

const list = (ids: readonly string[]) => (ids.length > 20 ? `${ids.slice(0, 20).join(', ')} (+${ids.length - 20})` : ids.join(', '));

export async function runEncryptionCommand(command: Command, deps: CommandDeps): Promise<Outcome> {
  const { io, env } = deps;
  const refuse = (code: string) => {
    io.write(`Refused: ${code}\n`);
    return 'refused' as const;
  };
  if ((env.platform ?? process.platform) !== 'linux') return refuse('unsupported_platform');
  if (command !== 'status' && !deps.interactive) return refuse('not_interactive');
  const owner = await env.primary.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1').catch(() => null);
  if (!owner) return refuse('no_owner');
  const ctx: BackfillContext = { db: env.primary, auditKeys: env.config.auditKeys, userId: owner.user_id, now: env.now() };

  if (command === 'status') return status(deps, ctx);

  let lock: HeldLock;
  try {
    lock = deps.lock();
  } catch (error) {
    return refuse((error as { code?: string }).code ?? 'lock_failed');
  }
  try {
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    await requireGates(env);
    const keys = await requireKeys(env, owner.user_id);
    const { state } = await encryptionState(env.primary);
    // F10.12: `run` in 'verified' is the keyed-hash catch-up (missing hashes only; the state does not change).
    // F10.12 Stage C preparation part 3: `rekey` only in 'verified', and the state does not change.
    const allowed: Record<Exclude<Command, 'status'>, string[]> = { start: ['plaintext'], run: ['backfilling', 'verified'], verify: ['backfilling'], rollback: ['backfilling', 'verified'], rekey: ['verified'] };
    if (!allowed[command].includes(state)) return refuse(`invalid_transition_from_${state}`);
    if ((await io.prompt(`Type "${CONFIRM[command]}" to continue: `, false)) !== CONFIRM[command]) {
      io.write('Cancelled: nothing changed.\n');
      return 'cancelled';
    }
    lock.update({ phase: `encryption_${command}` });
    env.hook?.(`before_${command}`);
    if (command === 'start') {
      await startBackfill(ctx, keys);
      io.write('State: backfilling (plaintext reads continue; every write is now dual-written).\n');
      return 'completed';
    }
    if (command === 'rekey') {
      try {
        const r = await rekeyKeyedHashes(ctx, keys, { ...(env.batchSize ? { batchSize: env.batchSize } : {}), ...(env.maxBatches !== undefined ? { maxBatches: env.maxBatches } : {}) });
        for (const [column, n] of Object.entries(r.rekeyed)) io.write(`  ${column}: ${n} re-keyed\n`);
        io.write(`Re-key run ${r.runId}${r.resumed ? ' (resumed)' : ''}: ${r.finished ? 'every keyed hash is on the current key version' : `paused (${r.concurrent} changed meanwhile; run again to resume)`}. Approvals carried: ${r.approvals}. State: verified (unchanged). Older key versions are kept.\n`);
        return 'completed';
      } catch (error) {
        if (!(error instanceof BackfillStopped)) throw error;
        io.write(`Stopped: ${error.code} in ${error.table}.${error.column}; rows: ${list(error.rowIds)}. Nothing was overwritten; investigate.\n`);
        return 'stopped';
      }
    }
    if (command === 'run' && state === 'verified') {
      try {
        const c = await catchUpKeyedHashes(ctx, keys);
        for (const [column, n] of Object.entries(c.columns)) io.write(`  ${column}: ${n} filled\n`);
        io.write(`Keyed hashes caught up: ${c.filled}. State: verified (unchanged).\n`);
        return 'completed';
      } catch (error) {
        if (!(error instanceof BackfillStopped)) throw error;
        io.write(`Stopped: ${error.code} in ${error.table}.${error.column}; rows: ${list(error.rowIds)}. Nothing was overwritten; investigate.\n`);
        return 'stopped';
      }
    }
    if (command === 'run') {
      try {
        const r = await runBackfill(ctx, keys, { ...(env.batchSize ? { batchSize: env.batchSize } : {}), ...(env.maxBatches !== undefined ? { maxBatches: env.maxBatches } : {}) });
        const pending = (await env.primary.first<{ n: number }>("SELECT COUNT(*) AS n FROM encryption_backfill_progress WHERE status <> 'done'"))!.n;
        io.write(`Batches: ${r.batches}; ${r.finished ? 'all fields done' : `paused with ${pending} field(s) pending (run again to resume)`}.\n`);
        return 'completed';
      } catch (error) {
        if (!(error instanceof BackfillStopped)) throw error;
        io.write(`Stopped: ${error.code} in ${error.table}.${error.column}; rows: ${list(error.rowIds)}. Nothing was overwritten; roll back or investigate.\n`);
        return 'stopped';
      }
    }
    if (command === 'verify') {
      const check = await verifyBackfill(ctx, keys, { promote: false });
      for (const f of check.fields) {
        const bad = { missing: f.missing, mismatched: f.mismatched, corrupt: f.corrupt, unexpected: f.unexpected, foreign_owner: f.foreignOwner };
        for (const [k, ids] of Object.entries(bad)) if (ids.length) io.write(`  ${f.table}.${f.column} ${k}: ${list(ids)}\n`);
      }
      for (const h of check.hashes) {
        const bad = { missing: h.missing, mismatched: h.mismatched, corrupt: h.corrupt, unexpected: h.unexpected, foreign_owner: h.foreignOwner };
        for (const [k, ids] of Object.entries(bad)) if (ids.length) io.write(`  ${h.table}.${h.column} ${k}: ${list(ids)}\n`);
      }
      for (const t of check.searchText) if (t.rowIds.length) io.write(`  ${t.table}.search_text divergent: ${list(t.rowIds)}\n`);
      io.write(`Values verified: ${check.fields.reduce((n, f) => n + f.verified, 0)}; keyed hashes verified: ${check.hashes.reduce((n, h) => n + h.verified, 0)}.\n`);
      if (!check.ok) return refuse('verification_failed');
      env.hook?.('after_check');
      const eq = await checkEquivalence(env.primary, keys, owner.user_id);
      for (const c of eq.checks) io.write(`  equivalence ${c.check}: ${c.compared} compared, ${c.mismatched} mismatched\n`);
      if (!eq.ok) return refuse('equivalence_failed');
      env.hook?.('before_promote');
      // Re-verified and promoted in one audited, state-conditional write: a change since the check fails it.
      const promoted = await verifyBackfill({ ...ctx, now: env.now() }, keys);
      if (!promoted.ok || (await encryptionState(env.primary)).state !== 'verified') return refuse('verification_failed');
      io.write('State: verified. Application reads now come from the encrypted copies (no plaintext fallback). Plaintext is untouched; rollback remains possible.\n');
      return 'completed';
    }
    // rollback
    const before = await plaintextDigest(env.primary);
    await rollbackBackfill({ ...ctx, now: env.now() });
    env.hook?.('after_rollback');
    const after = await plaintextDigest(env.primary);
    if (before.digest !== after.digest) return refuse('plaintext_changed');
    io.write(`State: plaintext. Copies, keyed hashes and checkpoints cleared. Plaintext compared byte for byte: identical (${after.rows} rows, sha256 ${after.digest.slice(0, 16)}...).\n`);
    return 'completed';
  } catch (error) {
    return refuse(error instanceof Refused ? error.code : 'interrupted');
  } finally {
    lock.release();
  }
}

/** The audit chain and the deletion-journal startup gate must pass (decision 1; section 12). */
async function requireGates(env: EncryptionEnv): Promise<void> {
  const audit = await verifyAuditChain(env.primary, env.config.auditKeys).catch(() => null);
  if (!audit || audit.status !== 'verified') throw new Refused('audit_unverified');
  const journal = await openNodeJournal(env.config).catch(() => null);
  if (!journal) throw new Refused('deletion_journal_unavailable');
  try {
    const gate = await gateCheck(journal, env.primary, env.config.auditKeys);
    if (gate.code) throw new Refused(`deletion_journal_${gate.code}`);
  } finally {
    await (journal.db as SqliteDatabase).close().catch(() => undefined);
  }
}

/** Every key version loads under a configured wrapping key and has its recovery-key copy. */
async function requireKeys(env: EncryptionEnv, ownerId: string): Promise<KeyHierarchy> {
  const wrapKeys = await loadServerWrappingKeys(env.config.contentWrapKeys).catch(() => []);
  if (wrapKeys.length === 0) throw new Refused('wrapping_key_not_configured');
  const s = await keyHierarchyStatus({ db: env.primary, userId: ownerId, wrapKeys });
  if (!s.initialised) throw new Refused('keys_not_initialised');
  if (!s.healthy) throw new Refused(`keys_unhealthy_${s.problem}`);
  if (s.versions.some((v) => !v.recoveryCopy)) throw new Refused('recovery_copy_missing');
  if (s.versions.some((v) => v.serverWrappers.length === 0)) throw new Refused('server_copy_missing');
  return loadKeyHierarchy({ db: env.primary, userId: ownerId, wrapKeys });
}

async function status(deps: CommandDeps, ctx: BackfillContext): Promise<Outcome> {
  const { io, env } = deps;
  const { state, dkVersion } = await encryptionState(env.primary);
  io.write(`Encryption state: ${state}${dkVersion ? ` (data key ${dkVersion})` : ''}\n`);
  io.write(`Reads from: ${state === 'verified' ? 'encrypted copies (no plaintext fallback)' : 'plaintext'}; plaintext: kept (no purge exists)\n`);
  const progress = await env.primary.all<{ status: string; n: number; encrypted: number; skipped: number }>(
    'SELECT status, COUNT(*) AS n, COALESCE(SUM(encrypted), 0) AS encrypted, COALESCE(SUM(skipped), 0) AS skipped FROM encryption_backfill_progress GROUP BY status ORDER BY status',
  );
  io.write(`Backfill checkpoints: ${progress.map((p) => `${p.status} ${p.n} (written ${p.encrypted}, skipped ${p.skipped})`).join('; ') || 'none'}\n`);
  const wrapKeys = await loadServerWrappingKeys(env.config.contentWrapKeys).catch(() => []);
  const s = await keyHierarchyStatus({ db: env.primary, userId: ctx.userId, wrapKeys });
  io.write(`Keys: ${s.initialised ? (s.healthy ? 'healthy' : `NOT healthy (${s.problem})`) : 'not set up'}; versions ${s.versions.length}; without recovery copy ${s.versions.filter((v) => !v.recoveryCopy).length}\n`);
  return 'completed';
}
