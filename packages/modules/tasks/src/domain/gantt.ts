/**
 * Gantt logic (L5c, plan §3; port of the prototype's tasks/ganttModel.ts + the row building and slip of tasks/Gantt.tsx
 * + the dependents walk of tasks/actions.ts setSpan) — pure, on floating days `YYYY-MM-DD` (D15) with the one `plusDays`
 * of `dates.ts`. Tests: test/gantt.test.ts.
 *
 * The axis is working days unless weekends are put back; a bar runs from When to its Deadline, either date alone places
 * a task (a one-day bar: When is “the day I do it”, T3); a milestone is a point on its Deadline (or When). A parent
 * without dates of its own gets a summary bracket over its dated subtasks. The critical path is the chain of `blocks`
 * that ends last. A drag is counted in columns of the axis, so moving a bar over a hidden weekend keeps its number of
 * working days; “Move dependents” moves what waits on the task (the `blocks` chain) by the same columns — only later,
 * only when the person switched it on (D2: nothing moves by itself).
 */
import type { StatusCategory, TaskData } from '../shared.ts';
import { daysBetween, plusDays, weekday } from './dates.ts';

export interface Span {
  from: string;
  to: string;
}
type Dated = Pick<TaskData, 'startOn' | 'dueOn' | 'milestone'>;

export const isWeekend = (day: string) => {
  const g = weekday(day);
  return g === 0 || g === 6;
};

/** Both ends of a task, inclusive; null without dates. A milestone is a point on its Deadline (or its When). */
export function spanOf(t: Dated): Span | null {
  if (!t.startOn && !t.dueOn) return null;
  if (t.milestone) {
    const at = (t.dueOn ?? t.startOn)!;
    return { from: at, to: at };
  }
  const from = t.startOn ?? t.dueOn!;
  const to = t.dueOn ?? t.startOn!;
  return from <= to ? { from, to } : { from: to, to: from };
}

/** The span of a parent drawn from its dated descendants (a summary bracket), or null. */
export function summarySpan(spans: ReadonlyArray<Span | null>): Span | null {
  let from = '';
  let to = '';
  for (const s of spans) {
    if (!s) continue;
    if (!from || s.from < from) from = s.from;
    if (!to || s.to > to) to = s.to;
  }
  return from ? { from, to } : null;
}

export interface Axis {
  days: string[];
  /** Saturdays and Sundays are on the axis */
  weekends: boolean;
  /** column of a start day: a start on a hidden weekend begins on the next working day */
  startIdx: (day: string) => number;
  /** column of an end day: an end on a hidden weekend finishes on the working day before */
  endIdx: (day: string) => number;
}

export function makeAxis(first: string, last: string, weekends: boolean): Axis {
  const days: string[] = [];
  for (let d = first; d <= last; d = plusDays(d, 1)) if (weekends || !isWeekend(d)) days.push(d);
  const startIdx = (day: string) => {
    let lo = 0;
    let hi = days.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (days[m]! < day) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  const endIdx = (day: string) => {
    let lo = 0;
    let hi = days.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (days[m]! > day) hi = m - 1;
      else lo = m;
    }
    return lo;
  };
  return { days, weekends, startIdx, endIdx };
}

/** Columns a span covers on the axis (working days when weekends are hidden). */
export function spanCols(axis: Axis, s: Span): [number, number] {
  const i0 = axis.startIdx(s.from);
  return [i0, Math.max(i0, axis.endIdx(s.to))];
}

/** Working days of a span (all days when weekends count). */
export function workdays(s: Span, weekends: boolean): number {
  if (weekends) return daysBetween(s.from, s.to) + 1;
  let n = 0;
  for (let d = s.from; d <= s.to; d = plusDays(d, 1)) if (!isWeekend(d)) n++;
  return n;
}

/**
 * A day moved by `n` columns of an axis of its kind: calendar days with weekends on the axis, working days without
 * them (a start on a weekend counts from the next working day, as `startIdx` places it).
 */
export function shiftDay(day: string, n: number, weekends: boolean): string {
  if (weekends || n === 0) return plusDays(day, n);
  const step = n < 0 ? -1 : 1;
  let d = day;
  // a day on a hidden weekend is drawn in the next working day's column: count from there
  while (isWeekend(d)) d = plusDays(d, 1);
  for (let left = Math.abs(n); left > 0; ) {
    d = plusDays(d, step);
    if (!isWeekend(d)) left--;
  }
  return d;
}

/** blocker id → ids it blocks, and blocked id → ids blocking it; only between the given tasks. */
export function depGraph(tasks: ReadonlyArray<{ id: string; deps: ReadonlyArray<{ type: string; taskId: string }> }>) {
  const ids = new Set(tasks.map((t) => t.id));
  const blocks = new Map<string, string[]>();
  const waitsOn = new Map<string, string[]>();
  for (const t of tasks)
    for (const d of t.deps) {
      if (d.type !== 'blocks' || !ids.has(d.taskId) || d.taskId === t.id) continue;
      blocks.set(t.id, [...(blocks.get(t.id) ?? []), d.taskId]);
      waitsOn.set(d.taskId, [...(waitsOn.get(d.taskId) ?? []), t.id]);
    }
  return { blocks, waitsOn };
}

