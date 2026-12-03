import { useCallback, useEffect, useState } from 'react';
import type { SecurityStatus } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, fetchSecurityStatus, setEmergencySwitch } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const AUDIT_LABEL: Record<SecurityStatus['audit']['status'], string> = {
  verified: 'Verified',
  failed: 'FAILED verification',
  unsealed: 'Not sealed yet',
  error: 'Could not be checked',
};
const LEVEL: Record<SecurityStatus['warnings'][number]['level'], string> = { critical: 'Critical', warning: 'Warning', info: 'Note' };

/**
 * Security status and emergency switches (F2.7, owner only). Shows key CONFIGURATION (names and version ids, never a
 * value), the audit-log check, device and permission counts, and outstanding warnings. Each emergency switch turns one
 * capability off or back on; either change asks for your password if you have not entered it in the last 10 minutes.
 */
export function SecurityCard() {
  const flow = useSensitiveAction();
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchSecurityStatus(controller.signal)
      .then((s) => !controller.signal.aborted && setStatus(s))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const toggle = useCallback(
    (name: string, label: string, active: boolean) =>
      void flow.start(`${active ? 'switch off' : 'switch on'}: ${label}`, async () => {
        await setEmergencySwitch(name, !active);
        flow.setMessage(`${label} is now ${active ? 'off' : 'on'}.`);
        setAttempt((n) => n + 1);
      }),
    [flow],
  );

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load the security status" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!status) return <LoadingPanel label="Loading the security status" />;

  return (
    <div className="panel">
      {status.warnings.length > 0 ? (
        <ul className="session-list" aria-label="Security warnings">
          {status.warnings.map((w) => (
            <li key={`${w.code}-${w.message}`} className="session-item">
              <div>
                <strong>{LEVEL[w.level]}</strong>
                <p className="session-meta">{w.message}</p>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">No outstanding security warnings.</p>
      )}
      <dl className="facts">
        <div><dt>Audit log</dt><dd>{AUDIT_LABEL[status.audit.status]}{status.audit.status === 'verified' ? `, ${status.audit.entries} entries` : ''}</dd></div>
        <div><dt>Signed-in devices</dt><dd>{status.sessions.active}</dd></div>
        <div><dt>Trusted browsers</dt><dd>{status.devices.active}</dd></div>
        <div><dt>Permissions on</dt><dd>{status.permissions.enabled}</dd></div>
        <div><dt>Actions waiting</dt><dd>{status.actions.awaitingApproval + status.actions.approved}</dd></div>
        {status.encryption ? (
          <div>
            <dt>Encryption keys</dt>
            <dd>
              {!status.encryption.initialised
                ? 'Not set up (set up on the server: npm run security:recovery-key -- setup)'
                : status.encryption.healthy
                  ? `Healthy, ${status.encryption.keyVersions} key versions. Recovery key last checked ${status.encryption.lastRecoveryCheckAt ? new Date(status.encryption.lastRecoveryCheckAt).toLocaleDateString() : 'never'}.`
                  : `NOT healthy (${status.encryption.problem})`}
            </dd>
          </div>
        ) : null}
        {status.keys.map((k) => (
          <div key={k.name}>
            <dt>{k.name}</dt>
            <dd>{k.configured ? (k.versions.length > 0 ? `Set (${k.versions.map((v) => v.id).join(', ')})` : 'Set') : k.ephemeral ? 'Temporary' : k.required ? 'MISSING' : 'Not set'}</dd>
          </div>
        ))}
      </dl>
      <h3 className="section-title">Emergency switches</h3>
      <ul className="session-list">
        {status.switches.map((s) => (
          <li key={s.name} className="session-item">
            <div>
              <strong>{s.label}</strong>
              <p className="session-meta">{!s.available ? 'Not built yet: always off.' : s.forcedOff ? 'Forced off by the server configuration.' : s.active ? 'On.' : 'Switched off.'}</p>
            </div>
            {s.available && !s.forcedOff ? (
              <button type="button" className={s.active ? 'btn' : 'btn btn-primary'} aria-label={`${s.active ? 'Switch off' : 'Switch on'}: ${s.label}`} disabled={flow.busy} onClick={() => toggle(s.name, s.label, s.active)}>
                {s.active ? 'Switch off' : 'Switch on'}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      <ReauthForm flow={flow} id="security-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}
