// Creates .env from .env.example with a freshly generated SESSION_SECRET and BOOTSTRAP_TOKEN.
// Never overwrites an existing .env and never prints the generated secret.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = `${root}.env`;
const templatePath = `${root}.env.example`;

if (existsSync(target)) {
  console.log('.env already exists; leaving it untouched.');
  process.exit(0);
}

if (!existsSync(templatePath)) {
  console.error('Cannot create .env: the template .env.example is missing from the repository root.');
  process.exit(1);
}

const template = readFileSync(templatePath, 'utf8');
if (!/^SESSION_SECRET=.*$/m.test(template)) {
  console.error('Cannot create .env: .env.example has no SESSION_SECRET= line.');
  process.exit(1);
}

const secret = randomBytes(48).toString('base64url');
const bootstrap = randomBytes(32).toString('base64url');
const throttle = `t1:${randomBytes(32).toString('base64url')}`;
const device = `d1:${randomBytes(32).toString('base64url')}`;
const audit = `a1:${randomBytes(32).toString('base64url')}`;
const journal = `j1:${randomBytes(32).toString('base64url')}`;
let env = template.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${secret}`);
// The owner registers once with this token (read it from .env); older templates without the line are left as is.
if (/^BOOTSTRAP_TOKEN=.*$/m.test(env)) env = env.replace(/^BOOTSTRAP_TOKEN=.*$/m, `BOOTSTRAP_TOKEN=${bootstrap}`);
if (/^THROTTLE_KEYS=.*$/m.test(env)) env = env.replace(/^THROTTLE_KEYS=.*$/m, `THROTTLE_KEYS=${throttle}`);
if (/^DEVICE_KEYS=.*$/m.test(env)) env = env.replace(/^DEVICE_KEYS=.*$/m, `DEVICE_KEYS=${device}`);
if (/^AUDIT_KEYS=.*$/m.test(env)) env = env.replace(/^AUDIT_KEYS=.*$/m, `AUDIT_KEYS=${audit}`);
if (/^DELETION_JOURNAL_KEYS=.*$/m.test(env)) env = env.replace(/^DELETION_JOURNAL_KEYS=.*$/m, `DELETION_JOURNAL_KEYS=${journal}`);
writeFileSync(target, env, { mode: 0o600, flag: 'wx' });
console.log('Created .env with a new SESSION_SECRET, BOOTSTRAP_TOKEN, THROTTLE_KEYS, DEVICE_KEYS, AUDIT_KEYS and DELETION_JOURNAL_KEYS (values not shown; the setup token is in .env).');
