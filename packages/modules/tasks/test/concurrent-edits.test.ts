/**
 * Two people editing one task at the same time (docs/concurrent-edits.md): nothing a person saved is lost without anyone
 * being told. A save that names the version it was made from (`expectedVersion`) is refused with 409 `version_conflict`
 * and the current values when what it changes was changed since; commands that touch different things all survive.
 *
 * The races are made certain, not likely: see `together` in the harness.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL, KolesError, type Source, type VersionConflict } from '@koles/core';
import tasks from '../src/server.ts';
import type { TaskData } from '../src/shared.ts';
import { boot, client, together as race, until, type Jar } from '../../../core/kernel/test/harness.ts';

const pg = createRequire(new URL('../../../core/kernel/package.json', import.meta.url))('pg') as { Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(sql: string, args?: unknown[]): Promise<unknown>; end(): Promise<void> } };

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let GEN: string;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };

const exec = (who: Who, command: string, input: unknown, expectedVersion?: number) => sys.k.execute({ ...who, command, input, expectedVersion });
// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown, expectedVersion?: number): Promise<any> => (await exec(who, command, input, expectedVersion)).result;
const newTask = async (extra: Record<string, unknown> = {}) => (await run(A, 'tasks.task.create', { title: 'Shared', projectId: GEN, ...extra })).id as string;
const entity = async (id: string) => (await sys.admin.query(`select title, data, version, field_versions from core.entity where id = $1`, [id])).rows[0] as { title: string; data: TaskData; version: number; field_versions: Record<string, number> };
const task = async (id: string) => (await entity(id)).data;
const version = async (id: string) => (await entity(id)).version;
/** The refusal of a command, or a failure when it went through. */
const refused = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof KolesError)) throw e ?? new Error('unexpectedly succeeded');
  return { code: e.code, details: e.details as VersionConflict };
};
const together = (...commands: Array<() => Promise<unknown>>) => race(sys, DEV.acme, ...commands);
const ok = (rs: Array<PromiseSettledResult<unknown>>) => expect(rs.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(rs.map(() => 'ok'));

beforeAll(async () => {
  sys = await boot('koles_test_tasks_concurrent', [tasks], { events: false });
  web = client(sys.k);
  alex = await web.signIn(DEV_EMAIL.alex);
  maria = await web.signIn(DEV_EMAIL.maria);
  GEN = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id;
});
afterAll(async () => {
  await web?.close();
  await sys?.close();
});

const save = (jar: Jar, id: string, description: string, expectedVersion?: number) =>
  web.json(jar, 'POST', '/v1/batch', { txId: randomUUID(), steps: [{ command: 'tasks.task.update', input: { id, description }, ...(expectedVersion !== undefined && { expectedVersion }) }] }, 'acme');
const load = async (jar: Jar, id: string) => (await web.json(jar, 'GET', `/v1/entities/${id}`, undefined, 'acme')).body.entity as { version: number; data: TaskData };

describe('two people load v1 of a description and both save', () => {
  it('the second save is refused with the text as it is now, and the first person’s text stays', async () => {
    const id = await newTask({ description: 'Draft' });
    const v1 = (await load(alex, id)).version;
    expect((await load(maria, id)).version).toBe(v1);
    const first = await save(alex, id, 'Draft\nAlex’s paragraph', v1);
    expect(first.status).toBe(200);
    expect(first.body.versions).toEqual({ [id]: v1 + 1 });
    const second = await save(maria, id, 'Draft\nMaria’s paragraph', v1);
    expect((await task(id)).description).toBe('Draft\nAlex’s paragraph');
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'version_conflict',
      details: { step: 0, details: { id, type: 'tasks.task', expectedVersion: v1, currentVersion: v1 + 1, fields: ['description'], current: { description: 'Draft\nAlex’s paragraph' } } },
    });
    // Maria has seen Alex’s text and keeps hers: the version she saw
    expect((await save(maria, id, 'Draft\nBoth paragraphs', second.body.error.details.details.currentVersion)).status).toBe(200);
    expect((await task(id)).description).toBe('Draft\nBoth paragraphs');
  });

  it('a client that names no version still writes last (backward compatible)', async () => {
    const id = await newTask({ description: 'Draft' });
    expect((await save(alex, id, 'Alex')).status).toBe(200);
    expect((await save(maria, id, 'Maria')).status).toBe(200);
    expect((await task(id)).description).toBe('Maria');
  });

  it('at the very same moment: one is saved, the other is refused', async () => {
    const id = await newTask({ description: 'Draft' });
    const v = await version(id);
    const rs = await together(() => run(A, 'tasks.task.update', { id, description: 'Alex' }, v), () => run(M, 'tasks.task.update', { id, description: 'Maria' }, v));
    expect(rs).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'version_conflict', details: { current: { description: 'Alex' } } } }]);
    expect((await task(id)).description).toBe('Alex');
    expect(await version(id)).toBe(v + 1); // the refused one left nothing behind
  });

  it('the same text twice, or a change of another field, is not a conflict', async () => {
    const id = await newTask({ description: 'Draft' });
    const v = await version(id);
    await run(A, 'tasks.task.update', { id, priority: 'high' }, v);
    await run(M, 'tasks.task.update', { id, description: 'Maria' }, v);
    await run(A, 'tasks.task.update', { id, description: 'Maria' }, v);
    expect(await task(id)).toMatchObject({ priority: 'high', description: 'Maria' });
    expect(await refused(run(A, 'tasks.task.update', { id, priority: 'low', description: 'Alex' }, v))).toMatchObject({ code: 'version_conflict', details: { fields: ['priority', 'description'].toSorted((a, b) => (a < b ? 1 : -1)) } });
  });

  it('two steps of one batch made from one version do not stand in each other’s way', async () => {
    const id = await newTask();
    const v = await version(id);
    const steps = ['First', 'Second'].map((description) => ({ command: 'tasks.task.update', input: { id, description }, expectedVersion: v }));
    const b = await sys.k.executeBatch({ ...A, steps });
    expect(b.versions).toEqual({ [id]: v + 2 });
    expect((await task(id)).description).toBe('Second');
  });

  it('a retried batch gives the same versions; a conflict anywhere rolls the whole batch back', async () => {
    const [a, b] = [await newTask(), await newTask({ description: 'Draft' })];
    const [va, vb] = [await version(a), await version(b)];
    const body = { txId: randomUUID(), steps: [{ command: 'tasks.task.update', input: { id: a, title: 'One' }, expectedVersion: va }] };
    const first = await web.json(alex, 'POST', '/v1/batch', body, 'acme');
    const again = await web.json(alex, 'POST', '/v1/batch', body, 'acme');
    expect(again.body).toMatchObject({ replayed: true, versions: first.body.versions });
    await run(M, 'tasks.task.update', { id: b, description: 'Maria' });
    const steps = [
      { command: 'tasks.task.update', input: { id: a, title: 'Two' }, expectedVersion: va + 1 },
      { command: 'tasks.task.update', input: { id: b, description: 'Alex' }, expectedVersion: vb },
    ];
    expect((await refused(sys.k.executeBatch({ ...A, steps }))).details).toMatchObject({ step: 1, details: { id: b } });
    expect((await entity(a)).title).toBe('One');
  });
});

