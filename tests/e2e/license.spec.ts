/**
 * The license in the app (ADR 0025). Community first: no section, no strip. Then a build with a paid module — a stand-in of
 * tests/pro/server.ts on ports of its own: the administrator of the server enters a key, replaces and removes it, sees the
 * grace; another owner sees the state and no form, a member sees nothing.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, login, newSession } from './auth.ts';

const root = path.resolve(import.meta.dirname, '../..');
const stack = Number(process.env.KOLES_E2E_STACK ?? 0);
const API = 4120 + stack;
const WEB = 5320 + stack;
const web = `http://localhost:${WEB}`;
const shots = process.env.KOLES_E2E_SHOTS;

let dir: string;
let running: ChildProcess[] = [];
let keys: Record<'org' | 'active' | 'ending' | 'grace' | 'expired', string>;

const up = (url: string) => expect.poll(() => fetch(url).then((r) => r.ok, () => false), { timeout: 45_000 }).toBe(true);
const start = (cmd: string, args: string[], env: Record<string, string>, cwd = root) => running.push(spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit', detached: true }));

test('Community: settings say nothing about a license', async ({ page }) => {
  await login(page, EMAIL.Alex);
  await page.goto('/acme/settings');
  await expect(page.getByTestId('settings-domains')).toBeVisible();
  await expect(page.getByTestId('settings-license')).toHaveCount(0);
  await expect(page.getByTestId('license-banner')).toHaveCount(0);
});

const enter = async (page: Page, key: string) => {
  if (await page.getByTestId('license-replace').isVisible()) await page.getByTestId('license-replace').click();
  await page.getByTestId('license-key').fill(key);
  await page.getByTestId('license-save').click();
};

test.describe('a Pro build', () => {
  test.use({ baseURL: web });

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-license-'));
    const db = `koles_e2e_license_${stack}`;
    execFileSync('psql', ['-h', 'localhost', '-p', process.env.KOLES_PG_PORT ?? '54329', '-U', 'postgres', '-q', '-c', `drop database if exists ${db} with (force)`, '-c', `create database ${db}`, 'postgres']);
    const out = path.join(dir, 'keys.json');
    start(process.execPath, ['tests/pro/server.ts'], { KOLES_DB_NAME: db, KOLES_DEV: '1', KOLES_SEED: '1', KOLES_ANTHROPIC_API_KEY: '', KOLES_ADMIN_EMAIL: EMAIL.Alex, KOLES_PUBLIC_URL: web, PORT: String(API), KOLES_TEST_KEYS_OUT: out });
    start(process.execPath, ['node_modules/vite/bin/vite.js', '--bypass-lock'], { KOLES_API: `http://localhost:${API}`, PORT: String(WEB), KOLES_VITE_CACHE: `node_modules/.vite-license-${WEB}` }, path.join(root, 'apps/web'));
    await up(`http://localhost:${API}/v1/health`);
    await up(web);
    keys = JSON.parse(fs.readFileSync(out, 'utf8')) as typeof keys;
  });
  test.afterAll(() => {
    for (const p of running) if (p.pid) process.kill(-p.pid, 'SIGTERM');
    running = [];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the administrator enters, replaces and removes a key; others see only what is theirs', async ({ page, browser }) => {
    await login(page, EMAIL.Alex);
    await page.goto('/acme/settings');
    const section = page.getByTestId('settings-license');
    await expect(section.getByTestId('license-status')).toHaveText('No license. Chat and tasks work without one.');
    if (shots) await section.screenshot({ path: path.join(shots, 'license-none.png') });

    await enter(page, 'rubbish');
    await expect(page.getByTestId('license-error')).toContainText('not a complete license key');
    await enter(page, `${keys.active.slice(0, -20)}${'A'.repeat(20)}`);
    await expect(page.getByTestId('license-error')).toContainText(/not signed by Koles|not a complete/);
    await enter(page, keys.expired);
    await expect(page.getByTestId('license-error')).toContainText('expired');

    await enter(page, keys.active);
    await expect(page.getByTestId('license-state')).toHaveText('Active');
    await expect(page.getByTestId('license-org')).toHaveText(`${keys.org} · Pro`);
    await expect(page.getByTestId('license-facts')).toContainText('days left');
    await expect(page.getByTestId('license-facts')).toContainText('3 of 50');
    await expect(page.getByTestId('license-missing')).toHaveText('other: Included in your license, but not in this build.');
    await expect(page.getByTestId('license-banner')).toHaveCount(0);
    expect(await page.content()).not.toContain(keys.active.slice(-40));
    if (shots) await section.screenshot({ path: path.join(shots, 'license-active.png') });

    // owner of another space, and a member of this one
    const bob = await newSession(browser, EMAIL.Bob);
    await bob.page.goto('/globex/settings');
    await expect(bob.page.getByTestId('license-state')).toHaveText('Active');
    await expect(bob.page.getByTestId('license-manage')).toHaveText('The administrator of the server manages the license.');
    await expect(bob.page.getByTestId('license-replace')).toHaveCount(0);
    await bob.ctx.close();
    const maria = await newSession(browser, EMAIL.Maria);
    await maria.page.goto('/acme/settings');
    await expect(maria.page.getByTestId('settings-domains')).toBeVisible();
    await expect(maria.page.getByTestId('settings-license')).toHaveCount(0);
    await maria.ctx.close();

    await enter(page, keys.ending);
    await expect(page.getByTestId('license-banner')).toContainText('in 10 days');
    await enter(page, keys.grace);
    await expect(page.getByTestId('license-banner')).toContainText('Pro keeps working until');
    await expect(page.getByTestId('license-state')).toHaveText('Expired');
    if (shots) await page.screenshot({ path: path.join(shots, 'license-grace.png') });

    await page.getByTestId('license-remove').click();
    await page.getByTestId('license-remove-confirm').click();
    await expect(page.getByTestId('license-status')).toHaveText('No license. Chat and tasks work without one.');
    await expect(page.getByTestId('license-banner')).toHaveCount(0);
  });
});
