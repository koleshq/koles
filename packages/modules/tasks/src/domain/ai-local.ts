/**
 * The local half of AI in tasks (plan §4, prototype tasks/ai.ts): deterministic rules that run in the browser before —
 * or instead of — a model. Every result is a DRAFT the person confirms; nothing here writes.
 *
 *  - `localSplit` — a pasted list or a long sentence → one item per line / sentence (A1, prototype :34-61)
 *  - `localBreakdown` — checkboxes / bullets / an enumeration in a task's description → subtasks (A3, :218-240)
 *  - `planDay` — "Plan my day" (A2, localPlan :120-159 without the app store): a close deadline not planned for today
 *    → today; blocked work → tomorrow; a plan that slipped > 3 days → drop (no deadline) or +7 days; more than six
 *    things today → hand the least important to the least loaded project member, or move it to tomorrow.
 * "Today" and "me" are always passed in; days are floating ISO days (domain/dates.ts).
 */
import { plusDays, daysBetween } from './dates.ts';
import { findDate } from './quickadd.ts';
import type { Priority } from '../shared.ts';

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/* ------------------------------------------------------------------ A1 — text → tasks */

export interface SplitItem {
  title: string;
  assigneeId?: string;
  /** a deadline found in the piece ("… by fri") */
  dueOn?: string;
}

export interface SplitContext {
  today: string;
  people: ReadonlyArray<{ id: string; name: string; handle?: string | null }>;
}

const FILLER = /^(?:(?:so|and|also|then|ok(?:ay)?|hi|hey|thanks)[,\s]+)*(?:(?:we|i|you)\s+(?:need|have|should|must|want|'ll|will)\s+(?:to\s+)?|(?:please|pls|can you|could you|someone should|let'?s|remember to|don'?t forget to|todo:?|to do:?)\s+)/i;
const NOT_ACTION = /^(?:thanks|thank you|hi|hello|fyi|cheers|best|regards|note)\b/i;
const BULLET = /^\s*(?:[-*•]|\d+[.)]|\[[ xX]?\])\s+/;
export const MAX_SPLIT = 20;

/** Lines, or — for one long line — sentences / "a, b and c" pieces. */
export function splitPieces(text: string): { pieces: string[]; lines: boolean } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1) return { pieces: lines, lines: true };
  const one = lines[0] ?? '';
  const sentences = one
    .split(/(?<=[.;!?])\s+|\s+·\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
  return { pieces: sentences, lines: false };
}

/** Pasted or typed text → task items: lines as they are, prose by sentence (keeping the ones that read like actions). */
export function localSplit(text: string, ctx: SplitContext): SplitItem[] {
  const { pieces, lines } = splitPieces(text);
  const byName = (h: string) => {
    const x = h.replace(/^@/, '').toLowerCase();
    return ctx.people.find((p) => p.handle?.toLowerCase() === x || p.name.split(/\s+/)[0]!.toLowerCase() === x || p.name.toLowerCase().replace(/\s+/g, '') === x);
  };
  const out: SplitItem[] = [];
  for (let raw of pieces) {
    raw = raw.replace(BULLET, '').replace(/[.;!?]+$/, '').trim();
    if (raw.length < 3 || (!lines && NOT_ACTION.test(raw))) continue;
    let assigneeId: string | undefined;
    // "Priya will…", "Tom to…", "@sam …"
    const who = /^@?([A-Z][a-z]+)\s+(?:will|to|should|can|could|needs? to)\s+/.exec(raw) ?? /(?:^|\s)@([\w.-]+)/.exec(raw);
    if (who) {
      const p = byName(who[1]!);
      if (p) {
        assigneeId = p.id;
        raw = raw.replace(who[0], ' ').trim();
      }
    }
    raw = raw.replace(FILLER, '').trim();
    let dueOn: string | undefined;
    const d = findDate(raw, ctx.today);
    if (d && /\b(by|before|due|until)\b/i.test(d.text)) {
      dueOn = d.day;
      raw = raw.replace(d.text, ' ').replace(/\s+/g, ' ').trim();
    }
    if (raw.length < 3) continue;
    out.push({ title: cap(raw.slice(0, 200)), ...(assigneeId && { assigneeId }), ...(dueOn && { dueOn }) });
  }
  return out.slice(0, MAX_SPLIT);
}

/** Long enough and made of several sentences — worth offering "Split into tasks" (prototype QuickAdd.tsx:66). */
export const looksLikeSeveral = (text: string) => text.trim().length > 90 && /[.;!?]\s+\S/.test(text.trim());

/* ------------------------------------------------------------------ A3 — break down */

