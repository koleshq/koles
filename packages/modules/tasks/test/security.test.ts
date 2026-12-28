/**
 * What one member must not be able to do to the others: take a project away from the space (`project.manage`), stop the server
 * with a key search that never ends, or leave a cycle in the tree through an undo.
 */
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, bootstrap, DEV, KolesError, moduleRole, type Source } from '@koles/core';
import tasks from '../src/server.ts';
import { MAX_PROJECTS } from '../src/commands/projects.ts';
import { isProjectKey, suggestProjectKey } from '../src/domain/keys.ts';
import { descendantIds, treeOrder } from '../src/repo.ts';
import type { ProjectData, TaskData } from '../src/shared.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Who = { tenantId: string; actorId: string; source: Source };
let sys: Awaited<ReturnType<typeof boot>>;
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' }; // the owner
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' }; // a member
const B: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // an admin here

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error('unexpectedly succeeded');
};
const data = async <T>(id: string) => (await sys.admin.query(`select data from core.entity where id = $1`, [id])).rows[0].data as T;
const sees = async (who: Who, id: string) => (await bootstrap(sys.k, who.tenantId, who.actorId)).entities.some((e) => e.id === id);
const members = async (id: string) => (await data<ProjectData>(id)).memberIds.toSorted();
const sorted = (...ids: string[]) => ids.toSorted();

