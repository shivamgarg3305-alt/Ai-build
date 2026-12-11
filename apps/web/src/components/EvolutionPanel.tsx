// Principle 13: the owner's recorded preferences and beliefs over time. Read-only: every value with its dates and
// support, earlier and current side by side only when both are confirmed, contradictions shown on both sides. Nothing
// is inferred: no trait, label or summary. Corrections, exclusion and deletion stay on the Memory and Life records.
import { useEffect, useState } from 'react';
import type { Evolution, EvolutionEntry } from '@assistant/shared';
import { ApiError, fetchEvolution } from '../lib/api';
import { LoadingPanel, StatePanel } from './StatePanel';

const SUPPORT: Record<EvolutionEntry['support'], string> = {
  owner_confirmed: 'confirmed by you',
  documented: 'documented',
  observed: 'observed',
  ai_interpretation: 'AI interpretation (not confirmed)',
  assumption: 'assumption (not confirmed)',
};
const when = (e: EvolutionEntry) => `${e.effectiveTime ? `true from ${e.effectiveTime.value}` : 'time not recorded'}; recorded ${e.recordedAt.slice(0, 10)}`;
const line = (e: EvolutionEntry) => `"${e.value}" (${SUPPORT[e.support]}; ${when(e)}${e.change === 'corrected' || e.correctedBy.length > 0 ? '; corrected' : ''}${e.reason ? `; ${e.reason}` : ''})`;

export function EvolutionPanel() {
  const [data, setData] = useState<Evolution | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchEvolution(controller.signal).then((d) => !controller.signal.aborted && setData(d), (e: unknown) => !controller.signal.aborted && setError(e instanceof ApiError ? e.message : 'Something went wrong.'));
    return () => controller.abort();
  }, []);
  if (error) return <div className="panel"><StatePanel tone="danger" role="alert" title="Can't load preferences over time" description={error} /></div>;
  if (!data) return <LoadingPanel label="Loading preferences over time" />;
  return (
    <div className="panel" role="region" aria-label="Preferences over time">
      <p className="hint">{data.notice}</p>
      {data.limited ? <p className="notice" role="status">Only the first records are shown.</p> : null}
      {data.records.length === 0 ? (
        <p className="session-meta">No preferences or beliefs recorded yet.</p>
      ) : (
        <ul className="session-list" aria-label="Preference and belief records">
          {data.records.map((r) => (
            <li key={r.key} className="session-item memory-item">
              <div>
                <strong>{r.label}</strong>
                <span className="session-tag">{r.kind}{r.source === 'memory' ? ' (memory)' : ' (life record)'}</span>
                {r.unconfirmed ? <span className="session-tag">unconfirmed</span> : null}
                {r.status !== 'active' && r.status !== 'candidate' ? <span className="session-tag">{r.status}</span> : null}
                {r.excludedFromRetrieval ? <span className="session-tag">not used by EVIE</span> : null}
                {r.comparison ? (
                  <p className="session-meta">
                    Earlier: {line(r.comparison.earlier)}. Now: {line(r.comparison.current)}.
                  </p>
                ) : null}
                <p className="session-meta">{r.note}</p>
                {r.contradictions.length > 0 ? (
                  <p className="session-meta">Contradicted by another record: {r.contradictions.map((c) => `"${c.value}"`).join(', ')}. Both are kept; resolve it in Memory.</p>
                ) : null}
                <details>
                  <summary>History ({r.history.length})</summary>
                  <ol>
                    {r.history.map((h) => (
                      <li key={h.version} className="session-meta">Version {h.version}: {line(h)}{h.current ? ' (current)' : ''}</li>
                    ))}
                  </ol>
                </details>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
