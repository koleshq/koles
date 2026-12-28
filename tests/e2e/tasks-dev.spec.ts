/**
 * Tasks — development mode (L5d-1, ADR 0015, prototype tasks/DevProps.tsx):
 * Development switched on in the project settings → a rhythm with the running cycle and the fields (type, points, cycle) on
 * the task page, the row and the pickers C / T / N; “5 → 8” — a story estimated 5 whose subtasks add up to 8 shows both,
 * and its cycle sums 8, not 13; the job `cycles` (every minute on the e2e server) closes the seeded Core's Cycle 1 — the open
 * task rolls into Cycle 2 with ↻1 and “moved from Cycle 1” in its activity, the done one stays; a project that shares
 * Core's rhythm gets the same Cycle N; `~now` in the quick add plans the task into the running cycle; an epic can't be made
 * a subtask (the parent picker says why).
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, entityData, freshKey, projectId, row, shot, SPACE } from './tasks-helpers.ts';

let alex: Page;
const KEY = freshKey('D');
const SHARE = `${KEY}S`;
const L5D = 'tasks-l5d1';

type Dev = { cycleId: string | null; estimate: number | null; type: string | null; rolloverCount: number; category: string };
type Cyc = { number: number; cadenceId: string; startOn: string; endOn: string; closedAt: string | null };
const cycleOfTask = async (p: Page, id: string) => {
  const d = await entityData<Dev>(p, id);
  return d?.cycleId ? await entityData<Cyc>(p, d.cycleId) : undefined;
};
const settled = (p: Page) => expect(p.getByTestId('pending')).toHaveText('0', { timeout: 5000 });

async function openProject(p: Page, key: string) {
  await p.getByTestId(`tasks-nav-project-${key}`).click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${key}/list`));
}
async function settings(p: Page) {
  await p.getByTestId('project-menu').click();
  await p.getByTestId('project-menu-popover').locator('[data-menu=settings]').click();
  await expect(p.getByTestId('project-dialog')).toBeVisible();
}
/** Open a task's page from a row of the list. */
async function openTask(p: Page, title: string) {
  await row(p, title).getByTestId('row-key').click();
  await expect(p.getByTestId('task-page')).toBeVisible();
}
async function pickIn(p: Page, label: string | RegExp) {
  const picker = p.locator('[data-testid^=picker-]');
  await expect(picker).toBeVisible();
  await picker.locator('[data-pick]').filter({ hasText: label }).first().click();
  await expect(picker).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await alex.setViewportSize({ width: 1440, height: 900 });
  await command(alex, 'tasks.project.create', { name: `Platform ${KEY}`, key: KEY, preset: 'team' });
  await expect(alex.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible();
});

test.afterAll(async () => {
  await alex.context().close();
});

test('the job `cycles` rolls the seeded Core: the open task moves to Cycle 2 with ↻1 and an activity line; the done one stays', async () => {
  test.setTimeout(150_000);
  await openProject(alex, 'CORE');
  const rolled = row(alex, 'Rate-limit signup by IP');
  await expect(rolled).toBeVisible();
  // the e2e server ticks the job every minute (KOLES_DEV=1); the seed's Cycle 1 is over from the start
  await expect(rolled.getByTestId('task-rollovers')).toHaveText('↻1', { timeout: 100_000 });
  await expect(rolled.getByTestId('task-cycle-chip')).toContainText('Cycle 2');
  await openTask(alex, 'Rate-limit signup by IP');
  await expect(alex.getByTestId('task-cycle')).toHaveText('Cycle 2');
  await expect(alex.getByTestId('dev-props')).toContainText('rolled over 1×');
  const line = alex.locator('[data-activity=cycle]').filter({ hasText: 'moved from Cycle 1 to Cycle 2' });
  await expect(line).toBeVisible();
  await expect(line.locator('[data-via=cycle]')).toHaveText('via Cycle automation');
  await shot(alex, 'rollover-task-page', L5D);
  // the done spike stays in the closed Cycle 1
  await alex.goBack();
  await alex.getByTestId('toggle-completed').click();
  const done = row(alex, 'Spike: email provider limits');
  await expect(done.getByTestId('task-cycle-chip')).toContainText('Cycle 1');
  await expect(done.getByTestId('task-rollovers')).toHaveCount(0);
  const c1 = await cycleOfTask(alex, (await done.getAttribute('data-task-row'))!);
  expect(c1).toMatchObject({ number: 1 });
  expect(c1!.closedAt).toBeTruthy();
  await alex.getByTestId('toggle-completed').click();
});

