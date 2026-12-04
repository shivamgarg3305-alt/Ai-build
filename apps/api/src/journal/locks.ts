// P1: the server lock and the maintenance lock (docs/ENCRYPTION.md section 12, "Recovery").
//
//   Server lock       <database dir>/evie-server.lock, created exclusively by the Node server at startup and removed on
//                     clean shutdown. Holds the process id, host, boot id, process start time and a random token.
//   Maintenance lock  <journal dir>/.maintenance.lock, created exclusively by a recovery command. While it exists the
//                     server refuses to start. Never removed by the server.
//
// A lock is declared STALE only by a positive identity check. Anything uncertain fails closed; a typed confirmation can
// never override a lock whose holder might still be running.
//
//   different host                                   -> uncertain (refuse)
//   different boot id                                -> stale (a process cannot survive a reboot)
//   same host, the process id does not exist         -> stale
//   same boot, process exists, same start time       -> RUNNING (refuse)
//   same boot, process exists, other start time      -> stale (the process id was reused)
//   identity unreadable (/proc, namespace)            -> uncertain (refuse)
//   not Linux: only "no such process on this host" (signal 0, ESRCH) is stale; anything else is uncertain
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

export interface LockRecord {
  role: 'server' | 'maintenance';
  pid: number;
  host: string;
  bootId: string | null;
  startTicks: string | null;
  token: string;
  createdAt: string;
  /** Maintenance only: the operation that holds it. */
  rebuildId?: string;
  phase?: string;
}

export type LockVerdict = 'stale' | 'running' | 'uncertain';

/** How a process is identified. Injected in tests; the real implementation reads Linux /proc. */
export interface ProcessProbe {
  platform: NodeJS.Platform;
  host(): string;
  bootId(): string | null;
  /** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot), or null if unreadable. */
  startTicks(pid: number): string | null | 'absent';
  selfPid(): number;
  /** Does a process with this id exist on this host (signal 0)? false only on ESRCH; null when it cannot be told. */
  exists(pid: number): boolean | null;
}

export const linuxProbe: ProcessProbe = {
  platform: process.platform,
  host: () => hostname(),
  bootId() {
    try {
      return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } catch {
      return null;
    }
  },
  startTicks(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : null;
    }
    // The command name (field 2) is in parentheses and may contain spaces: fields after the last ')' are fixed.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return rest[19] ?? null; // field 22 overall = index 19 after field 2
  },
  selfPid: () => process.pid,
  exists(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ESRCH' ? false : code === 'EPERM' ? true : null;
    }
  },
};

/** Is the process that wrote this lock still running? Positive evidence only. */
export function judgeLock(record: LockRecord, probe: ProcessProbe): LockVerdict {
  if (record.host !== probe.host()) return 'uncertain';
  if (probe.platform !== 'linux') {
    // Without boot ids and start times only "no such process on this host" is proof; anything else is uncertain.
    return probe.exists(record.pid) === false ? 'stale' : 'uncertain';
  }
  const boot = probe.bootId();
  if (!boot) return 'uncertain';
  if (record.bootId && record.bootId !== boot) return 'stale';
  const ticks = probe.startTicks(record.pid);
  if (ticks === 'absent') return 'stale';
  if (ticks === null || record.bootId === null || record.startTicks === null) return 'uncertain';
  return ticks === record.startTicks ? 'running' : 'stale';
}

export class LockError extends Error {
  constructor(readonly code: 'server_running' | 'server_lock_uncertain' | 'maintenance_in_progress' | 'maintenance_lock_uncertain' | 'lock_race' | 'lock_unreadable') {
    super(code);
  }
}

export const serverLockPath = (databasePath: string) => join(dirname(databasePath), 'evie-server.lock');
export const maintenanceLockPath = (journalPath: string) => join(dirname(journalPath), '.maintenance.lock');

function readLock(path: string): LockRecord | null | 'unreadable' {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as LockRecord;
    if (typeof parsed.pid !== 'number' || typeof parsed.host !== 'string' || typeof parsed.token !== 'string') return 'unreadable';
    return parsed;
  } catch {
    return 'unreadable';
  }
}

export function fsyncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a file exclusively (fails if it exists), synced, then syncs its directory. */
function createExclusive(path: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDir(dirname(path));
  return true;
}

