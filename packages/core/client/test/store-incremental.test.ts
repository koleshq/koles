/**
 * The store's visible state is brought up to date by what changed: the optimistic path of one command touches
 * the changed entities, not the whole store. Proved by behaviour (predictions, confirmations, rollbacks, deletions, a
 * snapshot) and by what the readers of other types see — the same array, the same version — and, under KOLES_PERF, by
 * time: one command over 10 000 tasks costs about what it costs over 1 000.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SyncStore, type ClientEntity, type ClientRelation, type Predictor } from '../src/store.ts';

const ME = '00000000-0000-4000-8000-00000000a1e0';
const ent = (id: string, type: string, data: Record<string, unknown> = {}, version = 1): ClientEntity => ({ id, type, module: type.split('.')[0]!, title: typeof data.title === 'string' ? data.title : id, state: 'open', data, version });
const rel = (id: string, fromId: string, toId: string): ClientRelation => ({ id, type: 'core.related', fromId, toId, meta: null, createdBy: ME, createdAt: '2026-09-29T00:00:00.000Z' });

const create: Predictor = (i: { id: string; title: string }, ctx) => [{ op: 'upsert', entity: { ...ent(i.id, 't.task', { title: i.title, createdAt: ctx.now }, 0) } }];
const rename: Predictor = (i: { id: string; title: string }, ctx) => {
  const cur = ctx.get(i.id);
  return cur ? [{ op: 'upsert', entity: { ...cur, title: i.title, data: { ...cur.data, title: i.title } } }] : [];
};
const remove: Predictor = (i: { id: string }) => [{ op: 'delete', id: i.id }];

let seq = 0;
function storeWith(entities: ClientEntity[]) {
  const s = new SyncStore({ accountId: ME, tenantId: 't', space: 'acme' });
  s.registerPredictors({ 't.create': create, 't.rename': rename, 't.remove': remove });
  s.applyChanges(0, entities.map((entity) => ({ seq: ++seq, op: 'upsert' as const, entity })));
  return s;
}
const tasks = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ent(`task-${from + i}`, 't.task', { title: `Task ${from + i}` }));

// `run` sends in the background and measures on the next frame: neither happens in these tests
const realFetch = globalThis.fetch;
const realRaf = globalThis.requestAnimationFrame;
beforeAll(() => {
  globalThis.fetch = () => new Promise(() => {});
  globalThis.requestAnimationFrame = () => 0;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  globalThis.requestAnimationFrame = realRaf;
});

describe('incremental visible state', () => {
  it('a prediction shows at once; readers of other types keep their array and version', () => {
    const s = storeWith([...tasks(3), ent('note-1', 't.note')]);
    const notes = s.entitiesOf('t.note');
    const noteVer = s.typeVersion('t.note');
    const taskVer = s.typeVersion('t.task');
    s.run('t.create', { id: 'new-1', title: 'New' });
    expect(s.visible().get('new-1')?.title).toBe('New');
    expect(s.entitiesOf('t.task').map((e) => e.id)).toEqual(['task-0', 'task-1', 'task-2', 'new-1']);
    expect(s.typeVersion('t.task')).toBeGreaterThan(taskVer);
    expect(s.entitiesOf('t.note')).toBe(notes);
    expect(s.typeVersion('t.note')).toBe(noteVer);
  });

  it('an unchanged type keeps its array while another one changes; the changed one gets a new array once', () => {
    const s = storeWith(tasks(2));
    const a = s.entitiesOf('t.task');
    expect(s.entitiesOf('t.task')).toBe(a);
    s.applyChanges(10, [{ seq: 10, op: 'upsert', entity: ent('note-1', 't.note') }]);
    expect(s.entitiesOf('t.task')).toBe(a);
    s.applyChanges(11, [{ seq: 11, op: 'upsert', entity: ent('task-0', 't.task', { title: 'Renamed' }, 2) }]);
    const b = s.entitiesOf('t.task');
    expect(b).not.toBe(a);
    expect(b[0]!.title).toBe('Renamed');
    expect(s.entitiesOf('t.task')).toBe(b);
  });

  it('the server snapshot replaces the prediction; a re-run prediction that draws the same entity is no change', () => {
    const s = storeWith(tasks(1));
    s.run('t.rename', { id: 'task-0', title: 'Soon' });
    const predicted = s.visible().get('task-0');
    expect(predicted?.title).toBe('Soon');
    const v = s.typeVersion('t.task');
    // an unrelated change re-runs the queue's predictions: the same entity, the same object, no new version
    s.applyChanges(20, [{ seq: 20, op: 'upsert', entity: ent('note-1', 't.note') }]);
    expect(s.visible().get('task-0')).toBe(predicted);
    expect(s.typeVersion('t.task')).toBe(v);
    // the confirmation: acked, then the stream brings the snapshot
    s.pending[0]!.status = 'acked';
    s.pending[0]!.ackSeq = 21;
    s.applyChanges(21, [{ seq: 21, op: 'upsert', entity: ent('task-0', 't.task', { title: 'Soon' }, 2) }]);
    expect(s.pending).toHaveLength(0);
    expect(s.visible().get('task-0')?.version).toBe(2);
  });

  it('a refused command rolls its prediction back; a predicted delete hides and a rollback restores', () => {
    const s = storeWith(tasks(2));
    s.pending.push({ key: 'k1', command: 't.remove', input: { id: 'task-1' }, at: Date.now(), status: 'queued' });
    expect(s.visible().has('task-1')).toBe(false);
    expect(s.entitiesOf('t.task').map((e) => e.id)).toEqual(['task-0']);
    s.pending = [];
    expect(s.visible().get('task-1')?.title).toBe('Task 1');
    expect(s.entitiesOf('t.task')).toHaveLength(2);
  });

  it('a delete from the stream, a snapshot and a changed type all show', () => {
    const s = storeWith([...tasks(2), ent('x', 't.task')]);
    s.applyChanges(30, [{ seq: 30, op: 'delete', id: 'task-0', type: 't.task' }]);
    expect(s.visible().has('task-0')).toBe(false);
    s.applyChanges(31, [{ seq: 31, op: 'upsert', entity: ent('x', 't.note', {}, 2) }]); // an entity changes its type
    expect(s.entitiesOf('t.task').map((e) => e.id)).toEqual(['task-1']);
    expect(s.entitiesOf('t.note').map((e) => e.id)).toEqual(['x']);
  });

  it('a predictor that reads the store while the queue is predicted sees the last state (no recursion)', () => {
    const s = storeWith(tasks(1));
    let seen = -1;
    s.registerPredictors({ 't.count': () => ((seen = s.visible().size), []) });
    s.run('t.count', {});
    expect(s.visible().size).toBe(1);
    expect(seen).toBe(1);
  });

  it('relations: by either end, gone with their entity; their version moves only when they change', () => {
    const s = storeWith(tasks(3));
    s.applyChanges(40, [
      { seq: 40, op: 'link', relation: rel('r1', 'task-0', 'task-1') },
      { seq: 41, op: 'link', relation: rel('r2', 'task-1', 'task-2') },
    ]);
    expect(s.relationsOf('task-1').map((r) => r.id)).toEqual(['r1', 'r2']);
    const rv = s.relationsVersion();
    s.run('t.create', { id: 'n', title: 'N' });
    expect(s.relationsVersion()).toBe(rv);
    s.applyChanges(42, [{ seq: 42, op: 'delete', id: 'task-2', type: 't.task' }]);
    expect(s.relationsOf('task-1').map((r) => r.id)).toEqual(['r1']);
    expect(s.relationsVersion()).toBeGreaterThan(rv);
  });

  it('a page shows the new entities of the queue first (read from the predictions, not the whole store)', () => {
    const s = storeWith(tasks(2));
    s.run('t.create', { id: 'p1', title: 'Pending' });
    expect(s.pageItems({ type: 't.task' }).map((e) => e.id)).toEqual(['p1']);
    expect(s.pageItems({ type: 't.note' })).toEqual([]);
  });
});

/** p95 of one optimistic command: `run`, then what a screen of tasks reads (the task list) and the other readers (notes). */
function p95(n: number): number {
  const s = storeWith([...tasks(n), ...Array.from({ length: n / 2 }, (_, i) => ent(`note-${i}`, 't.note'))]);
  s.entitiesOf('t.task');
  const ms: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    s.run('t.create', { id: `c-${i}`, title: `C ${i}` });
    s.typeVersion('t.note');
    s.entitiesOf('t.note');
    s.visible().get(`c-${i}`);
    ms.push(performance.now() - t0);
    s.pending = []; // the server's answer is not the point here: the queue stays short, as it does live
  }
  return ms.toSorted((a, b) => a - b)[Math.ceil(0.95 * ms.length) - 1]!;
}

/** KOLES_PERF (the perf stage of verify.sh); the client's types know no Node. */
const PERF = !!(globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.KOLES_PERF;

describe.skipIf(!PERF)('perf', () => {
  it('one command over 10 000 tasks costs about what it costs over 1 000 (O(changed), not O(store))', () => {
    p95(1000); // warm the JIT
    const small = p95(1000);
    const large = p95(10_000);
    console.log(`[store-optimistic] p95 1k=${small.toFixed(3)} ms 10k=${large.toFixed(3)} ms`);
    expect(large).toBeLessThan(0.5); // a copy of the 15 000 entities alone costs more than this
    expect(large).toBeLessThan(Math.max(small * 3, 0.2));
  });
});