const update = (id: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => web.json(alex, 'POST', '/v1/commands/tasks.task.update', { input: { id, title: randomUUID() }, ...body }, 'acme', headers);

describe('one command over HTTP: expectedVersion in the body or If-Match', () => {
  it('the ETag of an object is what If-Match takes', async () => {
    const id = await newTask();
    const etag = (await web.call(alex, 'GET', `/v1/entities/${id}`, undefined, 'acme')).headers.get('etag')!;
    const first = await update(id, {}, { 'if-match': etag });
    expect(first).toMatchObject({ status: 200, body: { version: (await version(id)) } });
    expect(await update(id, {}, { 'if-match': etag })).toMatchObject({ status: 409, body: { error: { code: 'version_conflict', details: { fields: ['title'], current: { title: (await entity(id)).title } } } } });
    expect((await update(id, { expectedVersion: first.body.version })).status).toBe(200);
    expect((await update(id, {}, { 'if-match': '*' })).status).toBe(200);
  });
  it('a version that is not one is a bad request, never ignored', async () => {
    const id = await newTask();
    for (const [body, headers] of [[{}, { 'if-match': '"abc"' }], [{}, { 'if-match': '"1", "2"' }], [{ expectedVersion: '1' }, {}], [{ expectedVersion: 0 }, {}], [{ expectedVersion: 1 }, { 'if-match': '"2"' }]] as Array<[Record<string, unknown>, Record<string, string>]>)
      expect(await update(id, body, headers)).toMatchObject({ status: 400, body: { error: { code: 'bad_input' } } });
    expect((await web.json(alex, 'POST', '/v1/commands/tasks.task.create', { input: { title: 'No object yet' }, expectedVersion: 1 }, 'acme')).status).toBe(400);
  });
  it('an Idempotency-Key retry of an applied change is its result, not a conflict with itself', async () => {
    const id = await newTask();
    const v = await version(id);
    const body = { input: { id, title: 'Once' }, expectedVersion: v };
    const post = () => web.json(alex, 'POST', '/v1/commands/tasks.task.update', body, 'acme', { 'idempotency-key': `k-${id}` });
    expect((await post()).status).toBe(200);
    expect(await post()).toMatchObject({ status: 200, body: { replayed: true } });
  });
});

describe('what a version protects besides the fields of an update', () => {
  it('a deletion: any newer change stands in its way', async () => {
    const id = await newTask();
    const v = await version(id);
    await run(M, 'tasks.task.update', { id, description: 'Do not delete this' });
    expect(await refused(run(A, 'tasks.task.delete', { id }, v))).toMatchObject({ code: 'version_conflict', details: { fields: ['description'], current: { description: 'Do not delete this' } } });
    await run(A, 'tasks.task.delete', { id }, v + 1);
  });
  it('a version from the future (the server was restored from a backup) is a conflict', async () => {
    const id = await newTask();
    expect((await refused(run(A, 'tasks.task.update', { id, title: 'x' }, 99))).details).toMatchObject({ expectedVersion: 99, currentVersion: await version(id) });
  });
  it('an object written before the upgrade: a version older than its first write since is a conflict, the current one is not', async () => {
    const id = await newTask();
    await run(A, 'tasks.task.update', { id, title: 'Two' });
    await sys.admin.query(`update core.entity set field_versions = '{}' where id = $1`, [id]);
    const v = await version(id);
    expect((await refused(run(A, 'tasks.task.update', { id, description: 'x' }, v - 1))).code).toBe('version_conflict');
    await run(A, 'tasks.task.update', { id, description: 'x' }, v);
    expect((await entity(id)).field_versions).toEqual({ '*': v, description: v + 1, '@': v + 1 });
  });
  it('a server of the release before, running next to this one, changes a text without a record of it: the next save from an old version is refused', async () => {
    const id = await newTask({ description: 'Draft' });
    const v = await version(id);
    await sys.admin.query(`update core.entity set version = version + 1, data = jsonb_set(data, '{description}', '"By the old release"') where id = $1`, [id]);
    expect(await refused(run(A, 'tasks.task.update', { id, description: 'Alex' }, v))).toMatchObject({ code: 'version_conflict', details: { currentVersion: v + 1, current: { description: 'By the old release' } } });
    await run(A, 'tasks.task.update', { id, title: 'Mine' }, v + 1);
    expect((await entity(id)).field_versions).toMatchObject({ '*': v + 1, '@': v + 2 });
  });
  it('an object made by an earlier step of the same batch: any version will do, nobody else has seen it', async () => {
    for (const expectedVersion of [1, 7, undefined]) {
      const id = randomUUID();
      const steps = [
        { command: 'tasks.task.create', input: { id, title: 'New', projectId: GEN } },
        { command: 'tasks.task.update', input: { id, description: 'Text' }, expectedVersion },
        { command: 'tasks.task.follow', input: { id, on: true }, expectedVersion },
      ];
      await sys.k.executeBatch({ ...A, steps });
      expect((await task(id)).description).toBe('Text');
    }
    // but a version of an object that is not there at all is of other data
    await expect(run(A, 'tasks.task.create', { id: randomUUID(), title: 'New', projectId: GEN }, 3)).rejects.toThrow(KolesError);
  });
  it('an object the person no longer sees is absent, its values are not told', async () => {
    const id = (await run(A, 'tasks.task.create', { title: 'Private', assigneeId: DEV.maria })).id as string;
    const v = await version(id);
    const rs = await together(() => run(A, 'tasks.task.update', { id, assigneeId: null, description: 'Secret' }), () => run(M, 'tasks.task.update', { id, description: 'Maria' }, v));
    const lost = (rs[1] as PromiseRejectedResult).reason as KolesError;
    expect({ code: lost.code, details: lost.details }).toEqual({ code: 'not_found', details: undefined });
  });
  it('an undo that meets a change made at that moment leaves that object and undoes the rest', async () => {
    const [id, other] = [await newTask({ description: 'Draft' }), await newTask({ description: 'Draft' })];
    const { txId } = await sys.k.executeBatch({ ...A, steps: [other, id].map((x) => ({ command: 'tasks.task.update', input: { id: x, description: 'Alex' } })) });
    const [edit, undo] = await together(() => run(M, 'tasks.task.update', { id, description: 'Alex and Maria' }), () => sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId }));
    expect(edit!.status).toBe('fulfilled');
    expect(undo).toMatchObject({ status: 'fulfilled', value: { undone: [{ id: other }], conflicts: [{ id, reason: 'changed after it was applied' }] } });
    expect((await task(id)).description).toBe('Alex and Maria');
    expect((await task(other)).description).toBe('Draft');
  });
});

