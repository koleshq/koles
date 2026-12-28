/**
 * The local half of AI in tasks without a database (plan §4, L5b-2): split, break down, plan my day — ported from the
 * prototype's tasks/ai.ts. "Today" is Mon 28 Sep 2026.
 */
import { describe, expect, it } from 'vitest';
import { localBreakdown, localSplit, looksLikeSeveral, planDay, suggestionStep, type PlanTask } from '../src/domain/ai-local.ts';

const today = '2026-09-28';
const people = [
  { id: 'maria', name: 'Maria Lopez' },
  { id: 'priya', name: 'Priya Shah', handle: 'priya' },
];

describe('localSplit', () => {
  it('lines as they are, bullets stripped', () => {
    expect(localSplit('- Buy milk\n* Call the landlord\n1. Renew the passport', { today, people }).map((x) => x.title)).toEqual(['Buy milk', 'Call the landlord', 'Renew the passport']);
  });
  it('prose by sentence: fillers, people and deadlines', () => {
    const r = localSplit('Thanks for the call. We need to send the contract by fri. Maria will book the room. Please check the budget.', { today, people });
    expect(r).toEqual([
      { title: 'Send the contract', dueOn: '2026-10-02' },
      { title: 'Book the room', assigneeId: 'maria' },
      { title: 'Check the budget' },
    ]);
  });
  it('@handle anywhere, at most 20 items', () => {
    expect(localSplit('Draft the brief @priya', { today, people })).toEqual([{ title: 'Draft the brief', assigneeId: 'priya' }]);
    expect(localSplit(Array.from({ length: 30 }, (_, i) => `Item number ${i}`).join('\n'), { today, people })).toHaveLength(20);
  });
  it('offers the split only for long text of several sentences', () => {
    expect(looksLikeSeveral('Call Ilya thu at 3pm by fri @maria +sales p1')).toBe(false);
    expect(looksLikeSeveral('After the retro we agreed on a few things. Maria sends the notes to everyone. Alex books the room for the next one.')).toBe(true);
  });
});

describe('localBreakdown', () => {
  it('checklist and bullet lines of the description', () => {
    expect(localBreakdown({ description: 'Steps:\n- [ ] Write the copy\n- [x] Pick the photos\n- Publish' })).toEqual(['Write the copy', 'Pick the photos', 'Publish']);
  });
  it('an enumeration after a colon; existing subtasks are left out', () => {
    expect(localBreakdown({ description: 'Prepare the launch: press kit, landing page and the newsletter.' }, ['Landing page'])).toEqual(['Press kit', 'The newsletter']);
  });
  it('nothing written → [] (the model is asked instead)', () => {
    expect(localBreakdown({ description: 'Go live before the conference.' })).toEqual([]);
    expect(localBreakdown({ description: '- only one step' })).toEqual([]);
  });
});

const t = (id: string, o: Partial<PlanTask> = {}): PlanTask => ({ id, key: id.toUpperCase(), title: id, priority: null, startOn: null, dueOn: null, projectId: null, blockedBy: [], ...o });

describe('planDay', () => {
  it('a deadline tomorrow not planned → today; blocked → tomorrow; slipped > 3 days → drop or +7', () => {
    const plan = planDay(
      [
        t('due', { dueOn: '2026-09-29' }),
        t('blocked', { startOn: today, blockedBy: ['WEB-5'] }),
        t('stale', { startOn: '2026-09-20' }),
        t('late', { startOn: '2026-09-21', dueOn: '2026-10-20' }),
        t('fine', { startOn: today }),
      ],
      { today },
    );
    expect(plan.suggestions.map((s) => [s.taskId, s.action, s.to ?? null])).toEqual([
      ['due', 'today', null],
      ['blocked', 'move', '2026-09-29'],
      ['stale', 'drop', null],
      ['late', 'move', '2026-10-05'],
    ]);
    expect(plan.summary).toBe('4 for today (2 carried over) · 1 deadline this week.');
  });
  it('more than six things today: the least important is delegated (low / none) or moved; at most five suggestions', () => {
    const list = Array.from({ length: 9 }, (_, i) => t(`t${i}`, { startOn: today, projectId: 'web', priority: i === 0 ? 'urgent' : i < 3 ? 'low' : 'high' }));
    const plan = planDay(list, { today, leastLoaded: () => ({ id: 'maria', name: 'Maria Lopez' }) });
    expect(plan.suggestions).toHaveLength(3);
    expect(plan.suggestions.filter((s) => s.action === 'delegate').map((s) => s.taskId)).toEqual(['t1', 't2']);
    expect(plan.suggestions.find((s) => s.action === 'move')?.to).toBe('2026-09-29');
    expect(plan.suggestions[0]!.reason).toBe('9 things today — Maria has the lightest load');
  });
  it('nothing to change says so; a suggestion is one update of the model', () => {
    expect(planDay([t('a', { startOn: today })], { today }).summary).toBe('1 for today · 0 deadlines this week · looks doable as planned.');
    expect(suggestionStep({ taskId: 'x', action: 'drop', reason: '' }, today)).toEqual({ command: 'tasks.task.update', input: { id: 'x', category: 'cancelled' } });
    expect(suggestionStep({ taskId: 'x', action: 'delegate', to: 'maria', reason: '' }, today)).toEqual({ command: 'tasks.task.update', input: { id: 'x', assigneeId: 'maria' } });
    expect(suggestionStep({ taskId: 'x', action: 'today', reason: '' }, today)).toEqual({ command: 'tasks.task.update', input: { id: 'x', startOn: today } });
  });
});
