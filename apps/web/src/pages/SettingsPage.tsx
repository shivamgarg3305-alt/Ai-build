import { AiStatusCard } from '../components/AiStatusCard';
import { ConnectionsCard } from '../components/ConnectionsCard';
import { ContinuityCard } from '../components/ContinuityCard';
import { ExportPanel } from '../components/ExportPanel';
import { FamilyCard } from '../components/FamilyCard';
import { NotificationsCard } from '../components/NotificationsCard';
import { HealthCard } from '../components/HealthCard';
import { PendingActionsCard, PermissionsCard } from '../components/PermissionsCard';
import { RecoveryCodesCard } from '../components/RecoveryCodesCard';
import { SecurityCard } from '../components/SecurityCard';
import { SessionsCard } from '../components/SessionsCard';
import { TrustedDevicesCard } from '../components/TrustedDevicesCard';
import { useAuth } from '../hooks/useAuth';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { exportArchive, exportArchivePlaintext } from '../lib/api';

export function SettingsPage() {
  const { state, signOut } = useAuth();
  const archiveFlow = useSensitiveAction();
  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Settings</h1>
      </header>
      <h2 className="section-title">Notifications</h2>
      <NotificationsCard />
      <h2 className="section-title section-gap">Assistant AI</h2>
      <AiStatusCard />
      <h2 className="section-title section-gap">System status</h2>
      <HealthCard />
      <h2 className="section-title section-gap">Security</h2>
      <SecurityCard />
      <h2 className="section-title section-gap">What EVIE may do</h2>
      <PermissionsCard />
      <h2 className="section-title section-gap">Connections</h2>
      <ConnectionsCard />
      <h2 className="section-title section-gap">Waiting for your approval</h2>
      <PendingActionsCard />
      <h2 className="section-title section-gap">Devices</h2>
      <SessionsCard />
      <h2 className="section-title section-gap">Trusted browsers</h2>
      <TrustedDevicesCard />
      <h2 className="section-title section-gap">Recovery codes</h2>
      <RecoveryCodesCard />
      <h2 className="section-title section-gap">Continuity and costs</h2>
      <ContinuityCard />
      <h2 className="section-title section-gap">Whole archive</h2>
      <p className="hint">Everything EVIE keeps for you in one file (memories, life records, conversations and preferences), to keep a copy or to move to a new host. It opens without EVIE (docs/ARCHIVE.md).</p>
      <ExportPanel what="whole archive" prefix="evie-archive" flow={archiveFlow} encrypted={exportArchive} plaintext={exportArchivePlaintext} />
      <ReauthForm flow={archiveFlow} id="archive-reauth-password" />
      {archiveFlow.message ? <p className="notice" role="status">{archiveFlow.message}</p> : null}
      <h2 className="section-title section-gap">Family access</h2>
      <FamilyCard />
      <h2 className="section-title section-gap">Account</h2>
      <div className="panel">
        {state.status === 'signedIn' ? <p className="hint">Signed in as {state.user.displayName} ({state.user.email}).</p> : null}
        <button type="button" className="btn" onClick={() => void signOut()}>Sign out</button>
      </div>
    </section>
  );
}
