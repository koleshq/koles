/**
 * The shell (W2, ADR 0018 §7; prototype Rail / Sidebar / ShortcutsDialog / PersonView / tokens.css): the rail
 * (the space, Inbox first with a badge whose label counts, one item per enabled module, Layouts, `?`, theme, profile menu;
 * hidden in full view), the module's sidebar (its sections, the filter, ⌘. kept per account × device, a row dragged onto
 * a pane's edge or ⌥-clicked opens a split), the `?` window (one row per entry of the shortcut registry, grouped; the
 * tasks keys while a tasks screen is open), theme and density (live, kept on the device per account; text contrast
 * ≥ 4.5:1 in both themes — axe on Inbox, Tasks Today, a project's List and Board, a discussion, a profile), a person's
 * profile (from an @-mention, the palette and the members list; the tasks section only while tasks is on), the palette's
 * people, layouts and pane actions.
 */
import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { SPACE, at, command, drag, freshKey, meId, row } from './tasks-helpers.ts';

let alex: Page, maria: Page;
let alexId: string, mariaId: string, room: string;
const KEY = freshKey('SH');
const RUN = Math.random().toString(36).slice(2, 7);
const FOR_MARIA = `Shell task for Maria ${RUN}`;

const panes = (p: Page) => p.getByTestId('pane');
const theme = (p: Page) => p.evaluate(() => document.documentElement.dataset.theme);

