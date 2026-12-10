// R4 (docs/CONTINUITY.md): continuity and cost monitoring for the owner. Sizes, counts and dates only: never content,
// never a key. Portable parts (database pages, the AI usage ledger, the audit log) are measured here; host files
// (database files, stored files, backup sets) come from the host's own probe where one exists (Node: hostUsageProbe).
import type { ContinuityStatus } from '@assistant/shared';
import type { Database } from '../db/types';
import type { AppConfig } from '../env';

/**
 * The storage figure budgeted against: the Cloudflare D1 free-tier database size the plan assumed (500 MB). A planning
 * figure, not a verified current limit; no host is chosen yet (gate H).
 */
export const STORAGE_BUDGET_BYTES = 500 * 1024 * 1024;
const WARN_PERCENT = 80;
const BACKUP_STALE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

export interface HostUsage {
  databaseFilesBytes: number;
  fileStorageBytes: number;
  backupBytes: number;
  backups: { configured: boolean; complete: number; lastBackupAt: string | null };
}

export async function continuityStatus(db: Database, config: AppConfig, ownerId: string, now: Date, host: (() => Promise<HostUsage>) | undefined, aiRegistered: boolean): Promise<ContinuityStatus> {
  // (A runtime that refuses pragma functions reports 0 rather than failing the whole status.)
  const page = await db.first<{ n: number }>('SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()').catch(() => null);
  const databaseBytes = page?.n ?? 0;
  const usage = async (since: Date) =>
    (await db.first<{ requests: number; tokens: number }>(
      "SELECT COUNT(*) AS requests, COALESCE(SUM(COALESCE(total_tokens, estimated_tokens)), 0) AS tokens FROM ai_usage WHERE user_id = ? AND created_at >= ? AND status <> 'started'",
      [ownerId, since.toISOString()],
    )) ?? { requests: 0, tokens: 0 };
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const lastEvent = async (events: string[]) =>
    (await db.first<{ at: string | null }>(`SELECT MAX(created_at) AS at FROM audit_logs WHERE event IN (${events.map(() => '?').join(', ')})`, events))?.at ?? null;
  let hostUsage: HostUsage | null = null;
  try {
    hostUsage = host ? await host() : null;
  } catch {
    hostUsage = null;
  }
  const status: ContinuityStatus = {
    checkedAt: now.toISOString(),
    storage: {
      databaseBytes,
      host: hostUsage ? { databaseFilesBytes: hostUsage.databaseFilesBytes, fileStorageBytes: hostUsage.fileStorageBytes, backupBytes: hostUsage.backupBytes } : null,
      budgetBytes: STORAGE_BUDGET_BYTES,
      usedPercent: Math.round((databaseBytes / STORAGE_BUDGET_BYTES) * 1000) / 10,
    },
    ai: {
      enabled: config.ai.activation === 'active',
      providerConfigured: aiRegistered,
      today: await usage(midnight),
      last30Days: await usage(new Date(now.getTime() - 30 * DAY)),
      limits: { requestsPerDay: config.ai.limits.requestsPerDay, tokensPerDay: config.ai.limits.tokensPerDay },
    },
    paidServices: [],
    backups: hostUsage?.backups ?? { configured: false, complete: 0, lastBackupAt: null },
    archive: {
      lastExportAt: await lastEvent(['archive.exported', 'memory.exported', 'life.exported']),
      lastImportAt: await lastEvent(['archive.imported']),
      lastRestoreAt: await lastEvent(['database.restored']),
    },
    warnings: [],
  };
  const warn = (code: string, message: string) => status.warnings.push({ code, message });
  if (status.storage.usedPercent >= WARN_PERCENT) warn('storage_near_budget', `The database uses ${status.storage.usedPercent}% of the ${Math.round(STORAGE_BUDGET_BYTES / 1048576)} MB free-tier budget.`);
  if (status.ai.enabled && status.ai.limits.requestsPerDay > 0 && status.ai.today.requests >= status.ai.limits.requestsPerDay * (WARN_PERCENT / 100)) warn('ai_near_daily_limit', 'AI requests today are near the daily limit.');
  if (status.ai.enabled && status.ai.limits.tokensPerDay > 0 && status.ai.today.tokens >= status.ai.limits.tokensPerDay * (WARN_PERCENT / 100)) warn('ai_tokens_near_daily_limit', 'AI tokens today are near the daily limit.');
  if (!status.backups.configured) warn('backups_not_configured', 'Backups are not configured on this host (RUNBOOKS.md runbook 8d).');
  else if (!status.backups.lastBackupAt) warn('no_backup', 'There is no complete backup yet.');
  else if (now.getTime() - Date.parse(status.backups.lastBackupAt) > BACKUP_STALE_DAYS * DAY) warn('backup_stale', `The last complete backup is more than ${BACKUP_STALE_DAYS} days old.`);
  if (!status.archive.lastExportAt) warn('no_export', 'No export has been made yet: an export is the only copy that opens without this host (docs/ARCHIVE.md).');
  return status;
}
