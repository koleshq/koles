/**
 * Sign-in and spaces end to end (ADR 0012, ADR 0016 §8): real email-code sign-in, where you land, the
 * space in the URL, switching, no access, an invite accepted by a second person who then sees the owner live,
 * sign-out wiping the local caches. Fresh addresses only — the seeded Acme/Globex belong to realtime.spec.
 * S1 (I1, at the end): Bob binds globex.test to the seeded Globex in Space settings; fresh @globex.test addresses
 * ask to join / join instantly; the request reaches Bob's inbox; a personal space is "only you" and becomes a team.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { EMAIL, login, newSession, waitForLetter } from './auth.ts';
import { openProject, row } from './tasks-helpers.ts';

const PAT = 'pat.e2e@gmail.com'; // public domain → a personal space at the first sign-in
const QUINN = 'quinn.e2e@gmail.com'; // invited before the first sign-in → no personal space, the invite instead

/** A task in the space's General list (everyone in the space sees it). */
async function addTask(p: Page, title: string) {
  await openProject(p);
  await p.getByTestId('task-input').fill(title);
  await p.getByTestId('task-input').press('Enter');
  await expect(row(p, title)).toBeVisible();
}
async function switchTo(p: Page, slug: string) {
  await p.getByTestId('space-switcher').click();
  await p.getByTestId('space-menu').getByTestId(`space-${slug}`).click();
}
const cacheNames = (p: Page) => p.evaluate(async () => (await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => n.startsWith('koles:')));

let pat: Page, patCtx: BrowserContext;

test.beforeAll(async ({ browser }) => {
  ({ page: pat, ctx: patCtx } = await newSession(browser, PAT));
});
test.afterAll(async () => {
  await patCtx?.close();
});

test('sign-in by email code lands in the personal space, in the URL', async () => {
  await expect(pat).toHaveURL(/\/p\/pat-e2e\/m\/tasks$/);
  await expect(pat.getByTestId('space-name')).toHaveText('Personal');
  await expect(pat.getByTestId('conn')).toHaveText('online');
});

test('a wrong code is refused and the code can be sent again after the timer', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.getByTestId('login-email').fill('wrong.code@corp.test');
  await page.getByTestId('login-continue').click();
  await expect(page.getByTestId('login-resend')).toBeDisabled();
  await expect(page.getByTestId('login-resend')).toContainText(/in \d+s/);
  await page.getByTestId('login-code').fill('000000');
  await expect(page.getByTestId('login-error')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  await ctx.close();
});

test('the magic link in the letter fills the code in and signs in after a click', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const since = new Date(Date.now() - 1000).toISOString();
  await page.goto('/login');
  await page.getByTestId('login-email').fill('link.user@gmail.com');
  await page.getByTestId('login-continue').click();
  await expect(page.getByTestId('login-code')).toBeVisible();
  const [link] = await waitForLetter(page.request, 'link.user@gmail.com', /http:\/\/localhost:\d+\/login#\S+/, since);
  await page.goto(link);
  // a link alone never signs in: it names the account and waits for the person
  await expect(page.getByTestId('login-confirm')).toHaveText('Sign in as link.user@gmail.com');
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.request.get('/v1/me')).status()).toBe(401);
  await page.getByTestId('login-confirm').click();
  await expect(page).toHaveURL(/\/p\/link-user\/m\/tasks$/);
  await ctx.close();
});

test('a work address with no space creates a team space and lands in it', async ({ browser }) => {
  const { page, ctx } = await newSession(browser, 'dana@initech.test');
  await expect(page.getByText('Welcome to Koles')).toBeVisible();
  await page.getByTestId('space-name-input').fill('Initech');
  await page.getByTestId('space-create').click();
  await expect(page).toHaveURL(/\/initech\/m\/tasks$/);
  await expect(page.getByTestId('space-name')).toHaveText('Initech');
  await expect(page.getByTestId('me-name')).toContainText('owner');
  await ctx.close();
});

