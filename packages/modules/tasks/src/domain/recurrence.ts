/**
 * Recurrence (grill R1–R4, ADR 0013 §2): a repeating task stores an RRULE subset — FREQ DAILY/WEEKLY/MONTHLY/YEARLY,
 * INTERVAL, BYDAY, BYMONTHDAY, UNTIL, COUNT — plus the flag "count from completion" (`recur_from_completion`). Every
 * occurrence is its own task; the next one is created when the current one is completed or skipped, future ones are a
 * projection of the rule (`ghostDates`), never objects. Dates are floating calendar days (`YYYY-MM-DD`, D15); "today"
 * is always passed in. Prototype tasks/model.ts:415-555 (ms timestamps there, ISO days here).
 */
import { daysBetween, isIsoDate, plusDays, weekday } from './dates.ts';

export type Freq = 'day' | 'week' | 'month' | 'year';

export interface Recurrence {
  freq: Freq;
  interval: number;
  /** week: 0 = Sunday … 6 = Saturday, ascending */
  byWeekday?: number[];
  /** month: the day of the month 1–31, clamped to the month's last day */
  byMonthDay?: number;
  /** the last day an occurrence may fall on, inclusive */
  until?: string;
  /** how many occurrences the series has */
  count?: number;
  /** "every! 3 days": the next one is counted from the day the current one was completed (`recur_from_completion`) */
  fromCompletion?: boolean;
}

/** The fields of a task the engine reads (a `TaskData` fits). */
export interface RecurringTask {
  startOn: string | null;
  dueOn: string | null;
  recurrence: string | null;
  recurFromCompletion: boolean;
  occurrence: number | null;
}

