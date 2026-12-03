import { useCallback, useEffect, useState } from 'react';
import { CAPABILITIES, PERMISSION_RESOURCES, type ActionInfo, type Permission } from '@assistant/shared';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, approveAction, executeAction, fetchActions, fetchPermissions, rejectAction, setPermissionState } from '../lib/api';
import { ApprovalView } from './ActionExplanation';
import { LoadingPanel, StatePanel } from './StatePanel';

const CAPABILITY_LABEL: Record<(typeof CAPABILITIES)[number], string> = {
  read: 'Read',
  analyse: 'Analyse',
  prepare: 'Prepare',
  execute: 'Execute',
  delete: 'Delete',
};

/**
 * What EVIE may do (F2.6). Everything is off until you turn it on, each capability separately, per area. Turning one on
 * or off asks for your password if you have not entered it in the last 10 minutes. Nothing EVIE reads or writes can
 * change these settings: only you, here.
 */
export function PermissionsCard() {
  const flow = useSensitiveAction();
  const [permissions, setPermissions] = useState<Permission[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchPermissions(controller.signal)
      .then((list) => !controller.signal.aborted && setPermissions(list))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const isOn = (capability: string, resource: string) => permissions?.some((p) => p.capability === capability && p.resource === resource && p.state === 'enabled') ?? false;

  const toggle = useCallback(
    (capability: string, resource: string, on: boolean) =>
      void flow.start(`${on ? 'turn off' : 'turn on'} ${capability} for ${resource}`, async () => {
        await setPermissionState(capability, resource, on ? 'disabled' : 'enabled');
        setAttempt((n) => n + 1);
      }),
    [flow],
  );

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load permissions" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
      </div>
    );
  }
  if (!permissions) return <LoadingPanel label="Loading permissions" />;

  return (
    <div className="panel">
      <p className="hint">
        Everything is off unless you turn it on. Each capability is separate: preparing an action never lets EVIE run it,
        and running it still needs your approval every time.
      </p>
      <ul className="session-list">
        {PERMISSION_RESOURCES.map((resource) => (
          <li key={resource} className="session-item">
            <div>
              <strong>{resource}</strong>
              <p className="session-meta">
                {CAPABILITIES.map((capability) => {
                  const on = isOn(capability, resource);
                  return (
                    <button
                      key={capability}
                      type="button"
                      className={on ? 'btn btn-primary' : 'btn'}
                      aria-pressed={on}
                      aria-label={`${CAPABILITY_LABEL[capability]} ${resource}: ${on ? 'on' : 'off'}`}
                      disabled={flow.busy}
                      onClick={() => toggle(capability, resource, on)}
                    >
                      {CAPABILITY_LABEL[capability]}
                    </button>
                  );
                })}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <ReauthForm flow={flow} id="permission-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}

/** Actions waiting for you (F2.6): approve exactly what is shown (asks for your password), then run it, or reject it. */
export function PendingActionsCard() {
  const flow = useSensitiveAction();
  const [actions, setActions] = useState<ActionInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchActions(controller.signal)
      .then((list) => !controller.signal.aborted && setActions(list.filter((a) => a.status === 'awaiting_approval' || a.status === 'approved')))
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);

  const refresh = () => setAttempt((n) => n + 1);
  const approve = (a: ActionInfo) => void flow.start(`approve: ${a.summary}`, async () => void (await approveAction(a.id, a.payloadHash), refresh()));
  const reject = (a: ActionInfo) => void flow.start(`reject: ${a.summary}`, async () => void (await rejectAction(a.id), refresh()));
  const run = (a: ActionInfo) =>
    void flow.start(`run: ${a.summary}`, async () => {
      const done = await executeAction(a.id, a.approval!.id);
      flow.setMessage(done.status === 'completed' ? 'Done.' : `It did not complete (${done.errorCode ?? done.status}).`);
      refresh();
    });

  if (loadError) {
    return (
      <div className="panel">
        <StatePanel tone="danger" role="alert" title="Can't load actions" description={loadError} action={<button type="button" className="btn btn-primary" onClick={refresh}>Try again</button>} />
      </div>
    );
  }
  if (!actions) return <LoadingPanel label="Loading actions" />;

  return (
    <div className="panel">
      {actions.length === 0 ? <p className="hint">Nothing is waiting for your approval.</p> : null}
      <ul className="session-list">
        {actions.map((a) => (
          <li key={a.id} className="session-item">
            <div>
              {/* F9: the full explanation (what, why, where, changes, reversibility, permissions, risks) when present. */}
              {a.explanation ? <ApprovalView action={a} /> : <strong>{a.summary}</strong>}
              {!a.explanation && a.origin === 'assistant' ? <span className="session-tag">Suggested by EVIE</span> : null}
              <p className="session-meta">
                Needs: {a.requires.join(', ')}. {a.status === 'approved' && a.approval ? `Approved until ${new Date(a.approval.expiresAt).toLocaleTimeString()}.` : 'Waiting for your approval.'}
              </p>
            </div>
            {a.status === 'awaiting_approval' ? (
              <>
                <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => approve(a)}>Approve</button>
                <button type="button" className="btn" disabled={flow.busy} onClick={() => reject(a)}>Reject</button>
              </>
            ) : (
              <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => run(a)}>Run now</button>
            )}
          </li>
        ))}
      </ul>
      <ReauthForm flow={flow} id="action-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </div>
  );
}
