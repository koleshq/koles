/**
 * T1 on the client (no browser): the addresses of the tabs (`t/KEY/discussion`, `cycle/<id>/discussion`), the module's
 * section of the inbox (`inboxSections`: reminders, “Unblocked”, the digest land in “Tasks”), and the optimistic
 * link / unlink of a message (the source message is never listed twice).
 */
import { describe, expect, it } from 'vitest';
import { collectSlots, inboxLayout, type ClientEntity, type InboxEntity, type PredictContext } from '@koles/client';
import tasksClient from '../src/client.tsx';
import { route } from '../src/client/app.tsx';
import { predictors } from '../src/client/predictors.ts';
import { discussionAddress, openEntity } from '../src/client/palette.ts';
import { lastEntities } from '../src/client/model.ts';
import { INBOX_KINDS, TASK, type TaskData } from '../src/shared.ts';

describe('routes of the tabs', () => {
  it('t/KEY/discussion and cycle/<id>/discussion open the Discussion tab; the plain address the Overview', () => {
    expect(route(['t', 'WEB-3'])).toEqual({ kind: 'task', key: 'WEB-3' });
    expect(route(['t', 'WEB-3', 'discussion'])).toEqual({ kind: 'task', key: 'WEB-3', tab: 'discussion' });
    expect(route(['t', 'WEB-3', 'nonsense'])).toEqual({ kind: 'task', key: 'WEB-3' });
    expect(route(['cycle', 'c-1'])).toEqual({ kind: 'cycle', id: 'c-1' });
    expect(route(['cycle', 'c-1', 'discussion'])).toEqual({ kind: 'cycle', id: 'c-1', tab: 'discussion' });
  });
});

const item = (id: string, kind: string, section: string): InboxEntity =>
  ({
    id,
    type: 'core.inbox_item',
    module: 'core',
    title: kind,
    state: 'open',
    version: 1,
    data: { recipientId: 'me', kind, group: 'tasks', section, subjectId: 's', subjectType: TASK, openId: 's', context: 'A task', actorId: null, title: kind, preview: null, state: 'open', laterUntil: null, count: 1, createdAt: `2026-09-29T0${id}:00:00Z`, updatedAt: `2026-09-29T0${id}:00:00Z`, stateAt: `2026-09-29T0${id}:00:00Z` },
  }) as unknown as InboxEntity;

describe('the section Tasks of the inbox (D28)', () => {
  it('declares one section gathering its kinds; the items land in it, whatever section they name', () => {
    const slots = collectSlots([tasksClient]);
    expect(slots.inboxSections).toEqual([
      { module: 'tasks', section: { id: 'tasks', title: 'Tasks', kinds: [INBOX_KINDS.reminder, INBOX_KINDS.unblocked, INBOX_KINDS.digest] } },
    ]);
    const layout = inboxLayout([item('1', INBOX_KINDS.reminder, 'tasks'), item('2', INBOX_KINDS.unblocked, 'tasks'), item('3', INBOX_KINDS.digest, 'old')], slots.inboxSections, { tasks: 'Tasks' });
    expect(layout.groups.map((g) => [g.group, g.sections.map((s) => [s.id, s.title, s.items.length])])).toEqual([['tasks', [['tasks', 'Tasks', 3]]]]);
  });
});

const ctx = (e: ClientEntity): PredictContext => ({ actorId: 'me', now: '2026-09-29T10:00:00.000Z', get: (id: string) => (id === e.id ? e : undefined) });
const task = (over: Partial<TaskData> = {}): ClientEntity => ({ id: 't1', type: TASK, module: 'tasks', title: 'T', state: 'open', version: 3, data: { title: 'T', category: 'todo', sourceMessageId: 'src', linked: [], ...over } });


describe('predictions of link / unlink', () => {
  it('a new message shows at once; the source or a linked one — no change; unlink drops it', () => {
    const e = task();
    const [p] = predictors['tasks.task.linkMessage']!({ taskId: 't1', messageId: 'm1' }, ctx(e)) as Array<{ op: 'upsert'; entity: ClientEntity }>;
    expect((p!.entity.data as unknown as TaskData).linked).toEqual([{ messageId: 'm1', addedBy: 'me', at: '2026-09-29T10:00:00.000Z' }]);
    expect(predictors['tasks.task.linkMessage']!({ taskId: 't1', messageId: 'src' }, ctx(e))).toEqual([]);
    expect(predictors['tasks.task.linkMessage']!({ taskId: 't1', messageId: 'm1' }, ctx(p!.entity))).toEqual([]);
    const [u] = predictors['tasks.task.unlinkMessage']!({ taskId: 't1', messageId: 'm1' }, ctx(p!.entity)) as Array<{ op: 'upsert'; entity: ClientEntity }>;
    expect((u!.entity.data as unknown as TaskData).linked).toEqual([]);
  });
});

const e = (id: string, type: string, data: Record<string, unknown>): ClientEntity => ({ id, type, module: type.startsWith('core.') ? 'core' : 'tasks', title: id, state: 'open', version: 1, data });

describe('openEntity of a discussion (T1, D31): a task’s → its Discussion tab, a cycle’s → its Retro & discussion', () => {
  const list = [e('t1', TASK, { key: 'WEB-7' }), e('c1', 'tasks.cycle', {}), e('d1', 'core.discussion', { subjectId: 't1', subjectType: TASK }), e('d2', 'core.discussion', { subjectId: 'c1', subjectType: 'tasks.cycle' }), e('d3', 'core.discussion', { subjectId: null })];
  const all = (type: string) => list.filter((x) => x.type === type);

  it('maps a bound discussion to its object’s tab; anything else is not a discussion of ours', () => {
    expect(discussionAddress(list[2], all)).toBe('t/WEB-7/discussion');
    expect(discussionAddress(list[3], all)).toBe('cycle/c1/discussion');
    expect(discussionAddress(list[4], all)).toBeNull();
    expect(discussionAddress(list[0], all)).toBeNull();
    expect(discussionAddress(undefined, all)).toBeNull();
    // the task not loaded yet: by its id (the task page resolves the key)
    expect(discussionAddress(e('d9', 'core.discussion', { subjectId: 'tx', subjectType: TASK }), all)).toBe('t/tx/discussion');
  });

  it('openEntity navigates there; the module declares the types whose discussion it shows', () => {
    lastEntities.set(() => all);
    const went: string[] = [];
    openEntity('d1', { navigate: (s) => void went.push(s) });
    openEntity('d2', { navigate: (s) => void went.push(s) });
    openEntity('t1', { navigate: (s) => void went.push(s) });
    expect(went).toEqual(['t/WEB-7/discussion', 'cycle/c1/discussion', 't/WEB-7']);
    lastEntities.set(() => null);
    expect(tasksClient.slots?.discussionViews).toEqual([TASK, 'tasks.cycle']);
  });
});