test('Development on in the settings → the rhythm and its cycles, the fields on the page, the row and the keys C / T / N', async () => {
  await openProject(alex, KEY);
  await command(alex, 'tasks.task.create', { title: 'Invite teammates', projectId: await projectId(alex, KEY) });
  await expect(row(alex, 'Invite teammates')).toBeVisible();
  await expect(row(alex, 'Invite teammates').locator('[data-type]')).toHaveCount(0); // not a development project yet
  await expect(alex.getByTestId('layout-cycle')).toHaveCount(0);
  await settings(alex);
  await alex.getByTestId('project-development').check();
  await expect(alex.getByTestId('cadence-settings')).toBeVisible();
  await expect(alex.locator('[data-cadence=weeks]')).toHaveValue('2');
  await expect(alex.locator('[data-cadence=startDay]')).toHaveValue('1');
  await expect(alex.locator('[data-wip-input]').first()).toBeVisible(); // WIP limits show in a development project only
  await shot(alex, 'project-dialog-development', L5D);
  await alex.getByTestId('project-save').click();
  await expect(alex.getByTestId('project-dialog')).toHaveCount(0);
  await expect(alex.getByTestId('layout-cycle')).toBeVisible();
  await expect(row(alex, 'Invite teammates').locator('[data-type=task]')).toBeVisible();
  await expect(row(alex, 'Invite teammates').getByTestId('task-points')).toHaveAttribute('data-points', '');
  // the cycles are there: C on the row lists the running one
  await row(alex, 'Invite teammates').getByTestId('row-title').click();
  await alex.keyboard.press('c');
  await expect(alex.getByTestId('cycle-picker')).toContainText('Cycle 1');
  await expect(alex.getByTestId('cycle-picker')).toContainText('Cycle 3');
  await pickIn(alex, 'Cycle 1');
  await expect(row(alex, 'Invite teammates').getByTestId('task-cycle-chip')).toContainText('Cycle 1');
  // T and N
  await alex.keyboard.press('t');
  await pickIn(alex, 'Story');
  await expect(row(alex, 'Invite teammates').locator('[data-type=story]')).toBeVisible();
  await alex.keyboard.press('n');
  await pickIn(alex, '5 points');
  await expect(row(alex, 'Invite teammates').getByTestId('task-points')).toHaveText('5');
  // the page: Type, Points, Cycle, Epic
  await openTask(alex, 'Invite teammates');
  await expect(alex.getByTestId('dev-props')).toBeVisible();
  await expect(alex.getByTestId('prop-type')).toContainText('Story');
  await expect(alex.getByTestId('task-cycle')).toHaveText('Cycle 1');
  await expect(alex.getByTestId('task-epic')).toHaveText('No epic');
  await alex.goBack();
});

test('“5 → 8”: a story estimated 5 whose subtasks add up to 8 shows both; its cycle sums 8, not 13', async () => {
  await openProject(alex, KEY);
  const parent = (await row(alex, 'Invite teammates').getAttribute('data-task-row'))!;
  for (const [title, estimate] of [
    ['Invite form', 3],
    ['Bulk paste parsing', 5],
  ] as const)
    await command(alex, 'tasks.task.create', { title, parentId: parent, estimate });
  // the subtasks were made in the backlog; C on the parent again puts its open subtasks into its cycle too
  await openTask(alex, 'Invite teammates');
  await expect(alex.getByTestId('prop-estimate').getByTestId('task-points')).toHaveText('5 → 8');
  await expect(alex.getByTestId('prop-estimate')).toContainText('own 5 · subtasks 8');
  await alex.getByTestId('prop-cycle').click();
  await pickIn(alex, /^Backlog/);
  await expect(alex.getByTestId('task-cycle')).toHaveText('Backlog');
  await alex.getByTestId('prop-cycle').click();
  await pickIn(alex, 'Cycle 1');
  await expect(alex.getByTestId('task-cycle')).toHaveText('Cycle 1');
  await shot(alex, 'points-5-8', L5D);
  await alex.goBack();
  // grouped by cycle: the running cycle holds the story and both subtasks — 8 points
  await alex.locator('[data-filter=group]').click();
  await alex.getByTestId('filter-group').locator('[data-pick]').filter({ hasText: 'Cycle' }).click();
  const current = alex.locator('section[data-group^="0-"]');
  await expect(current.getByTestId('group-header')).toContainText('Current · Cycle 1');
  await expect(current.getByTestId('task-row')).toHaveCount(3);
  await expect(current.getByTestId('group-points')).toHaveText('8 pts');
  await expect(current.locator('[data-title="Invite teammates"]').getByTestId('task-points')).toHaveText('5 → 8');
  await shot(alex, 'list-by-cycle', L5D);
  await alex.locator('[data-filter=group]').click();
  await alex.getByTestId('filter-group').locator('[data-pick]').filter({ hasText: 'Status' }).click();
});

test('`~now` in the quick add plans the task into the running cycle; 3pt is its estimate', async () => {
  await openProject(alex, KEY);
  await alex.getByTestId('task-input').fill('Rate-limit invites ~now 3pt');
  await expect(alex.locator('[data-token=cycle]')).toContainText('Cycle 1');
  await expect(alex.locator('[data-token=estimate]')).toBeVisible();
  await alex.getByTestId('task-input').press('Enter');
  const r = row(alex, 'Rate-limit invites');
  await expect(r).toBeVisible();
  await expect(r.getByTestId('task-cycle-chip')).toContainText('Cycle 1');
  await expect(r.getByTestId('task-points')).toHaveText('3');
  await settled(alex);
  expect(await cycleOfTask(alex, (await r.getAttribute('data-task-row'))!)).toMatchObject({ number: 1 });
});

