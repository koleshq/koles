/**
 * Client core for the tasks views (ADR 0017 §3–4) in a real browser:
 *   (a) a module's subpath `/acme/m/tasks/foo?x=1` — `useModulePath()` sees `['foo']` and `{x: '1'}`, navigate / replace /
 *       Back / Forward / reload, the module stays mounted, it cannot leave its subtree;
 *   (b) `runBatch` of 3 steps — one request, all predictions at once, live for the second person, one ⌘Z undoes all 3;
 *       sent while offline — applied once after the network returns; undone while still queued — never sent; 101 → error;
 *   (c) a batch the server refuses (a step on an object the person may not touch) — every prediction rolls back;
 *   (d) the data epoch — after the space's data is recreated (dev reset) an open tab and a reloaded cache drop the old life.
 * `window.__koles` (store), `__kolesModulePath` and `__kolesUndo` are the shell's dev hooks.
 */
import { expect, test, type Page, type Response } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { openProject, openScreen, row } from './tasks-helpers.ts';

type Entity = { id: string; type: string; title: string; data: Record<string, unknown> };
type Store = {
  visible(): Map<string, Entity>;
  runBatch(steps: Array<{ command: string; input: unknown }>): Promise<{ txId: string; replayed?: boolean }> & { txId: string };
  undo(txId: string): Promise<{ undoTxId: string | null; undone: unknown[]; conflicts: unknown[] }>;
  run(command: string, input: unknown): string;
  pending: unknown[];
  epoch: string | null;
  cursor: number;
  session: { accountId: string; tenantId: string };
};
type ModulePath = { segments: string[]; search: Record<string, string>; navigate(sub: string, o?: { replace?: boolean }): void; href(sub: string): string };
type Hooks = {
  __koles: { store: Store };
  __kolesModulePath: ModulePath;
  __kolesUndo: { toast: { show(txId: string, label: string, applied?: Promise<unknown>): void }; chunk<T>(xs: T[], size?: number): T[][] };
  __t: Record<string, unknown>;
  __noReload?: number;
};

const probe = (p: Page) => p.getByTestId('module-path');

/** Requests to the command endpoints that reached the server (answered) from now on. */
function recorder(p: Page) {
  const seen: string[] = [];
  const on = (r: Response) => {
    const u = new URL(r.url());
    if (r.request().method() === 'POST' && /^\/v1\/(batch|undo|commands\/)/.test(u.pathname)) seen.push(u.pathname);
  };
  p.on('response', on);
  return { seen, stop: () => p.off('response', on) };
}

let alex: Page, maria: Page;

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(p.getByTestId('conn')).toHaveText('online');
  }
  await openProject(maria); // General — where the batches below put their tasks
  await maria.evaluate(() => ((window as unknown as Hooks).__noReload = 1));
});

