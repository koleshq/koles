/**
 * Calendar pieces (L5b-3, prototype tasks/calendar/parts.tsx): a day chip, a multi-day bar (its edges pull When /
 * the Deadline), a timed block of the hours grid, a ghost of a repeating series, the “+N more” popover. Chips are
 * dragged with the screen's DndContext (`CardDrag`); a click puts the cursor on the task (then W / D / Space / ↵ work on
 * it — the keyboard way to reschedule), a double click opens it; a ghost opens its series.
 */
import { createContext, useContext, useEffect, useRef, type CSSProperties, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useDraggable } from '@dnd-kit/core';
import { edgePatch, itemOrder, type CalDrop, type CalItem, type DatePatch, type SpanOverride } from '../../domain/calendar-layout.ts';
import type { CardDrag } from '../layout-opts.ts';
import { useList } from '../list.tsx';
import { isClosed, workflowOf, type Task } from '../model.ts';
import { cx, Floating, hueColor, Icon, StatusDefIcon } from '../ui.tsx';
import { clickSuppressed, dayUnder, fmtDay, suppressClick } from './state.ts';

export type TaskItem = CalItem<Task>;

export interface CalDragState {
  taskId: string | null;
  grabDay: string | null;
  overDay: string | null;
  /** the minute under the pointer over a column of the hours grid */
  overMin: number | null;
}

export interface CalCtxValue {
  drag: CalDragState;
  /** the days a drop would cover */
  range: [string, string] | null;
  openDay: (day: string) => void;
  /** quick add on a day (at a minute of the hours grid) */
  quickAt: (day: string, min?: number) => void;
  /** the slot a quick add was opened from, drawn while its dialog is open */
  pending: { day: string; min: number } | null;
  setOverride: (o: SpanOverride | null) => void;
  place: (task: Task, patch: DatePatch | null) => void;
  /** a chip dropped on a day / the all-day strip / a time slot / Unscheduled */
  dropOn: (taskId: string, drop: CalDrop) => void;
}
export const CalCtx = createContext<CalCtxValue | null>(null);
export function useCal(): CalCtxValue {
  const c = useContext(CalCtx);
  if (!c) throw new Error('CalCtx missing');
  return c;
}

function useTone(task: Task) {
  const { data } = useList();
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const closed = isClosed(task.category);
  const overdue = !closed && !!task.dueOn && task.dueOn < data.today;
  const color = project ? hueColor(project.color) : '#a1a1aa';
  const wf = workflowOf(project);
  const def = wf.find((s) => s.id === task.statusId) ?? wf.find((s) => s.category === task.category) ?? { id: task.statusId, name: task.category, category: task.category, wipLimit: null };
  return { closed, overdue, color, icon: <StatusDefIcon def={def} wf={wf} size={11} /> };
}

/** Click = cursor (⇧ / ⌘ select), double click = open; never the day under it. */
function useChipClicks(task: Task) {
  const ctx = useList();
  return {
    onClick: (e: MouseEvent) => {
      e.stopPropagation();
      if (clickSuppressed()) return;
      if (e.shiftKey) return ctx.toggleSelect(task.id, true);
      if (e.metaKey || e.ctrlKey) return ctx.toggleSelect(task.id);
      ctx.setCursor(task.id);
    },
    onDoubleClick: (e: MouseEvent) => {
      e.stopPropagation();
      ctx.openTask(task);
    },
    selected: ctx.selected.has(task.id),
    cursor: ctx.cursor === task.id,
  };
}

function Ghost({ item, style, className, block }: { item: TaskItem; style?: CSSProperties; className?: string; block?: boolean }) {
  const { openTask } = useList();
  const { task } = item;
  return (
    <button
      type="button"
      data-testid="cal-ghost"
      data-ghost={task.id}
      data-ghost-day={item.start}
      title={`${task.title} — a future occurrence (created when the current one is done). Click to open the series.`}
      onClick={(e) => (e.stopPropagation(), openTask(task))}
      onDoubleClick={(e) => e.stopPropagation()}
      style={style}
      className={cx(
        'flex min-w-0 items-center gap-1 rounded-[4px] border border-dashed border-zinc-300 px-1 text-left text-[11px] text-zinc-400 opacity-80 hover:bg-zinc-50 hover:text-zinc-600',
        block ? 'absolute flex-col items-start overflow-hidden bg-white/60 py-0.5' : 'h-5',
        className,
      )}
    >
      {block && item.task.startTime && <span className="tabular-nums">{item.task.startTime}</span>}
      <span className="flex min-w-0 items-center gap-1">
        <Icon.repeat size={9} />
        <span className="truncate">{task.title}</span>
      </span>
    </button>
  );
}

