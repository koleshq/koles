/**
 * Tasks on a phone (MB2, plan § MB2, § 1.3; grill P2; prototype `mobile/MobileTasks.tsx`,
 * `tasks/actions.ts#reschedule` — behaviour, not code) as pure rules: where a swipe to the right moves a task (Tomorrow /
 * Next week / Someday / a typed day) and which field that changes, and what a project shows as a list by status (the
 * board, the calendar and the Gantt are the desktop's). Days are floating `YYYY-MM-DD` (D15); "today" is always passed in.
 */
import { plusDays, weekday } from './dates.ts';
import { recentlyDone } from './board.ts';
import { isEpic } from './cycles.ts';
import { relativeDay } from './screens.ts';
import type { TaskData } from '../shared.ts';

type Dated = Pick<TaskData, 'startOn' | 'startTime' | 'dueOn'>;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortOf = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

/** The phone's segments of the Tasks tab (a project is a screen of its own on the stack). */
export const MOBILE_SEGMENTS = [
  ['today', 'Today'],
  ['upcoming', 'Upcoming'],
  ['mine', 'My tasks'],
  ['projects', 'Projects'],
] as const;
export type MobileSegment = (typeof MOBILE_SEGMENTS)[number][0];
export const isMobileSegment = (s: string | undefined): s is MobileSegment => MOBILE_SEGMENTS.some(([k]) => k === s);

/** The Monday after today (a Monday → the next one): “Next week”. */
export const nextMonday = (today: string) => plusDays(today, (8 - weekday(today)) % 7 || 7);

export type MoveChoice = 'tomorrow' | 'nextWeek' | 'someday';

export interface MoveOption {
  choice: MoveChoice;
  label: string;
  /** The day it moves to; null — Someday (no When). */
  day: string | null;
  /** What the sheet says on the right: `Wed`, `Oct 5`, `no date`. */
  hint: string;
  /** Nothing to change (already there); `why` says so. */
  disabled: boolean;
  why?: string;
}

/**
 * What a task's date means when it is moved: its When, when it has one or has nothing; its Deadline, when that is the only
 * date it has (prototype `reschedule`: a task with only a deadline is moved by its deadline — it is what puts it on a day).
 */
export const movesDeadline = (t: Dated) => !t.startOn && !!t.dueOn;

/**
 * The patch of `tasks.task.update` that moves a task to `day` (null — Someday: no When). The time of a When stays with it
 * (a 3 pm call moved to tomorrow is at 3 pm); a typed day with its own time sets that time. Someday clears the When and
 * keeps a Deadline — a commitment is not dropped by a swipe. null — nothing would change.
 */
export function movePatch(t: Dated, day: string | null, time?: string | null): Partial<Dated> | null {
  if (day === null) return t.startOn ? { startOn: null, startTime: null } : null;
  if (movesDeadline(t)) return t.dueOn === day ? null : { dueOn: day };
  const startTime = time !== undefined && time !== null ? time : t.startTime;
  if (t.startOn === day && startTime === t.startTime) return null;
  return { startOn: day, startTime };
}

/** The sheet's choices for a task (Tomorrow, Next week — Monday, Someday), each with its day and whether it changes anything. */
export function moveOptions(t: Dated, today: string): MoveOption[] {
  const tomorrow = plusDays(today, 1);
  const monday = nextMonday(today);
  const opt = (choice: MoveChoice, label: string, day: string | null, hint: string): MoveOption => {
    const same = movePatch(t, day) === null;
    const why = !same ? undefined : day === null ? (t.dueOn ? 'keeps its deadline' : 'already no date') : 'already there';
    return { choice, label, day, hint, disabled: same, ...(why && { why }) };
  };
  return [
    opt('tomorrow', 'Tomorrow', tomorrow, WEEKDAYS[weekday(tomorrow)]!),
    opt('nextWeek', 'Next week', monday, `Mon, ${shortOf(monday)}`),
    opt('someday', 'Someday', null, 'no date'),
  ];
}

/** The toast of a move: `WEB-12 → Tomorrow`, `WEB-12 → Deadline Oct 9`, `WEB-12 → Someday`. */
export function moveLabel(t: Dated & { key: string; title: string }, day: string | null, today: string): string {
  const name = t.key || `“${t.title}”`;
  if (day === null) return `${name} → Someday`;
  return `${name} → ${movesDeadline(t) ? 'Deadline ' : ''}${relativeDay(day, today)}`;
}

type ListTask = Pick<TaskData, 'projectId' | 'parentId' | 'category' | 'completedAt' | 'cycleId' | 'type'> & { id: string };

/**
 * A project on a phone, read as a list (grill P2): its top-level tasks that are not cancelled, the done ones for
 * `DONE_DAYS` after completion (as the board shows them). A development project with a cycle in focus reads that cycle's
 * work (epics are the plan, not the work — they stay on the desktop).
 */
export function projectListTasks<T extends ListTask>(tasks: readonly T[], projectId: string, today: string, dayOf: (iso: string) => string, cycleId?: string | null): T[] {
  return tasks.filter((t) => {
    if (t.projectId !== projectId || t.category === 'cancelled') return false;
    if (cycleId) return t.cycleId === cycleId && !isEpic(t);
    return !t.parentId && recentlyDone(t, today, dayOf);
  });
}