test('(a) a module subpath: /acme/m/tasks/foo?x=1 → useModulePath sees [foo] and {x:1}; navigate, replace, Back, Forward, reload', async () => {
  await alex.goto('/acme/m/tasks/foo?x=1');
  await expect(alex.getByTestId('task-input')).toBeVisible(); // the module's own screen, not “not found”
  await expect(probe(alex)).toHaveAttribute('data-segments', '["foo"]');
  await expect(probe(alex)).toHaveAttribute('data-search', '{"x":"1"}');
  await expect(alex.getByTestId('nav-tasks')).toHaveClass(/active/);

  // navigate inside the module: path + query change, the module's screen is not remounted (the field keeps its text)
  await alex.getByTestId('task-input').fill('still here');
  await alex.evaluate(() => (window as unknown as Hooks).__kolesModulePath.navigate('bar/baz qux?y=2'));
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/bar\/baz%20qux\?y=2$/);
  await expect(probe(alex)).toHaveAttribute('data-segments', '["bar","baz qux"]');
  await expect(probe(alex)).toHaveAttribute('data-search', '{"y":"2"}');
  await expect(alex.getByTestId('task-input')).toHaveValue('still here');

  await alex.goBack();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/foo\?x=1$/);
  await expect(probe(alex)).toHaveAttribute('data-segments', '["foo"]');
  await alex.goForward();
  await expect(probe(alex)).toHaveAttribute('data-segments', '["bar","baz qux"]');

  // replace: no new history entry — Back skips it
  await alex.evaluate(() => (window as unknown as Hooks).__kolesModulePath.navigate('replaced', { replace: true }));
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/replaced$/);
  await alex.goBack();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/foo\?x=1$/);

  // links: href is the full URL; a module cannot leave its subtree
  const hrefs = await alex.evaluate(() => {
    const p = (window as unknown as Hooks).__kolesModulePath;
    const refused = ['../settings/members', 'a/../../x', 'https://evil.test/', '//evil.test/x', 'a\\b'].map((s) => {
      try {
        p.href(s);
        return `allowed ${s}`;
      } catch {
        return 'refused';
      }
    });
    return { task: p.href('task/KOL-12'), root: p.href('/today?sort=due'), home: p.href(''), refused };
  });
  expect(hrefs).toEqual({ task: '/acme/m/tasks/task/KOL-12', root: '/acme/m/tasks/today?sort=due', home: '/acme/m/tasks', refused: Array(5).fill('refused') });
  await alex.goto(hrefs.task); // a link survives a reload
  await expect(probe(alex)).toHaveAttribute('data-segments', '["task","KOL-12"]');
  await alex.reload();
  await expect(probe(alex)).toHaveAttribute('data-segments', '["task","KOL-12"]');
  await expect(alex.getByTestId('task-input')).toBeVisible();

  await alex.evaluate(() => (window as unknown as Hooks).__kolesModulePath.navigate(''));
  await expect(alex).toHaveURL(/\/acme\/m\/tasks$/);
  await expect(probe(alex)).toHaveAttribute('data-segments', '[]');
  await expect(alex.getByTestId('conn')).toHaveText('online');
});

test('(b) runBatch of 3 steps: one request, predictions at once, live for Maria; one ⌘Z undoes all 3 for both', async () => {
  await openProject(alex);
  const rec = recorder(alex);
  const titles = ['Batch alpha', 'Batch beta', 'Batch gamma'];
  const at = await alex.evaluate((names) => {
    const store = (window as unknown as Hooks).__koles.store;
    const general = [...store.visible().values()].find((e) => e.type === 'tasks.project' && e.title === 'General')!;
    const ids = names.map(() => crypto.randomUUID());
    const h = store.runBatch(ids.map((id, i) => ({ command: 'tasks.task.create', input: { id, title: names[i], projectId: general.id } })));
    const now = ids.every((id) => store.visible().has(id)); // all three predictions, synchronously
    (window as unknown as Hooks).__t = { txId: h.txId, done: h };
    (window as unknown as Hooks).__kolesUndo.toast.show(h.txId, 'Created 3 tasks', h);
    return { txId: h.txId, now, pending: store.pending.length };
  }, titles);
  expect(at.now).toBe(true);
  expect(at.pending).toBe(1); // one queue item for the whole batch
  for (const t of titles) {
    await expect(row(alex, t)).toBeVisible();
    await expect(row(maria, t)).toBeVisible({ timeout: 3000 });
  }
  const done = await alex.evaluate(async () => (await ((window as unknown as Hooks).__t.done as Promise<{ txId: string; replayed?: boolean }>)) as unknown);
  expect(done).toMatchObject({ txId: at.txId });
  expect(rec.seen).toEqual(['/v1/batch']);

  // ⌘Z outside a field → the shared undo toast undoes the whole batch; not optimistic: it waits for the server + sync
  await expect(alex.getByTestId('undo-toast')).toHaveText(/^Created 3 tasks/);
  await alex.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 3 changes');
  for (const t of titles) {
    await expect(row(alex, t)).toHaveCount(0);
    await expect(row(maria, t)).toHaveCount(0, { timeout: 3000 });
  }
  expect(rec.seen).toEqual(['/v1/batch', '/v1/undo']);
  rec.stop();
  expect(await maria.evaluate(() => (window as unknown as Hooks).__noReload)).toBe(1);
});