test('an epic can’t be made a subtask: the parent picker says why', async () => {
  await openProject(alex, KEY);
  await command(alex, 'tasks.task.create', { title: 'Self-serve onboarding', projectId: await projectId(alex, KEY), type: 'epic' });
  const epic = row(alex, 'Self-serve onboarding');
  await expect(epic.locator('[data-type=epic]')).toBeVisible();
  await epic.getByTestId('row-title').click();
  await alex.keyboard.press('Shift+P');
  await expect(alex.getByTestId('parent-epic-hint')).toContainText('An epic lives at the top of the tree');
  await alex.keyboard.press('Escape');
  // and no estimate / cycle of its own
  await alex.keyboard.press('n');
  await expect(alex.getByTestId('picker-estimate')).toContainText('An epic has no estimate of its own');
  await alex.keyboard.press('Escape');
  // a story goes under it from its page (Epic) — the epic shows the sum
  await openTask(alex, 'Invite teammates');
  await alex.getByTestId('prop-epic').click();
  await pickIn(alex, 'Self-serve onboarding');
  await expect(alex.getByTestId('task-epic')).toContainText('Self-serve onboarding');
  await alex.goBack();
  await openTask(alex, 'Self-serve onboarding');
  await expect(alex.getByTestId('epic-progress')).toContainText('0 / 8 pts');
  await shot(alex, 'epic-page', L5D);
  await alex.goBack();
});

test('a project that shares Core’s rhythm gets the same Cycle N', async () => {
  const core = await projectId(alex, 'CORE');
  const coreCadence = ((await entityData<{ cadenceId: string }>(alex, core))!).cadenceId;
  await command(alex, 'tasks.project.create', { name: `Mobile ${SHARE}`, key: SHARE, preset: 'development' });
  await expect(alex.getByTestId(`tasks-nav-project-${SHARE}`)).toBeVisible();
  await openProject(alex, SHARE);
  await command(alex, 'tasks.task.create', { title: 'Offline queue', projectId: await projectId(alex, SHARE) });
  await row(alex, 'Offline queue').getByTestId('row-title').click();
  await alex.keyboard.press('c');
  await expect(alex.getByTestId('cycle-picker').locator('[data-pick]').first()).toContainText('Cycle 1'); // its own rhythm: Cycle 1
  await alex.keyboard.press('Escape');
  await settings(alex);
  const share = await alex.locator('[data-testid=cadence-share] option[data-share="CORE"]').getAttribute('value');
  await alex.getByTestId('cadence-share').selectOption(share);
  await alex.getByTestId('project-save').click();
  await expect(alex.getByTestId('project-dialog')).toHaveCount(0);
  await expect.poll(async () => (await entityData<{ cadenceId: string }>(alex, await projectId(alex, SHARE)))?.cadenceId).toBe(coreCadence);
  // ~now here lands in Core's running cycle: Cycle 2 of the shared rhythm
  await alex.getByTestId('task-input').fill('Sync conflicts banner ~now');
  await expect(alex.locator('[data-token=cycle]')).toContainText('Cycle 2');
  await alex.getByTestId('task-input').press('Enter');
  await expect(row(alex, 'Sync conflicts banner').getByTestId('task-cycle-chip')).toContainText('Cycle 2');
  const mine = await cycleOfTask(alex, (await row(alex, 'Sync conflicts banner').getAttribute('data-task-row'))!);
  const coreTask = await alex.request.post('/v1/queries/tasks.task.byKey', { headers: SPACE, data: { input: { key: 'CORE-2' } } });
  expect(coreTask.ok()).toBe(true);
  const coreCycle = await cycleOfTask(alex, ((await coreTask.json()) as { result: { id: string } }).result.id);
  expect(mine).toMatchObject({ number: 2, cadenceId: coreCadence });
  expect(coreCycle).toMatchObject({ number: 2, cadenceId: coreCadence });
  await shot(alex, 'shared-rhythm', L5D);
});

test('the Gantt of a development project draws its cycles on the axis; the Board’s cards show the fields', async () => {
  await openProject(alex, 'CORE');
  await alex.getByTestId('layout-gantt').click();
  await expect(alex.getByTestId('gantt')).toBeVisible();
  await expect(alex.locator('[data-gantt-cycle="2"]')).toBeVisible();
  await shot(alex, 'gantt-cycles', L5D);
  // the Board's cards carry the same fields, compact: type, cycle with ↻, points
  await alex.getByTestId('layout-board').click();
  const card = alex.locator('[data-testid=board-card][data-title="Rate-limit signup by IP"]');
  await expect(card.locator('[data-type=task]')).toBeVisible();
  await expect(card.getByTestId('task-rollovers')).toHaveText('↻1');
  await expect(card.getByTestId('task-points')).toHaveText('3');
  await shot(alex, 'board-cards', L5D);
  await alex.getByTestId('layout-list').click();
});
