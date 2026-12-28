/**
 * Lane T1 (plan § T1, D19, D28, D35; ADR 0009, ADR 0018 §1–3, ADR 0020) against a real Postgres:
 *
 *   discussion   the Discussion tab of a task is the core's discussion bound to it (ADR 0009): one row per task, its audience
 *                the task's, mentions of those who see the task → their inbox, of those who do not → nothing;
 *   linked       a message linked as context: the task's list + `core.related {kind: 'source'}`; a reader of the task who may
 *                not read the message sees its id only; link twice / its own source message — nothing; undo both ways;
 *   unblocked    the last open blocker closes → the assignee's inbox “Unblocked — X is done”; reopened (or the completion
 *                undone) → withdrawn; one of two blockers — nothing; the assignee closing it themselves — nothing;
 *   digest       once a day in each person's own time zone: their open deadlines of their tomorrow, one item, never twice;
 *   reminder     the job `remind` puts it into the inbox once.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, DEV, KolesError, page, SYSTEM_ACTOR_ID, type Source } from '@koles/core';
import tasks from '../src/server.ts';
import { INBOX_KINDS, type TaskData } from '../src/shared.ts';
import { dayIn, plusDays } from '../src/domain/dates.ts';
import { digestsAt, digestTitle, unblockedTitle } from '../src/domain/notices.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };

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

let GEN: string;
const T = async (title: string, extra: Record<string, unknown> = {}, who = A) => (await run(who, 'tasks.task.create', { title, projectId: GEN, ...extra })).id as string;
const snap = async (id: string) => (await sys.admin.query(`select data, version from core.entity where id = $1`, [id])).rows[0] as { data: TaskData; version: number };
const keyOf = async (id: string) => (await snap(id)).data.key;
const sees = async (who: string, id: string) => (await bootstrap(sys.k, DEV.acme, who)).entities.some((e) => e.id === id);
const relations = async (who: string) => (await bootstrap(sys.k, DEV.acme, who)).relations;
/** The live relations task → message (the message is lazy: its relations travel with its page, not the bootstrap). */
const linksOf = async (from: string, to: string) =>
  (await sys.admin.query(`select type, meta from core.relation where from_id = $1 and to_id = $2 and deleted_at is null`, [from, to])).rows as Array<{ type: string; meta: { kind?: string } | null }>;

interface Item {
  id: string;
  state: string;
  title: string;
  preview: string | null;
  count: number;
  subject_id: string;
  dedup_key: string | null;
  archived: boolean;
}
async function items(recipient: string, kind: string): Promise<Item[]> {
  return (
    await sys.admin.query(
      `select i.id, i.state, e.data->>'title' as title, e.data->>'preview' as preview, i.count, i.subject_id, i.dedup_key, i.archived_at is not null as archived
       from core.inbox_item i join core.entity e on e.id = i.id
       where i.tenant_id = $1 and i.recipient_id = $2 and i.kind = $3 order by i.created_at, i.id`,
      [DEV.acme, recipient, kind],
    )
  ).rows as Item[];
}
const waiting = async (recipient: string, kind: string) => (await items(recipient, kind)).filter((i) => i.state === 'open' || i.state === 'later');

async function post(who: Who, target: { discussionId?: string; subjectId?: string }, body: string, mentions?: string[]) {
  const id = randomUUID();
  await run(who, 'core.message.post', { id, ...target, body, ...(mentions ? { mentions } : {}) });
  return id;
}

beforeAll(async () => {
  sys = await boot('koles_test_tasks_t1', [tasks], { events: false });
  GEN = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id;
});
afterAll(async () => {
  await sys?.close();
});

