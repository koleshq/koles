/**
 * Shared e2e helpers for the tasks UI (L5b-1): a task row by title, the module's navigation, selecting a row and the
 * pickers behind the keys. Rows carry `data-title`, `data-key`, `data-status`, `data-category`.
 */
import { expect, type Page } from '@playwright/test';

export const row = (p: Page, title: string) => p.locator(`[data-testid=task-row][data-title="${title}"]`);

/** Open a project's list from the module's navigation (General = GEN in every space). */
export async function openProject(p: Page, key = 'GEN') {
  await p.getByTestId(`tasks-nav-project-${key}`).click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${key}/list`));
}

/** One of the personal screens: today · upcoming · mine · trash · templates. */
export async function openScreen(p: Page, screen: 'today' | 'upcoming' | 'mine' | 'trash' | 'templates') {
  await p.getByTestId(`tasks-nav-${screen}`).click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/${screen}`));
}

/** Put the cursor on a row (a click on its title; the list takes the keyboard). */
export async function focusRow(p: Page, title: string) {
  await row(p, title).getByTestId('row-title').click();
  await expect(row(p, title)).toHaveAttribute('data-cursor', 'true');
}

/** Cursor on the row, then a picker key, then an item of the picker by its visible label. */
export async function pick(p: Page, title: string, key: string, label: string) {
  await focusRow(p, title);
  await p.keyboard.press(key);
  const picker = p.locator('[data-testid^=picker-]');
  await expect(picker).toBeVisible();
  await picker.locator('[data-pick]').filter({ hasText: label }).first().click();
  await expect(picker).toHaveCount(0);
}

/** Rename in place: double-click the title, type, Enter. */
export async function rename(p: Page, title: string, to: string) {
  await row(p, title).getByTestId('row-title').dblclick();
  const input = row(p, title).getByTestId('row-rename');
  await input.fill(to);
  await input.press('Enter');
}

/** The newest task field of the screen: type and Enter. */
export async function addTask(p: Page, title: string) {
  await p.getByTestId('task-input').fill(title);
  await p.getByTestId('task-input').press('Enter');
  await expect(row(p, title)).toBeVisible();
}

/* ---------------- L5b-2 */

export const SPACE = { 'x-koles-space': 'acme' };

/** A command straight through the API (set-up of a scenario, or “someone else did it”); returns its result. */
export async function command<T = Record<string, unknown>>(p: Page, name: string, input: Record<string, unknown>): Promise<T> {
  const r = await p.request.post(`/v1/commands/${name}`, { headers: SPACE, data: { input } });
  expect(r.ok(), `${name}: ${await r.text()}`).toBe(true);
  return ((await r.json()) as { result: T }).result;
}

/** An entity's data from the page's local store (what the UI draws from); none while the app is still starting. */
export async function entityData<T = Record<string, unknown>>(p: Page, id: string): Promise<T | undefined> {
  return p.evaluate((x) => (window as unknown as { __koles?: { store: { visible(): Map<string, { data: unknown }> } } }).__koles?.store.visible().get(x)?.data, id) as Promise<T | undefined>;
}

/**
 * An entity's data once the page's store holds it. A command sent through the API (`command`) answers before the sync
 * stream brings its change to the page, so a read right after it can miss the entity (`staleKey` came back
 * empty in tasks-ai). Read what a scenario set up with this, never with a bare `entityData`.
 */
export async function syncedData<T = Record<string, unknown>>(p: Page, id: string): Promise<T> {
  await expect.poll(async () => (await entityData(p, id)) !== undefined, { message: `${id} reached the page's store` }).toBe(true);
  return (await entityData<T>(p, id))!;
}

/** The account id of the signed-in person. */
export async function meId(p: Page): Promise<string> {
  return ((await (await p.request.get('/v1/me', { headers: SPACE })).json()) as { account: { id: string } }).account.id;
}

/** A calendar day relative to today in the browser's (= the test machine's) time zone. */
export function day(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The next given weekday (0 = Sunday) that is not today: 1…7 days ahead — what “thu” means in the quick add. */
export function nextWeekday(wd: number): string {
  return day((wd - new Date().getDay() + 7) % 7 || 7);
}

/** A fresh project key per run of a file (a retry after a failure makes its own). */
export const freshKey = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'X')}`;

/** Screenshots of the self-check (KOLES_SHOTS=1) → test-results/shots/<lane>/ (tasks-l5b2 by default). */
export const shot = async (p: Page, name: string, lane = 'tasks-l5b2') => {
  if (process.env.KOLES_SHOTS) await p.screenshot({ path: `test-results/shots/${lane}/${name}.png` });
};

/** The id of a project by its key, from the page's local store. */
export async function projectId(p: Page, key: string): Promise<string> {
  const id = await p.evaluate((k) => [...(window as unknown as { __koles: { store: { visible(): Map<string, { type: string; data: { key: string } }> } } }).__koles.store.visible()].find(([, e]) => e.type === 'tasks.project' && e.data.key === k)?.[0], key);
  expect(id, `project ${key}`).toBeTruthy();
  return id!;
}

/** A point inside an element (fractions of its box), for mouse drags. */
export async function at(l: import('@playwright/test').Locator, fx = 0.5, fy = 0.5): Promise<{ x: number; y: number }> {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width * fx, y: b.y + b.height * fy };
}

/**
 * Drag with the mouse in small steps (dnd-kit needs moves, not Playwright's dragTo). dnd-kit swallows clicks for 50 ms
 * after a drop (the release is not a click), so the helper waits that out — the next click of a test is a real one.
 */
export async function drag(p: Page, from: { x: number; y: number }, to: { x: number; y: number }, steps = 15) {
  await p.mouse.move(from.x, from.y);
  await p.mouse.down();
  for (let i = 1; i <= steps; i++) await p.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
  await p.mouse.up();
  await p.waitForTimeout(80);
}