describe('commands that touch different things of one task at the same moment all survive (READ COMMITTED)', () => {
  it('priority and assignee', async () => {
    const id = await newTask();
    ok(await together(() => run(A, 'tasks.task.update', { id, priority: 'high' }), () => run(M, 'tasks.task.update', { id, assigneeId: DEV.maria })));
    expect(await task(id)).toMatchObject({ priority: 'high', assigneeId: DEV.maria });
  });
  it('title and description', async () => {
    const id = await newTask();
    ok(await together(() => run(A, 'tasks.task.update', { id, title: 'New title' }), () => run(M, 'tasks.task.update', { id, description: 'New text' })));
    expect(await task(id)).toMatchObject({ title: 'New title', description: 'New text' });
  });
  it('the start date and the due date', async () => {
    const id = await newTask();
    ok(await together(() => run(A, 'tasks.task.update', { id, startOn: '2026-10-05' }), () => run(M, 'tasks.task.update', { id, dueOn: '2026-10-09' })));
    expect(await task(id)).toMatchObject({ startOn: '2026-10-05', dueOn: '2026-10-09' });
  });
  it('two people start following', async () => {
    const id = await newTask();
    await run(A, 'tasks.task.update', { id, watcherIds: [] });
    ok(await together(() => run(A, 'tasks.task.follow', { id, on: true }), () => run(M, 'tasks.task.follow', { id, on: true })));
    expect((await task(id)).watcherIds).toEqual([DEV.alex, DEV.maria].toSorted());
  });
  it('a label each', async () => {
    const [a, b, c] = await Promise.all(['one', 'two', 'three'].map(async (name) => (await run(A, 'tasks.label.create', { name })).id as string));
    const id = await newTask({ labelIds: [c] });
    ok(await together(() => run(A, 'tasks.task.update', { id, addLabelIds: [a] }), () => run(M, 'tasks.task.update', { id, addLabelIds: [b], removeLabelIds: [c] })));
    expect((await task(id)).labelIds).toEqual([a!, b!].toSorted((x, y) => (x < y ? -1 : 1)));
    expect((await refused(run(A, 'tasks.task.update', { id, labelIds: [a!], addLabelIds: [b!] }))).code).toBe('bad_input');
  });
  it('labels added a few at a time stay within the limit of one request', async () => {
    const labels: string[] = [];
    for (let i = 0; i < 51; i++) labels.push((await run(A, 'tasks.label.create', { name: `many ${i}` })).id as string);
    const id = await newTask({ labelIds: labels.slice(0, 49) });
    await run(A, 'tasks.task.update', { id, addLabelIds: [labels[49]!] });
    expect((await refused(run(A, 'tasks.task.update', { id, addLabelIds: [labels[50]!] }))).code).toBe('bad_input');
    await run(A, 'tasks.task.update', { id, addLabelIds: [labels[50]!], removeLabelIds: [labels[0]!] });
    expect((await task(id)).labelIds).toHaveLength(50);
  });
  it('a bulk edit and an edit of one of its tasks: Postgres breaks the deadlock, the command it chose runs again', async () => {
    const [a, b] = [await newTask(), await newTask()];
    const steps = [a, b].map((id) => ({ command: 'tasks.task.update', input: { id, priority: 'high' } }));
    ok(await together(() => sys.k.executeBatch({ ...A, steps }), () => run(M, 'tasks.task.update', { id: b, description: 'Maria' })));
    expect(await task(a)).toMatchObject({ priority: 'high' });
    expect(await task(b)).toMatchObject({ priority: 'high', description: 'Maria' });
  });
  it('the same when Postgres chooses the bulk edit: it wants the task only after the single edit has waited for a while', async () => {
    const [a, held, b] = [await newTask(), await newTask(), await newTask()];
    const waiting = async (n: number) => until(async () => (await sys.admin.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0].n === n, 8000, 5);
    const gate = new pg.Client({ connectionString: sys.cfg.adminUrl });
    await gate.connect();
    try {
      await gate.query('begin');
      await gate.query(`select 1 from mod_tasks.task where id = $1 for update`, [held]);
      const bulk = sys.k.executeBatch({ ...A, steps: [a, held, b].map((id) => ({ command: 'tasks.task.update', input: { id, priority: 'high' } })) });
      await waiting(1); // it holds the space's counter and waits for the gate
      const single = run(M, 'tasks.task.update', { id: b, description: 'Maria' });
      await waiting(2);
      await new Promise((r) => setTimeout(r, 1200)); // past deadlock_timeout (1 s): the single edit has looked for a deadlock and found none
      await gate.query('commit');
      ok(await Promise.allSettled([bulk, single]));
    } finally {
      await gate.end();
    }
    expect(await task(b)).toMatchObject({ priority: 'high', description: 'Maria' });
  });
});

