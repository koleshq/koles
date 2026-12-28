/**
 * Development in tasks without a database (ADR 0015, L5d-1): points rollup, cadences and cycles, planning ahead, rollover
 * (hops, idempotence, frozen statistics — D18), re-dating, share-cadence mapping, velocity, capacity, burnup, time in status.
 * Cases ported from the prototype's `scripts/test-dev-logic.ts` onto floating days.
 */
import { describe, expect, it } from 'vitest';
import {
  alignBack,
  alignStart,
  burnup,
  capacityOf,
  clampCadence,
  closedStatsOf,
  cycleByToken,
  cycleName,
  cycleState,
  cyclesOf,
  daysInStatus,
  epicOf,
  focusCycle,
  makeCycle,
  mapCycle,
  planCycles,
  pointsIndex,
  redateFuture,
  startedCycle,
  sumPoints,
  syncCycles,
  velocity,
  type CadenceLike,
  type CycleLike,
  type DevTask,
} from '../src/domain/cycles.ts';
import { weekday } from '../src/domain/dates.ts';

const T = (id: string, o: Partial<DevTask> = {}): DevTask => ({ id, parentId: null, projectId: 'p', type: null, estimate: null, cycleId: null, cycleAt: null, category: 'todo', assigneeId: null, completedAt: null, ...o });
let n = 0;
const newId = () => `c${++n}`;
const CAD: CadenceLike = { id: 'cad', weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 2 };

describe('points (P2)', () => {
  // an epic with a story estimated 5 whose subtasks add up to 8, and a plain story of 3
  const tasks = [
    T('E', { type: 'epic' }),
    T('S', { parentId: 'E', type: 'story', estimate: 5 }),
    T('S1', { parentId: 'S', estimate: 3 }),
    T('S2', { parentId: 'S', estimate: 5 }),
    T('S3', { parentId: 'S' }),
    T('P', { parentId: 'E', type: 'story', estimate: 3 }),
    T('B', { type: 'bug' }),
  ];
  const idx = pointsIndex(tasks);
  const by = new Map(tasks.map((t) => [t.id, t]));
  it('own estimate overridden by estimated subtasks: 5 → 8, counted 0', () => {
    expect([idx.shown(by.get('S')!), idx.overridden(by.get('S')!), idx.counted(by.get('S')!)]).toEqual([8, true, 0]);
    expect([idx.counted(by.get('S1')!), idx.counted(by.get('S2')!), idx.shown(by.get('S3')!)]).toEqual([3, 5, undefined]);
  });
  it('an epic has no points of its own — the sum of its children', () => {
    expect([idx.counted(by.get('E')!), idx.shown(by.get('E')!), idx.overridden(by.get('E')!)]).toEqual([0, 11, false]);
    expect(idx.shown(by.get('B')!)).toBeUndefined();
  });
  it('no double count: the sum of the branch is 8, not 13', () => {
    expect(sumPoints(idx, [by.get('S')!, by.get('S1')!, by.get('S2')!])).toBe(8);
    expect(sumPoints(idx, tasks)).toBe(11);
  });
  it('deleted subtasks stop overriding', () => {
    const i2 = pointsIndex(tasks.map((t) => (t.id === 'S1' || t.id === 'S2' ? { ...t, deleted: true } : t)));
    expect([i2.shown(by.get('S')!), i2.counted(by.get('S')!), i2.overridden(by.get('S')!)]).toEqual([5, 5, false]);
  });
  it('the epic of a task', () => {
    expect(epicOf(by, by.get('S2')!)?.id).toBe('E');
    expect(epicOf(by, by.get('B')!)).toBeUndefined();
  });
});