const FREQ: Record<string, Freq> = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' };
const FREQ_RR: Record<Freq, string> = { day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY', year: 'YEARLY' };
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WD_RR = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** RRULE text → rule, or null when it is not in the subset. `fromCompletion` comes from its own column. */
export function parseRRule(text: string | null | undefined, fromCompletion = false): Recurrence | null {
  if (!text) return null;
  const body = text.trim().replace(/^RRULE:/i, '');
  const parts = new Map<string, string>();
  for (const p of body.split(';')) {
    const m = /^([A-Z]+)=([A-Z0-9,+-]+)$/i.exec(p.trim());
    if (!m || parts.has(m[1]!.toUpperCase())) return null;
    parts.set(m[1]!.toUpperCase(), m[2]!.toUpperCase());
  }
  const freq = FREQ[parts.get('FREQ') ?? ''];
  if (!freq) return null;
  const r: Recurrence = { freq, interval: 1 };
  for (const [k, v] of parts) {
    if (k === 'FREQ') continue;
    if (k === 'INTERVAL') {
      if (!/^\d{1,3}$/.test(v) || Number(v) < 1) return null;
      r.interval = Number(v);
    } else if (k === 'BYDAY') {
      const days = v.split(',').map((d) => WD_RR.indexOf(d));
      if (days.some((d) => d < 0)) return null; // ordinals ("1MO", "-1FR") are outside the subset
      r.byWeekday = [...new Set(days)].toSorted((a, b) => a - b);
    } else if (k === 'BYMONTHDAY') {
      if (!/^\d{1,2}$/.test(v) || Number(v) < 1 || Number(v) > 31) return null;
      r.byMonthDay = Number(v);
    } else if (k === 'UNTIL') {
      const m = /^(\d{4})(\d{2})(\d{2})(T\d{6}Z?)?$/.exec(v);
      const day = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
      if (!isIsoDate(day)) return null;
      r.until = day;
    } else if (k === 'COUNT') {
      if (!/^\d{1,4}$/.test(v) || Number(v) < 1) return null;
      r.count = Number(v);
    } else return null;
  }
  if (r.byWeekday && r.freq !== 'week') return null;
  if (r.byMonthDay && r.freq !== 'month') return null;
  if (fromCompletion) r.fromCompletion = true;
  return r;
}

/** Rule → RRULE text (without the from-completion flag — it has its own column). */
export function toRRule(r: Recurrence): string {
  const parts = [`FREQ=${FREQ_RR[r.freq]}`];
  if (r.interval !== 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.byWeekday?.length) parts.push(`BYDAY=${r.byWeekday.map((d) => WD_RR[d]).join(',')}`);
  if (r.byMonthDay) parts.push(`BYMONTHDAY=${r.byMonthDay}`);
  if (r.until) parts.push(`UNTIL=${r.until.replaceAll('-', '')}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  return parts.join(';');
}

export const isWeekdays = (r: Recurrence) => r.freq === 'week' && r.interval === 1 && r.byWeekday?.length === 5 && [1, 2, 3, 4, 5].every((d) => r.byWeekday!.includes(d));

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

/** Human-readable, English: "Every weekday", "Every other week on Mon, Fri", "Every 3 days after completion". */
export function describeRecurrence(r: Recurrence): string {
  const unit = r.freq;
  let s: string;
  if (isWeekdays(r)) s = 'Every weekday';
  else s = r.interval === 1 ? `Every ${unit}` : r.interval === 2 && !r.fromCompletion ? `Every other ${unit}` : `Every ${r.interval} ${unit}s`;
  if (r.freq === 'week' && r.byWeekday?.length && !isWeekdays(r)) s += ` on ${r.byWeekday.map((d) => WD[d]).join(', ')}`;
  if (r.freq === 'month' && r.byMonthDay) s += ` on the ${ordinal(r.byMonthDay)}`;
  if (r.fromCompletion) s += ' after completion';
  if (r.until) s += ` until ${shortDate(r.until)}`;
  if (r.count) s += ` · ${r.count} times`;
  return s;
}
export { describeRecurrence as describe };

/* ------------------------------------------------------------------ calendar arithmetic */

const ymd = (day: string) => [Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))] as const;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Day `day` of month `m` (0-based, may overflow into next years) of year `y`, clamped to the month's last day. */
function monthDate(y: number, m: number, day: number): string {
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${pad(yy, 4)}-${pad(mm + 1)}-${pad(Math.min(day, last))}`;
}

/** `day` plus `n` units of `freq` (months clamp: Jan 31 + 1 month = Feb 28/29). */
export function addUnits(day: string, freq: Freq, n: number): string {
  if (freq === 'day') return plusDays(day, n);
  if (freq === 'week') return plusDays(day, 7 * n);
  const [y, m, d] = ymd(day);
  return monthDate(y, m + (freq === 'month' ? n : 12 * n), d);
}

const maxDay = (...days: string[]) => days.reduce((a, b) => (b > a ? b : a));

/** The first day of the rule's schedule anchored at `anchor` that is ≥ anchor and strictly after `after`. */
export function nextScheduled(r: Recurrence, anchor: string, after: string): string | null {
  const interval = Math.max(1, r.interval || 1);
  if (r.freq === 'day') {
    // jump straight to the period after `after` instead of walking through a long gap
    const gap = daysBetween(anchor, after);
    const k = gap < 0 ? 0 : Math.floor(gap / interval) + 1;
    return plusDays(anchor, k * interval);
  }
  if (r.freq === 'week') {
    const days = r.byWeekday?.length ? r.byWeekday.toSorted((a, b) => a - b) : [weekday(anchor)];
    const weekStart = plusDays(anchor, -weekday(anchor));
    const skipWeeks = Math.max(0, Math.floor(daysBetween(weekStart, after) / 7 / interval) - 1);
    for (let k = skipWeeks; k < skipWeeks + 3; k++) {
      const ws = plusDays(weekStart, 7 * interval * k);
      for (const wd of days) {
        const d = plusDays(ws, wd);
        if (d >= anchor && d > after) return d;
      }
    }
    return null;
  }
  const [y, m, d0] = ymd(anchor);
  const [ay, am] = ymd(after);
  const months = r.freq === 'month' ? interval : 12 * interval;
  const day = r.freq === 'month' ? (r.byMonthDay ?? d0) : d0;
  const start = Math.max(0, Math.floor(((ay - y) * 12 + (am - m)) / months) - 1);
  for (let k = start; k < start + 4; k++) {
    const d = monthDate(y, m + months * k, day);
    if (d >= anchor && d > after) return d;
  }
  return null;
}

/** The day a task sits on for the schedule: When, else Deadline. */
export const planDay = (t: Pick<RecurringTask, 'startOn' | 'dueOn'>) => t.startOn ?? t.dueOn;

/**
 * Dates of the next occurrence once `task` is completed (or skipped) on `completedOn` (R1, R2). Missed occurrences are
 * never replayed: on the schedule the next one is the first day after today (and after the current one). From
 * completion: `completedOn` + the interval. The When → Deadline distance is kept. Null when the series has ended
 * (UNTIL / COUNT) or the task does not repeat.
 */
export function nextOccurrence(task: RecurringTask, completedOn: string, today: string = completedOn): { startOn: string | null; dueOn: string | null } | null {
  const r = parseRRule(task.recurrence, task.recurFromCompletion);
  if (!r) return null;
  if (r.count && (task.occurrence ?? 1) >= r.count) return null;
  const anchor = planDay(task) ?? completedOn;
  const next = r.fromCompletion ? addUnits(completedOn, r.freq, Math.max(1, r.interval)) : nextScheduled(r, anchor, maxDay(anchor, completedOn, today));
  if (next === null) return null;
  if (r.until && next > r.until) return null;
  const shift = daysBetween(anchor, next);
  return { startOn: task.startOn ? plusDays(task.startOn, shift) : null, dueOn: task.dueOn ? plusDays(task.dueOn, shift) : null };
}

/**
 * Future occurrences shown as ghosts on a calendar (R4) — a projection of the rule, never objects — in [from, to].
 * Only for scheduled series; the caller leaves out an occurrence whose next one already exists.
 */
export function ghostDates(task: RecurringTask, from: string, to: string, max = 60): string[] {
  const r = parseRRule(task.recurrence, task.recurFromCompletion);
  const anchor = planDay(task);
  if (!r || !anchor || r.fromCompletion) return [];
  const out: string[] = [];
  let cur = anchor;
  let n = task.occurrence ?? 1;
  while (out.length < max) {
    const nx = nextScheduled(r, anchor, cur);
    if (nx === null || nx > to) break;
    n++;
    if (r.until && nx > r.until) break;
    if (r.count && n > r.count) break;
    if (nx >= from) out.push(nx);
    cur = nx;
  }
  return out;
}

/** The first day ≥ today that fits the rule — the When of a new repeating task created without a date. */
export function firstFit(r: Recurrence, today: string): string {
  if (r.freq === 'week' && r.byWeekday?.length) return nextScheduled({ ...r, interval: 1 }, plusDays(today, -7), plusDays(today, -1)) ?? today;
  if (r.freq === 'month' && r.byMonthDay) return nextScheduled({ ...r, interval: 1 }, plusDays(today, -40), plusDays(today, -1)) ?? today;
  return today;
}
