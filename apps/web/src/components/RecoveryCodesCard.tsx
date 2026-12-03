import { useCallback, useEffect, useState } from 'react';
import type { RecoveryStatus } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, fetchRecoveryStatus, generateRecoveryCodes } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

/**
 * Recovery codes (F2.3). They are the only way back in if you forget your password. They are shown ONCE, right after
 * you generate them, and this app keeps them only on screen until you confirm you saved them (never in storage).
 * Generating new codes needs your password again and makes every earlier code stop working.
 */
export function RecoveryCodesCard() {
  const flow = useSensitiveAction();
  const [status, setStatus] = useState<RecoveryStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [confirmingReplace, setConfirmingReplace] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchRecoveryStatus(controller.signal)
      .then((s) => !controller.signal.aborted && setStatus(s))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const generate = useCallback(() => {
    setConfirmingReplace(false);
    void flow.start('generate new recovery codes', async () => {
      setCodes(await generateRecoveryCodes());
      setAttempt((n) => n + 1);
    });
  }, [flow]);

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load your recovery codes" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!status) return <LoadingPanel label="Loading your recovery codes" />;

  return (
    <div className="panel">
      {codes ? (
        <div className="reauth" role="region" aria-label="Your new recovery codes">
          <strong>Save these codes now. They will not be shown again.</strong>
          <p className="hint">Each code works once, to reset your password if you forget it. Keep them somewhere safe and offline.</p>
          <ol className="recovery-codes">
            {codes.map((code) => (
              <li key={code}>{code}</li>
            ))}
          </ol>
          <button type="button" className="btn btn-primary" onClick={() => setCodes(null)}>I have saved these codes</button>
        </div>
      ) : (
        <>
          <p className="hint">
            {status.generatedAt
              ? `${status.remaining} of ${status.total} codes unused. Generated ${new Date(status.generatedAt).toLocaleString()}.`
              : 'No recovery codes yet. Without them, a forgotten password cannot be reset.'}
          </p>
          {status.generatedAt && status.remaining <= 3 ? <p className="notice" role="status">Few codes left. Generate a new set.</p> : null}
          {confirmingReplace ? (
            <div className="reauth" role="alertdialog" aria-labelledby="replace-codes-title">
              <strong id="replace-codes-title">Replace your recovery codes?</strong>
              <p className="hint">Every code you saved before will stop working.</p>
              <div className="msg-actions">
                <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={generate}>Generate new codes</button>
                <button type="button" className="btn" onClick={() => setConfirmingReplace(false)} disabled={flow.busy}>Cancel</button>
              </div>
            </div>
          ) : (
            <button type="button" className="btn" disabled={flow.busy} onClick={() => (status.generatedAt ? setConfirmingReplace(true) : generate())}>
              {status.generatedAt ? 'Generate new codes' : 'Generate recovery codes'}
            </button>
          )}
        </>
      )}
      <ReauthForm flow={flow} id="recovery-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}