test('switching the space changes the URL and the data', async () => {
  await pat.getByTestId('space-switcher').click();
  await pat.getByTestId('space-new').click();
  await pat.getByTestId('space-name-input').fill('Pat Studio');
  await pat.getByTestId('space-create').click();
  await expect(pat).toHaveURL(/\/pat-studio\/m\/tasks$/);
  await addTask(pat, 'Studio task');

  await switchTo(pat, 'p-pat-e2e');
  await expect(pat).toHaveURL(/\/p\/pat-e2e\/m\/tasks$/);
  await expect(pat.getByTestId('space-name')).toHaveText('Personal');
  await expect(pat.getByTestId('conn')).toHaveText('online');
  await openProject(pat);
  await expect(row(pat, 'Studio task')).toHaveCount(0);
  await addTask(pat, 'Personal task');

  await switchTo(pat, 'pat-studio');
  await expect(pat).toHaveURL(/\/pat-studio\/m\/tasks$/);
  await openProject(pat);
  await expect(row(pat, 'Studio task')).toBeVisible();
  await expect(row(pat, 'Personal task')).toHaveCount(0);
});

test('a direct link to a space you are not in shows No access — the same for one that does not exist', async () => {
  for (const path of ['/acme/m/tasks', '/no-such-space']) {
    await pat.goto(path);
    await expect(pat.getByTestId('no-access')).toBeVisible();
    await expect(pat.getByText(`${PAT} is not a member`)).toBeVisible();
  }
  await pat.getByTestId('no-access-back').click();
  await expect(pat).toHaveURL(/\/pat-studio\/m\/tasks$/); // the last space on this device
});

