/**
 * Task model v1 against a real Postgres (plan §6 L5a-1, criteria 3–8): roles, visibility, keys under concurrency,
 * moving between projects, hierarchy rules, Trash, workflows, activity, the demo seed — and an undo of every command
 * (executeBatch + undo brings the graph back to the snapshot before).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, DEV, KolesError, search, seedDev, type Source } from '@koles/core';
import tasks from '../src/server.ts';
import type { ProjectData, TaskData } from '../src/shared.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const G: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // Bob, a guest in Acme for these tests

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
const fails = async (who: Who, command: string, input: unknown) => {
  try {
    await run(who, command, input);
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error(`${command} unexpectedly succeeded`);
};

interface Snap {
  title: string;
  state: string;
  audience: string[] | null;
  data: Record<string, unknown>;
  deleted: boolean;
}
async function graph(tenant: string = DEV.acme): Promise<Map<string, Snap>> {
  const rows = (await sys.admin.query(`select id, title, state, audience, data, deleted_at from core.entity where tenant_id = $1 and module = 'tasks'`, [tenant])).rows;
  return new Map(rows.map((r) => [r.id as string, { title: r.title, state: r.state, audience: r.audience, data: r.data, deleted: r.deleted_at !== null }]));
}
const entity = async (id: string) => (await graph()).get(id)!;
const task = async (id: string) => (await entity(id)).data as unknown as TaskData;
const visibleTo = async (who: string, id: string) => (await bootstrap(sys.k, DEV.acme, who)).entities.some((e) => e.id === id);

/**
 * Run the steps as one command transaction, check `changed` saw a change, undo it, and compare the graph with the one
 * before: every entity that existed is back as it was, every entity the batch created is gone (deleted).
 */
async function undoRoundTrip(who: Who, steps: Array<{ command: string; input: unknown }>, changed?: () => Promise<void>) {
  const before = await graph();
  const b = await sys.k.executeBatch({ ...who, steps });
  await changed?.();
  const after = await graph();
  expect(after).not.toEqual(before);
  const u = await sys.k.undo({ tenantId: who.tenantId, actorId: who.actorId, txId: b.txId });
  expect(u.conflicts).toEqual([]);
  const back = await graph();
  for (const [id, s] of before) expect({ id, ...back.get(id) }).toEqual({ id, ...s });
  for (const [id, s] of back) if (!before.has(id)) expect({ id, deleted: s.deleted }).toEqual({ id, deleted: true });
  return b.results;
}

let GEN: string;
const T = async (title: string, extra: Record<string, unknown> = {}) => (await run(A, 'tasks.task.create', { title, projectId: GEN, ...extra })).id as string;

beforeAll(async () => {
  sys = await boot('koles_test_tasks_model', [tasks], { events: false });
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, DEV.bob]);
  GEN = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id;
});
afterAll(() => sys?.close());

describe('the module starts every space with General (simple workflow)', () => {
  it('GEN: To do / Done / Cancelled, public', async () => {
    const p = (await entity(GEN)).data as unknown as ProjectData;
    expect(p.statuses.map((s) => [s.name, s.category])).toEqual([
      ['To do', 'todo'],
      ['Done', 'done'],
      ['Cancelled', 'cancelled'],
    ]);
    expect((await entity(GEN)).audience).toBeNull();
  });
});