/**
 * The chain that ends last: from the task that finishes latest, back through whatever it waits on, taking each time the
 * one that finishes latest. Nothing on it can slip without the end slipping.
 */
export function criticalPath(dated: ReadonlyArray<{ id: string; span: Span }>, waitsOn: ReadonlyMap<string, string[]>): Set<string> {
  const path = new Set<string>();
  if (!dated.length) return path;
  const byId = new Map(dated.map((x) => [x.id, x]));
  const latest = (list: ReadonlyArray<{ id: string; span: Span }>) =>
    list.toSorted((a, b) => b.span.to.localeCompare(a.span.to) || b.span.from.localeCompare(a.span.from) || a.id.localeCompare(b.id))[0];
  for (let cur = latest(dated); cur && !path.has(cur.id); ) {
    path.add(cur.id);
    cur = latest((waitsOn.get(cur.id) ?? []).map((id) => byId.get(id)).filter((x): x is { id: string; span: Span } => !!x));
  }
  return path;
}

/** The chart's window: everything dated and today, three days before and a week after; at least four weeks. */
export function chartWindow(spans: ReadonlyArray<Span>, today: string): Span {
  let from = today;
  let to = today;
  for (const s of spans) {
    if (s.from < from) from = s.from;
    if (s.to > to) to = s.to;
  }
  from = plusDays(from, -3);
  to = plusDays(to, 7);
  if (daysBetween(from, to) < 27) to = plusDays(from, 27);
  return { from, to };
}

export type DragWhat = 'move' | 'from' | 'to';
export interface DatesPatch {
  startOn: string | null;
  dueOn: string | null;
}

/**
 * Where a drag of `cols` columns puts the task: the whole bar, its start or its end. Dates the task did not have stay
 * absent, except an end pulled out on purpose — the gesture for “it takes longer than a day”.
 */
export function dragResult(t: Dated, axis: Axis, what: DragWhat, cols: number): DatesPatch {
  const s = spanOf(t);
  if (!s || !axis.days.length) return { startOn: t.startOn, dueOn: t.dueOn };
  let [i0, i1] = spanCols(axis, s);
  if (what === 'move') {
    i0 += cols;
    i1 += cols;
  } else if (what === 'from') i0 = Math.min(i0 + cols, i1);
  else i1 = Math.max(i1 + cols, i0);
  // past the edge of the axis: keep counting in its own kind of days
  const at = (i: number) => (i >= 0 && i < axis.days.length ? axis.days[i]! : i < 0 ? shiftDay(axis.days[0]!, i, axis.weekends) : shiftDay(axis.days.at(-1)!, i - (axis.days.length - 1), axis.weekends));
  const from = at(i0);
  const to = at(i1);
  if (t.milestone) return t.dueOn ? { startOn: t.startOn, dueOn: to } : { startOn: to, dueOn: t.dueOn };
  const hadStart = !!t.startOn;
  const hadDue = !!t.dueOn;
  if (what === 'move') return { startOn: hadStart ? from : null, dueOn: hadDue ? to : null };
  if (what === 'from') {
    // pulling the start out of a one-date task gives it the other date
    if (!hadStart) return { startOn: from, dueOn: to };
    return { startOn: from, dueOn: hadDue ? to : from === to ? null : to };
  }
  return { startOn: hadStart ? from : null, dueOn: to };
}

/** The first day of the move, in calendar days (+ later, − earlier) — what “Move dependents” acts on. */
export function moveDelta(before: Pick<TaskData, 'startOn' | 'dueOn'>, after: DatesPatch): number {
  if (before.dueOn && after.dueOn) return daysBetween(before.dueOn, after.dueOn);
  if (before.startOn && after.startOn) return daysBetween(before.startOn, after.startOn);
  return 0;
}

const isOpenCat = (c: StatusCategory) => c === 'todo' || c === 'doing';
type DepTask = Pick<TaskData, 'startOn' | 'dueOn' | 'deps' | 'category'> & { id: string };

/**
 * “Move dependents” (explicit, off by default — D2): when a task is moved `cols` columns later, what waits on it (the
 * `blocks` chain, transitively, each once) moves by the same columns — open tasks with dates only. Returns the new dates
 * of each; the caller sends them as update steps in the same batch as the move.
 */
export function dependentsMove(byId: ReadonlyMap<string, DepTask>, id: string, cols: number, weekends: boolean): Array<{ id: string } & DatesPatch> {
  if (cols <= 0) return [];
  const out: Array<{ id: string } & DatesPatch> = [];
  const seen = new Set([id]);
  const walk = (from: DepTask) => {
    for (const d of from.deps) {
      if (d.type !== 'blocks' || seen.has(d.taskId)) continue;
      seen.add(d.taskId);
      const x = byId.get(d.taskId);
      if (!x || !isOpenCat(x.category)) continue;
      if (x.startOn || x.dueOn) out.push({ id: x.id, startOn: x.startOn ? shiftDay(x.startOn, cols, weekends) : null, dueOn: x.dueOn ? shiftDay(x.dueOn, cols, weekends) : null });
      walk(x);
    }
  };
  const t = byId.get(id);
  if (t) walk(t);
  return out;
}

