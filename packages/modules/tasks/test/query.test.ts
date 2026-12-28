/**
 * Scopes, filters, sorting and grouping without a database (plan §2–3 L5a-2, grill V1–V6): the functions a view and a
 * saved view run over task snapshots. "Today" — Thu 24 Sep 2026.
 */
import { describe, expect, it } from 'vitest';
import { blockedIds, groupTasks, inScope, matchesQuery, queryIsEmpty, sortTasks, type QTask, type QueryCtx } from '../src/domain/query.ts';
import { taskQuery } from '../src/shared.ts';

const ME = 'me';
let n = 0;
const T = (t: Partial<QTask>): QTask => ({
  id: `t${++n}`,
  key: `GEN-${n}`,
  title: `Task ${n}`,
  description: '',
  projectId: 'gen',
  parentId: null,
  statusId: 's-todo',
  category: 'todo',
  priority: null,
  assigneeId: null,
  createdBy: ME,
  labelIds: [],
  deps: [],
  startOn: null,
  startTime: null,
  dueOn: null,
  rank: `a${n}`,
  createdAt: `2026-09-${String(n).padStart(2, '0')}T10:00:00.000Z`,
  type: null,
  estimate: null,
  cycleId: null,
  ...t,
});

const statuses = [
  { id: 's-todo', name: 'To do', category: 'todo' as const },
  { id: 's-review', name: 'In review', category: 'doing' as const },
  { id: 's-done', name: 'Done', category: 'done' as const },
];
const ctx: QueryCtx = {
  today: '2026-09-24',
  me: ME,
  projects: new Map([
    ['gen', { name: 'General', statuses }],
    ['dev', { name: 'Dev', development: true, statuses }],
  ]),
  labels: new Map([['l-ui', { name: 'ui' }]]),
  personName: (id) => ({ me: 'Alex', maria: 'Maria' })[id] ?? id,
};

describe('scopes (prototype model.ts inScope)', () => {
  const mineToday = T({ assigneeId: ME, startOn: '2026-09-24' });
  const overdueDeadline = T({ assigneeId: ME, dueOn: '2026-09-20' });
  const future = T({ assigneeId: ME, startOn: '2026-10-10' });
  const privateMine = T({ projectId: null, createdBy: ME });
  const done = T({ assigneeId: ME, startOn: '2026-09-24', category: 'done', statusId: 's-done' });
  const others = T({ assigneeId: 'maria', startOn: '2026-09-24' });
  it('today: mine, open, When or Deadline ≤ today; upcoming: mine, open, dated; mine; a project', () => {
    const all = [mineToday, overdueDeadline, future, privateMine, done, others];
    expect(all.filter((t) => inScope(t, 'today', ctx)).map((t) => t.id)).toEqual([mineToday.id, overdueDeadline.id]);
    expect(all.filter((t) => inScope(t, 'upcoming', ctx)).map((t) => t.id)).toEqual([mineToday.id, overdueDeadline.id, future.id]);
    expect(all.filter((t) => inScope(t, 'mine', ctx)).map((t) => t.id)).toEqual([mineToday.id, overdueDeadline.id, future.id, privateMine.id, done.id]);
    expect(all.filter((t) => inScope(t, 'gen', ctx))).toHaveLength(5);
  });
});

