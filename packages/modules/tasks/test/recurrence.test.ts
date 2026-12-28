/**
 * Recurrence without a database (plan §2 L5a-2, grill R1–R4): the RRULE subset, the human description, the next
 * occurrence (on schedule or from completion, never replaying missed ones), calendar ghosts and the first fitting day.
 * Cases ported from the prototype's scripts/test-tasks-logic.ts; "today" is its demo clock — Thu 24 Sep 2026.
 */
import { describe as group, expect, it } from 'vitest';
import { addUnits, describeRecurrence, firstFit, ghostDates, nextOccurrence, nextScheduled, parseRRule, toRRule, type RecurringTask } from '../src/domain/recurrence.ts';

const TODAY = '2026-09-24';
const task = (t: Partial<RecurringTask>): RecurringTask => ({ startOn: null, dueOn: null, recurrence: null, recurFromCompletion: false, occurrence: null, ...t });

group('RRULE subset', () => {
  it('parses FREQ, INTERVAL, BYDAY, BYMONTHDAY, UNTIL, COUNT and writes them back', () => {
    expect(parseRRule('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,MO')).toEqual({ freq: 'week', interval: 2, byWeekday: [1, 5] });
    expect(parseRRule('FREQ=MONTHLY;BYMONTHDAY=31;UNTIL=20271231;COUNT=5')).toEqual({ freq: 'month', interval: 1, byMonthDay: 31, until: '2027-12-31', count: 5 });
    expect(parseRRule('FREQ=DAILY;INTERVAL=3', true)).toEqual({ freq: 'day', interval: 3, fromCompletion: true });
    expect(parseRRule('FREQ=YEARLY;UNTIL=20300101T000000Z')?.until).toBe('2030-01-01');
    for (const r of ['FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15;COUNT=3', 'FREQ=DAILY;UNTIL=20261231']) expect(toRRule(parseRRule(r)!)).toBe(r);
  });
  it('refuses what is outside the subset', () => {
    for (const bad of ['', 'FREQ=HOURLY', 'FREQ=WEEKLY;BYDAY=1MO', 'FREQ=DAILY;BYDAY=MO', 'FREQ=WEEKLY;BYMONTHDAY=3', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;UNTIL=20260231', 'FREQ=DAILY;BYSETPOS=1', 'FREQ=DAILY;FREQ=WEEKLY']) {
      expect(parseRRule(bad)).toBeNull();
    }
  });
  it('describes in English', () => {
    expect(describeRecurrence({ freq: 'week', interval: 2, byWeekday: [1, 5] })).toBe('Every other week on Mon, Fri');
    expect(describeRecurrence(parseRRule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')!)).toBe('Every weekday');
    expect(describeRecurrence({ freq: 'day', interval: 3, fromCompletion: true })).toBe('Every 3 days after completion');
    expect(describeRecurrence({ freq: 'month', interval: 1, byMonthDay: 1, until: '2026-12-31' })).toBe('Every month on the 1st until Dec 31');
    expect(describeRecurrence({ freq: 'year', interval: 1, count: 5 })).toBe('Every year · 5 times');
  });
});

group('the next occurrence', () => {
  it('weekly on Monday: completed late, the missed Monday is not replayed', () => {
    expect(nextOccurrence(task({ startOn: '2026-09-21', recurrence: 'FREQ=WEEKLY;BYDAY=MO' }), TODAY)?.startOn).toBe('2026-09-28');
    // a month behind: still the first Monday after today
    expect(nextOccurrence(task({ startOn: '2026-08-24', recurrence: 'FREQ=WEEKLY;BYDAY=MO' }), TODAY)?.startOn).toBe('2026-09-28');
    expect(nextOccurrence(task({ startOn: '2026-01-01', recurrence: 'FREQ=DAILY' }), TODAY)?.startOn).toBe('2026-09-25');
  });
  it('completed early: the next one is after the current one, not after today', () => {
    expect(nextOccurrence(task({ startOn: '2026-10-05', recurrence: 'FREQ=WEEKLY' }), TODAY)?.startOn).toBe('2026-10-12');
  });
  it('from completion: completion day + the interval', () => {
    expect(nextOccurrence(task({ startOn: '2026-09-20', recurrence: 'FREQ=DAILY;INTERVAL=3', recurFromCompletion: true }), TODAY)?.startOn).toBe('2026-09-27');
  });
  it('monthly on the 31st clamps to the month', () => {
    const r = parseRRule('FREQ=MONTHLY;BYMONTHDAY=31')!;
    expect(nextScheduled(r, '2026-09-30', '2026-09-30')).toBe('2026-10-31');
    expect(nextScheduled(r, '2026-10-31', '2026-10-31')).toBe('2026-11-30');
    expect(addUnits('2027-01-31', 'month', 1)).toBe('2027-02-28');
  });
  it('keeps the When → Deadline distance', () => {
    expect(nextOccurrence(task({ startOn: '2026-09-30', dueOn: '2026-10-01', recurrence: 'FREQ=MONTHLY;BYMONTHDAY=30' }), '2026-09-30')).toEqual({ startOn: '2026-10-30', dueOn: '2026-10-31' });
    expect(nextOccurrence(task({ dueOn: '2026-09-24', recurrence: 'FREQ=WEEKLY' }), TODAY)).toEqual({ startOn: null, dueOn: '2026-10-01' });
  });
  it('COUNT and UNTIL end the series', () => {
    expect(nextOccurrence(task({ startOn: TODAY, occurrence: 3, recurrence: 'FREQ=DAILY;COUNT=3' }), TODAY)).toBeNull();
    expect(nextOccurrence(task({ startOn: TODAY, occurrence: 2, recurrence: 'FREQ=DAILY;COUNT=3' }), TODAY)?.startOn).toBe('2026-09-25');
    expect(nextOccurrence(task({ startOn: TODAY, recurrence: 'FREQ=WEEKLY;UNTIL=20260930' }), TODAY)).toBeNull();
    expect(nextOccurrence(task({ startOn: TODAY }), TODAY)).toBeNull();
  });
  it('every other week on Mon, Fri keeps its fortnight', () => {
    const r = parseRRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR')!;
    expect(nextScheduled(r, '2026-09-21', '2026-09-21')).toBe('2026-09-25');
    expect(nextScheduled(r, '2026-09-21', '2026-09-25')).toBe('2026-10-05');
  });
});

group('ghosts and the first fitting day', () => {
  it('weekly ghosts in a window; none from completion', () => {
    expect(ghostDates(task({ startOn: '2026-09-28', recurrence: 'FREQ=WEEKLY;BYDAY=MO' }), '2026-09-01', '2026-10-31')).toEqual(['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']);
    expect(ghostDates(task({ startOn: '2026-09-28', recurrence: 'FREQ=DAILY;COUNT=3', occurrence: 1 }), '2026-09-01', '2026-10-31')).toEqual(['2026-09-29', '2026-09-30']);
    expect(ghostDates(task({ startOn: '2026-09-28', recurrence: 'FREQ=DAILY', recurFromCompletion: true }), '2026-09-01', '2026-10-31')).toEqual([]);
  });
  it('firstFit: today, or the first listed weekday / month day from today', () => {
    expect(firstFit(parseRRule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')!, TODAY)).toBe(TODAY);
    expect(firstFit(parseRRule('FREQ=WEEKLY;BYDAY=MO,WE,FR')!, TODAY)).toBe('2026-09-25');
    expect(firstFit(parseRRule('FREQ=MONTHLY;BYMONTHDAY=1')!, TODAY)).toBe('2026-10-01');
    expect(firstFit(parseRRule('FREQ=DAILY')!, TODAY)).toBe(TODAY);
  });
});
