/**
 * Development mode against a real Postgres (ADR 0015, lane L5d-1): the field rules of `tasks.task.create|update` (type,
 * estimate, cycle only in a development project; an epic only on top, without an estimate and a cycle; a parent's cycle goes
 * to its open subtasks; work that starts joins the running cycle — C5; no auto-close of an epic), rhythms and cycles
 * (`tasks.project.update {development}`, `tasks.cadence.update`, `tasks.project.shareCadence`, `tasks.cycle.update`), the job
 * `cycles` (rollover, frozen statistics — D18, idempotence) and the undo of every person's command (executeBatch + undo).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, KolesError, seedDev, type Source } from '@koles/core';
import tasks from '../src/server.ts';
import type { CadenceData, CycleData, TaskData } from '../src/shared.ts';
import { dayIn, plusDays } from '../src/domain/dates.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const G: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' };

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
// oxlint-disable-next-line typescript/no-explicit-any -- query results are loosely typed on purpose here
const ask = async (who: Who, query: string, input: unknown): Promise<any> => sys.k.query({ tenantId: who.tenantId, actorId: who.actorId, command: query, input });
const fails = async (who: Who, command: string, input: unknown) => {
  try {
    await run(who, command, input);
  } catch (e) {
    if (e instanceof KolesError) return `${e.code}: ${e.message}`;
    throw e;
  }
  throw new Error(`${command} unexpectedly succeeded`);
};

interface Snap {
  type: string;
  title: string;
  state: string;
  audience: string[] | null;
  data: Record<string, unknown>;
  deleted: boolean;
  version: number;
}
async function graph(): Promise<Map<string, Snap>> {
  const rows = (await sys.admin.query(`select id, type, title, state, audience, data, deleted_at, version from core.entity where tenant_id = $1 and module = 'tasks'`, [DEV.acme])).rows;
  return new Map(rows.map((r) => [r.id as string, { type: r.type, title: r.title, state: r.state, audience: r.audience, data: r.data, deleted: r.deleted_at !== null, version: r.version }]));
}
const task = async (id: string) => (await graph()).get(id)!.data as unknown as TaskData;
const byType = async (type: string) => [...(await graph())].filter(([, s]) => s.type === type && !s.deleted);
const cyclesOf = async (cadenceId: string) =>
  (await byType('tasks.cycle'))
    .map(([id, s]) => ({ id, ...(s.data as unknown as CycleData), audience: s.audience, title: s.title, state: s.state }))
    .filter((c) => c.cadenceId === cadenceId)
    .toSorted((a, b) => a.number - b.number);
const project = async (id: string) => (await graph()).get(id)!.data as { development: boolean; cadenceId: string | null };
const strip = (m: Map<string, Snap>) => new Map([...m].map(([id, { version: _v, ...s }]) => [id, s]));

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
async function undoRoundTrip(who: Who, steps: Array<{ command: string; input: unknown }>): Promise<any[]> {
  const before = strip(await graph());
  const b = await sys.k.executeBatch({ ...who, steps });
  expect(strip(await graph())).not.toEqual(before);
  const u = await sys.k.undo({ tenantId: who.tenantId, actorId: who.actorId, txId: b.txId });
  expect(u.conflicts).toEqual([]);
  const back = strip(await graph());
  for (const [id, s] of before) expect({ id, ...back.get(id) }).toEqual({ id, ...s });
  for (const [id, s] of back) if (!before.has(id)) expect({ id, deleted: s.deleted }).toEqual({ id, deleted: true });
  return b.results;
}

const today = dayIn('UTC');
let GEN: string;
let n = 0;
/** A development project (preset development: its workflow and a rhythm), optionally with cycles from a past day. */
const devProject = async (name: string, extra: Record<string, unknown> = {}) => (await run(A, 'tasks.project.create', { name, key: `DV${++n}`, preset: 'development', ...extra })).id as string;
const T = async (projectId: string, title: string, extra: Record<string, unknown> = {}, who = A) => (await run(who, 'tasks.task.create', { title, projectId, ...extra })).id as string;
const statusOf = async (projectId: string, category: string) => ((await graph()).get(projectId)!.data as { statuses: Array<{ id: string; category: string }> }).statuses.find((s) => s.category === category)!.id;

beforeAll(async () => {
  sys = await boot('koles_test_tasks_dev', [tasks], { events: false });
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, DEV.bob]);
  GEN = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id;
});
afterAll(async () => {
  await sys?.close();
});

