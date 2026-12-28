/**
 * Gantt logic without a database (L5c, plan §3; port of the prototype's checks in scripts/test-tasks-logic.ts for
 * tasks/ganttModel.ts, plus rows, dependents, slip and the working-day shift). Days are floating `YYYY-MM-DD`;
 * 2026-09-26 is a Saturday.
 */
import { describe, expect, it } from 'vitest';
import {
  buildRows,
  chartWindow,
  criticalPath,
  depGraph,
  dependentsMove,
  dragResult,
  makeAxis,
  moveDelta,
  shiftDay,
  slipOf,
  spanCols,
  spanOf,
  summarySpan,
  workdays,
  UNDATED,
  type GanttTask,
} from '../src/domain/gantt.ts';
import type { StatusCategory, TaskDep } from '../src/shared.ts';

const d = (m: number, day: number) => `2026-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
type T = GanttTask & { deps: TaskDep[]; category: StatusCategory; title: string };
let n = 0;
const T = (x: Partial<T>): T => ({ id: `t${++n}`, key: `K-${n}`, parentId: null, projectId: null, rank: `a${n}`, createdAt: `2026-09-0${(n % 9) + 1}T00:00:00Z`, startOn: null, dueOn: null, milestone: false, deps: [], category: 'todo', title: '', ...x });

describe('spans', () => {
  it('When only is one day, When → Deadline a bar, a milestone a point on its Deadline', () => {
    expect(spanOf(T({ startOn: d(9, 28) }))).toEqual({ from: d(9, 28), to: d(9, 28) });
    expect(spanOf(T({ startOn: d(9, 23), dueOn: d(10, 2) }))).toEqual({ from: d(9, 23), to: d(10, 2) });
    expect(spanOf(T({ startOn: d(10, 5), dueOn: d(10, 2) }))).toEqual({ from: d(10, 2), to: d(10, 5) });
    expect(spanOf(T({ startOn: d(10, 1), dueOn: d(10, 14), milestone: true }))).toEqual({ from: d(10, 14), to: d(10, 14) });
    expect(spanOf(T({ dueOn: d(10, 14) }))).toEqual({ from: d(10, 14), to: d(10, 14) });
    expect(spanOf(T({}))).toBeNull();
  });
  it('a summary spans its subtasks', () => {
    expect(summarySpan([{ from: d(9, 16), to: d(9, 26) }, null, { from: d(9, 21), to: d(10, 9) }])).toEqual({ from: d(9, 16), to: d(10, 9) });
    expect(summarySpan([null])).toBeNull();
  });
  it('working days of a span', () => {
    expect(workdays({ from: d(9, 25), to: d(9, 28) }, false)).toBe(2);
    expect(workdays({ from: d(9, 25), to: d(9, 28) }, true)).toBe(4);
  });
});

describe('axis and drag', () => {
  const ax = makeAxis(d(9, 21), d(10, 16), false);
  it('working days only; a Saturday start begins Monday, a Sunday end ends Friday', () => {
    expect(ax.days).toHaveLength(20);
    expect(spanCols(ax, { from: d(9, 26), to: d(10, 4) }).map((i) => ax.days[i])).toEqual([d(9, 28), d(10, 2)]);
    expect(makeAxis(d(9, 21), d(10, 16), true).days).toHaveLength(26);
  });
  it('moving a bar over a hidden weekend keeps its working days', () => {
    // Tue 29 Sep → Mon 5 Oct = 5 working days; two columns later: Thu 1 → Wed 7
    expect(dragResult(T({ startOn: d(9, 29), dueOn: d(10, 5) }), ax, 'move', 2)).toEqual({ startOn: d(10, 1), dueOn: d(10, 7) });
    // Thu–Fri one column later: Fri–Mon, still 2 working days
    const r = dragResult(T({ startOn: d(10, 1), dueOn: d(10, 2) }), ax, 'move', 1);
    expect(r).toEqual({ startOn: d(10, 2), dueOn: d(10, 5) });
    expect(workdays({ from: r.startOn!, to: r.dueOn! }, false)).toBe(2);
  });
  it('with weekends on the axis a column is a calendar day', () => {
    const all = makeAxis(d(9, 21), d(10, 16), true);
    expect(dragResult(T({ startOn: d(10, 1), dueOn: d(10, 2) }), all, 'move', 1)).toEqual({ startOn: d(10, 2), dueOn: d(10, 3) });
  });
  it('pulling the end of a When-only task gives it a Deadline; the start of a Deadline-only one — a When', () => {
    expect(dragResult(T({ startOn: d(9, 28) }), ax, 'to', 3)).toEqual({ startOn: d(9, 28), dueOn: d(10, 1) });
    expect(dragResult(T({ dueOn: d(10, 2) }), ax, 'from', -2)).toEqual({ startOn: d(9, 30), dueOn: d(10, 2) });
  });
  it('a Deadline-only task moves only its Deadline; a start stops at the end', () => {
    expect(dragResult(T({ dueOn: d(9, 30) }), ax, 'move', 1)).toEqual({ startOn: null, dueOn: d(10, 1) });
    expect(dragResult(T({ startOn: d(9, 28), dueOn: d(9, 30) }), ax, 'from', 5)).toEqual({ startOn: d(9, 30), dueOn: d(9, 30) });
  });
  it('beyond the axis it keeps counting working days; a milestone moves its Deadline', () => {
    expect(dragResult(T({ dueOn: d(10, 16) }), ax, 'move', 1).dueOn).toBe(d(10, 19));
    expect(dragResult(T({ dueOn: d(9, 21) }), ax, 'move', -1).dueOn).toBe(d(9, 18));
    expect(dragResult(T({ dueOn: d(10, 14), milestone: true }), ax, 'move', -1)).toEqual({ startOn: null, dueOn: d(10, 13) });
    expect(dragResult(T({ startOn: d(10, 14), milestone: true }), ax, 'move', 1)).toEqual({ startOn: d(10, 15), dueOn: null });
  });
  it('shiftDay: working days, a weekend day counts from Monday', () => {
    expect(shiftDay(d(10, 2), 1, false)).toBe(d(10, 5));
    expect(shiftDay(d(10, 5), -1, false)).toBe(d(10, 2));
    expect(shiftDay(d(10, 2), 5, false)).toBe(d(10, 9));
    expect(shiftDay(d(10, 3), 1, false)).toBe(d(10, 6));
    expect(shiftDay(d(10, 2), 1, true)).toBe(d(10, 3));
  });
  it('the window: three days before, a week after, at least four weeks', () => {
    expect(chartWindow([{ from: d(9, 24), to: d(9, 25) }], d(9, 24))).toEqual({ from: d(9, 21), to: d(10, 18) });
    expect(chartWindow([{ from: d(8, 1), to: d(12, 1) }], d(9, 24))).toEqual({ from: d(7, 29), to: d(12, 8) });
  });
});

describe('dependencies', () => {
  const a = T({ id: 'a', startOn: d(9, 16), dueOn: d(9, 26), deps: [{ type: 'blocks', taskId: 'c' }] });
  const b = T({ id: 'b', startOn: d(9, 21), dueOn: d(10, 9), deps: [{ type: 'blocks', taskId: 'c' }, { type: 'relates', taskId: 'x' }] });
  const c = T({ id: 'c', dueOn: d(10, 14), milestone: true });
  const x = T({ id: 'x', startOn: d(9, 1), dueOn: d(9, 3) });
  it('only blocks links between the tasks shown', () => {
    const g = depGraph([a, b, c, x]);
    expect([g.blocks.get('a'), g.waitsOn.get('c'), g.blocks.get('b')]).toEqual([['c'], ['a', 'b'], ['c']]);
    expect(depGraph([a]).blocks.size).toBe(0);
  });
  it('the critical path takes the latest blocker, and follows a drag', () => {
    const g = depGraph([a, b, c, x]);
    const path = (list: T[]) => [...criticalPath(list.map((t) => ({ id: t.id, span: spanOf(t)! })), g.waitsOn)];
    expect(path([a, b, c, x])).toEqual(['c', 'b']);
    // b pulled earlier than a: a is on the path now
    expect(path([a, { ...b, startOn: d(9, 14), dueOn: d(9, 18) }, c, x])).toEqual(['c', 'a']);
  });
  it('Move dependents: the blocks chain moves by the same working days, open tasks only, each once', () => {
    const p = T({ id: 'p', startOn: d(10, 1), dueOn: d(10, 2), deps: [{ type: 'blocks', taskId: 'q' }, { type: 'blocks', taskId: 'r' }] });
    const q = T({ id: 'q', startOn: d(10, 5), dueOn: d(10, 6), deps: [{ type: 'blocks', taskId: 's' }] });
    const r = T({ id: 'r', dueOn: d(10, 9), category: 'done', deps: [{ type: 'blocks', taskId: 's' }] });
    const s = T({ id: 's', dueOn: d(10, 12), deps: [{ type: 'blocks', taskId: 'p' }] });
    const byId = new Map([p, q, r, s].map((t) => [t.id, t]));
    expect(dependentsMove(byId, 'p', 2, false)).toEqual([
      { id: 'q', startOn: d(10, 7), dueOn: d(10, 8) },
      { id: 's', startOn: null, dueOn: d(10, 14) },
    ]);
    expect(dependentsMove(byId, 'p', -1, false)).toEqual([]);
    expect(moveDelta({ startOn: d(10, 1), dueOn: d(10, 2) }, { startOn: d(10, 2), dueOn: d(10, 5) })).toBe(3);
  });
  it('slip: the Deadline (or the When) against the baseline', () => {
    expect(slipOf({ startOn: d(10, 4), dueOn: d(10, 8) }, [d(10, 1), d(10, 5)])).toBe(3);
    expect(slipOf({ startOn: d(9, 29), dueOn: null }, [d(10, 1), null])).toBe(-2);
    expect(slipOf({ startOn: null, dueOn: null }, [d(10, 1), null])).toBe(0);
  });
});

describe('rows', () => {
  const P1 = 'p1';
  const P2 = 'p2';
  const parent = T({ id: 'par', key: 'A-1', projectId: P1 });
  const kid1 = T({ id: 'k1', key: 'A-2', parentId: 'par', projectId: P1, startOn: d(10, 5), dueOn: d(10, 7) });
  const kid2 = T({ id: 'k2', key: 'A-3', parentId: 'par', projectId: P1, startOn: d(10, 1) });
  const undatedKid = T({ id: 'k3', key: 'A-4', parentId: 'par', projectId: P1 });
  const other = T({ id: 'o', key: 'B-1', projectId: P2, dueOn: d(9, 30) });
  const loose = T({ id: 'l', key: 'T-1', startOn: d(9, 29) });
  const all = [parent, kid1, kid2, undatedKid, other, loose];

  it('a tree with the parent as a summary over its subtasks, bands per project, then Without dates', () => {
    const { rows, dated, scheduled, undatedCount, banded } = buildRows(all, [P1, P2], new Set());
    expect(banded).toBe(true);
    expect(rows.map((r) => (r.kind === 'task' ? `${'  '.repeat(r.depth)}${r.task.key}${r.summary ? '*' : ''}` : r.kind === 'band' ? `[${r.id || '-'} ${r.count}]` : r.kind === 'undated' ? `?${r.task.key}` : `? ${r.count}`))).toEqual([
      '[p1 3]',
      'A-1*',
      '  A-3',
      '  A-2',
      '[p2 1]',
      'B-1',
      '[- 1]',
      'T-1',
      '? 1',
      '?A-4',
    ]);
    const par = rows.find((r) => r.kind === 'task' && r.task.id === 'par');
    expect(par && par.kind === 'task' && [par.span, par.hasKids]).toEqual([{ from: d(10, 1), to: d(10, 7) }, true]);
    expect([dated.length, scheduled, undatedCount]).toEqual([5, 5, 1]);
  });
  it('one project: no bands; folded parents and bands keep the critical path’s rows', () => {
    const one = buildRows([parent, kid1, kid2], [P1], new Set(['par']));
    expect(one.banded).toBe(false);
    expect(one.rows.map((r) => r.kind === 'task' && r.task.key)).toEqual(['A-1']);
    expect(one.dated.map((x) => x.id).toSorted()).toEqual(['k1', 'k2', 'par']);
    const folded = buildRows(all, [P1, P2], new Set([P1, UNDATED]));
    expect(folded.rows.map((r) => r.kind)).toEqual(['band', 'band', 'task', 'band', 'task', 'undatedHead']);
  });
});