describe('the Discussion tab of a task is the core discussion bound to it (ADR 0009)', () => {
  it('one discussion per task; its audience is the task’s; mentions reach only those who see the task', async () => {
    const pub = await T('Plan the offsite');
    const m1 = await post(A, { subjectId: pub }, 'Who books the venue, @Maria?', [DEV.maria]);
    const m2 = await post(M, { subjectId: pub }, 'I will.');
    const disc = (await sys.admin.query(`select id, subject_id from core.discussion where subject_id = $1`, [pub])).rows;
    expect(disc).toHaveLength(1); // the tab and a channel in `object` mode open this one row
    const both = (await sys.admin.query(`select id, discussion_id from core.message where id = any($1::uuid[]) order by created_at`, [[m1, m2]])).rows;
    expect(both.map((r) => r.discussion_id)).toEqual([disc[0].id, disc[0].id]);
    // Maria sees the task, so its discussion and her mention
    const feed = await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: pub });
    expect(feed.entities.map((e) => e.id).toSorted()).toEqual([m1, m2].toSorted());
    expect((await items(DEV.maria, 'core.mention')).map((i) => i.subject_id)).toContain(m1);

    // a private task (no project: its creator and assignee): Maria sees neither its messages nor a mention of her
    const priv = (await run(A, 'tasks.task.create', { title: 'My own plan' })).id as string;
    const secret = await post(A, { subjectId: priv }, 'Only me here, @Maria', [DEV.maria]);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: priv })).entities).toEqual([]);
    expect((await items(DEV.maria, 'core.mention')).map((i) => i.subject_id)).not.toContain(secret);
    // made hers, the task opens its discussion to her
    await run(A, 'tasks.task.update', { id: priv, assigneeId: DEV.maria });
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: priv })).entities.map((e) => e.id)).toEqual([secret]);
  });
});

describe('Linked context: a message linked to a task (prototype TaskView “Linked context”)', () => {
  it('links, lists, is seen as an id by a reader of the task who cannot read the message, and undoes', async () => {
    const task = await T('Fix the pricing page');
    const room = randomUUID();
    await run(A, 'core.discussion.create', { id: room, title: 'Alex only', audience: [DEV.alex] });
    const msg = await post(A, { discussionId: room }, 'The pricing page shows the old plans');

    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.linkMessage', input: { taskId: task, messageId: msg } }] });
    expect(b.results[0]).toMatchObject({ linked: true });
    const after = await snap(task);
    expect(after.data.linked).toEqual([{ messageId: msg, addedBy: DEV.alex, at: expect.any(String) }]);
    expect(await linksOf(task, msg)).toEqual([{ type: 'core.related', meta: { kind: 'source' } }]);
    // Alex reads it with the message's page
    expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'core.message', aclRef: room })).relations.some((r) => r.fromId === task && r.toId === msg)).toBe(true);
    // Maria reads the task (General) — its list names the message — but not the message, nor the relation
    expect(await sees(DEV.maria, task)).toBe(true);
    expect((await relations(DEV.maria)).some((r) => r.toId === msg)).toBe(false);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: room })).entities).toEqual([]);
    // twice — nothing
    expect(await run(A, 'tasks.task.linkMessage', { taskId: task, messageId: msg })).toMatchObject({ linked: false });
    expect((await snap(task)).version).toBe(after.version);
    // the activity says so
    const act = await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'tasks.task.activity', input: { taskId: task } });
    expect((act as Array<{ kind: string; payload: { on?: boolean } }>).some((a) => a.kind === 'context' && a.payload.on === true)).toBe(true);

    // undo: the row and the relation go
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect((await snap(task)).data.linked).toEqual([]);
    expect(await linksOf(task, msg)).toEqual([]);

    // unlink and its undo
    await run(A, 'tasks.task.linkMessage', { taskId: task, messageId: msg });
    const u = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.unlinkMessage', input: { taskId: task, messageId: msg } }] });
    expect(u.results[0]).toMatchObject({ unlinked: true });
    expect((await snap(task)).data.linked).toEqual([]);
    expect(await linksOf(task, msg)).toEqual([]);
    const back = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: u.txId });
    expect(back.conflicts).toEqual([]);
    expect((await snap(task)).data.linked.map((l) => l.messageId)).toEqual([msg]);
    expect(await linksOf(task, msg)).toEqual([{ type: 'core.related', meta: { kind: 'source' } }]);
  });
  it('the source message of a task is not linked twice, and unlinking context keeps the source relation', async () => {
    const room = randomUUID();
    await run(A, 'core.discussion.create', { id: room, title: 'Team', audience: null });
    const msg = await post(A, { discussionId: room }, 'Someone should update the FAQ');
    const task = (await run(A, 'tasks.task.create', { title: 'Update the FAQ', projectId: GEN, sourceMessageId: msg })).id as string;
    expect(await run(A, 'tasks.task.linkMessage', { taskId: task, messageId: msg })).toMatchObject({ linked: false });
    expect((await snap(task)).data.linked).toEqual([]);
    expect(await run(A, 'tasks.task.unlinkMessage', { taskId: task, messageId: msg })).toMatchObject({ unlinked: false });
    expect(await linksOf(task, msg)).toHaveLength(1);
  });
  it('refuses a message the actor cannot read, a missing one, and a task they may not change', async () => {
    const room = randomUUID();
    await run(A, 'core.discussion.create', { id: room, title: 'Alex again', audience: [DEV.alex] });
    const msg = await post(A, { discussionId: room }, 'Private words');
    const task = await T('Maria’s view of it');
    expect(await fails(M, 'tasks.task.linkMessage', { taskId: task, messageId: msg })).toBe('not_found');
    expect(await fails(A, 'tasks.task.linkMessage', { taskId: task, messageId: randomUUID() })).toBe('not_found');
    const mine = (await run(A, 'tasks.task.create', { title: 'Private one' })).id as string;
    const open = randomUUID();
    await run(M, 'core.discussion.create', { id: open, title: 'Open room', audience: null });
    const hers = await post(M, { discussionId: open }, 'An open thought');
    expect(await fails(M, 'tasks.task.linkMessage', { taskId: mine, messageId: hers })).toBe('not_found');
  });
});