describe('rhythms and cycles', () => {
  it('turning development on makes a rhythm (2 weeks, Monday, 2 ahead) with the running cycle and two upcoming', async () => {
    const id = (await run(A, 'tasks.project.create', { name: 'Platform', key: 'PLAT', preset: 'team' })).id;
    expect(await project(id)).toMatchObject({ development: false, cadenceId: null });
    await run(A, 'tasks.project.update', { id, development: true });
    const p = await project(id);
    expect(p.development).toBe(true);
    const cad = (await graph()).get(p.cadenceId!)!;
    expect(cad).toMatchObject({ type: 'tasks.cadence', audience: null, data: { weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 2 } });
    const cs = await cyclesOf(p.cadenceId!);
    expect(cs.map((c) => [c.number, c.title, c.state])).toEqual([
      [1, 'Cycle 1', 'open'],
      [2, 'Cycle 2', 'open'],
      [3, 'Cycle 3', 'open'],
    ]);
    expect(cs[0]!.startOn <= today && today <= cs[0]!.endOn).toBe(true);
    expect(cs[1]!.startOn).toBe(plusDays(cs[0]!.endOn, 1));
    expect(cs[0]!.closeAt).toBe(`${cs[1]!.startOn}T00:00:00.000Z`);
    // off and on again: the same rhythm, no new cycles
    await run(A, 'tasks.project.update', { id, development: false });
    await run(A, 'tasks.project.update', { id, development: true });
    expect((await project(id)).cadenceId).toBe(p.cadenceId);
    expect(await cyclesOf(p.cadenceId!)).toHaveLength(3);
  });

  it('a development project without a rhythm (made before rhythms existed) gets one from the settings or the rhythm command', async () => {
    const id = await devProject('Legacy');
    await sys.admin.query(`update mod_tasks.project set cadence_id = null where id = $1`, [id]);
    await run(A, 'tasks.cadence.update', { projectId: id, weeks: 3 });
    const { cadenceId } = await project(id);
    expect(cadenceId).toBeTruthy();
    expect((await graph()).get(cadenceId!)!.data).toMatchObject({ weeks: 3 });
    await sys.admin.query(`update mod_tasks.project set cadence_id = null where id = $1`, [id]);
    await run(A, 'tasks.project.update', { id, development: true });
    expect((await project(id)).cadenceId).not.toBe(cadenceId);
  });

  it('a private project’s rhythm and cycles are seen by its members only; making it public shows them to the space', async () => {
    const id = await devProject('Secret', { isPrivate: true, memberIds: [DEV.maria] });
    const { cadenceId } = await project(id);
    expect((await graph()).get(cadenceId!)!.audience).toEqual([DEV.alex, DEV.maria].toSorted());
    expect((await cyclesOf(cadenceId!))[0]!.audience).toEqual([DEV.alex, DEV.maria].toSorted());
    await run(A, 'tasks.project.update', { id, isPrivate: false });
    expect((await cyclesOf(cadenceId!))[0]!.audience).toBeNull();
  });

  it('the rhythm: settings are clamped, the running cycle keeps its dates, upcoming ones move', async () => {
    const id = await devProject('Rhythm');
    const { cadenceId } = await project(id);
    const [c1, c2] = await cyclesOf(cadenceId!);
    const r = await run(A, 'tasks.cadence.update', { projectId: id, weeks: 9, cooldownWeeks: 1, ahead: 3 });
    expect(r).toMatchObject({ weeks: 4, cooldownWeeks: 1, ahead: 3 });
    const after = await cyclesOf(cadenceId!);
    expect([after[0]!.startOn, after[0]!.endOn]).toEqual([c1!.startOn, c1!.endOn]);
    expect(after[0]!.closeAt).toBe(`${plusDays(c1!.endOn, 8)}T00:00:00.000Z`);
    expect(after[1]!.startOn).toBe(plusDays(c1!.endOn, 8));
    expect(after[1]!.endOn).toBe(plusDays(after[1]!.startOn, 27));
    expect(after[1]!.startOn).not.toBe(c2!.startOn);
    expect(after).toHaveLength(4); // three ahead now
    expect(await fails(A, 'tasks.cadence.update', { projectId: GEN, weeks: 1 })).toMatch(/^bad_input/);
    expect(await fails(G, 'tasks.cadence.update', { projectId: id, weeks: 1 })).toMatch(/^forbidden/);
  });

  it('share a rhythm: the same Cycle N; open work keeps its place in time; a rhythm of its own again', async () => {
    const a = await devProject('Alpha', { firstCycleOn: plusDays(today, -14) }); // Cycle 2 runs now
    const b = await devProject('Beta'); // Cycle 1 runs now
    const pa = await project(a);
    const pb = await project(b);
    const [b1, b2] = await cyclesOf(pb.cadenceId!);
    const now = await T(b, 'In the running cycle', { cycleId: b1!.id });
    const next = await T(b, 'In the next one', { cycleId: b2!.id });
    await run(A, 'tasks.project.shareCadence', { projectId: b, withProjectId: a });
    expect((await project(b)).cadenceId).toBe(pa.cadenceId);
    const shared = await cyclesOf(pa.cadenceId!);
    const running = shared.find((c) => c.startOn <= today && today <= c.endOn)!;
    expect(running.number).toBe(2);
    expect((await task(now)).cycleId).toBe(running.id);
    expect((await task(next)).cycleId).toBe(shared.find((c) => c.number === 3)!.id);
    const act = await ask(A, 'tasks.task.activity', { taskId: now });
    expect(act.at(-1)).toMatchObject({ kind: 'cycle', payload: { reason: 'rhythm', fromName: 'Cycle 1', toName: 'Cycle 2' } });
    // back to its own rhythm: a fresh one, numbered from 1
    await run(A, 'tasks.project.shareCadence', { projectId: b, withProjectId: null });
    const own = (await project(b)).cadenceId!;
    expect(own).not.toBe(pa.cadenceId);
    expect((await cyclesOf(own))[0]!.number).toBe(1);
    expect(await fails(A, 'tasks.project.shareCadence', { projectId: b, withProjectId: GEN })).toMatch(/^bad_input/);
  });

  it('a cycle: name, goal, capacity', async () => {
    const id = await devProject('Named');
    const [c] = await cyclesOf((await project(id)).cadenceId!);
    await run(A, 'tasks.cycle.update', { id: c!.id, name: 'Signup', goal: 'Self-serve signup in beta', capacity: { [DEV.maria]: 8 } });
    const s = (await graph()).get(c!.id)!;
    expect(s).toMatchObject({ title: 'Cycle 1 · Signup', data: { name: 'Signup', goal: 'Self-serve signup in beta', capacity: { [DEV.maria]: 8 } } });
    expect(await fails(G, 'tasks.cycle.update', { id: c!.id, goal: 'x' })).toMatch(/^forbidden/);
  });
});

