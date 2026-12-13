#!/usr/bin/env node
// Reads an EVIE encrypted export WITHOUT EVIE (docs/ARCHIVE.md). Node.js built-ins only: no EVIE code, server, database
// or key. It derives the key from the export passphrase (PBKDF2-SHA256), decrypts (AES-256-GCM with the header as
// associated data), checks every SHA-256 checksum inside, and writes the readable archive to <output>.
//
//   node scripts/read-evie-archive.mjs <encrypted export file> <output file>
//
// The passphrase is read from EVIE_EXPORT_PASSPHRASE if set, otherwise typed (hidden). The output file contains the
// archive in READABLE form: keep it as safe as the passphrase.
import { createHash, pbkdf2Sync, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: node scripts/read-evie-archive.mjs <encrypted export file> <output file>');
  process.exit(2);
}
if (existsSync(output)) {
  console.error('Refused: the output file already exists (nothing is overwritten).');
  process.exit(1);
}
const fail = (why) => {
  console.error(`Not readable: ${why}.`);
  process.exit(1);
};
const b64u = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

let e;
try {
  e = JSON.parse(readFileSync(input, 'utf8'));
} catch {
  fail('not a JSON file');
}
const CONTENTS = ['evie-memory-export', 'evie-life-export', 'evie-archive'];
if (e?.format !== 'evie-encrypted-export' || e.formatVersion !== 1 || e.kdf !== 'PBKDF2-SHA256' || !CONTENTS.includes(e.content)) fail('not an EVIE encrypted export (version 1)');
if (!Number.isInteger(e.iterations) || e.iterations < 600000 || e.iterations > 10000000) fail('key-derivation settings outside the accepted range');

async function passphrase() {
  if (process.env.EVIE_EXPORT_PASSPHRASE) return process.env.EVIE_EXPORT_PASSPHRASE;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  rl._writeToOutput = (s) => !muted && process.stdout.write(s);
  process.stdout.write('Export passphrase (hidden): ');
  muted = true;
  const answer = await new Promise((resolve) => rl.question('', resolve));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

// The associated data: exactly these header fields, as a JSON array (docs/ARCHIVE.md, "Encryption").
const header = JSON.stringify(['evie.export.v1', e.format, e.formatVersion, e.content, e.kdf, e.iterations, e.salt]);
const key = pbkdf2Sync(await passphrase(), b64u(e.salt), e.iterations, 32, 'sha256');
const sealed = b64u(e.ciphertext);
let text;
try {
  const d = createDecipheriv('aes-256-gcm', key, b64u(e.nonce));
  d.setAAD(Buffer.from(header, 'utf8'));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  text = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]).toString('utf8');
} catch {
  fail('wrong passphrase, or the file was changed or damaged');
}
const a = JSON.parse(text);
// The checksums (docs/ARCHIVE.md, "Integrity").
const memoryOk = (m) => sha256(JSON.stringify(m.memories)) === m.sha256;
const lifeOk = (l) => sha256(JSON.stringify({ entities: l.entities, links: l.links })) === l.sha256;
let ok;
if (e.content === 'evie-memory-export') ok = memoryOk(a);
else if (e.content === 'evie-life-export') ok = lifeOk(a);
else ok = memoryOk(a.memory) && lifeOk(a.life) && sha256(JSON.stringify({ memory: a.memory.sha256, life: a.life.sha256, conversations: a.conversations, preferences: a.preferences, ...(a.library !== undefined ? { library: a.library } : {}), ...(a.goalReviews !== undefined ? { goalReviews: a.goalReviews } : {}), ...(a.reminders !== undefined ? { reminders: a.reminders } : {}) })) === a.sha256;
if (a.format !== e.content || !ok) fail('the content does not match its checksum');
writeFileSync(output, text, { mode: 0o600, flag: 'wx' });
const counts =
  e.content === 'evie-archive'
    ? `${a.memory.memories.length} memories, ${a.life.entities.length} life records, ${a.life.links.length} links, ${a.conversations.length} conversations, ${a.conversations.reduce((n, c) => n + c.messages.length, 0)} messages, ${a.preferences.length} preferences${a.library ? `, ${a.library.length} library items` : ''}${a.goalReviews ? `, ${a.goalReviews.length} goal reviews` : ''}${a.reminders ? `, ${a.reminders.length} reminders` : ''}`
    : e.content === 'evie-memory-export'
      ? `${a.memories.length} memories`
      : `${a.entities.length} life records, ${a.links.length} links`;
console.log(`Read: ${e.content} exported ${a.exportedAt}: ${counts}. Checksums verified. Written to ${output}.`);
