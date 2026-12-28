/**
 * Pieces of the development views (L5d-2; prototype tasks/devUi.tsx, tasks/CycleView.tsx): which cycle a project's Cycle
 * board shows, the dates line of a cycle, the burnup chart (own SVG — grill C6), the “days in the column” dots (grill B4,
 * from the activity through the query `tasks.task.statusSince`), capacity bars (velocity of the last three cycles or the
 * cycle's override — grill P3).
 */
import { useEffect, useMemo, useState } from 'react';
import { useStore } from '@koles/client';
import { capacityOf, cycleState, focusCycle, STALE_DAYS, sumPoints, type BurnPoint } from '../../domain/cycles.ts';
import { daysBetween, isIsoDate } from '../../domain/dates.ts';
import { shortDay } from '../../domain/screens.ts';
import { isClosed, signal, type Cycle, type Project, type Task, type TasksData } from '../model.ts';
import { cx } from '../ui.tsx';

/** The cycle a project's Cycle board shows (picked with ← →), per project; none = the running one (or the next). */
export const cycleFocus = signal<Record<string, string>>({});

export function focusedCycle(project: Project, data: TasksData): Cycle | undefined {
  const list = data.cyclesOfProject(project.id);
  const picked = cycleFocus.get()[project.id];
  return list.find((c) => c.id === picked) ?? focusCycle(list, data.today) ?? list.at(-1);
}

/** Weekdays from today to the cycle's last day, both included. */
export function workdaysLeft(today: string, endOn: string): number {
  let n = 0;
  for (let i = 0; i <= daysBetween(today, endOn); i++) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n++;
  }
  return n;
}

/** “Sep 21 – Oct 4 · 5 workdays left” / “· starts in 3 days” / “· closed”. */
export function cycleWhen(c: Cycle, today: string): string {
  const span = `${shortDay(c.startOn, today)} – ${shortDay(c.endOn, today)}`;
  const st = cycleState(c, today);
  if (st === 'current') {
    const left = workdaysLeft(today, c.endOn);
    return `${span} · ${left} workday${left === 1 ? '' : 's'} left`;
  }
  if (st === 'cooldown') return `${span} · cooldown`;
  if (st === 'upcoming') {
    const n = daysBetween(today, c.startOn);
    return `${span} · starts in ${n} day${n === 1 ? '' : 's'}`;
  }
  return `${span} · ${c.closedAt ? 'closed' : 'over — closes within the hour'}`;
}

export const stateLabel = (c: Cycle, today: string) => ({ past: c.closedAt ? 'Closed' : 'Over', current: 'Running', cooldown: 'Cooldown', upcoming: 'Upcoming' })[cycleState(c, today)];

/**
 * Burnup (grill C6): scope (grey steps — added work lifts it) and done (accent) per day across the whole cycle, the dashed
 * ideal line to today's scope, a dot on today.
 */
export function Burnup({ cycle, points, width = 180, height = 44, labels, today, totals }: { cycle: Cycle; points: BurnPoint[]; width?: number; height?: number; labels?: boolean; today: string; /** what the labels say (a closed cycle: its frozen numbers) */ totals?: { scope: number; done: number } }) {
  const days = isIsoDate(cycle.startOn) && isIsoDate(cycle.endOn) ? Math.max(1, daysBetween(cycle.startOn, cycle.endOn) + 1) : 1; // days withheld (K6): one
  const scopeNow = points.at(-1)?.scope ?? 0;
  const doneNow = points.at(-1)?.done ?? 0;
  const max = Math.max(1, ...points.map((p) => p.scope)) * 1.08;
  const x = (i: number) => (i / Math.max(1, days - 1)) * (width - 4) + 2;
  const y = (v: number) => height - 3 - (v / max) * (height - 8);
  const step = (key: 'scope' | 'done') => points.map((p, i) => (i ? `H${x(i).toFixed(1)} V${y(p[key]).toFixed(1)}` : `M${x(0).toFixed(1)} ${y(p[key]).toFixed(1)}`)).join(' ');
  const last = points.length - 1;
  const ideal = scopeNow * (points.length / days);
  const running = cycleState(cycle, today) === 'current';
  return (
    <div className="flex items-end gap-2" data-testid="burnup" data-scope={scopeNow} data-done={doneNow}>
      <svg width={width} height={height} className="shrink-0 overflow-visible" role="img" aria-label={`Burnup: ${doneNow} of ${scopeNow} points done`}>
        <line x1={2} y1={height - 3} x2={width - 2} y2={height - 3} stroke="#e4e4e7" />
        <line x1={x(0)} y1={y(0)} x2={x(days - 1)} y2={y(scopeNow)} stroke="#a1a1aa" strokeDasharray="3 3" data-line="ideal" />
        {points.length > 0 && (
          <>
            <path d={step('scope')} fill="none" stroke="#a1a1aa" strokeWidth={1.5} data-line="scope" />
            <path d={step('done')} fill="none" className="stroke-copper-600" strokeWidth={2} data-line="done" />
            {running && <line x1={x(last)} y1={2} x2={x(last)} y2={height - 3} className="stroke-copper-300" strokeDasharray="2 2" data-line="today" />}
            <circle cx={x(last)} cy={y(doneNow)} r={2.8} className="fill-copper-600" />
          </>
        )}
      </svg>
      {labels && (
        <div className="text-[11px] leading-tight text-zinc-500 tabular-nums">
          <div>
            <b className="text-zinc-900">{totals?.done ?? doneNow}</b> / {totals?.scope ?? scopeNow} pts
          </div>
          {points.length > 1 && running && (doneNow + 0.5 < ideal ? <div className="text-amber-600">behind the ideal line</div> : <div className="text-emerald-600">on pace</div>)}
        </div>
      )}
    </div>
  );
}