describe('roles (plan §2)', () => {
  it('a guest creates no project; creates tasks only in a project they see or without one; updates and follows a visible task', async () => {
    expect(await fails(G, 'tasks.project.create', { name: 'Guest project' })).toBe('forbidden');
    const inGen = (await run(G, 'tasks.task.create', { title: 'Guest task', projectId: GEN })).id;
    expect(await task(inGen)).toMatchObject({ projectId: GEN, createdBy: DEV.bob });
    expect((await entity(inGen)).audience).toBeNull(); // a public project: the whole space sees it
    const own = (await run(G, 'tasks.task.create', { title: 'Guest private task' })).id;
    expect((await entity(own)).audience).toEqual([DEV.bob]);
    const { id: hidden } = await run(A, 'tasks.project.create', { name: 'Not for guests', key: 'NFG', isPrivate: true });
    expect(await fails(G, 'tasks.task.create', { title: 'Sneaking in', projectId: hidden })).toBe('not_found');
    const secretTask = (await run(A, 'tasks.task.create', { title: 'Hidden parent', projectId: hidden })).id;
    expect(await fails(G, 'tasks.task.create', { title: 'Sneaking under', parentId: secretTask })).toBe('not_found');
    const { id } = await run(A, 'tasks.task.create', { title: 'Visible to the guest', projectId: GEN });
    await run(G, 'tasks.task.update', { id, title: 'Renamed by the guest' });
    await run(G, 'tasks.task.follow', { id, on: true });
    expect((await entity(id)).title).toBe('Renamed by the guest');
    expect((await task(id)).watcherIds).toContain(DEV.bob);
    expect(await fails(G, 'tasks.task.delete', { id })).toBe('forbidden');
  });
  it('one purge command: a member purges only her own tasks (ctx.can), the owner anyone’s, a guest none', async () => {
    const alexs = (await run(A, 'tasks.task.create', { title: 'Alex’s trash', projectId: GEN })).id;
    const marias = (await run(M, 'tasks.task.create', { title: 'Maria’s trash', projectId: GEN })).id;
    const bobs = (await run(G, 'tasks.task.create', { title: 'Bob’s trash', projectId: GEN })).id;
    await run(A, 'tasks.task.delete', { id: alexs });
    await run(M, 'tasks.task.delete', { id: marias });
    await run(A, 'tasks.task.delete', { id: bobs });
    expect(sys.k.manifestJson('tasks')!.commands['tasks.task.purgeOwn']).toBeUndefined();
    expect(await fails(M, 'tasks.task.purge', { id: alexs })).toBe('forbidden');
    expect(await fails(G, 'tasks.task.purge', { id: bobs })).toBe('forbidden'); // no purge action at all
    await run(M, 'tasks.task.purge', { id: marias });
    await run(A, 'tasks.task.purge', { id: alexs });
    await run(A, 'tasks.task.purge', { id: bobs });
    for (const id of [alexs, marias, bobs]) {
      expect((await sys.admin.query(`select 1 from mod_tasks.task where id = $1`, [id])).rowCount).toBe(0);
      expect(await entity(id)).toMatchObject({ title: 'Deleted task', deleted: true, data: { purged: true } });
    }
    expect(await fails(A, 'tasks.task.purge', { id: (await run(A, 'tasks.task.create', { title: 'Live', projectId: GEN })).id })).toBe('conflict');
  });
  it('the undo-only commands refuse a direct call', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Direct revert', projectId: GEN });
    expect(await fails(A, 'tasks.task.revert', { id, title: 'x' })).toBe('forbidden');
    expect(await fails(A, 'tasks.task.undelete', { id })).toBe('forbidden');
    expect(await fails(A, 'tasks.project.revert', { id: GEN, name: 'x' })).toBe('forbidden');
    expect(await fails(M, 'tasks.task.discard', { id })).toBe('forbidden'); // not hers
  });
});

describe('visibility (ADR 0013 §1, D12, D13)', () => {
  it('a private project: a non-member neither sees its tasks nor finds them; adding her publishes them live', async () => {
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Secret plans', key: 'SEC', isPrivate: true });
    expect((await entity(p)).data).toMatchObject({ isPrivate: true, memberIds: [DEV.alex] }); // the creator is always a member
    const { id } = await run(A, 'tasks.task.create', { title: 'Capybara acquisition', projectId: p });
    const { id: sub } = await run(A, 'tasks.task.create', { title: 'Capybara due diligence', parentId: id });
    expect(await visibleTo(DEV.maria, p)).toBe(false);
    expect(await visibleTo(DEV.maria, id)).toBe(false);
    expect(await visibleTo(DEV.maria, sub)).toBe(false);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'capybara' }))).toHaveLength(0);
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'capybara' })).map((h) => h.id).toSorted((a, b) => a.localeCompare(b))).toEqual([id, sub].toSorted((a, b) => a.localeCompare(b)));
    expect(await fails(M, 'tasks.task.create', { title: 'Sneak in', projectId: p })).toBe('not_found');
    expect(await fails(A, 'tasks.task.update', { id, assigneeId: DEV.maria })).toBe('bad_input'); // not a member
    await run(A, 'tasks.project.update', { id: p, memberIds: [DEV.alex, DEV.maria] });
    expect(await visibleTo(DEV.maria, sub)).toBe(true);
    await run(A, 'tasks.project.update', { id: p, isPrivate: false });
    expect((await entity(sub)).audience).toBeNull();
  });
  it('without a project: the creator and assignee of the root, plus the subtask’s own assignee', async () => {
    const { id: root } = await run(A, 'tasks.task.create', { title: 'Loose root' });
    const { id: sub } = await run(A, 'tasks.task.create', { title: 'Loose sub for Maria', parentId: root, assigneeId: DEV.maria });
    const { id: other } = await run(A, 'tasks.task.create', { title: 'Loose sub, nobody', parentId: root });
    expect((await task(root)).key).toMatch(/^T-\d+$/);
    expect(await visibleTo(DEV.maria, root)).toBe(false);
    expect(await visibleTo(DEV.maria, sub)).toBe(true); // D12
    expect(await visibleTo(DEV.maria, other)).toBe(false);
    expect(await visibleTo(DEV.alex, sub)).toBe(true);
    // the root's assignee is the audience of the whole tree — republished in the same command
    await run(A, 'tasks.task.update', { id: root, assigneeId: DEV.maria });
    expect(await visibleTo(DEV.maria, root)).toBe(true);
    expect(await visibleTo(DEV.maria, other)).toBe(true);
    await run(A, 'tasks.task.update', { id: root, assigneeId: null });
    expect(await visibleTo(DEV.maria, other)).toBe(false);
    expect(await visibleTo(DEV.maria, sub)).toBe(true);
  });
});

