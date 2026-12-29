/**
 * Tasks — Gantt (L5c, plan §3, prototype tasks/Gantt.tsx + tasks/ganttModel.ts): a bar dragged over a hidden
 * weekend keeps its working days — one batch, one ⌘Z, Maria sees it live; the critical path follows a drag; “Move
 * dependents” moves what waits on the task in the same batch and one ⌘Z takes all of it back; “Keep the plan” → a move
 * of three days → “+3d” → Forget (and ⌘Z brings it back); a task from “Without dates” is planned by a click on a day
 * (a drag across days gives When → Deadline); a milestone is a diamond with its line; ←/→ move the cursor's bar; 300
 * tasks render and drag without long frames (the numbers go to the log).
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { at, command, drag, entityData, freshKey, nextWeekday, projectId, shot, SPACE } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const A = freshKey('G');
const B = `${A}B`;
const L5C = 'tasks-l5c';
const ids: Record<string, string> = {};
const pids: Record<string, string> = {};
const M = nextWeekday(1); // a Monday 1–7 days ahead
const plus = (d: string, n: number) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) + n)).toISOString().slice(0, 10);

const bar = (p: Page, title: string) => p.locator(`[data-testid=gantt-bar][data-title="${title}"]`);
const settled = (p: Page) => expect(p.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
type Dates = { startOn: string | null; dueOn: string | null };
const dates = async (p: Page, title: string) => {
  const d = await entityData<Dates>(p, ids[title]!);
  return d && { startOn: d.startOn, dueOn: d.dueOn };
};
const task = async (key: string, title: string, input: Record<string, unknown> = {}) => (ids[title] = (await command<{ id: string }>(alex, 'tasks.task.create', { title, projectId: pids[key], ...input })).id);

async function openGantt(p: Page, key: string) {
  await p.getByTestId(`tasks-nav-project-${key}`).click();
  await p.getByTestId('layout-gantt').click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${key}/gantt`));
  await expect(p.getByTestId('gantt')).toBeVisible();
}

/** The x of the middle of a day's column on the chart, and the width of a column. */
async function col(p: Page, day: string): Promise<{ x: number; px: number }> {
  const g = p.getByTestId('gantt');
  const days = (await g.getAttribute('data-days'))!.split(',');
  const px = Number(await g.getAttribute('data-px'));
  const i = days.indexOf(day);
  expect(i, `${day} on the axis`).toBeGreaterThanOrEqual(0);
  const axis = (await p.getByTestId('gantt-axis').boundingBox())!;
  return { x: axis.x + Math.round(i * px) + px / 2, px };
}

/** Drag a bar (or a part of it) by `n` columns. */
async function dragCols(p: Page, target: import('@playwright/test').Locator, n: number) {
  const from = await at(target);
  const { px } = await col(p, M);
  await drag(p, from, { x: from.x + n * px, y: from.y }, 12);
}

/** POST /v1/batch requests from now on, with their number of steps. */
function batches(p: Page) {
  const seen: number[] = [];
  p.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/v1/batch')) seen.push(((r.postDataJSON() as { steps: unknown[] }).steps ?? []).length);
  });
  return seen;
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1440, height: 900 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  await command(alex, 'tasks.project.create', { name: `Gantt ${A}`, key: A, preset: 'team' });
  await command(alex, 'tasks.project.create', { name: `Release ${A}`, key: B, preset: 'team' });
  await expect(alex.getByTestId(`tasks-nav-project-${B}`)).toBeVisible();
  pids[A] = await projectId(alex, A);
  pids[B] = await projectId(alex, B);

  // A: moves, the kept plan, Without dates
  await task(A, 'Ship A', { startOn: plus(M, 3), dueOn: plus(M, 4) }); // Thu – Fri
  await task(A, 'Plan me', { startOn: M, dueOn: plus(M, 1) }); // Mon – Tue
  await task(A, 'Someday');
  await task(A, 'Range');

  // B: a parent without dates over its subtasks, blocks links, a milestone, one task without dates
  const parent = await task(B, 'Release v2');
  await task(B, 'Design', { parentId: parent, startOn: M, dueOn: plus(M, 1) });
  await task(B, 'Copy', { parentId: parent, startOn: M, dueOn: plus(M, 2) });
  await task(B, 'Build', { parentId: parent, startOn: plus(M, 3), dueOn: plus(M, 4) });
  await task(B, 'Launch', { dueOn: plus(M, 7), milestone: true });
  await task(B, 'Write docs');
  for (const [from, to] of [['Design', 'Build'], ['Copy', 'Build'], ['Build', 'Launch']] as const) await command(alex, 'tasks.dependency.add', { from: ids[from], to: ids[to], type: 'blocks' });
});

