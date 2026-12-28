/**
 * Quick add without a database (plan §2 L5a-2, grill C5): the line is parsed locally into a title, the fields of
 * `tasks.task.create` and tokens with exact positions (the chips). Cases ported from the prototype's
 * scripts/test-tasks-logic.ts; "today" is its demo clock — Thu 24 Sep 2026.
 */
import { describe, expect, it } from 'vitest';
import { findDate, parseQuickAdd, splitLines, type QuickAddContext } from '../src/domain/quickadd.ts';
import { parseRRule } from '../src/domain/recurrence.ts';

const ctx: QuickAddContext = {
  today: '2026-09-24',
  people: [
    { id: 'priya', name: 'Priya Shah', handle: 'priya' },
    { id: 'maria', name: 'Maria' },
    { id: 'alex', name: 'Alex' },
  ],
  projects: [{ id: 'p-onb', key: 'ONB', name: 'Onboarding' }],
  labels: [{ id: 'l-sales', name: 'Sales' }],
};
const q = (s: string, ignore?: string[]) => parseQuickAdd(s, ctx, { ignore });

describe('quick add (prototype cases)', () => {
  it('when, assignee, project, priority', () => {
    const r = q('Fix email preview tomorrow @priya #onboarding p1');
    expect(r.title).toBe('Fix email preview');
    expect(r.fields).toEqual({ startOn: '2026-09-25', assigneeId: 'priya', projectId: 'p-onb', priority: 'urgent' });
  });
  it('deadline by fri + an existing label', () => {
    const r = q('Send the deck by fri +sales');
    expect([r.title, r.fields.dueOn, r.fields.startOn, r.fields.labelIds, r.fields.newLabels]).toEqual(['Send the deck', '2026-09-25', undefined, ['l-sales'], undefined]);
  });
  it('when + time', () => {
    expect(q('Call Ilya thu at 3pm').fields).toEqual({ startOn: '2026-10-01', startTime: '15:00' });
    expect(q('Call Ilya at 15:30').fields).toEqual({ startOn: '2026-09-24', startTime: '15:30' });
  });
  it('every weekday starts today; every! 3 days is from completion', () => {
    const a = q('Standup notes every weekday');
    expect([a.title, parseRRule(a.fields.recurrence), a.fields.startOn]).toEqual(['Standup notes', { freq: 'week', interval: 1, byWeekday: [1, 2, 3, 4, 5] }, '2026-09-24']);
    const b = q('Water plants every! 3 days');
    expect([b.title, b.fields.recurrence, b.fields.recurFromCompletion]).toEqual(['Water plants', 'FREQ=DAILY;INTERVAL=3', true]);
  });
  it('monthly + deadline: no When', () => {
    const r = q('Pay rent every month deadline oct 1 p1');
    expect([r.title, r.fields.recurrence, r.fields.dueOn, r.fields.startOn, r.fields.priority]).toEqual(['Pay rent', 'FREQ=MONTHLY', '2026-10-01', undefined, 'urgent']);
  });
  it('a list of weekdays starts on the first of them', () => {
    const r = q('Gym every mon, wed and fri');
    expect([r.title, r.fields.recurrence, r.fields.startOn]).toEqual(['Gym', 'FREQ=WEEKLY;BYDAY=MO,WE,FR', '2026-09-25']);
  });
  it('an ignored token stays in the title; the next date is taken instead', () => {
    expect(q('Read tomorrow tomorrow', ['tomorrow'])).toMatchObject({ title: 'Read tomorrow tomorrow', fields: {} });
    const r = q('Book the Oct 9 venue on friday', ['Oct 9']);
    expect([r.title, r.fields.startOn]).toEqual(['Book the Oct 9 venue', '2026-09-25']);
  });
});

describe('quick add (L5a-2 syntax and chips)', () => {
  it('the e2e line of plan §3: each piece is a token at its exact position', () => {
    const input = 'Call Ilya thu at 3pm by fri @maria +sales p1';
    const r = q(input);
    expect(r.title).toBe('Call Ilya');
    expect(r.fields).toEqual({ startOn: '2026-10-01', startTime: '15:00', dueOn: '2026-09-25', assigneeId: 'maria', labelIds: ['l-sales'], priority: 'urgent' });
    expect(r.tokens.map((t) => [t.kind, t.text])).toEqual([
      ['when', 'thu'],
      ['time', 'at 3pm'],
      ['deadline', 'by fri'],
      ['assignee', '@maria'],
      ['label', '+sales'],
      ['priority', 'p1'],
    ]);
    for (const t of r.tokens) expect(input.slice(t.start, t.end)).toBe(t.text);
  });
  it('priorities p1–p4 and !1–!4 → urgent … low (D9); estimate and cycle', () => {
    expect(['p1', 'p2', 'p3', 'p4', '!1', '!4'].map((p) => q(`Task ${p}`).fields.priority)).toEqual(['urgent', 'high', 'medium', 'low', 'urgent', 'low']);
    const r = q('Refactor auth 3pt ~next');
    expect([r.title, r.fields.estimate, r.fields.cycle]).toEqual(['Refactor auth', 3, 'next']);
    expect(q('Refactor auth 4pt').fields.estimate).toBeUndefined(); // not on the scale
  });
  it('#word: a project by key or name, else a label; unknown labels are new; unknown @name stays text', () => {
    expect(q('Plan #ONB').fields.projectId).toBe('p-onb');
    const r = q('Plan #ops +Sales @nobody');
    expect([r.title, r.fields.projectId, r.fields.labelIds, r.fields.newLabels, r.fields.assigneeId]).toEqual(['Plan @nobody', undefined, ['l-sales'], ['ops'], undefined]);
  });
  it('dates: ISO, month-day, day-month, M/D, in N days, next week; a past month-day means next year', () => {
    expect(findDate('on 2026-12-01', ctx.today)?.day).toBe('2026-12-01');
    expect(findDate('Oct 9', ctx.today)?.day).toBe('2026-10-09');
    expect(findDate('9 October', ctx.today)?.day).toBe('2026-10-09');
    expect(findDate('10/9', ctx.today)?.day).toBe('2026-10-09');
    expect(findDate('in 3 days', ctx.today)?.day).toBe('2026-09-27');
    expect(findDate('next week', ctx.today)?.day).toBe('2026-10-01');
    expect(findDate('next mon', ctx.today)?.day).toBe('2026-10-05');
    expect(findDate('Jan 5', ctx.today)?.day).toBe('2027-01-05');
    expect(findDate('Feb 30', ctx.today)).toBeNull();
  });
  it('by / due / deadline: only a date right after the keyword', () => {
    expect(q('Ship by the end').fields.dueOn).toBeUndefined();
    expect(q('Ship due oct 9').fields).toEqual({ dueOn: '2026-10-09' });
  });
  it('several lines → one task per line', () => {
    expect(splitLines('- Buy milk\n2. Call mom\n\n[ ] Pay rent\n')).toEqual(['Buy milk', 'Call mom', 'Pay rent']);
  });
});