describe('the rules of the development fields', () => {
  it('type, estimate and cycle live only in a development project', async () => {
    expect(await fails(A, 'tasks.task.create', { title: 'x', projectId: GEN, estimate: 3 })).toMatch(/^bad_input/);
    expect(await fails(A, 'tasks.task.create', { title: 'x', projectId: GEN, type: 'bug' })).toMatch(/^bad_input/);
    const t = await T(GEN, 'plain');
    expect(await fails(A, 'tasks.task.update', { id: t, estimate: 5 })).toMatch(/^bad_input/);
  });

  it('an epic: only on top, no estimate, no cycle; its children count, it never closes by itself', async () => {
    const id = await devProject('Epics');
    const [c1] = await cyclesOf((await project(id)).cadenceId!);
    const epic = await T(id, 'Self-serve signup', { type: 'epic' });
    expect(await fails(A, 'tasks.task.create', { title: 'x', projectId: id, type: 'epic', estimate: 3 })).toMatch(/^bad_input/);
    expect(await fails(A, 'tasks.task.update', { id: epic, cycleId: c1!.id })).toMatch(/^bad_input: an epic spans cycles/);
    expect(await fails(A, 'tasks.task.update', { id: epic, estimate: 5 })).toMatch(/^bad_input: an epic has no estimate/);
    expect(await fails(A, 'tasks.task.create', { title: 'x', parentId: epic, type: 'epic' })).toMatch(/^bad_input: an epic lives at the top/);
    const story = await T(id, 'Signup form', { parentId: epic, type: 'story', estimate: 5 });
    const other = await T(id, 'Other epic', { type: 'epic' });
    expect(await fails(A, 'tasks.task.update', { id: other, parentId: story })).toMatch(/^bad_input: an epic lives at the top/);
    // turning a story with an estimate and a cycle into an epic drops both
    const s2 = await T(id, 'Becomes an epic', { estimate: 3, cycleId: c1!.id });
    await run(A, 'tasks.task.update', { id: s2, type: 'epic' });
    expect(await task(s2)).toMatchObject({ type: 'epic', estimate: null, cycleId: null });
    // the last child done: the epic stays open (the UI offers to close it)
    await run(A, 'tasks.task.complete', { id: story, done: true });
    expect((await task(epic)).category).toBe('todo');
  });

  it('a parent’s cycle goes to its open subtasks (and back to the backlog); done ones stay', async () => {
    const id = await devProject('Cascade');
    const [c1, c2] = await cyclesOf((await project(id)).cadenceId!);
    const story = await T(id, 'Invite teammates', { type: 'story', estimate: 5 });
    const a = await T(id, 'Invite form', { parentId: story, estimate: 3 });
    const b = await T(id, 'Bulk paste', { parentId: story, estimate: 5 });
    const done = await T(id, 'Spike', { parentId: story, estimate: 1 });
    await run(A, 'tasks.task.complete', { id: done, done: true });
    await run(A, 'tasks.task.update', { id: story, cycleId: c1!.id });
    expect([(await task(a)).cycleId, (await task(b)).cycleId, (await task(done)).cycleId]).toEqual([c1!.id, c1!.id, null]);
    expect((await ask(A, 'tasks.task.activity', { taskId: a })).at(-1)).toMatchObject({ kind: 'cycle', payload: { reason: 'parent', toName: 'Cycle 1' } });
    await run(A, 'tasks.task.update', { id: story, cycleId: c2!.id });
    expect((await task(b)).cycleId).toBe(c2!.id);
    await run(A, 'tasks.task.update', { id: story, cycleId: null });
    expect([(await task(story)).cycleId, (await task(a)).cycleId]).toEqual([null, null]);
    // a cycle of another rhythm is refused
    const other = (await cyclesOf((await project(await devProject('Elsewhere'))).cadenceId!))[0]!;
    expect(await fails(A, 'tasks.task.update', { id: a, cycleId: other.id })).toMatch(/^bad_input: the cycle belongs to another rhythm/);
  });

  it('C5: work that starts outside a cycle joins the running one (activity via cycle); not an epic', async () => {
    const id = await devProject('Starts');
    const [c1] = await cyclesOf((await project(id)).cadenceId!);
    const t = await T(id, 'Start me');
    await run(A, 'tasks.task.update', { id: t, category: 'doing' });
    expect(await task(t)).toMatchObject({ cycleId: c1!.id, cycleAt: today });
    expect((await ask(A, 'tasks.task.activity', { taskId: t })).at(-1)).toMatchObject({ kind: 'cycle', via: 'cycle', payload: { reason: 'started', toName: 'Cycle 1' } });
    const e = await T(id, 'An epic', { type: 'epic' });
    await run(A, 'tasks.task.update', { id: e, category: 'doing' });
    expect((await task(e)).cycleId).toBeNull();
    // created straight into a doing status
    const doing = await statusOf(id, 'doing');
    expect((await task(await T(id, 'Created in progress', { statusId: doing }))).cycleId).toBe(c1!.id);
    // the backlog asked for explicitly wins
    expect((await task(await T(id, 'In progress, backlog', { statusId: doing, cycleId: null }))).cycleId).toBeNull();
  });
});

