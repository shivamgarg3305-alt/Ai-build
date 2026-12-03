# PAPPU design rule: strict black and white only (permanent)

**Status: permanent product requirement.** It applies to every existing and future screen, feature, component and interface of PAPPU. It is not a theme, a preference or a setting, and there is no dark mode. **No exception may be introduced without the owner's explicit approval.**

Documenting this rule does not mean the existing screens comply. They do not yet; see [Current compliance](#current-compliance).

## The rule

The owner's requirement is **STRICT BLACK AND WHITE ONLY**.

- Backgrounds: pure white `#FFFFFF`.
- Text: pure black `#000000`.
- No other colours anywhere in PAPPU's application UI.
- **No grey shades, including neutral greys.**
- No coloured or grey text.
- No coloured accents or highlights.
- No gradients or tinted backgrounds.
- No coloured or grey buttons.
- No colourful icons.
- No grey or coloured borders, dividers, separators, shadows or focus rings.
- All icons, borders, dividers, buttons and controls use only pure black `#000000` and pure white `#FFFFFF`.
- No dark mode.
- No exceptions without explicit owner approval.

The design must remain clean, minimal, premium, modern and professional, while keeping accessibility, readability, spacing, a clear visual hierarchy and clearly distinguishable interaction states, using only black and white.

## Applying it

**Only two values exist:** `#FFFFFF` and `#000000`. That includes CSS, SVG fills and strokes, canvas and WebGL output, the PWA manifest, `theme-color` and system UI colours. Transparency or opacity that blends black and white into a grey is not allowed (for example `rgba(0,0,0,0.5)` or `opacity: 0.6` on black elements). Browser and PWA chrome use `#FFFFFF`, and `color-scheme` is `light`.

**Visual hierarchy** comes from size, weight, letter-case, spacing, alignment, rule thickness and layout. It never comes from lighter or grey text.

**Interaction states** must be distinguishable using only black and white, and never by colour alone:

| State | Black-and-white treatment |
| --- | --- |
| Default control | `#000000` border (1px or more) on `#FFFFFF`, or solid `#000000` with `#FFFFFF` text for the primary action |
| Hover | Inverted (`#000000` fill, `#FFFFFF` text) or a thicker `#000000` border |
| Focus | Solid `#000000` outline of at least 2px, separated from the control by a `#FFFFFF` offset; never removed |
| Active / pressed | Inverted, or a thicker border |
| Selected / current | Inverted item or a solid `#000000` indicator bar, plus `aria-current` |
| Disabled | Dashed `#000000` border, `not-allowed` cursor and an explicit text label such as "Unavailable"; announced to assistive technology. No greying out |
| Error | Explicit wording ("Error: …"), a distinct black icon, thicker `#000000` border, `role="alert"` |
| Success / warning / info | Distinct black icons plus wording |
| Loading | `#000000` spinner or pattern, with text for screen readers |

**Depth and separation** use `#000000` lines, solid black blocks or white space only. There are no shadows, glows or blurs. Motion stays subtle, and `prefers-reduced-motion` is respected.

**Icons** are drawn in `#000000` on `#FFFFFF`, or inverted. The approved PAPPU logo is black and white and is never recoloured or redesigned.

## Not decided: no exception exists until the owner approves one

These cases are **not** exempt. Each needs an explicit owner decision before any UI that shows it is built:

1. **Photographs, screenshots and other images the owner uploads.** No display treatment is approved yet.
2. **The approved 3D avatar.** It must be preserved exactly. If its approved design is not purely black and white, how it is shown requires the owner's decision. Nothing is assumed (decision D9).
3. **Illustrations or other visual content.** Not approved.
4. **Browser rendering.** Font smoothing and anti-aliased edges are produced by the browser and operating system, not specified by PAPPU. Whether the design must also control them (for example by disabling font smoothing) is for the owner to decide. No setting has been assumed.

## Enforcement

`apps/web/src/monochrome.test.ts` runs with the web tests in CI. It fails if:

- any hex colour other than `#000000` / `#FFFFFF` appears in `apps/web` styles, components, `index.html` or the manifest;
- a functional colour (`rgb()`, `hsl()`, `color-mix()` and similar), a gradient, or a named colour other than black and white appears;
- `opacity` (other than `opacity: 1`, which cancels the browser's default placeholder fading), filters, blur, blend modes, text shadows or visible box shadows are used;
- `color-scheme` is anything but `light`, or a dark-mode media query exists;
- a component draws an icon with a fixed `fill`/`stroke`/`color` instead of `currentColor`, or sets a colour through an inline style;
- the documented interaction-state treatments (focus outline, dashed disabled border with "Unavailable", inverted current navigation item, "Error:" labels) are removed;
- the placeholder `public/icon.svg` changes (it is pinned by hash; see below).

It checks source text, not rendered pixels. Two narrowly scoped values are allowed and tested as such: `transparent` only for `-webkit-tap-highlight-color` (it switches the mobile tap tint off), and a solid white inset `box-shadow` only to repaint browser autofill (not a visible shadow).

## Logo

The approved PAPPU logo exists: a black-and-white smiling futuristic robot mascot with its orbital ring. It is the owner's final design reference, but **the asset is not currently in the repository**, so it is not integrated anywhere. The app shows the text name only.

`apps/web/public/icon.svg` is a **coloured placeholder** (an amber glow on a dark square). It is a temporary, documented exception to the black-and-white rule and stays byte-identical. Neither the approved logo nor the placeholder may be redesigned, recoloured or replaced without the owner's approval; the approved logo will be added only when the owner supplies the file.

## Current compliance

The web UI was migrated to the black-and-white system in F2.0.

| Location | State |
| --- | --- |
| `apps/web/src/styles.css` | Only `#FFFFFF` and `#000000`; `color-scheme: light`; states per the table above |
| `apps/web/index.html` | `theme-color` `#FFFFFF`, `color-scheme` light, iOS status bar `default` |
| `apps/web/public/manifest.webmanifest` | `background_color` and `theme_color` `#FFFFFF` |
| `apps/web/public/icon.svg` | **Exception:** coloured placeholder, untouched (see Logo) |
| `apps/web/public/icons/*.png` | **Compliant (F7 follow-up):** every pixel exactly `#000000` or `#FFFFFF`, opaque (192, 512, maskable 512, Apple 180), generated by `scripts/generate-icons.mjs` and checked pixel by pixel in `src/f7-pwa.test.ts`. The mark is a plain black disc, a stand-in: the approved mascot is not in the repository and is not imitated. Regenerate from the approved logo, in black and white, when it is supplied |
| `apps/web/public/offline.html`, `offline.css` | Only `#FFFFFF` and `#000000` (F7 offline page) |

Still open, not decided by F2.0:

- **Browser rendering** (item 4 above): the stylesheet keeps its existing `-webkit-font-smoothing: antialiased`. Anti-aliased text and edges are produced by the browser, and no decision has been taken to control them further.
- **Real devices:** the layout has been checked in a headless browser only, not on physical phones or tablets.
