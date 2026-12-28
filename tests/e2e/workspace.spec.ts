/**
 * The workspace (W1, ADR 0018 §7; prototype workspace/*, README «Full view», D38): ⌘\ splits (≤ 4, the fifth is
 * refused with a hint), tabs (＋, ⌥1…9, ⌥], ⌥W, ⌥⇧T / ⌘⇧T), dragging a tab — along the bar, onto a pane's edge (a split)
 * and its centre (a move), a sidebar row dragged onto an edge and ⌥-click (D39), ⌘⌥← / →, full view (⌘⇧↵, ⤢, a double-click on a tab; «Exit full view · N panes hidden»;
 * a split leaves it; it survives a reload), a divider drag / double-click and the sizes after a reload, two tasks panes —
 * J / K / X / Space / E act in the focused one only, the URL = the focused pane and Back works in it, a link from outside
 * opens one pane, named layouts (Triage, save / switch / rename / overwrite / delete with Undo).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, freshKey, row } from './tasks-helpers.ts';

let alex: Page;
const KEY = freshKey('W');
const LIST = `/acme/m/tasks/p/${KEY}/list`;
const TITLES = ['Pane alpha', 'Pane beta', 'Pane gamma'];

const panes = (p: Page) => p.getByTestId('pane');
const pane = (p: Page, i: number) => panes(p).nth(i);
const tabsOf = (p: Page, i: number) => pane(p, i).getByTestId('tab');
/** The address of every tab, pane by pane in reading order (the active one marked `*`) — the workspace's own state. */
const layout = (p: Page) =>
  p.evaluate(() => {
    type N = ReturnType<NonNullable<typeof window.__kolesWorkspace>['getState']>['root'];
    const walk = (n: N): string[][] => (n.type === 'pane' ? [n.tabs.map((t) => `${t.path}${t.id === n.activeTabId ? '*' : ''}`)] : n.children.flatMap(walk));
    return walk(window.__kolesWorkspace!.getState().root);
  });
const focusedIndex = (p: Page) => panes(p).evaluateAll((ps) => ps.findIndex((x) => x.getAttribute('data-focused') === 'true'));
/** The workspace as kept on the device (IndexedDB next to the sync cache). */
const saved = (p: Page) => p.evaluate(() => window.__koles!.store.getLocal<{ root: { type: string; sizes?: number[] }; fullViewPaneId: string | null; layouts: Array<{ name: string }> }>('workspace'));