describe('keys (C4)', () => {
  it('20 parallel creates in a project get KEY-1…KEY-20, no duplicates; the same for T-N', async () => {
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Parallel', key: 'PAR' });
    const keys = await Promise.all(Array.from({ length: 20 }, (_, n) => run(n % 2 ? A : M, 'tasks.task.create', { title: `Parallel ${n}`, projectId: p }).then((r) => r.key as string)));
    expect(keys.toSorted((a, b) => Number(a.slice(4)) - Number(b.slice(4)))).toEqual(Array.from({ length: 20 }, (_, n) => `PAR-${n + 1}`));
    const loose = await Promise.all(Array.from({ length: 20 }, (_, n) => run(A, 'tasks.task.create', { title: `Loose ${n}` }).then((r) => r.key as string)));
    const nums = loose.map((k) => Number(k.slice(2))).toSorted((a, b) => a - b);
    expect(new Set(nums).size).toBe(20);
    expect(nums.at(-1)! - nums[0]!).toBe(19); // consecutive
  });
  it('a project key is unique in the space; T is reserved', async () => {
    expect(await fails(A, 'tasks.project.create', { name: 'Again', key: 'PAR' })).toBe('conflict');
    expect(await fails(A, 'tasks.project.create', { name: 'Tee', key: 'T' })).toBe('bad_input');
  });
});

const hitIds = async (who: string, q: string) => (await search(sys.k, DEV.acme, who, { q })).map((h) => h.id);
describe('search by key (core normaliser 0014 + `key`, `aliases` searchable)', () => {
  it('GEN-5, gen 5 and gen-5 find the task; the old key finds it after a move; a private task stays private', async () => {
    const id = await T('Key search target');
    const key = (await task(id)).key; // GEN-n
    const [prefix, n] = key.split('-') as [string, string];
    for (const q of [key, `${prefix.toLowerCase()} ${n}`, `${prefix.toLowerCase()}-${n}`]) expect(await hitIds(DEV.alex, q)).toContain(id);
    const { id: target } = await run(A, 'tasks.project.create', { name: 'Key search moves', key: 'KSM' });
    await run(A, 'tasks.task.update', { id, projectId: target });
    const now = (await task(id)).key;
    expect(now).toMatch(/^KSM-\d+$/);
    expect(await hitIds(DEV.alex, now)).toContain(id);
    expect(await hitIds(DEV.alex, key)).toContain(id); // the old key (alias)
    const mine = (await run(A, 'tasks.task.create', { title: 'Only mine' })).id;
    const tKey = (await task(mine)).key;
    expect(await hitIds(DEV.alex, tKey)).toContain(mine);
    expect(await hitIds(DEV.maria, tKey)).not.toContain(mine);
  });
});

describe('moving a task to another project', () => {
  it('the subtree gets new keys, old ones stay aliases and are found by search; moving back returns the old key', async () => {
    const { id: web } = await run(A, 'tasks.project.create', { name: 'Move target', key: 'MOV', preset: 'team' });
    const { id: root } = await run(A, 'tasks.task.create', { title: 'Relocate the office', projectId: GEN });
    const { id: sub } = await run(A, 'tasks.task.create', { title: 'Pack the servers', parentId: root });
    const { id: subsub } = await run(A, 'tasks.task.create', { title: 'Label the cables', parentId: sub });
    await run(A, 'tasks.task.complete', { id: subsub, done: true });
    const old = { root: (await task(root)).key, sub: (await task(sub)).key };
    expect(await fails(A, 'tasks.task.update', { id: sub, projectId: web })).toBe('bad_input'); // only the top moves
    await run(A, 'tasks.task.update', { id: root, projectId: web });
    const moved = await task(root);
    expect(moved.key).toMatch(/^MOV-\d+$/);
    expect(moved.aliases).toEqual([old.root]);
    expect((await task(sub)).key).toMatch(/^MOV-\d+$/);
    expect((await task(sub)).projectId).toBe(web);
    const cats = (await entity(web)).data as unknown as ProjectData;
    expect(cats.statuses.find((s) => s.id === moved.statusId)?.name).toBe('Backlog'); // todo → the first todo there
    expect((await task(subsub)).category).toBe('done'); // done stays done
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: old.root })).map((h) => h.id)).toContain(root);
    const byKey = await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'tasks.task.byKey', input: { key: old.sub } });
    expect(byKey).toEqual({ id: sub, key: (await task(sub)).key });
    const movKey = moved.key;
    await run(A, 'tasks.task.update', { id: root, projectId: GEN });
    expect((await task(root)).key).toBe(old.root); // the old key comes back
    expect((await task(root)).aliases).toEqual([movKey]);
    expect((await task(sub)).key).toBe(old.sub);
    await run(A, 'tasks.task.update', { id: root, projectId: null });
    expect((await task(root)).key).toMatch(/^T-\d+$/);
    expect((await entity(sub)).audience).toEqual([DEV.alex]); // private now, the subtree with it
  });
});