/** One pane at `path` (the saved workspace forgotten first — a link from outside opens one pane anyway). */
async function fresh(p: Page, path: string) {
  await p.waitForTimeout(300); // a pending save lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(panes(p)).toHaveCount(1);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

async function palette(p: Page, query: string) {
  await p.keyboard.press('ControlOrMeta+k');
  await expect(p.getByTestId('palette')).toBeVisible();
  await p.getByTestId('palette-input').fill(query);
}
const paletteItem = (p: Page, title: string, group: string) => p.locator(`[data-testid=palette-item][data-group=${group}]`).filter({ has: p.getByTestId('palette-item-title').getByText(title, { exact: true }) });

async function setTheme(p: Page, t: 'light' | 'dark') {
  await p.evaluate((x) => window.__kolesUi!.setTheme(x), t);
  await expect.poll(() => theme(p)).toBe(t);
  await p.waitForTimeout(150); // one frame of the repaint
}

/** Text contrast of what is on screen now (axe `color-contrast`, WCAG AA 4.5:1). */
async function contrast(p: Page) {
  const r = await new AxeBuilder({ page: p }).withRules(['color-contrast']).analyze();
  return r.violations.flatMap((v) => v.nodes.map((n) => `${n.target.join(' ')} — ${n.any[0]?.message ?? ''}`));
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  await alex.setViewportSize({ width: 1440, height: 900 });
  alexId = await meId(alex);
  mariaId = await meId(maria);
  const project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Shell ${KEY}`, key: KEY, preset: 'simple' });
  await command(alex, 'tasks.task.create', { id: crypto.randomUUID(), title: FOR_MARIA, projectId: project, assigneeId: mariaId });
  await command(alex, 'tasks.task.create', { id: crypto.randomUUID(), title: `Shell task for Alex ${RUN}`, projectId: project, assigneeId: alexId });
  room = crypto.randomUUID();
  await alex.goto('/acme/m/tasks');
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await alex.evaluate(
    async ({ d, body, who }) => {
      const store = window.__koles!.store;
      await store.runBatch([
        { command: 'core.discussion.create', input: { id: d, title: 'Shell room', audience: null } },
        { command: 'core.message.post', input: { id: crypto.randomUUID(), discussionId: d, body, mentions: [who] } },
      ]);
    },
    { d: room, body: `Hey @Maria, the shell ${RUN}`, who: mariaId },
  );
});

test('(a) the rail: the space, Inbox first with a counted badge, the enabled modules, the lower group; full view hides it', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  const rail = alex.getByTestId('rail');
  await expect(rail.getByTestId('space-switcher')).toBeVisible();
  await expect(rail.getByTestId('space-name')).toHaveText('Acme');
  await expect(rail.locator('a').first()).toHaveAttribute('data-testid', 'nav-inbox');
  const items = await rail.locator('a[data-testid^="nav-"]').evaluateAll((xs) => xs.map((x) => x.getAttribute('data-testid')));
  expect(items[0]).toBe('nav-inbox');
  expect(items.slice(1, 3).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(['nav-messenger', 'nav-tasks']); // the modules the space has on
  for (const id of ['nav-layouts', 'rail-shortcuts', 'rail-theme', 'profile-button', 'nav-members']) await expect(alex.getByTestId(id)).toBeVisible();
  await expect(alex.getByTestId('nav-tasks')).toHaveClass(/active/);

  // the badge counts Alex's open items, the ping among them, and the item's name says so: “Inbox, 1 needs you”, “Inbox, N need you”. The demo
  // space is shared, so earlier scenarios may have left Alex open items and the badge may already show before the ping:
  // the number is never read off the badge right after the post, it is the open items once the ping's is there.
  const ping = crypto.randomUUID();
  await maria.evaluate(
    async ({ d, who, id }) => {
      await window.__koles!.store.runBatch([{ command: 'core.message.post', input: { id, discussionId: d, body: 'Ping @Alex', mentions: [who] } }]);
    },
    { d: room, who: alexId, id: ping },
  );
  const badge = alex.getByTestId('inbox-badge');
  await expect(badge).toBeVisible({ timeout: 5000 });
  await expect
    .poll(
      async () => {
        const open = await alex.evaluate(
          ({ me, msg }) => {
            const mine = [...window.__koles!.store.visible().values()].filter((e) => e.type === 'core.inbox_item' && e.data.recipientId === me && e.data.state === 'open');
            return { n: mine.length, ping: mine.some((e) => e.data.subjectId === msg) };
          },
          { me: alexId, msg: ping },
        );
        if (!open.ping) return 'the ping is not an open item of Alex yet';
        const shown = { text: await badge.textContent(), label: await rail.getByTestId('nav-inbox').getAttribute('aria-label') };
        const want = { text: open.n > 9 ? '9+' : String(open.n), label: `Inbox, ${open.n} ${open.n === 1 ? 'needs' : 'need'} you` };
        return shown.text === want.text && shown.label === want.label ? 'ok' : `badge ${JSON.stringify(shown)}, open items ${JSON.stringify(want)}`;
      },
      { timeout: 5000 },
    )
    .toBe('ok');

  // built from the enabled modules: Messages off → its item goes, on → back
  await alex.getByTestId('toggle-messenger').uncheck();
  try {
    await expect(alex.getByTestId('nav-messenger')).toHaveCount(0, { timeout: 5000 });
  } finally {
    await alex.getByTestId('toggle-messenger').check();
  }
  await expect(alex.getByTestId('nav-messenger')).toBeVisible({ timeout: 5000 });

  // full view: the pane fills the window, the rail goes too
  await alex.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(rail).toHaveCount(0);
  await alex.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(alex.getByTestId('rail')).toBeVisible();
});

test('(b) the module sidebar: sections, the filter, ⌘. kept after a reload; a row dragged onto a pane edge or ⌥-clicked splits', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  const side = alex.getByTestId('module-sidebar');
  for (const id of ['tasks-nav-today', 'tasks-nav-upcoming', 'tasks-nav-mine', `tasks-nav-project-${KEY}`, 'tasks-nav-trash', 'tasks-nav-templates']) await expect(side.getByTestId(id)).toBeVisible();

  // the filter: only matching rows; Esc clears it
  await side.getByTestId('sidebar-search').fill(`Shell ${KEY}`);
  await expect(side.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible();
  await expect(side.getByTestId('tasks-nav-today')).toHaveCount(0);
  await side.getByTestId('sidebar-search').press('Escape');
  await expect(side.getByTestId('sidebar-search')).toHaveValue('');
  await expect(side.getByTestId('tasks-nav-today')).toBeVisible();

  // ⌘. hides it — from the filter field too — and it stays hidden after a reload; again → back
  await side.getByTestId('sidebar-search').focus();
  await alex.keyboard.press('ControlOrMeta+Period');
  await expect(alex.getByTestId('module-sidebar')).toHaveCount(0);
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(alex.getByTestId('task-input')).toBeVisible();
  await expect(alex.getByTestId('module-sidebar')).toHaveCount(0);
  await alex.keyboard.press('ControlOrMeta+Period');
  await expect(alex.getByTestId('module-sidebar')).toBeVisible();

  // a row dragged onto the right edge of the pane: a split with it; ⌥-click: a split on the right
  const content = (await alex.getByTestId('pane-content').boundingBox())!;
  await drag(alex, await at(alex.getByTestId('tasks-nav-upcoming')), { x: content.x + content.width - 30, y: content.y + content.height / 2 });
  await expect(panes(alex)).toHaveCount(2);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/upcoming$/);
  await panes(alex).nth(0).getByTestId('tasks-nav-mine').click({ modifiers: ['Alt'] });
  await expect(panes(alex)).toHaveCount(3);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/mine$/);
  // two panes of tasks: each has its own sidebar and navigates on its own
  await expect(alex.getByTestId('module-sidebar')).toHaveCount(3);

  // Reset layout (profile menu): one pane with the screen in focus
  await alex.getByTestId('profile-button').click();
  await alex.getByTestId('menu-reset-layout').click();
  await expect(panes(alex)).toHaveCount(1);
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/mine$/);
});

test('(c) ? lists every registered shortcut, grouped — the tasks keys while a tasks screen is open; Esc closes it', async () => {
  await fresh(alex, `/acme/m/tasks/p/${KEY}/list`);
  await alex.getByTestId('tasks-title').click();
  await alex.keyboard.press('?');
  const dialog = alex.getByTestId('shortcuts-dialog');
  await expect(dialog).toBeVisible();
  const size = await alex.evaluate(() => window.__kolesShortcuts!.list().length);
  expect(size).toBeGreaterThan(20);
  await expect(dialog.getByTestId('shortcut-row')).toHaveCount(size);
  await expect(dialog.getByTestId('shell-help')).toContainText('Split the focused pane to the right');
  await expect(dialog.getByTestId('shell-help')).toContainText('Command palette');
  await expect(dialog.getByTestId('tasks-help')).toContainText('Move to Trash');
  await alex.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // no tasks screen: no tasks section; the rail's button opens it too
  await alex.getByTestId('nav-inbox').click();
  await expect(alex.getByTestId('inbox')).toBeVisible();
  await alex.getByTestId('rail-shortcuts').click();
  await expect(dialog).toBeVisible();
  const size2 = await alex.evaluate(() => window.__kolesShortcuts!.list().length);
  expect(size2).toBeLessThan(size);
  await expect(dialog.getByTestId('shortcut-row')).toHaveCount(size2);
  await expect(dialog.getByTestId('tasks-help')).toHaveCount(0);
  await dialog.getByTestId('shortcuts-close').click();
  await expect(dialog).toHaveCount(0);
});

test('(d) theme and density switch without a reload and stay (per account on this device); text contrast ≥ 4.5:1 in both themes', async () => {
  await fresh(alex, `/acme/m/tasks/p/${KEY}/list`);
  await setTheme(alex, 'light');
  await alex.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  await alex.getByTestId('rail-theme').click();
  await expect.poll(() => theme(alex)).toBe('dark');
  expect(await alex.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1); // no reload
  const bg = () => alex.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(await bg()).toBe('rgb(28, 29, 34)');
  expect(await alex.evaluate((id) => JSON.parse(localStorage.getItem(`koles:ui:${id}`) ?? '{}').theme, alexId)).toBe('dark');
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  expect(await theme(alex)).toBe('dark');

  // density: the rows get taller, live
  const height = () => row(alex, FOR_MARIA).evaluate((e) => e.getBoundingClientRect().height);
  expect(await height()).toBe(36);
  await alex.getByTestId('profile-button').click();
  await alex.getByTestId('menu-density').locator('[data-value=comfortable]').click();
  await expect.poll(height).toBe(42);
  await alex.getByTestId('menu-density').locator('[data-value=compact]').click();
  await expect.poll(height).toBe(36);
  await alex.keyboard.press('Escape');

  // contrast: the main screens, both themes
  const screens: Array<[string, string]> = [
    ['/acme/inbox', 'inbox'],
    ['/acme/m/tasks/today', 'task-input'],
    [`/acme/m/tasks/p/${KEY}/list`, 'task-row'],
    [`/acme/m/tasks/p/${KEY}/board`, 'card-title'],
    [`/acme/dev/discussion/${room}`, 'message'],
    [`/acme/people/${mariaId}`, 'person-tasks'],
  ];
  const failures: string[] = [];
  for (const [path, ready] of screens) {
    await alex.goto(path);
    await expect(alex.getByTestId('conn')).toHaveText('online');
    await expect(alex.getByTestId(ready).first()).toBeVisible();
    for (const t of ['light', 'dark'] as const) {
      await setTheme(alex, t);
      for (const v of await contrast(alex)) failures.push(`${path} [${t}] ${v}`);
    }
  }
  expect(failures).toEqual([]);
  await setTheme(alex, 'light');
});

test('(e) a person’s profile: from an @-mention, the palette and the members list; the tasks section only while tasks is on', async () => {
  await fresh(alex, `/acme/dev/discussion/${room}`);
  await alex.getByTestId('message').filter({ hasText: `the shell ${RUN}` }).locator(`a[data-mention="${mariaId}"]`).click();
  await expect(alex).toHaveURL(new RegExp(`/acme/people/${mariaId}$`));
  const person = alex.getByTestId('person');
  await expect(person.getByTestId('person-name')).toHaveText('Maria');
  await expect(person.getByTestId('person-email')).toHaveText(EMAIL.Maria);
  await expect(person.getByTestId('person-role')).toHaveText('Member');
  await expect(person.getByTestId('person-time')).not.toBeEmpty();
  await expect(person.getByTestId('person-tasks').getByTestId('person-task').filter({ hasText: FOR_MARIA })).toBeVisible();
  await person.getByTestId('person-tasks').getByTestId('person-task').filter({ hasText: FOR_MARIA }).click(); // a row opens the task
  await expect(alex).toHaveURL(new RegExp(`/acme/m/tasks/t/${KEY}-\\d+$`));

  // the palette: ⌘K → People
  await palette(alex, 'Maria');
  await expect(paletteItem(alex, 'Maria', 'people')).toBeVisible();
  for (let i = 0; i < 10 && (await alex.locator('[data-testid=palette-item][data-active]').getAttribute('data-group')) !== 'people'; i++) await alex.keyboard.press('ArrowDown');
  await alex.keyboard.press('Enter');
  await expect(alex).toHaveURL(new RegExp(`/acme/people/${mariaId}$`));

  // the members list
  await alex.getByTestId('nav-members').click();
  await alex.locator(`[data-testid=member-row][data-email="${EMAIL.Maria}"]`).getByTestId('member-open').click();
  await expect(alex).toHaveURL(new RegExp(`/acme/people/${mariaId}$`));

  // a module's section only while the module is on (live)
  await expect(alex.locator('[data-testid=person-section][data-module=tasks]')).toBeVisible();
  const toggle = (enabled: boolean) => alex.request.put('/v1/modules/tasks', { headers: SPACE, data: { enabled } });
  expect((await toggle(false)).ok()).toBe(true);
  try {
    await expect(alex.locator('[data-testid=person-section][data-module=tasks]')).toHaveCount(0, { timeout: 5000 });
    await expect(alex.getByTestId('person-name')).toHaveText('Maria');
  } finally {
    expect((await toggle(true)).ok()).toBe(true);
  }
  await expect(alex.locator('[data-testid=person-section][data-module=tasks]')).toBeVisible({ timeout: 5000 });

  // your own, from the profile menu
  await alex.getByTestId('profile-button').click();
  await alex.getByTestId('menu-profile').click();
  await expect(alex).toHaveURL(new RegExp(`/acme/people/${alexId}$`));
  await expect(alex.getByTestId('person-name')).toContainText('(you)');
});

test('(f) the palette: layouts (switch, save by name), the panes’ actions, the theme', async () => {
  await fresh(alex, '/acme/m/tasks/today');
  const layouts = () => alex.evaluate(() => window.__kolesWorkspace!.getState().layouts.map((l) => l.name));
  const run = async (query: string, title: string) => {
    await palette(alex, query);
    const it = paletteItem(alex, title, 'workspace');
    await expect(it).toBeVisible();
    await it.click();
    await expect(alex.getByTestId('palette')).toHaveCount(0);
  };
  await run('triage', 'Switch to layout “Triage”');
  await expect(panes(alex)).toHaveCount(3);
  await run(`save Focus ${RUN}`, `Save layout as “Focus ${RUN}”`);
  await expect.poll(layouts).toContain(`Focus ${RUN}`);
  await run('split', 'Split the pane to the right');
  await expect(panes(alex)).toHaveCount(4);
  await run('full view', 'Full view of this pane');
  await expect(panes(alex)).toHaveCount(1);
  await run('exit full', 'Exit full view');
  await expect(panes(alex)).toHaveCount(4);
  await run('reset layout', 'Reset layout');
  await expect(panes(alex)).toHaveCount(1);
  await run('dark theme', 'Switch to dark theme');
  await expect.poll(() => theme(alex)).toBe('dark');
  await run('light theme', 'Switch to light theme');
  await expect.poll(() => theme(alex)).toBe('light');
  // clean up the saved layout
  await alex.evaluate((name) => {
    const ws = window.__kolesWorkspace!;
    const l = ws.getState().layouts.find((x) => x.name === name);
    if (l) ws.deleteLayout(l.id);
  }, `Focus ${RUN}`);
});