describe('“Unblocked” (prototype store.ts:1113-1128, D19)', () => {
  it('the last blocker closing tells the assignee; reopening it withdraws the note; the undo of the completion too', async () => {
    const blocker = await T('Ship the API');
    const blocked = await T('Wire the app to the API', { assigneeId: DEV.maria });
    await run(A, 'tasks.dependency.add', { from: blocker, to: blocked, type: 'blocks' });
    const key = await keyOf(blocker);

    await run(A, 'tasks.task.complete', { id: blocker, done: true });
    const [it1] = await waiting(DEV.maria, INBOX_KINDS.unblocked);
    expect(it1).toMatchObject({ title: unblockedTitle(key, 'Done'), subject_id: blocked, count: 1 });
    expect(it1!.title).toBe(`Unblocked — ${key} is done`);
    expect(it1!.preview).toContain('Wire the app to the API');
    expect(await waiting(DEV.alex, INBOX_KINDS.unblocked)).toEqual([]);

    // reopened: blocked again — the note is withdrawn (gone from Maria's inbox and Done)
    await run(A, 'tasks.task.complete', { id: blocker, done: false });
    expect(await waiting(DEV.maria, INBOX_KINDS.unblocked)).toEqual([]);
    expect((await items(DEV.maria, INBOX_KINDS.unblocked)).find((i) => i.id === it1!.id)).toMatchObject({ state: 'withdrawn', archived: true });

    // done again → a new note; the undo of that completion withdraws it
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.complete', input: { id: blocker, done: true } }] });
    expect(await waiting(DEV.maria, INBOX_KINDS.unblocked)).toHaveLength(1);
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect((await snap(blocker)).data.category).toBe('todo');
    expect(await waiting(DEV.maria, INBOX_KINDS.unblocked)).toEqual([]);
  });
  it('one of two blockers — nothing yet; the second — the note; the assignee closing it themselves — nothing', async () => {
    const one = await T('Design the schema');
    const two = await T('Write the migration');
    const blocked = await T('Run the backfill', { assigneeId: DEV.maria });
    for (const from of [one, two]) await run(A, 'tasks.dependency.add', { from, to: blocked, type: 'blocks' });
    await run(A, 'tasks.task.complete', { id: one, done: true });
    expect((await waiting(DEV.maria, INBOX_KINDS.unblocked)).filter((i) => i.subject_id === blocked)).toEqual([]);
    await run(A, 'tasks.task.update', { id: two, category: 'cancelled' });
    const note = (await waiting(DEV.maria, INBOX_KINDS.unblocked)).filter((i) => i.subject_id === blocked);
    expect(note.map((i) => i.title)).toEqual([`Unblocked — ${await keyOf(two)} is cancelled`]);

    const mine = await T('Maria’s own blocker', {}, M);
    const hers = await T('Maria’s next step', { assigneeId: DEV.maria }, M);
    await run(M, 'tasks.dependency.add', { from: mine, to: hers, type: 'blocks' });
    await run(M, 'tasks.task.complete', { id: mine, done: true });
    expect((await items(DEV.maria, INBOX_KINDS.unblocked)).filter((i) => i.subject_id === hers)).toEqual([]);
  });
});