describe('hierarchy (T1, ADR 0015 §4)', () => {
  it('three levels; a fourth is refused; no cycles; epic only on top and not a level', async () => {
    const { id: a } = await run(A, 'tasks.task.create', { title: 'Level 1', projectId: GEN });
    const { id: b } = await run(A, 'tasks.task.create', { title: 'Level 2', parentId: a });
    const { id: c } = await run(A, 'tasks.task.create', { title: 'Level 3', parentId: b });
    expect(await fails(A, 'tasks.task.create', { title: 'Level 4', parentId: c })).toBe('bad_input');
    expect(await fails(A, 'tasks.task.update', { id: a, parentId: c })).toBe('bad_input'); // under its own subtask
    const { id: x } = await run(A, 'tasks.task.create', { title: 'Loose branch', projectId: GEN });
    await run(A, 'tasks.task.create', { title: 'Loose branch child', parentId: x });
    expect(await fails(A, 'tasks.task.update', { id: x, parentId: b })).toBe('bad_input'); // would be 4 deep
    await run(A, 'tasks.task.update', { id: x, parentId: a }); // a/x/child = 3
    expect((await task(x)).parentId).toBe(a);
    // development fields only in a development project
    expect(await fails(A, 'tasks.task.create', { title: 'Typed', projectId: GEN, type: 'bug' })).toBe('bad_input');
    expect(await fails(A, 'tasks.task.update', { id: a, estimate: 3 })).toBe('bad_input');
    const { id: dev } = await run(A, 'tasks.project.create', { name: 'Dev', key: 'DEV', preset: 'development' });
    const { id: epic } = await run(A, 'tasks.task.create', { title: 'Epic', projectId: dev, type: 'epic' });
    const { id: s1 } = await run(A, 'tasks.task.create', { title: 'Story', parentId: epic, type: 'story', estimate: 5 });
    const { id: s2 } = await run(A, 'tasks.task.create', { title: 'Sub', parentId: s1 });
    await run(A, 'tasks.task.create', { title: 'Sub-sub', parentId: s2 }); // epic does not eat a level
    expect(await fails(A, 'tasks.task.create', { title: 'Nested epic', parentId: s1, type: 'epic' })).toBe('bad_input');
    expect(await fails(A, 'tasks.task.update', { id: s1, type: 'epic' })).toBe('bad_input');
    expect(await fails(A, 'tasks.task.update', { id: epic, estimate: 3 })).toBe('bad_input');
    expect(await fails(A, 'tasks.task.update', { id: epic, type: 'story' })).toBe('bad_input'); // its branch would be 4 deep
  });
  it('dependencies: no reverse blocks, no cycle', async () => {
    const t = async (title: string) => (await run(A, 'tasks.task.create', { title, projectId: GEN })).id as string;
    const [a, b, c] = [await t('Dep A'), await t('Dep B'), await t('Dep C')];
    await run(A, 'tasks.dependency.add', { from: a, to: b, type: 'blocks' });
    await run(A, 'tasks.dependency.add', { from: b, to: c, type: 'blocks' });
    expect(await fails(A, 'tasks.dependency.add', { from: b, to: a, type: 'blocks' })).toBe('bad_input');
    expect(await fails(A, 'tasks.dependency.add', { from: c, to: a, type: 'blocks' })).toBe('bad_input');
    expect(await fails(A, 'tasks.dependency.add', { from: a, to: a, type: 'relates' })).toBe('bad_input');
    await run(A, 'tasks.dependency.add', { from: c, to: a, type: 'relates' });
    expect((await task(a)).deps).toEqual([{ type: 'blocks', taskId: b }]);
    await run(A, 'tasks.dependency.remove', { from: a, to: b, type: 'blocks' });
    expect((await task(a)).deps).toEqual([]);
  });
});