describe('cadences and cycles', () => {
  it('alignment on the start weekday', () => {
    expect(alignBack('2026-09-30', 1)).toBe('2026-09-28'); // Wed → Mon before
    expect(alignBack('2026-09-28', 1)).toBe('2026-09-28');
    expect(alignStart('2026-09-30', 1)).toBe('2026-10-05');
    expect(weekday(alignStart('2026-09-30', 0))).toBe(0);
  });
  it('a cycle: two weeks, last day inclusive, closes the next midnight UTC; a cooldown pushes the close', () => {
    expect(makeCycle(CAD, 1, '2026-09-28', 'x')).toMatchObject({ startOn: '2026-09-28', endOn: '2026-10-11', closeAt: '2026-10-12T00:00:00.000Z' });
    expect(makeCycle({ ...CAD, weeks: 1, cooldownWeeks: 1 }, 1, '2026-09-28', 'x')).toMatchObject({ endOn: '2026-10-04', closeAt: '2026-10-12T00:00:00.000Z' });
    expect(clampCadence({ weeks: 9, startDay: -2, cooldownWeeks: 3, ahead: 0 })).toEqual({ weeks: 4, startDay: 0, cooldownWeeks: 1, ahead: 1 });
  });
  it('planning: the running cycle + `ahead` upcoming, from this week’s start day; nothing more on a second run', () => {
    const now = '2026-09-30T10:00:00.000Z';
    const made = planCycles(CAD, [], now, '2026-09-30', newId);
    expect(made.map((c) => [c.number, c.startOn])).toEqual([
      [1, '2026-09-28'],
      [2, '2026-10-12'],
      [3, '2026-10-26'],
    ]);
    expect(planCycles(CAD, made, now, '2026-09-30', newId)).toEqual([]);
    expect(planCycles({ ...CAD, ahead: 3 }, made, now, '2026-09-30', newId).map((c) => c.number)).toEqual([4]);
  });
  it('planning from a first day in the past covers everything to now', () => {
    const made = planCycles(CAD, [], '2026-09-30T10:00:00.000Z', '2026-09-30', newId, '2026-09-10');
    expect(made.map((c) => c.startOn)).toEqual(['2026-09-07', '2026-09-21', '2026-10-05', '2026-10-19']);
  });
  const list = planCycles(CAD, [], '2026-09-30T10:00:00.000Z', '2026-09-30', newId, '2026-09-10').map((c, i) => ({ ...c, id: `k${i + 1}` }));
  it('current / next / focus / tokens', () => {
    expect(cycleState(list[0]!, '2026-09-30')).toBe('past');
    expect(startedCycle(list, '2026-09-30')?.number).toBe(2);
    expect(cycleByToken(list, 'next', '2026-09-30')?.number).toBe(3);
    expect(focusCycle(list, '2026-09-30')?.number).toBe(2);
    expect(cycleName(list[1])).toBe('Cycle 2');
    expect(cycleName({ number: 2, name: 'Signup' })).toBe('Cycle 2 · Signup');
    // in a cooldown the running one is gone: work goes into the next (as Linear)
    const cool = planCycles({ ...CAD, cooldownWeeks: 1 }, [], '2026-10-13T10:00:00.000Z', '2026-10-13', newId, '2026-09-28');
    expect(cycleState(cool[0]!, '2026-10-13')).toBe('cooldown');
    expect(startedCycle(cool, '2026-10-13')?.number).toBe(2);
    expect(focusCycle(cool, '2026-10-13')?.number).toBe(1);
    expect(cycleByToken(cool, 'next', '2026-10-13')?.number).toBe(2);
  });
});

