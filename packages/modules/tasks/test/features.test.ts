/**
 * Lane L5a-2 against a real Postgres (plan §2, ADR 0013 §2–3, ADR 0017): repeating tasks (complete / update / skip,
 * one next occurrence, undo), reminders and the job `remind`, Trash (query, the job `purge-trash`, attached files),
 * templates and saved views — each new command with an undo round trip (executeBatch + undo = the graph before).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, DEV, FsBlobStore, KolesError, search, SYSTEM_ACTOR_ID, type Source } from '@koles/core';
import tasks from '../src/server.ts';
import type { BaselineData, ReminderData, TaskData, TemplateData, ViewData } from '../src/shared.ts';
import { dayIn, plusDays } from '../src/domain/dates.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const G: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // a guest in Acme for these tests
const blobRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-tasks-files-'));
const blobs = new FsBlobStore(blobRoot);

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
// oxlint-disable-next-line typescript/no-explicit-any -- query results are loosely typed on purpose here
const ask = async (who: Who, query: string, input: unknown): Promise<any> => sys.k.query({ tenantId: who.tenantId, actorId: who.actorId, command: query, input });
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
  version: number;
}
async function graph(): Promise<Map<string, Snap>> {
  const rows = (await sys.admin.query(`select id, title, state, audience, data, deleted_at, version from core.entity where tenant_id = $1 and module = 'tasks'`, [DEV.acme])).rows;
  return new Map(rows.map((r) => [r.id as string, { title: r.title, state: r.state, audience: r.audience, data: r.data, deleted: r.deleted_at !== null, version: r.version }]));
}
const entity = async (id: string) => (await graph()).get(id)!;
const task = async (id: string) => (await entity(id)).data as unknown as TaskData;
const sees = async (who: string, id: string) => (await bootstrap(sys.k, DEV.acme, who)).entities.some((e) => e.id === id);
const nextOf = async (id: string) => (await sys.admin.query(`select id, key, deleted_at from mod_tasks.task where repeat_of = $1`, [id])).rows as Array<{ id: string; key: string; deleted_at: string | null }>;

const strip = (m: Map<string, Snap>) => new Map([...m].map(([id, { version: _v, ...s }]) => [id, s]));

/** As model.test.ts: one command transaction, undone; every entity back as it was, every created one deleted. */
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

let GEN: string;
const T = async (title: string, extra: Record<string, unknown> = {}, who = A) => (await run(who, 'tasks.task.create', { title, projectId: GEN, ...extra })).id as string;

beforeAll(async () => {
  sys = await boot('koles_test_tasks_features', [tasks], { events: false, blobs });
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, DEV.bob]);
  GEN = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id;
});
afterAll(async () => {
  await sys?.close();
  fs.rmSync(blobRoot, { recursive: true, force: true });
});

