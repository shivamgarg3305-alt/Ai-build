import { useCallback, useEffect, useState } from 'react';
import type { ImportedRecord, IntegrationAccessEntry, IntegrationCapability, IntegrationInfo } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import {
  ApiError,
  checkIntegration,
  connectIntegration,
  deleteImportedRecord,
  disconnectIntegration,
  fetchImportedRecords,
  fetchIntegrationHistory,
  fetchIntegrations,
  importIntegration,
  proposeImportedRecord,
  reconnectIntegration,
  setImportedRecordExcluded,
  setIntegrationGrant,
  simulateIntegration,
} from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const STATUS_LABEL: Record<IntegrationInfo['status'], string> = { disconnected: 'Not connected', connected: 'Connected', expired: 'Expired: reconnect to continue', error: 'Access rejected: reconnect or disconnect' };
const CAPABILITY_LABEL: Record<IntegrationCapability, string> = { read: 'Read', analyse: 'Analyse', prepare: 'Prepare', execute: 'Execute' };

/**
 * F8 connections: local MOCK providers with synthetic data only. Nothing is connected or allowed until you do it here,
 * one permission at a time. Imported items are data from outside: they are never treated as something you said, and
 * never become memories unless you propose one and then confirm it in Memory.
 */
export function ConnectionsCard() {
  const flow = useSensitiveAction();
  const [state, setState] = useState<{ enabled: boolean; integrations: IntegrationInfo[] } | null>(null);
  const [records, setRecords] = useState<ImportedRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    Promise.all([fetchIntegrations(controller.signal), fetchImportedRecords(controller.signal)])
      .then(([list, recs]) => {
        if (controller.signal.aborted) return;
        setState(list);
        setRecords(recs);
      })
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  const run = (label: string, action: () => Promise<unknown>, done?: string) =>
    void flow.start(label, async () => {
      await action();
      if (done) flow.setMessage(done);
      refresh();
    });

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load connections" description={loadError} action={<button type="button" className="btn btn-primary" onClick={refresh}>Try again</button>} />
      </div>
    );
  }
  if (!state) return <LoadingPanel label="Loading connections" />;

  return (
    <div className="panel">
      <p className="hint">
        These are <strong>mock services with synthetic data</strong>. No real account is connected and nothing leaves EVIE. Nothing is allowed until you
        allow it, each permission separately. Nothing can be executed through a connection.
      </p>
      {!state.enabled ? <p className="notice" role="status">Integrations are switched off. Turn them on under Security, emergency switches, to connect anything.</p> : null}
      <ul className="session-list">
        {state.integrations.map((i) => {
          const granted = (scope: string, capability: IntegrationCapability) => i.grants.some((g) => g.scope === scope && g.capability === capability && g.state === 'enabled');
          return (
            <li key={i.provider} className="session-item memory-item">
              <div>
                <strong>{i.label}</strong>
                <span className="session-tag">{STATUS_LABEL[i.status]}</span>
                <p className="session-meta">{i.description}</p>
                {i.credential ? (
                  <p className="session-meta">
                    Credential {i.credential.fingerprint} (a reference only; the secret is never shown), valid until {new Date(i.credential.expiresAt).toLocaleDateString()}.
                    {i.lastCheckedAt ? ` Last checked ${new Date(i.lastCheckedAt).toLocaleString()}.` : ''}
                  </p>
                ) : null}
                {i.health.state === 'unavailable' && i.health.lastFailureAt ? (
                  <p className="notice" role="status">
                    The service could not be reached at {new Date(i.health.lastFailureAt).toLocaleString()} ({i.health.consecutiveFailures} failed attempt{i.health.consecutiveFailures === 1 ? '' : 's'}). Nothing was changed; imported items may be out of date.
                  </p>
                ) : null}
                <p className="session-meta">
                  Imported: {i.records.available} {i.records.quarantined > 0 ? `, ${i.records.quarantined} quarantined` : ''}{i.records.deleted > 0 ? `, ${i.records.deleted} deleted` : ''}.
                </p>
                <div className="msg-actions">
                  {i.status === 'disconnected' ? (
                    <button type="button" className="btn btn-primary" disabled={flow.busy || !state.enabled} onClick={() => run(`connect ${i.label}`, () => connectIntegration(i.provider), `${i.label} connected. It has no permissions yet.`)}>Connect</button>
                  ) : (
                    <>
                      {i.status !== 'connected' ? <button type="button" className="btn btn-primary" disabled={flow.busy || !state.enabled} onClick={() => run(`reconnect ${i.label}`, () => reconnectIntegration(i.provider), 'Reconnected.')}>Reconnect</button> : null}
                      <button type="button" className="btn" disabled={flow.busy || !state.enabled} onClick={() => run('check the connection', () => checkIntegration(i.provider), 'Checked.')}>Check connection</button>
                      <button type="button" className="btn" disabled={flow.busy} onClick={() => run(`disconnect ${i.label}`, () => disconnectIntegration(i.provider), `${i.label} disconnected. Its permissions were revoked; imported items were kept.`)}>Disconnect</button>
                      {i.status === 'connected' ? (
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => run('simulate an expired credential', () => simulateIntegration(i.provider, 'expire'), 'The mock service now treats the credential as expired. Check the connection to see it.')}>Simulate expiry (demo)</button>
                      ) : null}
                      {i.status === 'connected' ? (
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => run('simulate an outage', () => simulateIntegration(i.provider, 'outage'), 'The mock service is now down. Check the connection to see it.')}>Simulate outage (demo)</button>
                      ) : null}
                      {i.health.state === 'unavailable' ? (
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => run('end the simulated outage', () => simulateIntegration(i.provider, 'restore'), 'The mock service is back. Check the connection or import to clear the warning.')}>End outage (demo)</button>
                      ) : null}
                    </>
                  )}
                </div>
                {i.status !== 'disconnected'
                  ? i.scopes.map((scope) => (
                      <div key={scope.id} className="section-gap">
                        <p className="session-meta"><strong>{scope.label}</strong>: what EVIE may do</p>
                        <div className="msg-actions">
                          {scope.grantable.map((capability) => {
                            const on = granted(scope.id, capability);
                            return (
                              <button
                                key={capability}
                                type="button"
                                className={on ? 'btn btn-primary' : 'btn'}
                                aria-pressed={on}
                                aria-label={`${CAPABILITY_LABEL[capability]} ${scope.label}: ${on ? 'on' : 'off'}`}
                                disabled={flow.busy}
                                onClick={() => run(`${on ? 'turn off' : 'turn on'} ${capability} for ${scope.label}`, () => setIntegrationGrant(i.provider, scope.id, capability, on ? 'disabled' : 'enabled'))}
                              >
                                {CAPABILITY_LABEL[capability]}
                              </button>
                            );
                          })}
                          {granted(scope.id, 'read') && i.status === 'connected' ? (
                            <button
                              type="button"
                              className="btn"
                              disabled={flow.busy || !state.enabled}
                              onClick={() =>
                                void flow.start(`import ${scope.label}`, async () => {
                                  const r = await importIntegration(i.provider, scope.id);
                                  flow.setMessage(`Imported ${r.imported} new, ${r.updated} changed, ${r.unchanged} unchanged${r.quarantined ? `, ${r.quarantined} quarantined` : ''}${r.skippedDeleted ? `, ${r.skippedDeleted} you deleted were skipped` : ''}${r.rejected ? `, ${r.rejected} not accepted (wrong type or no id)` : ''}${r.duplicates ? `, ${r.duplicates} repeated` : ''}.`);
                                  refresh();
                                })
                              }
                            >
                              Import {scope.label.toLowerCase()}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ))
                  : null}
                {i.connectionId ? <AccessHistory provider={i.provider} label={i.label} /> : null}
              </div>
            </li>
          );
        })}
      </ul>
      {records.length > 0 ? (
        <>
          <h3 className="life-subtitle">Imported items</h3>
          <p className="hint">Data from outside EVIE, kept with its source and the date it was retrieved. Never treated as something you said.</p>
          <ul className="session-list" aria-label="Imported items">
            {records.map((r) => (
              <li key={r.id} className="session-item memory-item">
                <div>
                  <strong>{r.title}</strong>
                  {r.screening === 'quarantined' ? <span className="session-tag">Quarantined</span> : null}
                  {r.excluded ? <span className="session-tag">Excluded</span> : null}
                  {r.memoryId ? <span className="session-tag">Proposed as memory</span> : null}
                  <p className="session-meta">{r.body}</p>
                  <p className="session-meta">
                    Imported from {r.provenance.source}, item {r.provenance.externalId}, retrieved {new Date(r.provenance.retrievedAt).toLocaleString()}.
                    {r.occurredAt ? ` Dated ${new Date(r.occurredAt).toLocaleString()}.` : ' No date.'}
                    {r.screening === 'quarantined' ? ' It looked like instructions to EVIE, so it is kept as data only and never used.' : ''}
                  </p>
                  <div className="msg-actions">
                    {r.screening === 'clean' && !r.excluded && !r.memoryId ? (
                      <button type="button" className="btn" disabled={flow.busy} onClick={() => run('propose this as a memory', () => proposeImportedRecord(r.id, r.kind === 'event' ? 'event' : 'fact'), 'Proposed as a memory. Confirm or reject it in Memory.')}>Propose as memory</button>
                    ) : null}
                    <button type="button" className="btn" disabled={flow.busy} onClick={() => run(r.excluded ? 'include this item' : 'exclude this item', () => setImportedRecordExcluded(r.id, !r.excluded))}>
                      {r.excluded ? 'Include' : 'Exclude'}
                    </button>
                    <button type="button" className="btn" disabled={flow.busy} onClick={() => run('delete this imported item', () => deleteImportedRecord(r.id), 'Deleted. It will not be imported again.')}>Delete</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <ReauthForm flow={flow} id="connection-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}

/** R7: what happened between EVIE and one provider, from the audit chain (ids, scopes and counts only). */
function AccessHistory({ provider, label }: { provider: string; label: string }) {
  const [entries, setEntries] = useState<IntegrationAccessEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    fetchIntegrationHistory(provider).then(setEntries, (e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load the access history.'));
  };
  if (entries === null) {
    return (
      <div className="section-gap">
        <button type="button" className="btn" onClick={load}>Show access history</button>
        {error ? <p className="notice" role="alert">{error}</p> : null}
      </div>
    );
  }
  return (
    <div className="section-gap">
      <p className="session-meta"><strong>Access history: {label}</strong> (newest first)</p>
      {entries.length === 0 ? (
        <p className="session-meta">Nothing recorded yet.</p>
      ) : (
        <ul className="session-list" aria-label={`Access history for ${label}`}>
          {entries.map((e, n) => (
            <li key={`${e.at}-${n}`} className="session-meta">
              {new Date(e.at).toLocaleString()}: {e.event}
              {e.scope ? ` (${e.scope}${e.capability ? `, ${e.capability}` : ''})` : ''}
              {Object.keys(e.detail).length > 0 ? ` ${Object.entries(e.detail).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
