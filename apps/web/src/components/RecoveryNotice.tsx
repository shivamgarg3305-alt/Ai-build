import { useState } from 'react';
import { useAuth } from '../hooks/useAuth';

/**
 * F2.3: shown on every page, after every sign-in, until acknowledged: the password was reset with a recovery code. If
 * that was not the owner, someone has one of the codes.
 */
export function RecoveryNotice() {
  const { state, acknowledgeRecovery } = useAuth();
  const [busy, setBusy] = useState(false);
  const at = state.status === 'signedIn' ? state.user.recoveryNoticeAt : null;
  if (!at) return null;
  return (
    <div className="notice" role="alert">
      <p>
        <strong>Your password was reset with a recovery code</strong> on {new Date(at).toLocaleString()}. Every device was
        signed out. If this was not you, change your password and generate new recovery codes in Settings now.
      </p>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void acknowledgeRecovery().finally(() => setBusy(false));
        }}
      >
        I understand
      </button>
    </div>
  );
}