describe('repeating tasks (R1–R2, ADR 0013 §2)', () => {
  it('complete creates the next occurrence: repeat_of, occurrence + 1, dates after today, subtree copied in To do, the series keeps its creator', async () => {
    const id = await T('Weekly review', { startOn: '2026-09-21', dueOn: '2026-09-22', recurrence: 'FREQ=WEEKLY;BYDAY=MO', assigneeId: DEV.maria, priority: 'high' });
    const sub = await T('Inbox zero', { parentId: id });
    await run(M, 'tasks.task.complete', { id: sub, done: true });
    await run(M, 'tasks.task.complete', { id, done: true, today: '2026-09-24' });
    const [n] = await nextOf(id);
    const next = await task(n!.id);
    expect(next).toMatchObject({ repeatOf: id, occurrence: 2, startOn: '2026-09-28', dueOn: '2026-09-29', source: 'recurrence', category: 'todo', createdBy: DEV.alex, assigneeId: DEV.maria, priority: 'high', recurrence: 'FREQ=WEEKLY;BYDAY=MO' });
    expect(next.key).not.toBe((await task(id)).key);
    const kids = (await sys.admin.query(`select id from mod_tasks.task where parent_id = $1`, [n!.id])).rows;
    expect(kids).toHaveLength(1);
    expect(await task(kids[0].id)).toMatchObject({ title: 'Inbox zero', category: 'todo', source: 'recurrence' });
    const act = await ask(A, 'tasks.task.activity', { taskId: id });
    expect(act.some((a: { kind: string; via: string; payload: { next?: string } }) => a.kind === 'recurrence' && a.via === 'recurrence' && a.payload.next === n!.id)).toBe(true);
    expect((await ask(A, 'tasks.task.activity', { taskId: n!.id }))[0]).toMatchObject({ kind: 'created', via: 'recurrence' });
  });
  it('never a second next: complete again, reopen + complete, update to Done', async () => {
    const id = await T('Water plants', { startOn: '2026-09-24', recurrence: 'FREQ=DAILY;INTERVAL=3', recurFromCompletion: true });
    await run(A, 'tasks.task.complete', { id, done: true, today: '2026-09-24' });
    expect((await task((await nextOf(id))[0]!.id)).startOn).toBe('2026-09-27'); // from completion
    await run(A, 'tasks.task.complete', { id, done: true, today: '2026-09-24' });
    await run(A, 'tasks.task.complete', { id, done: false });
    expect(await nextOf(id)).toHaveLength(1); // reopening keeps the next one
    await run(A, 'tasks.task.update', { id, category: 'done' });
    expect(await nextOf(id)).toHaveLength(1);
  });
  it('update to Done counts "today" in the person’s time zone; COUNT ends the series', async () => {
    await sys.admin.query(`update core.account set time_zone = 'Pacific/Kiritimati' where id = $1`, [DEV.alex]);
    const id = await T('Daily log', { startOn: '2020-01-01', recurrence: 'FREQ=DAILY' });
    await run(A, 'tasks.task.update', { id, category: 'done' });
    expect((await task((await nextOf(id))[0]!.id)).startOn).toBe(plusDays(dayIn('Pacific/Kiritimati'), 1));
    await sys.admin.query(`update core.account set time_zone = null where id = $1`, [DEV.alex]);
    const last = await T('Three times', { startOn: '2026-09-24', recurrence: 'FREQ=DAILY;COUNT=3' });
    await sys.admin.query(`update mod_tasks.task set occurrence = 3 where id = $1`, [last]);
    await run(A, 'tasks.task.complete', { id: last, done: true, today: '2026-09-24' });
    expect(await nextOf(last)).toHaveLength(0);
    expect((await ask(A, 'tasks.task.activity', { taskId: last })).some((a: { kind: string; payload: { ended?: boolean } }) => a.kind === 'recurrence' && a.payload.ended)).toBe(true);
  });
  it('a repeating task without dates starts on the first day of its rule', async () => {
    const id = await T('Standup notes', { recurrence: 'FREQ=DAILY' });
    expect((await task(id)).startOn).toBe(dayIn('UTC'));
    expect(await fails(A, 'tasks.task.create', { title: 'Bad rule', recurrence: 'FREQ=HOURLY' })).toBe('bad_input');
  });
  it('skip: this occurrence is Cancelled and the next one exists; a plain task cannot be skipped', async () => {
    const id = await T('Pay rent', { dueOn: '2026-10-01', recurrence: 'FREQ=MONTHLY;BYMONTHDAY=1' });
    const r = await run(A, 'tasks.task.skip', { id, today: '2026-09-24' });
    expect(await task(id)).toMatchObject({ category: 'cancelled', completedAt: null });
    expect(await task(r.next)).toMatchObject({ dueOn: '2026-11-01', occurrence: 2, repeatOf: id });
    expect(await fails(A, 'tasks.task.skip', { id })).toBe('conflict');
    expect(await fails(A, 'tasks.task.skip', { id: await T('Plain') })).toBe('bad_input');
  });
  it('undo of a completion takes the next occurrence back; completing again brings the same one back, not a second', async () => {
    const id = await T('Backup', { startOn: '2026-09-24', recurrence: 'FREQ=WEEKLY' });
    await T('Check the logs', { parentId: id });
    await undoRoundTrip(A, [{ command: 'tasks.task.complete', input: { id, done: true, today: '2026-09-24' } }]);
    const [gone] = await nextOf(id);
    expect(gone!.deleted_at).not.toBeNull();
    await run(A, 'tasks.task.complete', { id, done: true, today: '2026-09-24' });
    const again = await nextOf(id);
    expect(again).toEqual([{ id: gone!.id, key: gone!.key, deleted_at: null }]);
    expect((await sys.admin.query(`select deleted_at from mod_tasks.task where parent_id = $1`, [gone!.id])).rows).toEqual([{ deleted_at: null }]);
  });
  it('undo of skip and of update-to-Done', async () => {
    const a = await T('Skip me', { startOn: '2026-09-24', recurrence: 'FREQ=DAILY' });
    await undoRoundTrip(A, [{ command: 'tasks.task.skip', input: { id: a, today: '2026-09-24' } }]);
    const b = await T('Done me', { startOn: '2026-09-24', recurrence: 'FREQ=DAILY' });
    await undoRoundTrip(A, [{ command: 'tasks.task.update', input: { id: b, category: 'done' } }]);
  });
});