test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('a bar dragged over the hidden weekend keeps its working days: one batch, one ⌘Z; Maria sees it live', async () => {
  await openGantt(alex, A);
  await openGantt(maria, A);
  await expect(alex.getByTestId('gantt')).toHaveAttribute('data-weekends', 'hidden');
  await expect(bar(alex, 'Ship A')).toHaveAttribute('data-from', plus(M, 3));
  await expect(bar(alex, 'Ship A')).toHaveText(/2d/);
  await settled(alex);
  const sent = batches(alex);
  await dragCols(alex, bar(alex, 'Ship A'), 1);
  // Thu–Fri one column later over the weekend: Fri–Mon, still two working days
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, 4), dueOn: plus(M, 7) });
  await expect(bar(alex, 'Ship A')).toHaveText(/2d/);
  await expect(alex.locator('[data-gantt-row] [data-gantt-label]').filter({ hasText: 'Ship A' })).toContainText('2 workdays');
  expect(sent).toEqual([1]);
  await expect(alex.getByTestId('undo-toast')).toContainText(`${A}-1 →`);
  await expect(bar(maria, 'Ship A')).toHaveAttribute('data-from', plus(M, 4), { timeout: 3000 });
  await expect(bar(maria, 'Ship A')).toHaveAttribute('data-to', plus(M, 7));
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone');
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 4) });
  await expect(bar(maria, 'Ship A')).toHaveAttribute('data-from', plus(M, 3), { timeout: 3000 });
});