describe('“Unblocked” when a workflow change closes the blocker', () => {
  it('the blocker’s status moved into a done category by setWorkflow tells the assignee', async () => {
    const { id: p } = await run(A, 'tasks.project.create', { name: 'Flow T1', key: 'FLOWT', preset: 'team' });
    const wf = ((await snap(p)).data as unknown as { statuses: Array<{ id: string; name: string }> }).statuses;
    const by = (n: string) => wf.find((s) => s.name === n)!.id;
    const blocker = (await run(A, 'tasks.task.create', { title: 'Review the spec', projectId: p, statusId: by('In review') })).id as string;
    const blocked = (await run(A, 'tasks.task.create', { title: 'Build from the spec', projectId: p, assigneeId: DEV.maria })).id as string;
    await run(A, 'tasks.dependency.add', { from: blocker, to: blocked, type: 'blocks' });
    const shipped = randomUUID();
    await run(A, 'tasks.project.setWorkflow', {
      id: p,
      statuses: [
        { id: by('To do'), name: 'To do', category: 'todo' },
        { id: by('In progress'), name: 'In progress', category: 'doing' },
        { id: shipped, name: 'Shipped', category: 'done' },
        { id: by('Done'), name: 'Done', category: 'done' },
      ],
      remap: { [by('In review')]: shipped },
    });
    expect((await waiting(DEV.maria, INBOX_KINDS.unblocked)).filter((i) => i.subject_id === blocked).map((i) => i.title)).toEqual([`Unblocked — ${await keyOf(blocker)} is shipped`]);
  });
});