describe('sync: rollover (C3) and frozen statistics (D18)', () => {
  const cycles: CycleLike[] = [
    { ...makeCycle(CAD, 1, '2026-09-07', 'k1') },
    { ...makeCycle(CAD, 2, '2026-09-21', 'k2') },
    { ...makeCycle(CAD, 3, '2026-10-05', 'k3') },
  ];
  const tasks = [
    T('open', { cycleId: 'k1', cycleAt: '2026-09-07', estimate: 3, assigneeId: 'ann' }),
    T('doing', { cycleId: 'k1', cycleAt: '2026-09-10', estimate: 5, category: 'doing', assigneeId: 'bob' }),
    T('done', { cycleId: 'k1', cycleAt: '2026-09-07', estimate: 2, category: 'done', assigneeId: 'ann', completedAt: '2026-09-15T10:00:00Z' }),
    T('cancelled', { cycleId: 'k1', estimate: 1, category: 'cancelled' }),
    T('later', { cycleId: 'k2', estimate: 8 }),
  ];
  const now = '2026-09-30T10:00:00.000Z';
  const r = syncCycles({ cadences: [CAD], cycles, tasks, now, today: '2026-09-30', newId });
  it('Cycle 1 closes: open work moves to Cycle 2, done and cancelled stay; one more cycle ahead is made', () => {
    expect(r.closed.map((c) => [c.cycle.number, c.next.number])).toEqual([[1, 2]]);
    expect(r.moves.map((m) => [m.id, m.from.number, m.to.number])).toEqual([
      ['open', 1, 2],
      ['doing', 1, 2],
    ]);
    expect(r.created.map((c) => [c.number, c.startOn])).toEqual([[4, '2026-10-19']]);
    expect(r.closed[0]!.rolledOut).toEqual([
      { id: 'doing', points: 5 },
      { id: 'open', points: 3 },
    ]);
  });
  it('the statistics are frozen: scope, done, added after the start, rolled out, per person', () => {
    const s = r.closed[0]!.stats;
    expect([s.scope, s.done, s.added, s.rolledOut, s.rolledIn]).toEqual([11, 2, 5, 8, 0]);
    expect(s.count).toEqual({ scope: 4, done: 1, added: 1, rolledIn: 0, rolledOut: 2 });
    expect(s.people).toEqual({ ann: { scope: 5, done: 2, rolledOut: 3 }, bob: { scope: 5, done: 0, rolledOut: 5 } });
  });
  it('idempotent: a second run on the result changes nothing', () => {
    const after = [...cycles.map((c) => (c.id === 'k1' ? { ...c, closedAt: now, rolledOut: r.closed[0]!.rolledOut, closedStats: r.closed[0]!.stats } : c)), ...r.created];
    const moved = tasks.map((t) => (r.moves.some((m) => m.id === t.id) ? { ...t, cycleId: 'k2', cycleAt: '2026-09-21' } : t));
    expect(syncCycles({ cadences: [CAD], cycles: after, tasks: moved, now, today: '2026-09-30', newId })).toEqual({ created: [], closed: [], moves: [] });
    // rolled-in work counts as rolled in, not added, when Cycle 2 closes
    const later = syncCycles({ cadences: [CAD], cycles: after, tasks: moved, now: '2026-10-06T00:00:00.000Z', today: '2026-10-06', newId });
    expect(later.closed[0]!.stats).toMatchObject({ rolledIn: 8, added: 0, scope: 16, rolledOut: 16 });
  });
  it('after a long break a task hops once per closed cycle', () => {
    const r2 = syncCycles({ cadences: [CAD], cycles, tasks, now: '2026-10-20T10:00:00.000Z', today: '2026-10-20', newId });
    expect(r2.closed.map((c) => c.cycle.number)).toEqual([1, 2, 3]);
    expect(r2.moves.filter((m) => m.id === 'open').map((m) => m.to.number)).toEqual([2, 3, 4]);
    expect(r2.closed[1]!.rolledOut.map((x) => x.id)).toEqual(['doing', 'later', 'open']);
  });
  it('epics never roll and never count', () => {
    const r3 = syncCycles({ cadences: [CAD], cycles, tasks: [T('E', { type: 'epic', cycleId: 'k1' })], now, today: '2026-09-30', newId });
    expect(r3.moves).toEqual([]);
    expect(closedStatsOf(cycles[0]!, [T('E', { type: 'epic', cycleId: 'k1' })], pointsIndex([]), [], new Set()).count.scope).toBe(0);
  });
});

