import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// F2.2 source rules (F2 v2 §4 point 5, v2.1 §4): assistant output and every other dynamic value are rendered ONLY as
// plain text through React text nodes, and the browser never holds a credential. Script on the PAPPU origin would
// carry the owner's authority, so these sinks are banned outright in application code.

// Through a variable, as in monochrome.test.ts: Vite rewrites a literal `new URL('./x', import.meta.url)` into an
// asset URL, which is not a file: URL.
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SRC = dirname(here('./styles.css'));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'test' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry) ? [path] : [];
  });
}

const BANNED: [RegExp, string][] = [
  [/dangerouslySetInnerHTML/, 'raw HTML rendering (dangerouslySetInnerHTML)'],
  [/\.(innerHTML|outerHTML)\b/, 'innerHTML/outerHTML'],
  [/insertAdjacentHTML|createContextualFragment|document\.write/, 'HTML string insertion'],
  [/(?<![\w$.])eval\s*\(|new\s+Function\b|(?<![\w$.])Function\s*\(/, 'dynamic code (eval / Function)'],
  [/javascript:/i, 'javascript: URL'],
  [/\b(localStorage|sessionStorage|indexedDB)\b/, 'browser storage (no credential or session state may be stored)'],
  [/document\.cookie/, 'document.cookie (the session cookie is HttpOnly and never touched by script)'],
  [/['"]authorization['"]|Bearer\s/i, 'Authorization / bearer token handling (sessions are cookie-only)'],
  [/VITE_API_BASE_URL|import\.meta\.env\.VITE_/, 'a configurable API origin (one origin only)'],
];

describe('application source security rules', () => {
  const files = sourceFiles(SRC);

  it('scans the application source', () => {
    expect(files.length).toBeGreaterThan(15);
    expect(files.map((f) => relative(SRC, f))).toContain('components/MessageBubble.tsx');
  });

  it.each(BANNED.map(([pattern, label]) => [label, pattern] as const))('never uses %s', (_label, pattern) => {
    const offenders = files.filter((f) => pattern.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('renders assistant messages as a text node', () => {
    const bubble = readFileSync(join(SRC, 'components/MessageBubble.tsx'), 'utf8');
    expect(bubble).toMatch(/<div className="bubble-text">\{content\}<\/div>/);
  });

  it('turns on zod jitless mode in the shared schemas before any schema is built', () => {
    const shared = readFileSync(join(SRC, '../../../packages/shared/src/index.ts'), 'utf8');
    const config = shared.indexOf('z.config({ jitless: true });');
    expect(config).toBeGreaterThan(0);
    expect(shared.indexOf('z.object(')).toBeGreaterThan(config);
    expect(shared.slice(0, config)).not.toMatch(/z\.(object|string|enum|array|union|literal)\(/);
  });
});
