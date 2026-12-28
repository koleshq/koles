/**
 * Tasks on a phone (MB2, grill P2; prototype `mobile/MobileTasks.tsx`, `tasks/actions.ts#reschedule`): where a swipe
 * to the right moves a task — Tomorrow, Next week (the next Monday), Someday, a typed day — and which date that changes
 * (its When; its Deadline when that is all it has; Someday keeps a deadline), the toast, and what a project reads as a list.
 */
import { describe, expect, it } from 'vitest';
import { isMobileSegment, moveLabel, moveOptions, movePatch, movesDeadline, nextMonday, projectListTasks } from '../src/domain/mobile.ts';

const TODAY = '2026-09-30'; // a Wednesday
const t = (over: Partial<{ startOn: string | null; startTime: string | null; dueOn: string | null }> = {}) => ({ startOn: null, startTime: null, dueOn: null, ...over });

describe('moving a task', () => {
  it('next week is the next Monday — a week on from a Monday', () => {
    expect(nextMonday('2026-09-30')).toBe('2026-10-05');
    expect(nextMonday('2026-10-04')).toBe('2026-10-05'); // Sunday
    expect(nextMonday('2026-10-05')).toBe('2026-10-12'); // Monday
    expect(nextMonday('2026-12-31')).toBe('2027-01-04'); // across the year
  });

  it('moves the When — and keeps its time; a typed time wins', () => {
    expect(movePatch(t({ startOn: TODAY, startTime: '15:00' }), '2026-10-01')).toEqual({ startOn: '2026-10-01', startTime: '15:00' });
    expect(movePatch(t({ startOn: TODAY, startTime: '15:00' }), '2026-10-01', '09:30')).toEqual({ startOn: '2026-10-01', startTime: '09:30' });
    expect(movePatch(t({ startOn: TODAY, dueOn: '2026-10-09' }), '2026-10-01')).toEqual({ startOn: '2026-10-01', startTime: null });
  });

  it('a task planned only by its deadline moves by its deadline; one without dates gets a When', () => {
    expect(movesDeadline(t({ dueOn: TODAY }))).toBe(true);
    expect(movePatch(t({ dueOn: TODAY }), '2026-10-05')).toEqual({ dueOn: '2026-10-05' });
    expect(movePatch(t(), '2026-10-01')).toEqual({ startOn: '2026-10-01', startTime: null });
  });

  it('Someday clears the When and keeps the deadline; nothing to change → null', () => {
    expect(movePatch(t({ startOn: TODAY, startTime: '10:00', dueOn: '2026-10-09' }), null)).toEqual({ startOn: null, startTime: null });
    expect(movePatch(t({ dueOn: TODAY }), null)).toBeNull();
    expect(movePatch(t(), null)).toBeNull();
    expect(movePatch(t({ startOn: '2026-10-01' }), '2026-10-01')).toBeNull();
  });

  it('the sheet: Tomorrow (its weekday), Next week (Monday), Someday — a choice that changes nothing is off, and says why', () => {
    const o = moveOptions(t({ startOn: TODAY }), TODAY);
    expect(o.map((x) => [x.choice, x.day, x.hint, x.disabled])).toEqual([
      ['tomorrow', '2026-10-01', 'Thu', false],
      ['nextWeek', '2026-10-05', 'Mon, Oct 5', false],
      ['someday', null, 'no date', false],
    ]);
    const deadlineOnly = moveOptions(t({ dueOn: TODAY }), TODAY);
    expect(deadlineOnly[2]).toMatchObject({ disabled: true, why: 'keeps its deadline' });
    expect(moveOptions(t(), TODAY)[2]).toMatchObject({ disabled: true, why: 'already no date' });
    expect(moveOptions(t({ startOn: '2026-10-01' }), TODAY)[0]).toMatchObject({ disabled: true, why: 'already there' });
  });

  it('the toast names what moved', () => {
    expect(moveLabel({ ...t({ startOn: TODAY }), key: 'WEB-3', title: 'x' }, '2026-10-01', TODAY)).toBe('WEB-3 → Tomorrow');
    expect(moveLabel({ ...t({ dueOn: TODAY }), key: 'WEB-3', title: 'x' }, '2026-10-09', TODAY)).toBe('WEB-3 → Deadline Oct 9');
    expect(moveLabel({ ...t({ startOn: TODAY }), key: '', title: 'Call mom' }, null, TODAY)).toBe('“Call mom” → Someday');
  });

  it('segments of the Tasks tab', () => {
    expect(['today', 'upcoming', 'mine', 'projects'].every(isMobileSegment)).toBe(true);
    expect(isMobileSegment('trash')).toBe(false);
    expect(isMobileSegment(undefined)).toBe(false);
  });
});

const task = (id: string, over: Record<string, unknown> = {}) => ({ id, projectId: 'p', parentId: null, category: 'todo' as const, completedAt: null, cycleId: null, type: null, ...over });
const dayOf = (iso: string) => iso.slice(0, 10);

describe('a project on a phone', () => {
  const tasks = [
    task('open'),
    task('doing', { category: 'doing' }),
    task('sub', { parentId: 'open' }),
    task('cancelled', { category: 'cancelled' }),
    task('done-recent', { category: 'done', completedAt: '2026-09-25T10:00:00Z' }),
    task('done-old', { category: 'done', completedAt: '2026-09-01T10:00:00Z' }),
    task('elsewhere', { projectId: 'q' }),
    task('in-cycle', { cycleId: 'c1' }),
    task('sub-in-cycle', { cycleId: 'c1', parentId: 'in-cycle' }),
    task('epic', { cycleId: 'c1', type: 'epic' }),
  ];

  it('top-level, not cancelled, done ones for two weeks', () => {
    expect(projectListTasks(tasks, 'p', TODAY, dayOf).map((x) => x.id)).toEqual(['open', 'doing', 'done-recent', 'in-cycle', 'epic']);
  });

  it('a development project with a cycle in focus: that cycle’s work, subtasks included, no epics', () => {
    expect(projectListTasks(tasks, 'p', TODAY, dayOf, 'c1').map((x) => x.id)).toEqual(['in-cycle', 'sub-in-cycle']);
  });
});