test('pulling the end stretches the Deadline; ←/→ move the cursor’s bar a day, ⇧ a week', async () => {
  await settled(alex);
  await dragCols(alex, bar(alex, 'Ship A').getByTestId('gantt-grip-to'), 2);
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 8) }); // Fri + 2 workdays = Tue
  await settled(alex);
  await bar(alex, 'Ship A').click({ position: { x: 20, y: 8 } });
  await alex.keyboard.press('ArrowRight');
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, 4), dueOn: plus(M, 9) });
  await settled(alex);
  await alex.keyboard.press('Shift+ArrowLeft');
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, -3), dueOn: plus(M, 2) });
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => dates(alex, 'Ship A')).toEqual({ startOn: plus(M, 4), dueOn: plus(M, 9) });
  // the screen's date pickers work on the bar under the cursor; ↵ opens the task
  await alex.keyboard.press('d');
  await expect(alex.getByTestId('picker-deadline')).toBeVisible();
  await alex.keyboard.press('Escape');
  await expect(alex.getByTestId('picker-deadline')).toHaveCount(0);
  await alex.keyboard.press('Enter');
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/t/${A}-1$`));
  await alex.goBack();
  await expect(bar(alex, 'Ship A')).toBeVisible();
});

test('Without dates: a click on a day sets When; a drag across days sets When → Deadline', async () => {
  const head = alex.getByTestId('gantt-undated-head');
  await expect(head).toContainText('Without dates');
  const row = alex.locator('[data-testid=gantt-undated][data-title="Someday"]');
  await expect(row).toBeVisible();
  await shot(alex, 'gantt-without-dates', L5C);
  const track = row.getByTestId('gantt-plan-track');
  const y = (await at(track)).y;
  await settled(alex);
  await alex.mouse.click((await col(alex, plus(M, 2))).x, y);
  await expect.poll(() => dates(alex, 'Someday')).toEqual({ startOn: plus(M, 2), dueOn: null });
  await expect(row).toHaveCount(0);
  await expect(bar(alex, 'Someday')).toHaveAttribute('data-from', plus(M, 2));
  await settled(alex);
  const range = alex.locator('[data-testid=gantt-undated][data-title="Range"]').getByTestId('gantt-plan-track');
  const ry = (await at(range)).y;
  await drag(alex, { x: (await col(alex, plus(M, 3))).x, y: ry }, { x: (await col(alex, plus(M, 7))).x, y: ry }, 10);
  await expect.poll(() => dates(alex, 'Range')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 7) });
  await expect(alex.getByTestId('gantt-undated-head')).toHaveCount(0);
});

test('Keep the plan → a move of three days shows “+3d” → Forget removes it; ⌘Z brings it back', async () => {
  await settled(alex);
  await alex.locator('[data-gantt-toggle=baseline]').click();
  await alex.getByTestId('baseline-keep').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Kept the plan');
  await expect(alex.locator('[data-testid=gantt-base][data-base-id]').first()).toBeVisible();
  await settled(alex);
  await dragCols(alex, bar(alex, 'Plan me'), 3); // Mon–Tue → Thu–Fri
  await expect.poll(() => dates(alex, 'Plan me')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 4) });
  const slip = alex.locator(`[data-testid=gantt-slip][data-slip-id="${ids['Plan me']}"]`);
  await expect(slip).toHaveText('+3d');
  await expect(alex.locator(`[data-testid=gantt-base][data-base-id="${ids['Plan me']}"]`)).toHaveClass(/slipped/);
  await shot(alex, 'gantt-baseline-slip', L5C);
  await settled(alex);
  await alex.locator('[data-gantt-toggle=baseline]').click();
  await expect(alex.getByTestId('baseline-info')).toContainText('by Alex');
  await alex.getByTestId('baseline-forget').click();
  await expect(slip).toHaveCount(0);
  await expect(alex.getByTestId('gantt-base')).toHaveCount(0);
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(slip).toHaveText('+3d');
});

test('a saved view opens as a Gantt; its kept plan is its own, not the project’s', async () => {
  const { id } = await command<{ id: string }>(alex, 'tasks.view.create', { name: `Gantt view ${A}`, scope: pids[A], layout: 'gantt' });
  await alex.getByTestId('tasks-nav').getByText(`Gantt view ${A}`).click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/v/${id}$`));
  await expect(bar(alex, 'Plan me')).toBeVisible();
  await expect(alex.getByTestId('gantt-base')).toHaveCount(0); // the project's plan is not this view's
  await alex.locator('[data-gantt-toggle=baseline]').click();
  await alex.getByTestId('baseline-keep').click();
  await expect(alex.locator(`[data-testid=gantt-base][data-base-id="${ids['Plan me']}"]`)).toBeVisible();
  await expect(alex.getByTestId('gantt-slip')).toHaveCount(0);
});

