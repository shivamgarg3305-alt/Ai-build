// F10.3: the recovery-key ceremonies (docs/ENCRYPTION.md section 10). HOST-SIDE ONLY, by the owner's decision: they
// run in an interactive terminal on the server (src/security/recovery-key-cli.ts). The recovery key is never sent over
// the network, never shown in or typed into the web app, never logged, never audited and never stored in usable form.
//
//   setup     the owner's account password; a fresh 256-bit recovery key shown ONCE; an acknowledgement that it is
//             written down; the screen is cleared; the owner types the key back from the paper. Only a correct
//             re-entry initialises the key hierarchy (F10.2, one atomic step). Anything else stores nothing and the
//             shown key becomes useless. There is no way to show it again.
//   verify    the owner's account password and the recovery key (hidden input): every key version and the canary are
//             verified through the recovery path. Nothing changes; one metadata-only audit entry records the outcome.
//   replace   the owner's account password and the CURRENT recovery key (fully verified first); a new key shown once,
//             acknowledged, cleared, typed back; then one atomic replacement (F10.3 migration 0019). Any failure leaves
//             the current recovery key valid.
//   replace-lost  (F10.4) the owner's account password and an explicit statement that the key is lost, WITHOUT the lost
//             key: every version is recovered and verified through the server wrapping key first; then the same
//             one-time reveal and type-back; then one atomic replacement. Any failure leaves the previous generation.
//
// The terminal is abstracted (CeremonyIO) so the flows are tested with a scripted terminal; production randomness is
// never replaced (tests read the key from the captured screen, like the owner would).
import { CryptoError, constantTimeEqual, toHex } from './content-crypto';
import { decodeRecoveryKey, encodeRecoveryKey, generateRecoveryKey } from './key-wrapping';
import { initialiseKeyHierarchy, keyHierarchyStatus, loadKeyHierarchy, replaceLostRecoveryKey, replaceRecoveryKey, verifyWithRecoveryKey, type KeyStoreContext } from './key-store';

export interface CeremonyIO {
  write(text: string): void;
  /** `secret`: the typed text is not echoed. */
  prompt(question: string, secret: boolean): Promise<string>;
  /** Clears the screen and, where the terminal allows it, the scrollback. */
  clear(): void;
}

export interface CeremonyDeps {
  ctx: KeyStoreContext;
  io: CeremonyIO;
  /** Checks the owner's ACCOUNT password against the stored hash. */
  checkOwnerPassword(password: string): Promise<boolean>;
}

export type CeremonyOutcome =
  | 'completed'
  | 'already_initialised'
  | 'not_initialised'
  | 'no_wrapping_key'
  | 'authentication_failed'
  | 'acknowledgement_missing'
  | 'confirmation_failed'
  | 'invalid_recovery_key'
  | 'verification_failed'
  | 'superseded'
  | 'replacement_failed'
  | 'intent_not_confirmed';

export const ACKNOWLEDGEMENT = 'I HAVE WRITTEN IT DOWN';
const ATTEMPTS = 3;

async function authenticate(deps: CeremonyDeps): Promise<boolean> {
  for (let i = 0; i < ATTEMPTS; i++) {
    if (await deps.checkOwnerPassword(await deps.io.prompt('Your EVIE account password: ', true))) return true;
    deps.io.write('That password is not correct.\n');
  }
  deps.io.write('Stopped: the password was not confirmed. Nothing was changed.\n');
  return false;
}

/** Shows a new key once, asks for the acknowledgement, clears the screen, and asks for it to be typed back. */
async function revealAndConfirm(deps: CeremonyDeps, key: Uint8Array, label: string): Promise<'ok' | 'acknowledgement_missing' | 'confirmation_failed'> {
  const { io } = deps;
  io.write(
    [
      '',
      `YOUR ${label}`,
      'It is shown ONCE. It cannot be shown again, and EVIE does not keep a copy.',
      'Write it on paper now, twice, and keep the two copies in two separate safe places.',
      'Do not photograph it, type it into a computer or phone, or store it in a cloud service.',
      'Anyone who has it and a copy of EVIE\'s database can read your archive.',
      '',
      `    ${await encodeRecoveryKey(key)}`,
      '',
    ].join('\n'),
  );
  let acknowledged = false;
  for (let i = 0; i < ATTEMPTS && !acknowledged; i++) {
    acknowledged = (await io.prompt(`When it is written down, type "${ACKNOWLEDGEMENT}": `, false)).trim().toUpperCase() === ACKNOWLEDGEMENT;
  }
  io.clear();
  if (!acknowledged) {
    io.write('Stopped: the key was not acknowledged. Nothing was stored. The key shown is now useless: destroy any copy of it.\n');
    return 'acknowledgement_missing';
  }
  io.write('The screen was cleared. Now type the key back from your paper copy (it will not be shown as you type).\n');
  const expected = toHex(key);
  for (let i = 0; i < ATTEMPTS; i++) {
    // A failure of the terminal itself (closed, Ctrl-C) stops the ceremony; only a mistyped key is retried.
    const answer = await io.prompt('Recovery key: ', true);
    try {
      const typed = await decodeRecoveryKey(answer);
      const ok = constantTimeEqual(toHex(typed), expected);
      typed.fill(0);
      if (ok) return 'ok';
      io.write('That is a valid key, but not the one shown. Check your copy.\n');
    } catch {
      io.write('That does not read as a recovery key (a character may be mistyped). Check your copy.\n');
    }
  }
  io.write('Stopped: the key was not typed back correctly. Nothing was stored. The key shown is now useless: destroy every copy of it.\n');
  return 'confirmation_failed';
}

