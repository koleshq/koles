/**
 * The personal screens without a database (L5b-1, plan §3; prototype tasks/Screens.tsx, tasks/model.ts:227-249):
 * Today's sections, Upcoming's days, deadline tones, the rank after a drag, the natural date field. "Today" — Mon 28 Sep 2026.
 */
import { describe, expect, it } from 'vitest';
import { deadlineTone, dayName, parseDateInput, rankForMove, relativeDay, reminderPresets, todaySections, upcomingDays, type ScreenTask } from '../src/domain/screens.ts';
import { compareRank } from '../src/domain/rank.ts';

const TODAY = '2026-09-28';
const ME = 'me';
let n = 0;
const T = (t: Partial<ScreenTask>): ScreenTask => ({
  id: `t${++n}`,
  key: `GEN-${n}`,
  title: `Task ${n}`,
  description: '',
  projectId: 'gen',
  parentId: null,
  statusId: 's',
  category: 'todo',
  priority: null,
  assigneeId: ME,
  createdBy: ME,
  labelIds: [],
  deps: [],
  startOn: null,
  startTime: null,
  dueOn: null,
  rank: `a${n}`,
  createdAt: '2026-09-01T00:00:00.000Z',
  type: null,
  estimate: null,
  cycleId: null,
  completedAt: null,
  ...t,
});
const dayOf = (iso: string) => iso.slice(0, 10);

describe('Today', () => {
  it('a missed deadline is its own section; a missed When rolls into today; others and closed ones stay out', () => {
    const missed = T({ dueOn: '2026-09-26' });
    const late = T({ startOn: '2026-09-25' });
    const due = T({ dueOn: TODAY, priority: 'urgent' });
    const future = T({ startOn: '2026-09-30' });
    const notMine = T({ assigneeId: 'maria', dueOn: '2026-09-20' });
    const done = T({ startOn: TODAY, category: 'done', completedAt: `${TODAY}T08:00:00.000Z` });
    const doneBefore = T({ category: 'done', completedAt: '2026-09-27T08:00:00.000Z' });
    const s = todaySections([missed, late, due, future, notMine, done, doneBefore], TODAY, ME, dayOf);
    expect(s.overdue.map((t) => t.id)).toEqual([missed.id]);
    expect(s.today.map((t) => t.id)).toEqual([due.id, late.id]); // by priority
    expect(s.doneToday.map((t) => t.id)).toEqual([done.id]);
  });
  it('my own task without a project and without an assignee is mine', () => {
    const own = T({ assigneeId: null, projectId: null, startOn: TODAY });
    expect(todaySections([own], TODAY, ME, dayOf).today).toHaveLength(1);
  });
});

describe('Upcoming', () => {
  it('14 days from today, a task on its When (else its Deadline); anything earlier on today; the rest under Later', () => {
    const today = T({ startOn: TODAY, startTime: '15:00' });
    const early = T({ startOn: TODAY, startTime: '09:00' });
    const past = T({ startOn: '2026-09-20' });
    const byDeadline = T({ dueOn: '2026-10-01' });
    const later = T({ startOn: '2026-11-01' });
    const none = T({});
    const u = upcomingDays([today, early, past, byDeadline, later, none], TODAY, ME);
    expect(u.days).toHaveLength(14);
    expect(u.days[0]!.day).toBe(TODAY);
    expect(u.days[13]!.day).toBe('2026-10-11');
    expect(u.days[0]!.tasks.map((t) => t.id)).toEqual([early.id, today.id, past.id]);
    expect(u.days[3]!.tasks.map((t) => t.id)).toEqual([byDeadline.id]);
    expect(u.later.map((t) => t.id)).toEqual([later.id]);
  });
  it('names: Today, Tomorrow, then weekdays', () => {
    expect([dayName(TODAY, TODAY), dayName('2026-09-29', TODAY), dayName('2026-10-01', TODAY)]).toEqual(['Today', 'Tomorrow', 'Thursday']);
    expect([relativeDay('2026-09-27', TODAY), relativeDay('2026-10-02', TODAY), relativeDay('2026-10-09', TODAY), relativeDay('2027-01-05', TODAY)]).toEqual(['Yesterday', 'Fri', 'Oct 9', 'Jan 5, 2027']);
  });
});

describe('row tones', () => {
  it('a Deadline is red when missed, amber today and tomorrow', () => {
    expect([deadlineTone('2026-09-27', TODAY), deadlineTone(TODAY, TODAY), deadlineTone('2026-09-29', TODAY), deadlineTone('2026-09-30', TODAY), deadlineTone(null, TODAY)]).toEqual(['overdue', 'soon', 'soon', 'later', null]);
  });
});

describe('manual order after a drag', () => {
  const list = [
    { id: 'a', rank: 'a0' },
    { id: 'b', rank: 'a1' },
    { id: 'c', rank: 'a2' },
  ];
  const order = (moved: string, rank: string) => [...list.filter((x) => x.id !== moved), { id: moved, rank }].toSorted((x, y) => compareRank(x.rank, y.rank)).map((x) => x.id);
  it('to the top, between, to the end', () => {
    expect(order('c', rankForMove(list, 'c', 0)!)).toEqual(['c', 'a', 'b']);
    expect(order('a', rankForMove(list, 'a', 1)!)).toEqual(['b', 'a', 'c']);
    expect(order('a', rankForMove(list, 'a', 2)!)).toEqual(['b', 'c', 'a']);
  });
  it('nothing to do in place; a missing rank (not ranked by the server yet) falls back to the valid neighbour', () => {
    expect(rankForMove(list, 'b', 1)).toBeNull();
    const withNew = [...list, { id: 'n', rank: '' }];
    expect(order('a', rankForMove(withNew, 'a', 2)!)).toEqual(['b', 'c', 'a']);
  });
});

describe('the date field and reminder presets', () => {
  it('reads natural dates and a time', () => {
    expect(parseDateInput('tomorrow', TODAY)).toEqual({ day: '2026-09-29', time: null });
    expect(parseDateInput('fri at 3pm', TODAY)).toEqual({ day: '2026-10-02', time: '15:00' });
    expect(parseDateInput('in 3 days', TODAY)?.day).toBe('2026-10-01');
    expect(parseDateInput('next week', TODAY)?.day).toBe('2026-10-05');
    expect(parseDateInput('oct 9', TODAY)?.day).toBe('2026-10-09');
    expect(parseDateInput('15:30', TODAY)).toEqual({ day: TODAY, time: '15:30' });
    expect(parseDateInput('whenever', TODAY)).toBeNull();
  });
  it('remind me: in an hour, this evening (if it is still ahead), tomorrow and next Monday at 9', () => {
    const morning = new Date(2026, 8, 28, 10, 0);
    expect(reminderPresets(morning, TODAY).map((p) => p.key)).toEqual(['hour', 'evening', 'tomorrow', 'monday']);
    expect(reminderPresets(new Date(2026, 8, 28, 18, 0), TODAY).map((p) => p.key)).toEqual(['hour', 'tomorrow', 'monday']);
    const monday = reminderPresets(morning, TODAY).find((p) => p.key === 'monday')!.at;
    expect([monday.getDate(), monday.getHours()]).toEqual([5, 9]);
  });
});
