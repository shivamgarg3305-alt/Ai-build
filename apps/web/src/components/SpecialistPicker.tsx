// Principle 25: choose a specialist role of the one EVIE assistant. Shows each role's real state: configured roles are
// listed, but a role is never presented as working when no AI provider is active, and none is marked as tested with a
// real provider. Monochrome; a plain select and text.
import { useEffect, useState } from 'react';
import type { SpecialistId, SpecialistInfo } from '@assistant/shared';
import { fetchSpecialists } from '../lib/api';

export function SpecialistPicker({ value, onChange }: { value: SpecialistId; onChange: (id: SpecialistId) => void }) {
  const [data, setData] = useState<{ notice: string; specialists: SpecialistInfo[] } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchSpecialists(controller.signal).then((d) => !controller.signal.aborted && setData(d), () => undefined);
    return () => controller.abort();
  }, []);
  if (!data) return null;
  const current = data.specialists.find((s) => s.id === value);
  return (
    <div className="panel" role="group" aria-label="Specialist role">
      <div className="field">
        <label htmlFor="specialist">Role</label>
        <select id="specialist" value={value} onChange={(e) => onChange(e.target.value as SpecialistId)}>
          {data.specialists.map((s) => (
            <option key={s.id} value={s.id}>{s.label}{s.routing.state === 'unavailable' ? ' (unavailable)' : ''}</option>
          ))}
        </select>
      </div>
      {current ? (
        <p className="session-meta">
          {current.responsibility} Uses: {current.contextSources.join(', ')} (each only with your permission). Output: {current.output}. It cannot act or change settings.{' '}
          {current.routing.state === 'unavailable' ? `Unavailable: ${current.routing.reason ?? 'no AI provider'}` : `Routes to ${current.routing.provider}.`}{' '}
          {current.testedWithRealProvider ? '' : 'Not yet tested with a real AI provider.'}
        </p>
      ) : null}
    </div>
  );
}