describe('the deadline digest (job digest, D19): once a day in each person’s time zone', () => {
  it('the rule: the local tomorrow of each person, one digest, their day recorded even without deadlines', () => {
    const now = new Date('2026-10-05T11:30:00Z'); // Kiritimati (UTC+14): Oct 6, 01:30; Pago Pago (UTC−11): Oct 5, 00:30
    const people = [
      { id: 'a', timeZone: 'Pacific/Kiritimati' },
      { id: 'm', timeZone: 'Pacific/Pago_Pago' },
      { id: 'z', timeZone: 'UTC' },
    ];
    const open = [
      { id: '1', key: 'GEN-10', title: 'Ten', assigneeId: 'a', createdBy: 'm', dueOn: '2026-10-07' },
      { id: '2', key: 'GEN-9', title: 'Nine', assigneeId: null, createdBy: 'a', dueOn: '2026-10-07' },
      { id: '3', key: 'GEN-3', title: 'Three', assigneeId: 'm', createdBy: 'a', dueOn: '2026-10-06' },
      { id: '4', key: 'GEN-4', title: 'Four', assigneeId: 'm', createdBy: 'a', dueOn: '2026-10-07' },
    ];
    const r = digestsAt(now, people, new Map([['z', '2026-10-05']]), open);
    expect(r.due).toEqual([
      { personId: 'a', day: '2026-10-06' },
      { personId: 'm', day: '2026-10-05' },
    ]);
    expect(r.digests).toEqual([
      { personId: 'a', day: '2026-10-06', subjectId: '2', title: '2 deadlines tomorrow', preview: 'GEN-9 Nine · GEN-10 Ten', taskIds: ['2', '1'] },
      { personId: 'm', day: '2026-10-05', subjectId: '3', title: 'Deadline tomorrow', preview: 'GEN-3 Three', taskIds: ['3'] },
    ]);
    expect(digestTitle(1)).toBe('Deadline tomorrow');
  });
  it('the job: each person gets their tomorrow by their own zone, once — a second tick sends nothing', async () => {
    await sys.admin.query(`update core.account set time_zone = 'Pacific/Kiritimati' where id = $1`, [DEV.alex]);
    await sys.admin.query(`update core.account set time_zone = 'Pacific/Pago_Pago' where id = $1`, [DEV.maria]);
    const now = new Date();
    const alexTomorrow = plusDays(dayIn('Pacific/Kiritimati', now), 1);
    const mariaTomorrow = plusDays(dayIn('Pacific/Pago_Pago', now), 1);
    expect(alexTomorrow).not.toBe(mariaTomorrow); // 25 hours apart: never the same day
    const a1 = await T('Alex: send the deck', { assigneeId: DEV.alex, dueOn: alexTomorrow });
    const a2 = await T('Alex: done already', { assigneeId: DEV.alex, dueOn: alexTomorrow });
    await run(A, 'tasks.task.complete', { id: a2, done: true });
    const mOther = await T('Maria: due on Alex’s tomorrow', { assigneeId: DEV.maria, dueOn: alexTomorrow });
    const m1 = await T('Maria: book the room', { assigneeId: DEV.maria, dueOn: mariaTomorrow });

    const tick = await sys.k.runJob('tasks', 'digest', { tenantId: DEV.acme });
    expect(tick.failed).toEqual([]);
    const [ad] = await waiting(DEV.alex, INBOX_KINDS.digest);
    expect(ad).toMatchObject({ title: 'Deadline tomorrow', subject_id: a1, count: 1 });
    expect(ad!.preview).toContain('Alex: send the deck');
    expect(ad!.preview).not.toContain('done already');
    const [md] = await waiting(DEV.maria, INBOX_KINDS.digest);
    expect(md).toMatchObject({ subject_id: m1, count: 1 });
    expect(md!.preview).not.toContain(await keyOf(mOther));

    const again = await sys.k.runJob('tasks', 'digest', { tenantId: DEV.acme });
    expect(again.ran[0]!.result).toEqual({ people: 0, sent: 0 });
    expect((await items(DEV.alex, INBOX_KINDS.digest)).map((i) => i.count)).toEqual([1]);
    // marked done, the day's digest does not come back on the next tick
    await run(A, 'core.inbox.done', { id: ad!.id });
    await sys.k.runJob('tasks', 'digest', { tenantId: DEV.acme });
    expect(await waiting(DEV.alex, INBOX_KINDS.digest)).toEqual([]);
    expect(await sys.admin.query(`select 1 from core.audit_log where command = 'tasks.task.digest' and actor_id = $1`, [SYSTEM_ACTOR_ID])).toMatchObject({ rowCount: expect.any(Number) });
  });
});

describe('reminders → inbox (D28)', () => {
  it('the job remind puts a reminder that went off into the inbox, section Tasks, once', async () => {
    const task = await T('Call the printer');
    const r = (await run(A, 'tasks.reminder.create', { taskId: task, remindAt: new Date(Date.now() - 60_000).toISOString() })).id as string;
    await sys.k.runJob('tasks', 'remind', { tenantId: DEV.acme });
    const got = (await items(DEV.alex, INBOX_KINDS.reminder)).filter((i) => i.subject_id === task);
    expect(got).toMatchObject([{ state: 'open', title: 'Reminder you set', dedup_key: `reminder:${r}`, count: 1 }]);
    expect(got[0]!.preview).toContain('Call the printer');
    const row = (await sys.admin.query(`select "group", section from core.inbox_item where id = $1`, [got[0]!.id])).rows[0];
    expect(row).toEqual({ group: 'tasks', section: 'tasks' });
    await sys.k.runJob('tasks', 'remind', { tenantId: DEV.acme });
    expect((await items(DEV.alex, INBOX_KINDS.reminder)).filter((i) => i.subject_id === task).map((i) => i.count)).toEqual([1]);
    expect(await items(DEV.maria, INBOX_KINDS.reminder)).toEqual([]);
  });
});
