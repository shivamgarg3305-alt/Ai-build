import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, fetchNotificationPreferences, fetchNotifications } from '../lib/api';
import { PREFERENCES_CHANGED_EVENT, browserNotificationState, createBrowserNotifier, showInBrowser } from '../lib/browser-notifications';

/**
 * R6: shows new notifications through the browser while EVIE is open, when the owner turned it on and this browser
 * allowed it (lib/browser-notifications.ts). Renders nothing. Without permission it makes no request at all. Its checks
 * are background requests (they never extend the session), and they stop when the session has ended.
 */
export function BrowserNotifier() {
  const navigate = useNavigate();
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      if (browserNotificationState() !== 'granted') return setEnabled(false);
      fetchNotificationPreferences(controller.signal).then(
        (r) => !controller.signal.aborted && setEnabled(r.preferences.browser === true),
        () => !controller.signal.aborted && setEnabled(false),
      );
    };
    load();
    window.addEventListener(PREFERENCES_CHANGED_EVENT, load);
    return () => {
      controller.abort();
      window.removeEventListener(PREFERENCES_CHANGED_EVENT, load);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const notifier = createBrowserNotifier({
      fetchInbox: async () => (await fetchNotifications('inbox', undefined, { background: true })).notifications,
      stopOn: (error) => error instanceof ApiError && error.status === 401,
      show: (n) =>
        showInBrowser(n, () => {
          window.focus();
          navigate('/settings');
        }),
    });
    notifier.start();
    return () => notifier.stop();
  }, [enabled, navigate]);

  return null;
}