describe('reminders (R6, D15) and the job remind', () => {
  it('only for yourself, only on a task you see; nobody else sees it; the job fires only what is due, once', async () => {
    const id = await T('Call the bank');
    const secret = (await run(A, 'tasks.task.create', { title: 'Private thing' })).id;
    const past = (await run(A, 'tasks.reminder.create', { taskId: id, remindAt: new Date(Date.now() - 60_000).toISOString() })).id;
    const future = (await run(A, 'tasks.reminder.create', { taskId: id, remindAt: new Date(Date.now() + 3_600_000).toISOString() })).id;
    const hers = (await run(M, 'tasks.reminder.create', { taskId: id, remindAt: '2020-01-01T09:00:00+03:00' })).id;
    expect(await fails(M, 'tasks.reminder.create', { taskId: secret, remindAt: new Date().toISOString() })).toBe('not_found');
    expect(await fails(A, 'tasks.reminder.create', { taskId: id, remindAt: '2026-10-01 09:00' })).toBe('bad_input');
    expect((await entity(past)).audience).toEqual([DEV.alex]);
    expect(await sees(DEV.maria, past)).toBe(false);
    expect(await sees(DEV.alex, hers)).toBe(false);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'reminder' })).map((h) => h.id)).toEqual([hers]);
    expect(await fails(M, 'tasks.reminder.delete', { id: past })).toBe('not_found');
    expect(await fails(A, 'tasks.reminder.fire', {})).toBe('forbidden'); // a system command
    // a reminder of a task in Trash waits
    const trashed = await T('Gone soon');
    const waits = (await run(A, 'tasks.reminder.create', { taskId: trashed, remindAt: new Date(Date.now() - 60_000).toISOString() })).id;
    await run(A, 'tasks.task.delete', { id: trashed });

    const tick = await sys.k.runJob('tasks', 'remind', { tenantId: DEV.acme });
    expect(tick.failed).toEqual([]);
    expect(tick.ran[0]!.result).toEqual({ fired: 2 });
    const fired = (await entity(past)).data as unknown as ReminderData;
    expect(fired.firedAt).not.toBeNull();
    expect((await entity(hers)).data.firedAt).not.toBeNull();
    expect((await entity(future)).data.firedAt).toBeNull();
    expect((await entity(waits)).data.firedAt).toBeNull();
    const audit = (await sys.admin.query(`select actor_id, source from core.audit_log where command = 'tasks.reminder.fire' order by at desc limit 1`)).rows[0];
    expect(audit).toEqual({ actor_id: SYSTEM_ACTOR_ID, source: 'system' });
    const v = (await entity(past)).version;
    expect((await sys.k.runJob('tasks', 'remind', { tenantId: DEV.acme })).ran[0]!.result).toEqual({ fired: 0 });
    expect((await entity(past)).version).toBe(v);
  });
  it('undo: create, delete, restore', async () => {
    const id = await T('Remind me later');
    const [{ id: r }] = await undoRoundTrip(A, [{ command: 'tasks.reminder.create', input: { taskId: id, remindAt: '2030-01-01T09:00:00Z' } }]);
    await run(A, 'tasks.reminder.restore', { id: r });
    await undoRoundTrip(A, [{ command: 'tasks.reminder.delete', input: { id: r } }]);
    await run(A, 'tasks.reminder.delete', { id: r });
    await undoRoundTrip(A, [{ command: 'tasks.reminder.restore', input: { id: r } }]);
  });
});

