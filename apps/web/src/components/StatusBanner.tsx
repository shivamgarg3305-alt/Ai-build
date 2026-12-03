import { useEffect, useState } from 'react';
import { useOnline } from '../hooks/useNetwork';
import { applyUpdate, onUpdateReady } from '../lib/pwa';

/**
 * F7 app-wide status: offline, and "a new version is ready". Black and white only; the wording never claims that
 * anything works offline. Nothing private is kept on this device, so offline means nothing can be read or sent.
 */
export function StatusBanner() {
  const online = useOnline();
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => onUpdateReady(setUpdateReady), []);
  return (
    <>
      {online ? null : (
        <p className="banner" role="status" aria-live="polite">
          <strong>You are offline.</strong> Nothing is stored on this device, so new messages and changes cannot be loaded or sent until the connection returns. EVIE will catch up automatically.
        </p>
      )}
      {updateReady ? (
        <p className="banner" role="status" aria-live="polite">
          <strong>A new version of EVIE is ready.</strong>{' '}
          <button type="button" className="btn-link" onClick={applyUpdate}>Reload to update</button>
        </p>
      ) : null}
    </>
  );
}
