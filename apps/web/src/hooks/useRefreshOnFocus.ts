import { useEffect, useRef } from 'react';

const MIN_GAP_MS = 5_000;

/**
 * F7: re-reads the server's copy when this device comes back: the app returns to the foreground, the window regains
 * focus, or the connection returns. Changes made on another device (a memory corrected on the phone, a goal updated on
 * the laptop) then appear without a manual reload. At most once every 5 seconds. The server stays the source of truth;
 * nothing is cached here.
 */
export function useRefreshOnFocus(refresh: () => void): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    let last = Date.now();
    const run = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < MIN_GAP_MS) return;
      last = Date.now();
      latest.current();
    };
    const online = () => {
      last = Date.now();
      latest.current();
    };
    document.addEventListener('visibilitychange', run);
    window.addEventListener('focus', run);
    window.addEventListener('online', online);
    return () => {
      document.removeEventListener('visibilitychange', run);
      window.removeEventListener('focus', run);
      window.removeEventListener('online', online);
    };
  }, []);
}
