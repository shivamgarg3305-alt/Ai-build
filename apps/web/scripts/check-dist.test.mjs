// Negative and positive cases for the production asset check (node --test).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkCss, checkDist, checkHtml, checkJs } from './check-dist.mjs';

const GOOD_HTML = '<!doctype html><link rel="manifest" href="/manifest.webmanifest"><script type="module" crossorigin src="/assets/a.js"></script><div id="root"></div>';
// The two zod sites exactly as Vite emits them, plus the jitless call from @assistant/shared.
const ZOD = 'const Ry=Bu(()=>{var t;if(Vt.jitless||typeof navigator<"u"&&((t=navigator==null?void 0:navigator.userAgent)!=null&&t.includes("Cloudflare")))return!1;try{const r=Function;return new r(""),!0}catch{return!1}});' +
  'class D{compile(){const r=Function,i=(this==null?void 0:this.content)??[""];return new r(...Object.keys(this.closed),`return 1`)}}';
const JITLESS = 'Cr({jitless:!0});';

test('accepts a clean build', () => {
  assert.deepEqual(checkHtml('index.html', GOOD_HTML), []);
  assert.deepEqual(checkCss('a.css', '.a{color:#000;background:url(/assets/x.png)}'), []);
  assert.deepEqual(checkJs('a.js', `${JITLESS}${ZOD}const ns="http://www.w3.org/2000/svg";`), []);
});

test('rejects inline code and foreign origins in index.html', () => {
  const cases = {
    '<script>alert(1)</script>': 'inline <script>',
    '<script src="/a.js">x()</script>': 'inline content',
    '<style>a{}</style>': 'inline <style>',
    '<div style="color:red"></div>': 'style= attribute',
    '<img src="/a.png" onerror="x()">': 'event handler',
    '<a href="javascript:x()">': 'javascript:',
    '<script src="https://cdn.example/a.js"></script>': 'not a same-origin path',
    '<script src="//cdn.example/a.js"></script>': 'not a same-origin path',
    '<link rel="icon" href="data:image/png;base64,AAAA">': 'not a same-origin path',
  };
  for (const [html, expected] of Object.entries(cases)) {
    const problems = checkHtml('index.html', html);
    assert.ok(problems.some((p) => p.includes(expected)), `${html} -> ${problems.join('; ')}`);
  }
});

test('rejects external, data: and blob: URLs and @import in CSS', () => {
  for (const css of ['a{background:url(https://x.example/a.png)}', 'a{background:url(data:image/png;base64,AA)}', 'a{background:url(//x.example/a)}', '@import "x.css";']) {
    assert.ok(checkCss('a.css', css).length > 0, css);
  }
});

test('rejects eval, any Function constructor use, and string timers', () => {
  for (const js of ['eval("1")', 'window.x=eval ("1")', 'new Function("return 1")', 'const F=Function;new F("")', 'Function("return this")()', 'setTimeout("x()",1)']) {
    assert.ok(checkJs('a.js', `${JITLESS}${js}`).length > 0, js);
  }
  assert.deepEqual(checkJs('a.js', 'obj.eval(1);x.Function;const evaluate=1;'), []);
});

test('accepts zod\'s two eval sites ONLY with jitless enabled, and only in their exact shape', () => {
  assert.ok(checkJs('a.js', ZOD).some((p) => p.includes('jitless mode is not enabled')));
  assert.ok(checkJs('a.js', `${JITLESS}${ZOD.replace('Vt.jitless||', '')}`).some((p) => p.includes('outside the two known zod sites')));
  assert.ok(checkJs('a.js', `${JITLESS}${ZOD}${ZOD}`).some((p) => p.includes('more than once')));
  assert.ok(checkJs('a.js', `${JITLESS}${ZOD}const G=Function;`).some((p) => p.includes('outside the two known zod sites')));
});

test('rejects data:/blob: URIs and unreviewed absolute URLs in JS', () => {
  for (const js of ['x="data:text/html,<b>"', 'x="data:image/svg+xml;base64,AA"', 'x="blob:https://a.example/1"', 'fetch("https://api.example.com/v1")', 'x="http://evil.test"']) {
    assert.ok(checkJs('a.js', `${JITLESS}${js}`).length > 0, js);
  }
});

test('checkDist rejects Playwright code, source maps, and a missing index.html', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappu-dist-check-'));
  try {
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'a.js'), `${JITLESS}import "@playwright/test";`);
    writeFileSync(join(dir, 'assets', 'a.js.map'), '{}');
    const { problems } = checkDist(dir);
    assert.ok(problems.some((p) => p.includes('index.html: missing')));
    assert.ok(problems.some((p) => p.includes('Playwright')));
    assert.ok(problems.some((p) => p.includes('source map')));
    writeFileSync(join(dir, 'index.html'), GOOD_HTML);
    rmSync(join(dir, 'assets', 'a.js.map'));
    writeFileSync(join(dir, 'assets', 'a.js'), `${JITLESS}${ZOD}`);
    assert.deepEqual(checkDist(dir).problems, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
