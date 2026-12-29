/**
 * The digit of a navigation counter is in the middle of its circle: "1", "5", "9" and "9+" at a zoom of 100, 125 and 150 %, in
 * Chrome, Firefox and WebKit (the projects of playwright.config.ts). A zoom of the browser is a device pixel ratio, so each
 * zoom is a context with its own.
 *
 * What is measured is the ink: the box around the pixels of the digit in a screenshot, its edges to a part of a pixel (a
 * half-covered column counts as half), against the centre of the pill. The font of the machine is one case; another is a font
 * whose digits sit low in its box, as in Segoe UI and San Francisco — the one a plain `line-height` gets wrong.
 *
 * Pictures (`nav-badge-center.spec.ts-snapshots/`, Linux): after a wanted change, `--update-snapshots`.
 */
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { login, waitForLetter } from './auth.ts';

const ZOOMS = [1, 1.25, 1.5];
/**
 * CSS pixels. Text stands on whole device pixels only, and at 125 and 150 % the pill's own edge may be on a half of one, so
 * there the limit is one device pixel: 0.8 and 0.67. At 100 % a digit 9 pixels tall in a pill of 16 is off by exactly 0.5;
 * 0.02 is for the reading of its soft edges.
 */
const maxOff = (zoom: number) => (zoom === 1 ? 0.5 : 1 / zoom) + 0.02;
const RUN = Math.random().toString(36).slice(2, 7);
const OWNER = `nora.${RUN}@center-${RUN}.test`;
const GUEST = `gil.${RUN}@center-${RUN}-guest.test`;

const FONTS: Record<string, string> = {
  own: '',
  plain: `[data-testid$=-badge] { font-family: 'Liberation Sans', Arial, sans-serif !important }`,
  // the ascent and descent of Segoe UI
  low: `@font-face { font-family: Low; src: local('Liberation Sans Bold'), local('Arial Bold'); font-weight: 600; ascent-override: 107.9%; descent-override: 25.1%; line-gap-override: 0% }
    [data-testid$=-badge] { font-family: Low !important }`,
};

let gil: Page;
let slug = '';
let room = '';
let sent = 0;
const zoomed: Array<{ zoom: number; page: Page }> = [];

async function command<T>(name: string, input: Record<string, unknown>): Promise<T> {
  const r = await gil.request.post(`/v1/commands/${name}`, { headers: { 'x-koles-space': slug }, data: { input } });
  expect(r.ok(), `${name}: ${await r.text()}`).toBe(true);
  return ((await r.json()) as { result: T }).result;
}

const open = async (browser: Browser, email: string) => {
  const page = await (await browser.newContext()).newPage();
  if (email === OWNER) await login(page, email);
  return page;
};