test('(b) offline: a batch waits in the queue and is applied once when the network returns; undone while queued — never sent', async () => {
  const rec = recorder(alex);
  const ctx = alex.context();
  await ctx.setOffline(true);
  const ids = await alex.evaluate(() => {
    const store = (window as unknown as Hooks).__koles.store;
    const general = [...store.visible().values()].find((e) => e.type === 'tasks.project' && e.title === 'General')!;
    const mk = (title: string) => ({ command: 'tasks.task.create', input: { id: crypto.randomUUID(), title, projectId: general.id } });
    const kept = store.runBatch([mk('Offline one'), mk('Offline two')]);
    const dropped = store.runBatch([mk('Never sent')]);
    (window as unknown as Hooks).__t = { kept, dropped: dropped.catch((e: { code: string }) => e.code) };
    return { kept: kept.txId, dropped: dropped.txId };
  });
  await expect(row(alex, 'Never sent')).toBeVisible();
  const local = await alex.evaluate(async (txId) => (window as unknown as Hooks).__koles.store.undo(txId), ids.dropped);
  expect(local).toMatchObject({ undoTxId: null, conflicts: [] });
  expect(local.undone).toHaveLength(1);
  await expect(row(alex, 'Never sent')).toHaveCount(0);
  expect(await alex.evaluate(async () => (window as unknown as Hooks).__t.dropped)).toBe('undone');

  await expect(alex.getByTestId('conn')).toHaveText('offline'); // the batch's request failed: the store knows it is offline
  await ctx.setOffline(false);
  await alex.evaluate(() => (window as unknown as { __koles: { drop(): void } }).__koles.drop()); // the socket comes back as after a blip
  await expect(alex.getByTestId('conn')).toHaveText('online', { timeout: 15_000 });
  for (const t of ['Offline one', 'Offline two']) await expect(row(maria, t)).toHaveCount(1, { timeout: 5000 });
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  await expect(row(maria, 'Never sent')).toHaveCount(0);
  // applied exactly once (the attempts that failed offline never reached the server; a resend would replay)
  expect(rec.seen.filter((x) => x === '/v1/batch')).toHaveLength(1);
  await alex.evaluate(async (txId) => (window as unknown as Hooks).__koles.store.undo(txId), ids.kept);
  for (const t of ['Offline one', 'Offline two']) await expect(row(maria, t)).toHaveCount(0, { timeout: 5000 });
  rec.stop();
});

test('(b) more than 100 steps is refused before any prediction or request; chunk() splits by 100', async () => {
  const rec = recorder(alex);
  const r = await alex.evaluate(() => {
    const store = (window as unknown as Hooks).__koles.store;
    const steps = Array.from({ length: 101 }, (_, i) => ({ command: 'tasks.task.create', input: { id: crypto.randomUUID(), title: `Too many ${i}` } }));
    const before = store.pending.length;
    let error = '';
    try {
      void store.runBatch(steps);
    } catch (e) {
      error = (e as Error).message;
    }
    return { error, queued: store.pending.length - before, sizes: (window as unknown as Hooks).__kolesUndo.chunk(Array.from({ length: 250 }, (_, i) => i)).map((c) => c.length) };
  });
  expect(r.error).toMatch(/at most 100 steps/);
  expect(r.queued).toBe(0);
  expect(r.sizes).toEqual([100, 100, 50]);
  await expect(row(alex, 'Too many 0')).toHaveCount(0);
  expect(rec.seen).toEqual([]);
  rec.stop();
});

test('(c) a batch the server refuses (a step on Alex’s private task) — every prediction of it rolls back, nothing is written', async () => {
  // Alex's private task: Maria may not see or change it
  const secret = await alex.evaluate(() => {
    const id = crypto.randomUUID();
    (window as unknown as Hooks).__koles.store.run('tasks.task.create', { id, title: 'Alex private', projectId: null });
    return id;
  });
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  const r = await maria.evaluate(async (privateId) => {
    const store = (window as unknown as Hooks).__koles.store;
    const general = [...store.visible().values()].find((e) => e.type === 'tasks.project' && e.title === 'General')!;
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const h = store.runBatch([
      { command: 'tasks.task.create', input: { id: a, title: 'Refused alpha', projectId: general.id } },
      { command: 'tasks.task.create', input: { id: b, title: 'Refused beta', projectId: general.id } },
      { command: 'tasks.task.update', input: { id: privateId, title: 'Maria was here' } },
    ]);
    const shown = store.visible().has(a) && store.visible().has(b);
    const error = await h.then(
      () => null,
      (e: { status: number; code: string; message: string }) => ({ status: e.status, code: e.code, message: e.message }),
    );
    return { shown, error, after: store.visible().has(a) || store.visible().has(b), pending: store.pending.length };
  }, secret);
  expect(r.shown).toBe(true);
  expect(r.error).not.toBeNull();
  expect(r.error!.message).toMatch(/step 3 \(tasks\.task\.update\)/);
  expect(r.after).toBe(false);
  expect(r.pending).toBe(0);
  await expect(maria.getByTestId('toast')).toContainText('rolled back');
  for (const t of ['Refused alpha', 'Refused beta']) {
    await expect(row(maria, t)).toHaveCount(0);
    await expect(row(alex, t)).toHaveCount(0);
  }
  await openScreen(alex, 'mine'); // a task without a project is in its creator's My tasks
  await expect(row(alex, 'Alex private')).toBeVisible(); // untouched
});