function newRecord(role: LockRecord['role'], probe: ProcessProbe, extra: Partial<LockRecord> = {}): LockRecord {
  const pid = probe.selfPid();
  const ticks = probe.platform === 'linux' ? probe.startTicks(pid) : null;
  return {
    role,
    pid,
    host: probe.host(),
    bootId: probe.platform === 'linux' ? probe.bootId() : null,
    startTicks: ticks === 'absent' ? null : ticks,
    token: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

/**
 * Removes a lock ONLY when judged stale; returns the verdict. The removal is a rename to a unique name first (so two
 * processes cannot both remove and recreate), then an unlink.
 */
function clearIfStale(path: string, probe: ProcessProbe, uncertainCode: LockError['code'], runningCode: LockError['code']): void {
  const existing = readLock(path);
  if (existing === null) return;
  if (existing === 'unreadable') throw new LockError('lock_unreadable');
  const verdict = judgeLock(existing, probe);
  if (verdict === 'running') throw new LockError(runningCode);
  if (verdict === 'uncertain') throw new LockError(uncertainCode);
  const aside = `${path}.stale-${crypto.randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch {
    throw new LockError('lock_race');
  }
  unlinkSync(aside);
  fsyncDir(dirname(path));
}

export interface HeldLock {
  path: string;
  record: LockRecord;
  release(): void;
  /** Maintenance only: record the current phase (write-new-then-rename, synced). */
  update(fields: Partial<Pick<LockRecord, 'phase' | 'rebuildId'>>): void;
}

function held(path: string, record: LockRecord): HeldLock {
  let current = record;
  return {
    path,
    get record() {
      return current;
    },
    release() {
      const now = readLock(path);
      if (now && now !== 'unreadable' && now.token === current.token) {
        unlinkSync(path);
        fsyncDir(dirname(path));
      }
    },
    update(fields) {
      current = { ...current, ...fields };
      const tmp = `${path}.update-${current.token}`;
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeSync(fd, JSON.stringify(current));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
      fsyncDir(dirname(path));
    },
  };
}

/**
 * The server at startup: refuses while a maintenance lock exists (whoever holds it), then takes the server lock
 * (clearing a positively stale one). Throws LockError otherwise.
 */
export function acquireServerLock(databasePath: string, journalPath: string | null, probe: ProcessProbe = linuxProbe): HeldLock {
  const path = serverLockPath(databasePath);
  clearIfStale(path, probe, 'server_lock_uncertain', 'server_running');
  const record = newRecord('server', probe);
  if (!createExclusive(path, JSON.stringify(record))) throw new LockError('lock_race');
  // Checked AFTER our lock exists: a maintenance command checks the server lock after creating its own, so at least
  // one of two racing processes sees the other.
  if (journalPath && journalPath !== ':memory:' && existsSync(maintenanceLockPath(journalPath))) {
    unlinkSync(path);
    throw new LockError('maintenance_in_progress');
  }
  return held(path, record);
}

/**
 * A recovery command: takes the maintenance lock (an existing one only if its holder is positively gone), then requires
 * the server lock to be absent or positively stale. Throws LockError otherwise (and releases what it took).
 */
export function acquireMaintenanceLock(journalPath: string, databasePath: string, probe: ProcessProbe = linuxProbe, rebuildId?: string): HeldLock {
  const path = maintenanceLockPath(journalPath);
  clearIfStale(path, probe, 'maintenance_lock_uncertain', 'maintenance_in_progress');
  const record = newRecord('maintenance', probe, rebuildId ? { rebuildId, phase: 'acquired' } : { phase: 'acquired' });
  if (!createExclusive(path, JSON.stringify(record))) throw new LockError('lock_race');
  const lock = held(path, record);
  try {
    clearIfStale(serverLockPath(databasePath), probe, 'server_lock_uncertain', 'server_running');
  } catch (error) {
    lock.release();
    throw error;
  }
  return lock;
}

/** What a previous (crashed) maintenance holder recorded, if its lock is still there. Read-only. */
export function previousMaintenance(journalPath: string): LockRecord | null {
  const r = readLock(maintenanceLockPath(journalPath));
  return r === 'unreadable' ? null : r;
}
