import { useCallback, useEffect, useState } from 'react';
import type { DeviceInfo } from '@assistant/shared';
import { useAuth } from '../hooks/useAuth';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, fetchDevices, revokeDevice } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const when = (iso: string) => new Date(iso).toLocaleString();

/**
 * Trusted browsers (F2.3). A browser becomes trusted when you sign in on it. It still needs your password; being
 * trusted only lets it keep signing in while someone else is guessing your password. Removing another browser needs
 * your password again; removing this one simply signs it out.
 */
export function TrustedDevicesCard() {
  const { recheck } = useAuth();
  const flow = useSensitiveAction();
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchDevices(controller.signal)
      .then((list) => !controller.signal.aborted && setDevices(list))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const remove = useCallback(
    (device: DeviceInfo) =>
      void flow.start(device.current ? 'stop trusting this browser' : `stop trusting ${device.label}`, async () => {
        await revokeDevice(device.id);
        if (device.current) recheck(); // this browser was signed out
        else {
          flow.setMessage(`${device.label} is no longer trusted and was signed out.`);
          setAttempt((n) => n + 1);
        }
      }),
    [flow, recheck],
  );

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load your trusted browsers" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!devices) return <LoadingPanel label="Loading your trusted browsers" />;

  return (
    <div className="panel">
      <p className="hint">
        Browsers you have signed in on. They still need your password, but they keep working when someone else is
        guessing it. Remove any you do not recognise.
      </p>
      {devices.length === 0 ? <p className="hint">No trusted browsers yet. Signing in registers this one.</p> : null}
      <ul className="session-list">
        {devices.map((device) => (
          <li key={device.id} className="session-item">
            <div>
              <strong>{device.label}</strong>
              {device.current ? <span className="session-tag">This browser</span> : null}
              <p className="session-meta">Last used {when(device.lastUsedAt)}. Trusted since {when(device.createdAt)}.</p>
            </div>
            <button type="button" className="btn" disabled={flow.busy} aria-label={device.current ? 'Stop trusting this browser' : `Stop trusting ${device.label}`} onClick={() => remove(device)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <ReauthForm flow={flow} id="device-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}