test('the owner invites an email → that person signs in, accepts, sees the space and the owner’s changes live', async ({ browser }) => {
  await pat.getByTestId('nav-members').click();
  await pat.getByTestId('invite-email').fill(QUINN);
  await pat.getByTestId('invite-send').click();
  await expect(pat.locator(`[data-testid=pending-row][data-email="${QUINN}"]`)).toBeVisible();
  const [link] = await waitForLetter(pat.request, QUINN, /http:\/\/localhost:\d+\/invite\/[\w-]+/);

  const quinnCtx = await browser.newContext();
  const quinn = await quinnCtx.newPage();
  await quinn.goto(link);
  await expect(quinn.getByText('Join Pat Studio')).toBeVisible();
  await quinn.getByTestId('invite-sign-in').click();
  await expect(quinn.getByTestId('login-email')).toHaveValue(QUINN); // pre-filled from the invite
  await login(quinn, QUINN, { goto: false });
  await expect(quinn).toHaveURL(/\/invite\//); // back to the invite after sign-in
  await quinn.getByTestId('invite-accept').click();
  await expect(quinn).toHaveURL(/\/pat-studio\/m\/tasks$/);
  await expect(quinn.getByTestId('me-name')).toContainText('member');
  await expect(quinn.getByTestId('conn')).toHaveText('online');
  await openProject(quinn);
  await expect(row(quinn, 'Studio task')).toBeVisible(); // the space's data, from before she joined
  await expect(row(quinn, 'Personal task')).toHaveCount(0); // never Pat's personal space

  // Live, both ways, without reloading.
  await expect(pat.locator(`[data-testid=member-row][data-email="${QUINN}"]`)).toBeVisible({ timeout: 5000 });
  await expect(pat.locator(`[data-testid=pending-row][data-email="${QUINN}"]`)).toHaveCount(0);
  await pat.getByTestId('nav-tasks').click();
  await addTask(pat, 'Live from Pat');
  await expect(row(quinn, 'Live from Pat')).toBeVisible({ timeout: 5000 });
  await quinnCtx.close();
});

test('sign-out deletes this account’s local caches and the session', async () => {
  const before = await cacheNames(pat);
  expect(before.length).toBeGreaterThanOrEqual(2); // personal + studio, account × space
  const accountId = before[0]!.split(':')[1]!;
  expect(before.every((n) => n.startsWith(`koles:${accountId}:`))).toBe(true);
  await pat.getByTestId('space-switcher').click();
  await pat.getByTestId('logout').click();
  await expect(pat).toHaveURL(/\/login$/);
  await expect.poll(() => cacheNames(pat)).toEqual([]);
  await pat.goto('/pat-studio/m/tasks');
  await expect(pat).toHaveURL(/\/login$/);
});

/* ---------------------------------------------------------------- several accounts on one device (ADR 0012 §6) */

const accountIds = async (p: Page) => {
  const r = (await (await p.request.get('/v1/accounts')).json()) as { accounts: Array<{ account: { id: string; email: string }; active: boolean }> };
  return Object.fromEntries(r.accounts.map((a) => [a.account.email, { id: a.account.id, active: a.active }]));
};

test.describe('several accounts on one device', () => {
  let dev: Page, devCtx: BrowserContext;
  test.beforeAll(async ({ browser }) => {
    ({ page: dev, ctx: devCtx } = await newSession(browser, EMAIL.Alex));
  });
  test.afterAll(async () => {
    await devCtx?.close();
  });

  test('add Bob next to Alex: the switcher groups both accounts’ spaces; picking a space picks its account; data stays apart', async () => {
    await expect(dev).toHaveURL(/\/acme\/m\/tasks$/);
    await dev.getByTestId('space-switcher').click();
    await dev.getByTestId('account-add').click();
    await expect(dev).toHaveURL(/\/login\?add=1/);
    await expect(dev.getByText('Add an account')).toBeVisible();
    await login(dev, EMAIL.Bob, { goto: false });
    await expect(dev).toHaveURL(/\/globex\/m\/tasks$/); // the new account's space
    await expect(dev.getByTestId('me-name')).toContainText(EMAIL.Bob);

    await dev.getByTestId('space-switcher').click();
    const menu = dev.getByTestId('space-menu');
    await expect(menu.getByTestId('account-group')).toHaveCount(2);
    await expect(menu.locator(`[data-testid=account-group][data-email="${EMAIL.Alex}"]`).getByTestId('space-acme')).toBeVisible();
    await expect(menu.locator(`[data-testid=account-group][data-email="${EMAIL.Bob}"]`).getByTestId('space-globex')).toBeVisible();
    await menu.getByTestId('space-acme').click();
    await expect(dev).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(dev.getByTestId('me-name')).toContainText(EMAIL.Alex);
    await expect(dev.getByTestId('conn')).toHaveText('online');
    await expect.poll(async () => (await accountIds(dev))[EMAIL.Alex]?.active).toBe(true);
    await addTask(dev, 'Only in Acme (device)');

    await switchTo(dev, 'globex');
    await expect(dev).toHaveURL(/\/globex\/m\/tasks$/);
    await expect(dev.getByTestId('me-name')).toContainText(EMAIL.Bob);
    await expect(dev.getByTestId('conn')).toHaveText('online');
    await expect.poll(async () => (await accountIds(dev))[EMAIL.Bob]?.active).toBe(true);
    await openProject(dev);
    await expect(row(dev, 'Only in Acme (device)')).toHaveCount(0);
    await addTask(dev, 'Only in Globex (device)');

    await switchTo(dev, 'acme');
    await openProject(dev);
    await expect(row(dev, 'Only in Acme (device)')).toBeVisible();
    await expect(row(dev, 'Only in Globex (device)')).toHaveCount(0);

    const ids = await accountIds(dev);
    const names = await cacheNames(dev);
    // one space each: its cache, and the texts kept in it
    for (const who of [EMAIL.Alex, EMAIL.Bob]) {
      const own = names.filter((n) => n.startsWith(`koles:${ids[who]!.id}:`));
      expect(own).toHaveLength(2);
      expect(own.filter((n) => n.endsWith(':kept'))).toHaveLength(1);
    }
  });

  test('with Bob as the default, a direct link to Acme opens through Alex — no “No access”', async () => {
    await switchTo(dev, 'globex');
    await expect.poll(async () => (await accountIds(dev))[EMAIL.Bob]?.active).toBe(true);
    await dev.goto('/acme/m/tasks');
    await expect(dev.getByTestId('space-name')).toHaveText('Acme');
    await expect(dev.getByTestId('me-name')).toContainText(EMAIL.Alex);
    await expect(dev.getByTestId('no-access')).toHaveCount(0);
    await openProject(dev);
    await expect(row(dev, 'Only in Acme (device)')).toBeVisible();
  });

  test('“Sign out” of Bob keeps Alex signed in and deletes only Bob’s caches', async () => {
    const ids = await accountIds(dev);
    const bob = ids[EMAIL.Bob]!.id;
    const alex = ids[EMAIL.Alex]!.id;
    await dev.getByTestId('space-switcher').click();
    await dev.getByTestId(`logout-${EMAIL.Bob}`).click();
    await expect.poll(() => cacheNames(dev)).not.toContainEqual(expect.stringMatching(`^koles:${bob}:`));
    expect((await cacheNames(dev)).some((n) => n.startsWith(`koles:${alex}:`))).toBe(true);
    await expect(dev).toHaveURL(/\/acme\/m\/tasks(\/|$)/); // Alex stays where he was in Acme (the General list)
    await expect(dev.getByTestId('conn')).toHaveText('online');
    expect(Object.keys(await accountIds(dev))).toEqual([EMAIL.Alex]);
    await dev.getByTestId('space-switcher').click();
    await expect(dev.getByTestId('space-menu').getByTestId('account-group')).toHaveCount(1);
    await dev.keyboard.press('Escape');
    await dev.goto('/globex/m/tasks');
    await expect(dev.getByTestId('no-access')).toBeVisible();
  });

  test('after 7 days a team space asks for the code again, and after the code it opens', async () => {
    await dev.goto('/acme/m/tasks');
    await expect(dev.getByTestId('conn')).toHaveText('online');
    expect((await (await dev.request.post('/v1/dev/age-session', { data: { days: 8 } })).json()).aged).toEqual([EMAIL.Alex]);
    const since = new Date(Date.now() - 1000).toISOString();
    await dev.reload();
    await expect(dev.getByText('Confirm it’s you')).toBeVisible();
    await expect(dev.getByTestId('login-sent-to')).toHaveText(EMAIL.Alex);
    const [, code] = await waitForLetter(dev.request, EMAIL.Alex, /code is (\d{6})/, since);
    await dev.getByTestId('login-code').fill(code!);
    await expect(dev.getByTestId('space-name')).toHaveText('Acme');
    await expect(dev).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(dev.getByTestId('conn')).toHaveText('online');
  });

  test('a personal space does not ask again', async ({ browser }) => {
    const { page, ctx } = await newSession(browser, 'rae.e2e@gmail.com');
    await expect(page).toHaveURL(/\/p\/rae-e2e\/m\/tasks$/);
    await page.request.post('/v1/dev/age-session', { data: { days: 30 } });
    await page.reload();
    await expect(page.getByTestId('conn')).toHaveText('online');
    await expect(page.getByTestId('login-code')).toHaveCount(0);
    await ctx.close();
  });

  test('No access → “Sign in with another account” adds that account and opens the link; the first stays', async ({ browser }) => {
    const { page, ctx } = await newSession(browser, EMAIL.Alex);
    await page.goto('/globex/m/tasks');
    await expect(page.getByTestId('no-access')).toBeVisible();
    await page.getByTestId('no-access-add').click();
    await login(page, EMAIL.Bob, { goto: false });
    await expect(page).toHaveURL(/\/globex\/m\/tasks$/);
    await expect(page.getByTestId('me-name')).toContainText(EMAIL.Bob);
    await page.getByTestId('space-switcher').click();
    await expect(page.getByTestId('space-menu').getByTestId('space-acme')).toBeVisible(); // Alex's spaces did not disappear
    await expect(page.getByTestId('space-menu').getByTestId('account-group')).toHaveCount(2);
    await ctx.close();
  });

  test('a 6th account cannot be added: the screen says why', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto('/login');
    for (let i = 1; i <= 5; i++) {
      const email = `full${i}.e2e@corp.test`;
      const since = new Date(Date.now() - 1000).toISOString();
      const origin = new URL(page.url()).origin;
      expect((await page.request.post('/api/auth/email-otp/send-verification-otp', { data: { email, type: 'sign-in' }, headers: { origin } })).ok()).toBe(true);
      const [, otp] = await waitForLetter(page.request, email, /code is (\d{6})/, since);
      expect((await page.request.post('/api/auth/sign-in/email-otp', { data: { email, otp }, headers: { origin } })).ok()).toBe(true);
    }
    await page.goto('/login?add=1');
    await expect(page.getByTestId('login-limit')).toContainText('5 accounts');
    await page.getByTestId('login-email').fill('sixth.e2e@corp.test');
    await expect(page.getByTestId('login-continue')).toBeDisabled();
    await ctx.close();
  });
});