describe('Trash (T5): the query and the job purge-trash', () => {
  it('lists the roots the caller sees with their subtasks and days left; the job deletes for good only what is older than 30 days', async () => {
    const old = await T('Old plan');
    const oldSub = await T('Old step', { parentId: old });
    const rem = (await run(A, 'tasks.reminder.create', { taskId: oldSub, remindAt: '2030-01-01T09:00:00Z' })).id;
    // a file on the old task: it follows its parent into Trash and stays invisible after the purge (the core's, ADR 0016 §1)
    const tempKey = `tmp/${randomUUID()}`;
    const put = await blobs.put(tempKey, new Response('minutes').body!, { contentType: 'text/plain' });
    const fileId = randomUUID();
    await run(A, 'core.file.create', { id: fileId, parentId: old, name: 'minutes.txt', mime: 'text/plain', size: put.size, sha256: put.sha256, tempKey });
    expect(await sees(DEV.maria, fileId)).toBe(true);
    const recent = await T('Recent plan');
    const mine = (await run(A, 'tasks.task.create', { title: 'Alex private trash' })).id;
    for (const id of [old, recent, mine]) await run(A, 'tasks.task.delete', { id });
    expect(await sees(DEV.maria, fileId)).toBe(false);

    const trash = await ask(A, 'tasks.task.trash', {});
    const row = (id: string) => trash.find((t: { id: string }) => t.id === id);
    expect(row(old)).toMatchObject({ title: 'Old plan', subtasks: 1, daysLeft: 30 });
    expect(row(oldSub)).toBeUndefined(); // went with its root…
    expect(row(old).with).toEqual([{ id: oldSub, key: expect.stringMatching(/-\d+$/), title: 'Old step' }]); // …and is named there (the page of the subtask)
    expect(row(mine)).toBeTruthy();
    expect((await ask(M, 'tasks.task.trash', {})).some((t: { id: string }) => t.id === mine)).toBe(false);

    await sys.admin.query(`update mod_tasks.task set deleted_at = now() - interval '31 days' where id = any($1)`, [[old, oldSub]]);
    await sys.admin.query(`update mod_tasks.task set deleted_at = now() - interval '29 days' where id = $1`, [recent]);
    expect((await ask(A, 'tasks.task.trash', {})).find((t: { id: string }) => t.id === recent)).toMatchObject({ daysLeft: 1 });
    expect(await fails(A, 'tasks.task.purgeExpired', {})).toBe('forbidden');
    const tick = await sys.k.runJob('tasks', 'purge-trash', { tenantId: DEV.acme });
    expect(tick.failed).toEqual([]);
    expect(tick.ran[0]!.result).toEqual({ purged: 1 });
    expect((await sys.admin.query(`select id from mod_tasks.task where id = any($1)`, [[old, oldSub, recent]])).rows.map((r) => r.id)).toEqual([recent]);
    for (const id of [old, oldSub]) expect(await entity(id)).toMatchObject({ title: 'Deleted task', deleted: true, data: { purged: true } });
    expect(await entity(rem)).toMatchObject({ deleted: true, data: { purged: true } });
    expect(await sees(DEV.alex, fileId)).toBe(false);
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'minutes' })).map((h) => h.id)).not.toContain(fileId);
    expect((await sys.k.runJob('tasks', 'purge-trash', { tenantId: DEV.acme })).ran[0]!.result).toEqual({ purged: 0 });
  });
});

