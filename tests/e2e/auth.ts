/**
 * e2e sign-in through the real flow (ADR 0012 §2, 0016 §8): type the email, take the 6-digit code from the dev
 * mailbox (`GET /v1/dev/mail?to=`, served with KOLES_DEV=1), type the code. No dev tokens, no pickers.
 */
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';

export const EMAIL = { Alex: 'alex@acme.test', Maria: 'maria@acme.test', Bob: 'bob@globex.test' } as const;

interface Letter {
  to: string;
  subject: string;
  text: string;
  at: string;
}

export async function mail(request: APIRequestContext, to: string): Promise<Letter[]> {
  const r = await request.get(`/v1/dev/mail?to=${encodeURIComponent(to)}`);
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { mail: Letter[] }).mail;
}

/** The newest letter to `to` that matches, arriving after `since` (ISO time). */
export async function waitForLetter(request: APIRequestContext, to: string, match: RegExp, since = ''): Promise<RegExpExecArray> {
  let found: RegExpExecArray | null = null;
  await expect
    .poll(
      async () => {
        const l = (await mail(request, to)).find((x) => x.at > since && match.test(x.text));
        found = l ? match.exec(l.text) : null;
        return !!found;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return found!;
}

/** Signs `page` in as `email`. Starts at /login unless the page is already on the code or email step. */
export async function login(page: Page, email: string, opts: { goto?: boolean } = {}) {
  if (opts.goto !== false) await page.goto('/login');
  const since = new Date(Date.now() - 1000).toISOString();
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-continue').click();
  await expect(page.getByTestId('login-code')).toBeVisible();
  const [, code] = await waitForLetter(page.request, email, /code is (\d{6})/, since);
  await page.getByTestId('login-code').fill(code!); // 6 digits submit on their own
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 });
}

/** The sessions of the spec file that runs now. */
let open: { file: string; sessions: BrowserContext[] } = { file: '', sessions: [] };

/**
 * A new browser (own cookies and IndexedDB) signed in as `email`. It lives until its spec file ends: all files share one
 * Chrome, so what the previous file left open is closed here — else live pages pile up through a run and eat gigabytes.
 */
export async function newSession(browser: Browser, email: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const { file } = test.info();
  if (open.file !== file) {
    const left = open.sessions;
    open = { file, sessions: [] };
    await Promise.all(left.map((c) => c.close()));
  }
  const ctx = await browser.newContext();
  open.sessions.push(ctx);
  const page = await ctx.newPage();
  await login(page, email);
  return { ctx, page };
}