test.beforeAll(async ({ browser }) => {
  const nora = await open(browser, OWNER);
  await nora.getByTestId('space-name-input').fill(`Center ${RUN}`);
  await nora.getByTestId('space-create').click();
  await expect(nora).toHaveURL(/\/m\/tasks$/);
  slug = new URL(nora.url()).pathname.split('/')[1]!;
  await nora.getByTestId('nav-members').click();
  await nora.getByTestId('invite-email').fill(GUEST);
  await nora.getByTestId('invite-send').click();
  const [link] = await waitForLetter(nora.request, GUEST, /http:\/\/localhost:\d+\/invite\/[\w-]+/);
  gil = await open(browser, GUEST);
  await gil.goto(link);
  await gil.getByTestId('invite-sign-in').click();
  await login(gil, GUEST, { goto: false });
  await gil.getByTestId('invite-accept').click();
  await expect(gil).toHaveURL(/\/m\/tasks$/);
  const me = (await (await nora.request.get('/v1/me', { headers: { 'x-koles-space': slug } })).json()) as { account: { id: string } };
  room = (await command<{ discussionId: string }>('messenger.channel.create', { name: `center-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [me.account.id] })).discussionId;
  const storageState = await nora.context().storageState();
  await nora.context().close();
  for (const zoom of ZOOMS) {
    const ctx = await browser.newContext({ storageState, deviceScaleFactor: zoom, viewport: { width: 1000, height: 700 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    await page.goto(`/${slug}/m/tasks`);
    await expect(page.getByTestId('conn')).toHaveText('online');
    zoomed.push({ zoom, page });
  }
});
test.afterAll(async () => {
  await Promise.all([gil, ...zoomed.map((z) => z.page)].map((p) => p?.context().close()));
});

/** How far the middle of the ink is from the middle of the pill, in CSS pixels (right and down are positive). */
async function inkOffset(page: Page, badge: Locator): Promise<{ dx: number; dy: number }> {
  const b = (await badge.boundingBox())!;
  // the whole window: a part of it would be cut at whole device pixels, and move by a part of one
  const png = (await page.screenshot()).toString('base64');
  return page.evaluate(
    async ({ png: data, b: box, color }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const g = canvas.getContext('2d')!;
      g.drawImage(img, 0, 0);
      const px = g.getImageData(0, 0, img.width, img.height).data;
      const k = img.width / innerWidth; // device pixels in a CSS pixel
      const at = (x: number, y: number) => [0, 1, 2].map((i) => px[(Math.floor(y) * img.width + Math.floor(x)) * 4 + i]!);
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the page: it takes nothing from the file
      const far = (p: number[], q: number[]) => p.reduce((sum, v, i) => sum + Math.abs(v - q[i]!), 0);
      const [cx, cy] = [(box.x + box.width / 2) * k, (box.y + box.height / 2) * k];
      const paint = document.createElement('canvas').getContext('2d')!;
      paint.fillStyle = color;
      paint.fillRect(0, 0, 1, 1);
      const fill = [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3);
      const ring = at((box.x - 1.5) * k, cy); // clear of the pill's own edge, which may be mixed
      // the pill as it is drawn: a browser moves its edges to whole device pixels. From the ring inwards, the part that is filled
      const edge = (from: number, dir: 1 | -1, read: (v: number) => number[]) => {
        const start = Math.floor(from - dir * k);
        const n = Math.round(3 * k);
        let filled = 0;
        for (let i = 0; i < n; i++) filled += Math.max(0, 1 - far(read(start + dir * i), fill) / far(ring, fill));
        return dir === 1 ? start + n - filled : start + 1 - n + filled;
      };
      const left = edge(box.x * k, 1, (v) => at(v, cy));
      const right = edge((box.x + box.width) * k, -1, (v) => at(v, cy));
      const top = edge(box.y * k, 1, (v) => at(cx, v));
      const bottom = edge((box.y + box.height) * k, -1, (v) => at(cx, v));
      const span = fill.reduce((s, v) => s + (255 - v), 0);
      const cover = (x: number, y: number) => Math.max(0, Math.min(1, at(x, y).reduce((s, v, i) => s + (v - fill[i]!), 0) / span));
      // the inside of the pill only, by its round shape: its edge is mixed with the ring, which is almost white too
      const r = (bottom - top) / 2;
      const inside = (x: number, y: number) => Math.hypot(x + 0.5 - Math.min(Math.max(x + 0.5, left + r), right - r), y + 0.5 - top - r) <= r - 1.6 * k;
      const cols = new Map<number, number>();
      const rows = new Map<number, number>();
      for (let y = Math.floor(top); y < bottom; y++)
        for (let x = Math.floor(left); x < right; x++) {
          if (!inside(x, y)) continue;
          const a = cover(x, y);
          cols.set(x, Math.max(cols.get(x) ?? 0, a));
          rows.set(y, Math.max(rows.get(y) ?? 0, a));
        }
      // where the ink starts and ends: a column (row) covered by a half starts in its middle
      const [xs, ys] = [cols, rows].map((m) => {
        const inked = [...m].filter(([, a]) => a > 0.12).toSorted((p, q) => p[0] - q[0]); // a round shape: not met in order
        const [first, last] = [inked[0]!, inked.at(-1)!];
        return (first[0] + 1 - first[1] + last[0] + last[1]) / 2;
      }) as [number, number];
      return { dx: (xs - (left + right) / 2) / k, dy: (ys - (top + bottom) / 2) / k };
    },
    { png, b, color: await badge.evaluate((el) => getComputedStyle(el).backgroundColor) },
  );
}

for (const [n, text] of [[1, '1'], [5, '5'], [9, '9'], [12, '9+']] as const) {
  test(`“${text}” is in the middle of its circle`, async ({ browserName }) => {
    for (; sent < n; sent++) await command('core.message.post', { id: crypto.randomUUID(), discussionId: room, body: `Message ${sent + 1}` });
    for (const { zoom, page } of zoomed) {
      const badge = page.getByTestId('nav-messenger-badge');
      await expect(badge).toHaveAttribute('aria-label', `${n} unread`);
      await expect(badge).toHaveText(text);
      for (const [font, css] of Object.entries(FONTS)) {
        // WebKit on Linux does not load a `local()` font
        if (font === 'low' && browserName === 'webkit') continue;
        const style = await page.addStyleTag({ content: css || ' ' });
        await badge.evaluate((el) => document.fonts.load(getComputedStyle(el).font));
        await badge.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const off = await inkOffset(page, badge);
        const where = `${browserName} ${zoom * 100}% ${font} “${text}”: dx ${off.dx.toFixed(2)}, dy ${off.dy.toFixed(2)}`;
        console.log(`[badge center] ${where}`);
        expect.soft(Math.abs(off.dx), where).toBeLessThanOrEqual(maxOff(zoom));
        expect.soft(Math.abs(off.dy), where).toBeLessThanOrEqual(maxOff(zoom));
        if (font === 'plain' && process.platform === 'linux') {
          const b = (await badge.boundingBox())!;
          await expect.soft(page).toHaveScreenshot(`center-${text === '9+' ? '9plus' : text}-${zoom * 100}.png`, { scale: 'device', maxDiffPixels: Math.round(12 * zoom * zoom), clip: { x: Math.floor(b.x) - 3, y: Math.floor(b.y) - 3, width: 28, height: 22 } });
        }
        await style.evaluate((el) => (el as Element).remove());
      }
    }
  });
}