describe('Trash (T5)', () => {
  it('a subtree goes to Trash under one deleted_at and comes back with it; an earlier trashed child stays', async () => {
    const { id: root } = await run(A, 'tasks.task.create', { title: 'Trash root', projectId: GEN });
    const { id: kid } = await run(A, 'tasks.task.create', { title: 'Trash kid', parentId: root });
    const { id: grandkid } = await run(A, 'tasks.task.create', { title: 'Trash grandkid', parentId: kid });
    const { id: early } = await run(A, 'tasks.task.create', { title: 'Trashed earlier', parentId: root });
    await run(A, 'tasks.task.delete', { id: early });
    await run(A, 'tasks.task.delete', { id: root });
    const at = (await sys.admin.query(`select id, deleted_at::text as d from mod_tasks.task where id = any($1)`, [[root, kid, grandkid, early]])).rows;
    const byId = new Map(at.map((r) => [r.id, r.d as string]));
    expect(byId.get(kid)).toBe(byId.get(root));
    expect(byId.get(grandkid)).toBe(byId.get(root));
    expect(byId.get(early)).not.toBe(byId.get(root));
    expect(await visibleTo(DEV.alex, grandkid)).toBe(false);
    await run(A, 'tasks.task.restore', { id: root });
    for (const id of [root, kid, grandkid]) expect((await entity(id)).deleted).toBe(false);
    expect((await entity(early)).deleted).toBe(true);
    // a subtask restored while its parent is in Trash is lifted to the top
    await run(A, 'tasks.task.delete', { id: root });
    await run(A, 'tasks.task.restore', { id: kid });
    expect(await task(kid)).toMatchObject({ parentId: null });
    expect((await entity(grandkid)).deleted).toBe(false);
    expect((await entity(root)).deleted).toBe(true);
  });
});

describe('workflow (T4)', () => {
  it('setWorkflow: a removed status moves its tasks by remap or by category; a recategorised one updates them', async () => {
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Flow', key: 'FLOW', preset: 'team' });
    const wf = ((await entity(p)).data as unknown as ProjectData).statuses;
    const by = (n: string) => wf.find((s) => s.name === n)!.id;
    const { id: inReview } = await run(A, 'tasks.task.create', { title: 'Flow review', projectId: p, statusId: by('In review') });
    const { id: backlog } = await run(A, 'tasks.task.create', { title: 'Flow backlog', projectId: p, statusId: by('Backlog') });
    const { id: doing } = await run(A, 'tasks.task.create', { title: 'Flow doing', projectId: p, statusId: by('In progress') });
    const shipped = randomUUID();
    await run(A, 'tasks.project.setWorkflow', {
      id: p,
      statuses: [
        { id: by('To do'), name: 'To do', category: 'todo' },
        { id: by('In progress'), name: 'In progress', category: 'doing', wipLimit: 4 },
        { id: shipped, name: 'Shipped', category: 'done' },
        { id: by('Done'), name: 'Done', category: 'done' },
      ],
      remap: { [by('In review')]: shipped },
    });
    const after = ((await entity(p)).data as unknown as ProjectData).statuses;
    expect(after.map((s) => s.name)).toEqual(['To do', 'In progress', 'Shipped', 'Done']);
    expect(await task(inReview)).toMatchObject({ statusId: shipped, category: 'done' });
    expect((await task(inReview)).completedAt).not.toBeNull();
    expect(await task(backlog)).toMatchObject({ statusId: by('To do'), category: 'todo' });
    expect((await task(doing)).statusId).toBe(by('In progress'));
    expect(await fails(A, 'tasks.project.setWorkflow', { id: p, statuses: [{ name: 'Only', category: 'todo' }, { name: 'Also', category: 'doing' }] })).toBe('bad_input');
    // the checkbox: done → the first Done status, reopen → the first To do
    await run(A, 'tasks.task.complete', { id: doing, done: true });
    expect((await task(doing)).statusId).toBe(shipped);
    await run(A, 'tasks.task.complete', { id: doing, done: false });
    expect((await task(doing)).statusId).toBe(by('To do'));
  });
});

