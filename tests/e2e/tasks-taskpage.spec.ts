/**
 * Tasks — the full view `t/KEY` (L5b-2, prototype views/TaskView.tsx): a checkbox in the description is ticked
 * without editing (one update, one Undo, live for the second person); “Blocked by” banner that goes when the blocker is
 * closed; the third level has no “Add subtask”; Activity shows a status change; Mark duplicate → Cancelled with a link;
 * ⌘↵ = done, Esc = back; relations are added and removed; Move to Trash → the page says so and Restore brings it back.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, entityData, freshKey, openProject, row, shot, syncedData } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('T');
let project = '';

async function openTask(p: Page, title: string) {
  await openProject(p, KEY);
  await row(p, title).getByTestId('row-key').click();
  await expect(p.getByTestId('task-page-title')).toHaveText(title);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Page Lab ${KEY}`, key: KEY, preset: 'simple' });
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1280, height: 900 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});

// the tabs of this file stop listening once it is done (the next files run in the same worker)
test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('a checkbox in the description is ticked without editing — one change, Undo, live for Maria', async () => {
  const id = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id, title: 'Pack for the trip', projectId: project, description: 'Before Friday:\n- [ ] passport\n- [ ] charger\n\nAsk **Maria** about the tent.' });
  await openTask(alex, 'Pack for the trip');
  await openTask(maria, 'Pack for the trip');
  const desc = alex.getByTestId('task-description');
  await expect(desc.locator('[data-desc-check]')).toHaveCount(2);
  await expect(desc.locator('strong')).toHaveText('Maria');
  await desc.locator('[data-desc-check="1"] input').check();
  await expect(alex.getByTestId('task-description-input')).toHaveCount(0); // no edit mode
  await expect(desc.locator('[data-desc-check="1"]')).toHaveAttribute('data-done', 'true');
  await expect(alex.getByTestId('checklist-progress')).toContainText('1/2 checked');
  await expect.poll(async () => (await entityData<{ description: string }>(alex, id))?.description).toContain('- [x] passport');
  await expect(maria.getByTestId('task-description').locator('[data-desc-check="1"]')).toHaveAttribute('data-done', 'true', { timeout: 3000 });
  await expect(alex.getByTestId('undo-toast')).toContainText('Ticked “passport”');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(desc.locator('[data-desc-check="1"] input')).not.toBeChecked({ timeout: 3000 });
  // a click on the text (not on a checkbox) edits it; Esc leaves it as it was
  await desc.locator('strong').click();
  await expect(alex.getByTestId('task-description-input')).toBeVisible();
  await alex.keyboard.press('Escape');
  await expect(alex.getByTestId('task-description-input')).toHaveCount(0);
});

test('A blocked by B: the banner names B; B done → the banner goes; relations can be added and removed', async () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: a, title: 'Launch the boat', projectId: project });
  await command(alex, 'tasks.task.create', { id: b, title: 'Fix the hull', projectId: project });
  await command(alex, 'tasks.dependency.add', { from: b, to: a, type: 'blocks' });
  await openTask(alex, 'Launch the boat');
  const bKey = (await syncedData<{ key: string }>(alex, b)).key;
  await expect(alex.getByTestId('blocked-banner')).toContainText(`Blocked by ${bKey}`);
  await expect(alex.getByTestId('relations').locator(`[data-deps=blockedBy] [data-dep="${bKey}"]`)).toBeVisible();
  // Related: add from the page, then remove it
  await alex.locator('[data-add-dep=relates]').click();
  await alex.getByTestId('relation-search').getByTestId('pick-search').fill('Pack for the trip');
  await alex.getByTestId('relation-search').locator('[data-pick]').first().click();
  const related = alex.getByTestId('relations').locator('[data-deps=relates] [data-dep]');
  await expect(related).toHaveCount(1);
  await related.hover();
  await related.getByTestId('dep-remove').click();
  await expect(related).toHaveCount(0);
  await shot(alex, 'taskpage-blocked');
  // someone closes the blocker
  await command(maria, 'tasks.task.complete', { id: b, done: true });
  await expect(alex.getByTestId('blocked-banner')).toHaveCount(0, { timeout: 3000 });
});

test('three levels: the third has no “Add subtask”; the second has it and adds in place', async () => {
  const root = crypto.randomUUID();
  const mid = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: root, title: 'Plan the festival', projectId: project });
  await command(alex, 'tasks.task.create', { id: mid, title: 'Book the bands', parentId: root });
  await command(alex, 'tasks.task.create', { title: 'Call the headliner', parentId: mid });
  await openTask(alex, 'Plan the festival');
  await alex.getByTestId('task-page-subtasks').locator('[data-title="Book the bands"]').getByTestId('row-key').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Book the bands');
  await expect(alex.getByTestId('task-crumbs')).toContainText('Plan the festival');
  await expect(alex.getByTestId('subtask-input')).toBeVisible();
  await alex.getByTestId('subtask-input').fill('Call the opener');
  await alex.getByTestId('subtask-input').press('Enter');
  await expect(alex.getByTestId('task-page-subtasks').locator('[data-title="Call the opener"]')).toBeVisible();
  await expect(alex.getByTestId('subtasks-progress')).toHaveText('0/2');
  await alex.getByTestId('task-page-subtasks').locator('[data-title="Call the headliner"]').getByTestId('row-key').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Call the headliner');
  await expect(alex.getByTestId('subtask-input')).toHaveCount(0);
  await expect(alex.getByTestId('subtask-limit')).toBeVisible();
  await expect(alex.getByTestId('breakdown')).toHaveCount(0);
});

test('Activity shows a status change; ⌘↵ marks the task done; Esc goes back', async () => {
  await command(alex, 'tasks.task.create', { title: 'Paint the fence', projectId: project, description: 'White, two coats.' });
  await openTask(alex, 'Paint the fence');
  await expect(alex.getByTestId('task-activity').locator('[data-activity=created]')).toBeVisible({ timeout: 3000 });
  await alex.locator('[data-tasks-root]').focus();
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(alex.getByTestId('task-status-name')).toHaveText('Done');
  await expect(alex.getByTestId('undo-toast')).toContainText(/^Completed T\w+-\d+/);
  await expect(alex.getByTestId('task-activity').locator('[data-activity=status]')).toContainText('changed the status: To do → Done', { timeout: 3000 });
  // S opens the status picker on this task
  await alex.keyboard.press('s');
  await alex.getByTestId('status-picker').locator('[data-pick]').filter({ hasText: 'To do' }).click();
  await expect(alex.getByTestId('task-status-name')).toHaveText('To do');
  await expect(alex.getByTestId('task-activity').locator('[data-activity=status]')).toHaveCount(2, { timeout: 3000 });
  await shot(alex, 'taskpage-full');
  await alex.keyboard.press('Escape');
  await expect(alex).toHaveURL(new RegExp(`/p/${KEY}/list$`));
});

test('Mark as duplicate → Cancelled, linked to the original; Move to Trash → the page says so; Restore', async () => {
  await command(alex, 'tasks.task.create', { title: 'Paint the gate', projectId: project });
  await openTask(alex, 'Paint the gate');
  await alex.getByTestId('task-menu').click();
  await alex.getByTestId('task-menu-popover').locator('[data-menu=mark-duplicate]').click();
  await alex.getByTestId('duplicate-search').getByTestId('pick-search').fill('Paint the fence');
  await alex.getByTestId('duplicate-search').locator('[data-pick]').first().click();
  await expect(alex.getByTestId('task-status-name')).toHaveText('Cancelled', { timeout: 3000 });
  await expect(alex.getByTestId('duplicate-banner')).toContainText('Duplicate of');
  await alex.getByTestId('duplicate-banner').locator('[data-link]').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Paint the fence');
  await expect(alex.getByTestId('relations').locator('[data-deps=duplicates] [data-dep]')).toHaveCount(1);

  await alex.getByTestId('task-menu').click();
  await alex.getByTestId('task-menu-popover').locator('[data-menu=trash]').click();
  await expect(alex.getByTestId('deleted-banner')).toBeVisible({ timeout: 3000 });
  await alex.getByTestId('task-restore').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Paint the fence', { timeout: 3000 });
  await expect(alex.getByTestId('deleted-banner')).toHaveCount(0);
});

test('a subtask that went to Trash with its parent: the page says so and restores the parent — the subtask comes back', async () => {
  const root = crypto.randomUUID();
  const sub = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: root, title: 'Renovate the kitchen', projectId: project });
  await command(alex, 'tasks.task.create', { id: sub, title: 'Choose the tiles', parentId: root });
  await openTask(alex, 'Renovate the kitchen');
  await alex.getByTestId('task-page-subtasks').locator('[data-title="Choose the tiles"]').getByTestId('row-key').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Choose the tiles');
  const rootKey = (await syncedData<{ key: string }>(alex, root)).key;
  await command(alex, 'tasks.task.delete', { id: root });
  await expect(alex.getByTestId('deleted-banner')).toContainText(`In Trash with its parent ${rootKey}`, { timeout: 5000 });
  await expect(alex.getByTestId('task-page-title')).toHaveText('Choose the tiles');
  await expect(alex.getByTestId('task-restore')).toHaveText(`Restore ${rootKey}`);
  await alex.getByTestId('task-restore').click();
  await expect(alex.getByTestId('deleted-banner')).toHaveCount(0, { timeout: 3000 });
  await expect(alex.getByTestId('task-crumbs')).toContainText('Renovate the kitchen');
});

test('Activity names the edits: a rename, the priority, a ticked checklist item', async () => {
  const id = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id, title: 'Tune the piano', projectId: project, description: '- [ ] call the tuner' });
  await openTask(alex, 'Tune the piano');
  await alex.getByTestId('task-page-title').click();
  await alex.getByTestId('task-page-title-input').fill('Tune the grand piano');
  await alex.getByTestId('task-page-title-input').press('Enter');
  await alex.getByTestId('prop-priority').click();
  await alex.getByTestId('priority-picker').locator('[data-pick=high]').click();
  await alex.getByTestId('task-description').locator('[data-desc-check="0"] input').check();
  const act = alex.getByTestId('task-activity');
  await expect(act.locator('[data-activity=title]')).toContainText('renamed it: “Tune the piano” → “Tune the grand piano”', { timeout: 3000 });
  await expect(act.locator('[data-activity=priority]')).toContainText('none → High');
  await expect(act.locator('[data-activity=description]')).toContainText('ticked “call the tuner”');
});

test('self-check screenshot: a full view with a checklist, subtasks, relations, a file and its history', async () => {
  test.skip(!process.env.KOLES_SHOTS, 'KOLES_SHOTS=1 only');
  const id = crypto.randomUUID();
  const blocker = crypto.randomUUID();
  const me = ((await (await alex.request.get('/v1/me', { headers: { 'x-koles-space': 'acme' } })).json()) as { account: { id: string } }).account.id;
  await command(alex, 'tasks.task.create', { id, title: 'Ship the autumn newsletter', projectId: project, assigneeId: me, priority: 'high', description: 'The **October** issue. Draft in the shared doc, see https://example.test/draft\n- [x] outline\n- [ ] copy\n- [ ] images\nSend on Thursday morning.' });
  await command(alex, 'tasks.task.create', { id: blocker, title: 'Approve the budget', projectId: project });
  await command(alex, 'tasks.dependency.add', { from: blocker, to: id, type: 'blocks' });
  await command(alex, 'tasks.task.create', { title: 'Write the intro', parentId: id });
  await command(alex, 'tasks.task.create', { title: 'Pick the cover photo', parentId: id });
  await openTask(alex, 'Ship the autumn newsletter');
  await alex.getByTestId('attachments').getByTestId('attachment-input').setInputFiles({ name: 'draft-v2.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
  await expect(alex.getByTestId('attachments')).toContainText('draft-v2.txt');
  await alex.getByTestId('prop-when').click();
  await alex.getByTestId('when-picker').locator('[data-preset=Tomorrow]').click();
  await expect(alex.getByTestId('task-activity').locator('[data-activity=dates]')).toBeVisible({ timeout: 3000 });
  await shot(alex, 'taskpage-rich');
});
