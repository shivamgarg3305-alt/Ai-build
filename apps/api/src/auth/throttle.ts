import type { Database } from '../db/types';
import type { AuthThrottleConfig, SessionKey } from '../env';

/**
 * Progressive login throttling (PAPPU F2 v2/v2.1/v2.3). Every wait is capped and every row decays, so no state is
 * permanent. It is NOT a guarantee that a legitimate sign-in succeeds while an attack is running (see "Owner
 * availability" below).
 *
 *   per-IP       10 attempts per 15-minute window are free, then the wait doubles from 2 s, capped at 1 h.
 *   per-account  5 attempts are free (24-hour window), then the wait doubles from 1 s, capped at 15 min. The key is
 *                computed for EVERY submitted email, whether or not the account exists.
 *   per-device   (F2.3) a valid trusted device of the submitted account is charged to its OWN bucket (5 free, then
 *                doubling from 1 s, capped at 15 min) INSTEAD of the account bucket, and is exempt from the valve.
 *   recovery     (F2.3) recovery-code attempts per account: 3 free per hour, then doubling from 1 min, capped at 6 h,
 *                in addition to the IP and account buckets.
 *   global valve above 300 admitted attempts per minute (all clients counted):
 *                - per address (F2.1): each address without a valid trusted device waits 5 s between attempts;
 *                - AGGREGATE CAP (F2.3): attempts without a valid trusted device are admitted at most ONCE PER SECOND
 *                  across ALL addresses and identifiers, through one atomic global slot (compare-and-swap on the
 *                  global row). Rotating emails, accounts or addresses does not bypass it, and clients cannot choose
 *                  or influence any throttle key. Bound: at most threshold + windowMs/aggregateSpacingMs (about 360)
 *                  unknown-device attempts reach password verification per minute, however the attack is spread.
 *                  Known devices are counted but never held back, so the owner's trusted devices keep working.
 *
 * Owner availability (accepted trade-off). The 15-minute account wait is a PER-ATTEMPT maximum, not a promise that
 * the owner can sign in after 15 minutes. An attacker who knows the owner's email can renew the account throttle by
 * sending one guess each time a wait expires; while that continues, NEW owner sign-ins and password changes (which
 * share the account key) may keep receiving 429, and while the aggregate cap is engaged a NEW device competes with the
 * attacker for the one-per-second global slot. Existing authenticated sessions are unaffected, and (F2.3) the owner's
 * trusted devices use their own bucket and are exempt from the valve, so they keep signing in. The throttle recovers
 * once the attack stops and its state decays.
 *
 * A successful sign-in (or password change with the correct current password) intentionally CLEARS the account
 * counter: proving the password restores access to the account. Failed attempts from any address remain counted by
 * the per-IP throttle, which is never cleared by another request's success (only one slot per success is released).
 *
 * Admission is ATOMIC and happens BEFORE password verification: every attempt first reserves one slot on each of
 * its keys with a compare-and-swap update (retried on contention). A parallel burst therefore cannot slip past the
 * counter: at most the free allowance plus one attempt per key reaches PBKDF2, and refused attempts cost database
 * work only. A successful sign-in releases its own reservation (account key cleared; one IP and global slot undone).
 *
 * Decay: a key resets once its window has passed and, if it was throttled, a full cap period (1 h for IP keys,
 * 15 min for account keys) of silence has followed its last wait. Rows idle for 24 hours are deleted.
 *
 * Keys are HMACs under a versioned THROTTLE_KEYS key, independent of the session keys: no email address or IP
 * address is stored in clear. Rotation: a logical key (one address, one account) is hashed under EVERY configured
 * throttle key; a record under an older key is still found and enforced, and the next attempt moves it to the
 * current key (atomically: insert under the current key only while the old record is unchanged, delete the old one),
 * carrying its count and escalation forward. A record is lost only if its key is removed before the record was
 * touched again; keep a retired key configured for at least 25 hours (longer than any row lives untouched).
 */