describe('templates', () => {
  it('create snapshots title, description, priority, labels, project and the subtasks; apply makes the root and flat subtasks', async () => {
    const src = await T('Bug: login', { description: 'Steps', priority: 'high', newLabels: ['bug'] });
    for (const t of ['Reproduce', 'Fix', 'Verify']) await T(t, { parentId: src });
    const { id } = await run(A, 'tasks.template.create', { fromTaskId: src, name: 'Bug report' });
    const tpl = (await entity(id)).data as unknown as TemplateData;
    expect(tpl).toMatchObject({ name: 'Bug report', title: 'Bug: login', description: 'Steps', priority: 'high', projectId: GEN, ownerId: DEV.alex });
    expect(tpl.labelIds).toEqual((await task(src)).labelIds);
    expect(tpl.subtasks.map((s) => s.title)).toEqual(['Reproduce', 'Fix', 'Verify']);
    expect((await entity(id)).audience).toBeNull(); // shared with GEN (public)
    const root = await run(M, 'tasks.template.apply', { id, overrides: { title: 'Bug: signup', dueOn: '2026-10-09' } });
    expect(await task(root.id)).toMatchObject({ title: 'Bug: signup', dueOn: '2026-10-09', projectId: GEN, source: 'template', fromTemplate: id, createdBy: DEV.maria, priority: 'high' });
    const kids = (await sys.admin.query(`select id from mod_tasks.task where parent_id = $1 order by rank collate "C"`, [root.id])).rows;
    const titles: string[] = [];
    for (const k of kids) titles.push((await task(k.id)).title); // one admin client: queries one after another
    expect(titles).toEqual(['Reproduce', 'Fix', 'Verify']);
    expect((await task(kids[0].id)).source).toBe('template');
  });
  it('a personal template is its owner’s; a guest manages none; only the owner changes a personal one', async () => {
    const own = (await run(A, 'tasks.task.create', { title: 'Private routine' })).id;
    const { id } = await run(A, 'tasks.template.create', { fromTaskId: own, name: 'Routine' });
    expect((await entity(id)).audience).toEqual([DEV.alex]);
    expect(await sees(DEV.maria, id)).toBe(false);
    expect(await fails(M, 'tasks.template.update', { id, name: 'Mine now' })).toBe('not_found');
    expect(await fails(M, 'tasks.template.apply', { id })).toBe('not_found');
    expect(await fails(G, 'tasks.template.create', { fromTaskId: await T('Guest sees it'), name: 'x' })).toBe('forbidden');
  });
  it('undo: create, update, delete, restore, apply (one command, one undo)', async () => {
    const src = await T('Onboard a hire');
    await T('Laptop', { parentId: src });
    const [{ id }] = await undoRoundTrip(A, [{ command: 'tasks.template.create', input: { fromTaskId: src, name: 'Onboarding' } }]);
    await run(A, 'tasks.template.restore', { id });
    await undoRoundTrip(A, [{ command: 'tasks.template.update', input: { id, name: 'Onboarding v2', priority: 'low', subtasks: [{ title: 'Badge' }], projectId: null } }]);
    await undoRoundTrip(A, [{ command: 'tasks.template.delete', input: { id } }]);
    await run(A, 'tasks.template.delete', { id });
    await undoRoundTrip(A, [{ command: 'tasks.template.restore', input: { id } }]);
    await run(A, 'tasks.template.restore', { id });
    const [root] = await undoRoundTrip(A, [{ command: 'tasks.template.apply', input: { id, overrides: { projectId: null } } }]);
    expect((await entity(root.id)).deleted).toBe(true);
  });
});

