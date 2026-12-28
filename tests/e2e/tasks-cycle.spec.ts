/**
 * Tasks — swimlanes, the Cycle view, the cycle page and backlog planning (L5d-2, ADR 0015, grill
 * , plan D16 / D18; prototype tasks/lanes.ts, tasks/CycleView.tsx, views/CyclePage.tsx):
 * lanes by assignee — a card dropped into Maria's lane and the In progress column changes both fields in ONE batch and ⌘Z
 * reverts both; a locked lane (the type of an epic) leaves that field, says why while the card is over it and still applies
 * the status; a column over its WIP limit turns red and the drop goes; lanes by epic make the epic a lane header with its
 * progress; the Cycle view — goal edited in place, the burnup drawn, a card from the Backlog planned into the cycle (and back),
 * the points recounted; the cycle page — a closed cycle keeps its frozen numbers when an estimate changes afterwards; the
 * Gantt's cycle band and ⌘K open the page; the List by cycle — “Plan next cycle” and a drag between the cycle groups.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { at, command, day, drag, entityData, focusRow, freshKey, projectId, row, shot, SPACE } from './tasks-helpers.ts';

let alex: Page;
const KEY = freshKey('C');
const L5D = 'tasks-l5d2';
let pid = '';
let maria = '';
let c1 = '';
let c2 = '';
const S: Record<string, string> = {};
const ids: Record<string, string> = {};

type T = { statusId: string; assigneeId: string | null; type: string | null; cycleId: string | null; parentId: string | null; estimate: number | null };
type C = { number: number; cadenceId: string; closedAt: string | null; goal: string | null };
const task = (id: string) => entityData<T>(alex, id);
const card = (p: Page, title: string) => p.locator(`[data-testid=board-card][data-title="${title}"]`);
const column = (p: Page, name: string, scope = p.getByTestId('board')) => scope.locator(`[data-board-column][data-column-name="${name}"]`);
const lane = (p: Page, field: string, value: string) => p.locator(`[data-lane-field=${field}][data-lane-value="${value}"]`).first();
const settled = (p: Page) => expect(p.getByTestId('pending')).toHaveText('0', { timeout: 5000 });

/** The cycles of a rhythm from the page's store, by number. */
async function cyclesOf(p: Page, cadenceId: string): Promise<Array<C & { id: string }>> {
  return p.evaluate((cad) => {
    const all = [...(window as unknown as { __koles: { store: { visible(): Map<string, { type: string; data: C }> } } }).__koles.store.visible()];
    return all
      .filter(([, e]) => e.type === 'tasks.cycle' && e.data.cadenceId === cad)
      .map(([id, e]) => ({ ...e.data, id }))
      .toSorted((a, b) => a.number - b.number);
  }, cadenceId);
}
async function cadenceOf(p: Page, projectKey: string): Promise<string> {
  const id = await projectId(p, projectKey);
  await expect.poll(async () => (await entityData<{ cadenceId: string | null }>(p, id))?.cadenceId ?? null).not.toBeNull();
  return (await entityData<{ cadenceId: string }>(p, id))!.cadenceId;
}
async function openLayout(p: Page, layout: 'board' | 'cycle' | 'gantt' | 'list') {
  await p.getByTestId(`tasks-nav-project-${KEY}`).click();
  await p.getByTestId(`layout-${layout}`).click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${KEY}/${layout}`));
}
/** Press on `from`, move in steps to `to` and stay there (the drop is still to come). */
async function hold(p: Page, from: { x: number; y: number }, to: { x: number; y: number }, steps = 20) {
  await p.mouse.move(from.x, from.y);
  await p.mouse.down();
  for (let i = 1; i <= steps; i++) await p.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
}
async function release(p: Page) {
  await p.mouse.up();
  await p.waitForTimeout(80);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await alex.setViewportSize({ width: 1600, height: 960 });
  const me = (await (await alex.request.get('/v1/me', { headers: SPACE })).json()) as { members: Array<{ id: string; email: string }> };
  maria = me.members.find((m) => m.email === EMAIL.Maria)!.id;
  const alexId = me.members.find((m) => m.email === EMAIL.Alex)!.id;
  await command(alex, 'tasks.project.create', { name: `Cycles ${KEY}`, key: KEY, preset: 'development' });
  await expect(alex.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible();
  pid = await projectId(alex, KEY);
  const cad = await cadenceOf(alex, KEY);
  await expect.poll(async () => (await cyclesOf(alex, cad)).length).toBeGreaterThanOrEqual(2);
  [c1, c2] = (await cyclesOf(alex, cad)).map((c) => c.id) as [string, string];
  for (const s of (await entityData<{ statuses: Array<{ id: string; name: string }> }>(alex, pid))!.statuses) S[s.name] = s.id;
  const make = async (title: string, input: Record<string, unknown>) => (ids[title] = (await command<{ id: string }>(alex, 'tasks.task.create', { title, projectId: pid, ...input })).id);
  await make('Checkout epic', { type: 'epic' });
  await make('Lane card', { type: 'story', assigneeId: alexId, estimate: 3, statusId: S.Todo });
  await make('Maria task', { assigneeId: maria, statusId: S.Todo });
  await make('Epic child', { parentId: ids['Checkout epic'], assigneeId: maria, estimate: 5, statusId: S.Done });
  await make('QA one', { statusId: S.QA });
  await make('QA two', { statusId: S.QA });
  await make('QA three', { statusId: S.Todo });
  await make('Cycle story', { type: 'story', assigneeId: alexId, estimate: 5, cycleId: c1, statusId: S.Todo });
  await make('Backlog item', { estimate: 2, statusId: S.Todo });
  await make('Plan A', { statusId: S.Todo });
  await make('Plan B', { statusId: S.Todo });
});

test.afterAll(async () => {
  await alex.context().close();
});

test('lanes by assignee: a card dropped into Maria’s lane and In progress changes both in ONE batch; ⌘Z reverts both', async () => {
  await openLayout(alex, 'board');
  await alex.getByTestId('add-lane').selectOption('assignee');
  await expect(alex.getByTestId('board')).toHaveAttribute('data-lanes', 'assignee');
  const target = lane(alex, 'assignee', maria).locator(`[data-cell-col="${S['In progress']}"]`);
  await expect(target).toBeVisible();
  await settled(alex);
  const batches: string[] = [];
  const onReq = (r: { url(): string }) => void (r.url().includes('/v1/batch') && batches.push(r.url()));
  alex.on('request', onReq);
  await drag(alex, await at(card(alex, 'Lane card')), await at(target, 0.5, 0.5), 20);
  await expect(target.locator('[data-title="Lane card"]')).toBeVisible();
  await expect.poll(async () => await task(ids['Lane card']!)).toMatchObject({ assigneeId: maria, statusId: S['In progress'] });
  await expect(alex.getByTestId('undo-toast')).toContainText(new RegExp(`${KEY}-\\d+ → In progress · Maria`));
  expect(batches).toHaveLength(1);
  alex.off('request', onReq);

  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone');
  await expect.poll(async () => await task(ids['Lane card']!)).toMatchObject({ assigneeId: expect.not.stringMatching(maria), statusId: S.Todo });
  await expect(lane(alex, 'assignee', maria).locator('[data-title="Lane card"]')).toHaveCount(0);
});

test('a locked lane (the type of an epic): the hint shows over the cell, the status applies, the type stays', async () => {
  await alex.locator('[data-lane-level="1"] select').selectOption('type');
  await expect(alex.getByTestId('board')).toHaveAttribute('data-lanes', 'type');
  const target = lane(alex, 'type', 'story').locator(`[data-cell-col="${S['In progress']}"]`);
  await settled(alex);
  await hold(alex, await at(card(alex, 'Checkout epic')), await at(target, 0.5, 0.4));
  await expect(target.getByTestId('lane-locked')).toContainText('an epic stays an epic');
  await expect(target).toHaveAttribute('data-locked', /Type stays/);
  await shot(alex, 'locked-lane', L5D);
  await release(alex);
  await expect.poll(async () => await task(ids['Checkout epic']!)).toMatchObject({ statusId: S['In progress'], type: 'epic' });
  await expect(alex.getByTestId('undo-toast')).toContainText('type not changed — an epic stays an epic');
  await expect(lane(alex, 'type', 'epic').locator('[data-title="Checkout epic"]')).toBeVisible();
});

test('WIP: QA over its limit turns red — the drop still goes', async () => {
  await alex.getByTestId('lane-presets').click();
  await alex.getByTestId('lane-presets-menu').locator('[data-preset=None]').click();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-lanes', '');
  const qa = column(alex, 'QA');
  await expect(qa.getByTestId('column-count')).toHaveText('2 / 2');
  await expect(qa.getByTestId('column-count')).not.toHaveAttribute('data-wip-over', 'true');
  await settled(alex);
  await hold(alex, await at(card(alex, 'QA three')), await at(qa, 0.5, 0.5));
  await expect(qa.getByTestId('wip-warning')).toContainText('3 / 2');
  await release(alex);
  await expect(qa.locator('[data-title="QA three"]')).toBeVisible();
  await expect(qa.getByTestId('column-count')).toHaveText('3 / 2');
  await expect(qa.getByTestId('column-count')).toHaveAttribute('data-wip-over', 'true');
  await expect.poll(async () => (await task(ids['QA three']!))?.statusId).toBe(S.QA);
  await expect(alex.getByTestId('undo-toast')).toContainText('QA is over its WIP limit (3 / 2)');
});

test('lanes People › Epic: the epic is a lane header with its progress, not a card', async () => {
  await command(alex, 'tasks.task.update', { id: ids['Lane card'], parentId: ids['Checkout epic'] });
  await alex.getByTestId('lane-presets').click();
  await alex.getByTestId('lane-presets-menu').locator('[data-preset="People › Epic"]').click();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-lanes', 'assignee>epic');
  const epicLane = alex.locator(`[data-lane-field=epic][data-lane-value="${ids['Checkout epic']}"]`).first();
  await expect(epicLane.getByTestId('lane-epic-progress')).toHaveText('5 / 8 pts');
  await expect(card(alex, 'Checkout epic')).toHaveCount(0);
  await expect(epicLane.locator('[data-title="Lane card"]')).toBeVisible();
  await alex.getByTestId('board-scroll').evaluate((e) => (e.scrollLeft = 0));
  await shot(alex, 'board-lanes-assignee-epic', L5D);
});

test('the Cycle view: goal in place, the burnup, a Backlog card planned into the cycle and back — points recounted', async () => {
  await openLayout(alex, 'cycle');
  const view = alex.getByTestId('cycle-view');
  await expect(view).toHaveAttribute('data-cycle', '1');
  await alex.getByTestId('cycle-goal').fill('Ship the checkout');
  await alex.getByTestId('cycle-goal').press('Enter');
  await expect.poll(async () => (await entityData<C>(alex, c1))?.goal).toBe('Ship the checkout');
  await expect(view.locator('[data-testid=burnup] path[data-line=scope]')).toHaveAttribute('d', /^M/);
  await expect(view.locator('[data-testid=burnup] path[data-line=done]')).toHaveCount(1);
  await expect(alex.getByTestId('cycle-progress')).toHaveAttribute('data-total', '5');
  await expect(alex.getByTestId('capacity')).toBeVisible();

  const backlogCard = alex.locator('[data-testid=backlog-card][data-title="Backlog item"]');
  await expect(backlogCard).toBeVisible();
  await settled(alex);
  await drag(alex, await at(backlogCard), await at(column(alex, 'Todo', view), 0.5, 0.5), 20);
  await expect.poll(async () => (await task(ids['Backlog item']!))?.cycleId).toBe(c1);
  await expect(column(alex, 'Todo', view).locator('[data-title="Backlog item"]')).toBeVisible();
  await expect(alex.getByTestId('cycle-progress')).toHaveAttribute('data-total', '7');
  await expect(alex.getByTestId('cycle-total')).toHaveText('of 7 pts');
  await shot(alex, 'cycle-view', L5D);

  await settled(alex);
  await drag(alex, await at(card(alex, 'Backlog item')), await at(alex.getByTestId('cycle-backlog'), 0.5, 0.6), 20);
  await expect(alex.getByTestId('undo-toast')).toContainText(/^Moved \w+-\d+ to the backlog/);
  await expect.poll(async () => (await task(ids['Backlog item']!))?.cycleId).toBeNull();
  await expect(alex.getByTestId('cycle-progress')).toHaveAttribute('data-total', '5');
  await expect(backlogCard).toBeVisible();
});

test('the cycle page opens from the Cycle view, from the Gantt’s cycle band and from ⌘K', async () => {
  await alex.getByTestId('open-cycle-page').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/cycle/${c1}$`));
  await expect(alex.getByTestId('cycle-page')).toHaveAttribute('data-cycle', '1');
  await expect(alex.getByTestId('stat-scope')).toHaveText('5 pts');
  await expect(alex.getByTestId('cycle-page-goal')).toHaveValue('Ship the checkout');
  await expect(alex.getByTestId('cycle-stats')).not.toHaveAttribute('data-frozen', 'true');

  await openLayout(alex, 'gantt');
  await alex.locator('[data-gantt-cycle="1"]').first().click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/cycle/${c1}$`));
  await expect(alex.getByTestId('cycle-page')).toBeVisible();

  await alex.getByTestId('cycle-page-next').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/cycle/${c2}$`));
  await expect(alex.getByTestId('cycle-page')).toHaveAttribute('data-cycle', '2');

  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('current cycle');
  const go = alex.locator(`[data-testid=palette-item][data-key="item:tasks.go.cycle.${pid}"]`);
  await expect(go).toBeVisible();
  await go.click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/cycle/${c1}$`));
});

test('the List by cycle: “Plan next cycle” moves the selection into the next cycle; a drag between the groups plans a row', async () => {
  await alex.goto(`/acme/m/tasks/p/${KEY}/list?g=cycle`);
  await expect(alex.getByTestId('plan-bar')).toBeVisible();
  const backlog = alex.locator('[data-group-cycle=backlog]');
  await expect(backlog.locator('[data-testid=task-row][data-title="Plan A"]')).toBeVisible();
  await focusRow(alex, 'Plan A');
  await alex.keyboard.press('x');
  await focusRow(alex, 'Plan B');
  await alex.keyboard.press('x');
  await expect(alex.getByTestId('plan-next-cycle')).toContainText('(2)');
  await settled(alex);
  await alex.getByTestId('plan-next-cycle').click();
  await expect.poll(async () => [(await task(ids['Plan A']!))?.cycleId, (await task(ids['Plan B']!))?.cycleId]).toEqual([c2, c2]);
  const next = alex.locator(`[data-group-cycle="${c2}"]`);
  await expect(next.locator('[data-testid=task-row][data-title="Plan B"]')).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText('Moved 2 tasks to Cycle 2');
  await alex.keyboard.press('Escape');

  // a row dragged onto the running cycle's group
  await settled(alex);
  await drag(alex, await at(row(alex, 'Plan A'), 0.4, 0.5), await at(alex.locator(`[data-cycle-group="${c1}"]`), 0.5, 0.5), 20);
  await expect.poll(async () => (await task(ids['Plan A']!))?.cycleId).toBe(c1);
  await expect(alex.locator(`[data-group-cycle="${c1}"] [data-testid=task-row][data-title="Plan A"]`)).toBeVisible();
});

test('a closed cycle keeps its frozen numbers: an estimate changed after the close does not move them', async () => {
  test.setTimeout(180_000);
  // a project whose first cycle started three weeks ago: Cycle 1 is over, the job (every minute here) closes it; the tasks
  // must land in it before that — if the job was faster, a fresh project is tried
  let past = '';
  let first = '';
  const work: Record<string, string> = {};
  for (let attempt = 0; attempt < 4 && !first; attempt++) {
    const key = `${KEY}${'PQRS'[attempt]}`;
    const secs = new Date().getSeconds();
    if (secs > 40) await alex.waitForTimeout((63 - secs) * 1000);
    const p = await command<{ id: string }>(alex, 'tasks.project.create', { name: `Past ${key}`, key, preset: 'development', firstCycleOn: day(-21) });
    await expect(alex.getByTestId(`tasks-nav-project-${key}`)).toBeVisible();
    const cad = await cadenceOf(alex, key);
    await expect.poll(async () => (await cyclesOf(alex, cad)).length).toBeGreaterThanOrEqual(3);
    const one = (await cyclesOf(alex, cad))[0]!;
    const done = (await entityData<{ statuses: Array<{ id: string; name: string }> }>(alex, p.id))!.statuses.find((s) => s.name === 'Done')!.id;
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const r = await alex.request.post('/v1/batch', {
      headers: SPACE,
      data: {
        steps: [
          { command: 'tasks.task.create', input: { id: a, title: 'Past done', projectId: p.id, estimate: 3, statusId: done, cycleId: one.id } },
          { command: 'tasks.task.create', input: { id: b, title: 'Past open', projectId: p.id, estimate: 5, cycleId: one.id } },
        ],
      },
    });
    if (!r.ok()) continue;
    past = key;
    first = one.id;
    work.done = a;
    work.open = b;
  }
  expect(first, 'Cycle 1 of a past project took the work').toBeTruthy();
  await expect.poll(async () => (await entityData<C>(alex, first))?.closedAt ?? null, { timeout: 150_000, intervals: [2000] }).not.toBeNull();

  await alex.goto(`/acme/m/tasks/cycle/${first}`);
  const page = alex.getByTestId('cycle-page');
  await expect(page).toHaveAttribute('data-closed', 'true');
  await expect(alex.getByTestId('cycle-stats')).toHaveAttribute('data-frozen', 'true');
  await expect(alex.getByTestId('stat-scope')).toHaveText('8 pts');
  await expect(alex.getByTestId('stat-done')).toHaveText('3 pts');
  await expect(alex.getByTestId('stat-rolled-out')).toHaveText('5 pts');
  await expect(alex.getByTestId('cycle-rolled-out').locator('[data-title="Past open"]')).toBeVisible();

  await command(alex, 'tasks.task.update', { id: work.done, estimate: 8 });
  await expect.poll(async () => (await entityData<T>(alex, work.done!))?.estimate).toBe(8);
  await expect(alex.getByTestId('cycle-work').locator('[data-title="Past done"] [data-testid=task-points]')).toHaveText('8');
  await expect(alex.getByTestId('stat-scope')).toHaveText('8 pts');
  await expect(alex.getByTestId('stat-done')).toHaveText('3 pts');
  await expect(alex.getByTestId('cycle-page-goal')).toBeDisabled();
  await shot(alex, 'cycle-page-closed', L5D);
  expect(past).toBeTruthy();
});