export type ThrottleKind = 'ip' | 'account';
/** Which policy (free allowance, window, escalation) applies. Stored rows keep kind 'ip' or 'account'. */
export type ThrottlePolicyName = 'ip' | 'account' | 'device' | 'recovery';
export interface ThrottleKey {
  kind: ThrottleKind;
  policy: ThrottlePolicyName;
  /** Hash under the CURRENT throttle key (where records are written). */
  hash: string;
  keyId: string;
  /** Hashes of the same logical key under older, still-configured throttle keys (read, then re-keyed). */
  previous: string[];
}

interface Row {
  key_hash: string;
  key_id: string;
  kind: 'ip' | 'account' | 'global';
  failures: number;
  window_start: string;
  next_allowed_at: string | null;
  engaged_at: string | null;
  updated_at: string;
}

type Blocked = { allowed: false; retryAfterSeconds: number; reason: 'ip' | 'account' | 'global' };
export type Admission =
  | {
      allowed: true;
      /** Keys that crossed into a throttled state with this attempt (audited once per key per window). */
      engaged: ThrottleKey[];
      /** True when this attempt engaged the global valve (audited once per window). */
      globalEngaged: boolean;
      globalAttempts: number;
    }
  | Blocked;

const GLOBAL_KEY = 'global';
const MAX_CAS_ROUNDS = 8;
const encoder = new TextEncoder();
const iso = (ms: number) => new Date(ms).toISOString();
const blocked = (ms: number, reason: Blocked['reason']): Blocked => ({ allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)), reason });

