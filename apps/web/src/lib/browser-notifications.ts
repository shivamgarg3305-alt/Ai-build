// R6 browser notifications (docs/NOTIFICATIONS.md, "Browser notifications").
//
// What this is: while EVIE is OPEN in a browser (a tab or the installed app), new notifications
// are also shown by the browser, on a device where the owner allowed it, when the owner turned "Show in this browser"
// on. What it is not: push. When EVIE is closed nothing reaches the device (that needs a push service, which is
// blocked); the inbox in the app stays the reliable record.
//
//   permission   asked for only when the owner presses "Allow in this browser" (never on load, never by a timer).
//                Denied or unsupported is explained; EVIE cannot ask again after a denial, only the browser's settings
//                can change it.
//   content      the notification's title and short text only: dates and kinds, never a reminder's text, a goal's or a
//                task's name (those are read inside EVIE only), so a locked screen shows nothing personal.
//   which        only notifications that ARRIVE while the page is open (the first check after opening only remembers
//                what is already there), unread and shown in the inbox (quiet hours, preferences, snooze and dismiss
//                apply as in the app). Each once per page; the browser tag merges the same one from two open tabs.
//   storage      none: what was shown is remembered in memory for the life of the page only.
//   session      each check is marked as background (BACKGROUND_HEADER): it never extends the session's idle timeout.
//                When the session has ended (401) the checks stop, and the app asks for a normal sign-in.
//   timing       a check every minute while the page is open. Browsers may slow timers in a background tab (not
//                measured here); verified: Chromium (headless) creates the notification through the service worker.
import type { NotificationInfo } from '@assistant/shared';

export type BrowserNotificationState = 'unsupported' | 'insecure' | 'default' | 'granted' | 'denied';

interface NotificationScope {
  Notification?: { permission: NotificationPermission; requestPermission(): Promise<NotificationPermission> } & (new (title: string, options?: NotificationOptions) => Notification);
  isSecureContext?: boolean;
  navigator?: { serviceWorker?: { getRegistration(): Promise<ServiceWorkerRegistration | undefined> } };
}
const scopeOf = (scope?: NotificationScope): NotificationScope => scope ?? (globalThis as unknown as NotificationScope);

/** What this browser can do for EVIE now. Reads the permission; never asks for it. */
export function browserNotificationState(scope?: NotificationScope): BrowserNotificationState {
  const s = scopeOf(scope);
  if (!s.Notification) return 'unsupported';
  if (s.isSecureContext === false) return 'insecure';
  const p = s.Notification.permission;
  return p === 'granted' || p === 'denied' ? p : 'default';
}

/** Asks the browser for permission. Call ONLY from the owner's own action (a button press). */
export async function requestBrowserPermission(scope?: NotificationScope): Promise<BrowserNotificationState> {
  const s = scopeOf(scope);
  const state = browserNotificationState(s);
  if (state !== 'default') return state;
  try {
    await s.Notification!.requestPermission();
  } catch {
    // Some browsers reject instead of answering; the state below is what counts.
  }
  return browserNotificationState(s);
}

export const BROWSER_NOTIFICATION_ICON = '/icons/icon-192.png';

/**
 * Shows one notification through the browser: through the service worker when one is registered (the only way on
 * Android Chrome, and it focuses EVIE when tapped), otherwise directly. false when the browser refused.
 */
export async function showInBrowser(n: Pick<NotificationInfo, 'id' | 'title' | 'body'>, onOpen: () => void, scope?: NotificationScope): Promise<boolean> {
  const s = scopeOf(scope);
  if (browserNotificationState(s) !== 'granted') return false;
  const options: NotificationOptions = { body: n.body, tag: `evie-${n.id}`, icon: BROWSER_NOTIFICATION_ICON };
  try {
    const registration = await s.navigator?.serviceWorker?.getRegistration().catch(() => undefined);
    if (registration) {
      await registration.showNotification(n.title, options);
      return true;
    }
    const shown = new s.Notification!(n.title, options);
    shown.onclick = () => {
      shown.close();
      onOpen();
    };
    return true;
  } catch {
    return false;
  }
}

export const BROWSER_CHECK_INTERVAL_MS = 60_000;
const REMEMBERED = 1000;

/**
 * Checks the inbox on an interval and shows what arrived since the page opened. The first check only remembers what
 * is already there. Checks never overlap; a failed check is simply tried again at the next interval.
 */
export function createBrowserNotifier(options: {
  fetchInbox: () => Promise<NotificationInfo[]>;
  show: (n: NotificationInfo) => Promise<boolean>;
  intervalMs?: number;
  /** A failure after which checking stops for good (the session has ended). */
  stopOn?: (error: unknown) => boolean;
}) {
  const seen = new Set<string>();
  let seeded = false;
  let busy = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
  const remember = (id: string) => {
    seen.add(id);
    if (seen.size > REMEMBERED) seen.delete(seen.values().next().value as string);
  };
  const check = async (): Promise<number> => {
    if (busy || stopped) return 0;
    busy = true;
    let shown = 0;
    try {
      const inbox = await options.fetchInbox();
      for (const n of inbox) {
        if (seen.has(n.id)) continue;
        remember(n.id);
        if (!seeded || n.read || !n.visible) continue;
        if (await options.show(n)) shown++;
      }
      seeded = true;
    } catch (error) {
      // Offline: nothing is shown; the next check tries again. Signed out: no more checks.
      if (options.stopOn?.(error)) stop();
    } finally {
      busy = false;
    }
    return shown;
  };
  return {
    start() {
      if (timer || stopped) return;
      void check();
      timer = setInterval(() => void check(), options.intervalMs ?? BROWSER_CHECK_INTERVAL_MS);
    },
    stop,
    check,
    get stopped() {
      return stopped;
    },
  };
}

/** The event the preferences form sends after saving, so the notifier picks the change up at once. */
export const PREFERENCES_CHANGED_EVENT = 'evie:notification-preferences';
