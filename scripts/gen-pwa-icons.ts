/**
 * The app's icons (MB1, D44) from the one approved drawing of the logo, `apps/web/public/icons/icon.svg` (graphite plate,
 * copper fold). Chrome (the one Playwright drives) turns it into PNG. Run after changing the drawing:
 *
 *   pnpm tsx scripts/gen-pwa-icons.ts
 *
 * Writes next to it: icon-32.png, icon-192.png, icon-512.png (rounded — `purpose: any`), maskable.svg, maskable-512.png
 * (full bleed: the plate without its corners and rim; the K is inside the 40 % safe circle — `purpose: maskable`),
 * apple-touch-icon.png (180, full bleed: iOS rounds it itself).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../apps/web/public/icons');
const icon = readFileSync(join(OUT, 'icon.svg'), 'utf8');
const maskable = icon.replace(/(<rect width="512" height="512") rx="\d+"/, '$1').replace(/\n\s*<rect x="4"[^>]*\/>/, '');
if (/rx=/.test(maskable)) throw new Error('icon.svg: the plate or its rim is not where this script looks for it');
writeFileSync(join(OUT, 'maskable.svg'), maskable);

const files: Array<[string, string, number]> = [
  ['icon-32.png', icon, 32],
  ['icon-192.png', icon, 192],
  ['icon-512.png', icon, 512],
  ['maskable-512.png', maskable, 512],
  ['apple-touch-icon.png', maskable, 180],
];
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage();
for (const [name, svg, size] of files) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  await page.screenshot({ path: join(OUT, name), omitBackground: true });
}
await browser.close();
console.log(`${files.length + 1} icons → ${OUT}`);
