/**
 * Every copy of the logo in the repository, from its one source, `docs/brand/koles-logo-light.svg` (D44). Chrome (the one
 * Playwright drives) turns the drawing into PNG. Run after changing the source:
 *
 *   pnpm tsx scripts/gen-icons.ts
 *
 * Two shapes of the dark logo are used:
 * - rounded: `docs/brand/koles-logo-dark.svg` itself, transparent outside the plate (favicons, `purpose: any`);
 * - full bleed: the same plate without its corners, opaque (`purpose: maskable`, apple-touch: the system cuts the shape
 *   itself). The whole K is inside the 40 % safe circle of a maskable icon.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Replaces what must be there: a source that changed its colours or its canvas stops the script, not the logo. */
const swap = (svg: string, from: string | RegExp, to: string): string => {
  const next = svg.replace(from, to);
  if (next === svg) throw new Error(`the logo's source has no ${String(from)}: correct scripts/gen-icons.ts with it`);
  return next;
};

const light = readFileSync(join(ROOT, 'docs/brand/koles-logo-light.svg'), 'utf8');
let rounded = swap(light, /<defs>.*<\/defs>/, '<rect x="-96" y="-96" width="512" height="512" rx="118" fill="#121317"/>');
rounded = swap(rounded, 'viewBox="0 0 320 320"', 'viewBox="-96 -96 512 512"');
rounded = swap(rounded, 'url(#fold)', '#E2A066');
rounded = swap(rounded, /#18181B/g, '#F5F7FA');
const fullBleed = swap(rounded, ' rx="118"', '');

const vectors: Array<[string, string]> = [
  ['docs/brand/koles-logo-dark.svg', rounded],
  ['apps/web/public/icons/icon.svg', rounded],
  ['apps/web/public/icons/maskable.svg', fullBleed],
  ['site/assets/icon.svg', rounded],
  ['site/assets/koles-logo.svg', rounded],
  ['deploy/dokploy/koles.svg', rounded],
];
for (const [path, svg] of vectors) writeFileSync(join(ROOT, path), svg);

const rasters: Array<[string, string, number]> = [
  ['apps/web/public/icons/icon-32.png', rounded, 32],
  ['apps/web/public/icons/icon-192.png', rounded, 192],
  ['apps/web/public/icons/icon-512.png', rounded, 512],
  ['apps/web/public/icons/maskable-512.png', fullBleed, 512],
  ['apps/web/public/icons/apple-touch-icon.png', fullBleed, 180],
  ['site/assets/koles-logo-32.png', rounded, 32],
  ['site/assets/koles-logo-64.png', rounded, 64],
  ['site/assets/koles-logo-128.png', rounded, 128],
  ['site/assets/koles-logo-180.png', fullBleed, 180], // the site's apple-touch-icon
  ['site/assets/koles-logo-512.png', rounded, 512],
];
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage();
for (const [path, svg, size] of rasters) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  await page.screenshot({ path: join(ROOT, path), omitBackground: true });
}
await browser.close();
console.log(`${vectors.length} SVG and ${rasters.length} PNG files written`);