describe('days in the column (L5d-2, grill B4): the query `tasks.task.statusSince`', () => {
  it('the last status change of each task, else its creation; tasks the caller can’t see are left out', async () => {
    const id = await devProject('Since', { isPrivate: true });
    const moved = await T(id, 'Moved');
    const still = await T(id, 'Still');
    await run(A, 'tasks.task.update', { id: moved, category: 'doing' });
    await sys.admin.query(`update mod_tasks.activity set at = now() - interval '6 days' where task_id = $1 and kind = 'status'`, [moved]);
    const r = (await ask(A, 'tasks.task.statusSince', { ids: [moved, still] })) as Record<string, string>;
    expect(Object.keys(r).toSorted()).toEqual([moved, still].toSorted());
    expect(Date.now() - new Date(r[moved]!).getTime()).toBeGreaterThan(5.9 * 86_400_000);
    expect(Date.now() - new Date(r[still]!).getTime()).toBeLessThan(60_000);
    expect(await ask(M, 'tasks.task.statusSince', { ids: [moved, still] })).toEqual({}); // a private project Maria is not in
    expect(await ask(A, 'tasks.task.statusSince', { ids: [] })).toEqual({});
  });
});

describe('the job `cycles`: rollover (C3) and frozen statistics (D18)', () => {
  it('a cycle that is over closes: open work moves to the next with ↻ + 1 and an activity line, done stays; a second tick changes nothing', async () => {
    const id = await devProject('Rollover', { firstCycleOn: plusDays(today, -14) });
    const cad = (await project(id)).cadenceId!;
    const [c1, c2] = await cyclesOf(cad);
    expect(c1!.closeAt < new Date().toISOString() && !c1!.closedAt).toBe(true); // over, not closed yet: the job's
    const open = await T(id, 'Still open', { cycleId: c1!.id, estimate: 3, assigneeId: DEV.maria });
    const doing = await T(id, 'In progress', { cycleId: c1!.id, estimate: 5 });
    await run(A, 'tasks.task.update', { id: doing, category: 'doing' });
    const done = await T(id, 'Done', { cycleId: c1!.id, estimate: 2, assigneeId: DEV.maria });
    await run(A, 'tasks.task.complete', { id: done, done: true });
    const epic = await T(id, 'Epic', { type: 'epic' });
    await T(id, 'Story under the epic', { parentId: epic, cycleId: c1!.id, estimate: 8 });

    const tick = await sys.k.runJob('tasks', 'cycles', { tenantId: DEV.acme });
    expect(tick.failed).toEqual([]);
    expect((tick.ran[0]!.result as { closed: number }).closed).toBeGreaterThanOrEqual(1); // other tests' past cycles in this space close too
    expect(await task(open)).toMatchObject({ cycleId: c2!.id, rolloverCount: 1, cycleAt: c2!.startOn });
    expect(await task(doing)).toMatchObject({ cycleId: c2!.id, rolloverCount: 1 });
    expect(await task(done)).toMatchObject({ cycleId: c1!.id, rolloverCount: 0 });
    const act = await ask(M, 'tasks.task.activity', { taskId: open });
    expect(act.at(-1)).toMatchObject({ kind: 'cycle', via: 'cycle', actorId: expect.any(String), payload: { reason: 'rollover', fromName: 'Cycle 1', toName: 'Cycle 2' } });
    const closed = (await cyclesOf(cad))[0]!;
    expect(closed.state).toBe('closed');
    expect(closed.rolledOut!.map((r) => r.points).toSorted((a, b) => a - b)).toEqual([3, 5, 8]);
    expect(closed.closedStats).toMatchObject({ scope: 18, done: 2, rolledOut: 16, count: { scope: 4, done: 1, rolledOut: 3 }, people: { [DEV.maria]: { scope: 5, done: 2, rolledOut: 3 } } });
    const again = await sys.k.runJob('tasks', 'cycles', { tenantId: DEV.acme });
    expect(again.ran[0]!.result).toMatchObject({ closed: 0, moved: 0, created: 0 });
    // no open work goes into a closed cycle; reopening work of a closed cycle moves it to the running one
    expect(await fails(A, 'tasks.task.update', { id: open, cycleId: c1!.id })).toMatch(/^bad_input: that cycle is closed/);
    await run(A, 'tasks.task.complete', { id: done, done: false });
    expect((await task(done)).cycleId).toBe(c2!.id);
  });

  it('the job’s command is the system’s: a person’s batch gets 403', async () => {
    await expect(sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.cycle.sync', input: {} }] })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('undo of every person’s command (executeBatch + undo = the graph before)', () => {
  it('development on (a rhythm and cycles made) and the development preset', async () => {
    const id = (await run(A, 'tasks.project.create', { name: 'Undo dev', key: 'UDEV', preset: 'team' })).id;
    await undoRoundTrip(A, [{ command: 'tasks.project.update', input: { id, development: true } }]);
    expect(await project(id)).toMatchObject({ development: false, cadenceId: null });
    await undoRoundTrip(A, [{ command: 'tasks.project.create', input: { name: 'Undo preset', key: 'UPRE', preset: 'development' } }]);
  });
  it('the rhythm, a cycle, sharing and splitting', async () => {
    const a = await devProject('Undo A', { firstCycleOn: plusDays(today, -14) });
    const b = await devProject('Undo B');
    const [b1] = await cyclesOf((await project(b)).cadenceId!);
    await T(b, 'Planned', { cycleId: b1!.id });
    await undoRoundTrip(A, [{ command: 'tasks.cadence.update', input: { projectId: a, weeks: 3, cooldownWeeks: 1, ahead: 4 } }]);
    await undoRoundTrip(A, [{ command: 'tasks.cycle.update', input: { id: b1!.id, name: 'Named', goal: 'Goal', capacity: { [DEV.alex]: 5 } } }]);
    await undoRoundTrip(A, [{ command: 'tasks.project.shareCadence', input: { projectId: b, withProjectId: a } }]);
    await run(A, 'tasks.project.shareCadence', { projectId: b, withProjectId: a });
    await undoRoundTrip(A, [{ command: 'tasks.project.shareCadence', input: { projectId: b, withProjectId: null } }]);
  });
  it('the development fields of a task: type, estimate, a cycle with the subtasks following', async () => {
    const id = await devProject('Undo fields');
    const [c1] = await cyclesOf((await project(id)).cadenceId!);
    const story = await T(id, 'Story', { type: 'story', estimate: 5 });
    await T(id, 'Sub', { parentId: story, estimate: 3 });
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: story, cycleId: c1!.id } }]);
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: story, type: 'bug', estimate: 8 } }]);
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: story, category: 'doing' } }]); // C5 joins Cycle 1
    await undoRoundTrip(A, [{ command: 'tasks.task.create', input: { title: '3pt now', projectId: id, estimate: 3, cycleId: c1!.id } }]);
  });
  it('a cycle made by the undone command cannot vanish from under work planned in it since', async () => {
    const id = (await run(A, 'tasks.project.create', { name: 'Undo later', key: 'ULAT', preset: 'team' })).id;
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.project.update', input: { id, development: true } }] });
    const [c1] = await cyclesOf((await project(id)).cadenceId!);
    await T(id, 'Planned since', { cycleId: c1!.id });
    await expect(sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId })).rejects.toMatchObject({ code: 'conflict' });
    expect((await project(id)).development).toBe(true);
  });
});

