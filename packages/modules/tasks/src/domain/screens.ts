/**
 * The personal screens of tasks (plan §3 L5b, prototype tasks/Screens.tsx and tasks/model.ts:227-249) as pure functions:
 * Today's sections, Upcoming's days, row tones, the manual order after a drag, and the natural date field of the date
 * picker. "Today" and "me" are always passed in; days are floating `YYYY-MM-DD` (D15).
 */
import { isIsoDate, plusDays, weekday } from './dates.ts';
import { isMine, isOpen, sortTasks, UPCOMING_DAYS, type QTask } from './query.ts';
import { parseQuickAdd } from './quickadd.ts';
import { rankBetween } from './rank.ts';
import { planDay } from './recurrence.ts';

export type ScreenTask = QTask & { completedAt: string | null };

const byTime = (a: QTask, b: QTask) => (a.startTime ?? '99').localeCompare(b.startTime ?? '99');

/**
 * Today (V1): my open tasks whose When or Deadline is today or earlier. A missed deadline is its own red section; a
 * missed When is not — a late plan just rolls into today (T3). `doneToday`: mine completed on this calendar day
 * (`dayOf` turns the completion instant into the person's day).
 */
export function todaySections<T extends ScreenTask>(tasks: ReadonlyArray<T>, today: string, me: string, dayOf: (iso: string) => string) {
  const mine = tasks.filter((t) => isMine(t, me));
  const open = mine.filter(isOpen);
  const overdue = sortTasks(
    open.filter((t) => !!t.dueOn && t.dueOn < today),
    'deadline',
  );
  const late = new Set(overdue.map((t) => t.id));
  const todays = sortTasks(
    open.filter((t) => !late.has(t.id) && ((!!t.startOn && t.startOn <= today) || (!!t.dueOn && t.dueOn <= today))),
    'priority',
  ).toSorted(byTime);
  const doneToday = mine.filter((t) => t.category === 'done' && !!t.completedAt && dayOf(t.completedAt) === today);
  return { overdue, today: todays, doneToday };
}

/**
 * Upcoming (V1): the next `UPCOMING_DAYS` days, each with my open tasks planned on it (When, else Deadline), and
 * "Later". Anything planned before today shows on today — nothing is lost behind the window.
 */
export function upcomingDays<T extends QTask>(tasks: ReadonlyArray<T>, today: string, me: string, n = UPCOMING_DAYS) {
  const mine = tasks.filter((t) => isMine(t, me) && isOpen(t) && planDay(t));
  const last = plusDays(today, n - 1);
  const days = Array.from({ length: n }, (_, i) => {
    const day = plusDays(today, i);
    const on = mine.filter((t) => planDay(t) === day || (i === 0 && planDay(t)! < today));
    return { day, tasks: sortTasks(on, 'manual').toSorted(byTime) };
  });
  const later = mine.filter((t) => planDay(t)! > last).toSorted((a, b) => planDay(a)!.localeCompare(planDay(b)!) || byTime(a, b));
  return { days, later };
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Today" / "Tomorrow" / "Thursday" — the name of a day in Upcoming. */
export function dayName(day: string, today: string): string {
  if (day === today) return 'Today';
  if (day === plusDays(today, 1)) return 'Tomorrow';
  return WEEKDAY_NAMES[weekday(day)]!;
}

/** "Oct 9" (this year) or "Oct 9, 2027". */
export function shortDay(day: string, today: string): string {
  if (!isIsoDate(day)) return '—'; // a day withheld by the server (K6) or none
  const s = `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;
  return day.slice(0, 4) === today.slice(0, 4) ? s : `${s}, ${day.slice(0, 4)}`;
}

/** What a date chip says: Today, Tomorrow, Yesterday, a weekday within the next week, else "Oct 9". */
export function relativeDay(day: string, today: string): string {
  if (day === today) return 'Today';
  if (day === plusDays(today, 1)) return 'Tomorrow';
  if (day === plusDays(today, -1)) return 'Yesterday';
  if (day > today && day < plusDays(today, 7)) return WEEKDAY_NAMES[weekday(day)]!.slice(0, 3);
  return shortDay(day, today);
}

/** Deadline tone (prototype tasks/ui.tsx:86-113): red when missed, amber today / tomorrow. When is never red. */
export function deadlineTone(dueOn: string | null, today: string): 'overdue' | 'soon' | 'later' | null {
  if (!dueOn) return null;
  if (dueOn < today) return 'overdue';
  return dueOn <= plusDays(today, 1) ? 'soon' : 'later';
}

/**
 * The rank that puts `id` at position `to` of an ordered list (after a drag, ⌥↑/⌥↓). The list is in display order and
 * includes `id`. Ranks that are missing (an optimistic task the server has not ranked yet) or out of order fall back
 * to the neighbour that is valid; null when there is nothing to change.
 */
export function rankForMove(list: ReadonlyArray<{ id: string; rank: string }>, id: string, to: number): string | null {
  const from = list.findIndex((x) => x.id === id);
  if (from < 0) return null;
  const rest = list.filter((x) => x.id !== id);
  const at = Math.max(0, Math.min(rest.length, to));
  if (at === from) return null;
  const prev = rest[at - 1]?.rank || null;
  const next = rest[at]?.rank || null;
  try {
    return rankBetween(prev, next);
  } catch {
    try {
      return prev ? rankBetween(prev, null) : next ? rankBetween(null, next) : null;
    } catch {
      return null;
    }
  }
}

/**
 * The typed field of the date picker: "tomorrow", "fri", "next week", "in 3 days", "oct 9", "2026-10-09", with an
 * optional time ("fri at 3pm", "15:30" = today at 15:30). Null when nothing in it reads as a date or a time.
 */
export function parseDateInput(text: string, today: string): { day: string; time: string | null } | null {
  const r = parseQuickAdd(text, { today, people: [], projects: [] });
  const day = r.fields.startOn ?? r.fields.dueOn;
  if (!day) return null;
  return { day, time: r.fields.startTime ?? null };
}

/** Presets of "Remind me" as instants: in 1 hour, later today at 18:00, tomorrow 9:00, next Monday 9:00. */
/** A local wall-clock hour of a floating day (the browser's zone). */
function localAt(day: string, h: number): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, h, 0, 0, 0);
}

export function reminderPresets(now: Date, today: string): Array<{ key: string; label: string; at: Date }> {
  const at = localAt;
  const out: Array<{ key: string; label: string; at: Date }> = [{ key: 'hour', label: 'In 1 hour', at: new Date(now.getTime() + 3_600_000) }];
  const evening = at(today, 18);
  if (evening.getTime() - now.getTime() > 30 * 60_000) out.push({ key: 'evening', label: 'This evening, 18:00', at: evening });
  out.push({ key: 'tomorrow', label: 'Tomorrow, 9:00', at: at(plusDays(today, 1), 9) });
  const toMonday = (8 - weekday(today)) % 7 || 7;
  out.push({ key: 'monday', label: 'Next Monday, 9:00', at: at(plusDays(today, toMonday), 9) });
  return out;
}
