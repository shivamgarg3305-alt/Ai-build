// Generates the PWA installation icons (public/icons/*.png) in strict monochrome: every pixel is exactly #FFFFFF or
// #000000, fully opaque. Pixels are computed directly (no browser, no anti-aliasing), so no grey edge pixels, tints,
// gradients or shadows can appear. Run: node scripts/generate-icons.mjs
//
// The mark is a plain black disc on white: a neutral stand-in. The approved robot mascot with its orbital ring is
// not in the repository (docs/DESIGN.md), so it is not drawn or imitated here. When the owner supplies it, replace
// `mark` with a monochrome raster of it and keep the same sizes, safe zones and tests (src/f7-pwa.test.ts).
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

export const ICONS = [
  // name, size, radius of the disc as a fraction of the size
  { name: 'icon-192.png', size: 192, radius: 0.34 },
  { name: 'icon-512.png', size: 512, radius: 0.34 },
  // Maskable: launchers may crop to any shape that contains the central circle of radius 0.4 x size. The disc
  // stays well inside it (0.27 x size), and the white background is full-bleed so the crop never shows a seam.
  { name: 'icon-maskable-512.png', size: 512, radius: 0.27 },
  // iOS fills transparency with black and rounds the corners itself: full-bleed white, the disc kept clear of them.
  { name: 'apple-touch-icon.png', size: 180, radius: 0.3 },
];

/** True where the pixel at (x, y) is black: its centre lies inside the disc. */
function mark(x, y, size, radius) {
  const c = size / 2;
  const dx = x + 0.5 - c;
  const dy = y + 0.5 - c;
  return dx * dx + dy * dy <= (radius * size) ** 2;
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** An 8-bit RGB PNG (colour type 2: no alpha channel, so every pixel is opaque). */
export function renderIcon({ size, radius }) {
  const raw = Buffer.alloc(size * (1 + size * 3), 0xff);
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) if (mark(x, y, size, radius)) raw.fill(0, row + 1 + x * 3, row + 4 + x * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '../public/icons');
  for (const icon of ICONS) writeFileSync(join(dir, icon.name), renderIcon(icon));
}
