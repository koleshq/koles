/**
 * The optimistic path at scale (S0 — ADR 0016, ux-principles: an optimistic change shows in < 50 ms). The local
 * store of Acme is inflated in the browser to 10 000 tasks (spread over 20 projects) plus messages, channels and inbox
 * items — clones of the seeded entities, applied as if the sync stream had brought them — and one task is created from
 * the General list the ordinary way (type, Enter). `optimistic-ms` (the store's `lastOptimisticMs`: from `run` to the
 * next animation frame, i.e. the change rendered and committed) must stay ≤ 50 ms at p95 whatever the store holds.
 *
 * A timing spec: run only with KOLES_PERF=1, alone (the perf stage of `scripts/verify.sh`), never under the load of the
 * full e2e run. `PERF_SIZES=0,1000,5000,10000` measures each size (report only); `PERF_PROFILE=<file>` writes a CPU
 * profile of the samples at the largest size.
 */
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { openProject, row } from './tasks-helpers.ts';

test.skip(!process.env.KOLES_PERF, 'a timing spec: KOLES_PERF=1 (the perf stage of verify.sh)');
test.setTimeout(240_000);

const P95_MS = 50;
const SAMPLES = 15;

/** Grow the local store to `tasks` tasks (plus half as many messages, channels and inbox items by the same ratio). */
async function inflate(p: Page, tasks: number) {
  return p.evaluate((target) => {
    const store = (window as unknown as { __koles: { store: any } }).__koles.store;
    const vis: Map<string, any> = store.visible();
    const all = [...vis.values()];
    const of = (type: string) => all.filter((e) => e.type === type);
    const changes: any[] = [];
    const up = (entity: any) => changes.push({ seq: 0, op: 'upsert', entity });
    // projects: 20 clones of General (their tasks never show on the General list the probe types into)
    let projects = of('tasks.project').filter((e) => String(e.data.key).startsWith('PF'));
    const gen = of('tasks.project').find((e) => e.data.key === 'GEN');
    if (!projects.length) {
      projects = Array.from({ length: 20 }, (_, i) => ({ ...gen, id: crypto.randomUUID(), title: `Perf ${i}`, version: 1, data: { ...gen.data, key: `PF${i}`, name: `Perf ${i}` } }));
      projects.forEach(up);
    }
    const have = of('tasks.task').filter((e) => String(e.data.key).startsWith('PF')).length;
    const tpl = of('tasks.task').find((e) => e.data.projectId === gen.id);
    for (let i = have; i < target; i++) {
      const pr = projects[i % projects.length];
      const key = `${pr.data.key}-${i}`;
      up({ ...tpl, id: crypto.randomUUID(), title: `perf task ${i}`, aclRef: pr.id, version: 1, data: { ...tpl.data, key, title: `perf task ${i}`, projectId: pr.id, parentId: null, deps: [], labelIds: [], rank: `a${String(i).padStart(6, '0')}`, category: i % 3 ? 'todo' : 'done', createdAt: new Date(Date.now() - (target - i) * 1000).toISOString() } });
    }
    // messages, channels and inbox items in proportion: what a busy space also holds
    const grow = (type: string, n: number, patch: (e: any, i: number) => any) => {
      const src = of(type);
      if (!src.length) return;
      const k = src.filter((e) => String(e.title).startsWith('perf ')).length;
      for (let i = k; i < n; i++) up(patch(src[i % src.length], i));
    };
    // messages are lazy (pages): none may be held yet — then a seed one, in a channel's discussion, from the person
    const chan = of('messenger.channel')[0];
    if (!of('core.message').length && chan) {
      const at = new Date(Date.now() - target * 1000).toISOString();
      up({ id: crypto.randomUUID(), type: 'core.message', module: 'core', title: 'perf seed', state: 'open', version: 1, aclRef: chan.aclRef, data: { discussionId: chan.data.discussionId, subjectId: null, parentId: null, authorId: store.session.accountId, createdAt: at, body: 'perf seed' } });
      all.push(changes.at(-1).entity);
    }
    grow('core.message', Math.floor(target / 2), (m, i) => ({ ...m, id: crypto.randomUUID(), title: `perf message ${i}`, version: 1, data: { ...m.data, body: `perf message ${i}`, createdAt: new Date(Date.now() - (target - i) * 1000).toISOString() } }));
    grow('messenger.channel', Math.floor(target / 100), (c, i) => ({ ...c, id: crypto.randomUUID(), title: `perf ${i}`, version: 1, data: { ...c.data, name: `perf-${i}` } }));
    grow('core.inbox_item', Math.floor(target / 10), (x, i) => ({ ...x, id: crypto.randomUUID(), title: `perf ${i}`, version: 1, data: { ...x.data } }));
    store.applyChanges(store.cursor, changes);
    const counts: Record<string, number> = {};
    for (const e of store.visible().values()) counts[e.type] = (counts[e.type] ?? 0) + 1;
    return { total: store.visible().size, counts };
  }, tasks);
}