/** Days the Deadline (or, without one, the When) moved since the baseline: + later, − earlier. */
export function slipOf(t: Pick<TaskData, 'startOn' | 'dueOn'>, was: readonly [string | null, string | null]): number {
  if (was[1] && t.dueOn) return daysBetween(was[1], t.dueOn);
  if (was[0] && t.startOn) return daysBetween(was[0], t.startOn);
  return 0;
}

/* ------------------------------------------------------------------ rows */

export interface GanttTask extends Dated {
  id: string;
  key: string;
  parentId: string | null;
  projectId: string | null;
  rank: string;
  createdAt: string;
}

export type GanttRow<T extends GanttTask> =
  | { kind: 'band'; id: string; count: number }
  | { kind: 'task'; task: T; depth: number; span: Span; summary: boolean; hasKids: boolean }
  | { kind: 'undatedHead'; count: number }
  | { kind: 'undated'; task: T };

export const UNDATED = '__undated';

/**
 * Rows of the chart: a tree of dated tasks (a parent without dates — a summary over its dated subtasks), in bands per
 * project when there are several (`projectOrder`; tasks without a project last), then “Without dates”. `collapsed` —
 * band ids (project id, '' = no project, `UNDATED`) and task ids whose subtasks are folded. `dated` — every dated row
 * whether folded or not (the critical path looks at all of them).
 */
export function buildRows<T extends GanttTask>(tasks: readonly T[], projectOrder: readonly string[], collapsed: ReadonlySet<string>) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const kids = new Map<string, T[]>();
  const roots: T[] = [];
  for (const t of tasks) {
    if (t.parentId && byId.has(t.parentId)) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t]);
    else roots.push(t);
  }
  const eff = new Map<string, Span | null>();
  const effOf = (t: T): Span | null => {
    if (eff.has(t.id)) return eff.get(t.id)!;
    eff.set(t.id, null); // guards a cycle
    const s = spanOf(t) ?? summarySpan((kids.get(t.id) ?? []).map(effOf));
    eff.set(t.id, s);
    return s;
  };
  for (const t of tasks) effOf(t);
  const cmp = (a: T, b: T) => {
    const x = eff.get(a.id)!;
    const y = eff.get(b.id)!;
    return x.from.localeCompare(y.from) || x.to.localeCompare(y.to) || a.key.localeCompare(b.key, undefined, { numeric: true }) || a.id.localeCompare(b.id);
  };
  const dated: Array<{ id: string; span: Span; summary: boolean }> = [];
  const placed = new Set<string>();
  const walk = (t: T, depth: number, out: Array<GanttRow<T>> | null) => {
    placed.add(t.id);
    const span = eff.get(t.id)!;
    const children = (kids.get(t.id) ?? []).filter((c) => eff.get(c.id)).toSorted(cmp);
    dated.push({ id: t.id, span, summary: !spanOf(t) });
    out?.push({ kind: 'task', task: t, depth, span, summary: !spanOf(t), hasKids: children.length > 0 });
    const fold = collapsed.has(t.id);
    for (const c of children) walk(c, depth + 1, fold ? null : out);
  };

  const rows: Array<GanttRow<T>> = [];
  const groups = new Map<string, T[]>();
  const known = new Set(projectOrder);
  for (const t of roots) {
    if (!eff.get(t.id)) continue;
    const k = t.projectId && known.has(t.projectId) ? t.projectId : '';
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const order = [...projectOrder, ''].filter((k) => groups.has(k));
  const banded = order.length > 1;
  for (const k of order) {
    const block: Array<GanttRow<T>> = [];
    const hidden = banded && collapsed.has(k);
    for (const t of groups.get(k)!.toSorted(cmp)) walk(t, 0, hidden ? null : block);
    if (banded) rows.push({ kind: 'band', id: k, count: countIn(groups.get(k)!, kids, eff) });
    rows.push(...block);
  }
  const undated = tasks.filter((t) => !placed.has(t.id) && !eff.get(t.id)).toSorted((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.createdAt.localeCompare(b.createdAt)));
  if (undated.length) {
    rows.push({ kind: 'undatedHead', count: undated.length });
    if (!collapsed.has(UNDATED)) for (const t of undated) rows.push({ kind: 'undated', task: t });
  }
  return { rows, dated, scheduled: tasks.length - undated.length, undatedCount: undated.length, banded };
}

/** Dated tasks of a band, subtasks included. */
function countIn<T extends GanttTask>(roots: readonly T[], kids: ReadonlyMap<string, T[]>, eff: ReadonlyMap<string, Span | null>): number {
  let n = 0;
  const walk = (t: T) => {
    n++;
    for (const c of kids.get(t.id) ?? []) if (eff.get(c.id)) walk(c);
  };
  roots.forEach(walk);
  return n;
}
