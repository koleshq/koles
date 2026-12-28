/**
 * Calendar state outside React (L5b-3, prototype tasks/calendar/state.ts): the person's calendar settings on this
 * device (week start, weekends, the Unscheduled panel — localStorage), the pointer while a chip is dragged (dnd-kit's
 * delta is scroll-adjusted, so the real pointer is tracked directly), the drop's toast label, day formatting.
 */
import { shortDay } from '../../domain/screens.ts';
import type { DatePatch } from '../../domain/calendar-layout.ts';
import { signal } from '../model.ts';

export interface CalPrefs {
  weekStart: 0 | 1;
  weekends: boolean;
  unscheduled: boolean;
}
const PREFS_KEY = 'koles.tasks.calendar';
const DEFAULTS: CalPrefs = { weekStart: 1, weekends: true, unscheduled: true };

function load(): CalPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<CalPrefs>;
    return { weekStart: v.weekStart === 0 ? 0 : 1, weekends: v.weekends !== false, unscheduled: v.unscheduled !== false };
  } catch {
    return DEFAULTS;
  }
}

export const calPrefs = signal<CalPrefs>(typeof localStorage === 'undefined' ? DEFAULTS : load());
export function setCalPrefs(p: Partial<CalPrefs>) {
  calPrefs.set((cur) => ({ ...cur, ...p }));
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(calPrefs.get()));
  } catch {
    /* private mode */
  }
}

/** The pointer and what was grabbed, while a calendar chip is dragged (read by the drop handlers). */
export const dragInfo = { x: 0, y: 0, grabDay: null as string | null, grabPx: 0, timed: false };
const onPointer = (e: PointerEvent) => {
  dragInfo.x = e.clientX;
  dragInfo.y = e.clientY;
};
export const trackPointer = (on: boolean) => (on ? window.addEventListener('pointermove', onPointer, true) : window.removeEventListener('pointermove', onPointer, true));

/**
 * The click that ends a drag or an edge pull is not a click on the day under it: a click is ignored when its pointer
 * went down before the drag ended (a new click after the drop works at once).
 */
let dragEndedAt = 0;
let lastDown = 0;
if (typeof window !== 'undefined') window.addEventListener('pointerdown', () => void (lastDown = performance.now()), true);
export const suppressClick = () => void (dragEndedAt = performance.now());
export const clickSuppressed = () => lastDown <= dragEndedAt;

/** The day under a viewport point (cells, strips and grid columns carry `data-day`). */
export function dayUnder(x: number, y: number): string | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const n = (el as HTMLElement).closest<HTMLElement>('[data-day]');
    if (n?.dataset.day) return n.dataset.day;
  }
  return null;
}

const utc = (day: string) => new Date(`${day}T00:00:00Z`);
// one formatter per set of options: `toLocaleDateString` builds a new one on every call (the Gantt formats hundreds)
const formatters = new Map<string, Intl.DateTimeFormat>();
export const fmtDay = (day: string, o: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) => {
  const k = JSON.stringify(o);
  let f = formatters.get(k);
  if (!f) formatters.set(k, (f = new Intl.DateTimeFormat('en-US', { ...o, timeZone: 'UTC' })));
  return f.format(utc(day));
};
export const dayNum = (day: string) => Number(day.slice(8, 10));

/** “WEB-3 → When Oct 3 14:30 · Deadline Oct 5”, “WEB-3 → no dates” — what the task has after the drop. */
export function dropLabel(t: { key: string; startOn: string | null; startTime: string | null; dueOn: string | null }, patch: DatePatch, today: string): string {
  const n = { ...t, ...patch };
  const key = t.key || 'Task';
  if (!n.startOn && !n.dueOn) return `${key} → no dates`;
  const parts: string[] = [];
  if (n.startOn) parts.push(`When ${shortDay(n.startOn, today)}${n.startTime ? ` ${n.startTime}` : ''}`);
  if (n.dueOn) parts.push(`Deadline ${shortDay(n.dueOn, today)}`);
  return `${key} → ${parts.join(' · ')}`;
}

/** The person's current minute of the day in their zone (the “now” line). */
export function nowMinute(timeZone: string): number {
  try {
    const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  } catch {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }
}
