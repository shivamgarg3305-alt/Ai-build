import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ActionInfo, OperatorPlan, SandboxItem } from '@assistant/shared';
import { ApprovalView, ExplanationView, STATUS_LABEL } from '../components/ActionExplanation';
import { RemindersPanel } from '../components/RemindersPanel';
import { LoadingPanel, StatePanel } from '../components/StatePanel';
import { ReauthForm, useSensitiveAction } from '../hooks/useSensitiveAction';
import { ApiError, approveAction, cancelAction, executeAction, fetchActionHistory, fetchSandbox, planTask, prepareTask, reconcileAction, rejectAction } from '../lib/api';

const STEP_LABEL: Record<OperatorPlan['steps'][number]['kind'], string> = { retrieve: 'Retrieve', analyse: 'Analyse', prepare: 'Prepare', approve: 'Your approval', execute: 'Execute' };
const STEP_STATUS: Record<OperatorPlan['steps'][number]['status'], string> = { allowed: 'EVIE may do this', needs_permission: 'needs your permission', owner: 'only you', not_available: 'not available' };
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : null);

/**
 * F9 digital operator. EVIE plans and prepares; you approve; you start it; EVIE runs it once. Understanding a request
 * never gives EVIE authority to act on it. Every effect happens in a local synthetic sandbox: nothing is sent, bought or
 * changed outside EVIE.
 */
