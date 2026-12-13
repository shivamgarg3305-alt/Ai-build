// R6 (docs/NOTIFICATIONS.md, "Scheduled source checks"): checks connected sources on a schedule, when the owner turned
// them on (preferences.proactive.healthChecks; off by default). Each check is the existing health check (service.ts
// checkHealth): it asks the provider whether the credential is still honoured and records the answer exactly as a
// check the owner asked for would (reachable, unreachable, expired, rejected; audited; notified once per change).
//
//   which        connections that are CONNECTED only: a disconnected (revoked) connection is never contacted, and an
//                expired or rejected one waits for the owner to reconnect it. Only providers that declare a
//                credential-only check (providers.ts `scheduledCheck`) are checked: such a check reads no records, no
//                messages, no account details. The Gmail adapter (not registered) declares none: its check reads the
//                account profile.
//   switch       nothing is contacted while the integrations emergency switch is off.
//   how often    at most once an hour per connection after its last contact (check, import or failure); while a source
//                keeps failing, the gap doubles (2, 4 hours) up to 6 hours. One check per connection per run, and never
//                a second one while the first has not answered.
//   honesty      a failed check is recorded as a failure (never as healthy); a check that could not run at all (the
//                switch went off, the connection changed meanwhile) records nothing and is reported as skipped.
import { DEFAULT_PROACTIVE } from '@assistant/shared';
import { getPreferences } from '../notifications/service';
import { isActive } from '../security/switches';
import { providerOf } from './providers';
import { checkHealth, type IntegrationContext } from './service';

export const HEALTH_CHECK_MIN_INTERVAL_MINUTES = 60;
export const HEALTH_CHECK_MAX_INTERVAL_MINUTES = 6 * 60;

/** The gap after the last contact before the next scheduled check: 1 hour, doubling per consecutive failure, at most 6. */
export function healthCheckIntervalMinutes(consecutiveFailures: number): number {
  return Math.min(HEALTH_CHECK_MIN_INTERVAL_MINUTES * 2 ** Math.min(Math.max(consecutiveFailures, 0), 8), HEALTH_CHECK_MAX_INTERVAL_MINUTES);
}

export type HealthCheckSkip = 'off' | 'switch_off' | 'not_supported' | 'recent' | 'in_progress' | 'failed_to_run';
/** Connections being checked right now in this process: a slow provider is never asked again until it answers. */
const inFlight = new Set<string>();
export interface ScheduledHealthResult {
  checked: { provider: string; state: string }[];
  skipped: { provider: string | null; reason: HealthCheckSkip }[];
}

export async function runScheduledHealthChecks(ctx: IntegrationContext): Promise<ScheduledHealthResult> {
  const out: ScheduledHealthResult = { checked: [], skipped: [] };
  const { preferences } = await getPreferences(ctx.db, ctx.userId);
  if (!(preferences.proactive ?? DEFAULT_PROACTIVE).healthChecks) return (out.skipped.push({ provider: null, reason: 'off' }), out);
  if (!(await isActive(ctx.db, ctx.forcedOff, 'integrations'))) return (out.skipped.push({ provider: null, reason: 'switch_off' }), out);
  const rows = await ctx.db.all<{ provider: string; connected_at: string; last_checked_at: string | null; last_import_at: string | null; last_failure_at: string | null; consecutive_failures: number }>(
    "SELECT provider, connected_at, last_checked_at, last_import_at, last_failure_at, consecutive_failures FROM integration_connections WHERE user_id = ? AND status = 'connected' ORDER BY provider",
    [ctx.userId],
  );
  for (const row of rows) {
    const provider = providerOf(row.provider);
    if (provider?.scheduledCheck !== 'credential_only') {
      out.skipped.push({ provider: row.provider, reason: 'not_supported' });
      continue;
    }
    const last = Math.max(...[row.connected_at, row.last_checked_at, row.last_import_at, row.last_failure_at].filter((t): t is string => t !== null).map((t) => Date.parse(t)));
    if (ctx.now.getTime() - last < healthCheckIntervalMinutes(row.consecutive_failures) * 60_000) {
      out.skipped.push({ provider: row.provider, reason: 'recent' });
      continue;
    }
    const key = `${ctx.userId}:${row.provider}`;
    if (inFlight.has(key)) {
      out.skipped.push({ provider: row.provider, reason: 'in_progress' });
      continue;
    }
    inFlight.add(key);
    try {
      const info = await checkHealth(ctx, row.provider);
      out.checked.push({ provider: row.provider, state: info.health.state });
    } catch {
      out.skipped.push({ provider: row.provider, reason: 'failed_to_run' });
    } finally {
      inFlight.delete(key);
    }
  }
  return out;
}