test('the browser’s time zone reaches the account at sign-in and again on every start of the shell (ADR 0017 §2)', async ({ browser }) => {
  const TZ = 'tz.e2e@gmail.com'; // public domain → a personal space at the first sign-in
  const ctx = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
  const page = await ctx.newPage();
  const zone = async () => ((await (await page.request.get('/v1/me')).json()) as { account: { timeZone: string | null } }).account.timeZone;
  try {
    await login(page, TZ);
    await expect(page).toHaveURL(/\/p\/tz-e2e\/m\/tasks$/);
    await expect.poll(zone).toBe('Asia/Tokyo');
    // Changed elsewhere (another device, another zone): the next start of the shell in this browser puts its own back.
    const put = await page.request.put('/v1/me/time-zone', { data: { timeZone: 'Europe/Paris' } });
    expect(await put.json()).toEqual({ timeZone: 'Europe/Paris' });
    expect(await zone()).toBe('Europe/Paris');
    await page.reload();
    await expect(page.getByTestId('conn')).toHaveText('online');
    await expect.poll(zone).toBe('Asia/Tokyo');
    expect((await page.request.put('/v1/me/time-zone', { data: { timeZone: '+09:00' } })).status()).toBe(400);
  } finally {
    await ctx.close();
  }
});

/* ---------------------------------------------------------------- S1: domains, join requests, Space settings (ADR 0012 §3–4, I1) */