/** First-time setup: nothing is stored unless the new recovery key is typed back correctly. */
export async function runSetupCeremony(deps: CeremonyDeps): Promise<CeremonyOutcome> {
  const { io, ctx } = deps;
  if (ctx.wrapKeys.length === 0) {
    io.write('Stopped: no server wrapping key is configured (CONTENT_WRAP_KEYS). Nothing was changed.\n');
    return 'no_wrapping_key';
  }
  if ((await keyHierarchyStatus(ctx)).initialised) {
    io.write('Encryption keys are already set up. A recovery key is never shown again; use "verify" to check yours, or "replace" to replace it.\n');
    return 'already_initialised';
  }
  if (!(await authenticate(deps))) return 'authentication_failed';
  const key = generateRecoveryKey();
  try {
    const confirmed = await revealAndConfirm(deps, key, 'EVIE RECOVERY KEY');
    if (confirmed !== 'ok') return confirmed;
    try {
      await initialiseKeyHierarchy(ctx, key, { ceremony: 'retyped_confirmation' });
    } catch (error) {
      if (error instanceof CryptoError && error.code === 'already_initialised') {
        io.write('Stopped: another setup finished first. The key you wrote down is NOT used: destroy every copy of it.\n');
        return 'superseded';
      }
      throw error;
    }
    io.write(
      [
        'Encryption keys are set up.',
        'You typed the recovery key back correctly. That shows it was copied correctly, not that it is stored safely:',
        'EVIE cannot know where your paper copies are. Keep them offline, apart, and check them with "verify" once a year.',
        '',
      ].join('\n'),
    );
    return 'completed';
  } finally {
    key.fill(0);
  }
}

async function readRecoveryKey(deps: CeremonyDeps, question: string): Promise<Uint8Array | null> {
  for (let i = 0; i < ATTEMPTS; i++) {
    const answer = await deps.io.prompt(question, true); // a terminal failure stops here, it is not a typo
    try {
      return await decodeRecoveryKey(answer);
    } catch {
      deps.io.write('That does not read as a recovery key (a character may be mistyped).\n');
    }
  }
  deps.io.write('Stopped: no valid recovery key was entered. Nothing was changed.\n');
  return null;
}

const FAILURE_TEXT: Record<string, string> = {
  key_check_failed: 'This is not the recovery key for these encryption keys.',
  authentication_failed: 'A stored key copy did not authenticate: the key records may be damaged.',
  malformed_ciphertext: 'A stored key copy is malformed: the key records may be damaged.',
  inconsistent_key_records: 'The stored key records are incomplete or inconsistent.',
  canary_failed: 'The keys did not pass the canary check.',
  no_usable_server_copy: 'The server wrapping key cannot open the stored keys (use the recovery runbook first).',
  key_conflict: 'Another change to the keys happened at the same time.',
};
const explain = (error: unknown) => (error instanceof CryptoError ? (FAILURE_TEXT[error.code] ?? `Refused (${error.code}).`) : 'An unexpected error stopped it.');

/** The owner's yearly check: verifies every key version and the canary through the recovery key. Changes nothing. */
export async function runVerifyCeremony(deps: CeremonyDeps): Promise<CeremonyOutcome> {
  const { io, ctx } = deps;
  if (!(await keyHierarchyStatus(ctx)).initialised) {
    io.write('Encryption keys are not set up yet. Nothing to verify.\n');
    return 'not_initialised';
  }
  if (!(await authenticate(deps))) return 'authentication_failed';
  const key = await readRecoveryKey(deps, 'Recovery key (it will not be shown as you type): ');
  if (!key) return 'invalid_recovery_key';
  try {
    const result = await verifyWithRecoveryKey(ctx, key);
    io.write(`Verified: your recovery key opens all ${result.versions} key versions, and the canary check passed. Nothing was changed.\n`);
    return 'completed';
  } catch (error) {
    io.write(`Not verified: ${explain(error)} Nothing was changed.\n`);
    return 'verification_failed';
  } finally {
    key.fill(0);
  }
}