/** Days in the column (grill B4): dots from 2 days, amber from `STALE_DAYS` — work in progress only. */
export function AgingDots({ days }: { days: number | undefined }) {
  if (days === undefined || days < 2) return null;
  const n = Math.min(4, Math.floor(days / 2));
  const stale = days >= STALE_DAYS;
  return (
    <span title={`${days} days in this status${stale ? ' — stuck' : ''}`} data-aging={days} data-testid="aging" className="inline-flex shrink-0 items-center gap-[2px]">
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className={cx('size-[5px] rounded-full', stale ? 'bg-amber-500' : 'bg-zinc-300')} />
      ))}
    </span>
  );
}

/**
 * When each task (in progress) got its current status — one query for the cards on the screen (activity is not in the
 * synced graph); asked again when their statuses change. → days in the status.
 */
export function useDaysInStatus(tasks: ReadonlyArray<Task>, data: TasksData): Map<string, number> {
  const store = useStore();
  const doing = tasks.filter((t) => t.category === 'doing');
  const sig = doing.map((t) => `${t.id}:${t.statusId}`).toSorted().join(',');
  const [since, setSince] = useState<Record<string, string>>({});
  useEffect(() => {
    const ids = sig ? sig.split(',').map((x) => x.split(':')[0]!) : [];
    const ac = new AbortController();
    const t = setTimeout(() => {
      if (!ids.length) return;
      store
        .http<{ result: Record<string, string> }>('POST', '/v1/queries/tasks.task.statusSince', { input: { ids: ids.slice(0, 500) } }, { signal: ac.signal })
        .then((r) => setSince(r.result))
        .catch(() => undefined);
    }, 300);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [store, sig]);
  return useMemo(() => {
    const m = new Map<string, number>();
    for (const t of doing) {
      const at = since[t.id];
      if (at) m.set(t.id, Math.max(0, daysBetween(data.dayOf(at), data.today)));
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `doing` is read through its signature
  }, [since, sig, data.today, data.dayOf]);
}

export interface Capacity {
  /** points in the cycle (open + done), across every project of the rhythm */
  load: number;
  open: number;
  done: number;
  /** the cycle's override, else the velocity; undefined = no history (no bar) */
  cap: number | undefined;
}

/** A person's load in a cycle against their capacity (grill P3): across every project that shares the rhythm (C1). */
export function capacityIn(cycle: Cycle, personId: string, data: TasksData): Capacity {
  const theirs = data.tasks.filter((t) => t.cycleId === cycle.id && t.assigneeId === personId && t.type !== 'epic');
  const open = sumPoints(data.points, theirs.filter((t) => !isClosed(t.category)));
  const done = sumPoints(data.points, theirs.filter((t) => t.category === 'done'));
  const cycles = [...data.cycleById.values()];
  return { load: open + done, open, done, cap: capacityOf(cycle, cycles, personId) };
}

/** A load bar: green under the capacity, red over it; no bar without a capacity. */
export function CapacityBar({ c, width = 40 }: { c: Capacity; width?: number }) {
  const over = c.cap !== undefined && c.load > c.cap;
  return (
    <span
      data-capacity={`${c.load}/${c.cap ?? '-'}`}
      data-over={over || undefined}
      title={c.cap === undefined ? `${c.load} points in this cycle — no history yet, so no capacity` : `${c.load} of ${c.cap} points in this cycle (capacity: the velocity of the last 3 cycles, or set on the cycle's page)`}
      className={cx('inline-flex items-center gap-1 text-[10.5px] font-normal tabular-nums', over ? 'text-red-600' : 'text-zinc-400')}
    >
      {c.cap !== undefined && (
        <span className="h-1 overflow-hidden rounded-full bg-zinc-200" style={{ width }}>
          <span className={cx('block h-full rounded-full', over ? 'bg-red-500' : 'bg-emerald-500')} style={{ width: `${Math.min(100, (c.load / Math.max(1, c.cap)) * 100)}%` }} />
        </span>
      )}
      {c.cap !== undefined ? `${c.load}/${c.cap}` : `${c.load} pts`}
    </span>
  );
}
