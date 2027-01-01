/**
 * Realtime without reload, as the owner asked (2026-09-27): two people in two browser contexts.
 * Every assertion about the other person is made WITHOUT reloading their page (guarded by a window marker).
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { openProject, openScreen, pick, rename, row } from './tasks-helpers.ts';

/** Real sign-in (email code from the dev mailbox); each person lands in their only space. */
async function signIn(browser: Browser, name: keyof typeof EMAIL): Promise<{ ctx: BrowserContext; page: Page }> {
  const { ctx, page } = await newSession(browser, EMAIL[name]);
  await expect(page).toHaveURL(new RegExp(`/${name === 'Bob' ? 'globex' : 'acme'}/m/tasks$`));
  await expect(page.getByTestId('conn')).toHaveText('online');
  await page.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  await openProject(page); // the space's shared list (General); private tasks live in My tasks
  return { ctx, page };
}
const noReload = async (p: Page) => expect(await p.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);

/** A task in General (everyone sees it) or, private, in My tasks (no project: only its creator and assignee). */
async function addTask(p: Page, title: string, priv = false) {
  if (priv) await openScreen(p, 'mine');
  else await openProject(p);
  await p.getByTestId('task-input').fill(title);
  await p.getByTestId('task-input').press('Enter');
}

let alex: Page, maria: Page, mariaCtx: BrowserContext;

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await signIn(browser, 'Alex'));
  ({ page: maria, ctx: mariaCtx } = await signIn(browser, 'Maria'));
});

test('a task created by Alex appears for Maria live; Alex sees it optimistically in < 50 ms', async () => {
  await addTask(alex, 'Plan the offsite');
  await expect(row(alex, 'Plan the offsite')).toBeVisible();
  await expect.poll(async () => Number(await alex.getByTestId('optimistic-ms').textContent())).toBeLessThan(50);
  await expect(row(maria, 'Plan the offsite')).toBeVisible({ timeout: 3000 });
  await noReload(maria);
});

test('renames and status changes stream to the other person', async () => {
  // Its own closed task in General: “Show completed” is drawn only while the list holds a closed task, and the task below
  // is reopened at the end — the last clicks used to rely on a closed task left by earlier spec files.
  const closed = `Offsite shortlist ${Math.random().toString(36).slice(2, 7)}`;
  await addTask(alex, closed);
  await expect(row(alex, closed)).toBeVisible();
  await pick(alex, closed, 's', 'Done');
  await expect(row(alex, closed)).toHaveCount(0, { timeout: 3000 });
  await expect(maria.getByTestId('toggle-completed')).toBeVisible({ timeout: 3000 });

  await rename(alex, 'Plan the offsite', 'Plan the offsite in May');
  await expect(row(maria, 'Plan the offsite in May')).toBeVisible({ timeout: 3000 });
  // General has the simple workflow (To do / Done / Cancelled): S opens the status picker on the cursor row
  const title = 'Plan the offsite in May';
  await pick(maria, title, 's', 'Cancelled');
  // a cancelled task leaves the open list; “Show completed” brings it back with its status
  await expect(row(alex, title)).toHaveCount(0, { timeout: 3000 });
  await alex.getByTestId('toggle-completed').click();
  await expect(row(alex, title)).toHaveAttribute('data-status', 'Cancelled');
  await maria.getByTestId('toggle-completed').click();
  await pick(maria, title, 's', 'To do');
  await expect(row(alex, title)).toHaveAttribute('data-status', 'To do', { timeout: 3000 });
  await alex.getByTestId('toggle-completed').click(); // hide completed again
  await maria.getByTestId('toggle-completed').click();
  for (const p of [alex, maria]) await expect(p.getByTestId('toggle-completed')).toHaveText(/^Show completed/);
  await expect(row(alex, closed)).toHaveCount(0);
  await noReload(alex);
});

test('a private task never reaches Maria; publishing streams it in, unpublishing streams it out', async () => {
  await addTask(alex, 'Alex salary review', true); // My tasks: no project, assigned to Alex
  await expect(row(alex, 'Alex salary review')).toBeVisible();
  await maria.waitForTimeout(1500);
  await expect(row(maria, 'Alex salary review')).toHaveCount(0);
  await pick(alex, 'Alex salary review', 'm', 'General'); // publish: move to General
  await expect(row(maria, 'Alex salary review')).toBeVisible({ timeout: 3000 });
  await expect(row(alex, 'Alex salary review')).toHaveAttribute('data-key', /^GEN-/); // still in Alex's My tasks
  await pick(alex, 'Alex salary review', 'm', 'No project'); // private again
  await expect(row(maria, 'Alex salary review')).toHaveCount(0, { timeout: 3000 });
  await noReload(maria);
});

test('Maria completes a task → Alex sees it done live', async () => {
  await maria.getByTestId('nav-tasks').click();
  await openProject(maria);
  await row(maria, 'Plan the offsite in May').getByTestId('row-status').click(); // a checkbox in the simple workflow
  await alex.getByTestId('nav-tasks').click();
  await openProject(alex);
  await alex.getByTestId('toggle-completed').click();
  await expect(row(alex, 'Plan the offsite in May')).toHaveAttribute('data-category', 'done');
  await alex.getByTestId('toggle-completed').click();
  await noReload(alex);
});