test('the critical path follows a drag: a task drops out of it and another comes in; a milestone is a diamond', async () => {
  await openGantt(alex, B);
  // the tree: the parent is a summary over its subtasks, folded and unfolded
  await expect(alex.locator('[data-gantt-row] [data-testid=gantt-summary]')).toHaveCount(1);
  const parentRow = alex.locator('[data-testid=gantt-row][data-title="Release v2"]');
  await parentRow.getByTestId('gantt-fold').click();
  await expect(bar(alex, 'Design')).toHaveCount(0);
  await parentRow.getByTestId('gantt-fold').click();
  await expect(bar(alex, 'Design')).toBeVisible();
  await expect(alex.locator('[data-testid=gantt-milestone][data-title="Launch"]')).toBeVisible();
  await expect(alex.getByTestId('gantt-milestone-line')).toHaveCount(1);
  await expect(alex.getByTestId('gantt-milestone-pill')).toContainText('Launch');
  await expect(alex.getByTestId('gantt-milestone-pill').getByRole('img')).toHaveCount(0); // open: nothing to say
  await expect(alex.locator('[data-testid=gantt-arrows] path')).toHaveCount(3);
  await shot(alex, 'gantt', L5C);
  await alex.locator('[data-gantt-toggle=critical]').click();
  await expect(alex.locator('[data-testid=gantt-milestone][data-title="Launch"]')).toHaveAttribute('data-critical', 'true');
  await expect(bar(alex, 'Build')).toHaveAttribute('data-critical', 'true');
  await expect(bar(alex, 'Copy')).toHaveAttribute('data-critical', 'true');
  await expect(bar(alex, 'Design')).not.toHaveAttribute('data-critical');
  await expect(alex.locator('[data-testid=gantt-arrows] path.crit')).toHaveCount(2);
  await shot(alex, 'gantt-critical-path', L5C);
  await settled(alex);
  await dragCols(alex, bar(alex, 'Design'), 2); // Mon–Tue → Wed–Thu: ends after Copy
  await expect.poll(() => dates(alex, 'Design')).toEqual({ startOn: plus(M, 2), dueOn: plus(M, 3) });
  await expect(bar(alex, 'Design')).toHaveAttribute('data-critical', 'true');
  await expect(bar(alex, 'Copy')).not.toHaveAttribute('data-critical');
  // Move dependents is off: Build stayed
  expect(await dates(alex, 'Build')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 4) });
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => dates(alex, 'Design')).toEqual({ startOn: M, dueOn: plus(M, 1) });
  await expect(bar(alex, 'Copy')).toHaveAttribute('data-critical', 'true');
});

test('Move dependents on: what waits on the task moves in the same batch; one ⌘Z takes all of it back', async () => {
  await settled(alex);
  await alex.locator('[data-gantt-toggle=shift]').click();
  await expect(alex.locator('[data-gantt-toggle=shift]')).toHaveAttribute('aria-pressed', 'true');
  const sent = batches(alex);
  await dragCols(alex, bar(alex, 'Copy'), 1); // Mon–Wed → Tue–Thu
  await expect.poll(() => dates(alex, 'Copy')).toEqual({ startOn: plus(M, 1), dueOn: plus(M, 3) });
  // Build (Thu–Fri) → Fri–Mon, Launch (Mon) → Tue — in the batch of the drag
  await expect.poll(() => dates(alex, 'Build')).toEqual({ startOn: plus(M, 4), dueOn: plus(M, 7) });
  await expect.poll(() => dates(alex, 'Launch')).toEqual({ startOn: null, dueOn: plus(M, 8) });
  expect(sent).toEqual([3]);
  await expect(alex.getByTestId('undo-toast')).toContainText('moved 2 dependents with it');
  await expect(bar(maria, 'Build')).toHaveCount(0); // Maria is on the other project
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone');
  await expect.poll(() => dates(alex, 'Copy')).toEqual({ startOn: M, dueOn: plus(M, 2) });
  await expect.poll(() => dates(alex, 'Build')).toEqual({ startOn: plus(M, 3), dueOn: plus(M, 4) });
  await expect.poll(() => dates(alex, 'Launch')).toEqual({ startOn: null, dueOn: plus(M, 7) });
  await alex.locator('[data-gantt-toggle=shift]').click();
  await alex.locator('[data-gantt-toggle=critical]').click();
});

test('a finished milestone says so to a screen reader', async () => {
  const { statuses } = (await entityData<{ statuses: Array<{ id: string; category: string }> }>(alex, pids[B]!))!;
  await task(B, 'Shipped', { dueOn: plus(M, 2), milestone: true, statusId: statuses.find((s) => s.category === 'done')!.id });
  await expect(alex.getByTestId('gantt-milestone-pill').filter({ hasText: 'Shipped' }).getByRole('img', { name: 'Done', exact: true })).toBeVisible();
});

