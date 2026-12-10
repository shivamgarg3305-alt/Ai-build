// `npm run security:export-verify -w @assistant/api -- <file>` (F10.9). Checks an encrypted export file the way anyone
// restoring it would have to open it: with its export passphrase ALONE (no EVIE server, database or key is used). It
// verifies the envelope, the authenticated encryption and the archive's own SHA-256 and structure, then prints the
// content type, the export time and counts only: never any content. It writes nothing.
//
// The passphrase is typed hidden, so this must run in an interactive terminal (it refuses redirected input).
// This is a verification, not a restore. A whole archive (evie-archive) is restored onto a NEW host with
// `npm run continuity:archive -w @assistant/api -- import <file>` (docs/CONTINUITY.md, RUNBOOKS.md runbook 9).
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ExportError, openExport, summarizeArchive } from '../crypto/export-envelope';

const path = process.argv[2];
if (!path) {
  console.error('Usage: npm run security:export-verify -w @assistant/api -- <encrypted export file>');
  process.exit(2);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Refused: this must run in an interactive terminal, so the export passphrase is typed hidden.');
  process.exit(1);
}
let text: string;
try {
  text = readFileSync(path, 'utf8');
} catch {
  console.error('Refused: the file could not be read.');
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
(rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
  if (!muted) process.stdout.write(s);
};
process.stdout.write('Export passphrase (hidden): ');
muted = true;
const passphrase = await new Promise<string>((resolve) => rl.question('', resolve));
muted = false;
process.stdout.write('\n');
rl.close();
try {
  const { content, archive } = await openExport(text, passphrase);
  const { exportedAt, counts } = summarizeArchive(content, archive);
  console.log(`Verified: ${content} exported ${exportedAt}.`);
  console.log(`  ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}; checksum and structure verified.`);
  console.log('  It opened with its passphrase alone: no EVIE server or key was used.');
  process.exit(0);
} catch (error) {
  const code = error instanceof ExportError ? error.code : 'unexpected_error';
  const why: Record<string, string> = {
    cannot_open_export: 'the passphrase is wrong, or the file was changed or damaged',
    malformed_export: 'this is not a complete EVIE encrypted export',
    unsupported_export: 'this export format or version is not supported by this version of EVIE',
    weak_export_parameters: 'the file asks for key-derivation settings outside the accepted range',
    export_content_mismatch: 'the content does not match what the file says it is',
    export_checksum_mismatch: 'the archive inside does not match its own checksum',
    export_incomplete: 'the archive inside is incomplete',
  };
  console.error(`Not verified (${code}): ${why[code] ?? 'unexpected error'}.`);
  process.exit(1);
}
