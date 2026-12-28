/**
 * AI v1 in a real browser (K5, ADR 0018 §4, ADR 0011) on the dev discussion screen `/<space>/dev/discussion/<id>` (dev
 * builds), until the messenger's own AI panel (M3): an answer with citations — shared (only what everyone in the discussion
 * may read, with the notice and the source badge) and personal (the caller's rights); a click on a citation opens its source
 * (the message in the feed, a task in tasks); the catch-up of the discussion; extraction from a message → the plan screen →
 * Apply → the tasks exist → Undo. The server runs the fake provider (no key), so every answer is deterministic.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
const RUN = Math.random().toString(36).slice(2, 7);
const WORD = `zeph${RUN}`; // one word only this run's objects contain
let room = ''; // a discussion of the whole space (Alex, Maria)
let secretTask = ''; // a task of Alex's private project — Maria cannot read it
let said = ''; // Alex's message in the room
let ask2 = ''; // Maria's request to Alex

const url = (id: string) => `/acme/dev/discussion/${id}`;
const msg = (p: Page, text: string) => p.getByTestId('feed').getByTestId('message').filter({ hasText: text }).first();

async function openRoom(p: Page) {
  await p.goto(url(room));
  await expect(p.getByTestId('conn')).toHaveText('online');
  await expect(p.getByTestId('discussion')).toBeVisible();
}

/** Commands through the page's store (the same bus the UI uses). */
async function run(p: Page, steps: Array<{ command: string; input: Record<string, unknown> }>) {
  await p.evaluate(async (s) => void (await window.__koles!.store.runBatch(s)), steps);
}

async function post(p: Page, body: string): Promise<string> {
  const id = await p.evaluate(() => crypto.randomUUID());
  await run(p, [{ command: 'core.message.post', input: { id, discussionId: room, body } }]);
  return id;
}

async function ask(p: Page, question: string, shared: boolean) {
  if (!(await p.getByTestId('dev-ai-question').isVisible())) await p.getByTestId('dev-ai-ask').click();
  await p.getByTestId('dev-ai-question').fill(question);
  const box = p.getByTestId('dev-ai-shared');
  if ((await box.isChecked()) !== shared) await box.click();
  await p.getByTestId('dev-ai-submit').click();
  await expect(p.getByTestId('ai-answer')).toHaveAttribute('data-shared', String(shared));
  return p.getByTestId('ai-answer');
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect(p.getByTestId('conn')).toHaveText('online');
  const ids = await alex.evaluate(() => ({ room: crypto.randomUUID(), project: crypto.randomUUID(), task: crypto.randomUUID() }));
  room = ids.room;
  secretTask = ids.task;
  await run(alex, [
    { command: 'core.discussion.create', input: { id: room, title: `AI room ${RUN}`, audience: null } },
    { command: 'tasks.project.create', input: { id: ids.project, name: `Secret ${RUN}`, isPrivate: true } },
    { command: 'tasks.task.create', input: { id: secretTask, title: `The ${WORD} budget for investors`, projectId: ids.project } },
  ]);
  said = await post(alex, `The ${WORD} launch moved to Friday. The budget review follows next week.`);
  await openRoom(alex);
  await openRoom(maria);
});

