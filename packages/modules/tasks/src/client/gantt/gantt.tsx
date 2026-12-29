/**
 * Gantt (L5c, plan §3; prototype tasks/Gantt.tsx + tasks/ganttModel.ts → `domain/gantt.ts`): a sticky column of names
 * with each task's dates under its name, a sticky header of months and weeks (days when zoomed in), one band per
 * project when there are several, and bars that carry how long the work is.
 *
 *  - rows are the subtask tree (fold a parent); a parent without dates gets a summary bracket over its subtasks;
 *    “Without dates” at the bottom — a click on a day of its row sets When, a drag across days sets When → Deadline
 *  - a bar runs When → Deadline (one date alone — a one-day bar); a milestone is a diamond and a line down the chart
 *  - drag a bar to move both dates, an end to move that date (pulling the missing end out gives the task a length);
 *    the drag is counted in columns, so with weekends hidden a bar keeps its working days; ←/→ move the cursor's bar
 *    a day (⇧ a week), ↵ opens it, W / D — the date pickers of the screen
 *  - every change is ONE batch (`moveDates` → `commit` → `runBatch`, one Undo / ⌘Z); “Move dependents” (off by
 *    default — D2) moves what waits on the task in the same batch
 *  - arrows only for `blocks`; Critical path picks out the chain that decides when it all ends
 *  - zoom: − / Fit / +, ⌘/Ctrl + wheel, drag the date axis (double-click it = fit); Today; Weekends on the axis
 *  - Baseline → “Keep the plan”: `tasks.baseline` of this project / saved view, drawn under the bars with the slip
 *  - cycles of a development project are bands on the axis when `cycles` is given (L5d feeds it)
 * No drag-to-link, no highlight of broken links (D17).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Icon as Glyph, useEntities } from '@koles/client';
import { buildRows, chartWindow, criticalPath, depGraph, dependentsMove, dragResult, isWeekend, makeAxis, spanOf, UNDATED, type Axis, type DragWhat } from '../../domain/gantt.ts';
import { daysBetween, plusDays } from '../../domain/dates.ts';
import { BASELINE, type BaselineData } from '../../shared.ts';
import { fmtDay } from '../calendar/state.ts';
import { mod } from '../keys.ts';
import { useList } from '../list.tsx';
import { isClosed, useScreen, type KeyLike, type Task } from '../model.ts';
import { snap } from '../snapshot.ts';
import type { LayoutViewProps } from '../project.tsx';
import { cx, Floating, hueColor, Icon } from '../ui.tsx';
import { colourOf, fmtSpan, hsl, TaskRowG, UndatedRowG, type Colour, type RowApi } from './parts.tsx';
import { ganttPrefs, setGanttPrefs, type GanttCycle } from './prefs.ts';
import { GANTT_CSS } from './styles.ts';

export interface GanttProps extends LayoutViewProps {
  /** cycles of the development project(s) shown (L5d): bands on the axis; none → nothing is drawn */
  cycles?: GanttCycle[];
}

const ZOOM_MIN = 0.15;
const ZOOM_MAX = 8;
const LAB_MIN = 170;
const HEAD = 62;
const BAND = 30;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