beforeAll(async () => {
  sys = await boot('koles_test_tasks_security', [tasks], { events: false });
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'admin')`, [DEV.acme, DEV.bob]);
});
afterAll(() => sys?.close());

describe('project.manage: access, archive and deletion of a project', () => {
  it('a member changes none of them on someone else’s project, but still renames it and edits its workflow', async () => {
    const { id } = await run(A, 'tasks.project.create', { name: 'Shared by all' });
    expect(await fails(run(M, 'tasks.project.update', { id, isPrivate: true }))).toBe('forbidden');
    expect(await fails(run(M, 'tasks.project.update', { id, name: 'Mine now', isPrivate: true, memberIds: [DEV.maria] }))).toBe('forbidden');
    expect(await fails(run(M, 'tasks.project.update', { id, archived: true }))).toBe('forbidden');
    expect(await fails(run(M, 'tasks.project.delete', { id }))).toBe('forbidden');
    await run(M, 'tasks.project.update', { id, name: 'Renamed by Maria', color: 10, isPrivate: false, archived: false });
    expect(await data<ProjectData>(id)).toMatchObject({ name: 'Renamed by Maria', isPrivate: false, archived: false });
    expect(await sees(A, id)).toBe(true);
  });

  it('a member of a private project puts nobody out of it', async () => {
    const { id } = await run(A, 'tasks.project.create', { name: 'Private team', isPrivate: true, memberIds: [DEV.maria] });
    expect(await fails(run(M, 'tasks.project.update', { id, memberIds: [DEV.maria] }))).toBe('forbidden');
    expect(await fails(run(M, 'tasks.project.update', { id, isPrivate: false }))).toBe('forbidden');
    expect(await members(id)).toEqual(sorted(DEV.alex, DEV.maria));
  });

  it('an owner and an admin manage a project a member made; only they or its creator bring it back from Trash', async () => {
    const { id } = await run(M, 'tasks.project.create', { name: 'By Maria' });
    await run(A, 'tasks.project.update', { id, archived: true });
    await run(B, 'tasks.project.update', { id, archived: false });
    await run(B, 'tasks.project.delete', { id });
    await run(M, 'tasks.project.restore', { id });
    const { id: alexs } = await run(A, 'tasks.project.create', { name: 'By Alex' });
    await run(A, 'tasks.project.delete', { id: alexs });
    expect(await fails(run(M, 'tasks.project.restore', { id: alexs }))).toBe('forbidden');
  });

  it('a creator makes their project private and deletes it, but the owners and admins who saw it stay in', async () => {
    const { id } = await run(M, 'tasks.project.create', { name: 'Maria’s own' });
    await run(M, 'tasks.project.update', { id, isPrivate: true });
    expect(await members(id)).toEqual(sorted(DEV.alex, DEV.bob, DEV.maria));
    await run(M, 'tasks.project.update', { id, memberIds: [DEV.maria] });
    expect(await sees(A, id)).toBe(true);
    expect(await sees(B, id)).toBe(true);
    await run(B, 'tasks.project.update', { id, memberIds: [DEV.maria, DEV.bob] }); // an admin puts no owner out
    expect(await members(id)).toEqual(sorted(DEV.alex, DEV.bob, DEV.maria));
    await run(A, 'tasks.project.update', { id, memberIds: [DEV.maria, DEV.alex] }); // an owner decides about admins
    expect(await members(id)).toEqual(sorted(DEV.alex, DEV.maria));
    await run(M, 'tasks.project.delete', { id });
  });

  it('a project that was private from the start stays its members’ own', async () => {
    const { id } = await run(M, 'tasks.project.create', { name: 'Diary', isPrivate: true });
    await run(M, 'tasks.project.update', { id, memberIds: [DEV.maria] });
    expect(await members(id)).toEqual([DEV.maria]);
    expect(await sees(A, id)).toBe(false);
  });

  it('a creator undoes their own change of access', async () => {
    const { id } = await run(M, 'tasks.project.create', { name: 'Back and forth' });
    const b = await sys.k.executeBatch({ ...M, steps: [{ command: 'tasks.project.update', input: { id, isPrivate: true, archived: true } }] });
    expect((await sys.k.undo({ ...M, txId: b.txId })).conflicts).toEqual([]);
    expect(await data<ProjectData>(id)).toMatchObject({ isPrivate: false, archived: false, memberIds: [] });
  });
});

describe('project keys and their number', () => {
  it('the search for a free key goes past 999 and ends', () => {
    const taken = new Set(['WEBS', ...Array.from({ length: 998 }, (_, i) => `WEB${i + 2}`)]);
    expect(taken.has('WEB999')).toBe(true);
    const next = suggestProjectKey('Website', taken)!;
    expect(next).toBe('WE1000');
    expect(isProjectKey(next)).toBe(true);
    const everything = { has: () => true } as unknown as ReadonlySet<string>;
    expect(suggestProjectKey('Website', everything)).toBeNull();
  });

  it('create and duplicate go on when a thousand numbered keys are taken; past the limit both answer conflict', async () => {
    const { id: src } = await run(A, 'tasks.project.create', { name: 'Website' });
    const fill = (from: number, to: number, deleted: boolean) =>
      sys.admin.query(
        `insert into mod_tasks.project (id, tenant_id, key, name, created_by, deleted_at)
         select gen_random_uuid(), $1, 'WEB' || n, 'Filler', $2, case when $5 then now() end from generate_series($3::int, $4::int) n`,
        [DEV.acme, DEV.alex, from, to, deleted],
      );
    await fill(2, 999, true); // in Trash: out of the limit, their keys still taken
    expect((await run(A, 'tasks.project.create', { name: 'Website' })).key).toBe('WE1000');
    await sys.admin.query(`update mod_tasks.project set deleted_at = null where name = 'Filler'`);
    const live = async () => (await sys.admin.query(`select count(*)::int as n from mod_tasks.project where tenant_id = $1 and deleted_at is null`, [DEV.acme])).rows[0].n as number;
    expect(await live()).toBeGreaterThanOrEqual(MAX_PROJECTS);
    expect(await fails(run(A, 'tasks.project.create', { name: 'One more' }))).toBe('conflict');
    expect(await fails(run(A, 'tasks.project.duplicate', { id: src }))).toBe('conflict');
    await sys.admin.query(`delete from mod_tasks.project where name = 'Filler'`);
    expect((await run(A, 'tasks.project.duplicate', { id: src })).key).toMatch(/^WC/);
  });
});

describe('an undo keeps the tree a tree', () => {
  it('a task does not go back under a parent that is now below it', async () => {
    const parent = (await run(M, 'tasks.task.create', { title: 'Was the parent' })).id as string;
    const child = (await run(M, 'tasks.task.create', { title: 'Was the child', parentId: parent })).id as string;
    const b = await sys.k.executeBatch({ ...M, steps: [{ command: 'tasks.task.update', input: { id: child, parentId: null } }] });
    await run(M, 'tasks.task.update', { id: parent, parentId: child });
    expect(await fails(sys.k.undo({ ...M, txId: b.txId }))).toBe('conflict');
    expect((await data<TaskData>(child)).parentId).toBeNull();
    expect((await data<TaskData>(parent)).parentId).toBe(child);
    // out of the way again, the same undo goes through
    await run(M, 'tasks.task.update', { id: parent, parentId: null });
    expect((await sys.k.undo({ ...M, txId: b.txId })).conflicts).toEqual([]);
    expect((await data<TaskData>(child)).parentId).toBe(parent);
  });

  it('the recursive reads end over a cycle that is already in the table', async () => {
    const [x, y] = [randomUUID(), randomUUID()];
    await run(A, 'tasks.task.create', { id: x, title: 'Ring x' });
    await run(A, 'tasks.task.create', { id: y, title: 'Ring y', parentId: x });
    await sys.admin.query(`update mod_tasks.task set parent_id = $2 where id = $1`, [x, y]);
    await sys.db.tx(DEV.acme, DEV.alex, async (tx) => {
      await as(tx, moduleRole('tasks'));
      await tx.query(`set local statement_timeout = '3s'`);
      const db = drizzle({ client: tx });
      expect((await descendantIds(db, x)).toSorted()).toEqual(sorted(x, y));
      expect((await treeOrder(db, [x, y])).toSorted()).toEqual(sorted(x, y));
    });
  });
});