describe('saved views (ADR 0013 §3, V6)', () => {
  const view = { name: 'Urgent in General', scope: 'all', layout: 'board', query: { priorities: ['urgent'], cats: ['todo', 'doing'] }, groupBy: 'assignee', sortBy: 'deadline', board: { density: 'compact', lanes: ['priority'] } };
  it('personal by default; shared with a project → its people; a guest keeps personal views; private project → members only', async () => {
    const { id } = await run(A, 'tasks.view.create', view);
    expect(await entity(id)).toMatchObject({ title: 'Urgent in General', audience: [DEV.alex], data: { layout: 'board', sharedProjectId: null, board: { density: 'compact' }, cycleBoard: null } });
    const shared = (await run(A, 'tasks.view.create', { ...view, name: 'Team board', sharedProjectId: GEN })).id;
    expect((await entity(shared)).audience).toBeNull();
    await run(M, 'tasks.view.update', { id: shared, sortBy: 'priority' }); // a member changes a shared view
    expect(((await entity(shared)).data as unknown as ViewData).sortBy).toBe('priority');
    expect(await fails(M, 'tasks.view.update', { id, name: 'x' })).toBe('not_found'); // Alex's personal one
    expect(await fails(M, 'tasks.view.update', { id: shared, sharedProjectId: null })).toBe('forbidden'); // only its owner unshares
    const g = (await run(G, 'tasks.view.create', { name: 'Guest view', scope: 'mine' })).id;
    expect(await entity(g)).toMatchObject({ audience: [DEV.bob], data: { layout: 'list', groupBy: 'none', sortBy: 'manual', query: {} } });
    expect(await fails(G, 'tasks.view.create', { name: 'Guest shares', scope: 'all', sharedProjectId: GEN })).toBe('forbidden');
    const { id: priv } = await run(A, 'tasks.project.create', { name: 'Board room', key: 'BRD', isPrivate: true, memberIds: [DEV.alex] });
    expect(await fails(M, 'tasks.view.create', { name: 'Peek', scope: priv, sharedProjectId: priv })).toBe('not_found');
    const board = (await run(A, 'tasks.view.create', { name: 'Board', scope: priv, sharedProjectId: priv })).id;
    expect((await entity(board)).audience).toEqual([DEV.alex]);
    expect(await fails(A, 'tasks.view.create', { name: 'Bad', scope: 'all', layout: 'table' })).toBe('bad_input');
  });
  it('undo: create, update, delete, restore', async () => {
    const [{ id }] = await undoRoundTrip(A, [{ command: 'tasks.view.create', input: view }]);
    await run(A, 'tasks.view.restore', { id });
    await undoRoundTrip(A, [{ command: 'tasks.view.update', input: { id, name: 'Renamed', query: { blocked: true }, sharedProjectId: GEN, board: null } }]);
    await undoRoundTrip(A, [{ command: 'tasks.view.delete', input: { id } }]);
    await run(A, 'tasks.view.delete', { id });
    await undoRoundTrip(A, [{ command: 'tasks.view.restore', input: { id } }]);
  });
  it('keeps how a board / calendar is drawn (L5b-3): density, colour by label / assignee, collapsed columns, Cancelled, calendar mode', async () => {
    const board = { density: 'lines', color: 'assignee', collapsed: ['cat:done'], showCancelled: true, calendar: 'week' };
    const { id } = await run(A, 'tasks.view.create', { ...view, name: 'Layout opts', layout: 'calendar', board });
    expect(await entity(id)).toMatchObject({ data: { layout: 'calendar', board } });
    await undoRoundTrip(A, [{ command: 'tasks.view.update', input: { id, layout: 'board', board: { ...board, color: 'label', calendar: 'day' } } }]);
    expect(await fails(A, 'tasks.view.update', { id, board: { calendar: 'year' } })).toBe('bad_input');
  });
});