describe('activity', () => {
  it('records create, status, assignee, dates, project, parent, trash and duplicates; readable only by who sees the task', async () => {
    const { id: other } = await run(A, 'tasks.task.create', { title: 'Original', projectId: GEN });
    const { id } = await run(A, 'tasks.task.create', { title: 'History', projectId: GEN });
    await run(A, 'tasks.task.update', { id, assigneeId: DEV.maria, dueOn: '2026-10-01' });
    await run(A, 'tasks.task.complete', { id, done: true });
    await run(A, 'tasks.task.update', { id, projectId: null });
    await run(A, 'tasks.task.update', { id, parentId: null });
    await run(A, 'tasks.task.delete', { id });
    await run(A, 'tasks.task.restore', { id });
    await run(A, 'tasks.task.update', { id, projectId: GEN });
    await run(A, 'tasks.task.markDuplicate', { id, of: other });
    const list = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'tasks.task.activity', input: { taskId: id } })) as Array<{ kind: string; via: string; actorId: string }>;
    expect(list.map((a) => a.kind)).toEqual(['created', 'assignee', 'dates', 'status', 'project', 'deleted', 'restored', 'project', 'status', 'duplicate']);
    expect(list.every((a) => a.via === 'user' && a.actorId === DEV.alex)).toBe(true);
    const { id: secret } = await run(A, 'tasks.task.create', { title: 'Nobody else' });
    await expect(sys.k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'tasks.task.activity', input: { taskId: secret } })).rejects.toMatchObject({ code: 'not_found' });
    // AI is attributed
    const { id: byAi } = (await sys.k.execute({ ...A, source: 'ai', command: 'tasks.task.create', input: { title: 'By AI' } })).result as { id: string };
    const ai = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'tasks.task.activity', input: { taskId: byAi } })) as Array<{ via: string }>;
    expect(ai[0]!.via).toBe('ai');
    expect((await task(byAi)).source).toBe('ai');
  });

  it('records the edits of title, description (a ticked checklist item by name), priority, labels, repeat and milestone', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Edits', projectId: GEN, description: '- [ ] one\n- [ ] two' });
    const { id: red } = await run(A, 'tasks.label.create', { name: `red-${id.slice(0, 6)}` });
    await run(A, 'tasks.task.update', { id, title: 'Edits, renamed' });
    await run(A, 'tasks.task.update', { id, title: 'Edits, renamed' }); // no change — no record
    await run(A, 'tasks.task.update', { id, description: '- [x] one\n- [ ] two' });
    await run(A, 'tasks.task.update', { id, description: 'Rewritten' });
    await run(A, 'tasks.task.update', { id, priority: 'high' });
    await run(A, 'tasks.task.update', { id, labelIds: [red] });
    await run(A, 'tasks.task.update', { id, labelIds: [] });
    await run(A, 'tasks.task.update', { id, recurrence: 'FREQ=WEEKLY;BYDAY=MO' });
    await run(A, 'tasks.task.update', { id, milestone: true });
    const list = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'tasks.task.activity', input: { taskId: id } })) as Array<{ kind: string; payload: Record<string, unknown> }>;
    const edits = list.filter((a) => a.kind !== 'created' && a.kind !== 'dates');
    expect(edits.map((a) => [a.kind, a.payload])).toEqual([
      ['title', { from: 'Edits', to: 'Edits, renamed' }],
      ['description', { ticked: true, item: 'one' }],
      ['description', { edited: true }],
      ['priority', { from: null, to: 'high' }],
      ['labels', { added: [`red-${id.slice(0, 6)}`], removed: [] }],
      ['labels', { added: [], removed: [`red-${id.slice(0, 6)}`] }],
      ['repeat', { from: null, to: 'FREQ=WEEKLY;BYDAY=MO' }],
      ['milestone', { on: true }],
    ]);
  });
});