/** A single-day chip (a month cell, the all-day strip, Unscheduled, the “+N more” popover). */
export function CalChip({ item, ctx, grabDay, showRange, className, style }: { item: TaskItem; ctx: string; grabDay?: string; showRange?: boolean; className?: string; style?: CSSProperties }) {
  const { task, ghost, flag } = item;
  const cal = useCal();
  const tone = useTone(task);
  const clicks = useChipClicks(task);
  const { setNodeRef: dragRef, listeners, attributes, isDragging } = useDraggable({ id: `cal-chip:${ctx}:${task.id}:${item.start}`, data: { kind: 'card', taskId: task.id, grabDay } satisfies CardDrag, disabled: ghost });
  if (ghost) return <Ghost item={item} style={style} className={className} />;
  const moving = isDragging || cal.drag.taskId === task.id;
  return (
    <div
      ref={dragRef}
      {...listeners}
      {...attributes}
      role="button"
      tabIndex={-1}
      data-testid="cal-chip"
      data-task-row={task.id}
      data-title={task.title}
      data-key={task.key}
      data-chip-day={item.start}
      data-overdue={tone.overdue || undefined}
      data-closed={tone.closed || undefined}
      data-cursor={clicks.cursor || undefined}
      aria-selected={clicks.selected || undefined}
      onClick={clicks.onClick}
      onDoubleClick={clicks.onDoubleClick}
      title={`${task.key} ${task.title}${item.span ? ` · ${fmtDay(item.start)} → ${fmtDay(item.end)}` : ''}${tone.overdue ? ' · deadline passed' : ''} — click to select, double-click to open`}
      style={{ boxShadow: `inset 3px 0 0 ${tone.color}`, ...style }}
      className={cx(
        'flex h-5 min-w-0 cursor-pointer items-center gap-1 rounded-[4px] pr-1 pl-[7px] text-[11.5px] outline-none hover:bg-zinc-100',
        tone.overdue ? 'bg-red-50 text-red-700' : 'text-zinc-800',
        tone.closed && 'text-zinc-400 line-through opacity-70',
        clicks.selected ? 'bg-copper-100' : clicks.cursor && 'ring-1 ring-copper-400',
        moving && 'opacity-40',
        className,
      )}
    >
      {tone.icon}
      {task.milestone && <Icon.diamond size={10} className="text-red-500" />}
      {task.startTime && !item.span && task.startOn === item.start && <span className={cx('shrink-0 tabular-nums', tone.overdue ? 'text-red-500' : 'text-zinc-400')}>{task.startTime}</span>}
      <span className="truncate">{task.title}</span>
      {showRange && item.span && <span className="ml-auto shrink-0 pl-1 text-[10.5px] text-zinc-400 tabular-nums">{`${fmtDay(item.start)} → ${fmtDay(item.end)}`}</span>}
      {flag && <Icon.flag size={9} className={cx('shrink-0', tone.overdue ? 'text-red-600' : 'text-zinc-400', !showRange && 'ml-auto')} aria-label="Deadline" data-flag />}
      {task.recurrence && <Icon.repeat size={9} className="shrink-0 text-zinc-400" />}
    </div>
  );
}

