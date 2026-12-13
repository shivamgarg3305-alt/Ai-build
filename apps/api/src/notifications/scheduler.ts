// R6: the in-process background scheduler (Node entry only). A timer inside the server process runs one background tick
// for the bound owner (background.ts: scheduled source checks, then the proactive run) every interval, and once shortly
// after start (catching up anything missed while the server was down). Nothing runs when the server is not running:
// missed reminders are handled by proactive.ts (late, or missed after 7 days). Not a push service.
//
//   no overlap   a tick never starts while the previous one runs; it is skipped (and counted).
//   failures     a failing tick is logged and counted; the next tick runs as usual.
//   hung ticks   a tick still running after maxRunMs is given up on (logged, counted) so later ticks are not blocked
//                for ever. Giving up does not duplicate anything: every notification is claimed in a ledger first
//                (proactive.ts), and a source is never checked twice at once (scheduled-health.ts).
//   stop         stop() cancels the timers; a tick in progress finishes, and no new one starts.
import type { Logger } from '../logger';

export interface SchedulerStats {
  ticks: number;
  completed: number;
  failed: number;
  skippedBusy: number;
  timedOut: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  running: boolean;
}

export interface ProactiveScheduler {
  stop(): void;
  /** Runs one tick now (tests and start-up); resolves when it is done or given up on. */
  tick(): Promise<void>;
  stats(): SchedulerStats;
}

export function startProactiveScheduler(options: { intervalMs: number; run: () => Promise<void>; logger: Logger; firstDelayMs?: number; maxRunMs?: number; now?: () => Date }): ProactiveScheduler {
  const now = options.now ?? (() => new Date());
  const maxRunMs = options.maxRunMs ?? Math.max(options.intervalMs * 2, 60_000);
  let busy = false;
  let stopped = false;
  const stats: SchedulerStats = { ticks: 0, completed: 0, failed: 0, skippedBusy: 0, timedOut: 0, lastStartedAt: null, lastFinishedAt: null, running: false };
  const tick = async () => {
    if (stopped) return;
    if (busy) {
      stats.skippedBusy++;
      return;
    }
    busy = true;
    stats.ticks++;
    stats.running = true;
    stats.lastStartedAt = now().toISOString();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), maxRunMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      // The run's own failure is caught here, also when it arrives after the tick was given up on (never unhandled).
      const run = Promise.resolve()
        .then(() => options.run())
        .then(
          () => 'done' as const,
          (error: unknown) => {
            stats.failed++;
            options.logger.warn('background check failed', { error: error instanceof Error ? error.message : String(error) });
            return 'failed' as const;
          },
        );
      const outcome = await Promise.race([run, timeout]);
      if (outcome === 'timeout') {
        stats.timedOut++;
        options.logger.warn('background check still running; later checks are no longer held back by it', { maxRunMs });
      } else if (outcome === 'done') {
        stats.completed++;
      }
    } finally {
      clearTimeout(timer);
      busy = false;
      stats.running = false;
      stats.lastFinishedAt = now().toISOString();
    }
  };
  const first = setTimeout(() => void tick(), options.firstDelayMs ?? 5_000);
  const interval = setInterval(() => void tick(), options.intervalMs);
  (first as { unref?: () => void }).unref?.();
  (interval as { unref?: () => void }).unref?.();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(interval);
    },
    tick,
    stats: () => ({ ...stats }),
  };
}
