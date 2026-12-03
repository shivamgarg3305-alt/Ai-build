import type { ActionInfo } from '@assistant/shared';

export const STATUS_LABEL: Record<ActionInfo['status'], string> = {
  proposed: 'Proposed',
  prepared: 'Prepared',
  awaiting_approval: 'Waiting for your approval',
  approved: 'Approved, not run yet',
  rejected: 'Rejected',
  executing: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

export function ExplanationView({ explanation, requires }: { explanation: NonNullable<ActionInfo['explanation']>; requires: string[] }) {
  return (
    <dl className="facts">
      <div><dt>What</dt><dd>{explanation.intent}</dd></div>
      <div><dt>Where</dt><dd>{explanation.resourceLabel}</dd></div>
      {explanation.changes.map((c) => (
        <div key={c.label}><dt>{c.label}</dt><dd>{c.value}</dd></div>
      ))}
      <div><dt>Reversible</dt><dd>{explanation.reversible ? 'Yes' : 'No'}. {explanation.reversibility}</dd></div>
      <div><dt>Permissions</dt><dd>{requires.join(', ')}</dd></div>
      {explanation.risks.map((r) => (
        <div key={r}><dt>Risk</dt><dd>{r}</dd></div>
      ))}
    </dl>
  );
}

/** Everything the owner needs before deciding: what, why, where, exactly what changes, reversibility, permissions, risks. */
export function ApprovalView({ action }: { action: ActionInfo }) {
  return (
    <div>
      <strong>{action.summary}</strong>
      <span className="session-tag">{STATUS_LABEL[action.status]}</span>
      {action.origin === 'assistant' ? <span className="session-tag">Prepared by EVIE</span> : null}
      {action.purpose ? <p className="session-meta">Why: you asked, "{action.purpose}"</p> : null}
      {action.explanation ? <ExplanationView explanation={action.explanation} requires={action.requires.map((c) => `${c} on ${action.resource}`)} /> : null}
      <p className="session-meta">
        {action.status === 'approved' && action.approval
          ? `Approved for this exact content until ${new Date(action.approval.expiresAt).toLocaleTimeString()}. Any change needs a new approval.`
          : 'Approving needs your password and covers only exactly what is shown. Any change needs a new approval.'}
      </p>
    </div>
  );
}
