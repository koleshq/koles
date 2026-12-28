/**
 * Calendar and board without a database (L5b-3, plan §3; prototype tasks/calendar/layout.ts, tasks/calendar/state.ts,
 * tasks/Board.tsx). "Today" — Mon 28 Sep 2026.
 */
import { describe, expect, it } from 'vitest';
import { boardColumns, boardMove, columnOrder, dropPatch as boardDrop, inColumn, rankAt, recentlyDone, type BoardTask } from '../src/domain/board.ts';
import {
  addMonths,
  buildItems,
  daysOf,
  dropPatch,
  edgePatch,
  fitRow,
  isTimed,
  layoutRow,
  layoutTimed,
  minuteAt,
  monthEnd,
  periodOf,
  previewRange,
  shiftAnchor,
  startOfWeek,
  HOUR_PX,
  type CalTask,
} from '../src/domain/calendar-layout.ts';
import { compareRank } from '../src/domain/rank.ts';
import type { StatusDef } from '../src/shared.ts';

const MON = '2026-09-28';
const dayOf = (iso: string) => iso.slice(0, 10);
let n = 0;
const C = (t: Partial<CalTask>): CalTask => ({ id: `c${++n}`, title: `Task ${n}`, startOn: null, startTime: null, dueOn: null, milestone: false, recurrence: null, recurFromCompletion: false, occurrence: 1, ...t });

describe('calendar: periods and days', () => {
  it('a week starts on Monday or Sunday; a month is six whole weeks from the week of the 1st', () => {
    expect(startOfWeek('2026-10-01', 1)).toBe(MON);
    expect(startOfWeek('2026-10-01', 0)).toBe('2026-09-27');
    expect(periodOf('month', '2026-10-15', 1)).toEqual([MON, '2026-11-08']);
    expect(periodOf('week', '2026-10-01', 1)).toEqual([MON, '2026-10-04']);
    expect(periodOf('day', '2026-10-01', 1)).toEqual(['2026-10-01', '2026-10-01']);
  });
  it('←/→ move by a month (to the 1st), a week or a day; months wrap over the year', () => {
    expect(shiftAnchor('month', '2026-12-15', 1)).toBe('2027-01-01');
    expect(shiftAnchor('month', '2026-01-31', -1)).toBe('2025-12-01');
    expect(shiftAnchor('week', MON, -1)).toBe('2026-09-21');
    expect(shiftAnchor('day', MON, 1)).toBe('2026-09-29');
    expect(addMonths('2026-02-10', 0)).toBe('2026-02-01');
    expect(monthEnd('2026-02-10')).toBe('2026-02-28');
  });
  it('days without the weekend', () => {
    expect(daysOf(MON, '2026-10-04', false)).toEqual(['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02']);
    expect(daysOf(MON, '2026-10-04')).toHaveLength(7);
  });
  it('the hours grid snaps to 30 minutes', () => {
    expect(minuteAt(14.6 * HOUR_PX)).toBe(14 * 60 + 30);
    expect(minuteAt(14.2 * HOUR_PX)).toBe(14 * 60);
    expect(minuteAt(14.8 * HOUR_PX, 'nearest')).toBe(15 * 60);
    expect(minuteAt(-10)).toBe(0);
    expect(minuteAt(30 * HOUR_PX)).toBe(23 * 60 + 30);
  });
});

