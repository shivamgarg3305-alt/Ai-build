import { useState, type FormEvent } from 'react';
import { PLAINTEXT_EXPORT_CONFIRMATION } from '@assistant/shared';
import type { useSensitiveAction } from '../hooks/useSensitiveAction';

/** Saves text as a file download (a same-origin object URL, allowed by the strict CSP). */
function save(text: string, name: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * F10.9 (docs/ENCRYPTION.md section 11, decision 9): the export is ENCRYPTED by default, under a passphrase chosen
 * here (typed twice; it never leaves this request and is never stored). A readable export is a separate, collapsed
 * control: it shows the warning and needs the confirmation phrase typed. Both ask for the password again if it was not
 * entered in the last 10 minutes (the server checks it too).
 */
export function ExportPanel(props: {
  what: string;
  prefix: string;
  flow: ReturnType<typeof useSensitiveAction>;
  encrypted: (passphrase: string) => Promise<string>;
  plaintext: () => Promise<string>;
  onPlaintext?: (text: string) => void;
}) {
  const { what, prefix, flow } = props;
  const [passphrase, setPassphrase] = useState('');
  const [again, setAgain] = useState('');
  const [phrase, setPhrase] = useState('');
  const date = () => new Date().toISOString().slice(0, 10);
  const tooShort = passphrase.length < 12;
  const differs = passphrase !== again;
  const id = (s: string) => `${prefix}-export-${s}`;

  const encrypted = (e: FormEvent) => {
    e.preventDefault();
    if (tooShort || differs) return;
    void flow.start(`export your ${what}`, async () => {
      save(await props.encrypted(passphrase), `${prefix}-${date()}.encrypted.json`);
      setPassphrase('');
      setAgain('');
      flow.setMessage('Encrypted export ready. Keep the passphrase safe: the file cannot be opened without it, and EVIE cannot recover it.');
    });
  };
  const plaintext = (e: FormEvent) => {
    e.preventDefault();
    if (phrase !== PLAINTEXT_EXPORT_CONFIRMATION) return;
    void flow.start(`export your ${what} without encryption`, async () => {
      const text = await props.plaintext();
      save(text, `${prefix}-${date()}-PLAINTEXT.json`);
      setPhrase('');
      props.onPlaintext?.(text);
      flow.setMessage('Readable export ready. It is NOT encrypted: anyone who gets the file can read it.');
    });
  };

  return (
    <div className="panel export-panel">
      <form aria-label={`Export ${what} (encrypted)`} onSubmit={encrypted}>
        <p className="hint">Exports are encrypted with a passphrase you choose. It is the only key to the file: keep it apart from the file.</p>
        <label htmlFor={id('passphrase')}>Export passphrase</label>
        <input id={id('passphrase')} type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
        <label htmlFor={id('again')}>Repeat the passphrase</label>
        <input id={id('again')} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        {passphrase && tooShort ? <p className="hint">At least 12 characters.</p> : again && differs ? <p className="hint">The passphrases differ.</p> : null}
        <button type="submit" className="btn" disabled={flow.busy || tooShort || differs}>Export (encrypted)</button>
      </form>
      <details>
        <summary>Export without encryption</summary>
        <p role="note">
          <strong>Warning:</strong> the file will contain your {what} in readable form. Anyone who obtains the file can read everything in it, permanently.
        </p>
        <form aria-label={`Export ${what} without encryption`} onSubmit={plaintext}>
          <label htmlFor={id('confirm')}>Type {PLAINTEXT_EXPORT_CONFIRMATION} to confirm</label>
          <input id={id('confirm')} autoComplete="off" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          <button type="submit" className="btn" disabled={flow.busy || phrase !== PLAINTEXT_EXPORT_CONFIRMATION}>Export readable file</button>
        </form>
      </details>
    </div>
  );
}
