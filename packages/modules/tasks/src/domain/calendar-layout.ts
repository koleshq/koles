/**
 * Calendar layout (plan §3, prototype tasks/calendar/layout.ts + the drop rules of tasks/calendar/state.ts:144-168) —
 * pure: what sits on which day, lanes for multi-day bars, the "+N more" cut, side-by-side timed blocks, the period a
 * mode shows, and what a drop / an edge drag changes. Days are floating `YYYY-MM-DD` (D15); "today" is passed in.
 *
 * A task sits on its When (startOn), else on its Deadline with a flag; When and Deadline on different days → one bar
 * across them (a milestone is always a point, on its Deadline). Future occurrences of a scheduled series are ghosts —
 * a projection of the rule (`ghostDates`), never objects.
 */
import { daysBetween, plusDays, weekday } from './dates.ts';
import { ghostDates } from './recurrence.ts';
import type { CalendarMode } from '../shared.ts';

export const HOUR_PX = 48;
export const LANE_PX = 22;
/** Drops and clicks on the hours grid snap to this many minutes. */
export const SLOT_MIN = 30;

export interface CalTask {
  id: string;
  title: string;
  startOn: string | null;
  startTime: string | null;
  dueOn: string | null;
  milestone: boolean;
  recurrence: string | null;
  recurFromCompletion: boolean;
  occurrence: number | null;
}

export interface CalItem<T extends CalTask = CalTask> {
  key: string;
  task: T;
  /** first and last day it covers; equal for a single-day chip */
  start: string;
  end: string;
  span: boolean;
  /** show the deadline flag (the item ends on the task's Deadline) */
  flag: boolean;
  ghost: boolean;
}

/** A multi-day task: When and Deadline on different days, When first (a milestone is always a point). */
export const isSpan = (t: Pick<CalTask, 'startOn' | 'dueOn' | 'milestone'>) => !t.milestone && !!t.startOn && !!t.dueOn && t.dueOn > t.startOn;

/** The day a single-day task sits on: When, else its Deadline; a milestone sits on its Deadline. */
export const calDay = (t: Pick<CalTask, 'startOn' | 'dueOn' | 'milestone'>) => (t.milestone ? (t.dueOn ?? t.startOn) : (t.startOn ?? t.dueOn));

export const isWeekend = (d: string) => {
  const w = weekday(d);
  return w === 0 || w === 6;
};