interface Drag {
  id: string;
  what: DragWhat;
  x0: number;
  cols: number;
  moved: boolean;
}
interface Plan {
  id: string;
  c0: number;
  c1: number;
  /** the pointer is down: a drag across days */
  down: boolean;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidth(texts: string[]) {
  if (typeof document === 'undefined') return 200; // no layout outside a browser (a server render in tests)
  measureCtx ??= document.createElement('canvas').getContext('2d');
  if (!measureCtx) return 200;
  measureCtx.font = '500 13px Inter, system-ui, sans-serif';
  return texts.reduce((w, t) => Math.max(w, measureCtx!.measureText(t).width), 0);
}

export function GanttView({ tasks: all, scopeKey, cycles }: GanttProps) {
  const ctx = useList();
  const { data, actions } = ctx;
  const { selection, layoutKeys } = useScreen();
  const prefs = ganttPrefs.use();
  const t0 = data.today;
  const solo = data.people.length <= 1;
  const tasks = useMemo(() => all.filter((t) => t.category !== 'cancelled'), [all]);

  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 1000, h: 520 });
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [drag, setDrag] = useState<Drag | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  /** after a zoom, keep this day `off` px from the chart's left edge */
  const pendingScroll = useRef<{ day: number; off: number } | null>(null);
  const scrolled = useRef(false);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => e && setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ---------------- rows, links, the critical path ---------------- */
  const projectOrder = useMemo(() => [...data.projects, ...data.archived].map((p) => p.id), [data.projects, data.archived]);
  const built = useMemo(() => buildRows(tasks, projectOrder, collapsed), [tasks, projectOrder, collapsed]);
  const { rows, dated, scheduled, undatedCount } = built;
  const { waitsOn, blocks } = useMemo(() => depGraph(tasks), [tasks]);
  const crit = useMemo(
    () =>
      prefs.critical
        ? criticalPath(
            dated.filter((x) => !x.summary),
            waitsOn,
          )
        : new Set<string>(),
    [prefs.critical, dated, waitsOn],
  );

  /* ---------------- the axis ---------------- */
  const labelNeed = useMemo(() => textWidth(tasks.map((t) => `${t.key}  ${t.title}`)), [tasks]);
  const lab = Math.round(prefs.labelW ? clamp(prefs.labelW, LAB_MIN, size.w * 0.6) : clamp(labelNeed + 84, 240, Math.min(420, size.w * 0.38)));
  const viewport = Math.max(200, size.w - lab - 2);
  // the window as two days: the axis (and every row drawn on it) stays the same object while they do not change
  const win = useMemo(
    () =>
      chartWindow(
        dated.map((x) => x.span),
        t0,
      ),
    [dated, t0],
  );
  const layout = useMemo(() => {
    let last = win.to;
    let axis: Axis = makeAxis(win.from, last, prefs.weekends);
    const fitPx = clamp(viewport / axis.days.length, 8, 32);
    const px = clamp(fitPx * prefs.zoom, 2, 160);
    // a short plan at a wide scale would stop in the middle of the pane: the axis goes on to the edge
    while (axis.days.length * px < viewport) {
      last = plusDays(last, 7);
      axis = makeAxis(win.from, last, prefs.weekends);
    }
    return { axis, px, fitPx, W: Math.ceil(axis.days.length * px) };
  }, [win.from, win.to, prefs.weekends, prefs.zoom, viewport]);
  const { axis, px, fitPx, W } = layout;
  const xAt = (i: number) => Math.round(i * px);
  const colCenter = (day: string) => xAt(axis.startIdx(day)) + px / 2;
  const onAxis = (day: string) => day >= axis.days[0]! && day <= axis.days.at(-1)!;

  const nTask = rows.filter((r) => r.kind === 'task' || r.kind === 'undated').length;
  const nBand = rows.length - nTask;
  const rowH = clamp(Math.floor((size.h - HEAD - 2 - nBand * BAND) / Math.max(nTask, 1)), 36, 46);
  const barH = clamp(Math.round(rowH * 0.6), 18, 26);
  const oneLine = rowH - 6 - (prefs.dates ? 13 : 0) < 32;

  /* ---------------- the header: months, weeks / days, lines, weekends ---------------- */
  const header = useMemo(() => {
    const lines: ReactNode[] = [];
    const ticks: ReactNode[] = [];
    const months: Array<{ ym: string; i0: number; i1: number }> = [];
    const shade: ReactNode[] = [];
    const daily = px >= 20;
    let lastLabel = -Infinity;
    axis.days.forEach((d, i) => {
      const prev = i > 0 ? axis.days[i - 1]! : null;
      const weekStarts = i === 0 || weekdayOf(d) === 1 || (prev !== null && daysBetween(prev, d) > 1);
      const monthStarts = prev !== null && prev.slice(0, 7) !== d.slice(0, 7);
      const x = xAt(i);
      if (monthStarts) lines.push(<div key={`l${i}`} className="g-line strong" style={{ left: x }} />);
      else if (weekStarts && i > 0) lines.push(<div key={`l${i}`} className="g-line" style={{ left: x }} />);
      else if (daily && i > 0) lines.push(<div key={`l${i}`} className="g-line faint" style={{ left: x }} />);
      if (axis.weekends && isWeekend(d)) shade.push(<div key={`w${i}`} className="g-weekend" style={{ left: x, width: xAt(i + 1) - x }} />);
      if (daily) {
        ticks.push(
          <div key={`t${i}`} className={cx('g-day', d === t0 && 'today', isWeekend(d) && 'weekend')} style={{ left: x, width: xAt(i + 1) - x }} data-day={d}>
            {px >= 30 && <span className="g-dow">{fmtDay(d, { weekday: 'narrow' })}</span>}
            {Number(d.slice(8, 10))}
          </div>,
        );
      } else if (weekStarts && (i === 0 || x - lastLabel >= 52)) {
        lastLabel = x;
        ticks.push(
          <div key={`t${i}`} className={cx('g-week', i === 0 && 'edge')} style={{ left: i === 0 ? 4 : x }}>
            {fmtDay(d)}
          </div>,
        );
      }
      const m = months.at(-1);
      if (!m || m.ym !== d.slice(0, 7)) months.push({ ym: d.slice(0, 7), i0: i, i1: i });
      else m.i1 = i;
    });
    const monthEls = months.map((m) => {
      const left = xAt(m.i0);
      const width = xAt(m.i1 + 1) - left;
      const first = `${m.ym}-01`;
      return (
        <div key={m.ym} className="g-month" style={{ left, width }}>
          <span>{width > 60 ? fmtDay(first, { month: 'long', year: 'numeric' }) : fmtDay(first, { month: 'short' })}</span>
        </div>
      );
    });
    return { lines, ticks, monthEls, shade };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- xAt is derived from px
  }, [axis, px, t0]);

  const milestones = rows.flatMap((r) => (r.kind === 'task' && r.task.milestone && !r.summary ? [r] : []));
  const todayX = onAxis(t0) ? colCenter(t0) : null;
  const bands = (cycles ?? [])
    .filter((c) => axis.days.length && c.end >= axis.days[0]! && c.start <= axis.days.at(-1)!)
    .toSorted((a, b) => a.number - b.number)
    .map((c) => ({ c, x0: xAt(axis.startIdx(c.start)), x1: xAt(axis.endIdx(c.end) + 1) }));

  /* ---------------- the kept plan of this scope ---------------- */
  const baselines = useEntities<BaselineData>(BASELINE);
  // complete snapshots (K6): a withheld date or list reads as none
  const baseline = useMemo(() => baselines.map((b) => snap(b)).filter((b) => b.data.scope === scopeKey).toSorted((a, b) => b.data.takenAt.localeCompare(a.data.takenAt))[0], [baselines, scopeKey]);
  const showBase = prefs.baseline && !!baseline;
  const canPlan = actions.can('tasks.baseline.take');

  /* ---------------- scroll: today on open, the anchor after a zoom ---------------- */
  useLayoutEffect(() => {
    const f = frame.current;
    if (!f) return;
    if (pendingScroll.current) {
      const { day, off } = pendingScroll.current;
      pendingScroll.current = null;
      f.scrollLeft = Math.max(0, day * px - off);
    } else if (!scrolled.current && size.w > 0) {
      scrolled.current = true;
      if (todayX !== null) f.scrollLeft = Math.max(0, todayX - viewport * 0.3);
    }
  });

  const zoomTo = useCallback(
    (zoom: number, clientX?: number) => {
      const f = frame.current;
      const z = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
      if (f) {
        const box = f.getBoundingClientRect();
        const off = clientX !== undefined ? Math.max(0, clientX - box.left - lab) : viewport / 2;
        pendingScroll.current = { day: (f.scrollLeft + off) / px, off };
      }
      setGanttPrefs({ zoom: z });
    },
    [lab, viewport, px],
  );
  const toToday = () => {
    const f = frame.current;
    if (f && todayX !== null) f.scrollTo({ left: Math.max(0, todayX - viewport * 0.3), behavior: 'smooth' });
  };

  // ⌘/Ctrl + wheel (a trackpad pinch arrives as many small deltas) — summed and applied once a frame
  const wheel = useRef({ delta: 0, x: 0, raf: 0 });
  const zoomRef = useRef(zoomTo);
  useEffect(() => {
    zoomRef.current = zoomTo;
  });
  useEffect(() => {
    const f = frame.current;
    if (!f) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      wheel.current.delta += e.deltaY;
      wheel.current.x = e.clientX;
      if (wheel.current.raf) return;
      wheel.current.raf = requestAnimationFrame(() => {
        wheel.current.raf = 0;
        const factor = Math.exp(-wheel.current.delta / 300);
        wheel.current.delta = 0;
        zoomRef.current(ganttPrefs.get().zoom * factor, wheel.current.x);
      });
    };
    f.addEventListener('wheel', onWheel, { passive: false });
    return () => f.removeEventListener('wheel', onWheel);
  }, []);

  // the date axis is a handle: drag right to stretch the plan, left to squeeze it; the first day in view stays put
  const lastDown = useRef({ at: 0, what: '' });
  /** preventDefault on pointerdown swallows dblclick, so a double press is recognised here */
  const doublePress = (what: string) => {
    const now = performance.now();
    const hit = lastDown.current.what === what && now - lastDown.current.at < 350;
    lastDown.current = { at: hit ? 0 : now, what };
    return hit;
  };
  const startStretch = (e: ReactPointerEvent) => {
    const f = frame.current;
    if (e.button !== 0 || !f) return;
    e.preventDefault();
    if (doublePress('axis')) return setGanttPrefs({ zoom: 1 });
    const left = f.getBoundingClientRect().left + 1 + lab;
    const px0 = px;
    const firstDay = f.scrollLeft / px0;
    const off0 = Math.max(40, e.clientX - left);
    const x0 = e.clientX;
    let moved = false;
    let raf = 0;
    let pending: number | null = null;
    document.body.classList.add('g-stretching');
    const apply = () => {
      raf = 0;
      if (pending === null) return;
      const off = Math.max(12, off0 + pending - x0);
      pending = null;
      pendingScroll.current = { day: firstDay, off: 0 };
      setGanttPrefs({ zoom: clamp((px0 * off) / off0 / fitPx, ZOOM_MIN, ZOOM_MAX) }, false);
    };
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - x0) > 2) moved = true;
      if (!moved) return;
      pending = ev.clientX;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.classList.remove('g-stretching');
      if (raf) {
        cancelAnimationFrame(raf);
        apply();
      }
      if (moved) setGanttPrefs({});
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // the names column is dragged by its right edge; only the column and the arrows follow live
  const startLabelResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const st = stage.current;
    if (!st || e.button !== 0) return;
    e.preventDefault();
    if (doublePress('grip')) return setGanttPrefs({ labelW: null });
    const grip = e.currentTarget;
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('dragging');
    const from = lab;
    const x0 = e.clientX;
    let width = from;
    let raf = 0;
    const move = (ev: PointerEvent) => {
      width = Math.round(clamp(from + ev.clientX - x0, LAB_MIN, st.clientWidth * 0.6));
      st.style.setProperty('--lab', `${width}px`);
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(drawArrows);
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      grip.classList.remove('dragging');
      // the final value, not a removal: without a re-render the variable would be gone
      st.style.setProperty('--lab', `${width}px`);
      if (width !== from) setGanttPrefs({ labelW: width });
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  };

  /* ---------------- arrows: drawn from where the bars actually are ---------------- */
  const critRef = useRef(crit);
  critRef.current = crit;
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const drawArrows = useCallback(() => {
    const el = body.current;
    const s = svg.current;
    if (!el || !s) return;
    const links = blocksRef.current;
    const cr = critRef.current;
    const origin = el.getBoundingClientRect();
    s.setAttribute('width', String(el.scrollWidth));
    s.setAttribute('height', String(el.scrollHeight));
    const wanted = new Set<string>();
    for (const [from, tos] of links) {
      wanted.add(from);
      for (const to of tos) wanted.add(to);
    }
    const boxes = new Map<string, DOMRect>();
    if (wanted.size)
      for (const n of el.querySelectorAll<HTMLElement>('[data-bar-id]')) {
        const id = n.dataset.barId!;
        if (wanted.has(id)) boxes.set(id, n.getBoundingClientRect());
      }
    let paths = '';
    for (const [from, tos] of links) {
      const a = boxes.get(from);
      if (!a) continue;
      for (const to of tos) {
        const b = boxes.get(to);
        if (!b) continue;
        const x1 = a.right - origin.left;
        const y1 = a.top + a.height / 2 - origin.top;
        const x2 = b.left - origin.left;
        const y2 = b.top + b.height / 2 - origin.top;
        const turn = x2 - 10 > x1 + 10 ? x1 + 10 : x2 - 12;
        const c = cr.has(from) && cr.has(to) ? ' class="crit"' : '';
        const d = x2 < x1 ? `M${x1} ${y1} H${x1 + 8} V${(y1 + y2) / 2} H${x2 - 12} V${y2} H${x2 - 5}` : `M${x1} ${y1} H${turn} V${y2} H${x2 - 5}`;
        paths += `<path${c} data-arrow="${from}>${to}" d="${d}"/>`;
        paths += `<polygon${c} points="${x2 - 5},${y2 - 3.5} ${x2},${y2} ${x2 - 5},${y2 + 3.5}"/>`;
      }
    }
    s.innerHTML = paths;
  }, []);
  useLayoutEffect(drawArrows);

  /* ---------------- writes: one batch per change ---------------- */
  const commitDates = (t: Task, next: { startOn: string | null; dueOn: string | null }, endCols: number) => {
    if (next.startOn === t.startOn && next.dueOn === t.dueOn) return;
    const deps = prefs.shiftDeps && endCols > 0 ? dependentsMove(data.byId, t.id, endCols, axis.weekends) : [];
    const s = spanOf({ ...next, milestone: t.milestone });
    actions.moveDates(t.id, next, deps, `${t.key || 'Task'} → ${s ? fmtSpan(s) : 'no dates'}`);
  };

  /* ---------------- the view's latest state for the stable row callbacks ---------------- */
  const live = useRef({ drag, plan, px, axis, data, ctx, commitDates });
  live.current = { drag, plan, px, axis, data, ctx, commitDates };
  const api: RowApi = useMemo(
    () => ({
      barDown: (e, id, what) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.currentTarget.closest<HTMLElement>('[data-bar-id]')?.setPointerCapture(e.pointerId);
        setDrag({ id, what, x0: e.clientX, cols: 0, moved: false });
      },
      barMove: (e) => {
        const d = live.current.drag;
        if (!d) return;
        const dx = e.clientX - d.x0;
        const cols = Math.round(dx / live.current.px);
        const moved = d.moved || Math.abs(dx) > 3;
        if (cols !== d.cols || moved !== d.moved) setDrag({ ...d, cols, moved });
      },
      barUp: (e) => {
        const { drag: d, data: dt, ctx: c, axis: ax } = live.current;
        setDrag(null);
        if (!d) return;
        const t = dt.byId.get(d.id);
        if (!t) return;
        if (!d.moved) {
          if (e.shiftKey) return c.toggleSelect(t.id, true);
          if (e.metaKey || e.ctrlKey) return c.toggleSelect(t.id);
          return c.setCursor(t.id);
        }
        const dx = e.clientX - d.x0;
        const cols = Math.round(dx / live.current.px);
        if (!cols) return;
        live.current.commitDates(t, dragResult(t, ax, d.what, cols), d.what === 'from' ? 0 : cols);
      },
      barCancel: () => setDrag(null),
      click: (e, id) => {
        const c = live.current.ctx;
        if (e.shiftKey) return c.toggleSelect(id, true);
        if (e.metaKey || e.ctrlKey) return c.toggleSelect(id);
        c.setCursor(id);
      },
      open: (id) => {
        const t = live.current.data.byId.get(id);
        if (t) live.current.ctx.openTask(t);
      },
      fold: (id) => setCollapsed((prev) => toggle(prev, id)),
      planDown: (e, id) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const col = colAt(e, live.current);
        setPlan({ id, c0: col, c1: col, down: true });
      },
      planMove: (e, id) => {
        const p = live.current.plan;
        const col = colAt(e, live.current);
        if (p?.down) {
          if (p.id === id && col !== p.c1) setPlan({ ...p, c1: col });
        } else if (!p || p.id !== id || p.c0 !== col) setPlan({ id, c0: col, c1: col, down: false });
      },
      planUp: (e, id) => {
        const { plan: p, axis: ax, data: dt, ctx: c } = live.current;
        setPlan(null);
        if (!p?.down || p.id !== id) return;
        const t = dt.byId.get(id);
        if (!t) return;
        const col = colAt(e, live.current);
        const [a, b] = [Math.min(p.c0, col), Math.max(p.c0, col)];
        const from = ax.days[a]!;
        const to = ax.days[b]!;
        const patch = a === b ? { startOn: from, dueOn: null } : { startOn: from, dueOn: to };
        c.actions.place(id, patch, `${t.key || 'Task'} → ${a === b ? `When ${fmtDay(from)}` : `${fmtDay(from)} – ${fmtDay(to)}`}`);
      },
      planLeave: (id) => setPlan((p) => (p && p.id === id && !p.down ? null : p)),
    }),
    [],
  );

  /* ---------------- keys: ←/→ move the cursor's bar a day (⇧ a week) ---------------- */
  useEffect(() => {
    const onKey = (e: KeyLike) => {
      if (e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return false;
      const s = selection.get();
      const id = s.cursor ?? [...s.ids][0];
      const t = id ? data.byId.get(id) : undefined;
      if (!t || !spanOf(t)) return false;
      const step = e.shiftKey ? (axis.weekends ? 7 : 5) : 1;
      const cols = e.key === 'ArrowLeft' ? -step : step;
      commitDates(t, dragResult(t, axis, 'move', cols), cols);
      return true;
    };
    layoutKeys.set(() => onKey);
  });
  useEffect(() => () => layoutKeys.set(null), [layoutKeys]);

  /* ---------------- the kept plan: keep / hide / forget ---------------- */
  const keepPlan = () => {
    const ids = tasks.filter((t) => t.startOn || t.dueOn).map((t) => t.id);
    actions.takeBaseline(scopeKey, ids, ids.length);
    setGanttPrefs({ baseline: true });
  };

  /* ---------------- legend ---------------- */
  const legend = new Map<string, Colour>();
  for (const r of rows)
    if (r.kind === 'task' && !r.summary && !r.task.milestone) {
      const c = colourOf(r.task, prefs.colourBy, data.projectById, data.personName);
      if (!legend.has(c.key)) legend.set(c.key, c);
    }
  const legendItems = [...legend.values()].toSorted((a, b) => a.key.localeCompare(b.key));

  const toggleBand = (id: string) => setCollapsed((prev) => toggle(prev, id));
  const stageStyle = { '--lab': `${lab}px`, '--g-w': `${W}px`, '--g-row': `${rowH}px`, '--g-bar': `${barH}px` } as CSSProperties;
  const empty = !tasks.length;

  return (
    <div className="gantt" data-testid="gantt" data-weekends={prefs.weekends ? 'shown' : 'hidden'} data-days={axis.days.join(',')} data-px={px} data-lab={lab}>
      <style>{GANTT_CSS}</style>
      <div className="g-top">
        <div className="g-controls">
          <div className="g-seg" role="group" aria-label="Colour the bars by">
            {(['status', 'project', 'assignee'] as const)
              .filter((k) => k !== 'assignee' || !solo)
              .map((k) => (
                <button type="button" key={k} className={cx(prefs.colourBy === k && 'on')} onClick={() => setGanttPrefs({ colourBy: k })} data-gantt-colour={k}>
                  {k === 'status' ? 'Status' : k === 'project' ? 'Project' : 'Assignee'}
                </button>
              ))}
          </div>
          <Toggle on={prefs.weekends} onClick={() => setGanttPrefs({ weekends: !prefs.weekends })} id="weekends" title="Put Saturdays and Sundays on the axis">
            Weekends
          </Toggle>
          <Toggle on={prefs.critical} onClick={() => setGanttPrefs({ critical: !prefs.critical })} id="critical" title="Pick out the chain of tasks that decides when everything ends">
            Critical path
          </Toggle>
          <Toggle on={prefs.shiftDeps} onClick={() => setGanttPrefs({ shiftDeps: !prefs.shiftDeps })} id="shift" title="When you drag a task later, what waits on it (blocks) moves by the same days — in the same Undo">
            Move dependents
          </Toggle>
          <Toggle on={showBase} onClick={(e) => setMenu(menu ? null : e.currentTarget)} id="baseline" title="The agreed plan, drawn under the bars">
            Baseline <Icon.caret size={10} />
          </Toggle>
          <Toggle on={prefs.dates} onClick={() => setGanttPrefs({ dates: !prefs.dates })} id="dates" title="Each task's dates under its name">
            Dates
          </Toggle>
          <span className="g-sep" />
          <div className="g-seg" role="group" aria-label="Zoom">
            <button type="button" onClick={() => zoomTo(ganttPrefs.get().zoom / 1.3)} title={`Squeeze the time axis (${mod()} + scroll)`} aria-label="Zoom out" data-gantt-zoom="out">
              <Glyph name="minus" size={13} />
            </button>
            <button type="button" onClick={() => setGanttPrefs({ zoom: 1 })} title="Fit the plan to the pane (double-click the axis)" className={cx(Math.abs(prefs.zoom - 1) < 0.01 && 'on')} data-gantt-zoom="fit">
              Fit
            </button>
            <button type="button" onClick={() => zoomTo(ganttPrefs.get().zoom * 1.3)} title={`Stretch the time axis (${mod()} + scroll)`} aria-label="Zoom in" data-gantt-zoom="in">
              <Glyph name="plus" size={13} />
            </button>
          </div>
          <button type="button" className="g-toggle" onClick={toToday} data-gantt-today>
            Today
          </button>
          <span className="g-count" data-testid="gantt-count">
            {scheduled} scheduled{undatedCount ? ` · ${undatedCount} without dates` : ''}
          </span>
        </div>
        <div className="g-legend" aria-label="What the colours mean">
          {legendItems.map((c) => (
            <span key={c.key} className="g-key-pill" style={{ '--dot': hsl(c) } as CSSProperties}>
              <i />
              {c.name}
            </span>
          ))}
          {milestones.length > 0 && (
            <span className="g-key-pill milestone">
              <i />
              Milestone
            </span>
          )}
          {showBase && (
            <span className="g-key-pill base">
              <i />
              Baseline
            </span>
          )}
        </div>
      </div>

      <div ref={stage} className="g-stage" style={stageStyle}>
        <div ref={frame} className={cx('g-frame', oneLine && 'g-one-line')} data-testid="gantt-frame">
          <div className="g-inner">
            <div className="g-row g-head">
              <div className="g-label g-corner">{empty ? '' : 'Task'}</div>
              <div className="g-track g-axis" onPointerDown={startStretch} title="Drag left or right to squeeze or stretch the time axis · double-click to fit the plan" data-testid="gantt-axis">
                {header.lines}
                {header.monthEls}
                {header.ticks}
                {bands.map(({ c, x0, x1 }) => (
                  <div
                    key={c.id}
                    className={cx('g-cycle', c.current && 'current')}
                    style={{ left: x0 + 1, width: Math.max(2, x1 - x0 - 2) }}
                    title={`${c.name} · ${fmtDay(c.start)} – ${fmtDay(c.end)}${c.goal ? ` — ${c.goal}` : ''}`}
                    data-gantt-cycle={c.number}
                    onClick={() => c.onOpen?.()}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    {x1 - x0 > 46 && <span>{x1 - x0 > 90 ? c.name : c.number}</span>}
                  </div>
                ))}
                {todayX !== null && (
                  <>
                    <div className="g-mark today" style={{ left: todayX }} />
                    <div className="g-pill today" style={{ left: todayX }} data-testid="gantt-today">
                      Today
                    </div>
                  </>
                )}
                {milestones.map((r) => {
                  if (!onAxis(r.span.from)) return null;
                  const x = colCenter(r.span.from);
                  const closed = isClosed(r.task.category);
                  return (
                    <div key={r.task.id}>
                      <div className={cx('g-mark milestone', closed && 'done')} style={{ left: x }} />
                      <div className={cx('g-pill milestone', closed && 'done')} style={{ left: x }} title={r.task.title} data-testid="gantt-milestone-pill" onClick={() => api.click({ shiftKey: false, metaKey: false, ctrlKey: false }, r.task.id)} onDoubleClick={() => api.open(r.task.id)} onPointerDown={(e) => e.stopPropagation()}>
                        {closed && <Icon.check size={11} label="Done" />}{closed && ' '}
                        {r.task.title} · {fmtDay(r.span.from)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div ref={body} className="g-body">
              <div className="g-grid">
                {bands.map(({ c, x0, x1 }) => (c.number % 2 ? <div key={c.id} className="g-cycle-shade" style={{ left: x0, width: x1 - x0 }} /> : null))}
                {header.shade}
                {header.lines}
                {todayX !== null && <div className="g-today" style={{ left: todayX }} />}
                {milestones.map((r) => (onAxis(r.span.from) ? <div key={r.task.id} className={cx('g-milestone', isClosed(r.task.category) && 'done')} data-testid="gantt-milestone-line" style={{ left: colCenter(r.span.from) }} /> : null))}
              </div>
              <svg ref={svg} className="g-arrows" data-testid="gantt-arrows" />
              {rows.map((r) => {
                if (r.kind === 'band') {
                  const p = r.id ? data.projectById.get(r.id) : undefined;
                  return (
                    <div key={`band-${r.id}`} className="g-row g-sect" data-gantt-band={r.id || 'none'} data-testid="gantt-band">
                      <div className="g-label g-sect-name" onClick={() => toggleBand(r.id)}>
                        <Icon.chevron size={11} open={!collapsed.has(r.id)} />
                        <span className="g-dot" style={{ background: p ? hueColor(p.color) : '#a1a1aa' }} />
                        {p?.name ?? 'No project'}
                        <span className="g-sect-count">{r.count}</span>
                      </div>
                      <div className="g-track" />
                    </div>
                  );
                }
                if (r.kind === 'undatedHead')
                  return (
                    <div key="undated-head" className="g-row g-sect" data-gantt-band="undated" data-testid="gantt-undated-head">
                      <div className="g-label g-sect-name" onClick={() => toggleBand(UNDATED)}>
                        <Icon.chevron size={11} open={!collapsed.has(UNDATED)} />
                        Without dates
                        <span className="g-sect-count">{r.count}</span>
                      </div>
                      <div className="g-track g-sect-hint">Click a day in a row to plan it then — drag across days for When → Deadline</div>
                    </div>
                  );
                if (r.kind === 'undated') {
                  const t = r.task;
                  const g = plan?.id === t.id ? ([Math.min(plan.c0, plan.c1), Math.max(plan.c0, plan.c1)] as [number, number]) : null;
                  const label = g ? (g[0] === g[1] ? `When ${fmtDay(axis.days[g[0]]!)}` : `${fmtDay(axis.days[g[0]]!)} – ${fmtDay(axis.days[g[1]]!)}`) : '';
                  return <UndatedRowG key={t.id} task={t} project={t.projectId ? data.projectById.get(t.projectId) : undefined} api={api} px={px} ghost={g} label={label} cursor={ctx.cursor === t.id} selected={ctx.selected.has(t.id)} />;
                }
                const t = r.task;
                const dragging = drag?.id === t.id ? drag : null;
                const preview = dragging && dragging.cols ? spanOf({ ...dragResult(t, axis, dragging.what, dragging.cols), milestone: t.milestone }) : null;
                return (
                  <TaskRowG
                    key={t.id}
                    row={r}
                    api={api}
                    axis={axis}
                    px={px}
                    today={t0}
                    colourBy={prefs.colourBy}
                    projects={data.projectById}
                    personName={data.personName}
                    solo={solo}
                    showDates={prefs.dates}
                    crit={crit.has(t.id)}
                    cursor={ctx.cursor === t.id}
                    selected={ctx.selected.has(t.id)}
                    folded={collapsed.has(t.id)}
                    preview={preview}
                    moving={!!dragging?.moved}
                    was={showBase ? baseline.data.dates[t.id] : undefined}
                  />
                );
              })}
              {empty && (
                <div className="g-row g-sect">
                  <div className="g-label g-sect-name">Nothing here yet</div>
                  <div className="g-track g-sect-hint">Add a task above — give it a When or a Deadline to see it on the timeline</div>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="g-lab-grip" onPointerDown={startLabelResize} title="Drag to widen or narrow the names · double-click to fit them" data-testid="gantt-lab-grip" />
      </div>

      {menu && (
        <Floating anchor={menu} onClose={() => setMenu(null)} width={280} testId="gantt-baseline-menu">
          {baseline && (
            <div className="px-2 pt-1 pb-1.5 text-[11.5px] text-zinc-400" data-testid="baseline-info">
              Kept {fmtDay(data.dayOf(baseline.data.takenAt))} by {data.personName(baseline.data.takenBy)} · {Object.keys(baseline.data.dates).length} tasks
            </div>
          )}
          <MenuRow disabled={!canPlan} onClick={() => (setMenu(null), keepPlan())} testId="baseline-keep" title={canPlan ? undefined : 'Your role may not change the project’s plan'}>
            <Icon.flag size={12} className="text-zinc-400" /> {baseline ? 'Keep the plan as it is now (replaces it)' : 'Keep the plan as it is now'}
          </MenuRow>
          {baseline && (
            <MenuRow onClick={() => (setMenu(null), setGanttPrefs({ baseline: !prefs.baseline }))} testId="baseline-toggle">
              <span className="w-3" /> {prefs.baseline ? 'Hide it' : 'Show it'}
            </MenuRow>
          )}
          {baseline && (
            <MenuRow disabled={!canPlan} onClick={() => (setMenu(null), actions.forgetBaseline(baseline.id))} danger testId="baseline-forget">
              <span className="w-3" /> Forget it
            </MenuRow>
          )}
        </Floating>
      )}
    </div>
  );
}

const weekdayOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const toggle = (s: ReadonlySet<string>, id: string) => {
  const n = new Set(s);
  if (n.has(id)) n.delete(id);
  else n.add(id);
  return n;
};
/** The column under the pointer on a track. */
const colAt = (e: ReactPointerEvent<HTMLElement>, v: { px: number; axis: Axis }) => clamp(Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left) / v.px), 0, v.axis.days.length - 1);

function Toggle({ on, onClick, id, title, children }: { on: boolean; onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void; id: string; title: string; children: ReactNode }) {
  return (
    <button type="button" className={cx('g-toggle', on && 'on')} onClick={onClick} aria-pressed={on} title={title} data-gantt-toggle={id}>
      {children}
    </button>
  );
}

function MenuRow({ onClick, children, danger, testId, disabled, title }: { onClick: () => void; children: ReactNode; danger?: boolean; testId?: string; disabled?: boolean; title?: string }) {
  return (
    <button type="button" disabled={disabled} title={title} onClick={onClick} data-testid={testId} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100 disabled:opacity-40', danger && 'text-red-600')}>
      {children}
    </button>
  );
}