/** A task over several days: When → Deadline. Its edges pull When / the Deadline (a live preview, one update on release). */
export function SpanBar({ item, ctx, cutL, cutR, contL, contR, style }: { item: TaskItem; ctx: string; cutL: boolean; cutR: boolean; contL: boolean; contR: boolean; style?: CSSProperties }) {
  const { task } = item;
  const cal = useCal();
  const { data } = useList();
  const tone = useTone(task);
  const clicks = useChipClicks(task);
  const { setNodeRef: dragRef, listeners, attributes, isDragging } = useDraggable({ id: `cal-span:${ctx}:${task.id}`, data: { kind: 'card', taskId: task.id } satisfies CardDrag });
  const realStart = !contL && !cutL;
  const realEnd = !contR && !cutR;
  const moving = isDragging || cal.drag.taskId === task.id;

  const pull = (edge: 'start' | 'end') => (e: ReactPointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const base = data.byId.get(task.id) ?? task;
    let patch: DatePatch | null = null;
    document.body.style.cursor = 'ew-resize';
    const move = (ev: PointerEvent) => {
      const d = dayUnder(ev.clientX, ev.clientY);
      if (!d) return;
      patch = edgePatch(base, edge, d);
      cal.setOverride({ id: task.id, startOn: patch?.startOn ?? base.startOn!, dueOn: patch?.dueOn ?? base.dueOn! });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      document.body.style.cursor = '';
      suppressClick();
      cal.setOverride(null);
      if (patch) cal.place(base, patch);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  };

  return (
    <div
      ref={dragRef}
      {...listeners}
      {...attributes}
      role="button"
      tabIndex={-1}
      data-testid="cal-span"
      data-task-row={task.id}
      data-title={task.title}
      data-key={task.key}
      data-span-from={item.start}
      data-span-to={item.end}
      data-overdue={tone.overdue || undefined}
      data-cursor={clicks.cursor || undefined}
      aria-selected={clicks.selected || undefined}
      onClick={clicks.onClick}
      onDoubleClick={clicks.onDoubleClick}
      title={`${task.key} ${task.title} · ${fmtDay(item.start)} → ${fmtDay(item.end)}${tone.overdue ? ' · deadline passed' : ''} — drag to move both dates, pull an edge to change When / the Deadline`}
      style={{ background: tone.overdue ? undefined : `color-mix(in srgb, ${tone.color} 20%, transparent)`, boxShadow: realStart ? `inset 3px 0 0 ${tone.overdue ? '#dc2626' : tone.color}` : undefined, ...style }}
      className={cx(
        'group/span relative flex h-5 min-w-0 cursor-pointer items-center gap-1 px-1.5 text-[11.5px] font-medium outline-none hover:brightness-95',
        realStart ? 'rounded-l-[4px] pl-[7px]' : 'rounded-l-none',
        realEnd ? 'rounded-r-[4px]' : 'rounded-r-none',
        tone.overdue ? 'bg-red-100 text-red-700' : 'text-zinc-800',
        tone.closed && 'text-zinc-400 line-through opacity-60',
        clicks.cursor && 'ring-1 ring-copper-400',
        clicks.selected && 'ring-2 ring-copper-400',
        moving && 'opacity-40',
      )}
    >
      {contL && <Icon.chevron size={11} className="-ml-1 rotate-180 text-zinc-400" aria-label="Continues from earlier" />}
      {realStart && tone.icon}
      {task.startTime && realStart && <span className="shrink-0 text-zinc-500 tabular-nums">{task.startTime}</span>}
      <span className="truncate">{task.title}</span>
      <span className="flex-1" />
      {realEnd && <Icon.flag size={9} className={cx('shrink-0', tone.overdue ? 'text-red-600' : 'text-zinc-500')} aria-label="Deadline" data-flag />}
      {contR && <Icon.chevron size={11} className="-mr-1 text-zinc-400" aria-label="Continues later" />}
      {realStart && !tone.closed && (
        <span data-testid="span-edge-start" onPointerDown={pull('start')} onClick={(e) => e.stopPropagation()} className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize rounded-l-[4px] group-hover/span:bg-zinc-900/15" aria-label="Change When" />
      )}
      {realEnd && !tone.closed && (
        <span data-testid="span-edge-end" onPointerDown={pull('end')} onClick={(e) => e.stopPropagation()} className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize rounded-r-[4px] group-hover/span:bg-zinc-900/15" aria-label="Change the Deadline" />
      )}
    </div>
  );
}

/** A task at a time of day on the hours grid. */
export function TimedBlock({ item, style, ctx }: { item: TaskItem; style: CSSProperties; ctx: string }) {
  const { task, ghost } = item;
  const cal = useCal();
  const tone = useTone(task);
  const clicks = useChipClicks(task);
  const { setNodeRef: dragRef, listeners, attributes, isDragging } = useDraggable({ id: `cal-block:${ctx}:${task.id}:${item.start}`, data: { kind: 'card', taskId: task.id, timed: true } satisfies CardDrag, disabled: ghost });
  if (ghost) return <Ghost item={item} style={style} block />;
  const moving = isDragging || cal.drag.taskId === task.id;
  return (
    <div
      ref={dragRef}
      {...listeners}
      {...attributes}
      role="button"
      tabIndex={-1}
      data-testid="cal-block"
      data-task-row={task.id}
      data-title={task.title}
      data-key={task.key}
      data-time={task.startTime}
      data-overdue={tone.overdue || undefined}
      data-cursor={clicks.cursor || undefined}
      aria-selected={clicks.selected || undefined}
      onClick={clicks.onClick}
      onDoubleClick={clicks.onDoubleClick}
      title={`${task.key} ${task.title} · ${task.startTime}`}
      style={{ background: tone.overdue ? undefined : `color-mix(in srgb, ${tone.color} 18%, var(--color-white))`, borderLeftColor: tone.overdue ? '#dc2626' : tone.color, ...style }}
      className={cx(
        'absolute flex cursor-pointer flex-col overflow-hidden rounded-[5px] border-l-[3px] py-0.5 pr-1 pl-1.5 text-[11.5px] leading-tight shadow-[0_0_0_1px_var(--color-white)] outline-none hover:z-10 hover:brightness-95',
        tone.overdue ? 'bg-red-100 text-red-700' : 'text-zinc-800',
        tone.closed && 'text-zinc-400 line-through opacity-60',
        clicks.cursor && 'ring-1 ring-copper-400',
        clicks.selected && 'ring-2 ring-copper-400',
        moving && 'opacity-40',
      )}
    >
      <span className="flex items-center gap-1 text-[10.5px] text-zinc-500 tabular-nums">
        {tone.icon}
        {task.startTime}
        {task.milestone && <Icon.diamond size={9} className="text-red-500" />}
        {item.flag && <Icon.flag size={9} className={tone.overdue ? 'text-red-600' : 'text-zinc-400'} aria-label="Deadline" />}
        {task.recurrence && <Icon.repeat size={9} className="text-zinc-400" />}
      </span>
      <span className="line-clamp-2 font-medium">{task.title}</span>
    </div>
  );
}

/** “+N more”: every item of the day, draggable to another day; + add a task on it, or open the day. */
export function MorePopover({ day, items, anchor, onClose }: { day: string; items: TaskItem[]; anchor: HTMLElement; onClose: () => void }) {
  const cal = useCal();
  const { dragging } = useList();
  const was = useRef(false);
  // hidden while a chip from it is dragged, closed after the drop
  useEffect(() => {
    if (dragging) was.current = true;
    else if (was.current) onClose();
  }, [dragging, onClose]);
  const list = items.toSorted(itemOrder);
  const real = list.filter((x) => !x.ghost).length;
  return (
    <Floating anchor={anchor} onClose={onClose} width={280} testId="cal-more-popover">
      <div className={cx(dragging && 'invisible')} data-more-day={day}>
        <div className="flex items-center gap-2 border-b border-zinc-100 px-2 pt-1 pb-2">
          <div className="min-w-0 flex-1">
            <div className="text-[10.5px] font-medium tracking-wide text-zinc-400 uppercase">{fmtDay(day, { weekday: 'long' })}</div>
            <div className="text-[15px] leading-tight font-semibold">{fmtDay(day, { month: 'long', day: 'numeric' })}</div>
          </div>
          <button type="button" onClick={() => (onClose(), cal.openDay(day))} className="rounded px-1.5 py-0.5 text-[11.5px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="more-open-day">
            Open day
          </button>
          <button type="button" onClick={() => (onClose(), cal.quickAt(day))} className="rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Add a task on this day" title="Add a task on this day">
            <Icon.plus size={13} />
          </button>
        </div>
        <div className="max-h-[320px] space-y-0.5 overflow-y-auto p-1.5">
          {list.map((it) => (
            <CalChip key={it.key} item={it} ctx={`more-${day}`} grabDay={it.span ? day : undefined} showRange />
          ))}
        </div>
        <div className="border-t border-zinc-100 px-2 pt-1.5 text-[11px] text-zinc-400">
          {real} task{real === 1 ? '' : 's'} · drag one onto another day
        </div>
      </div>
    </Floating>
  );
}