describe('baselines (L5c, “Keep the plan” of the Gantt)', () => {
  it('take keeps the dates the server reads, of the scope’s tasks only; audience = the project; a newer one replaces it', async () => {
    const { id: pid } = await run(A, 'tasks.project.create', { name: 'Plan room', key: 'PLN', isPrivate: true, memberIds: [DEV.alex, DEV.maria] });
    const a = await T('Plan A', { projectId: pid, startOn: '2026-10-01', dueOn: '2026-10-05' });
    const b = await T('Plan B', { projectId: pid, dueOn: '2026-10-09' });
    const c = await T('Plan C (no dates)', { projectId: pid });
    const other = await T('Elsewhere', { startOn: '2026-10-02' }); // General: not this scope
    const { id, tasks: kept } = await run(A, 'tasks.baseline.take', { scope: `project:${pid}`, taskIds: [a, b, c, other] });
    expect(kept).toBe(2);
    const e = await entity(id);
    expect(e.audience).toEqual([DEV.alex, DEV.maria].toSorted());
    expect(e.data as unknown as BaselineData).toMatchObject({ scope: `project:${pid}`, takenBy: DEV.alex, dates: { [a]: ['2026-10-01', '2026-10-05'], [b]: [null, '2026-10-09'] } });
    expect(await sees(DEV.maria, id)).toBe(true);
    expect(await sees(DEV.bob, id)).toBe(false);
    // a guest has no project.update; someone who does not see the project cannot take its plan
    expect(await fails(G, 'tasks.baseline.take', { scope: `project:${pid}`, taskIds: [a] })).toBe('forbidden');
    const { id: gp } = await run(M, 'tasks.project.create', { name: 'Maria only', key: 'MRO', isPrivate: true, memberIds: [DEV.maria] });
    expect(await fails(A, 'tasks.baseline.take', { scope: `project:${gp}`, taskIds: [] })).toBe('not_found');
    expect(await fails(A, 'tasks.baseline.take', { scope: `stage:${pid}`, taskIds: [] })).toBe('bad_input');
    // a newer one replaces it (one live per scope); members change → the baseline follows the project
    await run(A, 'tasks.task.update', { id: a, dueOn: '2026-10-08' });
    const { id: id2 } = await run(A, 'tasks.baseline.take', { scope: `project:${pid}`, taskIds: [a, b] });
    expect((await entity(id)).deleted).toBe(true);
    expect(((await entity(id2)).data as unknown as BaselineData).dates[a]).toEqual(['2026-10-01', '2026-10-08']);
    await run(A, 'tasks.project.update', { id: pid, memberIds: [DEV.alex] });
    expect((await entity(id2)).audience).toEqual([DEV.alex]);
    await run(A, 'tasks.project.update', { id: pid, memberIds: [DEV.alex, DEV.maria] });
  });
  it('a saved view’s plan is seen by whoever sees the view; tasks some of them cannot see are left out', async () => {
    const { id: priv } = await run(A, 'tasks.project.create', { name: 'Secret plan', key: 'SCP', isPrivate: true, memberIds: [DEV.alex] });
    const hidden = await T('Hidden', { projectId: priv, dueOn: '2026-10-03' });
    const open = await T('Open to all', { dueOn: '2026-10-04' });
    const { id: vid } = await run(A, 'tasks.view.create', { name: 'Everything', scope: 'all', layout: 'gantt', sharedProjectId: GEN });
    const { id } = await run(A, 'tasks.baseline.take', { scope: `view:${vid}`, taskIds: [hidden, open] });
    const e = await entity(id);
    expect(e.audience).toBeNull();
    expect(Object.keys((e.data as unknown as BaselineData).dates)).toEqual([open]);
    // the view unshared → the baseline is only Alex's
    await run(A, 'tasks.view.update', { id: vid, sharedProjectId: null });
    expect((await entity(id)).audience).toEqual([DEV.alex]);
  });
  it('undo: take (the replaced one comes back), delete (Forget), restore', async () => {
    const t = await T('Undo plan', { startOn: '2026-10-06' });
    const scope = `project:${GEN}`;
    const { id } = await run(A, 'tasks.baseline.take', { scope, taskIds: [t] });
    await undoRoundTrip(A, [{ command: 'tasks.baseline.take', input: { scope, taskIds: [t] } }]);
    expect((await entity(id)).deleted).toBe(false);
    await undoRoundTrip(A, [{ command: 'tasks.baseline.delete', input: { id } }]);
    await run(A, 'tasks.baseline.delete', { id });
    await undoRoundTrip(A, [{ command: 'tasks.baseline.restore', input: { id } }]);
    // restoring an old one while a newer one lives: the newer one goes
    await run(A, 'tasks.baseline.restore', { id });
    const { id: newer } = await run(A, 'tasks.baseline.take', { scope, taskIds: [t] });
    await run(A, 'tasks.baseline.restore', { id });
    expect([(await entity(id)).deleted, (await entity(newer)).deleted]).toEqual([false, true]);
  });
});

describe('manifest (ADR 0017): jobs and system commands', () => {
  it('declares remind every minute and purge-trash daily; system commands are neither AI tools nor callable', async () => {
    const m = sys.k.manifestJson('tasks')!;
    expect(m.jobs).toMatchObject({ remind: { schedule: '* * * * *', command: 'tasks.reminder.fire' }, 'purge-trash': { command: 'tasks.task.purgeExpired' } });
    expect(m.commands['tasks.reminder.fire']).toMatchObject({ system: true });
    expect(m.commands['tasks.task.purgeExpired']).toMatchObject({ system: true });
    expect(m.commands['tasks.task.complete']!.ai).not.toBe(false);
    // fire and purgeExpired are not undoable by design: no person can run them, so no person's batch journals them
    for (const command of ['tasks.reminder.fire', 'tasks.task.purgeExpired']) {
      await expect(sys.k.executeBatch({ ...A, steps: [{ command, input: {} }] })).rejects.toMatchObject({ code: 'forbidden' });
    }
  });
});
