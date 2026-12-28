/**
 * The PWA's icons (MB1, D44): a white wheel («колесо») on the product's accent, drawn from one geometry into SVG and PNG —
 * no image tools, PNG written by hand (zlib from Node). Run after changing the look:
 *
 *   pnpm tsx scripts/gen-pwa-icons.ts
 *
 * Writes `apps/web/public/icons/`: icon.svg, icon-192.png, icon-512.png (rounded — `purpose: any`), maskable.svg,
 * maskable-512.png (full bleed, the wheel inside the 40 % safe circle — `purpose: maskable`), apple-touch-icon.png (180,
 * full bleed: iOS rounds it itself).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../apps/web/public/icons');
const ACCENT = [0x4f, 0x46, 0xe5] as const; // --accent (tokens.css, light)
const WHITE = [0xff, 0xff, 0xff] as const;

/* the wheel, in units of the icon's side, centred at 0 */
const RING_R = 0.34; // outer edge of the rim
const RING_T = 0.075; // rim thickness
const HUB_R = 0.085;
const SPOKE_W = 0.05;
const CORNER = 0.22; // the rounded square of `purpose: any`
const SPOKES = [0, 60, 120].map((d) => (d * Math.PI) / 180); // three lines through the hub — six spokes

function inWheel(u: number, v: number): boolean {
  const r = Math.hypot(u, v);
  if (r <= RING_R && r >= RING_R - RING_T) return true;
  if (r <= HUB_R) return true;
  if (r > RING_R - RING_T / 2) return false;
  return SPOKES.some((a) => Math.abs(u * Math.sin(a) - v * Math.cos(a)) <= SPOKE_W / 2);
}

function inTile(u: number, v: number, rounded: boolean): boolean {
  if (!rounded) return Math.abs(u) <= 0.5 && Math.abs(v) <= 0.5;
  const dx = Math.max(Math.abs(u) - (0.5 - CORNER), 0);
  const dy = Math.max(Math.abs(v) - (0.5 - CORNER), 0);
  return Math.hypot(dx, dy) <= CORNER;
}

/** RGBA pixels, 4×4 supersampled. */
function raster(size: number, rounded: boolean): Buffer {
  const px = Buffer.alloc(size * size * 4);
  const S = 4;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let tile = 0;
      let wheel = 0;
      for (let sy = 0; sy < S; sy++)
        for (let sx = 0; sx < S; sx++) {
          const u = (x + (sx + 0.5) / S) / size - 0.5;
          const v = (y + (sy + 0.5) / S) / size - 0.5;
          if (!inTile(u, v, rounded)) continue;
          tile++;
          if (inWheel(u, v)) wheel++;
        }
      const a = tile / (S * S);
      const w = tile ? wheel / tile : 0;
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(ACCENT[c]! * (1 - w) + WHITE[c]! * w);
      px[i + 3] = Math.round(a * 255);
    }
  return px;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

function png(size: number, rgba: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); // filter 0 per row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function svg(rounded: boolean): string {
  const n = 512;
  const hex = `#${ACCENT.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  const f = (x: number) => +(x * n).toFixed(2);
  const spoke = RING_R - RING_T / 2;
  const lines = SPOKES.map((a) => `<line x1="${f(-Math.cos(a) * spoke) + n / 2}" y1="${f(-Math.sin(a) * spoke) + n / 2}" x2="${f(Math.cos(a) * spoke) + n / 2}" y2="${f(Math.sin(a) * spoke) + n / 2}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}"><rect width="${n}" height="${n}"${rounded ? ` rx="${f(CORNER)}"` : ''} fill="${hex}"/><g stroke="#fff" fill="none"><circle cx="${n / 2}" cy="${n / 2}" r="${f(RING_R - RING_T / 2)}" stroke-width="${f(RING_T)}"/><g stroke-width="${f(SPOKE_W)}">${lines}</g></g><circle cx="${n / 2}" cy="${n / 2}" r="${f(HUB_R)}" fill="#fff"/></svg>\n`;
}

mkdirSync(OUT, { recursive: true });
const files: Array<[string, Buffer | string]> = [
  ['icon.svg', svg(true)],
  ['maskable.svg', svg(false)],
  ['icon-192.png', png(192, raster(192, true))],
  ['icon-512.png', png(512, raster(512, true))],
  ['maskable-512.png', png(512, raster(512, false))],
  ['apple-touch-icon.png', png(180, raster(180, false))],
];
for (const [name, data] of files) writeFileSync(join(OUT, name), data);
console.log(`${files.length} icons → ${OUT}`);
