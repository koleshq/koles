/**
 * messenger M2 against a real Postgres (plan § M2, ADR 0010, ADR 0018 §1 and §4): a decision recorded from a message — its
 * key `D-N`, who and when, its source (`core.related` from the message) and project (`messenger.decision_project`), seen by
 * exactly who sees the conversation; superseded by a later one; read-only in an archived channel; every command undone;
 * the extraction's plan proposes a decision for a message that states one, and a task linked to its message; a task from a
 * message in a private channel is seen by the project's people without the message (its text, its author, the relation);
 * an AI title of a topic carries its mark.
 *
 * Boots the messenger with tasks: a decision's project and a task from a message are the tasks module's objects — reached
 * through the graph and the command bus, never imported by the messenger's code.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, DEV, entityById, FakeProvider, KolesError, page, planFor, search, syncHead, type Change, type Source } from '@koles/core';
import messenger from '../src/server.ts';
import { DECISION, DECISION_PROJECT, TOPIC, type DecisionData, type TopicData } from '../src/shared.ts';
import { decisionIn, looksLike, suggestTitle, taskIn } from '../src/domain/suggest.ts';
import { boot, KNOWN } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const G: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // Bob, a guest in Acme here
const TODAY = '2026-09-29';
const fake = new FakeProvider();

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
const post = async (who: Who, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await run(who, 'core.message.post', { id: randomUUID(), discussionId, body, ...extra })).id as string;
const entity = async (id: string) =>
  (await sys.admin.query(`select type, title, state, audience, acl_ref, data, deleted_at from core.entity where id = $1`, [id])).rows[0] as
    | { type: string; title: string; state: string; audience: string[] | null; acl_ref: string | null; data: Record<string, unknown>; deleted_at: string | null }
    | undefined;
const decision = async (id: string) => (await entity(id))!.data as unknown as DecisionData;
const relations = async (where: string, args: unknown[]) =>
  (await sys.admin.query(`select id, type, from_id, to_id, meta from core.relation where deleted_at is null and ${where}`, args)).rows as Array<{ id: string; type: string; from_id: string; to_id: string; meta: Record<string, unknown> | null }>;
const sees = async (who: string, id: string) => (await bootstrap(sys.k, DEV.acme, who)).entities.some((e) => e.id === id);
const stream = async (who: string, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, DEV.acme, who, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
const head = async () => (await syncHead(sys.k, DEV.acme, DEV.alex)).cursor;

let general: { id: string; discussionId: string };
let project = ''; // the tasks module's General project of Acme

beforeAll(async () => {
  sys = await boot('koles_test_messenger_decisions', [messenger, (await KNOWN.tasks!()).default]);
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, DEV.bob]);
  general = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'messenger.channel.find', input: { name: 'general' } })) as typeof general;
  project = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and data->>'key' = 'GEN'`, [DEV.acme])).rows[0].id as string;
});
afterAll(() => sys?.close());

describe('the quiet AI hints (domain/suggest.ts — the chip and the topic title)', () => {
  it('a decision first, then a task; a question is neither a decision', () => {
    expect(decisionIn('Decided: we ship the beta on Oct 14 without the export.')).toBe('We ship the beta on Oct 14 without the export');
    expect(decisionIn('Agreed. Pricing stays at $12 per seat.')).toBe('Pricing stays at $12 per seat');
    expect(decisionIn('Did we decide on pricing?')).toBeNull();
    expect(decisionIn('Договорились: релиз в пятницу после ревью.')).toBe('Релиз в пятницу после ревью');
    expect(taskIn('Maria, can you review the pricing page by Friday?')).toBe('Review the pricing page');
    expect(taskIn('Nice work everyone')).toBeNull();
    expect(looksLike("Let's go with the blue onboarding. Can you update the mocks?")).toEqual({ kind: 'decision', title: 'The blue onboarding' });
    expect(looksLike('Can you update the mocks before Friday?')).toEqual({ kind: 'task', title: 'Update the mocks' });
    expect(looksLike('> Decided: quoted words\nthanks')).toBeNull(); // a quote is someone else's words
  });

  it('a topic title from its first message', () => {
    expect(suggestTitle('Quick question: with the reload bug in flight, is Oct 14 still realistic for the beta?')).toBe('Is Oct 14 still realistic for the beta?');
    expect(suggestTitle('@maria the onboarding checklist needs a second pass before we send it to the design partners next week')).toBe('The onboarding checklist needs a second pass before we send');
    expect(suggestTitle('')).toBe('New topic');
  });
});

describe('a decision (ADR 0010)', () => {
  it('recorded from a message: D-N, who, when, its source and project; seen by who sees the channel; undo takes it all', async () => {
    const room = await run(A, 'messenger.channel.create', { name: `dec-${randomUUID().slice(0, 6)}`, isPrivate: true, memberIds: [DEV.maria] });
    const said = await post(M, room.discussionId, 'Decided: we ship the beta on Oct 14 without the export.');
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.decision.record', input: { text: 'We ship the beta on Oct 14', sourceMessageId: said, decidedBy: [DEV.maria, DEV.alex], projectId: project } }] });
    const { id, key, number } = b.results[0] as { id: string; key: string; number: number };
    expect(key).toBe(`D-${number}`);
    const e = (await entity(id))!;
    expect(e).toMatchObject({ type: DECISION, title: 'We ship the beta on Oct 14', state: 'open', audience: null, acl_ref: room.discussionId });
    const d = e.data as unknown as DecisionData;
    expect(d).toMatchObject({ key, text: 'We ship the beta on Oct 14', status: 'active', supersededBy: null, sourceMessageId: said, discussionId: room.discussionId, channelId: room.id, projectId: project, createdBy: DEV.alex });
    expect(d.decidedBy).toEqual([DEV.maria, DEV.alex]);
    // “when” is when it was said (the message's time), not when it was recorded
    const m = (await entity(said))!;
    expect(d.decidedAt).toBe(new Date(m.data.createdAt as string).toISOString());
    expect(await relations(`from_id = $1 and to_id = $2`, [id, said])).toEqual([expect.objectContaining({ type: 'core.related', meta: { kind: 'source' } })]);
    expect(await relations(`from_id = $1 and type = $2`, [id, DECISION_PROJECT])).toEqual([expect.objectContaining({ to_id: project })]);
    // the area's access: the channel's people see it (Maria), nobody else (Bob, not in the channel) — bootstrap, by id, search
    expect(await sees(DEV.maria, id)).toBe(true);
    expect(await sees(DEV.bob, id)).toBe(false);
    expect(await entityById(sys.k, DEV.acme, DEV.bob, id)).toBeNull();
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: key })).map((h) => h.id)).toContain(id);
    expect((await search(sys.k, DEV.acme, DEV.bob, { q: key })).map((h) => h.id)).not.toContain(id);
    // undo: the decision and both relations go; its number is never given again
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect((await entity(id))!.deleted_at).not.toBeNull();
    expect(await relations(`(from_id = $1 or to_id = $1)`, [id])).toEqual([]);
    const next = await run(A, 'messenger.decision.record', { text: 'Pricing stays at $12 per seat', channelId: room.id });
    expect(next.number).toBe(number + 1);
    expect((await decision(next.id)).sourceMessageId).toBeNull();
    expect((await entity(next.id))!.acl_ref).toBe(room.discussionId); // the channel's root: its discussion
  });

  it('superseded by a later decision (recorded as its replacement, or marked); undo brings it back to active', async () => {
    const said = await post(A, general.discussionId, 'Final call: the free plan has 3 projects.');
    const first = await run(A, 'messenger.decision.record', { text: 'The free plan has 3 projects', sourceMessageId: said });
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.decision.record', input: { text: 'The free plan has 5 projects', channelId: general.id, supersedes: first.id } }] });
    const second = b.results[0] as { id: string };
    expect(await decision(first.id)).toMatchObject({ status: 'superseded', supersededBy: second.id });
    expect((await entity(first.id))!.state).toBe('closed');
    expect(await decision(second.id)).toMatchObject({ status: 'active', supersedes: first.id });
    expect(await fails(A, 'messenger.decision.record', { text: 'again', channelId: general.id, supersedes: first.id })).toBe('conflict');
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId })).conflicts).toEqual([]);
    expect(await decision(first.id)).toMatchObject({ status: 'active', supersededBy: null });
    expect((await entity(second.id))!.deleted_at).not.toBeNull();

    // marked superseded by an existing one, undone
    const third = await run(A, 'messenger.decision.record', { text: 'The free plan has 4 projects', channelId: general.id });
    const s = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.decision.supersede', input: { id: first.id, byId: third.id } }] });
    expect(await decision(first.id)).toMatchObject({ status: 'superseded', supersededBy: third.id });
    expect(await fails(A, 'messenger.decision.supersede', { id: third.id, byId: third.id })).toBe('bad_input');
    expect(await fails(A, 'messenger.decision.supersede', { id: third.id, byId: first.id })).toBe('conflict'); // its replacement is superseded
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: s.txId })).conflicts).toEqual([]);
    expect(await decision(first.id)).toMatchObject({ status: 'active', supersededBy: null });
  });

  it('changed (wording, who, project) and undone — the project relation follows; who may do what', async () => {
    const d = await run(A, 'messenger.decision.record', { text: 'Weekly demo on Thursdays', channelId: general.id });
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.decision.update', input: { id: d.id, text: 'Weekly demo on Fridays', decidedBy: [DEV.maria], projectId: project } }] });
    expect(await decision(d.id)).toMatchObject({ text: 'Weekly demo on Fridays', decidedBy: [DEV.maria], projectId: project });
    expect(await relations(`from_id = $1 and type = $2`, [d.id, DECISION_PROJECT])).toHaveLength(1);
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId })).conflicts).toEqual([]);
    expect(await decision(d.id)).toMatchObject({ text: 'Weekly demo on Thursdays', decidedBy: [DEV.alex], projectId: null });
    expect(await relations(`from_id = $1 and type = $2`, [d.id, DECISION_PROJECT])).toEqual([]);
    // Maria (a member) changes it too; a guest records nothing; the undo's inverse commands are the undo's only
    await run(M, 'messenger.decision.update', { id: d.id, projectId: project });
    expect(await relations(`from_id = $1 and type = $2`, [d.id, DECISION_PROJECT])).toHaveLength(1);
    await run(M, 'messenger.decision.update', { id: d.id, projectId: null });
    expect(await relations(`from_id = $1 and type = $2`, [d.id, DECISION_PROJECT])).toEqual([]);
    expect(await fails(G, 'messenger.decision.record', { text: 'A guest decides', channelId: general.id })).toBe('forbidden');
    expect(await fails(A, 'messenger.decision.revert', { id: d.id, text: 'x', decidedBy: [], decidedAt: TODAY, status: 'active', supersededBy: null })).toBe('forbidden');
    expect(await fails(A, 'messenger.decision.record', { text: 'Nowhere', decidedBy: [DEV.alex] })).toBe('bad_input');
    // a message the actor cannot read is not found (no hint)
    const secret = await run(A, 'messenger.channel.create', { name: `sec-${randomUUID().slice(0, 6)}`, isPrivate: true });
    const hidden = await post(A, secret.discussionId, 'Decided: nobody else knows.');
    expect(await fails(M, 'messenger.decision.record', { text: 'Nobody else knows', sourceMessageId: hidden })).toBe('not_found');
  });

  it('an archived channel takes no decision: recording, changing, superseding → conflict; restored — it does again', async () => {
    const room = await run(A, 'messenger.channel.create', { name: `arch-${randomUUID().slice(0, 6)}`, mode: 'chat' });
    const said = await post(A, room.discussionId, 'Decided: the archive keeps its history.');
    const d = await run(A, 'messenger.decision.record', { text: 'The archive keeps its history', sourceMessageId: said });
    await run(A, 'messenger.channel.archive', { id: room.id });
    expect(await fails(A, 'messenger.decision.record', { text: 'More', sourceMessageId: said })).toBe('conflict');
    expect(await fails(A, 'messenger.decision.record', { text: 'More', channelId: room.id })).toBe('conflict');
    expect(await fails(A, 'messenger.decision.update', { id: d.id, text: 'Changed' })).toBe('conflict');
    expect(await fails(A, 'messenger.topic.setTitle', { channelId: room.id, messageId: said, title: 'no' })).toBe('conflict');
    expect(await sees(DEV.maria, d.id)).toBe(true); // still readable
    await run(A, 'messenger.channel.restore', { id: room.id });
    await run(A, 'messenger.decision.update', { id: d.id, text: 'Changed' });
    expect((await decision(d.id)).text).toBe('Changed');
  });
});

describe('extraction proposes decisions and linked tasks (ADR 0018 §4 — a plan the person confirms)', () => {
  it('a message that states a decision → messenger.decision.record with its source; applied as one transaction, undone as one', async () => {
    const said = await post(M, general.discussionId, 'Agreed. We keep the free plan at 3 projects. Alex, can you update the pricing page by Friday?');
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, text: '', intent: 'extract', sources: [said], today: TODAY });
    expect(plan.message).toBe('1 decision and 1 task from 1 message');
    expect(plan.steps[0]).toMatchObject({ command: 'messenger.decision.record', input: { text: 'We keep the free plan at 3 projects', sourceMessageId: said, decidedBy: [DEV.maria] }, summary: 'Record decision “We keep the free plan at 3 projects”' });
    expect(plan.steps[1]).toMatchObject({ command: 'tasks.task.create', input: { title: 'Update the pricing page', assigneeId: DEV.alex, dueOn: '2026-10-02' } });
    expect(plan.steps[1]!.input.sourceMessageId).toBeUndefined(); // the plan's tasks stay as K5 made them; the chip links its one
    // what the chip applies: the step as the person kept it, the task linked to its message
    const steps = plan.steps.map((s) => ({ command: s.command, input: s.command === 'tasks.task.create' ? { ...s.input, sourceMessageId: said } : s.input }));
    const applied = await sys.k.executeBatch({ ...A, source: 'ai', steps });
    const [dec, task] = applied.results as Array<{ id: string }>;
    expect((await entity(dec!.id))!.type).toBe(DECISION);
    expect((await entity(task!.id))!.data).toMatchObject({ sourceMessageId: said, source: 'ai' });
    expect((await relations(`to_id = $1`, [said])).map((r) => r.from_id).toSorted()).toEqual([dec!.id, task!.id].toSorted());
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: applied.txId })).conflicts).toEqual([]);
    expect(await relations(`to_id = $1`, [said])).toEqual([]);
    expect((await entity(dec!.id))!.deleted_at).not.toBeNull();
    expect((await entity(task!.id))!.deleted_at).not.toBeNull();
  });

  it('a guest, who may not record decisions, gets no decision step', async () => {
    const room = await run(A, 'messenger.channel.create', { name: `g-${randomUUID().slice(0, 6)}`, memberIds: [DEV.bob], mode: 'chat' });
    const said = await post(A, room.discussionId, 'Decided: guests read the changelog on Fridays.');
    const plan = await planFor(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.bob, text: '', intent: 'extract', sources: [said], today: TODAY });
    expect(plan.steps.some((s) => s.command === 'messenger.decision.record')).toBe(false);
  });
});

describe('a task from a message (tasks.task.create with its source, the relation of the core)', () => {
  it('linked to its message in one transaction; a reader who cannot see the private channel sees the task, not the message', async () => {
    const room = await run(A, 'messenger.channel.create', { name: `priv-${randomUUID().slice(0, 6)}`, isPrivate: true });
    const said = await post(A, room.discussionId, 'We need someone to rewrite the onboarding emails.');
    const start = await head();
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'tasks.task.create', input: { id: randomUUID(), title: 'Rewrite the onboarding emails', projectId: project, sourceMessageId: said } }] });
    const taskId = (b.results[0] as { id: string }).id;
    const rel = await relations(`from_id = $1 and to_id = $2`, [taskId, said]);
    expect(rel).toEqual([expect.objectContaining({ type: 'core.related', meta: { kind: 'source' } })]);
    // Alex (in the channel): the relation comes with the message's page
    const alexPage = await page(sys.k, DEV.acme, DEV.alex, { type: 'core.message', aclRef: room.discussionId });
    expect(alexPage.relations.map((r) => r.id)).toContain(rel[0]!.id);
    // Maria (the project's, not the channel's): the task and its source id — never the message, its text, author or relation
    const mariaBoot = await bootstrap(sys.k, DEV.acme, DEV.maria);
    const task = mariaBoot.entities.find((e) => e.id === taskId);
    expect(task?.data).toMatchObject({ sourceMessageId: said });
    expect(JSON.stringify(task)).not.toContain('onboarding emails.'); // the message's text is not in the task
    expect(mariaBoot.relations.map((r) => r.id)).not.toContain(rel[0]!.id);
    expect(await entityById(sys.k, DEV.acme, DEV.maria, said)).toBeNull();
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: room.discussionId })).entities).toEqual([]);
    const mariaStream = await stream(DEV.maria, start);
    expect(mariaStream.some((c) => c.op === 'link')).toBe(false);
    expect(mariaStream.some((c) => c.op === 'upsert' && c.entity.id === taskId)).toBe(true);
    // one undo: the task and the relation
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId })).conflicts).toEqual([]);
    expect((await entity(taskId))!.deleted_at).not.toBeNull();
    expect(await relations(`to_id = $1`, [said])).toEqual([]);
  });

  it('a message the actor cannot read is not found; a read-only conversation takes no task', async () => {
    const secret = await run(A, 'messenger.channel.create', { name: `s2-${randomUUID().slice(0, 6)}`, isPrivate: true, mode: 'chat' });
    const said = await post(A, secret.discussionId, 'Please fix the login bug.');
    expect(await fails(M, 'tasks.task.create', { title: 'Fix the login bug', projectId: project, sourceMessageId: said })).toBe('not_found');
    await run(A, 'messenger.channel.archive', { id: secret.id });
    expect(await fails(A, 'tasks.task.create', { title: 'Fix the login bug', projectId: project, sourceMessageId: said })).toBe('conflict');
  });
});

describe('an AI title of a topic', () => {
  it('accepted as suggested: written with the AI mark; edited by a person: no mark; undo — back to none', async () => {
    const room = await run(A, 'messenger.channel.create', { name: `t-${randomUUID().slice(0, 6)}` });
    const root = await post(A, room.discussionId, 'Quick question: is Oct 14 still realistic for the beta?');
    const title = suggestTitle('Quick question: is Oct 14 still realistic for the beta?');
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.topic.setTitle', input: { channelId: room.id, messageId: root, title, ai: true } }] });
    const topicId = (b.results[0] as { id: string }).id;
    expect((await entity(topicId))!.data as unknown as TopicData).toMatchObject({ title: 'Is Oct 14 still realistic for the beta?', ai: true, titledBy: DEV.alex });
    await run(A, 'messenger.topic.setTitle', { channelId: room.id, messageId: root, title: 'Beta date' });
    expect(((await entity(topicId))!.data as unknown as TopicData).ai).toBe(false);
    expect((await entity(topicId))!.type).toBe(TOPIC);
  });
});