test('offline: Maria keeps working, then catches up by cursor and her queued write goes out', async () => {
  await alex.getByTestId('nav-tasks').click();
  await maria.getByTestId('nav-tasks').click();
  await openProject(alex);
  await openProject(maria);
  await mariaCtx.setOffline(true);
  await maria.evaluate(() => window.__koles?.drop());
  await expect(maria.getByTestId('conn')).not.toHaveText('online');
  await addTask(alex, 'Book the venue');
  await addTask(maria, 'Draft the invite');
  await expect(row(maria, 'Draft the invite')).toBeVisible(); // optimistic while offline
  await expect(maria.getByTestId('pending')).toHaveText('1');
  await expect(row(maria, 'Book the venue')).toHaveCount(0);
  await mariaCtx.setOffline(false);
  await expect(maria.getByTestId('conn')).toHaveText('online', { timeout: 15_000 });
  await expect(row(maria, 'Book the venue')).toBeVisible({ timeout: 5000 }); // replayed from her cursor
  await expect(row(alex, 'Draft the invite')).toBeVisible({ timeout: 5000 }); // her queued command was sent
  await expect(maria.getByTestId('pending')).toHaveText('0');
  await noReload(maria);
});

test('a title the server rejects is rolled back in the UI, but not lost: it can be corrected and saved', async () => {
  const long = `Book the venue ${'x'.repeat(501)}`; // server limit is 500
  await rename(alex, 'Book the venue', long);
  await expect(alex.getByTestId('undo-toast')).toContainText('Your text is kept', { timeout: 3000 });
  await expect(row(alex, 'Book the venue').getByTestId('row-title')).toHaveText('Book the venue');
  await expect(row(maria, long)).toHaveCount(0);
  await row(alex, 'Book the venue').getByTestId('row-title').dblclick();
  const input = alex.getByTestId('row-rename');
  await expect(input).toHaveValue(long);
  await input.fill('Book the venue today');
  await input.press('Enter');
  await expect(row(maria, 'Book the venue today')).toBeVisible({ timeout: 3000 });
  await expect(row(alex, 'Book the venue today')).toBeVisible();
});

test('AI creates a task through the same command path (plan → Apply); the result arrives like any change', async () => {
  await alex.getByTestId('ai-input').fill('task Call the caterer');
  await alex.getByTestId('ai-input').press('Enter');
  await expect(alex.getByTestId('ai-step')).toHaveText(['Create task “Call the caterer”'], { timeout: 5000 });
  await alex.getByTestId('ai-apply').click();
  await openScreen(alex, 'mine'); // AI-created task without a project is private to Alex: My tasks
  await expect(row(alex, 'Call the caterer')).toBeVisible({ timeout: 3000 });
  await expect(row(maria, 'Call the caterer')).toHaveCount(0);
});

test('the owner turns Messages off → it disappears for Maria live; on again → back with its data', async () => {
  await alex.getByTestId('toggle-messenger').uncheck();
  await expect(maria.getByTestId('nav-messenger')).toHaveCount(0, { timeout: 5000 });
  await alex.getByTestId('toggle-messenger').check();
  await expect(maria.getByTestId('nav-messenger')).toBeVisible({ timeout: 5000 });
  await maria.getByTestId('nav-messenger').click();
  await expect(maria.getByRole('navigation', { name: 'Messages' })).toContainText('general');
  await noReload(maria);
});

test('a slow resync of the first switch does not flip the second one back', async () => {
  // Every module switch makes each tab re-read the space (GET /v1/me → bootstrap). Here Alex's re-read after “off” is held
  // and answered right when his “on” click goes out — the order the flake met by chance. The box used to fall back to
  // unchecked ~20 ms after the click (Playwright: “Clicking the checkbox did not change its state”).
  let clicked!: () => void;
  const click = new Promise<void>((r) => (clicked = r));
  let hold = true;
  await alex.route('**/v1/sync/bootstrap', async (route) => {
    if (!hold) return route.continue();
    const answer = await route.fetch();
    await click;
    await route.fulfill({ response: answer });
  });
  const onClick = (r: import('@playwright/test').Request) => r.method() === 'PUT' && r.url().endsWith('/v1/modules/messenger') && r.postData()?.includes('true') && clicked();
  alex.on('request', onClick);
  await alex.getByTestId('toggle-messenger').uncheck();
  await expect(maria.getByTestId('nav-messenger')).toHaveCount(0, { timeout: 5000 });
  // every state the box shows, frame by frame, for 2 s after the click
  await alex.evaluate(() => {
    const w = window as unknown as { __box: string[] };
    w.__box = [];
    const t0 = performance.now();
    const tick = () => {
      const v = String(document.querySelector<HTMLInputElement>('[data-testid=toggle-messenger]')?.checked);
      if (w.__box.at(-1) !== v) w.__box.push(v);
      if (performance.now() - t0 < 2000) requestAnimationFrame(tick);
    };
    tick();
  });
  await alex.getByTestId('toggle-messenger').check();
  await expect(maria.getByTestId('nav-messenger')).toBeVisible({ timeout: 5000 });
  await expect.poll(() => alex.evaluate(() => (window as unknown as { __box: string[] }).__box), { timeout: 5000 }).toEqual(['false', 'true']);
  await alex.waitForTimeout(2100);
  expect(await alex.evaluate(() => (window as unknown as { __box: string[] }).__box)).toEqual(['false', 'true']);
  await expect(alex.getByTestId('toggle-messenger')).toBeChecked();
  await expect(alex.getByTestId('nav-messenger')).toBeVisible({ timeout: 5000 });
  hold = false;
  alex.off('request', onClick);
  await alex.unroute('**/v1/sync/bootstrap');
  await noReload(alex);
});

test('another space sees none of it', async ({ browser }) => {
  const { page: bob } = await signIn(browser, 'Bob');
  await expect(bob.getByTestId('space-name')).toHaveText('Globex');
  await bob.waitForTimeout(500);
  await expect(bob.locator('[data-testid=task-row]')).toHaveCount(0);
  await addTask(alex, 'Acme only');
  await bob.waitForTimeout(1000);
  await expect(row(bob, 'Acme only')).toHaveCount(0);
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria]) await p?.context().close();
});