async function openSettings(p: Page) {
  await p.getByTestId('profile-button').click();
  await p.getByTestId('menu-space-settings').click();
  await expect(p.getByTestId('space-settings')).toBeVisible();
}
const request = (p: Page, email: string) => p.locator(`[data-testid=join-request][data-request="${email}"]`);
/** A fresh @globex.test address: signs in and lands on "your colleagues are already on Koles". */
async function newcomer(browser: Browser, email: string) {
  const s = await newSession(browser, email);
  await expect(s.page.getByText('Your colleagues are already on Koles')).toBeVisible();
  return s;
}

test.describe('join by mail domain and Space settings', () => {
  const JO = 'jo.e2e@globex.test'; // asks to join → Bob approves
  const KAI = 'kai.e2e@globex.test'; // asks → Bob declines, then undoes, then approves
  const LEE = 'lee.e2e@globex.test'; // joins instantly once the policy says so
  let bob: Page, bobCtx: BrowserContext;

  test.beforeAll(async ({ browser }) => {
    ({ page: bob, ctx: bobCtx } = await newSession(browser, EMAIL.Bob));
  });
  test.afterAll(async () => {
    await bobCtx?.close();
  });

  test('Bob binds globex.test in Space settings; a public domain and one he has no address on are refused with the reason', async () => {
    await expect(bob).toHaveURL(/\/globex\/m\/tasks$/);
    await openSettings(bob);
    await expect(bob.getByTestId('space-kind')).toHaveText('Team');
    await expect(bob.getByTestId('settings-members').locator(`[data-testid=member-row][data-email="${EMAIL.Bob}"]`)).toBeVisible();
    const field = bob.getByTestId('domain-input');
    await field.fill('gmail.com');
    await bob.getByTestId('domain-add').click();
    await expect(bob.getByTestId('domain-error')).toContainText('gmail.com is a public mail provider');
    await field.fill('acme.test');
    await bob.getByTestId('domain-add').click();
    await expect(bob.getByTestId('domain-error')).toContainText(`you are ${EMAIL.Bob}`);
    await field.fill('globex.test');
    await bob.getByTestId('domain-add').click();
    await expect(bob.locator('[data-testid=domain-row][data-domain="globex.test"]')).toBeVisible();
    await expect(bob.getByTestId('policy-globex.test')).toHaveValue('request'); // the default: ask to join
    await expect(bob.getByTestId('domain-error')).toHaveCount(0);
    // Space settings also opens from the switcher.
    await bob.getByTestId('space-switcher').click();
    await expect(bob.getByTestId('space-settings-open')).toBeVisible();
    await bob.keyboard.press('Escape');
  });

  test('Jo asks to join → Bob gets it in the inbox (live) → approves in Space settings → Jo is in, told in her inbox and by letter', async ({ browser }) => {
    const { page: jo, ctx } = await newcomer(browser, JO);
    await expect(jo.locator('[data-space-card=globex]')).toContainText('an admin approves requests');
    await jo.getByTestId('join-globex').click();
    await expect(jo.getByTestId('request-state-globex')).toContainText('Request sent');
    await expect(jo.getByTestId('route-waiting')).toBeVisible();

    await bob.getByTestId('nav-inbox').click();
    const item = bob.locator('[data-testid=inbox-section][data-section=requests] [data-testid=inbox-row]').filter({ hasText: JO });
    await expect(item).toBeVisible({ timeout: 5000 });
    await expect(item.getByTestId('inbox-row-title')).toContainText('asks to join');
    await expect(item.getByTestId('inbox-row-author')).toHaveText('jo.e2e'); // the asker's name, though not a member yet
    await item.click(); // opens Space settings
    await expect(bob.getByTestId('space-settings')).toBeVisible();
    await expect(bob.getByTestId('join-requests-badge')).toHaveText('1');
    await request(bob, JO).getByTestId('approve-request').click();
    await expect(bob.getByTestId('undo-toast')).toContainText('jo.e2e can now open Globex');
    await expect(request(bob, JO)).toHaveCount(0);
    await expect(bob.locator(`[data-testid=member-row][data-email="${JO}"]`)).toBeVisible({ timeout: 5000 });
    await bob.getByTestId('nav-inbox').click();
    await expect(bob.locator('[data-testid=inbox-row]').filter({ hasText: JO })).toHaveCount(0); // decided: the item left

    await expect(jo.getByTestId('route-approved-globex')).toBeVisible({ timeout: 10_000 }); // the landing checks again by itself
    await jo.getByTestId('open-globex').click();
    await expect(jo).toHaveURL(/\/globex\/m\/tasks$/);
    await expect(jo.getByTestId('me-name')).toContainText('member');
    await jo.getByTestId('nav-inbox').click();
    await expect(jo.locator('[data-testid=inbox-row][data-kind="core.join_approved"]')).toContainText('approved your request');
    await waitForLetter(jo.request, JO, /approved your request to join “Globex”/);
    await ctx.close();
  });

  test('asking twice adds nothing; a decline is undone from its toast; then approved', async ({ browser }) => {
    const { page: kai, ctx } = await newcomer(browser, KAI);
    await kai.getByTestId('join-globex').click();
    await expect(kai.getByTestId('request-state-globex')).toContainText('Request sent');
    await kai.reload();
    await expect(kai.getByTestId('request-state-globex')).toContainText('Request sent'); // no button to ask again
    await expect((await kai.request.post('/v1/join', { data: { spaceId: await globexId(kai) } })).json()).resolves.toMatchObject({ result: { status: 'pending' } });

    await openSettings(bob);
    await expect(request(bob, KAI)).toHaveCount(1);
    await request(bob, KAI).getByTestId('decline-request').click();
    await expect(bob.getByTestId('undo-toast')).toContainText(`Declined ${KAI}`);
    await expect(request(bob, KAI)).toHaveCount(0);
    await expect(kai.getByTestId('request-state-globex')).toContainText('Declined', { timeout: 10_000 });
    await bob.getByTestId('undo-toast-undo').click();
    await expect(request(bob, KAI)).toHaveCount(1, { timeout: 5000 });
    await request(bob, KAI).getByTestId('approve-request').click();
    await expect(bob.locator(`[data-testid=member-row][data-email="${KAI}"]`)).toBeVisible({ timeout: 5000 });
    await ctx.close();
  });

  test('policy “Join instantly”: a colleague joins at once', async ({ browser }) => {
    await openSettings(bob);
    await bob.getByTestId('policy-globex.test').selectOption('auto');
    await expect(bob.getByTestId('settings-toast')).toContainText('Join instantly');
    const { page: lee, ctx } = await newcomer(browser, LEE);
    await expect(lee.locator('[data-space-card=globex]')).toContainText('anyone @globex.test can join');
    await lee.getByTestId('join-globex').click();
    await expect(lee).toHaveURL(/\/globex\/m\/tasks$/);
    await expect(lee.getByTestId('me-name')).toContainText('member');
    await ctx.close();
    await bob.getByTestId('policy-globex.test').selectOption('request');
    await expect(bob.getByTestId('policy-globex.test')).toHaveValue('request');
  });

  test('a personal space is “only you” — no members, domains or requests — and “Make it a team…” turns it into a team (one way)', async ({ browser }) => {
    const { page: solo, ctx } = await newSession(browser, 'solo.e2e@gmail.com');
    await expect(solo).toHaveURL(/\/p\/solo-e2e\/m\/tasks$/);
    await solo.getByTestId('space-switcher').click();
    await expect(solo.getByTestId('space-only-you')).toBeVisible();
    await solo.getByTestId('space-settings-open').click();
    await expect(solo.getByTestId('space-kind')).toHaveText('Personal · only you');
    await expect(solo.getByTestId('only-you')).toContainText('exactly one member — you');
    for (const id of ['settings-members', 'settings-domains', 'join-requests', 'invite-email']) await expect(solo.getByTestId(id)).toHaveCount(0);

    await solo.getByTestId('make-team').click();
    await solo.getByTestId('make-team-name').fill('Solo Studio');
    await solo.getByTestId('make-team-confirm').click();
    await expect(solo).toHaveURL(/\/solo-studio\/settings$/);
    await expect(solo.getByTestId('space-kind')).toHaveText('Team');
    await expect(solo.getByTestId('settings-notice')).toContainText('Solo Studio is now a team space');
    await expect(solo.getByTestId('invite-email')).toBeVisible();
    await expect(solo.getByTestId('settings-domains')).toBeVisible();
    await expect(solo.getByTestId('space-name')).toHaveText('Solo Studio');
    await ctx.close();
  });
});

/** The id of the seeded Globex, as the landing of a @globex.test address lists it. */
async function globexId(p: Page): Promise<string> {
  const me = (await (await p.request.get('/v1/me')).json()) as { domainSpaces: Array<{ id: string; slug: string }> };
  return me.domainSpaces.find((s) => s.slug === 'globex')!.id;
}