const STEP = /^\s*(?:[-*•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/;
export const MAX_BREAKDOWN = 7;

/**
 * Subtasks written in the description: checklist / bullet / numbered lines (two or more), else an enumeration after a
 * colon ("…: A, B and C"). Titles already among the subtasks are left out. [] when the description has no steps —
 * then the caller asks the model (`/v1/ai/plan` intent `breakdown`).
 */
export function localBreakdown(task: { description: string }, existing: ReadonlyArray<string> = []): string[] {
  const have = new Set(existing.map((x) => x.trim().toLowerCase()));
  const fromLines = task.description
    .split('\n')
    .map((l) => STEP.exec(l)?.[1]?.trim())
    .filter((x): x is string => !!x);
  const listed = /:\s*([^:.;\n]+(?:,[^:.;\n]+)+)/
    .exec(task.description)?.[1]
    ?.split(/,\s*|\s+and\s+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 2);
  const items = fromLines.length >= 2 ? fromLines : listed && listed.length >= 2 ? listed : [];
  return [...new Set(items.map((x) => cap(x.slice(0, 200))))].filter((x) => !have.has(x.toLowerCase())).slice(0, MAX_BREAKDOWN);
}

/* ------------------------------------------------------------------ A2 — plan my day */

export interface PlanTask {
  id: string;
  key: string;
  title: string;
  priority: Priority | null;
  startOn: string | null;
  dueOn: string | null;
  projectId: string | null;
  /** keys of its open blockers */
  blockedBy: string[];
}

export type PlanAction = 'today' | 'move' | 'drop' | 'delegate';

export interface PlanSuggestion {
  taskId: string;
  action: PlanAction;
  /** move: the day; delegate: the person id */
  to?: string;
  toLabel?: string;
  reason: string;
}

export interface DayPlan {
  summary: string;
  suggestions: PlanSuggestion[];
}

export interface PlanContext {
  today: string;
  /** someone of the task's project who could take it (fewest open tasks), or none */
  leastLoaded?: (t: PlanTask) => { id: string; name: string } | undefined;
}

export const MAX_SUGGESTIONS = 5;
const RANK: Record<Priority | 'none', number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };

/** Deterministic rules over MY open tasks (the caller filters: assigned to me or mine without a project, open). */
export function planDay(open: ReadonlyArray<PlanTask>, ctx: PlanContext): DayPlan {
  const d = ctx.today;
  const tomorrow = plusDays(d, 1);
  const todayList = open.filter((t) => (t.startOn && t.startOn <= d) || (t.dueOn && t.dueOn <= d));
  const slipped = todayList.filter((t) => t.startOn && t.startOn < d);
  const deadlinesWeek = open.filter((t) => t.dueOn && t.dueOn >= d && t.dueOn < plusDays(d, 7));
  const out: PlanSuggestion[] = [];
  const used = new Set<string>();
  const add = (x: PlanSuggestion) => {
    if (used.has(x.taskId) || out.length >= MAX_SUGGESTIONS) return;
    used.add(x.taskId);
    out.push(x);
  };
  // a close deadline that is not planned for today
  for (const t of deadlinesWeek) if (t.dueOn! <= tomorrow && !(t.startOn && t.startOn <= d)) add({ taskId: t.id, action: 'today', reason: `Deadline ${t.dueOn === d ? 'today' : 'tomorrow'} and not planned yet` });
  // blocked work can't happen today
  for (const t of todayList) if (t.blockedBy.length && !(t.dueOn && t.dueOn <= tomorrow)) add({ taskId: t.id, action: 'move', to: tomorrow, toLabel: 'tomorrow', reason: `Blocked by ${t.blockedBy[0]}` });
  // plans that keep slipping
  for (const t of slipped) {
    const late = daysBetween(t.startOn!, d);
    if (late <= 3) continue;
    if (!t.dueOn) add({ taskId: t.id, action: 'drop', reason: `Planned ${late} days ago, no deadline — still needed?` });
    else if (plusDays(d, 7) <= t.dueOn) add({ taskId: t.id, action: 'move', to: plusDays(d, 7), toLabel: 'next week', reason: `Slipped ${late} days` });
  }
  // overload: more than six things today → hand off or move the least important without a close deadline
  const extra = todayList.length - 6;
  if (extra > 0) {
    const cand = todayList.filter((t) => !used.has(t.id) && !(t.dueOn && t.dueOn <= tomorrow)).toSorted((a, b) => RANK[b.priority ?? 'none'] - RANK[a.priority ?? 'none']);
    for (const t of cand.slice(0, extra)) {
      const who = ctx.leastLoaded?.(t);
      if (who && (t.priority === 'low' || !t.priority)) add({ taskId: t.id, action: 'delegate', to: who.id, toLabel: who.name, reason: `${todayList.length} things today — ${who.name.split(/\s+/)[0]} has the lightest load` });
      else add({ taskId: t.id, action: 'move', to: tomorrow, toLabel: 'tomorrow', reason: `${todayList.length} things today — this can wait` });
    }
  }
  const n = deadlinesWeek.length;
  const summary = `${todayList.length} for today${slipped.length ? ` (${slipped.length} carried over)` : ''} · ${n} deadline${n === 1 ? '' : 's'} this week${out.length ? '' : ' · looks doable as planned'}.`;
  return { summary, suggestions: out };
}

/** A suggestion as a command of the model (`tasks.task.update`): today / move = When, drop = Cancelled, delegate = assignee. */
export function suggestionStep(s: PlanSuggestion, today: string): { command: string; input: Record<string, unknown> } {
  switch (s.action) {
    case 'today':
      return { command: 'tasks.task.update', input: { id: s.taskId, startOn: today } };
    case 'move':
      return { command: 'tasks.task.update', input: { id: s.taskId, startOn: s.to } };
    case 'delegate':
      return { command: 'tasks.task.update', input: { id: s.taskId, assigneeId: s.to } };
    default:
      return { command: 'tasks.task.update', input: { id: s.taskId, category: 'cancelled' } };
  }
}

export const SUGGESTION_LABEL = (s: PlanSuggestion) => (s.action === 'move' ? `Move to ${s.toLabel}` : s.action === 'today' ? 'Plan for today' : s.action === 'delegate' ? `Delegate to ${s.toLabel}` : 'Drop it');
