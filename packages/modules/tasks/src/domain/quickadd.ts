/**
 * Quick add (grill C5): one line → a task, fully local and predictable (Todoist-style). Prototype lib/quickadd.ts:37-169
 * and lib/time.ts:100-152; days are floating ISO days here and "today" is passed in.
 *
 *   "Pay rent every month deadline oct 1 #life p1"      "Call Ilya thu at 3pm by fri @maria +sales"
 *  - a date phrase ("today", "tomorrow", "fri", "next mon", "in 3 days", "Oct 9", "9 Oct", "10/9", "2026-10-09") → When
 *  - "by / due / before / deadline <date>" → Deadline
 *  - "at 15:00", "at 3pm", "3:30pm", "15:30" → the time of When (When = today when there is no date)
 *  - "every …", "daily", "every weekday", "every mon, fri", "every! 3 days" (from completion) → recurrence
 *  - @name → assignee (people of the space), #word → project (else a label), +word → label
 *  - p1–p4 / !1–!4 → priority urgent / high / medium / low (D9)
 *  - "3pt" → estimate (1·2·3·5·8·13), "~now" / "~next" / "~backlog" → cycle (parsed only; development projects apply it)
 * Every recognised piece is a token with its exact position in the input — a chip; clicking it puts the text back
 * (`ignore`). The result's `fields` are named as the input of `tasks.task.create`.
 */
import { plusDays, weekday } from './dates.ts';
import { describeRecurrence, firstFit, toRRule, type Recurrence } from './recurrence.ts';
import type { Priority } from '../shared.ts';

export type TokenKind = 'when' | 'deadline' | 'time' | 'repeat' | 'assignee' | 'project' | 'priority' | 'label' | 'estimate' | 'cycle';

export interface QuickToken {
  kind: TokenKind;
  /** the exact text in the input */
  text: string;
  /** position in the input: `input.slice(start, end) === text` */
  start: number;
  end: number;
  /** what the chip shows */
  label: string;
}

export interface QuickAddFields {
  startOn?: string;
  startTime?: string;
  dueOn?: string;
  /** RRULE subset (domain/recurrence.ts) */
  recurrence?: string;
  recurFromCompletion?: boolean;
  assigneeId?: string;
  projectId?: string;
  priority?: Priority;
  /** labels that exist */
  labelIds?: string[];
  /** label names to create (`tasks.task.create.newLabels`) */
  newLabels?: string[];
  estimate?: number;
  /** parsed only — which cycle is applied by the development mode (L5d) */
  cycle?: 'now' | 'next' | 'backlog';
}

export interface QuickAddResult {
  title: string;
  fields: QuickAddFields;
  tokens: QuickToken[];
}

export interface QuickAddContext {
  /** the person's calendar day, YYYY-MM-DD */
  today: string;
  people: ReadonlyArray<{ id: string; name: string; handle?: string | null }>;
  projects: ReadonlyArray<{ id: string; key: string; name: string }>;
  labels?: ReadonlyArray<{ id: string; name: string }>;
}

/* ------------------------------------------------------------------ dates */

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const PRE = String.raw`(?:\b(?:by|on|due|until|before)\s+)?`;

const pad = (n: number) => String(n).padStart(2, '0');

function validDay(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? `${y}-${pad(m + 1)}-${pad(d)}` : null;
}

/** Month + day without a year: this year, or next year when it would be more than 60 days in the past. */
function monthDay(month: number, day: number, today: string): string | null {
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const y = Number(today.slice(0, 4));
  const d = validDay(y, month, day);
  if (!d) return null;
  return d < plusDays(today, -60) ? validDay(y + 1, month, day) : d;
}

