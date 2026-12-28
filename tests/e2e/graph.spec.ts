/**
 * The graph in a real browser, two people (ADR 0018 §1): a relation reaches only whoever sees both its ends —
 * Maria gets it live the moment Alex lets her see the private end; link → undo removes it for both. Pages: the store
 * reads a slice back with a cursor (`loadPage`). No UI draws relations yet (K3/T1) — the specs drive the shell's
 * `window.__koles.store` dev hook, the same store `useRelations` / `usePage` read.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

type Rel = { id: string; type: string; fromId: string; toId: string };
type Store = {
  visible(): Map<string, { id: string; type: string; title: string }>;
  runBatch(steps: Array<{ command: string; input: unknown }>): Promise<{ txId: string; results: unknown[] }> & { txId: string };
  undo(txId: string): Promise<{ undone: unknown[]; conflicts: unknown[] }>;
  relationsOf(id: string, type?: string): Rel[];
  loadPage(q: { type?: string; aclRef?: string; parent?: string }, o?: { limit?: number }): Promise<{ ids: string[]; next: string | null }>;
  pageItems(q: { type?: string }): Array<{ id: string }>;
  session: { accountId: string };
};
type Hooks = { __koles: { store: Store } };

let alex: Page, maria: Page;
let made: { task: string; project: string } | null = null;

const relationsOf = (p: Page, id: string) => p.evaluate((x) => (window as unknown as Hooks).__koles.store.relationsOf(x).map((r) => r.id), id);
const sees = (p: Page, id: string) => p.evaluate((x) => (window as unknown as Hooks).__koles.store.visible().has(x), id);

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(p.getByTestId('conn')).toHaveText('online');
  }
});

test.afterAll(async () => {
  if (!made) return;
  await alex.evaluate(
    (m) =>
      (window as unknown as Hooks).__koles.store.runBatch([
        { command: 'tasks.task.delete', input: { id: m.task } },
        { command: 'tasks.project.delete', input: { id: m.project } },
      ]),
    made,
  );
});

test('a relation is visible only with both ends: Maria gets it live when she may see the private end; link → undo removes it for both', async () => {
  const ids = await alex.evaluate(async () => {
    const store = (window as unknown as Hooks).__koles.store;
    const general = [...store.visible().values()].find((e) => e.type === 'tasks.project' && e.title === 'General')!;
    const task = crypto.randomUUID();
    const project = crypto.randomUUID();
    await store.runBatch([
      { command: 'tasks.task.create', input: { id: task, title: 'Graph e2e public task', projectId: general.id } },
      { command: 'tasks.project.create', input: { id: project, name: 'Graph e2e private', isPrivate: true } },
    ]);
    const link = store.runBatch([{ command: 'core.relation.link', input: { type: 'core.related', fromId: task, toId: project } }]);
    const done = await link;
    return { task, project, txId: link.txId, rel: (done.results[0] as { id: string }).id };
  });
  made = { task: ids.task, project: ids.project };

  await expect.poll(() => relationsOf(alex, ids.task)).toEqual([ids.rel]);
  // Maria sees the task, not the private project — so not the relation either
  await expect.poll(() => sees(maria, ids.task)).toBe(true);
  expect(await sees(maria, ids.project)).toBe(false);
  await maria.waitForTimeout(500); // the stream has had time to deliver the link, if it were to
  expect(await relationsOf(maria, ids.task)).toEqual([]);

  // Alex adds Maria to the private project: the project and the relation reach her live
  const [alexId, mariaId] = await Promise.all([alex, maria].map((p) => p.evaluate(() => (window as unknown as Hooks).__koles.store.session.accountId)));
  await alex.evaluate(({ project, members }) => (window as unknown as Hooks).__koles.store.runBatch([{ command: 'tasks.project.update', input: { id: project, memberIds: members } }]), {
    project: ids.project,
    members: [alexId!, mariaId!],
  });
  await expect.poll(() => sees(maria, ids.project)).toBe(true);
  await expect.poll(() => relationsOf(maria, ids.task)).toEqual([ids.rel]);

  // undo of the link batch: gone for both
  const undone = await alex.evaluate((txId) => (window as unknown as Hooks).__koles.store.undo(txId), ids.txId);
  expect(undone.conflicts).toEqual([]);
  await expect.poll(() => relationsOf(alex, ids.task)).toEqual([]);
  await expect.poll(() => relationsOf(maria, ids.task)).toEqual([]);
});

test('pages: loadPage reads a slice back with a cursor, without duplicates', async () => {
  const r = await maria.evaluate(async () => {
    const store = (window as unknown as Hooks).__koles.store;
    const q = { type: 'tasks.task' };
    const a = await store.loadPage(q, { limit: 2 });
    const first = a.ids.length;
    const b = await store.loadPage(q, { limit: 2 });
    return { first, second: b.ids.length, distinct: new Set(b.ids).size, items: store.pageItems(q).length };
  });
  expect(r.first).toBe(2);
  expect(r.second).toBe(4);
  expect(r.distinct).toBe(4);
  expect(r.items).toBeGreaterThanOrEqual(4);
});
