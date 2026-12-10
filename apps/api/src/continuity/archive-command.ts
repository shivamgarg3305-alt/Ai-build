// R4 (docs/CONTINUITY.md): the archive command, `npm run continuity:archive -w @assistant/api -- <command> <file>`.
//
//   verify <file>   opens the archive (an encrypted archive with its export passphrase alone, or a readable one) and
//                   checks its structure and checksums; prints counts only; writes nothing; needs no password.
//   import <file>   restores the archive into THIS installation, which must be a NEW one: its owner registered and
//                   nothing in the archive tables yet. Interactive only; the owner's password; the server stopped
//                   (maintenance lock); a typed confirmation. One atomic batch: refused or interrupted, nothing changes.
//
// Output: counts and codes only, never content.
import { ExportError, openExport, summarizeArchive } from '../crypto/export-envelope';
import type { HeldLock } from '../journal/locks';
import { ArchiveImportError, checkArchive, importArchive, type ArchiveContext } from './archive';

export interface ArchiveCommandIO {
  write(text: string): void;
  prompt(question: string, secret: boolean): Promise<string>;
}
export interface ArchiveCommandDeps {
  io: ArchiveCommandIO;
  interactive: boolean;
  readFile(path: string): string;
  /** The bound owner's id, or null when no owner is registered yet. */
  ownerId(): Promise<string | null>;
  checkOwnerPassword(password: string): Promise<boolean>;
  lock(): HeldLock;
  context(ownerId: string): ArchiveContext;
}
export const IMPORT_CONFIRM = 'IMPORT ARCHIVE INTO THIS NEW HOST';

const counts = (a: Record<string, unknown>) =>
  Object.entries(summarizeArchive('evie-archive', a).counts).map(([k, n]) => `${n} ${k}`).join(', ');

export async function runArchiveCommand(args: string[], deps: ArchiveCommandDeps): Promise<'completed' | 'refused' | 'cancelled'> {
  const { io } = deps;
  const refuse = (code: string) => (io.write(`Refused: ${code}\n`), 'refused' as const);
  const [command, path] = args;
  if (!['verify', 'import'].includes(command ?? '') || !path) return refuse('usage: verify <file> | import <file>');
  if (!deps.interactive) return refuse('not_interactive');
  let text: string;
  try {
    text = deps.readFile(path);
  } catch {
    return refuse('file_unreadable');
  }
  // Open: an encrypted archive with its passphrase alone; a readable archive (the deliberate plaintext export) as is.
  let archive: Record<string, unknown>;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw && raw['format'] === 'evie-archive') {
      io.write('This archive is NOT encrypted (a readable export).\n');
      archive = raw;
    } else {
      const opened = await openExport(raw, await io.prompt('Export passphrase (hidden): ', true));
      if (opened.content !== 'evie-archive') return refuse('not_a_whole_archive');
      archive = opened.archive;
    }
    await checkArchive(archive);
  } catch (error) {
    return refuse(error instanceof ExportError || error instanceof ArchiveImportError ? error.code : 'malformed_archive');
  }
  io.write(`Verified: evie-archive exported ${String(archive['exportedAt'])}: ${counts(archive)}.\n`);
  if (command === 'verify') return 'completed';

  let lock: HeldLock;
  try {
    lock = deps.lock();
  } catch (error) {
    return refuse((error as { code?: string }).code ?? 'lock_failed');
  }
  try {
    const owner = await deps.ownerId();
    if (!owner) return refuse('no_owner (register the owner on this new host first)');
    if (!(await deps.checkOwnerPassword(await io.prompt('Owner password: ', true)))) return refuse('authentication_failed');
    io.write('The archive will be imported into this installation. It must be a new one; nothing else is changed.\n');
    if ((await io.prompt(`Type "${IMPORT_CONFIRM}" to continue: `, false)).trim() !== IMPORT_CONFIRM) {
      io.write('Cancelled. Nothing was changed.\n');
      return 'cancelled';
    }
    const r = await importArchive(deps.context(owner), archive);
    io.write(`Imported: ${r.memories} memories (${r.memoryVersions} versions), ${r.lifeRecords} life records (${r.lifeVersions} versions), ${r.links} links, ${r.conversations} conversations (${r.messages} messages), ${r.preferences} preferences.\n`);
    const sk = r.skipped;
    io.write(`Not imported (deleted, no content): ${sk.deletedMemories} memories, ${sk.deletedLifeRecords} life records, ${sk.deletedLinks} links; ${sk.linksWithoutEnds} links to records that were not imported; ${sk.supersedesTrimmed} supersession references trimmed.\n`);
    io.write('Next: sign in, check the archive, then set up backups on this host (RUNBOOKS.md).\n');
    return 'completed';
  } catch (error) {
    return refuse(error instanceof ArchiveImportError ? error.code : 'import_failed (nothing was changed)');
  } finally {
    lock.release();
  }
}