describe('tasks.task.check: a tick is one line, not the whole text', () => {
  const text = 'Before release\n- [ ] one\n- [ ] two\n- [x] three';
  it('two people tick different items at the same moment', async () => {
    const id = await newTask({ description: text });
    ok(await together(() => run(A, 'tasks.task.check', { id, line: 1, text: 'one', done: true }), () => run(M, 'tasks.task.check', { id, line: 2, text: 'two', done: true })));
    expect((await task(id)).description).toBe('Before release\n- [x] one\n- [x] two\n- [x] three');
  });
  it('a tick lands in the text someone else saved in between', async () => {
    const id = await newTask({ description: text });
    await run(M, 'tasks.task.update', { id, description: `A new first line\n${text}` });
    await run(A, 'tasks.task.check', { id, line: 3, text: 'three', done: false });
    expect((await task(id)).description).toBe('A new first line\nBefore release\n- [ ] one\n- [ ] two\n- [ ] three');
  });
  it('an item that is gone is a conflict; one already so is not written again', async () => {
    const id = await newTask({ description: text });
    expect((await refused(run(A, 'tasks.task.check', { id, line: 1, text: 'renamed', done: true }))).code).toBe('conflict');
    const v = await version(id);
    await run(A, 'tasks.task.check', { id, line: 3, text: 'three', done: true });
    expect(await version(id)).toBe(v);
  });
  it('the activity names the item, and the undo unticks it', async () => {
    const id = await newTask({ description: text });
    const { txId } = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.check', input: { id, line: 1, text: 'one', done: true } }] });
    const act = (await sys.k.query({ ...A, command: 'tasks.task.activity', input: { taskId: id } })) as Array<{ kind: string; payload: unknown }>;
    expect(act.at(-1)).toMatchObject({ kind: 'description', payload: { ticked: true, item: 'one' } });
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId });
    expect((await task(id)).description).toBe(text);
  });
});