test('shared answer: cites the message, never Alex’s private task; notice and source badge shown', async () => {
  const answer = await ask(alex, `${WORD} budget launch`, true);
  await expect(answer).toHaveAttribute('data-found', 'true');
  await expect(alex.getByTestId('ai-shared-notice')).toHaveText(/visible to everyone · answers within shared access of channel members/);
  await expect(alex.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake');
  await expect(answer.locator(`[data-testid="ai-citation"][data-message="${said}"]`)).toBeVisible();
  await expect(answer.locator(`[data-testid="ai-citation"][data-entity="${secretTask}"]`)).toHaveCount(0);
  await expect(answer).not.toContainText('investors');
  // Deterministic: the same question gives the same text.
  const first = await alex.getByTestId('ai-answer-text').textContent();
  await ask(alex, `${WORD} budget launch`, true);
  await expect(alex.getByTestId('ai-answer-text')).toHaveText(first!);
});

test('a click on the message citation scrolls to that message in the feed and marks it', async () => {
  await alex.getByTestId('ai-answer').locator(`[data-testid="ai-citation"][data-message="${said}"]`).click();
  await expect(alex.locator(`[data-testid="feed"] [data-msg="${said}"]`)).toHaveAttribute('data-cited', 'true');
});

test('personal answer (not shared): Alex’s own rights — the private task is cited and opens in tasks', async () => {
  const answer = await ask(alex, `${WORD} budget launch`, false);
  await expect(alex.getByTestId('ai-shared-notice')).toHaveCount(0);
  const task = answer.locator(`[data-testid="ai-citation"][data-entity="${secretTask}"]`);
  await expect(task).toBeVisible();
  await task.click();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\//);
  await openRoom(alex);
});

test('Maria asking the same in the room sees only what both may read; “not found” when nothing is', async () => {
  const answer = await ask(maria, `${WORD} budget launch`, true);
  await expect(answer.locator(`[data-testid="ai-citation"][data-message="${said}"]`)).toBeVisible();
  await expect(answer.locator(`[data-testid="ai-citation"][data-entity="${secretTask}"]`)).toHaveCount(0);
  const none = await ask(maria, `xylo${RUN}`, true);
  await expect(none).toHaveAttribute('data-found', 'false');
  await expect(none.getByTestId('ai-citation')).toHaveCount(0);
  await expect(none).toContainText('couldn’t find anything');
});

test('catch-up: Maria’s request to Alex is a point that cites it; the point opens the message', async () => {
  ask2 = await post(maria, 'Alex, can you review the pricing page by Friday? We also need to update the changelog before the release.');
  await post(maria, 'Deploy went fine overnight, 3 services updated.');
  await post(maria, 'thanks');
  await expect(msg(alex, 'review the pricing page')).toBeVisible();
  await alex.getByTestId('dev-ai-catchup').click();
  const panel = alex.getByTestId('dev-catchup');
  await expect(panel).toContainText('Maria asks you: Can you review the pricing page by Friday?');
  await expect(panel.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake');
  const point = panel.locator(`[data-testid="ai-citation"][data-message="${ask2}"]`);
  await expect(point).toBeVisible();
  await point.click();
  await expect(alex.locator(`[data-testid="feed"] [data-msg="${ask2}"]`)).toHaveAttribute('data-cited', 'true');
});

test('extract from a message → plan (2 tasks) → Apply → the tasks exist → Undo removes both', async () => {
  const row = msg(alex, 'review the pricing page');
  await row.hover();
  await row.getByTestId('message-more').click();
  await alex.getByTestId('message-slot-action').filter({ hasText: 'Extract tasks (AI)' }).click();
  const plan = alex.getByTestId('ai-plan');
  await expect(plan).toHaveAttribute('data-state', 'plan');
  await expect(plan.getByTestId('ai-step')).toHaveCount(2);
  await expect(plan.getByTestId('ai-step').nth(0)).toContainText('Create task “Review the pricing page”');
  await expect(plan.getByTestId('ai-step').nth(0)).toContainText('for Alex');
  await expect(plan.getByTestId('ai-step').nth(1)).toContainText('Update the changelog');
  await alex.getByTestId('ai-apply').click();
  await expect(alex.getByTestId('undo-toast')).toHaveText(/Applied AI plan · 2 steps/);
  const titles = () =>
    alex.evaluate(() =>
      [...window.__koles!.store.visible().values()]
        .filter((e) => e.type === 'tasks.task')
        .map((e) => e.title)
        .filter((t) => t === 'Review the pricing page' || t === 'Update the changelog'),
    );
  await expect.poll(titles).toHaveLength(2);
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 2 changes');
  await expect.poll(titles).toHaveLength(0);
});
