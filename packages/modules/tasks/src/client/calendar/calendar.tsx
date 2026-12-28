/**
 * Calendar (L5b-3, plan §3; prototype tasks/Calendar.tsx + tasks/calendar/*): Month / Week / Day. A task sits on When,
 * else on its Deadline with a flag; When and Deadline on different days — one bar across them; the hours grid of Week
 * / Day holds the tasks with a time. Future occurrences of a scheduled series are ghosts (click → the series).
 * Unscheduled (tasks without dates) is a panel at the right: drag from it onto a day = When, drop into it = no dates.
 *
 * Drags go through the screen's DndContext (`DropZone` of each cell / slot / the panel) and end in ONE
 * `tasks.task.update` (one batch, one Undo): a day → When (a bar keeps its length — both dates move), a time slot →
 * When + time (30-minute slots), the all-day strip → no time, an edge of a bar → When / the Deadline. A click on an
 * empty day / slot → quick add with that date / time. Keys: M / W / D (with no task under the cursor — W / D are the
 * When / Deadline pickers of a selected task, the keyboard way to reschedule), ←/→ the period, T today. The mode is
 * in `BoardOpts.calendar` (the saved view); week start, weekends and the panel — this device (`state.ts`).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDndMonitor, useDroppable } from '@dnd-kit/core';
import { buildItems, daysOf, dropPatch, fitRow, isSpan, isWeekend, layoutRow, minuteAt, monthEnd, monthStart, periodOf, previewRange, shiftAnchor, type CalDrop, type DatePatch, type SpanOverride } from '../../domain/calendar-layout.ts';
import { isOpen } from '../../domain/query.ts';
import type { CalendarMode } from '../../shared.ts';
import type { CardDrag, DropZone } from '../layout-opts.ts';
import { useList } from '../list.tsx';
import { useScreen, type KeyLike, type Task } from '../model.ts';
import type { LayoutViewProps } from '../project.tsx';
import { QuickAddDialog } from '../quick-add.tsx';
import { cx, Icon } from '../ui.tsx';
import { CalChip, CalCtx, MorePopover, SpanBar, useCal, type CalCtxValue, type CalDragState, type TaskItem } from './parts.tsx';
import { calPrefs, clickSuppressed, dayNum, dayUnder, dragInfo, dropLabel, fmtDay, setCalPrefs, suppressClick, trackPointer } from './state.ts';
import { TimeGrid } from './time-grid.tsx';

const MODES: Array<{ id: CalendarMode; label: string; key: string }> = [
  { id: 'month', label: 'Month', key: 'M' },
  { id: 'week', label: 'Week', key: 'W' },
  { id: 'day', label: 'Day', key: 'D' },
];
const IDLE: CalDragState = { taskId: null, grabDay: null, overDay: null, overMin: null };

export function CalendarView({ tasks: all, project, defaults, opts, setOpts }: LayoutViewProps) {
  const { data, actions } = useList();
  const { selection, layoutKeys } = useScreen();
  const prefs = calPrefs.use();
  const { weekStart, weekends } = prefs;
  const mode: CalendarMode = opts.calendar ?? 'month';
  const [anchor, setAnchor] = useState(data.today);
  const [drag, setDrag] = useState<CalDragState>(IDLE);
  const [override, setOverride] = useState<SpanOverride | null>(null);
  const [quick, setQuick] = useState<{ day: string; min?: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const tasks = useMemo(() => all.filter((t) => t.category !== 'cancelled'), [all]);

  const [from, to] = periodOf(mode, anchor, weekStart);
  const items = useMemo(() => buildItems(tasks, from, to, { override, ghosts: (t) => isOpen(t) && !!t.recurrence }), [tasks, from, to, override]);
  const days = useMemo(() => daysOf(from, to, mode === 'day' || weekends), [from, to, mode, weekends]);
  const ms = monthStart(anchor);

  const shift = (n: number) => setAnchor((cur) => shiftAnchor(mode, cur, n));
  const setMode = (m: CalendarMode) => {
    // stepping into a week / day from a month keeps today when it is in that month, else the 1st
    if (mode === 'month' && m !== 'month') setAnchor(data.today >= ms && data.today <= monthEnd(ms) ? data.today : ms);
    setOpts({ calendar: m });
  };
  const openDay = (d: string) => {
    setAnchor(d);
    setOpts({ calendar: 'day' });
  };

  // re-registered every render: it reads the mode and the month shown now
  useEffect(() => {
    const onKey = (e: KeyLike) => {
    if (e.shiftKey || e.altKey) return false;
    const k = e.key.toLowerCase();
    const s = selection.get();
    const onTask = !!s.cursor || s.ids.size > 0;
    if (e.key === 'ArrowLeft') shift(-1);
    else if (e.key === 'ArrowRight') shift(1);
    else if (k === 't') setAnchor(data.today);
    else if (!onTask && (k === 'm' || k === 'w' || k === 'd')) setMode(k === 'm' ? 'month' : k === 'w' ? 'week' : 'day');
    else return false;
    return true;
    };
    layoutKeys.set(() => onKey);
  });
  useEffect(() => () => layoutKeys.set(null), [layoutKeys]);

  /* ---------------- drags: what is over what (previews), the pointer for the drop */
  type Over = Partial<DropZone & { calDay: string; grid: boolean; colRef: { current: HTMLElement | null } }> | undefined;
  const track = (over: Over) =>
    setDrag((p) => {
      if (!p.taskId) return p;
      const overDay = over?.calDay ?? null;
      const top = over?.grid ? over.colRef?.current?.getBoundingClientRect().top : undefined;
      const overMin = top !== undefined ? minuteAt(dragInfo.y - dragInfo.grabPx - top, dragInfo.timed ? 'nearest' : 'floor') : null;
      return p.overDay === overDay && p.overMin === overMin ? p : { ...p, overDay, overMin };
    });
  useDndMonitor({
    onDragStart(e) {
      const a = e.active.data.current as CardDrag | undefined;
      if (a?.kind !== 'card') return;
      const act = e.activatorEvent as PointerEvent;
      dragInfo.x = act.clientX;
      dragInfo.y = act.clientY;
      dragInfo.timed = !!a.timed;
      const init = e.active.rect.current.initial;
      dragInfo.grabPx = a.timed && init ? act.clientY - init.top : 0;
      const t = data.byId.get(a.taskId);
      dragInfo.grabDay = t && isSpan(t) ? (a.grabDay ?? dayUnder(act.clientX, act.clientY) ?? t.startOn) : null;
      trackPointer(true);
      setDrag({ taskId: a.taskId, grabDay: dragInfo.grabDay, overDay: null, overMin: null });
    },
    onDragMove: (e) => track(e.over?.data.current),
    onDragOver: (e) => track(e.over?.data.current),
    onDragEnd: () => (trackPointer(false), suppressClick(), setDrag(IDLE)),
    onDragCancel: () => (trackPointer(false), setDrag(IDLE)),
  });

  const place = (t: Task, patch: DatePatch | null) => {
    if (patch) actions.place(t.id, patch, dropLabel(t, patch, data.today));
  };
  const ctx: CalCtxValue = {
    drag,
    range: previewRange(drag.taskId ? data.byId.get(drag.taskId) : undefined, drag.grabDay, drag.overDay),
    openDay,
    quickAt: (day, min) => setQuick({ day, min }),
    pending: quick && quick.min !== undefined ? { day: quick.day, min: quick.min } : null,
    setOverride,
    place,
    dropOn: (id, drop: CalDrop) => {
      const t = data.byId.get(id);
      if (t) place(t, dropPatch(t, drop, dragInfo.grabDay));
    },
  };

  const title =
    mode === 'month'
      ? fmtDay(ms, { month: 'long', year: 'numeric' })
      : mode === 'day'
        ? fmtDay(anchor, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
        : weekTitle(days[0] ?? from, days.at(-1) ?? to);

  return (
    <CalCtx.Provider value={ctx}>
      <div ref={root} className="flex min-h-0 flex-1 select-none" data-testid="calendar" data-mode={mode} data-from={from} data-to={to} data-week-start={weekStart === 1 ? 'mon' : 'sun'} data-weekends={weekends ? 'shown' : 'hidden'}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-1.5 text-[12px]" data-testid="cal-bar">
            <button type="button" onClick={() => setAnchor(data.today)} title="Today (T)" data-testid="cal-today" className="h-7 rounded-md border border-zinc-200 px-2.5 font-medium hover:bg-zinc-50">
              Today
            </button>
            <button type="button" onClick={() => shift(-1)} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Previous" title="Previous (←)" data-testid="cal-prev">
              <Icon.chevron size={14} className="rotate-180" />
            </button>
            <button type="button" onClick={() => shift(1)} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Next" title="Next (→)" data-testid="cal-next">
              <Icon.chevron size={14} />
            </button>
            <span className="px-1 text-[15px] font-semibold" data-testid="cal-title">
              {title}
            </span>
            <span className="flex-1" />
            {mode !== 'day' && (
              <label className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-zinc-500 hover:bg-zinc-50" title="Show Saturday and Sunday">
                <input type="checkbox" checked={weekends} onChange={(e) => setCalPrefs({ weekends: e.target.checked })} className="accent-copper-600" data-testid="cal-weekends" />
                Weekends
              </label>
            )}
            <div className="flex h-7 items-center rounded-md border border-zinc-200 p-0.5" title="The week starts on">
              {([1, 0] as const).map((w) => (
                <button type="button" key={w} data-week-start-opt={w === 1 ? 'mon' : 'sun'} onClick={() => setCalPrefs({ weekStart: w })} className={cx('h-full rounded px-2', weekStart === w ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900')}>
                  {w === 1 ? 'Mon' : 'Sun'}
                </button>
              ))}
            </div>
            <div className="flex h-7 items-center rounded-md border border-zinc-200 p-0.5" role="radiogroup" aria-label="Calendar mode">
              {MODES.map((m) => (
                <button type="button" key={m.id} role="radio" aria-checked={mode === m.id} data-cal-mode={m.id} onClick={() => setMode(m.id)} title={`${m.label} (${m.key})`} className={cx('h-full rounded px-2.5', mode === m.id ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900')}>
                  {m.label}
                </button>
              ))}
            </div>
          </div>
          {mode === 'month' ? <MonthView days={days} items={items} month={ms.slice(0, 7)} perWeek={weekends ? 7 : 5} /> : <TimeGrid key={mode} days={days} items={items} mode={mode} />}
        </div>
        <Unscheduled tasks={tasks} />
      </div>
      {quick && (
        <QuickAddDialog
          defaults={{ ...defaults, ...(project && { projectId: project.id }), startOn: quick.day, ...(quick.min !== undefined && { startTime: fmtMinute(quick.min) }) }}
          focus={project ? [project.id] : []}
          onClose={() => setQuick(null)}
        />
      )}
    </CalCtx.Provider>
  );
}

const fmtMinute = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function weekTitle(a: string, b: string) {
  if (a.slice(0, 7) === b.slice(0, 7)) return `${fmtDay(a, { month: 'short' })} ${dayNum(a)} – ${dayNum(b)}, ${b.slice(0, 4)}`;
  if (a.slice(0, 4) === b.slice(0, 4)) return `${fmtDay(a)} – ${fmtDay(b)}, ${b.slice(0, 4)}`;
  return `${fmtDay(a, { month: 'short', day: 'numeric', year: 'numeric' })} – ${fmtDay(b, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/* ------------------------------------------------------------------ month */

const HEAD_PX = 25;
/** month lanes are a touch denser than the all-day strip: 18px chips + gaps */
const M_LANE = 20;

function MonthView({ days, items, month, perWeek }: { days: string[]; items: TaskItem[]; month: string; perWeek: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(110);
  const weeks: string[][] = [];
  for (let i = 0; i < days.length; i += perWeek) weeks.push(days.slice(i, i + perWeek));
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    const measure = () => setRowH(el.clientHeight / weeks.length);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [weeks.length]);
  const cap = Math.max(1, Math.floor((rowH - HEAD_PX - 2) / M_LANE));
  const wd = weeks[0] ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cal-month" data-cap={cap}>
      <div className="grid shrink-0 border-y border-zinc-200 text-[11px] font-medium tracking-wide text-zinc-400 uppercase" style={{ gridTemplateColumns: `repeat(${wd.length}, minmax(0, 1fr))` }}>
        {wd.map((d) => (
          <div key={d} className="border-l border-zinc-200 px-2 py-1 first:border-l-0">
            {fmtDay(d, { weekday: 'short' })}
          </div>
        ))}
      </div>
      <div ref={box} className="grid min-h-0 flex-1" style={{ gridTemplateRows: `repeat(${weeks.length}, minmax(0, 1fr))` }}>
        {weeks.map((w) => (
          <WeekRow key={w[0]} cols={w} items={items} cap={cap} month={month} />
        ))}
      </div>
    </div>
  );
}

function WeekRow({ cols, items, cap, month }: { cols: string[]; items: TaskItem[]; cap: number; month: string }) {
  const [more, setMore] = useState<{ day: string; el: HTMLElement } | null>(null);
  const first = cols[0]!;
  const last = cols.at(-1)!;
  const rowItems = useMemo(() => items.filter((it) => it.end >= first && it.start <= last), [items, first, last]);
  const { segs } = useMemo(() => layoutRow(rowItems, cols), [rowItems, cols]);
  const fit = useMemo(() => fitRow(segs, cols.length, cap), [segs, cols.length, cap]);
  const rowKey = `m-${first}`;
  return (
    <div className="grid min-h-0 overflow-hidden border-b border-zinc-200" style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))`, gridTemplateRows: `${HEAD_PX}px repeat(${cap}, ${M_LANE}px) minmax(0, 1fr)` }} data-week={first}>
      {cols.map((d, i) => (
        <DayCell key={d} day={d} col={i} faded={d.slice(0, 7) !== month} />
      ))}
      {fit.pieces.map(({ seg, c0, c1 }) => {
        const style = { gridColumn: `${c0 + 1} / ${c1 + 2}`, gridRow: seg.lane + 2, margin: '1px 4px', height: M_LANE - 2 };
        return seg.item.span ? (
          <SpanBar key={`${seg.item.key}-${c0}`} item={seg.item} ctx={`${rowKey}-${c0}`} cutL={c0 > seg.c0} cutR={c1 < seg.c1} contL={seg.contL && c0 === seg.c0} contR={seg.contR && c1 === seg.c1} style={style} />
        ) : (
          <CalChip key={seg.item.key} item={seg.item} ctx={rowKey} style={style} className="z-[1]" />
        );
      })}
      {fit.more.map(({ col, count }) => (
        <button
          type="button"
          key={`more-${col}`}
          data-testid="cal-more"
          data-more={cols[col]}
          onClick={(e) => (e.stopPropagation(), setMore({ day: cols[col]!, el: e.currentTarget }))}
          style={{ gridColumn: col + 1, gridRow: cap + 1, margin: '1px 4px', height: M_LANE - 2 }}
          className={cx('z-[1] rounded-[4px] px-1.5 text-left text-[11px] font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900', more?.day === cols[col] && 'bg-zinc-100 text-zinc-900')}
        >
          +{count} more
        </button>
      ))}
      {more && <MorePopover day={more.day} anchor={more.el} items={rowItems.filter((x) => x.start <= more.day && x.end >= more.day)} onClose={() => setMore(null)} />}
    </div>
  );
}

function DayCell({ day, col, faded }: { day: string; col: number; faded: boolean }) {
  const { data, dragging } = useList();
  const cal = useCal();
  const zone: DropZone & { calDay: string } = { kind: 'drop', prio: 1, calDay: day, onDrop: (id) => cal.dropOn(id, { day, at: 'cell' }) };
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: `cal-day:${day}`, data: zone });
  const isToday = day === data.today;
  const inRange = !!cal.range && day >= cal.range[0] && day <= cal.range[1];
  return (
    <div
      ref={dropRef}
      data-testid="cal-day"
      data-day={day}
      data-today={isToday || undefined}
      data-faded={faded || undefined}
      data-drop-target={inRange || undefined}
      onClick={() => !clickSuppressed() && cal.quickAt(day)}
      title="Click to add a task on this day"
      style={{ gridColumn: col + 1, gridRow: '1 / -1' }}
      className={cx(
        'group/day min-w-0 cursor-cell border-l border-zinc-200 transition-colors first:border-l-0',
        faded && 'bg-zinc-50/80',
        isWeekend(day) && !faded && 'bg-zinc-50/40',
        inRange && 'bg-copper-50',
        isOver && dragging && 'ring-1 ring-copper-400 ring-inset',
      )}
    >
      <div className="flex h-[25px] items-center gap-1 px-1.5">
        <button
          type="button"
          onClick={(e) => (e.stopPropagation(), cal.openDay(day))}
          title="Open this day"
          data-testid="cal-daynum"
          className={cx('flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11.5px] tabular-nums hover:bg-zinc-200/70', isToday ? 'bg-accent font-semibold text-on-accent hover:bg-accent-hover' : faded ? 'text-zinc-400' : 'font-medium text-zinc-600')}
        >
          {dayNum(day) === 1 ? fmtDay(day) : dayNum(day)}
        </button>
        <span className="flex-1" />
        <span className="rounded p-0.5 text-zinc-400 opacity-0 group-hover/day:opacity-100" aria-hidden>
          <Icon.plus size={12} />
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ unscheduled */

function Unscheduled({ tasks }: { tasks: Task[] }) {
  const { dragging } = useList();
  const cal = useCal();
  const open = calPrefs.use().unscheduled;
  const [q, setQ] = useState('');
  const zone: DropZone = { kind: 'drop', prio: 1, onDrop: (id) => cal.dropOn(id, null) };
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: 'cal-unscheduled', data: zone });
  const all = useMemo(() => tasks.filter((t) => !t.startOn && !t.dueOn && isOpen(t)), [tasks]);
  const needle = q.trim().toLowerCase();
  const list = needle ? all.filter((t) => t.title.toLowerCase().includes(needle) || t.key.toLowerCase().includes(needle)) : all;
  return (
    <aside
      ref={dropRef}
      className={cx('flex shrink-0 flex-col border-l border-zinc-200 transition-colors', open ? 'w-[240px]' : 'w-10', dragging && 'bg-zinc-50', isOver && dragging && 'bg-copper-50 ring-1 ring-copper-300 ring-inset')}
      data-testid="unscheduled"
      data-open={open ? 'true' : 'false'}
    >
      {open ? (
        <>
          <div className="flex items-center gap-1.5 py-2 pr-1.5 pl-3 text-[12px] font-semibold text-zinc-500">
            <Icon.calendar size={13} /> Unscheduled
            <span className="rounded-full bg-zinc-100 px-1.5 text-[11px] font-medium tabular-nums" data-testid="unscheduled-count">
              {all.length}
            </span>
            <span className="flex-1" />
            <button type="button" onClick={() => setCalPrefs({ unscheduled: false })} className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Collapse Unscheduled" title="Collapse" data-testid="unscheduled-toggle">
              <Icon.chevron size={12} />
            </button>
          </div>
          <div className="px-2 pb-2">
            <label className="flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 focus-within:border-copper-300">
              <Icon.search size={12} className="text-zinc-400" />
              <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => (e.stopPropagation(), e.key === 'Escape' && setQ(''))} placeholder="Search unscheduled" className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-zinc-400" data-testid="unscheduled-search" />
            </label>
          </div>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2" data-testid="unscheduled-list">
            {list.map((t) => (
              <CalChip key={t.id} item={{ key: t.id, task: t, start: '', end: '', span: false, flag: false, ghost: false }} ctx="unscheduled" />
            ))}
            {!list.length && <p className="px-1 py-3 text-center text-[11.5px] text-zinc-400">{needle ? `Nothing matches “${q.trim()}”` : 'Everything has a date.'}</p>}
          </div>
          <p className="border-t border-zinc-100 px-3 py-2 text-[11px] leading-snug text-zinc-400">Drag onto a day or an hour to plan it. Drop a task here to clear its dates.</p>
        </>
      ) : (
        <button type="button" onClick={() => setCalPrefs({ unscheduled: true })} className="flex h-full flex-col items-center gap-2 py-2 text-zinc-400 hover:bg-zinc-50 hover:text-zinc-900" aria-label="Show Unscheduled" title="Unscheduled — drop here to clear the dates" data-testid="unscheduled-toggle">
          <Icon.calendar size={13} />
          <span className="rounded-full bg-zinc-100 px-1 text-[11px] font-medium tabular-nums" data-testid="unscheduled-count">
            {all.length}
          </span>
          <span className="text-[11px] font-medium [writing-mode:vertical-rl]">Unscheduled</span>
        </button>
      )}
    </aside>
  );
}