const DATE_TRIES: Array<[RegExp, (m: RegExpExecArray, today: string) => string | null]> = [
  [new RegExp(PRE + String.raw`\b(\d{4})-(\d{2})-(\d{2})\b`, 'i'), (m) => validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]))],
  [new RegExp(PRE + String.raw`\btoday\b`, 'i'), (_m, t) => t],
  [new RegExp(PRE + String.raw`\b(?:tomorrow|tmrw)\b`, 'i'), (_m, t) => plusDays(t, 1)],
  [new RegExp(PRE + String.raw`\bin\s+(\d{1,2})\s+(days?|weeks?)\b`, 'i'), (m, t) => plusDays(t, Number(m[1]) * (m[2]!.toLowerCase().startsWith('week') ? 7 : 1))],
  [new RegExp(PRE + String.raw`\bnext\s+week\b`, 'i'), (_m, t) => plusDays(t, 7)],
  [
    new RegExp(PRE + String.raw`\b(next\s+)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?\b`, 'i'),
    (m, t) => {
      const want = WEEKDAYS.indexOf(m[2]!.slice(0, 3).toLowerCase());
      let add = (want - weekday(t) + 7) % 7;
      if (add === 0) add = 7;
      if (m[1] && add < 7) add += 7;
      return plusDays(t, add);
    },
  ],
  [new RegExp(PRE + String.raw`\b${MONTH_RE}\s+(\d{1,2})\b`, 'i'), (m, t) => monthDay(MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()), Number(m[2]), t)],
  [new RegExp(PRE + String.raw`\b(\d{1,2})\s+${MONTH_RE}(?=\s|$)`, 'i'), (m, t) => monthDay(MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()), Number(m[1]), t)],
  [new RegExp(PRE + String.raw`\b(\d{1,2})/(\d{1,2})\b`), (m, t) => monthDay(Number(m[1]) - 1, Number(m[2]), t)],
];

/** The earliest date phrase in `text`: its day, exact text and index. */
export function findDate(text: string, today: string): { day: string; text: string; index: number } | null {
  let best: { day: string; text: string; index: number } | null = null;
  for (const [re, fn] of DATE_TRIES) {
    const m = re.exec(text);
    if (!m || (best && m.index >= best.index)) continue;
    const day = fn(m, today);
    if (day) best = { day, text: m[0], index: m.index };
  }
  return best;
}

/* ------------------------------------------------------------------ recurrence phrases */

const WD_RE = '(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*';

/** "every day", "daily", "every weekday", "every other week", "every 3 days", "every mon, fri", "every! 2 weeks". */
export function findRecurrence(text: string): { rec: Recurrence; text: string; index: number } | null {
  const re = new RegExp(
    String.raw`(?<=^|\s)(every!?|each)\s+(?:(other)\s+|(\d{1,3})\s+)?(weekdays?|workdays?|days?|weeks?|months?|years?|${WD_RE}(?:\s*(?:,|and|&)\s*${WD_RE})*)(?=\s|$)`,
    'i',
  );
  const m = re.exec(text);
  if (m) {
    const interval = m[2] ? 2 : m[3] ? Number(m[3]) : 1;
    const word = m[4]!.toLowerCase();
    let rec: Recurrence;
    if (/^(weekday|workday)s?$/.test(word)) rec = { freq: 'week', interval: 1, byWeekday: [1, 2, 3, 4, 5] };
    else if (/^(day|week|month|year)s?$/.test(word)) rec = { freq: word.replace(/s$/, '') as Recurrence['freq'], interval: Math.max(1, interval) };
    else {
      const days = [...word.matchAll(new RegExp(WD_RE, 'gi'))].map((x) => WEEKDAYS.indexOf(x[0].slice(0, 3).toLowerCase())).filter((x) => x >= 0);
      rec = { freq: 'week', interval: Math.max(1, interval), byWeekday: [...new Set(days)].toSorted((a, b) => a - b) };
    }
    if (m[1]!.endsWith('!')) rec.fromCompletion = true;
    return { rec, text: m[0], index: m.index };
  }
  const m2 = /(?<=^|\s)(daily|weekly|monthly|yearly|annually)(?=\s|$)/i.exec(text);
  if (m2) {
    const f = m2[1]!.toLowerCase();
    return { rec: { freq: f === 'daily' ? 'day' : f === 'weekly' ? 'week' : f === 'monthly' ? 'month' : 'year', interval: 1 }, text: m2[0], index: m2.index };
  }
  return null;
}

