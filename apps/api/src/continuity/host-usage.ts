// R4: the Node host's probe for continuity status (sizes of the database files, stored files and backup sets, and the
// backup inventory). Node only (node:fs); the Worker entry has none, and the status then says "not measurable".
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listBackups } from '../crypto/backup';
import type { AppConfig } from '../env';
import type { HostUsage } from './status';

function sizeOf(path: string): number {
  try {
    const s = statSync(path);
    if (!s.isDirectory()) return s.size;
    return readdirSync(path).reduce((n, name) => n + sizeOf(join(path, name)), 0);
  } catch {
    return 0;
  }
}

export function hostUsageProbe(config: AppConfig): () => Promise<HostUsage> {
  return async () => {
    const configured = Boolean(config.backup.dir && config.backup.journalDir);
    const sets = configured && existsSync(config.backup.dir!) ? listBackups({ config, now: () => new Date() }, 'primary').filter((s) => s.complete) : [];
    const last = sets.map((s) => s.createdAt).filter((x): x is string => Boolean(x)).sort().at(-1) ?? null;
    return {
      databaseFilesBytes: ['', '-wal', '-shm'].reduce((n, s) => n + sizeOf(`${config.databasePath}${s}`), 0),
      fileStorageBytes: sizeOf(config.storageDir),
      backupBytes: configured ? sizeOf(config.backup.dir!) + sizeOf(config.backup.journalDir!) : 0,
      backups: { configured, complete: sets.length, lastBackupAt: last },
    };
  };
}