describe('cadence entities in the manifest', () => {
  it('declares the entity types, the job and the actions', () => {
    expect(Object.keys(tasks.entities ?? {})).toEqual(expect.arrayContaining(['cadence', 'cycle']));
    expect(tasks.jobs?.cycles?.command).toBe('tasks.cycle.sync');
    expect(tasks.permissions.roles.member).toEqual(expect.arrayContaining(['cadence.manage', 'cycle.update']));
    expect(tasks.permissions.roles.guest).not.toContain('cadence.manage');
  });
  it('a rhythm snapshot has its settings', async () => {
    const id = await devProject('Snap');
    const d = (await graph()).get((await project(id)).cadenceId!)!.data as unknown as CadenceData;
    expect(d).toMatchObject({ weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 2 });
  });
});

describe('the demo seed: Core', () => {
  it('a development project with a running and a next cycle, an epic of 3 stories (3, 5, 8), a bug; the job rolls Cycle 1', async () => {
    await seedDev(sys.cfg.adminUrl, sys.k, sys.k.moduleNames, { demo: true });
    await seedDev(sys.cfg.adminUrl, sys.k, sys.k.moduleNames, { demo: true }); // a restart of the dev server
    const all = [...(await graph())].filter(([, e]) => !e.deleted);
    const [coreId, core] = all.find(([, e]) => e.type === 'tasks.project' && e.data.key === 'CORE')!;
    expect(core.data).toMatchObject({ development: true, name: 'Core' });
    const cs = await cyclesOf(core.data.cadenceId as string);
    expect(cs.slice(0, 3).map((c) => c.number)).toEqual([1, 2, 3]);
    expect(cs[1]!.startOn <= today && today <= cs[1]!.endOn).toBe(true);
    const inCore = all.filter(([, e]) => e.type === 'tasks.task' && e.data.projectId === coreId).map(([id, e]) => ({ ...(e.data as unknown as TaskData), id }));
    const epic = inCore.find((t) => t.type === 'epic')!;
    expect(inCore.filter((t) => t.parentId === epic.id).map((t) => t.estimate).toSorted((a, b) => a! - b!)).toEqual([3, 5, 8]);
    expect(inCore.filter((t) => t.type === 'bug')).toHaveLength(1);
    await sys.k.runJob('tasks', 'cycles', { tenantId: DEV.acme });
    const rolled = await task(inCore.find((t) => t.title === 'Rate-limit signup by IP')!.id);
    expect(rolled).toMatchObject({ cycleId: cs[1]!.id, rolloverCount: 1 });
    expect(await task(inCore.find((t) => t.title === 'Spike: email provider limits')!.id)).toMatchObject({ cycleId: cs[0]!.id, category: 'done' });
  });
});
