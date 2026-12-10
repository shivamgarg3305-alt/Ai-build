import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FamilyGrants, FamilyMemberInfo } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, createFamilyMember, fetchFamilyMembers, reissueFamilySetup, revokeFamilyMember, setFamilyGrants } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const grantText = (g: FamilyGrants) => (g.memories && g.life ? 'memories and life records' : g.memories ? 'memories' : g.life ? 'life records' : 'nothing');
const stateText: Record<FamilyMemberInfo['state'], string> = { awaiting_setup: 'Waiting for setup', active: 'Can sign in', revoked: 'Access revoked' };
const when = (iso: string) => new Date(iso).toLocaleString();

/**
 * Family legacy (docs/FAMILY.md). The owner gives family members their own READ-ONLY accounts: they see only the
 * memories and life records marked "shareable with family", of the kinds granted here, and nothing else. The setup
 * code is shown once, here, and is never stored in readable form. Revoking is immediate and final.
 */
export function FamilyCard() {
  const flow = useSensitiveAction();
  const [members, setMembers] = useState<FamilyMemberInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [label, setLabel] = useState('');
  const [grants, setGrants] = useState<FamilyGrants>({ memories: true, life: true });
  const [issued, setIssued] = useState<{ label: string; handle: string; setupCode: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<FamilyMemberInfo | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchFamilyMembers(controller.signal)
      .then((m) => !controller.signal.aborted && setMembers(m))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const add = (event: FormEvent) => {
    event.preventDefault();
    const name = label.trim();
    if (!name) return;
    void flow.start(`give ${name} a family account`, async () => {
      const r = await createFamilyMember(name, grants);
      setIssued({ label: r.member.label, handle: r.member.handle, setupCode: r.setupCode });
      setLabel('');
      reload();
    });
  };
  const change = (m: FamilyMemberInfo, next: FamilyGrants) =>
    void flow.start(`change what ${m.label} can see`, async () => {
      await setFamilyGrants(m.id, next);
      reload();
    });
  const reissue = (m: FamilyMemberInfo) =>
    void flow.start(`issue a new setup code for ${m.label}`, async () => {
      const r = await reissueFamilySetup(m.id);
      setIssued({ label: r.member.label, handle: r.member.handle, setupCode: r.setupCode });
      reload();
    });
  const revoke = (m: FamilyMemberInfo) => {
    setConfirmRevoke(null);
    void flow.start(`revoke ${m.label}'s access`, async () => {
      await revokeFamilyMember(m.id);
      reload();
    });
  };

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load family access" description={loadError} action={<button type="button" className="btn btn-primary" onClick={reload}>Try again</button>} />
      </div>
    );
  }
  if (!members) return <LoadingPanel label="Loading family access" />;

  return (
    <div className="panel">
      <p className="hint">
        Family members get their own sign-in and can only read the memories and life records you mark &ldquo;shareable with family&rdquo;. They never see
        anything private, your conversations, imported records or settings, and they cannot change anything.
      </p>
      {issued ? (
        <div className="reauth" role="region" aria-label="Family setup code">
          <strong>Give these to {issued.label}. The setup code will not be shown again.</strong>
          <p className="hint">They open the family page (/family), choose &ldquo;Set up my account&rdquo;, and choose their own password. The code works once, for 7 days.</p>
          <dl className="recovery-codes">
            <dt>Sign-in name</dt>
            <dd>{issued.handle}</dd>
            <dt>Setup code</dt>
            <dd>{issued.setupCode}</dd>
          </dl>
          <button type="button" className="btn btn-primary" onClick={() => setIssued(null)}>I have passed these on</button>
        </div>
      ) : null}
      {members.length === 0 ? <p className="hint">No family accounts yet.</p> : null}
      <ul className="session-list">
        {members.map((m) => (
          <li key={m.id} className="session-item">
            <div>
              <strong>{m.label}</strong> <span className="session-tag">{stateText[m.state]}</span>
              <p className="session-meta">
                Sign-in name {m.handle}. {m.state === 'revoked' ? `Revoked ${when(m.revokedAt!)}.` : `Can read shared ${grantText(m.grants)}.`}
                {m.state === 'awaiting_setup' && m.setupExpiresAt ? ` Setup code valid until ${when(m.setupExpiresAt)}.` : ''}
              </p>
              {m.state !== 'revoked' ? (
                <div className="msg-actions">
                  <label><input type="checkbox" checked={m.grants.memories} disabled={flow.busy} onChange={(e) => change(m, { ...m.grants, memories: e.target.checked })} /> Memories</label>
                  <label><input type="checkbox" checked={m.grants.life} disabled={flow.busy} onChange={(e) => change(m, { ...m.grants, life: e.target.checked })} /> Life records</label>
                </div>
              ) : null}
            </div>
            {m.state !== 'revoked' ? (
              <div className="msg-actions">
                <button type="button" className="btn" disabled={flow.busy} aria-label={`New setup code for ${m.label}`} onClick={() => reissue(m)}>New setup code</button>
                <button type="button" className="btn" disabled={flow.busy} aria-label={`Revoke access for ${m.label}`} onClick={() => setConfirmRevoke(m)}>Revoke access</button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {confirmRevoke ? (
        <div className="reauth" role="alertdialog" aria-labelledby="revoke-family-title">
          <strong id="revoke-family-title">Revoke {confirmRevoke.label}&rsquo;s access?</strong>
          <p className="hint">They are signed out everywhere at once and can never sign in with this account again. This cannot be undone.</p>
          <div className="msg-actions">
            <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => revoke(confirmRevoke)}>Revoke access</button>
            <button type="button" className="btn" onClick={() => setConfirmRevoke(null)} disabled={flow.busy}>Cancel</button>
          </div>
        </div>
      ) : null}
      <form className="reauth" onSubmit={add} aria-label="Add a family member">
        <div className="field">
          <label htmlFor="family-label">Name (only you see this)</label>
          <input id="family-label" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="msg-actions">
          <label><input type="checkbox" checked={grants.memories} onChange={(e) => setGrants({ ...grants, memories: e.target.checked })} /> Memories</label>
          <label><input type="checkbox" checked={grants.life} onChange={(e) => setGrants({ ...grants, life: e.target.checked })} /> Life records</label>
        </div>
        <button type="submit" className="btn" disabled={flow.busy || label.trim().length === 0}>Add family member</button>
      </form>
      <ReauthForm flow={flow} id="family-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}
