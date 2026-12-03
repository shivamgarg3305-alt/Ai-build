import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Enforces the permanent PAPPU design rule (docs/DESIGN.md): STRICT BLACK AND WHITE ONLY. The only colour values are
 * #FFFFFF and #000000. No greys, no transparency or opacity blending, no gradients, shadows, glows or blurs, no dark mode.
 * The one documented exception is the coloured placeholder public/icon.svg, which must stay byte-identical until the
 * owner supplies the approved logo (it is pinned by hash below, never recoloured).
 * This checks source text. It cannot see rendered pixels (browser anti-aliasing is outside it; see docs/DESIGN.md).
 */
// The path goes through a variable, as in mobile-layout.test.ts: Vite rewrites a literal `new URL('./x', import.meta.url)`
// into an asset URL, which is not a file: URL. apps/web is the parent of src/.
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const root = join(dirname(here('./styles.css')), '..');
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');
const css = read('src/styles.css');
const html = read('index.html');
const manifest = JSON.parse(read('public/manifest.webmanifest')) as Record<string, unknown>;

const sources = (dir: string): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) return sources(rel);
    return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) && !rel.startsWith('src/test/') ? [rel] : [];
  });

const ALLOWED_HEX = new Set(['#000', '#000000', '#fff', '#ffffff']);
const hexes = (text: string) => [...text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase());
const FUNCTIONAL = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i;
const GRADIENT = /gradient\(/i;

// Every CSS named colour except black and white (plus the grey/gray spellings).
const NAMED = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque blanchedalmond blue blueviolet brown burlywood
cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen
darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue
darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite
forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory
khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray
lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue
lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite
navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip
peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen
seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise
violet wheat whitesmoke yellow yellowgreen canvas canvastext linktext visitedtext activetext buttonface buttontext
buttonborder field fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor
accentcolortext`.split(/\s+/));

/** [property, value] pairs of every CSS declaration, with comments and quoted strings removed. */
const declarations = (text: string): [string, string][] =>
  [...text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/'[^']*'|"[^"]*"/g, "''").matchAll(/([-a-z]+)\s*:\s*([^;{}]+)/gi)].map(
    (m) => [m[1]!.toLowerCase(), m[2]!.trim().toLowerCase()],
  );

describe('strict black-and-white design rule', () => {
  it('uses only #000000 and #FFFFFF in the stylesheet, components, index.html and the manifest', () => {
    for (const file of [...sources('src'), 'index.html', 'public/manifest.webmanifest']) {
      const bad = hexes(read(file)).filter((h) => !ALLOWED_HEX.has(h));
      expect(bad, file).toEqual([]);
    }
  });

  it('has no functional colours, gradients or colour mixing anywhere in the UI source', () => {
    for (const file of [...sources('src'), 'index.html']) {
      const text = read(file);
      expect(FUNCTIONAL.test(text), `${file}: functional colour`).toBe(false);
      expect(GRADIENT.test(text), `${file}: gradient`).toBe(false);
    }
  });

  it('uses no named colour other than black and white in any CSS declaration', () => {
    for (const [property, value] of declarations(css)) {
      const words = value.split(/[^a-z-]+/).filter(Boolean);
      expect(words.filter((w) => NAMED.has(w)), `${property}: ${value}`).toEqual([]);
    }
  });

  it('blends nothing into grey: no opacity, filters, blur, blend modes or visible shadows', () => {
    const props = declarations(css);
    expect(props.filter(([p]) => /^(opacity|filter|backdrop-filter|-webkit-backdrop-filter|mix-blend-mode|text-shadow)$/.test(p) ), 'blending property').toEqual(
      // The placeholder rule sets opacity: 1 to cancel Firefox's default placeholder fading; it blends nothing.
      props.filter(([p, v]) => p === 'opacity' && v === '1'),
    );
    for (const [p, v] of props.filter(([prop]) => prop === 'box-shadow')) {
      // Only the autofill repaint (a solid white inset fill) is allowed.
      expect(v, p).toBe('0 0 0 100px var(--white) inset');
    }
    // `transparent` is allowed only to switch off the mobile tap-highlight tint.
    for (const [p] of props.filter(([, value]) => /\btransparent\b/.test(value))) expect(p).toBe('-webkit-tap-highlight-color');
  });

  it('defines exactly two colour tokens, pure white and pure black, and a light colour scheme only', () => {
    expect(css).toMatch(/--white:\s*#ffffff;/);
    expect(css).toMatch(/--black:\s*#000000;/);
    expect(css).toMatch(/color-scheme:\s*light;/);
    expect(css).not.toMatch(/prefers-color-scheme/);
    expect(html).toMatch(/name="theme-color" content="#FFFFFF"/);
    expect(html).toMatch(/name="color-scheme" content="light"/);
    expect(manifest.background_color).toBe('#FFFFFF');
    expect(manifest.theme_color).toBe('#FFFFFF');
  });

  it('draws component icons only with currentColor (black), never a fixed colour', () => {
    for (const file of sources('src').filter((f) => f.endsWith('.tsx'))) {
      for (const m of read(file).matchAll(/\b(fill|stroke|color)=["{]['"]?([^"'}\s]+)/g)) {
        expect(['none', 'currentColor'], `${file}: ${m[0]}`).toContain(m[2]);
      }
      expect(read(file), `${file}: inline colour style`).not.toMatch(/style=\{\{[^}]*\b(color|background|opacity|filter|shadow)/i);
    }
  });

  it('keeps every interaction state black and white (docs/DESIGN.md table)', () => {
    expect(css).toMatch(/:focus-visible \{ outline: 2px solid var\(--black\); outline-offset: 3px; \}/);
    expect(css).toMatch(/\.btn:disabled \{[^}]*border-style: dashed;[^}]*cursor: not-allowed;/);
    expect(css).toMatch(/\.btn:disabled:not\(\[data-busy\]\)::after \{ content: 'Unavailable'/);
    expect(css).toMatch(/\.nav-link\.is-active \{ background: var\(--black\); color: var\(--white\);/);
    expect(css).toMatch(/\.msg-error::before \{ content: 'Error:'/);
    expect(css).toMatch(/\.state\.is-danger \.state-title::before \{ content: 'Error:'/);
  });

  it('leaves the coloured placeholder icon untouched: the approved logo is not in the repository yet', () => {
    const sha = createHash('sha256').update(readFileSync(join(root, 'public/icon.svg'))).digest('hex');
    expect(sha).toBe('37ce1c5fff62d86a39f7e73a81a94001a31bee2d4ab306c7b0f5312bb41fa1ed');
  });
});