describe('re-dating and sharing a rhythm', () => {
  const list = planCycles(CAD, [], '2026-09-30T10:00:00.000Z', '2026-09-30', newId, '2026-09-21').map((c, i) => ({ ...c, id: `r${i + 1}` }));
  it('three-week cycles: the running one keeps its dates, upcoming ones stretch', () => {
    const re = redateFuture({ ...CAD, weeks: 3 }, list, '2026-09-30');
    expect(re.map((c) => [c.number, c.startOn, c.endOn])).toEqual([
      [2, '2026-10-05', '2026-10-25'],
      [3, '2026-10-26', '2026-11-15'],
    ]);
  });
  it('a cooldown: the running cycle closes a week after its end, the next starts after it', () => {
    const re = redateFuture({ ...CAD, cooldownWeeks: 1 }, list, '2026-09-30');
    expect(re.map((c) => [c.number, c.startOn, c.closeAt.slice(0, 10)])).toEqual([
      [1, '2026-09-21', '2026-10-12'],
      [2, '2026-10-12', '2026-11-02'],
      [3, '2026-11-02', '2026-11-23'],
    ]);
  });
  it('share: the running cycle maps to the running one, the n-th upcoming to the n-th upcoming', () => {
    const other = planCycles({ ...CAD, id: 'o' }, [], '2026-09-30T10:00:00.000Z', '2026-09-30', newId, '2026-08-10');
    const to = cyclesOf(other, 'o');
    expect(mapCycle(list[0]!, list, to, '2026-09-30')?.number).toBe(4);
    expect(mapCycle(list[1]!, list, to, '2026-09-30')?.number).toBe(5);
    expect(mapCycle(list[2]!, list, to, '2026-09-30')?.number).toBe(6);
  });
});

/** Frozen statistics with only the people filled in: person → [scope, done]. */
const stats = (people: Record<string, [number, number]>) => ({
  scope: 0,
  done: 0,
  added: 0,
  rolledIn: 0,
  rolledOut: 0,
  count: { scope: 0, done: 0, added: 0, rolledIn: 0, rolledOut: 0 },
  people: Object.fromEntries(Object.entries(people).map(([k, [scope, done]]) => [k, { scope, done, rolledOut: scope - done }])),
});

describe('velocity, capacity, burnup, time in status', () => {
  const closed: CycleLike[] = [1, 2, 3, 4].map((i) => ({ ...makeCycle(CAD, i, `2026-0${i + 4}-04`, `v${i}`), closedAt: 'x', closedStats: stats(i === 1 ? { ann: [20, 20] } : i === 3 ? { bob: [5, 5] } : { ann: [10, i === 2 ? 6 : 9], bob: [8, 7] }) }));
  const running = { ...makeCycle(CAD, 5, '2026-09-21', 'v5'), capacity: { bob: 4 } };
  it('velocity: the last three closed cycles the person worked in', () => {
    expect(velocity(closed, 'cad', 'ann')).toBe(Math.round((9 + 6 + 20) / 3));
    expect(velocity(closed, 'cad', 'bob')).toBe(Math.round((7 + 5 + 7) / 3));
    expect(velocity(closed, 'cad', 'new')).toBeUndefined();
  });
  it('capacity: the override on the cycle wins', () => {
    expect([capacityOf(running, [...closed, running], 'bob'), capacityOf(running, [...closed, running], 'ann')]).toEqual([4, 12]);
  });
  it('burnup: a point a day, scope steps up when work joins, done grows on completion days', () => {
    const tasks = [
      T('a', { cycleId: 'v5', cycleAt: '2026-09-21', estimate: 3, category: 'done', completedAt: '2026-09-22T09:00:00Z' }),
      T('b', { cycleId: 'v5', cycleAt: '2026-09-23', estimate: 5 }),
      T('c', { cycleId: 'v5', cycleAt: '2026-09-18', estimate: 2 }),
      T('e', { cycleId: 'v5', type: 'epic' }),
    ];
    const b = burnup(running, tasks, '2026-09-24');
    expect(b.map((p) => [p.day, p.scope, p.done])).toEqual([
      ['2026-09-21', 5, 0],
      ['2026-09-22', 5, 3],
      ['2026-09-23', 10, 3],
      ['2026-09-24', 10, 3],
    ]);
  });
  it('time in status from the activity', () => {
    expect(daysInStatus('2026-09-20T10:00:00Z', [], '2026-09-27')).toBe(7);
    expect(
      daysInStatus(
        '2026-09-20T10:00:00Z',
        [
          { at: '2026-09-22T10:00:00Z', kind: 'status' },
          { at: '2026-09-25T10:00:00Z', kind: 'title' },
        ],
        '2026-09-27',
      ),
    ).toBe(5);
  });
});