export function TasksPage() {
  const flow = useSensitiveAction();
  const [request, setRequest] = useState('');
  const [plan, setPlan] = useState<OperatorPlan | null>(null);
  const [actions, setActions] = useState<ActionInfo[] | null>(null);
  const [sandbox, setSandbox] = useState<SandboxItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    Promise.all([fetchActionHistory(controller.signal), fetchSandbox(controller.signal)])
      .then(([list, items]) => {
        if (controller.signal.aborted) return;
        setActions(list);
        setSandbox(items);
      })
      .catch((error: unknown) => !controller.signal.aborted && setLoadError(error instanceof ApiError ? error.message : 'Something went wrong.'));
    return () => controller.abort();
  }, [attempt]);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  const submitPlan = (event: FormEvent) => {
    event.preventDefault();
    void flow.start('plan this task', async () => setPlan(await planTask(request)));
  };
  const prepare = () =>
    void flow.start('prepare this task', async () => {
      const result = await prepareTask(request, crypto.randomUUID());
      flow.setMessage(result.action ? 'Prepared. Review it below, then approve or reject it.' : 'Nothing was prepared.');
      setPlan(result.plan);
      refresh();
    });
  const act = (label: string, run: () => Promise<unknown>, done: string) =>
    void flow.start(label, async () => {
      await run();
      flow.setMessage(done);
      refresh();
    });

  const awaiting = actions?.filter((a) => a.status === 'awaiting_approval' || a.status === 'approved') ?? [];
  const reconcile = actions?.filter((a) => a.execution?.reconciliationRequired) ?? [];

  return (
    <section aria-labelledby="page-title">
      <header className="page-head">
        <h1 id="page-title">Tasks</h1>
      </header>

      <div className="panel">
        <p className="hint">
          Ask EVIE to do something. It explains what it would do and prepares it; <strong>nothing happens until you approve it and start it</strong>.
          Everything runs in a local synthetic sandbox: nothing is sent, bought or changed outside EVIE.
        </p>
        <form className="field" onSubmit={submitPlan} aria-label="Ask EVIE to do something">
          <label htmlFor="task-request">What should EVIE do?</label>
          <input id="task-request" value={request} maxLength={1000} required placeholder="Add an event called Team lunch on 2026-12-18 at 12:30" onChange={(e) => setRequest(e.target.value)} />
          <div className="msg-actions">
            <button type="submit" className="btn btn-primary" disabled={flow.busy || request.trim().length === 0}>Plan it</button>
          </div>
        </form>
        {plan ? <PlanView plan={plan} busy={flow.busy} onPrepare={prepare} /> : null}
      </div>

      <h2 className="section-title section-gap">Reminders</h2>
      <RemindersPanel />

      {loadError ? (
        <div className="panel section-gap">
          <StatePanel tone="danger" role="alert" title="Can't load actions" description={loadError} action={<button type="button" className="btn btn-primary" onClick={refresh}>Try again</button>} />
        </div>
      ) : !actions ? (
        <LoadingPanel label="Loading actions" />
      ) : (
        <>
          {reconcile.length > 0 ? (
            <>
              <h2 className="section-title section-gap">Needs your check</h2>
              <ul className="session-list panel" aria-label="Actions needing reconciliation">
                {reconcile.map((a) => (
                  <li key={a.id} className="session-item memory-item">
                    <div>
                      <strong>{a.summary}</strong>
                      <p className="session-meta">
                        EVIE cannot tell whether this happened (it was interrupted or the result was unclear). It will <strong>not</strong> try again. Check the
                        result, then tell EVIE what happened.
                      </p>
                      <div className="msg-actions">
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => act('record that it happened', () => reconcileAction(a.id, 'completed'), 'Recorded as completed.')}>It happened</button>
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => act('record that it did not happen', () => reconcileAction(a.id, 'not_completed'), 'Recorded as not done.')}>It did not happen</button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          <h2 className="section-title section-gap">Waiting for you</h2>
          <div className="panel">
            {awaiting.length === 0 ? <p className="hint">Nothing is waiting for your approval.</p> : null}
            <ul className="session-list" aria-label="Actions waiting for you">
              {awaiting.map((a) => (
                <li key={a.id} className="session-item memory-item">
                  <ApprovalView action={a} />
                  <div className="msg-actions">
                    {a.status === 'awaiting_approval' ? (
                      <>
                        <button type="button" className="btn btn-primary" disabled={flow.busy} onClick={() => act(`approve: ${a.summary}`, () => approveAction(a), 'Approved. Start it when you are ready.')}>Approve</button>
                        <button type="button" className="btn" disabled={flow.busy} onClick={() => act(`reject: ${a.summary}`, () => rejectAction(a.id), 'Rejected.')}>Reject</button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={flow.busy}
                        onClick={() =>
                          void flow.start(`run: ${a.summary}`, async () => {
                            const done = await executeAction(a.id, a.approval!.id);
                            flow.setMessage(done.status === 'completed' ? 'Done.' : done.execution?.reconciliationRequired ? 'The result is unclear. Check it under "Needs your check".' : `It did not complete (${done.errorCode ?? done.status}).`);
                            refresh();
                          })
                        }
                      >
                        Run now
                      </button>
                    )}
                    <button type="button" className="btn" disabled={flow.busy} onClick={() => act(`cancel: ${a.summary}`, () => cancelAction(a.id), 'Cancelled.')}>Cancel</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <h2 className="section-title section-gap">History</h2>
          <div className="panel">
            {actions.length === 0 ? <p className="hint">No actions yet.</p> : null}
            <ul className="session-list" aria-label="Action history">
              {actions.map((a) => (
                <li key={a.id} className="session-item memory-item">
                  <div>
                    <strong>{a.summary}</strong>
                    <span className="session-tag">{STATUS_LABEL[a.status]}</span>
                    {a.origin === 'assistant' ? <span className="session-tag">Prepared by EVIE</span> : null}
                    <p className="session-meta">
                      {a.explanation?.resourceLabel ?? a.resource}. Proposed {when(a.createdAt)}.
                      {a.approvedAt ? ` Approved ${when(a.approvedAt)}.` : ''}
                      {a.execution ? ` Started ${when(a.execution.startedAt)}.` : ''}
                      {a.execution?.finishedAt ? ` Finished ${when(a.execution.finishedAt)}.` : ''}
                    </p>
                    {a.resultSummary ? <p className="session-meta">Result: {a.resultSummary}</p> : null}
                    {a.errorCode ? <p className="session-meta">Reason: {a.errorCode.replace(/_/g, ' ')}</p> : null}
                    {a.execution?.reconciliationRequired ? <p className="session-meta">Needs your check: the outcome is unknown.</p> : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <h2 className="section-title section-gap">Sandbox</h2>
          <div className="panel">
            <p className="hint">What completed actions changed. A local synthetic stand-in for a calendar and a task list.</p>
            <ul className="session-list" aria-label="Sandbox items">
              {sandbox.map((i) => (
                <li key={i.id} className="session-item">
                  <span>
                    {i.kind === 'event' ? 'Event' : 'Task'}: {i.title}
                    {i.date ? `, ${i.date}${i.time ? ` ${i.time}` : ''}` : ''}
                    {i.status === 'deleted' ? ' (deleted)' : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
      <ReauthForm flow={flow} id="task-reauth-password" />
      {flow.message ? <p className="notice" role="status">{flow.message}</p> : null}
    </section>
  );
}

function PlanView({ plan, busy, onPrepare }: { plan: OperatorPlan; busy: boolean; onPrepare: () => void }) {
  return (
    <div className="section-gap" aria-label="Plan">
      <h2 className="life-subtitle">{plan.outcome}</h2>
      {plan.steps.length > 0 ? (
        <ol className="memory-history" aria-label="Steps">
          {plan.steps.map((step, n) => (
            <li key={n}>
              <strong>{STEP_LABEL[step.kind]}</strong> ({STEP_STATUS[step.status]}): {step.description}
            </li>
          ))}
        </ol>
      ) : null}
      {plan.information.length > 0 ? (
        <ul className="memory-history" aria-label="Information">
          {plan.information.map((line, n) => <li key={n}>{line}</li>)}
        </ul>
      ) : null}
      {plan.blockers.map((b, n) => <p key={n} className="notice">{b}</p>)}
      {plan.proposedAction ? (
        <>
          <ExplanationView explanation={plan.proposedAction.explanation} requires={plan.requiredPermissions.filter((p) => p.capability !== 'prepare').map((p) => `${p.capability} on ${p.resource}${p.granted ? '' : ' (not granted)'}`)} />
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onPrepare}>Prepare for my approval</button>
        </>
      ) : null}
    </div>
  );
}