/* ------------------------------------------------------------------ the parser */

const PRIORITY_OF: Record<string, Priority> = { '1': 'urgent', '2': 'high', '3': 'medium', '4': 'low' };
const PRIORITY_LABEL: Record<Priority, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Today", "Tomorrow", else "Oct 9". */
export function formatDay(day: string, today: string): string {
  if (day === today) return 'Today';
  if (day === plusDays(today, 1)) return 'Tomorrow';
  return `${SHORT_MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;
}

const slug = (s: string) => s.toLowerCase().replace(/\s+/g, '-');

export const normLabel = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-');

export function parseQuickAdd(input: string, ctx: QuickAddContext, opts: { ignore?: readonly string[] } = {}): QuickAddResult {
  const ignore = new Set((opts.ignore ?? []).map((x) => x.trim().toLowerCase()));
  const skip = (raw: string) => ignore.has(raw.trim().toLowerCase());
  // one space of padding on each side, so every pattern can look for a space around it; positions shift by one
  let text = ` ${input} `;
  const fields: QuickAddFields = {};
  const tokens: QuickToken[] = [];
  const labelNames: string[] = [];
  const take = (kind: TokenKind, at: number, raw: string, label: string) => {
    tokens.push({ kind, text: raw, start: at - 1, end: at - 1 + raw.length, label });
    text = text.slice(0, at) + ' '.repeat(raw.length) + text.slice(at + raw.length);
  };
  const addLabel = (name: string) => {
    const l = normLabel(name);
    if (!labelNames.includes(l)) labelNames.push(l);
    return l;
  };

  const rec = findRecurrence(text);
  if (rec && !skip(rec.text)) {
    fields.recurrence = toRRule(rec.rec);
    if (rec.rec.fromCompletion) fields.recurFromCompletion = true;
    take('repeat', rec.index, rec.text, describeRecurrence(rec.rec));
  }

  for (const m of text.matchAll(/(?<=\s)@([\w.-]+)/g)) {
    if (skip(m[0]) || fields.assigneeId) continue;
    const h = m[1]!.toLowerCase();
    const p = ctx.people.find((x) => x.handle?.toLowerCase() === h || x.name.split(/\s+/)[0]!.toLowerCase() === h || x.name.toLowerCase().replace(/\s+/g, '') === h);
    if (!p) continue;
    fields.assigneeId = p.id;
    take('assignee', m.index, m[0], p.name);
  }

  for (const m of text.matchAll(/(?<=\s)#([\w-]+)/g)) {
    if (skip(m[0])) continue;
    const h = m[1]!.toLowerCase();
    const p = fields.projectId ? undefined : ctx.projects.find((x) => x.key.toLowerCase() === h || slug(x.name) === h) ?? ctx.projects.find((x) => slug(x.name).startsWith(h));
    if (p) {
      fields.projectId = p.id;
      take('project', m.index, m[0], p.name);
    } else take('label', m.index, m[0], addLabel(m[1]!));
  }

  for (const m of text.matchAll(/(?<=\s)\+([\w-]+)/g)) {
    if (skip(m[0])) continue;
    take('label', m.index, m[0], addLabel(m[1]!));
  }

  const pr = /(?<=\s)(?:p([1-4])|!([1-4]))(?=\s)/i.exec(text);
  if (pr && !skip(pr[0])) {
    fields.priority = PRIORITY_OF[pr[1] ?? pr[2]!]!;
    take('priority', pr.index, pr[0], PRIORITY_LABEL[fields.priority]);
  }

  // story points: only the scale 1·2·3·5·8·13 (ADR 0015 §5)
  const pt = /(?<=\s)(1|2|3|5|8|13)\s?pts?(?=\s)/i.exec(text);
  if (pt && !skip(pt[0])) {
    fields.estimate = Number(pt[1]);
    take('estimate', pt.index, pt[0], `${fields.estimate} pt`);
  }

  const cy = /(?<=\s)~(now|current|next|backlog)(?=\s)/i.exec(text);
  if (cy && !skip(cy[0])) {
    const k = cy[1]!.toLowerCase();
    fields.cycle = k === 'current' ? 'now' : (k as 'now' | 'next' | 'backlog');
    take('cycle', cy.index, cy[0], fields.cycle === 'now' ? 'Current cycle' : fields.cycle === 'next' ? 'Next cycle' : 'Backlog');
  }

  // Deadline: "by fri", "due oct 9", "before tomorrow", "deadline next week"
  for (const m of text.matchAll(/(?<=\s)(by|due|before|deadline)\s+/gi)) {
    const isKw = m[1]!.toLowerCase() === 'deadline';
    const from = isKw ? m.index + m[0].length : m.index;
    const d = findDate(text.slice(from), ctx.today);
    if (!d || d.index !== 0) continue;
    const raw = isKw ? m[0] + d.text : d.text;
    if (skip(raw)) continue;
    fields.dueOn = d.day;
    take('deadline', m.index, raw, `Deadline ${formatDay(d.day, ctx.today)}`);
    break;
  }

  // time of day: "at 3pm", "3:30pm", "at 15:00", "15:00"
  const tm = /(?<=\s)(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?=\s)|(?<=\s)(?:at\s+)?(\d{1,2}):(\d{2})(?=\s)/i.exec(text);
  if (tm && !skip(tm[0])) {
    let h = Number(tm[1] ?? tm[4]);
    const min = Number(tm[2] ?? tm[5] ?? 0);
    const ampm = tm[3]?.toLowerCase();
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    if (h < 24 && min < 60) {
      fields.startTime = `${pad(h)}:${pad(min)}`;
      take('time', tm.index, tm[0], fields.startTime);
    }
  }

  // When: the first date phrase that is not ignored
  for (let offset = 0, i = 0; i < 8; i++) {
    const d = findDate(text.slice(offset), ctx.today);
    if (!d) break;
    if (skip(d.text)) {
      offset += d.index + d.text.length;
      continue;
    }
    fields.startOn = d.day;
    take('when', offset + d.index, d.text, formatDay(d.day, ctx.today));
    break;
  }

  if (fields.recurrence && !fields.startOn && !fields.dueOn && rec) {
    fields.startOn = firstFit(rec.rec, ctx.today);
    tokens.find((x) => x.kind === 'repeat')!.label += ` · from ${formatDay(fields.startOn, ctx.today)}`;
  }
  if (fields.startTime && !fields.startOn) fields.startOn = ctx.today;

  if (labelNames.length) {
    const known = new Map((ctx.labels ?? []).map((l) => [normLabel(l.name), l.id]));
    const ids = labelNames.map((n) => known.get(n)).filter((x): x is string => !!x);
    const fresh = labelNames.filter((n) => !known.has(n));
    if (ids.length) fields.labelIds = ids;
    if (fresh.length) fields.newLabels = fresh;
  }

  let title = text.replace(/\s+/g, ' ').trim();
  if (title) title = title.charAt(0).toUpperCase() + title.slice(1);
  tokens.sort((a, b) => a.start - b.start);
  return { title, fields, tokens };
}

/** Several non-empty lines pasted at once → one task per line (C5). Bullets, numbering and checkboxes are stripped. */
export function splitLines(input: string): string[] {
  return input
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)]|\[[ x]\])\s+/i, '').trim())
    .filter(Boolean);
}