export const startOfWeek = (d: string, weekStart: 0 | 1) => plusDays(d, -((weekday(d) - weekStart + 7) % 7));
export const monthStart = (d: string) => `${d.slice(0, 8)}01`;
/** The first day of the month `n` months from the month of `d`. */
export function addMonths(d: string, n: number): string {
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, '0')}-01`;
}
export const monthEnd = (d: string) => plusDays(addMonths(d, 1), -1);

export const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
export const fmtMin = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** The minute of the day at `px` from the top of the hours grid, on the 30-minute slot it falls in (or the nearest one). */
export function minuteAt(px: number, round: 'floor' | 'nearest' = 'floor'): number {
  const raw = (px / HOUR_PX) * 60;
  const s = round === 'nearest' ? Math.round(raw / SLOT_MIN) * SLOT_MIN : Math.floor(raw / SLOT_MIN) * SLOT_MIN;
  return Math.max(0, Math.min(24 * 60 - SLOT_MIN, s));
}

/** The days a mode shows around `anchor`: a day, a week, or six whole weeks from the week of the 1st (the grid never jumps). */
export function periodOf(mode: CalendarMode, anchor: string, weekStart: 0 | 1): [string, string] {
  if (mode === 'day') return [anchor, anchor];
  if (mode === 'week') {
    const s = startOfWeek(anchor, weekStart);
    return [s, plusDays(s, 6)];
  }
  const s = startOfWeek(monthStart(anchor), weekStart);
  return [s, plusDays(s, 41)];
}

/** ←/→: the anchor one period earlier / later (a month steps to the 1st of the month). */
export function shiftAnchor(mode: CalendarMode, anchor: string, n: number): string {
  if (mode === 'month') return addMonths(anchor, n);
  return plusDays(anchor, mode === 'week' ? 7 * n : n);
}

/** Every day from `from` to `to`, inclusive; without Saturdays and Sundays when `weekends` is false. */
export function daysOf(from: string, to: string, weekends = true): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = plusDays(d, 1)) if (weekends || !isWeekend(d)) out.push(d);
  return out;
}

export interface SpanOverride {
  id: string;
  startOn: string;
  dueOn: string;
}

/**
 * The items of `[from, to]`. `ghosts` says which tasks project their series (open, scheduled ones: the next occurrence
 * of a completed one already exists). `override` — the live preview of an edge being dragged.
 */
export function buildItems<T extends CalTask>(tasks: ReadonlyArray<T>, from: string, to: string, opts: { override?: SpanOverride | null; ghosts?: (t: T) => boolean } = {}): CalItem<T>[] {
  const out: CalItem<T>[] = [];
  for (const t0 of tasks) {
    const o = opts.override;
    const t = o && o.id === t0.id ? { ...t0, startOn: o.startOn, dueOn: o.dueOn } : t0;
    if (isSpan(t)) {
      if (t.dueOn! >= from && t.startOn! <= to) out.push({ key: t.id, task: t, start: t.startOn!, end: t.dueOn!, span: true, flag: true, ghost: false });
    } else {
      const d = calDay(t);
      if (d && d >= from && d <= to) out.push({ key: t.id, task: t, start: d, end: d, span: false, flag: !t.milestone && t.dueOn === d, ghost: false });
    }
    if (opts.ghosts?.(t0)) for (const g of ghostDates(t0, from, to)) out.push({ key: `${t0.id}~${g}`, task: t0, start: g, end: g, span: false, flag: false, ghost: true });
  }
  return out;
}

/** Bars first (earlier, then longer), then chips: timed by time, untimed, ghosts last. */
export const itemOrder = (a: CalItem, b: CalItem) =>
  Number(b.span) - Number(a.span) ||
  (a.span && b.span ? a.start.localeCompare(b.start) || daysBetween(b.start, b.end) - daysBetween(a.start, a.end) : 0) ||
  Number(a.ghost) - Number(b.ghost) ||
  (a.task.startTime ?? '99').localeCompare(b.task.startTime ?? '99') ||
  a.task.title.localeCompare(b.task.title);

export interface Seg<T extends CalTask = CalTask> {
  item: CalItem<T>;
  c0: number;
  c1: number;
  lane: number;
  /** continues from the previous row / into the next row */
  contL: boolean;
  contR: boolean;
}

/** Lanes for one row of visible day columns (a bar keeps one lane across the row). */
export function layoutRow<T extends CalTask>(items: ReadonlyArray<CalItem<T>>, cols: ReadonlyArray<string>): { segs: Seg<T>[]; lanes: number } {
  const segs: Seg<T>[] = [];
  const occ: boolean[][] = [];
  for (const it of items.toSorted(itemOrder)) {
    const c0 = cols.findIndex((d) => d >= it.start);
    let c1 = -1;
    for (let i = cols.length - 1; i >= 0; i--)
      if (cols[i]! <= it.end) {
        c1 = i;
        break;
      }
    if (c0 < 0 || c1 < c0) continue;
    let lane = 0;
    while (occ[lane]?.slice(c0, c1 + 1).some(Boolean)) lane++;
    occ[lane] ??= [];
    for (let c = c0; c <= c1; c++) occ[lane]![c] = true;
    segs.push({ item: it, c0, c1, lane, contL: it.start < cols[c0]!, contR: it.end > cols[c1]! });
  }
  return { segs, lanes: occ.length };
}

export interface Piece<T extends CalTask = CalTask> {
  seg: Seg<T>;
  c0: number;
  c1: number;
}

/**
 * Fit a row into `cap` lanes. A day whose items don't fit shows lanes 0…cap-2 and "+N more" in the last lane; a bar in
 * the last lane is cut around such days.
 */
export function fitRow<T extends CalTask>(segs: ReadonlyArray<Seg<T>>, ncols: number, cap: number): { pieces: Piece<T>[]; more: Array<{ col: number; count: number }> } {
  const K = Math.max(1, cap);
  const maxLane = Array<number>(ncols).fill(-1);
  for (const s of segs) for (let c = s.c0; c <= s.c1; c++) maxLane[c] = Math.max(maxLane[c]!, s.lane);
  const over = maxLane.map((m) => m >= K);
  const pieces: Piece<T>[] = [];
  const hidden = Array<number>(ncols).fill(0);
  for (const s of segs) {
    if (s.lane < K - 1) {
      pieces.push({ seg: s, c0: s.c0, c1: s.c1 });
      continue;
    }
    let run = -1;
    for (let c = s.c0; c <= s.c1 + 1; c++) {
      const vis = c <= s.c1 && !over[c] && s.lane === K - 1;
      if (c <= s.c1 && !vis) hidden[c]!++;
      if (vis && run < 0) run = c;
      if (!vis && run >= 0) {
        pieces.push({ seg: s, c0: run, c1: c - 1 });
        run = -1;
      }
    }
  }
  return { pieces, more: over.flatMap((o, col) => (o ? [{ col, count: hidden[col]! }] : [])) };
}

export interface Block<T extends CalTask = CalTask> {
  item: CalItem<T>;
  min: number;
  col: number;
  ncols: number;
}

/** A chip of the hours grid: on its When day with a time (a bar, a milestone and a Deadline-only chip stay all-day). */
export const isTimed = (it: CalItem) => !it.span && !!it.task.startTime && !it.task.milestone && (it.ghost || it.task.startOn === it.start);

/** Timed tasks of one day: one-hour blocks, overlapping ones side by side. */
export function layoutTimed<T extends CalTask>(items: ReadonlyArray<CalItem<T>>, dur = 60): Block<T>[] {
  const sorted = items.map((item) => ({ item, min: toMin(item.task.startTime ?? '00:00') })).toSorted((a, b) => a.min - b.min || itemOrder(a.item, b.item));
  const out: Block<T>[] = [];
  let cluster: Block<T>[] = [];
  let ends: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    for (const b of cluster) b.ncols = ends.length;
    out.push(...cluster);
    cluster = [];
    ends = [];
  };
  for (const { item, min } of sorted) {
    if (min >= clusterEnd) flush();
    let col = ends.findIndex((e) => e <= min);
    if (col < 0) col = ends.length;
    ends[col] = min + dur;
    clusterEnd = Math.max(clusterEnd, min + dur);
    cluster.push({ item, min, col, ncols: 1 });
  }
  flush();
  return out;
}

/** Where a drop lands: a day (month cell), a day's all-day strip, a time slot, or Unscheduled (null). */
export type CalDrop = { day: string; at: 'cell' } | { day: string; at: 'allday' } | { day: string; at: 'slot'; min: number } | null;

export type DatePatch = Partial<Pick<CalTask, 'startOn' | 'startTime' | 'dueOn'>>;

/**
 * What a drop changes (`tasks.task.update` fields), null when nothing. A bar keeps its length: both dates move by the
 * days between where it was grabbed (`grabDay`) and where it was dropped. A time slot sets When + time; the all-day
 * strip clears the time; a month cell keeps it. A Deadline-only task moves its Deadline; a milestone moves on its
 * Deadline (with its When, if any). A task whose When and Deadline are the same day keeps them together. Unscheduled
 * clears every date.
 */
export function dropPatch(t: CalTask, drop: CalDrop, grabDay?: string | null): DatePatch | null {
  const diff = (p: DatePatch): DatePatch | null => {
    const out: DatePatch = {};
    for (const k of Object.keys(p) as Array<keyof DatePatch>) if (p[k] !== t[k]) out[k] = p[k];
    return Object.keys(out).length ? out : null;
  };
  if (drop === null) return diff({ startOn: null, startTime: null, dueOn: null });
  const { day } = drop;
  if (drop.at === 'slot') {
    const time = fmtMin(drop.min);
    if (isSpan(t)) return diff({ startOn: day, startTime: time, dueOn: plusDays(t.dueOn!, daysBetween(t.startOn!, day)) });
    if (t.startOn && t.dueOn === t.startOn) return diff({ startOn: day, startTime: time, dueOn: day });
    return diff({ startOn: day, startTime: time });
  }
  if (isSpan(t)) {
    const delta = daysBetween(grabDay ?? t.startOn!, day);
    return delta ? diff({ startOn: plusDays(t.startOn!, delta), dueOn: plusDays(t.dueOn!, delta), ...(drop.at === 'allday' && { startTime: null }) }) : drop.at === 'allday' ? diff({ startTime: null }) : null;
  }
  const time = drop.at === 'allday' ? null : t.startTime;
  if (t.milestone && t.dueOn) {
    const delta = daysBetween(t.dueOn, day);
    return diff({ dueOn: day, ...(t.startOn && { startOn: plusDays(t.startOn, delta) }) });
  }
  if (!t.startOn && t.dueOn) return diff({ dueOn: day });
  if (t.startOn && t.dueOn === t.startOn) return diff({ startOn: day, dueOn: day, startTime: time });
  return diff({ startOn: day, startTime: time });
}

/** Dragging an edge of a bar: When (never after the Deadline) or the Deadline (never before When). */
export function edgePatch(t: CalTask, edge: 'start' | 'end', day: string): DatePatch | null {
  if (!t.startOn || !t.dueOn) return null;
  if (edge === 'start') {
    const s = day > t.dueOn ? t.dueOn : day;
    return s === t.startOn ? null : { startOn: s };
  }
  const e = day < t.startOn ? t.startOn : day;
  return e === t.dueOn ? null : { dueOn: e };
}

/** The days a drop would cover while dragging (a bar keeps its length, shifted by where it was grabbed). */
export function previewRange(t: Pick<CalTask, 'startOn' | 'dueOn' | 'milestone'> | undefined, grabDay: string | null, overDay: string | null): [string, string] | null {
  if (!t || !overDay) return null;
  if (!isSpan(t)) return [overDay, overDay];
  const delta = daysBetween(grabDay ?? t.startOn!, overDay);
  return [plusDays(t.startOn!, delta), plusDays(t.dueOn!, delta)];
}