/** Replaces the recovery key, given the current one. Any failure leaves the current key valid. */
export async function runReplaceCeremony(deps: CeremonyDeps): Promise<CeremonyOutcome> {
  const { io, ctx } = deps;
  if (!(await keyHierarchyStatus(ctx)).initialised) {
    io.write('Encryption keys are not set up yet. Run "setup".\n');
    return 'not_initialised';
  }
  if (!(await authenticate(deps))) return 'authentication_failed';
  const current = await readRecoveryKey(deps, 'Your CURRENT recovery key (it will not be shown as you type): ');
  if (!current) return 'invalid_recovery_key';
  const next = generateRecoveryKey();
  try {
    try {
      await verifyWithRecoveryKey(ctx, current); // everything must verify before a new key is shown
    } catch (error) {
      io.write(`Stopped before any change: ${explain(error)} Your current recovery key stays in force.\n`);
      return 'verification_failed';
    }
    const confirmed = await revealAndConfirm(deps, next, 'NEW EVIE RECOVERY KEY');
    if (confirmed !== 'ok') {
      io.write('Your current recovery key stays in force.\n');
      return confirmed;
    }
    try {
      const result = await replaceRecoveryKey(ctx, current, next);
      io.write(
        [
          `Replaced: all ${result.versions} key versions are now recoverable with the new key (generation ${result.generation}).`,
          'Destroy the old paper copies. Database backups made BEFORE now still open with the OLD key: keep that in mind,',
          'or destroy those backups. Check the new copies with "verify".',
          '',
        ].join('\n'),
      );
      return 'completed';
    } catch (error) {
      io.write(`Not replaced: ${explain(error)} Your current recovery key stays in force; the new key shown is useless, destroy it.\n`);
      return 'replacement_failed';
    }
  } finally {
    current.fill(0);
    next.fill(0);
  }
}

export const LOST_KEY_STATEMENT = 'MY RECOVERY KEY IS LOST';

/**
 * F10.4: replaces a LOST recovery key without it, through the server wrapping key. Nothing is shown or changed unless
 * the password is right, the owner states that the key is lost, and every key version, its key-check value and the
 * canary verify through the server copies. Any failure leaves the previous recovery generation in force.
 */
export async function runReplaceLostCeremony(deps: CeremonyDeps): Promise<CeremonyOutcome> {
  const { io, ctx } = deps;
  if (!(await keyHierarchyStatus(ctx)).initialised) {
    io.write('Encryption keys are not set up yet. Run "setup".\n');
    return 'not_initialised';
  }
  if (!(await authenticate(deps))) return 'authentication_failed';
  io.write(
    [
      '',
      'Use this ONLY if your recovery key is lost. If you still have it, use "replace" instead.',
      'Your keys will be recovered through the server wrapping key, and a NEW recovery key will replace the lost one.',
      'The lost key stops working for this database. Backups made before now still open with the lost key:',
      'if it could be found by someone else, treat those backups as exposed, and destroy them.',
      '',
    ].join('\n'),
  );
  if ((await io.prompt(`To continue, type "${LOST_KEY_STATEMENT}": `, false)).trim().toUpperCase() !== LOST_KEY_STATEMENT) {
    io.write('Stopped. Nothing was changed.\n');
    return 'intent_not_confirmed';
  }
  try {
    await loadKeyHierarchy(ctx); // every version, its key-check value and the canary, through the server copies
  } catch (error) {
    io.write(`Stopped before any change: ${explain(error)} The keys cannot be recovered through the server wrapping key, so no new recovery key was made.\n`);
    return 'verification_failed';
  }
  const next = generateRecoveryKey();
  try {
    const confirmed = await revealAndConfirm(deps, next, 'NEW EVIE RECOVERY KEY');
    if (confirmed !== 'ok') {
      io.write('Nothing was replaced.\n');
      return confirmed;
    }
    try {
      const result = await replaceLostRecoveryKey(ctx, next);
      io.write(
        [
          `Replaced: all ${result.versions} key versions are now recoverable with the new key (generation ${result.generation}), and they were verified.`,
          'The lost key no longer opens this database. Check the new copies with "verify".',
          '',
        ].join('\n'),
      );
      return 'completed';
    } catch (error) {
      io.write(`Not replaced: ${explain(error)} The previous recovery key generation is unchanged; the new key shown is useless, destroy it.\n`);
      return 'replacement_failed';
    }
  } finally {
    next.fill(0);
  }
}
