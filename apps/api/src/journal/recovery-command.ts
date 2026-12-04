// P10: the interactive host command (`npm run security:deletion-journal -w @assistant/api -- <dry-run|initialise|
// rebuild|recover>`). Linux only; an interactive terminal; the owner's password every time (a dry run included); the
// server stopped (maintenance lock); a separate typed approval for each inferred category and a typed confirmation
// for the whole operation. Output is counts and codes only: never deleted content, never record ids.
import type { HeldLock } from './locks';
import { approvalPhrase, type InferredCategory } from './rebuild-blocks';
import { RecoveryRefused, closePlan, executeRecovery, prepareRecovery, recoverJournal, requireLinux, type DryRun, type Mode, type Plan, type RecoveryEnv } from './recovery';

export interface CommandIO {
  write(text: string): void;
  prompt(question: string, secret: boolean): Promise<string>;
}

export interface CommandDeps {
  env: RecoveryEnv;
  io: CommandIO;
  interactive: boolean;
  checkOwnerPassword(password: string): Promise<boolean>;
  /** Takes the maintenance lock (refusing while the server might be running). */
  lock(): HeldLock;
}

export const CONFIRM = { initialise: 'INITIALISE DELETION JOURNAL', rebuild: 'REBUILD DELETION JOURNAL' } as const;

export type CommandOutcome = 'completed' | 'dry_run' | 'refused' | 'cancelled';

function printDryRun(io: CommandIO, d: DryRun): void {
  const lines = (title: string, counts: Record<string, number>) => {
    const keys = Object.keys(counts).sort();
    io.write(`${title}: ${keys.length ? '' : 'none'}\n`);
    for (const k of keys) io.write(`  ${k}: ${counts[k]}\n`);
  };
  io.write(`\nDeletion journal ${d.mode} — dry run (counts only)\n`);
  if (d.oldJournal) io.write(`Old journal: ${d.oldJournal} (preserved as evidence)\n`);
  lines('CONFIRMED evidence (will be written)', d.confirmed);
  lines('INFERRED evidence (written only with a separate typed approval per category)', d.inferred);
  lines('REPORT-ONLY (never written, never replayed; preserved for investigation)', d.reportOnly);
  lines('CONFLICTS (the run stops)', d.conflicts);
  lines('By kind and class', d.byKind);
  io.write(`Already in the journal: ${d.alreadyJournaled}\n`);
  if (d.mode === 'rebuild') io.write(`Salvaged intents dropped: ${d.droppedIntents}; prior rebuilt entries not carried over: ${d.droppedPriorRebuilt}\n`);
  io.write('Not recoverable by any means: deletions that left no evidence at all (for example a deleted conversation with no audit entry and no surviving reference).\n');
}

export async function runRecoveryCommand(command: 'dry-run' | Mode | 'recover', mode: Mode, deps: CommandDeps): Promise<CommandOutcome> {
  const { io } = deps;
  const refuse = (code: string) => {
    io.write(`Refused: ${code}\n`);
    return 'refused' as const;
  };
  try {
    requireLinux(deps.env.platform);
  } catch {
    return refuse('unsupported_platform');
  }
  if (!deps.interactive) return refuse('not_interactive');
  let lock: HeldLock;
  try {
    lock = deps.lock();
  } catch (error) {
    return refuse((error as { code?: string }).code ?? 'lock_failed');
  }
  let releaseLock = true;
  let plan: Plan | undefined;
  try {
    // R3: a recent password, for a dry run too.
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    if (command === 'recover') {
      lock.update({ phase: 'recover' });
      releaseLock = false;
      const r = await recoverJournal(deps.env);
      io.write(`Recovery actions: ${r.actions.join(', ') || 'none needed'}\nStartup gate: ${r.gate ?? 'passes (deletion can resume)'}\n`);
      releaseLock = r.gate === null;
      return r.gate === null ? 'completed' : 'refused';
    }
    try {
      plan = await prepareRecovery(deps.env, mode);
    } catch (error) {
      const p = (error as { plan?: Plan }).plan;
      if (p) printDryRun(io, p.dryRun);
      return refuse(error instanceof RecoveryRefused ? error.code : 'prepare_failed');
    }
    lock.update({ rebuildId: plan.rebuildId, phase: 'planned' });
    printDryRun(io, plan.dryRun);
    if (command === 'dry-run') return 'dry_run';
    const approved: InferredCategory[] = [];
    for (const category of plan.dryRun.approvable) {
      const phrase = approvalPhrase(category);
      const answer = await io.prompt(`Include ${plan.dryRun.inferred[category]} INFERRED entr${plan.dryRun.inferred[category] === 1 ? 'y' : 'ies'} of "${category}"? These are NOT confirmed deletions: re-applying them on a restore could erase a record that was lost some other way. Type "${phrase}" to include, anything else to exclude: `, false);
      if (answer === phrase) approved.push(category);
    }
    if ((await io.prompt(`Type "${CONFIRM[mode]}" to write the journal: `, false)) !== CONFIRM[mode]) return (io.write('Cancelled: nothing was written.\n'), 'cancelled');
    lock.update({ phase: 'writing' });
    releaseLock = false; // from here a failure keeps the lock: the server must not start until `recover` runs
    const result = await executeRecovery(deps.env, plan, approved);
    io.write(`Written: ${result.written} (confirmed ${result.confirmed}, inferred ${result.inferred}); report-only preserved: ${result.reportOnly}\nStartup gate: ${result.gate ?? 'passes (deletion can resume)'}\n`);
    releaseLock = result.gate === null;
    return result.gate === null ? 'completed' : 'refused';
  } catch (error) {
    return refuse(error instanceof RecoveryRefused ? error.code : 'interrupted_run_recover');
  } finally {
    await closePlan(plan);
    if (releaseLock) lock.release();
  }
}