describe('calendar: what sits where', () => {
  it('When, else the Deadline with a flag; When ≠ Deadline → one bar; a milestone sits on its Deadline', () => {
    const when = C({ startOn: '2026-09-29' });
    const due = C({ dueOn: '2026-09-30' });
    const bar = C({ startOn: '2026-09-29', dueOn: '2026-10-02' });
    const ms = C({ startOn: '2026-09-29', dueOn: '2026-10-02', milestone: true });
    const none = C({});
    const items = buildItems([when, due, bar, ms, none], MON, '2026-10-04');
    expect(items.map((i) => [i.task.id, i.start, i.end, i.span, i.flag])).toEqual([
      [when.id, '2026-09-29', '2026-09-29', false, false],
      [due.id, '2026-09-30', '2026-09-30', false, true],
      [bar.id, '2026-09-29', '2026-10-02', true, true],
      [ms.id, '2026-10-02', '2026-10-02', false, false],
    ]);
    // a bar over the edge of the period is still there; an edge being dragged previews
    expect(buildItems([bar], '2026-10-01', '2026-10-10')).toHaveLength(1);
    expect(buildItems([bar], MON, '2026-10-04', { override: { id: bar.id, startOn: '2026-09-29', dueOn: '2026-10-03' } })[0]!.end).toBe('2026-10-03');
  });
  it('ghosts of an “every weekday” series next week — only for the tasks the caller allows', () => {
    const daily = C({ startOn: '2026-10-02', recurrence: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' });
    const next = buildItems([daily], '2026-10-05', '2026-10-11', { ghosts: () => true });
    expect(next.filter((i) => i.ghost).map((i) => i.start)).toEqual(['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09']);
    expect(buildItems([daily], '2026-10-05', '2026-10-11', { ghosts: () => false })).toHaveLength(0);
  });
  it('lanes: a bar keeps one lane; five on a day with room for three → two lanes + “+3 more”', () => {
    const cols = daysOf(MON, '2026-10-04');
    const bar = C({ startOn: MON, dueOn: '2026-09-30', title: 'A bar' });
    const five = Array.from({ length: 5 }, (_, i) => C({ startOn: '2026-09-29', title: `Chip ${i}` }));
    const { segs, lanes } = layoutRow(buildItems([bar, ...five], MON, '2026-10-04'), cols);
    expect(lanes).toBe(6);
    expect(segs[0]).toMatchObject({ c0: 0, c1: 2, lane: 0, contL: false, contR: false });
    const fit = fitRow(segs, cols.length, 3);
    expect(fit.more).toEqual([{ col: 1, count: 4 }]);
    // the bar in lane 0 still shows; chips 0 and 1 fit in lanes 1…cap-2 = lane 1 only
    expect(fit.pieces.filter((p) => p.seg.item.span)).toHaveLength(1);
  });
  it('a bar that continues into the next row says so', () => {
    const bar = C({ startOn: '2026-10-03', dueOn: '2026-10-06' });
    const { segs } = layoutRow(buildItems([bar], MON, '2026-10-11'), daysOf(MON, '2026-10-04'));
    expect(segs[0]).toMatchObject({ c0: 5, c1: 6, contR: true });
  });
  it('timed blocks: on their When day; overlapping ones side by side', () => {
    const a = C({ startOn: MON, startTime: '14:00' });
    const b = C({ startOn: MON, startTime: '14:30' });
    const c = C({ startOn: MON, startTime: '16:00' });
    const dueOnly = C({ dueOn: MON, startTime: null });
    const items = buildItems([a, b, c, dueOnly], MON, MON);
    const timed = items.filter(isTimed);
    expect(timed.map((i) => i.task.id)).toEqual([a.id, b.id, c.id]);
    expect(layoutTimed(timed).map((x) => [x.min, x.col, x.ncols])).toEqual([
      [840, 0, 2],
      [870, 1, 2],
      [960, 0, 1],
    ]);
  });
});

describe('calendar: drops', () => {
  it('a bar moves with both dates by the days from where it was grabbed', () => {
    const bar = C({ startOn: '2026-09-29', dueOn: '2026-10-01' });
    expect(dropPatch(bar, { day: '2026-10-02', at: 'cell' }, '2026-09-30')).toEqual({ startOn: '2026-10-01', dueOn: '2026-10-03' });
    expect(dropPatch(bar, { day: '2026-09-30', at: 'cell' }, '2026-09-30')).toBeNull();
    expect(previewRange(bar, '2026-09-30', '2026-10-02')).toEqual(['2026-10-01', '2026-10-03']);
  });
  it('a time slot sets When + time (a bar keeps its length); the all-day strip clears the time; a month cell keeps it', () => {
    const t = C({ startOn: MON, startTime: '09:00' });
    expect(dropPatch(t, { day: '2026-09-30', at: 'slot', min: 870 })).toEqual({ startOn: '2026-09-30', startTime: '14:30' });
    expect(dropPatch(t, { day: MON, at: 'allday' })).toEqual({ startTime: null });
    expect(dropPatch(t, { day: '2026-09-30', at: 'cell' })).toEqual({ startOn: '2026-09-30' });
    const bar = C({ startOn: MON, dueOn: '2026-09-30' });
    expect(dropPatch(bar, { day: '2026-10-01', at: 'slot', min: 600 })).toEqual({ startOn: '2026-10-01', startTime: '10:00', dueOn: '2026-10-03' });
  });
  it('Deadline-only moves the Deadline; same-day When and Deadline stay together; a milestone moves on its Deadline', () => {
    expect(dropPatch(C({ dueOn: MON }), { day: '2026-10-01', at: 'cell' })).toEqual({ dueOn: '2026-10-01' });
    expect(dropPatch(C({ startOn: MON, dueOn: MON }), { day: '2026-10-01', at: 'cell' })).toEqual({ startOn: '2026-10-01', dueOn: '2026-10-01' });
    expect(dropPatch(C({ startOn: MON, dueOn: '2026-10-05', milestone: true }), { day: '2026-10-07', at: 'cell' })).toEqual({ dueOn: '2026-10-07', startOn: '2026-09-30' });
  });
  it('Unscheduled clears every date; a task without dates dropped on a day gets When', () => {
    expect(dropPatch(C({ startOn: MON, startTime: '10:00', dueOn: '2026-10-01' }), null)).toEqual({ startOn: null, startTime: null, dueOn: null });
    expect(dropPatch(C({}), null)).toBeNull();
    expect(dropPatch(C({}), { day: MON, at: 'cell' })).toEqual({ startOn: MON });
  });
  it('an edge stretches the Deadline (never before When) or moves When (never after the Deadline)', () => {
    const bar = C({ startOn: MON, dueOn: '2026-09-30' });
    expect(edgePatch(bar, 'end', '2026-10-02')).toEqual({ dueOn: '2026-10-02' });
    expect(edgePatch(bar, 'end', '2026-09-20')).toEqual({ dueOn: MON });
    expect(edgePatch(bar, 'start', '2026-10-05')).toEqual({ startOn: '2026-09-30' });
    expect(edgePatch(bar, 'end', '2026-09-30')).toBeNull();
  });
});

describe('board', () => {
  const wf: StatusDef[] = [
    { id: 'todo', name: 'To do', category: 'todo', wipLimit: null },
    { id: 'prog', name: 'In progress', category: 'doing', wipLimit: null },
    { id: 'rev', name: 'In review', category: 'doing', wipLimit: null },
    { id: 'can', name: 'Cancelled', category: 'cancelled', wipLimit: null },
    { id: 'done', name: 'Done', category: 'done', wipLimit: null },
  ];
  let k = 0;
  const B = (t: Partial<BoardTask>): BoardTask => ({ id: `b${++k}`, key: `WEB-${k}`, statusId: 'todo', category: 'todo', rank: `a${k}`, completedAt: null, ...t });
  it('columns: the statuses in board order with Cancelled at the end; several workflows → categories', () => {
    expect(boardColumns(wf).map((c) => c.key)).toEqual(['todo', 'prog', 'rev', 'done', 'can']);
    expect(boardColumns(null).map((c) => c.key)).toEqual(['cat:todo', 'cat:doing', 'cat:done', 'cat:cancelled']);
    expect(inColumn(boardColumns(null)[1]!, { statusId: 'x', category: 'doing' })).toBe(true);
  });
  it('Done shows the last 14 days', () => {
    expect(recentlyDone({ category: 'done', completedAt: '2026-09-14T10:00:00Z' }, MON, dayOf)).toBe(true);
    expect(recentlyDone({ category: 'done', completedAt: '2026-09-13T10:00:00Z' }, MON, dayOf)).toBe(false);
    expect(recentlyDone({ category: 'todo', completedAt: null }, MON, dayOf)).toBe(true);
  });
  it('a drop into another column: status + rank in one patch; on a category column the category', () => {
    const cols = boardColumns(wf);
    const a = B({});
    const r1 = B({ statusId: 'rev', category: 'doing', rank: 'a1' });
    const r2 = B({ statusId: 'rev', category: 'doing', rank: 'a3' });
    const p = boardDrop(a, cols[2]!, [r1, r2], r2.id)!;
    expect(p.statusId).toBe('rev');
    expect(compareRank('a1', p.rank as string)).toBe(-1);
    expect(compareRank(p.rank as string, 'a3')).toBe(-1);
    expect(boardDrop(a, cols[2]!, [r1, r2], null)).toMatchObject({ statusId: 'rev' });
    expect(boardDrop(a, boardColumns(null)[2]!, [], null)).toMatchObject({ category: 'done' });
  });
  it('within a column: the order only (after the card below); dropped where it was → nothing', () => {
    const col = boardColumns(wf)[0]!;
    const [x, y, z] = [B({ rank: 'a1' }), B({ rank: 'a2' }), B({ rank: 'a3' })];
    const list = columnOrder([z, x, y]);
    expect(list.map((t) => t.id)).toEqual([x.id, y.id, z.id]);
    const p = boardDrop(x, col, list, y.id, true)!;
    expect(Object.keys(p)).toEqual(['rank']);
    expect(compareRank('a2', p.rank as string)).toBe(-1);
    expect(boardDrop(x, col, list, x.id)).toBeNull();
    expect(boardDrop(y, col, list, z.id)).toBeNull(); // before the next one = where it is
    expect(boardDrop(z, col, list, null)).toBeNull(); // the end of the column = where it is
  });
  it('ranks: between equal or missing neighbours still gives one', () => {
    expect(rankAt([{ rank: 'a1' }, { rank: 'a1' }], 1)).toBeTruthy();
    expect(rankAt([], 0)).toBe('a0');
  });
  it('keys: ←/→ to the same position of the next non-empty column, ↑/↓ within', () => {
    const cols = [['a', 'b', 'c'], [], ['d']];
    expect(boardMove(cols, 'c', 'right')).toBe('d');
    expect(boardMove(cols, 'd', 'left')).toBe('a');
    expect(boardMove(cols, 'b', 'down')).toBe('c');
    expect(boardMove(cols, 'a', 'up')).toBe('a');
    expect(boardMove(cols, 'd', 'right')).toBe('d');
    expect(boardMove(cols, null, 'down')).toBe('a');
  });
});