type Win = { t0: number; ms: number };

/** Create `n` tasks from the General list: the store's `lastOptimisticMs` of each, and when its command ran. */
async function sample(p: Page, n: number, tag: string): Promise<Win[]> {
  const out: Win[] = [];
  for (let i = 0; i < n; i++) {
    const title = `Probe ${tag} ${i} ${Math.random().toString(36).slice(2, 6)}`;
    await p.getByTestId('task-input').fill(title);
    await p.evaluate(() => ((window as unknown as { __koles: { store: any } }).__koles.store.metrics.lastOptimisticMs = null));
    await p.getByTestId('task-input').press('Enter');
    await expect(row(p, title)).toBeVisible();
    const read = () => p.evaluate(() => ({ ms: (window as unknown as { __koles: { store: any } }).__koles.store.metrics.lastOptimisticMs as number | null, t0: (window as unknown as { __t0: number }).__t0 }));
    await expect.poll(async () => (await read()).ms).not.toBeNull();
    out.push((await read()) as Win);
    await p.waitForTimeout(400); // the stream's answer and the cache write settle, as between two real keystrokes
  }
  return out;
}

const pct = (xs: number[], q: number) => xs.toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!;

test('optimistic create of one task stays ≤ 50 ms (p95) with 10 000 tasks in the store', async ({ browser }) => {
  const { page } = await newSession(browser, EMAIL.Alex);
  await expect(page.getByTestId('conn')).toHaveText('online');
  await openProject(page);
  // when the command of a sample ran (the start of what `lastOptimisticMs` measures) — to cut a profile to the windows
  await page.evaluate(() => {
    const w = window as unknown as { __koles: { store: any }; __t0: number };
    const st = w.__koles.store;
    for (const m of ['run', 'runBatch']) {
      const orig = st[m].bind(st);
      st[m] = (...a: unknown[]) => ((w.__t0 = performance.now()), orig(...a));
    }
  });
  const profile = process.env.PERF_PROFILE ? await page.context().newCDPSession(page) : null;
  if (profile) {
    await profile.send('Profiler.enable');
    await profile.send('Profiler.setSamplingInterval', { interval: 100 });
    await profile.send('Profiler.start');
  }
  const sizes = (process.env.PERF_SIZES ?? '10000').split(',').map(Number);
  const windows: Array<Win & { size: number }> = [];
  let last: number[] = [];
  for (const size of sizes) {
    const r = await inflate(page, size);
    await page.waitForTimeout(1000);
    await sample(page, 3, `warm${size}`);
    const got = await sample(page, SAMPLES, String(size));
    windows.push(...got.map((w) => ({ ...w, size })));
    last = got.map((w) => w.ms);
    console.log(`[optimistic] tasks=${size} entities=${r.total} (${Object.entries(r.counts).filter(([, n]) => n >= 50).map(([t, n]) => `${t} ${n}`).join(', ')}) p50=${pct(last, 0.5).toFixed(1)} p95=${pct(last, 0.95).toFixed(1)} max=${Math.max(...last).toFixed(1)} ms`);
  }
  if (profile) {
    // a marker in the profile to align its clock with performance.now(): a busy loop found by its name
    const markAt = await page.evaluate(function __perfMarker() {
      const at = performance.now();
      while (performance.now() < at + 5);
      return at;
    });
    writeFileSync(process.env.PERF_PROFILE!, JSON.stringify((await profile.send('Profiler.stop')).profile));
    writeFileSync(`${process.env.PERF_PROFILE}.windows.json`, JSON.stringify({ markAt, windows }));
  }
  expect(pct(last, 0.95)).toBeLessThanOrEqual(P95_MS);
});
