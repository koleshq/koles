/**
 * Week and Day (L5b-3, prototype tasks/calendar/TimeGrid.tsx): the hours grid with timed tasks (one-hour blocks,
 * overlapping ones side by side) and an all-day strip with untimed tasks and bars. A drop on the grid sets When + the
 * time (30-minute slots), on the strip — When without a time; a click on an empty slot / the strip → quick add there.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { fitRow, fmtMin, HOUR_PX, isTimed, isWeekend, LANE_PX, layoutRow, layoutTimed, minuteAt } from '../../domain/calendar-layout.ts';
import type { DropZone } from '../layout-opts.ts';
import { useList } from '../list.tsx';
import { cx } from '../ui.tsx';
import { CalChip, MorePopover, SpanBar, TimedBlock, useCal, type TaskItem } from './parts.tsx';
import { clickSuppressed, dayNum, dragInfo, fmtDay, nowMinute } from './state.ts';

const GUTTER = 56;

export function TimeGrid({ days, items, mode }: { days: string[]; items: TaskItem[]; mode: 'week' | 'day' }) {
  const { data } = useList();
  const { openDay } = useCal();
  const cols = `${GUTTER}px repeat(${days.length}, minmax(0, 1fr))`;
  const timed = items.filter(isTimed);
  const allDay = items.filter((it) => !isTimed(it));
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 8 * HOUR_PX - 8;
  }, [mode]);
  const [now, setNow] = useState(() => nowMinute(data.timeZone));
  useEffect(() => {
    const id = window.setInterval(() => setNow(nowMinute(data.timeZone)), 30_000);
    return () => window.clearInterval(id);
  }, [data.timeZone]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cal-grid" data-cal-grid={mode}>
      <div className="grid shrink-0 border-b border-zinc-200 [scrollbar-gutter:stable] overflow-hidden" style={{ gridTemplateColumns: cols }}>
        <div className="flex items-end justify-end px-2 pb-1 text-[10px] text-zinc-400" title={data.timeZone}>
          {data.timeZone.split('/').at(-1)?.replace(/_/g, ' ')}
        </div>
        {days.map((d) => {
          const isToday = d === data.today;
          return (
            <button
              type="button"
              key={d}
              onClick={() => mode === 'week' && openDay(d)}
              data-dayhead={d}
              className={cx('flex items-center gap-1.5 border-l border-zinc-200 px-2 py-1.5 text-left', mode === 'week' ? 'hover:bg-zinc-50' : 'cursor-default')}
              title={mode === 'week' ? 'Open this day (D)' : undefined}
            >
              <span className={cx('text-[11px] font-medium uppercase', isToday ? 'text-copper-600' : 'text-zinc-400')}>{fmtDay(d, { weekday: mode === 'day' ? 'long' : 'short' })}</span>
              <span className={cx('flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[14px] font-semibold tabular-nums', isToday ? 'bg-accent text-on-accent' : 'text-zinc-900')}>{dayNum(d)}</span>
            </button>
          );
        })}
      </div>
      <AllDayStrip days={days} items={allDay} dayItems={items} cols={cols} cap={mode === 'day' ? 6 : 4} />
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]" data-testid="cal-scroll">
        <div
          className="relative grid"
          style={{
            gridTemplateColumns: cols,
            height: 24 * HOUR_PX,
            backgroundImage: 'linear-gradient(to bottom, var(--color-zinc-200) 1px, transparent 1px), linear-gradient(to bottom, var(--color-zinc-100) 1px, transparent 1px)',
            backgroundSize: `100% ${HOUR_PX}px, 100% ${HOUR_PX}px`,
            backgroundPosition: `0 0, 0 ${HOUR_PX / 2}px`,
          }}
        >
          <div className="relative bg-white">
            {Array.from({ length: 23 }, (_, i) => i + 1).map((h) => (
              <span key={h} className="absolute right-2 -translate-y-1/2 text-[10.5px] text-zinc-400 tabular-nums" style={{ top: h * HOUR_PX }}>
                {fmtMin(h * 60)}
              </span>
            ))}
          </div>
          {days.map((d) => (
            <GridColumn key={d} day={d} items={timed.filter((it) => it.start === d)} nowMin={d === data.today ? now : null} />
          ))}
        </div>
      </div>
    </div>
  );
}

function AllDayStrip({ days, items, dayItems, cols, cap }: { days: string[]; items: TaskItem[]; dayItems: TaskItem[]; cols: string; cap: number }) {
  const [more, setMore] = useState<{ day: string; el: HTMLElement } | null>(null);
  const { segs, lanes } = useMemo(() => layoutRow(items, days), [items, days]);
  const K = lanes <= cap ? Math.max(1, lanes) : cap;
  const fit = useMemo(() => fitRow(segs, days.length, K), [segs, days.length, K]);
  const rowKey = `ad-${days[0]}`;
  return (
    <div className="grid shrink-0 overflow-hidden border-b border-zinc-300 [scrollbar-gutter:stable]" style={{ gridTemplateColumns: cols }} data-testid="cal-allday">
      <div className="flex items-start justify-end px-2 pt-1 text-[10.5px] text-zinc-400">All day</div>
      <div className="grid py-0.5" style={{ gridColumn: '2 / -1', gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${K}, ${LANE_PX}px) 4px` }}>
        {days.map((d, i) => (
          <AllDayCell key={d} day={d} col={i} />
        ))}
        {fit.pieces.map(({ seg, c0, c1 }) => {
          const style = { gridColumn: `${c0 + 1} / ${c1 + 2}`, gridRow: seg.lane + 1, margin: '1px 3px' };
          return seg.item.span ? (
            <SpanBar key={`${seg.item.key}-${c0}`} item={seg.item} ctx={`${rowKey}-${c0}`} cutL={c0 > seg.c0} cutR={c1 < seg.c1} contL={seg.contL && c0 === seg.c0} contR={seg.contR && c1 === seg.c1} style={style} />
          ) : (
            <CalChip key={seg.item.key} item={seg.item} ctx={rowKey} style={style} className="z-[1] self-center" />
          );
        })}
        {fit.more.map(({ col, count }) => (
          <button
            type="button"
            key={`more-${col}`}
            data-testid="cal-more"
            data-more={days[col]}
            onClick={(e) => (e.stopPropagation(), setMore({ day: days[col]!, el: e.currentTarget }))}
            style={{ gridColumn: col + 1, gridRow: K, margin: '1px 3px' }}
            className="z-[1] rounded-[4px] px-1.5 text-left text-[11px] font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
          >
            +{count} more
          </button>
        ))}
      </div>
      {more && <MorePopover day={more.day} anchor={more.el} items={dayItems.filter((x) => x.start <= more.day && x.end >= more.day)} onClose={() => setMore(null)} />}
    </div>
  );
}

function AllDayCell({ day, col }: { day: string; col: number }) {
  const cal = useCal();
  const { dragging } = useList();
  const zone: DropZone & { calDay: string } = { kind: 'drop', prio: 1, calDay: day, onDrop: (id) => cal.dropOn(id, { day, at: 'allday' }) };
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: `cal-allday:${day}`, data: zone });
  const inRange = !!cal.range && day >= cal.range[0] && day <= cal.range[1];
  return (
    <div
      ref={dropRef}
      data-testid="cal-allday-cell"
      data-day={day}
      data-drop-target={inRange || undefined}
      onClick={() => !clickSuppressed() && cal.quickAt(day)}
      title="Click to add a task on this day"
      style={{ gridColumn: col + 1, gridRow: '1 / -1' }}
      className={cx('min-h-[26px] cursor-cell border-l border-zinc-200', isWeekend(day) && 'bg-zinc-50', inRange && 'bg-copper-50', isOver && dragging && 'ring-1 ring-copper-400 ring-inset')}
    />
  );
}

function GridColumn({ day, items, nowMin }: { day: string; items: TaskItem[]; nowMin: number | null }) {
  const cal = useCal();
  const colRef = useRef<HTMLDivElement | null>(null);
  const zone: DropZone & { calDay: string; grid: true; colRef: typeof colRef } = {
    kind: 'drop',
    prio: 1,
    calDay: day,
    grid: true,
    colRef,
    onDrop: (id) => {
      const top = colRef.current?.getBoundingClientRect().top ?? 0;
      cal.dropOn(id, { day, at: 'slot', min: minuteAt(dragInfo.y - dragInfo.grabPx - top, dragInfo.timed ? 'nearest' : 'floor') });
    },
  };
  const { setNodeRef: dropRef } = useDroppable({ id: `cal-slot:${day}`, data: zone });
  const blocks = useMemo(() => layoutTimed(items), [items]);
  const over = cal.drag.overDay === day && cal.drag.overMin !== null;
  const pending = cal.pending?.day === day ? cal.pending : null;
  return (
    <div
      ref={(el) => {
        colRef.current = el;
        dropRef(el);
      }}
      data-testid="cal-column"
      data-day={day}
      onClick={(e) => {
        if (clickSuppressed()) return;
        const r = e.currentTarget.getBoundingClientRect();
        cal.quickAt(day, minuteAt(e.clientY - r.top));
      }}
      title="Click to add a task at this time"
      className={cx('relative cursor-cell border-l border-zinc-200', isWeekend(day) && 'bg-zinc-50/60', nowMin !== null && 'bg-copper-50/30')}
    >
      {blocks.map((b) => (
        <TimedBlock key={b.item.key} item={b.item} ctx={`g-${day}`} style={{ top: (b.min / 60) * HOUR_PX + 1, height: HOUR_PX - 2, left: `calc(${(b.col / b.ncols) * 100}% + 2px)`, width: `calc(${100 / b.ncols}% - 4px)` }} />
      ))}
      {over && (
        <div data-testid="cal-drop-preview" data-min={fmtMin(cal.drag.overMin!)} className="pointer-events-none absolute inset-x-1 z-20 rounded-[5px] border-2 border-dashed border-copper-400 bg-copper-50/80 px-1.5 text-[11px] font-semibold text-copper-700 tabular-nums" style={{ top: (cal.drag.overMin! / 60) * HOUR_PX, height: HOUR_PX }}>
          {fmtMin(cal.drag.overMin!)}
        </div>
      )}
      {pending && (
        <div data-testid="cal-pending" className="pointer-events-none absolute inset-x-1 z-20 rounded-[5px] bg-accent px-1.5 text-[11px] font-medium text-on-accent shadow" style={{ top: (pending.min / 60) * HOUR_PX, height: HOUR_PX }}>
          {fmtMin(pending.min)} · New task
        </div>
      )}
      {nowMin !== null && (
        <div data-testid="cal-now" className="pointer-events-none absolute inset-x-0 z-30 h-0 border-t-2 border-red-500" style={{ top: (nowMin / 60) * HOUR_PX }}>
          <span className="absolute -top-[5px] -left-[5px] size-2 rounded-full bg-red-500" />
        </div>
      )}
    </div>
  );
}
