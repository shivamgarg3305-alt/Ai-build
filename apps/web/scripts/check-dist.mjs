#!/usr/bin/env node
// F2.2 production-asset check (F2 v2.1 §4, test 1). Runs after `vite build`: scans the built index.html and every
// emitted asset, and fails the build on anything the production CSP would have to be weakened for.
//
//   index.html  no inline <script> or <style>, no style= or on*= attributes, no javascript: URLs, and every src/href
//               is a same-origin absolute path ("/...").
//   CSS         no url() or @import pointing anywhere but the same origin; no data: or blob:.
//   JS          no eval and no Function constructor; no data:/blob: URIs; every absolute URL literal must be on the
//               reviewed list of non-loading identifiers below (XML namespaces, documentation links). The CSP's
//               connect-src 'self' is what actually prevents loads; this list makes any NEW URL a review item.
//   all files   no Playwright code (it is a development dependency only).
//
// Two Function-constructor sites inside zod are known and are UNREACHABLE in PAPPU: zod's eval probe (allowsEval) and
// its compiled object fast path (Doc.compile). Both are gated by zod's `jitless` setting, which @assistant/shared turns
// on before any schema is constructed. They are accepted only when (a) each matches its exact known shape, (b) the
// jitless call is present in the same bundle, and (c) nothing else uses Function. The production CSP forbids eval in
// any case, and the Playwright suite asserts that no CSP violation is ever reported. A zod upgrade that changes these
// shapes fails this check and must be reviewed again.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_URL_LITERALS = new Set([
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/1998/Math/MathML',
  'http://www.w3.org/XML/1998/namespace',
  'http://json-schema.org/draft-04/schema',
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft/2020-12/schema',
  'https://reactjs.org/docs/error-decoder.html',
  'https://reactrouter.com/en/main/routers/picking-a-router.',
  'http://localhost', // react-router: a dummy base for new URL(path, base); never fetched
  'http://', // a scheme prefix inside react-router's absolute-URL test
  'https://github.com/ungap/url-search-params.', // F7: react-router's useSearchParams error text (a polyfill hint); never fetched
]);

/** zod's eval probe, minified: `...jitless||...)return!1;try{const r=Function;return new r(""),!0}catch{return!1}` */
const ZOD_PROBE = /jitless\|\|[^;]{0,160}\)return!1;try\{const ([\w$]+)=Function;return new \1\(""\),!0\}catch\{return!1\}/g;
/** zod's Doc.compile, minified: `compile(){const r=Function,i=...;return new r(...Object.keys(this.closed),` */
const ZOD_COMPILE = /compile\(\)\{const ([\w$]+)=Function,[\w$]+=\(this==null\?void 0:this\.content\)\?\?\[""\];return new \1\(\.\.\.Object\.keys\(this\.closed\),/g;
const JITLESS_ON = /\.config\(\{jitless:!0\}\)|jitless:!0/;

export function checkHtml(name, html) {
  const problems = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc\s*=/.test(m[1])) problems.push(`${name}: inline <script>`);
    else if (m[2].trim()) problems.push(`${name}: <script src> with inline content`);
  }
  if (/<style\b/i.test(html)) problems.push(`${name}: inline <style>`);
  if (/\sstyle\s*=/i.test(html)) problems.push(`${name}: style= attribute`);
  if (/\son[a-z]+\s*=/i.test(html)) problems.push(`${name}: inline event handler (on*=)`);
  if (/javascript:/i.test(html)) problems.push(`${name}: javascript: URL`);
  for (const m of html.matchAll(/\s(?:src|href)\s*=\s*["']([^"']*)["']/gi)) {
    if (!/^\/(?!\/)/.test(m[1])) problems.push(`${name}: ${m[1]} is not a same-origin path`);
  }
  return problems;
}

export function checkCss(name, css) {
  const problems = [];
  for (const m of css.matchAll(/url\(\s*["']?([^"')]*)/gi)) {
    if (!/^\/(?!\/)|^[^:/]+$/.test(m[1]) || /^(data|blob):/i.test(m[1])) problems.push(`${name}: url(${m[1]})`);
  }
  if (/@import/i.test(css)) problems.push(`${name}: @import`);
  return problems;
}

export function checkJs(name, js) {
  const problems = [];
  if (/(?<![\w$.])eval\s*\(/.test(js)) problems.push(`${name}: eval(`);
  if (/(?<![\w$])(setTimeout|setInterval)\(\s*["'`]/.test(js)) problems.push(`${name}: string passed to setTimeout/setInterval`);
  // Remove the two known zod sites, then no Function reference may remain.
  const probes = [...js.matchAll(ZOD_PROBE)].length;
  const compiles = [...js.matchAll(ZOD_COMPILE)].length;
  const rest = js.replace(ZOD_PROBE, '').replace(ZOD_COMPILE, '');
  if (/(?<![\w$.])Function(?![\w$])/.test(rest)) problems.push(`${name}: Function constructor reference outside the two known zod sites`);
  if ((probes > 0 || compiles > 0) && !JITLESS_ON.test(js)) problems.push(`${name}: zod's eval paths are present but jitless mode is not enabled`);
  if (probes > 1 || compiles > 1) problems.push(`${name}: zod eval sites appear more than once`);
  if (/["'`](data:[a-z]+\/[a-z0-9.+-]+[;,]|blob:https?:)/i.test(js)) problems.push(`${name}: data:/blob: URI`);
  for (const m of js.matchAll(/https?:\/\/[A-Za-z0-9./_-]*/g)) {
    if (!ALLOWED_URL_LITERALS.has(m[0])) problems.push(`${name}: unreviewed URL literal ${m[0]}`);
  }
  return problems;
}

export function checkDist(dir) {
  const problems = [];
  const files = [];
  const walk = (d) => {
    for (const entry of readdirSync(d)) {
      const path = join(d, entry);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(dir);
  if (!files.some((f) => relative(dir, f) === 'index.html')) problems.push('index.html: missing');
  for (const file of files) {
    const name = relative(dir, file);
    const text = readFileSync(file, 'utf8');
    if (/playwright/i.test(text)) problems.push(`${name}: contains Playwright code (development dependency only)`);
    const ext = extname(file);
    if (ext === '.html') problems.push(...checkHtml(name, text));
    else if (ext === '.css') problems.push(...checkCss(name, text));
    else if (ext === '.js' || ext === '.mjs') problems.push(...checkJs(name, text));
    else if (ext === '.map') problems.push(`${name}: source map in the production build`);
  }
  return { files: files.length, problems };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
  const { files, problems } = checkDist(dir);
  if (problems.length > 0) {
    console.error(`Production asset check FAILED (${problems.length}):\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`Production asset check passed: ${files} files, no inline code, no eval, no data:/blob:, no unreviewed URLs.`);
}
