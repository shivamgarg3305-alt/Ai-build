// R6: the in-process proactive scheduler (Node entry only). A timer inside the server process runs one proactive check
// for the bound owner every interval, and once shortly after start (catching up anything missed while the server was
// down). Ticks never overlap; a failing tick is logged and the next one runs. Nothing runs when the server is not
// running: missed reminders are handled by proactive.ts (late within the day, stale after). Not a push service.
import type { Logger } from '../logger';

export interface ProactiveScheduler {
  stop(): void;
  /** Runs one tick now (tests and start-up); resolves when it is done. */
  tick(): Promise<void>;
}

export function startProactiveScheduler(options: { intervalMs: number; run: () => Promise<void>; logger: Logger; firstDelayMs?: number }): ProactiveScheduler {
  let busy = false;
  let stopped = false;
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      await options.run();
    } catch (error) {
      options.logger.warn('proactive check failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(() => void tick(), options.firstDelayMs ?? 5_000);
  const timer = setInterval(() => void tick(), options.intervalMs);
  first.unref?.();
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
    tick,
  };
}