describe('filters (FilterBar)', () => {
  const a = T({ title: 'Fix login', priority: 'urgent', assigneeId: ME, labelIds: ['l-ui'], dueOn: '2026-09-23' });
  const b = T({ title: 'Write docs', priority: null, assigneeId: null, startOn: '2026-09-28' });
  const c = T({ title: 'Deploy', category: 'doing', statusId: 's-review', deps: [{ type: 'blocks', taskId: 'x' }] });
  const blocker = T({ id: 'blocker', deps: [{ type: 'blocks', taskId: b.id }] });
  const dev = T({ projectId: 'dev', type: 'bug', estimate: 3, cycleId: 'c1' });
  const list = [a, b, c, blocker, dev];
  const f = (q: Parameters<typeof matchesQuery>[1]) => list.filter((t) => matchesQuery(t, q, { ...ctx, blocked: blockedIds(list) })).map((t) => t.id);
  it('status category, assignee (me / none), priority (none), label, project', () => {
    expect(f({ cats: ['doing'] })).toEqual([c.id]);
    expect(f({ assignees: ['me'] })).toEqual([a.id]);
    expect(f({ assignees: ['none'] })).toEqual([b.id, c.id, blocker.id, dev.id]);
    expect(f({ priorities: ['urgent'] })).toEqual([a.id]);
    expect(f({ labels: ['l-ui'] })).toEqual([a.id]);
    expect(f({ projects: ['dev'] })).toEqual([dev.id]);
  });
  it('When / Deadline: overdue, today, week, set, none; blocked; text over key, title and label names', () => {
    expect(f({ deadline: 'overdue' })).toEqual([a.id]);
    expect(f({ when: 'week' })).toEqual([b.id]);
    expect(f({ when: 'none', deadline: 'none' })).toEqual([c.id, blocker.id, dev.id]);
    expect(f({ blocked: true })).toEqual([b.id]);
    expect(f({ text: 'UI' })).toEqual([a.id]);
    expect(f({ text: a.key.toLowerCase() })).toEqual([a.id]);
  });
  it('development fields only match development tasks', () => {
    expect(f({ types: ['bug'] })).toEqual([dev.id]);
    expect(f({ types: ['task'] })).toEqual([]);
    expect(f({ estimate: 'set' })).toEqual([dev.id]);
    expect(f({ cycles: ['c1'] })).toEqual([dev.id]);
    expect(f({ cycles: ['none'] })).toEqual([]);
  });
  it('an empty query matches all; the zod schema of a saved view accepts the FilterBar fields', () => {
    expect(queryIsEmpty({})).toBe(true);
    expect(queryIsEmpty({ text: '  ' })).toBe(true);
    expect(queryIsEmpty({ blocked: true })).toBe(false);
    expect(f({})).toHaveLength(list.length);
    expect(taskQuery.parse({ cats: ['todo'], assignees: ['me', 'none'], priorities: ['none'], when: 'week', cycles: ['current'] })).toBeTruthy();
    expect(taskQuery.safeParse({ when: 'someday' }).success).toBe(false);
  });
});

describe('sorting and grouping', () => {
  const x = T({ title: 'b', priority: 'low', dueOn: '2026-10-01', rank: 'a2', assigneeId: 'maria' });
  const y = T({ title: 'a', priority: 'urgent', dueOn: null, rank: 'a1', assigneeId: ME, statusId: 's-review', category: 'doing' });
  const z = T({ title: 'c', priority: null, dueOn: '2026-09-20', rank: 'a3', labelIds: ['l-ui'], statusId: 's-done', category: 'done' });
  it('manual (rank), priority, deadline, title, created', () => {
    expect(sortTasks([x, y, z]).map((t) => t.title)).toEqual(['a', 'b', 'c']);
    expect(sortTasks([x, y, z], 'priority').map((t) => t.title)).toEqual(['a', 'b', 'c']);
    expect(sortTasks([x, y, z], 'deadline').map((t) => t.title)).toEqual(['c', 'b', 'a']);
    expect(sortTasks([z, x, y], 'title').map((t) => t.title)).toEqual(['a', 'b', 'c']);
    expect(sortTasks([x, y, z], 'created').map((t) => t.title)).toEqual(['c', 'a', 'b']);
  });
  const g = (by: Parameters<typeof groupTasks>[1]) => groupTasks([x, y, z], by, ctx).map((gr) => [gr.label, gr.tasks.map((t) => t.title)]);
  it('group by status (one workflow → its statuses in order), priority, deadline buckets, label, assignee', () => {
    expect(g('status')).toEqual([
      ['To do', ['b']],
      ['In review', ['a']],
      ['Done', ['c']],
    ]);
    expect(g('priority')).toEqual([
      ['Urgent', ['a']],
      ['Low', ['b']],
      ['No priority', ['c']],
    ]);
    expect(g('deadline')).toEqual([
      ['Overdue', ['c']],
      ['Later', ['b']],
      ['No date', ['a']],
    ]);
    expect(g('label')).toEqual([
      ['ui', ['c']],
      ['No label', ['b', 'a']],
    ]);
    expect(g('assignee')).toEqual([
      ['Alex', ['a']],
      ['Maria', ['b']],
      ['No assignee', ['c']],
    ]);
    expect(g('none')).toEqual([['', ['b', 'a', 'c']]]);
  });
  it('status across projects groups by category', () => {
    const other = T({ projectId: 'dev', statusId: 's-review', category: 'doing' });
    expect(groupTasks([x, other, z], 'status', ctx).map((gr) => gr.label)).toEqual(['To do', 'In progress', 'Done']);
  });
});