async function hmacHex(secret: Uint8Array | string, message: string): Promise<string> {
  const raw = typeof secret === 'string' ? encoder.encode(secret) : secret;
  const key = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A short, non-reversible reference to a throttle key for logs and audit metadata. */
export const keyRef = (key: ThrottleKey | string) => (typeof key === 'string' ? key : key.hash).slice(0, 12);

const COLUMNS = 'key_hash, key_id, kind, failures, window_start, next_allowed_at, engaged_at, updated_at';

export class AuthThrottle {
  private readonly derived = new Map<string, Promise<string>>();
  private writes = 0;

  /**
   * @param keys THROTTLE_KEYS (index 0 is current). Independent of the session keys. Must not be empty: without key
   *   material the throttle cannot run, so construction fails (fail safe; production config refuses to start).
   * @param protectedKeys hashes that cleanup must never delete (the owner's account key, under every key version).
   */
  constructor(
    private readonly db: Database,
    private readonly cfg: AuthThrottleConfig,
    private readonly keys: readonly SessionKey[],
    private readonly protectedKeys: () => Promise<string[]> = async () => [],
  ) {
    if (keys.length === 0) throw new Error('throttle keys are required');
  }

  private hashUnder(key: SessionKey, kind: ThrottlePolicyName, value: string): Promise<string> {
    let derived = this.derived.get(key.id);
    if (!derived) {
      derived = hmacHex(key.secret, 'pappu.auth-throttle.v1');
      this.derived.set(key.id, derived);
    }
    return derived.then((d) => hmacHex(d, `${kind}\u0000${value}`));
  }

  async key(kind: ThrottleKind, value: string): Promise<ThrottleKey> {
    return this.keyFor(kind, value);
  }

  /**
   * A throttle key for a policy. The value is always a server-derived identity (the runtime client address, a
   * normalised email, a server-verified device id), never a client-chosen key. 'ip' and 'account' hash exactly as in
   * F2.1, so existing records stay valid; 'device' and 'recovery' hash under their own prefixes and are stored with
   * kind 'account' (the table's kind constraint is unchanged).
   */
  async keyFor(policy: ThrottlePolicyName, value: string): Promise<ThrottleKey> {
    const hashes = await Promise.all(this.keys.map((k) => this.hashUnder(k, policy, value)));
    const kind: ThrottleKind = policy === 'ip' ? 'ip' : 'account';
    return { kind, policy, hash: hashes[0]!, keyId: this.keys[0]!.id, previous: hashes.slice(1) };
  }

  private async rows(hashes: string[]): Promise<Map<string, Row>> {
    const list = await this.db.all<Row>(`SELECT ${COLUMNS} FROM auth_throttle WHERE key_hash IN (${hashes.map(() => '?').join(', ')})`, hashes);
    return new Map(list.map((r) => [r.key_hash, r]));
  }

  /** The row for a logical key: the current-key row if present, else the most recently updated older-key row. */
  private static rowFor(rows: Map<string, Row>, key: ThrottleKey): Row | undefined {
    const current = rows.get(key.hash);
    if (current) return current;
    return key.previous.map((h) => rows.get(h)).filter((r): r is Row => !!r).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  }

  private valveEngaged(global: Row | undefined, t: number): boolean {
    return !!global && t - Date.parse(global.window_start) < this.cfg.global.windowMs && global.failures > this.cfg.global.threshold;
  }

  /** Read-only refusal check (cheap): the strictest wait of each logical key under any key version, plus the valve. */
  private async refusal(keys: ThrottleKey[], t: number, knownDevice: boolean): Promise<Blocked | null> {
    const rows = await this.rows([...keys.flatMap((k) => [k.hash, ...k.previous]), GLOBAL_KEY]);
    let wait = 0;
    let reason: Blocked['reason'] = 'ip';
    for (const key of keys) {
      for (const row of [key.hash, ...key.previous].map((h) => rows.get(h))) {
        const until = row?.next_allowed_at ? Date.parse(row.next_allowed_at) : 0;
        if (until - t > wait) {
          wait = until - t;
          reason = key.kind;
        }
      }
    }
    const global = rows.get(GLOBAL_KEY);
    if (this.valveEngaged(global, t) && !knownDevice) {
      // Aggregate cap (F2.3): the one global slot for unknown-device attempts is taken until next_allowed_at.
      const slot = global?.next_allowed_at ? Date.parse(global.next_allowed_at) - t : 0;
      if (slot > wait) {
        wait = slot;
        reason = 'global';
      }
      for (const key of keys.filter((k) => k.kind === 'ip')) {
        const row = AuthThrottle.rowFor(rows, key);
        const spacing = this.cfg.global.unknownDeviceSpacingMs - (row ? t - Date.parse(row.updated_at) : Number.POSITIVE_INFINITY);
        if (spacing > wait) {
          wait = spacing;
          reason = 'global';
        }
      }
    }
    return wait > 0 ? blocked(wait, reason) : null;
  }

  private next(row: Row | undefined, name: ThrottlePolicyName, t: number): Omit<Row, 'key_hash' | 'kind' | 'key_id'> & { engagedNow: boolean } {
    const policy = this.cfg[name];
    // Decay rule: a key starts afresh once its window has passed AND, if it was throttled, a full cap period of
    // silence has followed the end of its last wait. An attacker who retries as soon as allowed therefore keeps
    // escalating up to the cap (it never resets mid-attack); a client that stops is reset. Nothing is permanent.
    const quietOver = !row?.next_allowed_at || t >= Date.parse(row.next_allowed_at) + policy.capMs;
    const fresh = !row || (t - Date.parse(row.window_start) > policy.windowMs && quietOver);
    const failures = fresh ? 1 : row.failures + 1;
    const windowStart = fresh ? iso(t) : row.window_start;
    let engagedAt = fresh ? null : row.engaged_at;
    let nextAllowed: string | null = null;
    let engagedNow = false;
    if (failures > policy.free) {
      const exponent = Math.min(failures - policy.free - 1, 40);
      nextAllowed = iso(t + Math.min(policy.baseMs * 2 ** exponent, policy.capMs));
      if (!engagedAt) {
        engagedAt = iso(t);
        engagedNow = true;
      }
    }
    return { failures, window_start: windowStart, next_allowed_at: nextAllowed, engaged_at: engagedAt, updated_at: iso(t), engagedNow };
  }

  /** Atomically reserves one attempt on a logical key (compare-and-swap, retried on contention). */
  private async reserve(key: ThrottleKey, t: number): Promise<{ blockedMs: number } | { blockedMs: 0; engagedNow: boolean }> {
    const insert = `INSERT INTO auth_throttle (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key_hash) DO NOTHING`;
    for (let round = 0; round < MAX_CAS_ROUNDS; round++) {
      const row = AuthThrottle.rowFor(await this.rows([key.hash, ...key.previous]), key);
      if (row?.next_allowed_at && Date.parse(row.next_allowed_at) > t) return { blockedMs: Date.parse(row.next_allowed_at) - t };
      const n = this.next(row, key.policy, t);
      const values = [key.hash, key.keyId, key.kind, n.failures, n.window_start, n.next_allowed_at, n.engaged_at, n.updated_at];
      let won = false;
      if (!row) {
        won = (await this.db.run(insert, values)).changes === 1;
      } else if (row.key_hash === key.hash) {
        won = (await this.db.run(
          `UPDATE auth_throttle SET key_id = ?, failures = ?, window_start = ?, next_allowed_at = ?, engaged_at = ?, updated_at = ?
           WHERE key_hash = ? AND failures = ? AND updated_at = ?`,
          [key.keyId, n.failures, n.window_start, n.next_allowed_at, n.engaged_at, n.updated_at, key.hash, row.failures, row.updated_at],
        )).changes === 1;
      } else {
        // Re-key from an older key version, atomically: insert under the current key only while the old record is
        // still exactly as read, then delete that old record. Ownership of the move is confirmed by reading back.
        await this.db.batch([
          {
            sql: `INSERT INTO auth_throttle (${COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM auth_throttle WHERE key_hash = ? AND failures = ? AND updated_at = ?) ON CONFLICT(key_hash) DO NOTHING`,
            params: [...values, row.key_hash, row.failures, row.updated_at],
          },
          { sql: 'DELETE FROM auth_throttle WHERE key_hash = ? AND failures = ? AND updated_at = ?', params: [row.key_hash, row.failures, row.updated_at] },
        ]);
        const mine = await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM auth_throttle WHERE key_hash = ? AND failures = ? AND updated_at = ?', [key.hash, n.failures, n.updated_at]);
        won = (mine?.n ?? 0) === 1;
      }
      if (won) return { blockedMs: 0, engagedNow: n.engagedNow };
    }
    return { blockedMs: 1000 }; // persistent contention: refuse (fail safe), never admit unaccounted
  }

  /**
   * Counts one admitted attempt on the global row (compare-and-swap) and, for an attempt WITHOUT a valid trusted
   * device while the valve is engaged, claims the single aggregate slot in the same CAS: the attempt is admitted only
   * if next_allowed_at has passed, and moves it aggregateSpacingMs ahead. Concurrent claimants cannot both win: the
   * CAS compares the counter and timestamp it read. A known device is counted but never held back.
   */
  private async reserveGlobal(t: number, knownDevice: boolean): Promise<{ blockedMs: number } | { blockedMs: 0; engagedNow: boolean; attempts: number }> {
    for (let round = 0; round < MAX_CAS_ROUNDS; round++) {
      const g = (await this.rows([GLOBAL_KEY])).get(GLOBAL_KEY);
      const fresh = !g || t - Date.parse(g.window_start) >= this.cfg.global.windowMs;
      const prior = fresh ? 0 : g.failures;
      const capped = !knownDevice && prior >= this.cfg.global.threshold; // this attempt would be past the threshold
      const slotFree = fresh || !g.next_allowed_at || Date.parse(g.next_allowed_at) <= t;
      if (capped && !slotFree) return { blockedMs: Date.parse(g!.next_allowed_at!) - t };
      const attempts = prior + 1;
      const engagedNow = attempts > this.cfg.global.threshold && (fresh || !g.engaged_at);
      const engagedAt = engagedNow ? iso(t) : fresh ? null : g.engaged_at;
      const windowStart = fresh ? iso(t) : g.window_start;
      const nextAllowed = capped ? iso(t + this.cfg.global.aggregateSpacingMs) : fresh ? null : g.next_allowed_at;
      const won = !g
        ? (await this.db.run(`INSERT INTO auth_throttle (${COLUMNS}) VALUES (?, 'global', 'global', ?, ?, ?, ?, ?) ON CONFLICT(key_hash) DO NOTHING`, [GLOBAL_KEY, attempts, windowStart, nextAllowed, engagedAt, iso(t)])).changes === 1
        : (await this.db.run(
            'UPDATE auth_throttle SET failures = ?, window_start = ?, next_allowed_at = ?, engaged_at = ?, updated_at = ? WHERE key_hash = ? AND failures = ? AND updated_at = ?',
            [attempts, windowStart, nextAllowed, engagedAt, iso(t), GLOBAL_KEY, g.failures, g.updated_at],
          )).changes === 1;
      if (won) return { blockedMs: 0, engagedNow, attempts };
    }
    // Persistent contention on the global row: refuse unknown devices (fail safe, never admit unaccounted past the
    // cap); known devices are never held back by the valve.
    return knownDevice ? { blockedMs: 0, engagedNow: false, attempts: 0 } : { blockedMs: 1000 };
  }

  /**
   * Admits one attempt, BEFORE any password verification: refuses if any key (or the valve) requires a wait;
   * otherwise atomically reserves one slot on every key and on the global counter.
   */
  async admit(keys: ThrottleKey[], now: Date, options: { knownDevice: boolean } = { knownDevice: false }): Promise<Admission> {
    const t = now.getTime();
    const refused = await this.refusal(keys, t, options.knownDevice);
    if (refused) return refused;
    const engaged: ThrottleKey[] = [];
    for (const key of keys) {
      const r = await this.reserve(key, t);
      if (r.blockedMs > 0) return blocked(r.blockedMs, key.kind);
      // (A refusal here keeps the slots already reserved on earlier keys: counted attempts, never fewer. Fail safe.)
      if ('engagedNow' in r && r.engagedNow) engaged.push(key);
    }
    const g = await this.reserveGlobal(t, options.knownDevice);
    if (g.blockedMs > 0) return blocked(g.blockedMs, 'global');
    if (++this.writes % this.cfg.cleanupEvery === 0) await this.cleanup(now);
    return { allowed: true, engaged, globalEngaged: 'engagedNow' in g && g.engagedNow, globalAttempts: 'attempts' in g ? g.attempts : 0 };
  }

  /**
   * Releases a successful attempt's reservation: clears the account key under every key version and undoes one
   * slot on the IP key and the global counter. Returns the attempts recorded against the account BEFORE this one.
   */
  async recordSuccess(accountKey: ThrottleKey | null, ipKey: ThrottleKey): Promise<number> {
    let prior = 0;
    if (accountKey) {
      const hashes = [accountKey.hash, ...accountKey.previous];
      const row = AuthThrottle.rowFor(await this.rows(hashes), accountKey);
      prior = Math.max(0, (row?.failures ?? 1) - 1);
      await this.db.run(`DELETE FROM auth_throttle WHERE key_hash IN (${hashes.map(() => '?').join(', ')})`, hashes);
    }
    const release = [ipKey.hash, ...ipKey.previous, GLOBAL_KEY];
    await this.db.run(`UPDATE auth_throttle SET failures = failures - 1 WHERE key_hash IN (${release.map(() => '?').join(', ')}) AND failures > 0`, release);
    return prior;
  }

  /**
   * Bounded storage: deletes rows idle longer than 24 hours whose wait is over, then enforces the row cap by deleting
   * the stalest IP rows first and only then the stalest account rows. The owner's account row and the global row are
   * never deleted by the cap.
   */
  async cleanup(now: Date): Promise<{ idle: number; overCap: number }> {
    const t = now.getTime();
    const keep = await this.protectedKeys();
    const keepSql = keep.length ? ` AND key_hash NOT IN (${keep.map(() => '?').join(', ')})` : '';
    const idle = await this.db.run(
      `DELETE FROM auth_throttle WHERE kind <> 'global' AND updated_at < ? AND (next_allowed_at IS NULL OR next_allowed_at <= ?)${keepSql}`,
      [iso(t - this.cfg.idleMs), iso(t), ...keep],
    );
    let overCap = 0;
    for (const kind of ['ip', 'account'] as const) {
      const count = (await this.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM auth_throttle'))?.n ?? 0;
      const excess = count - this.cfg.maxRows;
      if (excess <= 0) break;
      const removed = await this.db.run(
        `DELETE FROM auth_throttle WHERE key_hash IN (SELECT key_hash FROM auth_throttle WHERE kind = ?${keepSql} ORDER BY updated_at LIMIT ?)`,
        [kind, ...keep, excess],
      );
      overCap += removed.changes;
    }
    return { idle: idle.changes, overCap };
  }
}