/** One pane at `path`: the saved workspace is forgotten first (a link from outside opens one pane anyway). */
async function fresh(p: Page, path = LIST) {
  await p.waitForTimeout(300); // a pending save lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(panes(p)).toHaveCount(1);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

/**
 * Drag with the mouse in steps (dnd-kit starts after 5 px). dnd-kit swallows the click that follows a drop for ~50 ms
 * (the release is not a click) — the helper waits it out, as `tasks-helpers.ts` does, so the next click is a real one.
 */
async function drag(p: Page, from: Locator, to: { x: number; y: number }) {
  const b = (await from.boundingBox())!;
  await p.mouse.move(b.x + Math.min(30, b.width / 2), b.y + b.height / 2);
  await p.mouse.down();
  await p.mouse.move(b.x + 40, b.y + b.height / 2 + 10, { steps: 5 });
  await p.mouse.move(to.x, to.y, { steps: 15 });
  await p.mouse.up();
  await p.waitForTimeout(80);
}
async function centre(l: Locator) {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  await alex.setViewportSize({ width: 1600, height: 900 });
  const project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Panes ${KEY}`, key: KEY, preset: 'simple' });
  for (const title of TITLES) await command(alex, 'tasks.task.create', { id: crypto.randomUUID(), title, projectId: project });
  await expect(alex.getByTestId('conn')).toHaveText('online');
});

test('(a) ⌘\\ splits the focused pane up to 4; the fifth is refused with a hint; the split survives a reload', async () => {
  await fresh(alex);
  await expect(alex.getByTestId('tab-bar')).toHaveCount(0); // one pane, one tab: no tab bar — the screen keeps its height
  await expect(alex.getByTestId('workspace-controls')).toBeVisible(); // its buttons are in the top row
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await expect(panes(alex)).toHaveCount(2);
  expect(await layout(alex)).toEqual([[`/m/tasks/p/${KEY}/list*`], [`/m/tasks/p/${KEY}/list*`]]);
  expect(await focusedIndex(alex)).toBe(1); // the new pane is focused
  await alex.getByTestId('pane-split').first().click(); // the button does the same
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await expect(panes(alex)).toHaveCount(4);
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await expect(panes(alex)).toHaveCount(4);
  await expect(alex.getByTestId('workspace-notice')).toContainText('Up to 4 panes');
  await expect.poll(async () => JSON.stringify(await saved(alex))).toContain('"type":"split"');
  await alex.reload();
  await expect(panes(alex)).toHaveCount(4);
});

test('(b) two tasks panes: J / K / X / Space / E act only in the focused pane', async () => {
  await fresh(alex);
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await expect(panes(alex)).toHaveCount(2);
  const [left, right] = [pane(alex, 0), pane(alex, 1)];
  for (const t of TITLES) await expect(right.locator(`[data-testid=task-row][data-title="${t}"]`)).toBeVisible();

  // the right pane: cursor, J, K
  await right.locator(`[data-testid=task-row][data-title="${TITLES[0]}"] [data-testid=row-title]`).click();
  await expect(right.locator('[data-cursor=true]')).toHaveAttribute('data-title', TITLES[0]!);
  await alex.keyboard.press('j');
  await alex.keyboard.press('j');
  await expect(right.locator('[data-cursor=true]')).toHaveAttribute('data-title', TITLES[2]!);
  await alex.keyboard.press('k');
  await expect(right.locator('[data-cursor=true]')).toHaveAttribute('data-title', TITLES[1]!);
  await expect(left.locator('[data-cursor=true]')).toHaveCount(0); // the other pane did not move

  // X selects in the focused pane only
  await alex.keyboard.press('x');
  await alex.keyboard.press('k');
  await alex.keyboard.press('x');
  await expect(right.getByTestId('bulk-count')).toHaveText('2 selected');
  await expect(left.locator('[data-testid=task-row][aria-selected=true]')).toHaveCount(0);
  await expect(left.getByTestId('bulk-bar')).toHaveCount(0);
  await alex.keyboard.press('Escape');
  await expect(right.getByTestId('bulk-bar')).toHaveCount(0);

  // the left pane gets the keys once it is focused (⌘⌥←); the right one keeps its cursor
  await alex.keyboard.press('ControlOrMeta+Alt+ArrowLeft');
  expect(await focusedIndex(alex)).toBe(0);
  await alex.keyboard.press('j');
  await expect(left.locator('[data-cursor=true]')).toHaveAttribute('data-title', TITLES[0]!);
  await expect(right.locator('[data-cursor=true]')).toHaveAttribute('data-title', TITLES[0]!);

  // E renames in the focused pane only
  await alex.keyboard.press('e');
  await expect(left.getByTestId('row-rename')).toHaveCount(1);
  await expect(right.getByTestId('row-rename')).toHaveCount(0);
  await alex.keyboard.press('Escape');
  await expect(left.getByTestId('row-rename')).toHaveCount(0);

  // Space completes the task once (twice would reopen it): one toast, done for both panes (it is the same task)
  await left.locator(`[data-testid=task-row][data-title="${TITLES[0]}"] [data-testid=row-title]`).click();
  await alex.keyboard.press(' ');
  await expect(row(alex, TITLES[0]!)).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toHaveCount(1);
  await expect(alex.getByTestId('undo-toast')).toContainText(`Completed ${KEY}-`);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(left.locator(`[data-testid=task-row][data-title="${TITLES[0]}"]`)).toBeVisible();
  await expect(right.locator(`[data-testid=task-row][data-title="${TITLES[0]}"]`)).toBeVisible();
});

test('(c) the URL is the focused pane’s address, Back works in it; a link from outside opens one pane', async () => {
  await fresh(alex, '/acme/m/tasks/upcoming');
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await pane(alex, 1).getByTestId(`tasks-nav-project-${KEY}`).click();
  await expect(alex).toHaveURL(new RegExp(`${LIST}$`));
  await pane(alex, 1).getByTestId('tasks-nav-mine').click();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/mine$/);
  expect(await layout(alex)).toEqual([['/m/tasks/upcoming*'], ['/m/tasks/mine*']]);

  await alex.goBack(); // Back — in the focused pane
  await expect(alex).toHaveURL(new RegExp(`${LIST}$`));
  expect(await layout(alex)).toEqual([['/m/tasks/upcoming*'], [`/m/tasks/p/${KEY}/list*`]]);

  // a click into the other pane: the URL follows the focus, without a new history entry
  await pane(alex, 0).getByTestId('tasks-nav').click({ position: { x: 5, y: 300 } });
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/upcoming$/);
  expect(await focusedIndex(alex)).toBe(0);
  await pane(alex, 0).getByTestId('tasks-nav-today').click();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/today$/);
  expect(await layout(alex)).toEqual([['/m/tasks/today*'], [`/m/tasks/p/${KEY}/list*`]]);

  // a reload keeps both panes; a link from outside opens just itself
  await alex.reload();
  await expect(panes(alex)).toHaveCount(2);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/today$/);
  await alex.goto('/acme/m/tasks/trash');
  await expect(panes(alex)).toHaveCount(1);
  expect(await layout(alex)).toEqual([['/m/tasks/trash*']]);
});

test('(d) tabs: ＋, ⌥1…9, ⌥], ⌥W, ⌥⇧T and ⌘⇧T; dragging — reorder, onto an edge (a split), onto the centre (a move)', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  await alex.getByTestId('workspace-new-tab').click();
  await expect(tabsOf(alex, 0)).toHaveCount(2);
  await pane(alex, 0).getByTestId('tasks-nav-upcoming').click();
  await alex.getByTestId('nav-inbox').click(); // the shell's navigation opens in the focused tab
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*']]);
  await alex.keyboard.press('Alt+Digit1');
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/today$/);
  await alex.keyboard.press('Alt+BracketRight');
  await expect(alex).toHaveURL(/\/acme\/inbox$/);
  await alex.keyboard.press('Alt+Digit9'); // 9 = the last
  await expect(alex).toHaveURL(/\/acme\/inbox$/);

  await alex.keyboard.press('Alt+KeyW');
  expect(await layout(alex)).toEqual([['/m/tasks/today*']]);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/today$/);
  await alex.keyboard.press('Alt+Shift+KeyT');
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*']]);
  await tabsOf(alex, 0).nth(1).getByTestId('tab-close').click();
  await alex.keyboard.press('ControlOrMeta+Shift+KeyT');
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*']]);

  // reorder along the bar
  await drag(alex, tabsOf(alex, 0).nth(1), await centre(tabsOf(alex, 0).nth(0)));
  expect(await layout(alex)).toEqual([['/inbox*', '/m/tasks/today']]);
  // onto the right edge of the pane: a new split with it
  const content = pane(alex, 0).getByTestId('pane-content');
  const b = (await content.boundingBox())!;
  await drag(alex, tabsOf(alex, 0).nth(0), { x: b.x + b.width - 30, y: b.y + b.height / 2 });
  await expect(panes(alex)).toHaveCount(2);
  expect(await layout(alex)).toEqual([['/m/tasks/today*'], ['/inbox*']]);
  await expect(alex).toHaveURL(/\/acme\/inbox$/);
  // onto the centre of the first pane: moved there, the emptied pane goes
  await drag(alex, tabsOf(alex, 1).nth(0), await centre(pane(alex, 0).getByTestId('pane-content')));
  await expect(panes(alex)).toHaveCount(1);
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*']]);

  // a row of the sidebar (D39): dragged onto a pane's edge → a split with it; ⌥-click → a split on the right
  const c = (await pane(alex, 0).getByTestId('pane-content').boundingBox())!;
  await drag(alex, alex.getByTestId('nav-inbox'), { x: c.x + c.width - 30, y: c.y + c.height / 2 });
  await expect(panes(alex)).toHaveCount(2);
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*'], ['/inbox*']]);
  await alex.getByTestId('nav-tasks').click({ modifiers: ['Alt'] });
  await expect(panes(alex)).toHaveCount(3);
  expect(await layout(alex)).toEqual([['/m/tasks/today', '/inbox*'], ['/inbox*'], ['/m/tasks*']]);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks$/);
});

test('(e) full view: ⌘⇧↵, ⤢, a double-click on a tab; «Exit full view · N panes hidden»; survives a reload; a split leaves it', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await expect(panes(alex)).toHaveCount(3);
  await alex.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(panes(alex)).toHaveCount(1);
  await expect(alex.getByTestId('pane-exit-fullview')).toHaveText(/Exit full view\s*· 2 panes hidden/);
  await expect(alex.getByTestId('nav-tasks')).toHaveCount(0); // the sidebar goes too
  await expect.poll(async () => (await saved(alex))?.fullViewPaneId ?? null).not.toBeNull();
  await alex.reload();
  await expect(panes(alex)).toHaveCount(1);
  await expect(alex.getByTestId('pane-exit-fullview')).toBeVisible();
  await alex.getByTestId('pane-exit-fullview').click();
  await expect(panes(alex)).toHaveCount(3);
  await expect(alex.getByTestId('nav-tasks')).toBeVisible();

  await pane(alex, 0).getByTestId('pane-fullview').click(); // ⤢
  await expect(panes(alex)).toHaveCount(1);
  await alex.keyboard.press('ControlOrMeta+Shift+Enter'); // again → back
  await expect(panes(alex)).toHaveCount(3);
  await tabsOf(alex, 2).first().dblclick(); // a double-click on a tab
  await expect(panes(alex)).toHaveCount(1);
  await alex.keyboard.press('ControlOrMeta+Backslash'); // a split leaves full view
  await expect(panes(alex)).toHaveCount(4);
  await expect(alex.getByTestId('pane-exit-fullview')).toHaveCount(0);
  await alex.keyboard.press('ControlOrMeta+Shift+Enter');
  await alex.keyboard.press('ControlOrMeta+Alt+ArrowRight'); // so does ⌘⌥→
  await expect(panes(alex)).toHaveCount(4);
});

test('(f) a divider: drag to resize, the sizes survive a reload; a double-click makes them equal', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  await alex.keyboard.press('ControlOrMeta+Backslash');
  const widths = () => panes(alex).evaluateAll((ps) => ps.map((x) => Math.round(x.getBoundingClientRect().width)));
  const [w0] = await widths();
  const d = (await alex.getByTestId('pane-divider').boundingBox())!;
  await alex.mouse.move(d.x + d.width / 2, d.y + 300);
  await alex.mouse.down();
  await alex.mouse.move(d.x + d.width / 2 + 200, d.y + 300, { steps: 10 });
  await alex.mouse.up();
  await expect.poll(async () => (await widths())[0]! - w0!).toBeGreaterThan(150);
  await expect.poll(async () => (await saved(alex))?.root.sizes?.[0] ?? 0).toBeGreaterThan(60);
  await alex.reload();
  await expect(panes(alex)).toHaveCount(2);
  await expect.poll(async () => (await widths())[0]! - w0!).toBeGreaterThan(150);
  await alex.getByTestId('pane-divider').dblclick();
  await expect.poll(async () => Math.abs((await widths())[0]! - (await widths())[1]!)).toBeLessThan(4);
  await expect.poll(async () => Math.round((await saved(alex))?.root.sizes?.[0] ?? 0)).toBe(50);
});

test('(g) named layouts: Triage restores its tree and tabs; save, switch, rename, overwrite, delete with Undo; kept on reload', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  const menu = () => alex.getByTestId('layouts-menu');
  const open = async () => {
    if (!(await menu().isVisible())) await alex.getByTestId('nav-layouts').click();
    await expect(menu()).toBeVisible();
  };
  await open();
  await expect(menu().getByTestId('layout-item')).toHaveCount(2);
  await expect(menu().locator('[data-layout="Triage"]')).toBeVisible();
  await expect(menu().locator('[data-layout="Deep work"]')).toBeVisible();
  await menu().locator('[data-layout="Triage"]').getByTestId('layout-switch').click();
  expect(await layout(alex)).toEqual([['/inbox*'], ['/m/tasks/today*'], ['/m/tasks/upcoming*']]);
  await expect(alex).toHaveURL(/\/acme\/inbox$/);

  // change it, save as “Focus”, go elsewhere, come back
  await pane(alex, 2).getByTestId('tab-close').click();
  await open();
  await alex.getByTestId('layout-name-input').fill('Focus');
  await alex.getByTestId('layout-save').click();
  await expect(menu().locator('[data-layout="Focus"]')).toHaveAttribute('data-active', 'true');
  await menu().locator('[data-layout="Deep work"]').getByTestId('layout-switch').click();
  expect(await layout(alex)).toEqual([['/m/tasks/mine*']]);
  await open();
  await menu().locator('[data-layout="Focus"]').getByTestId('layout-switch').click();
  expect(await layout(alex)).toEqual([['/inbox*'], ['/m/tasks/today*']]);

  // overwrite with a third pane; «modified» shows before
  await alex.keyboard.press('ControlOrMeta+Backslash');
  await open();
  await expect(menu().locator('[data-layout="Focus"]').getByTestId('layout-modified')).toBeVisible();
  await menu().locator('[data-layout="Focus"] [data-layout-action=overwrite]').click();
  await expect(menu().locator('[data-layout="Focus"]').getByTestId('layout-modified')).toHaveCount(0);

  // rename, then a reload keeps it
  await menu().locator('[data-layout="Focus"] [data-layout-action=rename]').click();
  await alex.getByTestId('layout-rename-input').fill('Focus mode');
  await alex.getByTestId('layout-rename-save').click();
  await expect(menu().locator('[data-layout="Focus mode"]')).toBeVisible();
  await expect.poll(async () => (await saved(alex))?.layouts.map((l) => l.name)).toEqual(['Triage', 'Deep work', 'Focus mode']);
  await alex.reload();
  await open();
  await menu().locator('[data-layout="Deep work"]').getByTestId('layout-switch').click();
  await open();
  await menu().locator('[data-layout="Focus mode"]').getByTestId('layout-switch').click();
  await expect(panes(alex)).toHaveCount(3);

  // delete → Undo brings it back
  await open();
  await menu().locator('[data-layout="Focus mode"] [data-layout-action=delete]').click();
  await expect(menu().locator('[data-layout="Focus mode"]')).toHaveCount(0);
  await alex.getByTestId('workspace-notice').getByRole('button', { name: 'Undo' }).click();
  await open();
  await expect(menu().locator('[data-layout="Focus mode"]')).toBeVisible();
});