describe('undo of every command (ADR 0016 §4): the snapshot after undo equals the one before', () => {
  it('tasks.project.create / update / setWorkflow / duplicate / delete / restore', async () => {
    await undoRoundTrip(A, [{ command: 'tasks.project.create', input: { name: 'Undo me', key: 'UNDO' } }]);
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Undo base', key: 'UNB', preset: 'team' });
    const t1 = (await run(A, 'tasks.task.create', { title: 'Undo base task', projectId: p })).id as string;
    await run(A, 'tasks.task.create', { title: 'Undo base sub', parentId: t1 });
    await undoRoundTrip(A, [{ command: 'tasks.project.update', input: { id: p, name: 'Renamed', color: 10, isPrivate: true, archived: true, development: true } }]);
    const wf = ((await entity(p)).data as unknown as ProjectData).statuses;
    await run(A, 'tasks.task.update', { id: t1, statusId: wf.find((s) => s.name === 'In review')!.id });
    const t2 = (await run(A, 'tasks.task.create', { title: 'Undo base doing', projectId: p, statusId: wf.find((s) => s.name === 'In progress')!.id })).id as string;
    await undoRoundTrip(
      A,
      [
        {
          command: 'tasks.project.setWorkflow',
          input: {
            id: p,
            statuses: [
              { name: 'Open', category: 'todo' },
              { id: wf.find((s) => s.name === 'Done')!.id, name: 'Closed', category: 'done' },
              { id: wf.find((s) => s.name === 'In progress')!.id, name: 'In progress', category: 'done' },
            ],
          },
        },
      ],
      async () => {
        expect((await task(t1)).category).toBe('todo'); // In review removed → no doing left → the first todo
        expect((await task(t2)).category).toBe('done'); // In progress recategorised
        expect((await task(t2)).completedAt).not.toBeNull();
      },
    );
    await undoRoundTrip(A, [{ command: 'tasks.project.duplicate', input: { id: p } }]);
    await undoRoundTrip(A, [{ command: 'tasks.project.delete', input: { id: p } }]);
    await run(A, 'tasks.project.delete', { id: p });
    await undoRoundTrip(A, [{ command: 'tasks.project.restore', input: { id: p } }]);
  });

  it('a subtask ranked before its parent: the undo of a project cascade reverts both, no conflict', async () => {
    // The tie of the flake made explicit: a subtask shares rank a0 with its parent and the order fell either way; ranked
    // below it, a rank-ordered journal reverted the parent first and its republished subtree read as someone's edit.
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Undo order', key: 'UOR', preset: 'team' });
    const parent = (await run(A, 'tasks.task.create', { title: 'Undo order parent', projectId: p })).id as string;
    const kid = (await run(A, 'tasks.task.create', { title: 'Undo order kid', parentId: parent })).id as string;
    await run(A, 'tasks.task.update', { id: parent, rank: 'a5' });
    expect((await task(kid)).rank < (await task(parent)).rank).toBe(true);
    const wf = ((await entity(p)).data as unknown as ProjectData).statuses;
    const todo = (await task(parent)).statusId; // the first status of the team workflow, where both start
    expect((await task(kid)).statusId).toBe(todo);
    const statuses = [{ name: 'Open', category: 'todo' as const }, ...wf.filter((s) => s.id !== todo).map((s) => ({ id: s.id, name: s.name, category: s.category }))];
    await undoRoundTrip(A, [{ command: 'tasks.project.setWorkflow', input: { id: p, statuses } }], async () => {
      expect((await task(parent)).statusId).not.toBe(todo);
      expect((await task(kid)).statusId).not.toBe(todo);
    });
    await undoRoundTrip(A, [{ command: 'tasks.project.update', input: { id: p, isPrivate: true, memberIds: [] } }], async () => {
      expect((await entity(kid)).audience).toEqual([DEV.alex]);
    });
  });

  it('tasks.task.create (with a new label) / update / complete / follow / duplicate / markDuplicate', async () => {
    const parent = await T('Undo parent');
    await undoRoundTrip(A, [{ command: 'tasks.task.create', input: { title: 'Undo created', parentId: parent, newLabels: ['undo-label'], priority: 'high' } }]);
    const id = await T('Undo changed', { assigneeId: DEV.maria, dueOn: '2026-10-02' });
    const { id: lbl } = await run(A, 'tasks.label.create', { name: 'undo-existing' });
    await undoRoundTrip(A, [
      { command: 'tasks.task.update', input: { id, title: 'Changed', description: 'text', priority: 'urgent', assigneeId: DEV.alex, startOn: '2026-09-30', startTime: '09:30', dueOn: null, labelIds: [lbl], milestone: true, category: 'done' } },
    ]);
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id, parentId: parent } }]);
    await undoRoundTrip(A, [{ command: 'tasks.task.complete', input: { id, done: true } }]);
    await undoRoundTrip(G, [{ command: 'tasks.task.follow', input: { id, on: true } }]);
    const sub = (await run(A, 'tasks.task.create', { title: 'Undo dup child', parentId: id })).id as string;
    void sub;
    await undoRoundTrip(A, [{ command: 'tasks.task.duplicate', input: { id } }]);
    const orig = await T('Undo original');
    await run(M, 'tasks.task.follow', { id, on: true });
    await undoRoundTrip(A, [{ command: 'tasks.task.markDuplicate', input: { id, of: orig } }], async () => {
      expect((await task(id)).category).toBe('cancelled');
      expect((await task(orig)).watcherIds).toContain(DEV.maria);
    });
  });

  it('moving to another project: keys, aliases and statuses of the subtree come back', async () => {
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Undo move', key: 'UMV', preset: 'team' });
    const root = await T('Undo mover');
    const kid = (await run(A, 'tasks.task.create', { title: 'Undo mover kid', parentId: root })).id as string;
    await run(A, 'tasks.task.create', { title: 'Undo mover grandkid', parentId: kid });
    const key = (await task(root)).key;
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: root, projectId: p } }], async () => expect((await task(root)).key).toMatch(/^UMV-/));
    expect((await task(root)).key).toBe(key);
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: root, projectId: null } }]);
    // private without a project → the assignee change of a loose root republishes the tree; undo restores audiences
    await run(A, 'tasks.task.update', { id: root, projectId: null });
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: root, assigneeId: DEV.maria } }], async () => expect(await visibleTo(DEV.maria, kid)).toBe(true));
    expect(await visibleTo(DEV.maria, kid)).toBe(false);
  });

  it('tasks.task.delete / restore of a subtree, purge (cannot be undone)', async () => {
    const root = await T('Undo trash');
    const kid = (await run(A, 'tasks.task.create', { title: 'Undo trash kid', parentId: root })).id as string;
    await run(A, 'tasks.task.create', { title: 'Undo trash grandkid', parentId: kid });
    await undoRoundTrip(A, [{ command: 'tasks.task.delete', input: { id: root } }]);
    await run(A, 'tasks.task.delete', { id: root });
    await undoRoundTrip(A, [{ command: 'tasks.task.restore', input: { id: root } }]);
    // purge is final: the undo has nothing to bring back and says so by leaving it gone
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.purge', input: { id: root } }] });
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.undone).toEqual([]);
    expect((await sys.admin.query(`select 1 from mod_tasks.task where id = $1`, [root])).rowCount).toBe(0);
  });

  it('tasks.dependency.add / remove and tasks.label.create / update / delete / restore', async () => {
    const a = await T('Undo dep A');
    const b = await T('Undo dep B');
    await undoRoundTrip(A, [{ command: 'tasks.dependency.add', input: { from: a, to: b, type: 'blocks' } }]);
    await run(A, 'tasks.dependency.add', { from: a, to: b, type: 'relates' });
    await undoRoundTrip(A, [{ command: 'tasks.dependency.remove', input: { from: a, to: b, type: 'relates' } }]);
    await undoRoundTrip(A, [{ command: 'tasks.label.create', input: { name: 'undo-new' } }]);
    const { id: l } = await run(A, 'tasks.label.create', { name: 'undo-l', color: 5 });
    await undoRoundTrip(A, [{ command: 'tasks.label.update', input: { id: l, name: 'undo-l2', color: 50 } }]);
    await undoRoundTrip(A, [{ command: 'tasks.label.delete', input: { id: l } }]);
    await run(A, 'tasks.label.delete', { id: l });
    await undoRoundTrip(A, [{ command: 'tasks.label.restore', input: { id: l } }]);
  });

  it('a bulk batch (three tasks → urgent) is one undo', async () => {
    const ids = [await T('Bulk 1'), await T('Bulk 2'), await T('Bulk 3')];
    await undoRoundTrip(
      A,
      ids.map((id) => ({ command: 'tasks.task.update', input: { id, priority: 'urgent' } })),
      async () => {
        for (const id of ids) expect((await task(id)).priority).toBe('urgent');
      },
    );
  });
});