test('(d) epoch: the space’s data recreated on the server → an open tab and a reloaded cache both drop the old life', async ({ browser }) => {
  // A space of its own, so the reset touches no other scenario's data.
  const { page: eve, ctx } = await newSession(browser, 'eve@epoch.test');
  await eve.getByTestId('space-name-input').fill('Epoch Lab');
  await eve.getByTestId('space-create').click();
  await expect(eve).toHaveURL(/\/epoch-lab\/m\/tasks$/);
  await expect(eve.getByTestId('conn')).toHaveText('online');
  const reset = async () => {
    const r = await eve.request.post('/v1/dev/reset-space', { headers: { 'x-koles-space': 'epoch-lab' } });
    expect(r.ok()).toBe(true);
    return ((await r.json()) as { epoch: string }).epoch;
  };
  const add = async (title: string) => {
    await eve.getByTestId('task-input').fill(title);
    await eve.getByTestId('task-input').press('Enter');
    await expect(row(eve, title)).toBeVisible();
    await expect(eve.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  };
  /** What the IndexedDB cache of this account × space holds. */
  const cached = () =>
    eve.evaluate(async () => {
      const { accountId, tenantId } = (window as unknown as Hooks).__koles.store.session;
      const db = await new Promise<IDBDatabase>((ok, ko) => {
        const r = indexedDB.open(`koles:${accountId}:${tenantId}`);
        r.addEventListener('success', () => ok(r.result));
        r.addEventListener('error', () => ko(r.error));
      });
      const state = await new Promise<{ epoch?: string; entities: Entity[] } | undefined>((ok, ko) => {
        const r = db.transaction('kv').objectStore('kv').get('state');
        r.addEventListener('success', () => ok(r.result as never));
        r.addEventListener('error', () => ko(r.error));
      });
      db.close();
      return { epoch: state?.epoch ?? null, titles: (state?.entities ?? []).map((e) => e.title) };
    });

  // 1. an open tab: the reset reaches it live (resync → a snapshot of another epoch → the cache is replaced)
  await add('Old life task');
  const epoch0 = await eve.evaluate(() => (window as unknown as Hooks).__koles.store.epoch);
  await eve.evaluate(() => ((window as unknown as Hooks).__noReload = 1));
  const epoch1 = await reset();
  expect(epoch1).not.toBe(epoch0);
  await expect(row(eve, 'Old life task')).toHaveCount(0, { timeout: 5000 });
  await expect.poll(() => eve.evaluate(() => (window as unknown as Hooks).__koles.store.epoch)).toBe(epoch1);
  expect(await eve.evaluate(() => (window as unknown as Hooks).__noReload)).toBe(1);
  await add('Second life task'); // the space works on in the new life (General was seeded again)

  // 2. a closed tab: its IndexedDB still holds the old life; on the next start the server says `reset`
  await expect.poll(async () => (await cached()).titles).toContain('Second life task');
  await eve.goto('about:blank');
  const epoch2 = await reset();
  await eve.goto('/epoch-lab/m/tasks');
  await expect(eve.getByTestId('conn')).toHaveText('online');
  await expect(row(eve, 'Second life task')).toHaveCount(0, { timeout: 5000 });
  await expect.poll(() => eve.evaluate(() => (window as unknown as Hooks).__koles.store.epoch)).toBe(epoch2);
  await expect.poll(async () => cached(), { timeout: 5000 }).toMatchObject({ epoch: epoch2 });
  expect((await cached()).titles).not.toContain('Second life task');
  await add('Third life task');
  await eve.reload(); // the new cache survives a reload as it is
  await expect(row(eve, 'Third life task')).toBeVisible();
  await ctx.close();
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria]) await p?.context().close();
});