test('300 tasks: the chart renders and a bar drags without long frames', async () => {
  const P = `${A}P`;
  await command(alex, 'tasks.project.create', { name: `Big ${A}`, key: P, preset: 'team' });
  await expect(alex.getByTestId(`tasks-nav-project-${P}`)).toBeVisible();
  const pid = await projectId(alex, P);
  const made: string[] = [];
  for (let b = 0; b < 3; b++) {
    const steps = Array.from({ length: 100 }, (_, i) => {
      const n = b * 100 + i;
      const id = crypto.randomUUID();
      made.push(id);
      const start = plus(M, (n % 40) - 10);
      return { command: 'tasks.task.create', input: { id, title: `Load ${n}`, projectId: pid, startOn: start, dueOn: plus(start, n % 5) } };
    });
    const r = await alex.request.post('/v1/batch', { headers: SPACE, data: { steps } });
    expect(r.ok(), await r.text()).toBe(true);
  }
  // a chain of blocks every tenth task: arrows to draw
  const links = Array.from({ length: 29 }, (_, i) => ({ command: 'tasks.dependency.add', input: { from: made[i * 10], to: made[i * 10 + 10], type: 'blocks' } }));
  expect((await alex.request.post('/v1/batch', { headers: SPACE, data: { steps: links } })).ok()).toBe(true);
  await alex.getByTestId(`tasks-nav-project-${P}`).click();
  await expect(alex.getByTestId('project-list')).toBeVisible();
  await expect(alex.getByTestId('open-count')).toContainText('300 open');
  const t0 = Date.now();
  await alex.getByTestId('layout-gantt').click();
  await expect(alex.getByTestId('gantt-bar')).toHaveCount(300);
  const renderMs = Date.now() - t0;
  // long tasks (> 50 ms on the main thread) while a bar is dragged across ten columns, and apart from them — on the drop
  await alex.evaluate(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) w.__long.push(e.duration);
    }).observe({ type: 'longtask' });
  });
  const longs = async () => (await alex.evaluate(() => (window as unknown as { __long: number[] }).__long.splice(0))).map((x) => Math.round(x));
  await settled(alex);
  const target = bar(alex, 'Load 10');
  await target.scrollIntoViewIfNeeded();
  const from = await at(target);
  const { px } = await col(alex, M);
  const t1 = Date.now();
  await alex.mouse.move(from.x, from.y);
  await alex.mouse.down();
  for (let i = 1; i <= 20; i++) await alex.mouse.move(from.x + (10 * px * i) / 20, from.y);
  await expect(alex.getByTestId('gantt-tip')).toContainText('d');
  const moveMs = Date.now() - t1;
  await alex.waitForTimeout(100);
  const duringMove = await longs();
  await alex.mouse.up();
  await expect(alex.getByTestId('undo-toast')).toContainText(`${P}-11 →`);
  await alex.waitForTimeout(300);
  const onDrop = await longs();
  const scrollMs = await alex.evaluate(async () => {
    const f = document.querySelector<HTMLElement>('[data-testid=gantt-frame]')!;
    const t = performance.now();
    for (let i = 0; i < 20; i++) {
      f.scrollTop += 300;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    return Math.round((performance.now() - t) / 20);
  });
  const scrollLong = await longs();
  console.log(
    `[gantt perf] 300 tasks: render ${renderMs} ms (tab click → 300 bars); drag of 10 columns in 20 moves ${moveMs} ms, long tasks (ms) while moving: ${duringMove.join(', ') || 'none'}; on the drop (commit, predictor, server echo): ${onDrop.join(', ') || 'none'}; scroll ${scrollMs} ms per frame, long tasks: ${scrollLong.join(', ') || 'none'}`,
  );
  expect(Math.max(0, ...duringMove)).toBeLessThan(100);
  expect(renderMs).toBeLessThan(5000);
  await shot(alex, 'gantt-300', L5C);
  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
});
