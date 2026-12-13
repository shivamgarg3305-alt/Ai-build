// R6: one background tick for the bound owner (the in-process scheduler calls this; tests call it with their own clock).
//   1. scheduled source checks (integrations/scheduled-health.ts), when the owner turned them on;
//   2. the proactive run (proactive.ts): reminders and alerts due now, each exactly once.
// Each part records its own outcome; a failure of one never stops the other.
import type { Database } from '../db/types';
import type { EmergencySwitchName, SessionKey } from '../env';
import { runScheduledHealthChecks, type ScheduledHealthResult } from '../integrations/scheduled-health';
import { runProactive } from './proactive';

export interface BackgroundDeps {
  db: Database;
  auditKeys: readonly SessionKey[];
  forcedOff: readonly EmergencySwitchName[];
}

export async function backgroundTick(deps: BackgroundDeps, now: Date): Promise<{ owner: boolean; health: ScheduledHealthResult | null; proactive: { created: number; considered: number } | null; errors: string[] }> {
  const owner = await deps.db.first<{ user_id: string }>('SELECT user_id FROM owner_binding WHERE id = 1');
  if (!owner) return { owner: false, health: null, proactive: null, errors: [] };
  const errors: string[] = [];
  let health: ScheduledHealthResult | null = null;
  try {
    health = await runScheduledHealthChecks({ db: deps.db, auditKeys: deps.auditKeys, forcedOff: deps.forcedOff, userId: owner.user_id, now });
  } catch (error) {
    errors.push(`health: ${error instanceof Error ? error.message : String(error)}`);
  }
  const proactive = await runProactive({ db: deps.db, userId: owner.user_id, now }, 'scheduler');
  return { owner: true, health, proactive, errors };
}