describe('the demo seed (KOLES_SEED=1)', () => {
  it('Acme: General + Web (team workflow) with subtasks, labels, priorities and a blocking link; Globex: one project; idempotent', async () => {
    await seedDev(sys.cfg.adminUrl, sys.k, sys.k.moduleNames, { demo: true });
    await seedDev(sys.cfg.adminUrl, sys.k, sys.k.moduleNames, { demo: true }); // a restart of the dev server
    const all = [...(await graph()).entries()].filter(([, e]) => !e.deleted).map(([id, e]) => ({ id, ...e }));
    const web = all.find((e) => e.data.key === 'WEB' && (e.data as unknown as ProjectData).statuses)!;
    expect((web.data as unknown as ProjectData).statuses.map((s) => s.name)).toEqual(['Backlog', 'To do', 'In progress', 'In review', 'Done', 'Cancelled']);
    const inWeb = all.filter((e) => (e.data as unknown as TaskData).projectId === web.id && e.data.key); // tasks (a template has a projectId too)
    expect(inWeb.length).toBe(7);
    expect(inWeb.map((e) => (e.data as unknown as TaskData).key).toSorted()).toEqual(['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4', 'WEB-5', 'WEB-6', 'WEB-7']);
    // L5a-2: a series every weekday with Alex's reminder, the "Bug report" template (3 subtasks), the view "My open in Web"
    const standup = inWeb.find((e) => e.title === 'Check the error dashboard')!;
    expect((standup.data as unknown as TaskData).recurrence).toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(all.filter((e) => e.data.taskId === standup.id)).toEqual([expect.objectContaining({ title: 'Reminder', audience: [DEV.alex], data: expect.objectContaining({ personId: DEV.alex, firedAt: null }) })]);
    const bug = all.find((e) => e.title === 'Bug report')!;
    expect((bug.data.subtasks as unknown[]).length).toBe(3);
    expect(all.find((e) => e.title === 'My open in Web')).toMatchObject({ audience: [DEV.alex], data: { scope: web.id, query: { assignees: ['me'] } } });
    expect(inWeb.find((e) => e.title === 'Write the landing copy')!.data.statusId).toBe((web.data as unknown as ProjectData).statuses.find((s) => s.name === 'In review')!.id);
    const launch = inWeb.find((e) => e.title === 'Launch the new website')!;
    expect((launch.data as unknown as TaskData).priority).toBe('high');
    expect(inWeb.some((e) => (e.data as unknown as TaskData).deps.some((d) => d.type === 'blocks'))).toBe(true);
    expect(inWeb.some((e) => (e.data as unknown as TaskData).parentId)).toBe(true);
    expect(inWeb.find((e) => e.title === 'Fix the signup form on Safari')!.data).toMatchObject({ category: 'doing', priority: 'urgent' });
    expect(all.filter((e) => e.title === 'frontend' || e.title === 'design')).toHaveLength(2);
    expect(all.filter((e) => e.title === 'Book the team offsite')).toHaveLength(1);
    const globex = [...(await graph(DEV.globex)).values()];
    expect(globex.filter((e) => e.data.key && (e.data as unknown as ProjectData).statuses)).toHaveLength(1);
    expect(globex.filter((e) => (e.data as unknown as TaskData).statusId)).toHaveLength(0);
  });
});
