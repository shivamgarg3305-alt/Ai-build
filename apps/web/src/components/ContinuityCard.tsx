import { useEffect, useState } from 'react';
import type { ContinuityStatus } from '@assistant/shared';
import { ApiError, fetchContinuityStatus } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0)} MB`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');

/**
 * R4 (docs/CONTINUITY.md): continuity and running costs. Storage against the free-tier budget, AI use against its free
 * limits, the latest backup, export, import and restore, and what needs attention. EVIE uses no paid service.
 */
export function ContinuityCard() {
  const [status, setStatus] = useState<ContinuityStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    fetchContinuityStatus(controller.signal)
      .then((s) => !controller.signal.aborted && setStatus(s))
      .catch((e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);
  if (error) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load continuity status" description={error} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!status) return <LoadingPanel label="Loading continuity status" />;
  const s = status;
  return (
    <div className="panel" role="region" aria-label="Continuity and costs">
      {s.warnings.length > 0 ? (
        <ul className="session-list" aria-label="Needs attention">
          {s.warnings.map((w) => (
            <li key={w.code} className="notice">{w.message}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">Nothing needs attention.</p>
      )}
      <dl className="recovery-codes">
        <dt>Running costs</dt>
        <dd>{s.paidServices.length === 0 ? 'No paid service is used. Usage below is against free limits.' : s.paidServices.join(', ')}</dd>
        <dt>Database</dt>
        <dd>{mb(s.storage.databaseBytes)} of the {mb(s.storage.budgetBytes)} free-tier budget ({s.storage.usedPercent}%)</dd>
        {s.storage.host ? (
          <>
            <dt>On this host</dt>
            <dd>database files {mb(s.storage.host.databaseFilesBytes)}, stored files {mb(s.storage.host.fileStorageBytes)}, backups {mb(s.storage.host.backupBytes)}</dd>
          </>
        ) : null}
        <dt>AI</dt>
        <dd>
          {s.ai.enabled ? 'On' : 'Off'}. Today {s.ai.today.requests} of {s.ai.limits.requestsPerDay} requests, {s.ai.today.tokens} of {s.ai.limits.tokensPerDay} tokens; last 30 days {s.ai.last30Days.requests} requests.
        </dd>
        <dt>Last backup</dt>
        <dd>{s.backups.configured ? `${when(s.backups.lastBackupAt)} (${s.backups.complete} complete)` : 'not configured on this host'}</dd>
        <dt>Last export</dt>
        <dd>{when(s.archive.lastExportAt)}</dd>
        <dt>Last import / restore</dt>
        <dd>{when(s.archive.lastImportAt)} / {when(s.archive.lastRestoreAt)}</dd>
      </dl>
    </div>
  );
}
