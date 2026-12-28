/**
 * K6 (ADR 0014 §3, ADR 0018 §5): an admin may make any field of a tasks type non-public, and the server then sends the
 * snapshot WITHOUT that key. Every screen of the module must still draw (a neutral state — an empty description, no date),
 * never throw. For each tasks type, every key of a real snapshot is removed in turn and the screens that show that type are
 * rendered with `react-dom/server` over a real `SyncStore`: today, upcoming, mine, trash, templates, a project's list /
 * board / calendar / Gantt, a development project's cycle board, a saved view, the task page, the cycle page, the phone's
 * Tasks tab, a task's card in a message. The read model (`buildTasksData`) and the snapshot table are checked directly too.
 */
import { randomUUID } from 'node:crypto';
import { createElement, type ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { hiddenKeys, type ClientEntity } from '@koles/client';
import { ME_ID, OTHER_ID, renderAt, replaced, storeOf, testMe, withoutEachKey } from '../../../core/client/test/render.ts';
import tasksClient from '../src/client.tsx';
import { TaskCard } from '../src/client/message-card.tsx';
import { PersonTasks, useTasksSidebar } from '../src/client/nav.tsx';
import { discussionAddress, openEntity, palette } from '../src/client/palette.ts';
import { predictors } from '../src/client/predictors.ts';
import { MobileTasksTab, mobileScreen } from '../src/client/mobile/tasks.tsx';
import { buildTasksData, flatten, type Task } from '../src/client/model.ts';
import { TASKS_DEFAULTS } from '../src/client/snapshot.ts';
import { plusDays } from '../src/domain/dates.ts';
import { BASELINE, CADENCE, CYCLE, LABEL, PROJECT, REMINDER, TASK, TEMPLATE, VIEW } from '../src/shared.ts';

vi.mock('react', async (orig) => (await import('../../../core/client/test/server-react.ts')).serverReact(await orig()));

const TODAY = new Date().toISOString().slice(0, 10);
const day = (n: number) => plusDays(TODAY, n);
const ids = { gen: randomUUID(), dev: randomUUID(), cad: randomUUID(), c0: randomUUID(), c1: randomUUID(), label: randomUUID(), t1: randomUUID(), t2: randomUUID(), t3: randomUUID(), d1: randomUUID(), d2: randomUUID(), rem: randomUUID(), tpl: randomUUID(), view: randomUUID(), base: randomUUID() };
const S = { todo: randomUUID(), doing: randomUUID(), done: randomUUID() };
const statuses = [
  { id: S.todo, name: 'To do', category: 'todo', wipLimit: null },
  { id: S.doing, name: 'In progress', category: 'doing', wipLimit: 3 },
  { id: S.done, name: 'Done', category: 'done', wipLimit: null },
];
const ent = (id: string, type: string, title: string, data: Record<string, unknown>): ClientEntity => ({ id, type, module: 'tasks', title, state: 'open', data, version: 1 });
const task = (id: string, key: string, over: Record<string, unknown>) =>
  ent(id, TASK, (over.title as string | undefined) ?? key, {
    title: key,
    key,
    aliases: [`OLD-${key}`],
    description: 'Before Friday:\n- [ ] passport\n- [x] charger\n\nAsk **Bob** about the tent.',
    projectId: ids.gen,
    parentId: null,
    statusId: S.todo,
    category: 'todo',
    priority: 'high',
    assigneeId: ME_ID,
    createdBy: ME_ID,
    watcherIds: [ME_ID, OTHER_ID],
    labelIds: [ids.label],
    deps: [],
    startOn: TODAY,
    startTime: '09:30',
    dueOn: day(2),
    recurrence: null,
    recurFromCompletion: false,
    repeatOf: null,
    occurrence: null,
    milestone: false,
    rank: 'm',
    completedAt: null,
    createdAt: `${day(-5)}T10:00:00.000Z`,
    source: 'ui',
    fromTemplate: null,
    sourceMessageId: null,
    linked: [{ messageId: randomUUID(), addedBy: ME_ID, at: `${day(-1)}T10:00:00.000Z` }],
    type: null,
    estimate: null,
    cycleId: null,
    cycleAt: null,
    rolloverCount: 0,
    ...over,
  });
const closedStats = { scope: 8, done: 5, added: 1, rolledIn: 1, rolledOut: 2, count: { scope: 3, done: 2, added: 1, rolledIn: 1, rolledOut: 1 }, people: { [ME_ID]: { scope: 5, done: 3, rolledOut: 2 } } };

const ALL: ClientEntity[] = [
  ent(ids.gen, PROJECT, 'General', { key: 'GEN', name: 'General', color: 210, isPrivate: false, memberIds: [], archived: false, development: false, cadenceId: null, statuses, createdBy: ME_ID, createdAt: `${day(-30)}T10:00:00.000Z` }),
  ent(ids.dev, PROJECT, 'Dev', { key: 'DEV', name: 'Dev', color: 120, isPrivate: true, memberIds: [ME_ID, OTHER_ID], archived: false, development: true, cadenceId: ids.cad, statuses, createdBy: ME_ID, createdAt: `${day(-20)}T10:00:00.000Z` }),
  ent(ids.cad, CADENCE, 'Rhythm', { weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 1, createdAt: `${day(-20)}T10:00:00.000Z` }),
  ent(ids.c0, CYCLE, 'Cycle 1', { cadenceId: ids.cad, number: 1, name: 'Kickoff', goal: 'Ship the basics', startOn: day(-17), endOn: day(-4), closeAt: `${day(-3)}T00:00:00.000Z`, closedAt: `${day(-3)}T00:00:00.000Z`, rolledOut: [{ id: ids.d1, points: 3 }], capacity: { [ME_ID]: 8 }, closedStats }),
  ent(ids.c1, CYCLE, 'Cycle 2', { cadenceId: ids.cad, number: 2, name: null, goal: 'Polish', startOn: day(-3), endOn: day(10), closeAt: `${day(11)}T00:00:00.000Z`, closedAt: null, rolledOut: null, capacity: null, closedStats: null }),
  ent(ids.label, LABEL, 'urgent-ish', { name: 'urgent-ish', color: 20 }),
  task(ids.t1, 'GEN-1', { title: 'Pack for the trip', deps: [{ type: 'blocks', taskId: ids.t2 }], recurrence: 'FREQ=WEEKLY;BYDAY=MO' }),
  task(ids.t2, 'GEN-2', { title: 'Buy a tent', parentId: ids.t1, rank: 'n', statusId: S.doing, category: 'doing', startOn: day(1), startTime: null, dueOn: day(-1), milestone: true }),
  task(ids.t3, 'GEN-3', { title: 'Book the hotel', statusId: S.done, category: 'done', completedAt: `${day(-1)}T12:00:00.000Z`, assigneeId: OTHER_ID }),
  task(ids.d1, 'DEV-1', { title: 'Login page', projectId: ids.dev, type: 'story', estimate: 3, cycleId: ids.c1, cycleAt: `${day(-3)}T00:00:00.000Z`, rolloverCount: 1, parentId: ids.d2 }),
  task(ids.d2, 'DEV-2', { title: 'Auth epic', projectId: ids.dev, type: 'epic', startOn: null, startTime: null, dueOn: null }),
  ent(ids.rem, REMINDER, 'Reminder', { taskId: ids.t1, personId: ME_ID, remindAt: `${day(1)}T09:00:00.000Z`, firedAt: null }),
  ent(ids.tpl, TEMPLATE, 'Trip', { name: 'Trip', title: 'Plan a trip', description: 'Where and when', priority: 'medium', labelIds: [ids.label], projectId: ids.gen, subtasks: [{ title: 'Tickets', description: '', priority: null }], ownerId: ME_ID, createdAt: `${day(-2)}T10:00:00.000Z` }),
  ent(ids.view, VIEW, 'My board', {
    name: 'My board',
    scope: 'all',
    layout: 'board',
    query: { cats: ['todo', 'doing'], labels: [ids.label] },
    groupBy: 'status',
    sortBy: 'priority',
    board: { lanes: ['assignee'], density: 'cards', color: 'priority' },
    cycleBoard: null,
    sharedProjectId: null,
    ownerId: ME_ID,
    createdAt: `${day(-2)}T10:00:00.000Z`,
  }),
  ent(ids.base, BASELINE, 'Kept plan', { scope: `project:${ids.gen}`, takenAt: `${day(-2)}T10:00:00.000Z`, takenBy: ME_ID, dates: { [ids.t1]: [day(-1), day(1)], [ids.t2]: [null, day(3)] } }),
];

const COMMANDS = ['tasks.task.create', 'tasks.task.update', 'tasks.task.complete', 'tasks.task.delete', 'tasks.project.create', 'tasks.project.update', 'tasks.baseline.take', 'tasks.view.update', 'tasks.cycle.update'];
const me = testMe(['tasks'], COMMANDS);

/** The module's screen at an address. */
const screens = ['today', 'upcoming', 'mine', 'trash', 'templates', 'p/GEN/list', 'p/GEN/board', 'p/GEN/calendar', 'p/GEN/gantt', 'p/DEV/list', 'p/DEV/board', 'p/DEV/cycle', `v/${ids.view}`, 't/GEN-1', 't/GEN-2', 't/DEV-1', 't/DEV-2', `cycle/${ids.c1}`, `cycle/${ids.c0}`];
const Mobile = MobileTasksTab as ComponentType;
/** The module's sidebar sections drawn as text (the shell draws them; the hook is what reads the snapshots). */
function Sidebar() {
  return createElement('pre', null, JSON.stringify(useTasksSidebar().map((sec) => ({ id: sec.id, title: sec.title, rows: sec.rows.length }))));
}

/** The palette's items, an entity opened by id, and every prediction that reads the current snapshot — pure. */
function paletteAndPredictions(all: ClientEntity[]) {
  const get = (type: string) => all.filter((e) => e.type === type);
  const items = palette({ query: 'trip', execute: () => {}, can: () => true, navigate: () => {}, openModule: () => {}, openEntity: () => {}, entities: get });
  for (const id of Object.values(ids)) openEntity(id, { navigate: () => {} });
  discussionAddress({ type: 'core.discussion', data: { subjectId: ids.t1, subjectType: TASK } }, get);
  const ctx = { get: (id: string) => all.find((e) => e.id === id), actorId: ME_ID, now: new Date().toISOString() };
  const inputs: Array<[string, Record<string, unknown>]> = [
    ['tasks.task.update', { id: ids.t1, title: 'x', projectId: ids.dev, category: 'doing' }],
    ['tasks.task.update', { id: ids.d1, statusId: S.done, type: 'epic' }],
    ['tasks.task.complete', { id: ids.t1, done: true }],
    ['tasks.task.follow', { id: ids.t1, on: false }],
    ['tasks.task.linkMessage', { taskId: ids.t1, messageId: randomUUID() }],
    ['tasks.task.unlinkMessage', { taskId: ids.t1, messageId: randomUUID() }],
    ['tasks.task.markDuplicate', { id: ids.t1, of: ids.t3 }],
    ['tasks.dependency.add', { from: ids.t1, to: ids.t3, type: 'blocks' }],
    ['tasks.task.create', { id: randomUUID(), title: 'Sub', parentId: ids.t1, statusId: S.todo }],
    ['tasks.template.apply', { id: ids.tpl, newId: randomUUID() }],
    ['tasks.project.setWorkflow', { id: ids.gen, statuses }],
    ['tasks.project.update', { id: ids.gen, color: 3 }],
    ['tasks.view.update', { id: ids.view, layout: 'list' }],
    ['tasks.cycle.update', { id: ids.c1, goal: 'More' }],
    ['tasks.baseline.take', { id: randomUUID(), scope: `project:${ids.gen}`, taskIds: [ids.t1, ids.t2] }],
  ];
  for (const [command, input] of inputs) predictors[command]!(input, ctx);
  return items;
}

function renderAll(entities: ClientEntity[], as = me) {
  const store = storeOf(entities);
  const out: string[] = [];
  for (const sub of screens) out.push(renderAt('tasks', createElement(tasksClient.View), sub, store, as));
  out.push(renderAt('tasks', createElement(Mobile), 'today', store, as));
  for (const segs of [['upcoming'], ['mine'], ['p', 'GEN'], ['p', 'DEV']]) {
    const Screen = mobileScreen(segs) as ComponentType | null;
    if (Screen) out.push(renderAt('tasks', createElement(Screen), segs.join('/'), store, as));
  }
  for (const id of [ids.t1, ids.d1]) out.push(renderAt('tasks', createElement(TaskCard, { id }), 'today', store, as));
  out.push(renderAt('tasks', createElement(PersonTasks, { accountId: ME_ID }), 'today', store, as));
  out.push(renderAt('tasks', createElement(Sidebar), 'today', store, as));
  return out;
}

/** What the screens say about AI, on a server with it or without. */
const mentions = (ai: boolean) => renderAll(ALL, { ...me, ai: { enabled: ai, transcripts: ai } }).join('\n').match(/\bAI\b|⌘J|✦/g) ?? [];

describe('tasks screens with every key of a snapshot withheld in turn (K6)', () => {
  it('the full snapshots render every screen (the baseline of this test)', () => {
    const html = renderAll(ALL);
    expect(html.join('\n')).not.toMatch(/Invalid Date|NaN|>undefined</);
    expect(paletteAndPredictions(ALL).some((i) => i.title === 'Go to General')).toBe(true);
    expect(html[screens.indexOf('t/GEN-1')]).toContain('passport');
    expect(html[screens.indexOf('today')]).toContain('Pack for the trip');
  });

  it('a server without AI: no screen mentions it (README: no key, no AI controls)', () => {
    expect(mentions(true)).not.toEqual([]);
    expect(mentions(false)).toEqual([]);
  });

  // Two tasks carry every task key between them (a plain one and a development one); every other type — each entity.
  const cases = ALL.filter((e) => e.type !== TASK || e.id === ids.t1 || e.id === ids.d1);
  for (const e of cases) {
    it(`${e.type} “${e.title}”: no key missing breaks a screen`, () => {
      const failures: string[] = [];
      for (const [key, without] of withoutEachKey(e)) {
        try {
          const html = renderAll(replaced(ALL, without)).join('\n');
          // neutral, not broken: no “Invalid Date”, “NaN” or “undefined” drawn for a withheld value
          const junk = /Invalid Date|NaN|>undefined<|undefined(?=[ ·,])/.exec(html);
          if (junk) failures.push(`${key}: draws “${junk[0]}” near “${html.slice(Math.max(0, junk.index - 80), junk.index + 20)}”`);
          paletteAndPredictions(replaced(ALL, without));
        } catch (err) {
          failures.push(`${key}: ${(err as Error).message.split('\n')[0]}${process.env.K6_STACK ? (err as Error).stack : ''}`);
        }
      }
      expect(failures).toEqual([]);
    });
  }
});

/** The read model over snapshots, as `useTasksData` builds it. */
const readModel = (all: ClientEntity[]) =>
  buildTasksData({
    taskE: all.filter((e) => e.type === TASK),
    projectE: all.filter((e) => e.type === PROJECT),
    labelE: all.filter((e) => e.type === LABEL),
    reminderE: all.filter((e) => e.type === REMINDER),
    templateE: all.filter((e) => e.type === TEMPLATE),
    viewE: all.filter((e) => e.type === VIEW),
    cadenceE: all.filter((e) => e.type === CADENCE),
    cycleE: all.filter((e) => e.type === CYCLE),
    fileE: [],
    members: me.members,
    myId: ME_ID,
    today: TODAY,
    timeZone: 'UTC',
  });

describe('the read model and the snapshot table', () => {
  it('every key of a tasks type has a neutral value; a withheld key is filled and named by hiddenKeys', () => {
    for (const e of ALL) expect(Object.keys(TASKS_DEFAULTS[e.type]!).toSorted()).toEqual(Object.keys(e.data).toSorted());
    const [, without] = [...withoutEachKey(ALL.find((e) => e.id === ids.t1)!)].find(([k]) => k === 'description')!;
    const t = flatten(without) as Task;
    expect(t.description).toBe('');
    expect(hiddenKeys(t)).toEqual(['description']);
    expect(hiddenKeys(flatten(ALL.find((e) => e.id === ids.t2)!) as object)).toEqual([]);
    // the task page draws no description (and no editor over the hidden one)
    const page = renderAt('tasks', createElement(tasksClient.View), 't/GEN-1', storeOf(replaced(ALL, without)), me);
    expect(page).not.toContain('task-description');
    expect(page).toContain('Pack for the trip');
    expect(renderAt('tasks', createElement(tasksClient.View), 't/GEN-1', storeOf(ALL), me)).toContain('data-testid="task-description"');
  });

  it('buildTasksData over any snapshot missing any key', () => {
    for (const e of ALL) for (const [, without] of withoutEachKey(e)) expect(() => readModel(replaced(ALL, without)).cyclesOfProject(ids.dev)).not.toThrow();
  });
});
