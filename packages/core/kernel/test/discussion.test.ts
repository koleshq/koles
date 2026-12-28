/**
 * Discussions and messages in the core (ADR 0009, ADR 0018 §2): a discussion bound to a task is seen by exactly
 * the task's audience, a standalone one by the audience its owner sets; a new member of that audience gets the history
 * without a message row rewritten; edit → revision, delete → the text leaves the feed, search and AI context (the audit
 * keeps `{length, sha256}`); undo of edit and delete; mentions only of those who see it; reactions; one-level threads;
 * the 10 000-character limit; files on messages; relations from messages; the purge job; RLS. `dq` — a table-less test
 * module that uses `ctx.discussion`. The perf case (search over 50 000 messages, p95 ≤ 150 ms) runs only with KOLES_PERF.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, buildContext, changes, defineCommand, defineModule, DEV, DEV_EMAIL, FsBlobStore, KolesError, openapi, page, search, SPACE_HEADER, type Change } from '../src/index.ts';
import { boot, client, profileModules, type Jar } from './harness.ts';

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };
const inProfile = (m: string) => !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes(m);
const perfEnabled = !!process.env.KOLES_PERF;

/* ------------------------------------------------------------------ the test module: ctx.discussion from a module */

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-dq-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- dq keeps no tables: its objects live in the graph\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');
const aud = z.array(z.uuid()).nullable();

const dq = defineModule({
  name: 'dq',
  version: '0.0.1',
  title: 'Discussion probe',
  migrations,
  entities: { thing: { title: 'Thing', edit: 'write' } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  commands: {
    'dq.thing.create': defineCommand({
      input: z.object({ title: z.string(), audience: aud.default(null) }),
      description: 'a thing',
      action: 'write',
      handler: async (ctx, i) => {
        const id = randomUUID();
        ctx.entity({ id, type: 'dq.thing', title: i.title, state: 'open', audience: i.audience, data: { title: i.title } });
        return { id };
      },
    }),
    'dq.thing.discuss': defineCommand({
      input: z.object({ id: z.uuid(), note: z.string().optional() }),
      description: 'open the discussion of a thing and say something in it',
      action: 'write',
      handler: async (ctx, i) => {
        const d = await ctx.discussion.ensureFor(i.id);
        const m = i.note ? await ctx.discussion.post(d.id, { body: i.note }) : null;
        return { ...d, messageId: m?.id ?? null };
      },
    }),
    'dq.channel.create': defineCommand({
      input: z.object({ title: z.string(), audience: aud }),
      description: 'a channel = a standalone discussion of this module',
      action: 'write',
      handler: async (ctx, i) => ctx.discussion.create({ title: i.title, audience: i.audience }),
    }),
    'dq.channel.members': defineCommand({
      input: z.object({ id: z.uuid(), audience: aud }),
      description: 'set who is in the channel',
      action: 'write',
      handler: async (ctx, i) => ctx.discussion.setAudience(i.id, i.audience),
    }),
    'dq.channel.say': defineCommand({
      input: z.object({ id: z.uuid(), body: z.string(), mentions: z.array(z.uuid()).optional(), parentId: z.uuid().optional() }),
      description: 'post as the actor',
      action: 'write',
      handler: async (ctx, i) => ctx.discussion.post(i.id, { body: i.body, mentions: i.mentions, parentId: i.parentId }),
    }),
    'dq.channel.read': defineCommand({
      input: z.object({ id: z.uuid(), limit: z.number().optional(), before: z.string().optional() }),
      description: 'read the channel back (a command so that it runs in the module context)',
      action: 'write',
      handler: async (ctx, i) => ({ view: await ctx.discussion.get(i.id), page: (await ctx.discussion.get(i.id)) ? await ctx.discussion.messages(i.id, { limit: i.limit, before: i.before }) : null }),
    }),
  },
});

/* ------------------------------------------------------------------ harness */

const blobRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-discussion-files-'));
let sys: Awaited<ReturnType<typeof boot>>;
let general: string | undefined;
const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as Record<string, any>);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as KolesError).code ?? (e as Error).message;
  }
  return 'ok';
};
const entity = async (id: string) => (await sys.admin.query(`select type, title, audience, acl_ref, data, deleted_at, search_text from core.entity where id = $1`, [id])).rows[0];
const messagesOf = async (who: Who, discussionId: string) => (await page(sys.k, who.tenantId, who.actorId, { type: 'core.message', aclRef: discussionId })).entities;
const found = async (who: Who, q: string) => (await search(sys.k, who.tenantId, who.actorId, { q, types: ['core.message'] })).map((h) => h.id);
const aiCandidates = async (who: Who, text: string) => (await buildContext(sys.k, { tenantId: who.tenantId, actorId: who.actorId, text, today: '2026-09-28' })).candidates.map((c) => c.id);
const logRows = async (ids: string[]) => Number((await sys.admin.query(`select count(*) from core.sync_log where entity_id = any($1::uuid[])`, [ids])).rows[0].count);
const head = async (tenantId = DEV.acme) => Number((await sys.admin.query(`select seq from core.tenant_sync where tenant_id = $1`, [tenantId])).rows[0].seq);
const all = async (who: Who, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, who.tenantId, who.actorId, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
const standalone = async (who: Who, title: string, audience: string[] | null) => (await run(who, 'core.discussion.create', { title, audience })).id as string;
const post = async (who: Who, input: Record<string, unknown>) => (await run(who, 'core.message.post', input)) as { id: string; discussionId: string; mentions: string[] };
const privateTask = async (title: string) => (await run(A, 'tasks.task.create', { title, projectId: null })).id as string;

beforeAll(async () => {
  sys = await boot('koles_test_discussion', [dq, ...(await profileModules())], { events: false, blobs: new FsBlobStore(blobRoot) });
  if (inProfile('tasks')) general = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project'`, [DEV.acme])).rows[0].id;
});
afterAll(() => sys?.close());

/* ------------------------------------------------------------------ bound to an object */

describe.skipIf(!inProfile('tasks'))('a discussion bound to a task is seen by exactly the task’s audience', () => {
  it('the first message creates it; only the task’s audience sees it, its messages, their search hits', async () => {
    const task = await privateTask('Quarterly budget review');
    const m1 = await post(A, { subjectId: task, body: 'Budget draft zebrafinch is ready for review' });
    const d = await entity(m1.discussionId);
    expect(d).toMatchObject({ type: 'core.discussion', acl_ref: task, audience: null, deleted_at: null });
    expect(d.data).toMatchObject({ subjectId: task, subjectType: 'tasks.task', parentModule: 'tasks', messageCount: 1 });
    // A second message to the same object lands in the same discussion (one per object).
    const m2 = await post(A, { subjectId: task, body: 'second' });
    expect(m2.discussionId).toBe(m1.discussionId);
    expect((await run(A, 'core.discussion.create', { subjectId: task })).id).toBe(m1.discussionId);

    const alexBoot = await bootstrap(sys.k, DEV.acme, DEV.alex);
    expect(alexBoot.entities.some((e) => e.id === m1.discussionId)).toBe(true);
    expect(alexBoot.entities.some((e) => e.type === 'core.message')).toBe(false); // lazy: never in the bootstrap
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.id === m1.discussionId)).toBe(false);
    expect((await messagesOf(A, m1.discussionId)).map((e) => e.id)).toEqual([m2.id, m1.id]);
    expect(await messagesOf(M, m1.discussionId)).toEqual([]);
    expect(await found(A, 'zebrafinch')).toEqual([m1.id]);
    expect(await found(M, 'zebrafinch')).toEqual([]);
    expect(await found(B, 'zebrafinch')).toEqual([]);
    expect(await fails(post(M, { discussionId: m1.discussionId, body: 'let me in' }))).toBe('not_found');
    expect(await fails(post(M, { subjectId: task, body: 'let me in' }))).toBe('not_found');
    expect(await fails(post(B, { discussionId: m1.discussionId, body: 'cross-space' }))).toBe('not_found');
  });

  it('adding a person to the task’s audience opens the history to them — no message row is rewritten', async () => {
    const task = await privateTask('Hiring plan');
    const ids: string[] = [];
    let discussionId = '';
    for (let i = 0; i < 5; i++) {
      const m = await post(A, { subjectId: task, body: `hiring note ${i} quokkaword` });
      ids.push(m.id);
      discussionId = m.discussionId;
    }
    const rows = await logRows(ids);
    const since = await head();
    expect(await messagesOf(M, discussionId)).toEqual([]);
    await run(A, 'tasks.task.update', { id: task, assigneeId: DEV.maria });
    expect(await logRows(ids)).toBe(rows); // 0 new journal rows for the messages
    expect((await messagesOf(M, discussionId)).map((e) => e.id).toSorted()).toEqual(ids.toSorted());
    expect((await found(M, 'quokkaword')).length).toBe(5);
    // The stream gives Maria the task, the eager discussion under it, and the marker to page the lazy messages.
    const cs = await all(M, since);
    expect(cs.some((c) => c.op === 'upsert' && c.entity.id === discussionId)).toBe(true);
    expect(cs.some((c) => c.op === 'acl' && c.change === 'widened' && c.rootId === task)).toBe(true);
    expect(cs.some((c) => c.op === 'upsert' && ids.includes(c.entity.id))).toBe(false);
  });

  it('a discussion of a public task is the whole space’s; a module can open the same one (`ctx.discussion.ensureFor`)', async () => {
    const task = (await run(A, 'tasks.task.create', { title: 'Public roadmap', projectId: general })).id as string;
    const m = await post(A, { subjectId: task, body: 'roadmap talk' });
    expect((await messagesOf(M, m.discussionId)).map((e) => e.id)).toEqual([m.id]);
    // The module lands on the same row (0009 p.3: the task's tab and a channel in object mode are one object).
    const thing = (await run(A, 'dq.thing.create', { title: 'thing' })).id as string;
    const viaModule = await run(M, 'dq.thing.discuss', { id: thing, note: 'from a module' });
    expect(viaModule.created).toBe(true);
    const again = await run(A, 'dq.thing.discuss', { id: thing });
    expect(again).toMatchObject({ id: viaModule.id, created: false });
    expect((await entity(viaModule.messageId)).data).toMatchObject({ authorId: DEV.maria, body: 'from a module', parentModule: 'dq' });
  });
});

/* ------------------------------------------------------------------ standalone */

describe('a standalone discussion is seen by the audience its owner sets', () => {
  it('core-owned: its creator is always in it; a new member gets the history without rewritten rows', async () => {
    const d = await standalone(A, 'Leadership', [DEV.alex]);
    expect((await entity(d)).audience).toEqual([DEV.alex]);
    const m = await post(A, { discussionId: d, body: 'offsite plan pangolinword' });
    expect(await messagesOf(M, d)).toEqual([]);
    expect(await found(M, 'pangolinword')).toEqual([]);
    const rows = await logRows([m.id]);
    await run(A, 'core.discussion.update', { id: d, audience: [DEV.maria] }); // Alex stays in: nobody locks themselves out
    expect((await entity(d)).audience).toEqual([DEV.alex, DEV.maria].toSorted());
    expect(await logRows([m.id])).toBe(rows);
    expect((await messagesOf(M, d)).map((e) => e.id)).toEqual([m.id]);
    expect(await found(M, 'pangolinword')).toEqual([m.id]);
    // Only its creator or an owner/admin changes it; a guest may not start one; strangers cannot be in the audience.
    expect(await fails(run(M, 'core.discussion.update', { id: d, title: 'mine now' }))).toBe('forbidden');
    expect(await fails(standalone(A, 'with a stranger', [DEV.bob]))).toBe('bad_input');
  });

  it('module-owned (`ctx.discussion`): the module sets the audience; a person cannot; `get` / `messages` read in the actor’s rights', async () => {
    const ch = (await run(A, 'dq.channel.create', { title: 'design', audience: [DEV.alex] })).id as string;
    expect((await entity(ch)).data).toMatchObject({ ownerModule: 'dq', parentModule: 'dq' });
    const said = await run(A, 'dq.channel.say', { id: ch, body: 'hello channel', mentions: [DEV.maria] });
    expect(said.mentions).toEqual([]); // Maria does not see the channel: no mention
    expect((await run(M, 'dq.channel.read', { id: ch })).view).toBeNull();
    expect(await fails(run(M, 'dq.channel.say', { id: ch, body: 'hi' }))).toBe('not_found');
    expect(await fails(run(A, 'core.discussion.update', { id: ch, audience: null }))).toBe('forbidden');
    await run(A, 'dq.channel.members', { id: ch, audience: [DEV.alex, DEV.maria] });
    const read = await run(M, 'dq.channel.read', { id: ch });
    expect(read.view).toMatchObject({ id: ch, ownerModule: 'dq', audience: [DEV.alex, DEV.maria].toSorted(), messageCount: 1, archived: false });
    expect(read.page.messages.map((x: { body: string }) => x.body)).toEqual(['hello channel']);
    // A module sets only its own discussions.
    const core = await standalone(A, 'not dq’s', null);
    expect(await fails(run(A, 'dq.channel.members', { id: core, audience: null }))).toBe('not_found');
    // Paging through the module API: newest first, a cursor to the older page.
    for (let i = 0; i < 3; i++) await run(M, 'dq.channel.say', { id: ch, body: `page ${i}` });
    const p1 = (await run(M, 'dq.channel.read', { id: ch, limit: 2 })).page;
    expect(p1.messages.map((x: { body: string }) => x.body)).toEqual(['page 2', 'page 1']);
    const p2 = (await run(M, 'dq.channel.read', { id: ch, limit: 2, before: p1.next })).page;
    expect(p2.messages.map((x: { body: string }) => x.body)).toEqual(['page 0', 'hello channel']);
    expect(p2.next).toBeNull();
  });

  it('archive hides the discussion with its messages; restore brings both back; a bound one goes only when empty', async () => {
    const d = await standalone(A, 'to archive', null);
    const m = await post(A, { discussionId: d, body: 'archived words wombatword' });
    await run(A, 'core.discussion.archive', { id: d });
    expect(await messagesOf(M, d)).toEqual([]);
    expect(await found(M, 'wombatword')).toEqual([]);
    expect(await fails(post(A, { discussionId: d, body: 'x' }))).toBe('not_found');
    await run(A, 'core.discussion.restore', { id: d });
    expect((await messagesOf(M, d)).map((e) => e.id)).toEqual([m.id]);
    if (inProfile('tasks')) {
      const task = (await run(A, 'tasks.task.create', { title: 'bound archive', projectId: general })).id as string;
      const b = await post(A, { subjectId: task, body: 'still here' });
      expect(await fails(run(A, 'core.discussion.archive', { id: b.discussionId }))).toBe('conflict');
    }
  });
});

/* ------------------------------------------------------------------ edit, delete, undo */

describe('edit and delete', () => {
  it('an edit keeps the old text as a revision, marks the message edited; only its author edits', async () => {
    const d = await standalone(A, 'edits', null);
    const m = await post(A, { discussionId: d, body: 'first version' });
    expect(await fails(run(M, 'core.message.edit', { id: m.id, body: 'hijack' }))).toBe('forbidden');
    expect(await run(A, 'core.message.edit', { id: m.id, body: 'first version' })).toEqual({ id: m.id, changed: false });
    await run(A, 'core.message.edit', { id: m.id, body: 'second version' });
    await run(A, 'core.message.edit', { id: m.id, body: 'third version' });
    const e = await entity(m.id);
    expect(e.title).toBe('third version');
    expect(e.data).toMatchObject({ body: 'third version', rev: 2 });
    expect(e.data.editedAt).toEqual(expect.any(String));
    const c = client(sys.k);
    try {
      const [alex, maria] = [await c.signIn(DEV_EMAIL.alex), await c.signIn(DEV_EMAIL.maria)];
      const revs = async (jar: Jar, space = 'acme') => c.json(jar, 'GET', `/v1/messages/${m.id}/revisions`, undefined, space);
      expect((await revs(maria)).body.revisions.map((r: { rev: number; body: string }) => [r.rev, r.body])).toEqual([
        [2, 'second version'],
        [1, 'first version'],
      ]);
      expect((await revs(alex)).status).toBe(200);
      const bob = await c.signIn(DEV_EMAIL.bob);
      expect((await revs(bob, 'globex')).status).toBe(404); // another space's message
      // Through the network surface: post and edit are ordinary /v1/commands.
      const posted = await c.json(alex, 'POST', '/v1/commands/core.message.post', { input: { discussionId: d, body: 'over http' } }, 'acme', { 'x-koles-source': 'ui' });
      expect(posted.status).toBe(200);
      expect(posted.body.seq).toEqual(expect.any(Number));
      expect((await entity(posted.body.result.id)).data).toMatchObject({ body: 'over http', source: 'ui' });
    } finally {
      await c.close();
    }
  });

  it('a delete takes the text out of the feed, search and AI context at once; the audit keeps {length, sha256}', async () => {
    const word = `narwhal${randomUUID().slice(0, 6)}`;
    const d = await standalone(A, 'deletes', null);
    const m = await post(A, { discussionId: d, body: `the secret is ${word} indeed` });
    await run(A, 'core.message.edit', { id: m.id, body: `the secret is still ${word}` });
    expect(await found(M, word)).toEqual([m.id]);
    expect(await aiCandidates(M, word)).toContain(m.id);
    const item = (await buildContext(sys.k, { tenantId: DEV.acme, actorId: DEV.maria, text: word, today: '2026-09-28' })).candidates.find((x) => x.id === m.id)!;
    expect(item.data).toMatchObject({ body: `the secret is still ${word}`, authorId: DEV.alex, discussionId: d });
    expect(await fails(run(M, 'core.message.delete', { id: m.id }))).toBe('forbidden'); // neither author nor owner/admin

    await run(A, 'core.message.delete', { id: m.id });
    expect(await found(M, word)).toEqual([]);
    expect(await found(A, word)).toEqual([]);
    expect(await aiCandidates(A, word)).not.toContain(m.id);
    expect(await messagesOf(A, d)).toEqual([]);
    const e = await entity(m.id);
    expect(e.deleted_at).not.toBeNull();
    expect(e.search_text).toBe('');
    expect(JSON.stringify(e)).not.toContain(word);
    const leak = async (sql: string) => Number((await sys.admin.query(sql, [`%${word}%`])).rows[0].count);
    expect(await leak(`select count(*) from core.sync_log where data::text like $1 or title like $1`)).toBe(0); // every earlier row scrubbed
    expect(await leak(`select count(*) from core.audit_log where input::text like $1`)).toBe(0);
    expect(await leak(`select count(*) from core.outbox where payload::text like $1`)).toBe(0);
    expect(await leak(`select count(*) from core.command_log where result::text like $1`)).toBe(0);
    const audit = (await sys.admin.query(`select command, input from core.audit_log where command like 'core.message.%' and input->>'id' = $1 or (command = 'core.message.post' and input->>'discussionId' = $2) order by id`, [m.id, d])).rows;
    expect(audit.map((r) => r.command)).toEqual(['core.message.post', 'core.message.edit', 'core.message.delete']);
    expect(audit[0].input.body).toEqual({ length: `the secret is ${word} indeed`.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // The revisions of a deleted message are no longer read by anyone.
    const c = client(sys.k);
    try {
      const alex = await c.signIn(DEV_EMAIL.alex);
      expect((await c.json(alex, 'GET', `/v1/messages/${m.id}/revisions`, undefined, 'acme')).status).toBe(404);
    } finally {
      await c.close();
    }
    // Only the undo snapshot (core.message) keeps the body, for the undo window.
    expect((await sys.admin.query(`select body from core.message where id = $1`, [m.id])).rows[0].body).toContain(word);
  });

  it('undo of an edit and of a delete (a command transaction), and core.message.restore', async () => {
    const word = `axolotl${randomUUID().slice(0, 6)}`;
    const d = await standalone(A, 'undo', null);
    const m = await post(A, { discussionId: d, body: `original ${word}` });
    const edit = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.message.edit', input: { id: m.id, body: 'rewritten' } }] });
    expect((await entity(m.id)).data.body).toBe('rewritten');
    const u1 = await sys.k.undo({ ...A, txId: edit.txId });
    expect(u1.conflicts).toEqual([]);
    expect((await entity(m.id)).data.body).toBe(`original ${word}`);

    const del = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.message.delete', input: { id: m.id } }] });
    expect(await found(M, word)).toEqual([]);
    const u2 = await sys.k.undo({ ...A, txId: del.txId });
    expect(u2).toMatchObject({ conflicts: [], undone: [{ id: m.id, type: 'core.message' }] });
    expect(await found(M, word)).toEqual([m.id]);
    expect((await entity(d)).data.messageCount).toBe(1);

    await run(A, 'core.message.delete', { id: m.id });
    await run(A, 'core.message.restore', { id: m.id });
    expect((await entity(m.id)).data.body).toBe(`original ${word}`);

    // The first message of an object, undone: the message goes and the discussion it created is archived — its own
    // counters, changed by the undo itself, are not a conflict.
    if (inProfile('tasks')) {
      const task = (await run(A, 'tasks.task.create', { title: 'undo first message', projectId: general })).id as string;
      const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.message.post', input: { subjectId: task, body: 'oops' } }] });
      const posted = b.results[0] as { id: string; discussionId: string };
      const u3 = await sys.k.undo({ ...A, txId: b.txId });
      expect(u3.conflicts).toEqual([]);
      expect(u3.undone.map((x) => x.type).toSorted()).toEqual(['core.discussion', 'core.message']);
      expect((await entity(posted.id)).deleted_at).not.toBeNull();
      expect((await entity(posted.discussionId)).deleted_at).not.toBeNull();
      // The next first message brings the same discussion back.
      expect((await post(A, { subjectId: task, body: 'again' })).discussionId).toBe(posted.discussionId);
    }
  });

  it('the purge job erases a deleted message’s text after the undo window; it cannot be restored after that', async () => {
    const word = `okapi${randomUUID().slice(0, 6)}`;
    const d = await standalone(A, 'purge', null);
    const m = await post(A, { discussionId: d, body: `one ${word}` });
    await run(A, 'core.message.edit', { id: m.id, body: `two ${word}` });
    const del = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.message.delete', input: { id: m.id } }] });
    const early = await sys.k.runCoreJob('message-purge', { tenantId: DEV.acme });
    expect(early.failed).toEqual([]);
    expect((await sys.admin.query(`select purged_at from core.message where id = $1`, [m.id])).rows[0].purged_at).toBeNull(); // still in the window
    const later = await sys.k.runCoreJob('message-purge', { tenantId: DEV.acme, now: new Date(Date.now() + sys.k.undoWindowMs + 60_000) });
    expect(later.ran).toEqual([{ tenantId: DEV.acme, result: { purged: expect.any(Number) }, replayed: false }]);
    const leak = async (sql: string) => Number((await sys.admin.query(sql, [`%${word}%`])).rows[0].count);
    expect(await leak(`select count(*) from core.message where body like $1`)).toBe(0);
    expect(await leak(`select count(*) from core.message_revision where body like $1`)).toBe(0);
    expect(await leak(`select count(*) from core.command_tx where changes::text like $1`)).toBe(0);
    expect(await leak(`select count(*) from core.entity where data::text like $1 or search_text like $1 or title like $1`)).toBe(0);
    expect(await fails(run(A, 'core.message.restore', { id: m.id }))).toBe('not_found');
    expect(await fails(sys.k.undo({ ...A, txId: del.txId }))).toBe('not_found'); // (in real time the undo window closed first)
  });
});

/* ------------------------------------------------------------------ mentions, reactions, threads, limits */

describe('mentions, reactions, threads, limits', () => {
  it('a mention reaches only who sees the discussion; the event carries ids, never text', async () => {
    const d = await standalone(A, 'private room', [DEV.alex]);
    const m = await post(A, { discussionId: d, body: '@maria @alex @bob look', mentions: [DEV.maria, DEV.alex, DEV.bob, DEV.alex] });
    expect(m.mentions).toEqual([DEV.alex]);
    expect((await entity(m.id)).data.mentions).toEqual([DEV.alex]);
    const ev = (await sys.admin.query(`select payload from core.outbox where name = 'core.message.posted' and payload->>'messageId' = $1`, [m.id])).rows;
    expect(ev).toEqual([{ payload: { messageId: m.id, discussionId: d, subjectId: null, ownerModule: null, authorId: DEV.alex, mentions: [DEV.alex], parentId: null, createdAt: (await entity(m.id)).data.createdAt } }]);
    await run(A, 'core.discussion.update', { id: d, audience: [DEV.alex, DEV.maria] });
    await run(A, 'core.message.edit', { id: m.id, body: '@maria @alex look again', mentions: [DEV.maria, DEV.alex] });
    expect((await entity(m.id)).data.mentions).toEqual([DEV.maria, DEV.alex]);
    const edited = (await sys.admin.query(`select payload from core.outbox where name = 'core.message.edited' and payload->>'messageId' = $1`, [m.id])).rows;
    expect(edited.map((r) => r.payload.mentions)).toEqual([[DEV.maria]]); // the edit names whom it newly mentions
  });

  it('reactions: one per person and emoji, removable, ≤ 20 kinds; the summary rides the message', async () => {
    const d = await standalone(A, 'reactions', null);
    const m = await post(A, { discussionId: d, body: 'react to me' });
    expect(await run(A, 'core.message.react', { id: m.id, emoji: '👍' })).toMatchObject({ changed: true });
    expect(await run(A, 'core.message.react', { id: m.id, emoji: '👍' })).toMatchObject({ changed: false });
    await run(M, 'core.message.react', { id: m.id, emoji: '👍' });
    await run(M, 'core.message.react', { id: m.id, emoji: '🎉' });
    expect((await entity(m.id)).data.reactions).toEqual({ '👍': [DEV.alex, DEV.maria], '🎉': [DEV.maria] });
    await run(A, 'core.message.unreact', { id: m.id, emoji: '👍' });
    await run(M, 'core.message.unreact', { id: m.id, emoji: '🎉' });
    expect((await entity(m.id)).data.reactions).toEqual({ '👍': [DEV.maria] });
    for (let i = 0; i < 19; i++) await run(A, 'core.message.react', { id: m.id, emoji: `e${i}` });
    expect(await fails(run(A, 'core.message.react', { id: m.id, emoji: 'one-too-many' }))).toBe('conflict');
    expect(await fails(run(A, 'core.message.react', { id: m.id, emoji: 'e3' }))).toBe('ok'); // an existing kind is fine
    expect(await fails(run(B, 'core.message.react', { id: m.id, emoji: '👍' }))).toBe('not_found');
  });

  it('a thread is one level: a reply to a reply is refused; the first message counts its replies', async () => {
    const d = await standalone(A, 'threads', null);
    const root = await post(A, { discussionId: d, body: 'root' });
    const reply = await post(M, { discussionId: d, body: 'reply', parentId: root.id });
    expect(await fails(post(A, { discussionId: d, body: 'reply to reply', parentId: reply.id }))).toBe('bad_input');
    const other = await standalone(A, 'other', null);
    expect(await fails(post(A, { discussionId: other, body: 'wrong thread', parentId: root.id }))).toBe('not_found');
    expect((await entity(root.id)).data).toMatchObject({ replyCount: 1, lastReplyAt: expect.any(String) });
    expect((await entity(reply.id)).data.parentId).toBe(root.id);
    const thread = await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', parent: root.id });
    expect(thread.entities.map((e) => e.id)).toEqual([reply.id]);
    await run(M, 'core.message.delete', { id: reply.id });
    expect((await entity(root.id)).data.replyCount).toBe(0);
  });

  it('a body over 10 000 characters is refused; exactly 10 000 is fine', async () => {
    const d = await standalone(A, 'limits', null);
    expect(await fails(post(A, { discussionId: d, body: 'x'.repeat(10_001) }))).toBe('bad_input');
    expect(await fails(run(A, 'dq.channel.say', { id: (await run(A, 'dq.channel.create', { title: 'l', audience: null })).id, body: 'x'.repeat(10_001) }))).toBe('bad_input');
    const ok = await post(A, { discussionId: d, body: 'y'.repeat(10_000) });
    expect(await fails(run(A, 'core.message.edit', { id: ok.id, body: 'z'.repeat(10_001) }))).toBe('bad_input');
    expect(await fails(post(A, { body: 'nowhere' }))).toBe('bad_input');
  });
});

/* ------------------------------------------------------------------ files and relations of messages */

describe('files on messages, relations from core entities', () => {
  it('its author attaches a file to a message; the file is read through the discussion and leaves with the message', async () => {
    const d = await standalone(A, 'files', [DEV.alex]);
    const m = await post(A, { discussionId: d, body: 'see attached' });
    const c = client(sys.k);
    try {
      const [alex, maria] = [await c.signIn(DEV_EMAIL.alex), await c.signIn(DEV_EMAIL.maria)];
      const put = async (jar: Jar) => {
        const res = await c.http.app.request(`/v1/files?parent=${m.id}&name=note.txt`, {
          method: 'POST',
          headers: { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: 'acme', 'content-type': 'text/plain', 'content-length': '5' },
          body: new TextEncoder().encode('hello'),
          duplex: 'half',
        } as RequestInit);
        return { status: res.status, body: (await res.json()) as { id: string } };
      };
      const get = async (jar: Jar, id: string) => (await c.http.app.request(`/v1/files/${id}`, { headers: { origin: sys.k.publicUrl, cookie: jar.header } })).status;
      expect((await put(maria)).status).toBe(404); // she does not see the message
      const up = await put(alex);
      expect(up.status).toBe(201);
      expect(await entity(up.body.id)).toMatchObject({ acl_ref: d, audience: null });
      expect(await get(alex, up.body.id)).toBe(200);
      expect(await get(maria, up.body.id)).toBe(404);
      await run(A, 'core.discussion.update', { id: d, audience: [DEV.alex, DEV.maria] });
      expect(await get(maria, up.body.id)).toBe(200);
      expect((await put(maria)).status).toBe(403); // she sees it now, but only its author changes a message
      await run(A, 'core.message.delete', { id: m.id });
      expect((await entity(up.body.id)).deleted_at).not.toBeNull();
      expect(await get(alex, up.body.id)).toBe(404);
      await run(A, 'core.message.restore', { id: m.id });
      expect((await entity(up.body.id)).deleted_at).toBeNull();
    } finally {
      await c.close();
    }
  });

  it('a relation from a message is its author’s to make; from a discussion — its manager’s', async () => {
    const d = await standalone(A, 'relations', null);
    const m = await post(A, { discussionId: d, body: 'this relates' });
    const other = await post(M, { discussionId: d, body: 'target' });
    expect(await fails(run(M, 'core.relation.link', { type: 'core.related', fromId: m.id, toId: other.id }))).toBe('forbidden');
    const r = await run(A, 'core.relation.link', { type: 'core.related', fromId: m.id, toId: other.id });
    expect(r.created).toBe(true);
    const p = await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: d });
    expect(p.relations.map((x) => x.id)).toEqual([r.id]);
    expect(await fails(run(M, 'core.relation.link', { type: 'core.related', fromId: d, toId: m.id }))).toBe('forbidden');
    expect(await fails(run(A, 'core.relation.link', { type: 'core.related', fromId: d, toId: m.id }))).toBe('ok');
  });
});

/* ------------------------------------------------------------------ isolation, modules, API surface */

describe('isolation and the surface', () => {
  it('RLS: another space reads 0 rows of every discussion table', async () => {
    const d = await standalone(A, 'rls', null);
    const m = await post(A, { discussionId: d, body: 'rls' });
    await run(A, 'core.message.react', { id: m.id, emoji: '👀' });
    await run(A, 'core.message.edit', { id: m.id, body: 'rls 2' });
    // `foreign` — rows of other spaces than the one set (a module's onEnable may give Globex discussions of its own: M1)
    const count = async (tenant: string, table: string, foreign = false) => {
      await sys.admin.query('begin');
      try {
        await sys.admin.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
        await sys.admin.query('set local role koles_core');
        return Number((await sys.admin.query(`select count(*) from core.${table}${foreign ? ' where tenant_id <> $1' : ''}`, foreign ? [tenant] : [])).rows[0].count);
      } finally {
        await sys.admin.query('rollback');
      }
    };
    for (const t of ['discussion', 'message', 'message_reaction', 'message_revision']) {
      expect(await count(DEV.acme, t)).toBeGreaterThan(0);
      expect(await count(DEV.globex, t, true)).toBe(0);
    }
    // A module role cannot read them at all.
    await sys.admin.query('begin');
    try {
      await sys.admin.query(`select set_config('app.tenant_id', $1, true)`, [DEV.acme]);
      await sys.admin.query('set local role mod_dq');
      await expect(sys.admin.query(`select count(*) from core.message`)).rejects.toThrow(/permission denied/);
    } finally {
      await sys.admin.query('rollback');
    }
  });

  it('a discussion of a disabled module’s object is hidden with its messages, and back when enabled', async () => {
    const thing = (await run(A, 'dq.thing.create', { title: 'switch' })).id as string;
    const d = (await run(A, 'dq.thing.discuss', { id: thing, note: 'switchable ibexword' })).id as string;
    expect((await messagesOf(M, d)).length).toBe(1);
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'dq', false);
    try {
      expect(await messagesOf(M, d)).toEqual([]);
      expect(await found(M, 'ibexword')).toEqual([]);
      expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.id === d)).toBe(false);
      expect(await fails(post(M, { discussionId: d, body: 'x' }))).toBe('not_found');
    } finally {
      await sys.k.setEnabled(DEV.acme, DEV.alex, 'dq', true);
    }
    expect((await messagesOf(M, d)).length).toBe(1);
  });

  it('the commands and the revisions endpoint are in the OpenAPI; core.message is a lazy type', async () => {
    const doc = openapi(sys.k.manifests()) as { paths: Record<string, unknown> };
    for (const c of ['core.discussion.create', 'core.discussion.update', 'core.discussion.archive', 'core.discussion.restore', 'core.message.post', 'core.message.edit', 'core.message.delete', 'core.message.restore', 'core.message.react', 'core.message.unreact']) {
      expect(doc.paths[`/v1/commands/${c}`]).toBeTruthy();
    }
    expect(doc.paths['/v1/messages/{id}/revisions']).toBeTruthy();
    expect(sys.k.lazyTypes()).toContain('core.message');
    expect(sys.k.lazyTypes()).not.toContain('core.discussion');
  });
});

/* ------------------------------------------------------------------ dev reset */

describe('resetSpaceData (dev reset) clears the discussion tables too', () => {
  it('a space with a discussion, a mention, a reaction, a revision and a relation resets to zero; another space is untouched', async () => {
    const d = await standalone(A, 'reset me', null);
    const m1 = await post(A, { discussionId: d, body: '@maria hi', mentions: [DEV.maria] });
    const m2 = await post(M, { discussionId: d, body: 'target' });
    await run(A, 'core.message.react', { id: m1.id, emoji: '👍' });
    await run(A, 'core.message.edit', { id: m1.id, body: '@maria hi again', mentions: [DEV.maria] }); // → a revision
    await run(A, 'core.relation.link', { type: 'core.related', fromId: m1.id, toId: m2.id });

    // Globex (bob only — no second member to mention) gets its own discussion, reaction, revision and relation, so
    // an untouched-by-acme's-reset check has real rows to look at.
    const gd = await standalone(B, 'globex stays', null);
    const g1 = await post(B, { discussionId: gd, body: 'g1' });
    const g2 = await post(B, { discussionId: gd, body: 'g2' });
    await run(B, 'core.message.react', { id: g1.id, emoji: '🎉' });
    await run(B, 'core.message.edit', { id: g1.id, body: 'g1 edited' });
    await run(B, 'core.relation.link', { type: 'core.related', fromId: g1.id, toId: g2.id });

    // a discussion a module sets up in onEnable (the messenger's #general, M1) comes back with the reseed — not counted
    const rows = async (table: string, tenantId: string) =>
      Number((await sys.admin.query(`select count(*) as n from core.${table} where tenant_id = $1${table === 'discussion' ? ' and owner_module is null' : ''}`, [tenantId])).rows[0].n);
    const discussionTables = ['discussion', 'message', 'message_reaction', 'message_revision'];
    for (const t of discussionTables) expect(await rows(t, DEV.acme)).toBeGreaterThan(0);
    expect(await rows('inbox_item', DEV.acme)).toBeGreaterThan(0); // the mention
    expect(await rows('relation', DEV.acme)).toBeGreaterThan(0);
    const globexBefore = { discussion: await rows('discussion', DEV.globex), message: await rows('message', DEV.globex), message_reaction: await rows('message_reaction', DEV.globex), message_revision: await rows('message_revision', DEV.globex), relation: await rows('relation', DEV.globex) };
    for (const n of Object.values(globexBefore)) expect(n).toBeGreaterThan(0);

    await sys.k.resetSpaceData(DEV.acme, DEV.alex);

    // (Module onEnable reseeds after the wipe, e.g. tasks' default project — so `core.entity` itself is not asserted
    // empty here; the discussion/message/inbox/relation rows created above are what this is about.)
    for (const t of [...discussionTables, 'inbox_item', 'relation']) expect(await rows(t, DEV.acme)).toBe(0);
    // Globex's rows survive acme's reset untouched.
    expect({ discussion: await rows('discussion', DEV.globex), message: await rows('message', DEV.globex), message_reaction: await rows('message_reaction', DEV.globex), message_revision: await rows('message_revision', DEV.globex), relation: await rows('relation', DEV.globex) }).toEqual(globexBefore);
    // The space still works after the reset: a fresh discussion can be started.
    const again = await standalone(A, 'after reset', null);
    expect(await entity(again)).toMatchObject({ type: 'core.discussion' });
  });
});

/* ------------------------------------------------------------------ performance */

describe.skipIf(!perfEnabled)('performance (ADR 0018 §2: search finds a message in ≤ 150 ms p95 on 50 000 messages)', () => {
  it('p95 of message search over 50 000 messages stays under 150 ms, in the caller’s rights', async () => {
    // Real discussions (two open to everyone, one only Alex's), then 50 000 message entities under them straight into the
    // graph (the command path is measured elsewhere); the generated vector is computed by Postgres.
    const open1 = await standalone(A, 'perf open 1', null);
    const open2 = await standalone(A, 'perf open 2', null);
    const closed = await standalone(A, 'perf closed', [DEV.alex]);
    await sys.admin.query(
      `with w(words) as (select array['alpha','bravo','client','delta','echo','invoice','golf','hotel','india','juliet','kilo','lima','mike','november','oscar','papa','quebec','romeo','sierra','tango'])
       insert into core.entity (id, tenant_id, type, module, title, state, audience, acl_ref, data, search_text, created_at)
       select gen_random_uuid(), $1, 'core.message', 'core',
              initcap(words[1 + i % 20]) || ' ' || words[1 + (i / 20) % 20] || ' #' || i,
              'open', null, (array[$2::uuid, $3::uuid, $4::uuid])[1 + i % 3],
              jsonb_build_object('discussionId', (array[$2::uuid, $3::uuid, $4::uuid])[1 + i % 3], 'authorId', $5::uuid),
              initcap(words[1 + i % 20]) || ' ' || words[1 + (i / 20) % 20] || ' #' || i || ': ' || words[1 + (i * 7) % 20] || ' ' || words[1 + (i * 13) % 20] || ' and the rest of the message text.',
              now() - make_interval(secs => i)
       from generate_series(1, 50000) i, w`,
      [DEV.acme, open1, open2, closed, DEV.alex],
    );
    await sys.admin.query('analyze core.entity');
    const n = Number((await sys.admin.query(`select count(*) from core.entity where tenant_id = $1 and type = 'core.message'`, [DEV.acme])).rows[0].count);
    expect(n).toBeGreaterThanOrEqual(50_000);

    const queries = ['inv', 'client', 'alpha bravo', 'hotel india', 'clinet', 'invoce', 'tango sierra romeo', 'message text', 'nov', 'quebec 42', 'zzz nothing', 'k'];
    const find = (who: Who, q: string) => search(sys.k, who.tenantId, who.actorId, { q });
    for (const q of queries) await find(M, q); // warm-up
    const ms: number[] = [];
    for (let r = 0; r < 20; r++) {
      for (const q of queries) {
        const t0 = performance.now();
        await find(r % 2 ? A : M, q);
        ms.push(performance.now() - t0);
      }
    }
    const s = ms.toSorted((a, b) => a - b);
    const p = (x: number) => s[Math.min(s.length - 1, Math.floor(x * s.length))]!;
    console.log(`[search messages] ${n} messages, n=${ms.length}: p50 ${p(0.5).toFixed(1)} ms, p95 ${p(0.95).toFixed(1)} ms, max ${s.at(-1)!.toFixed(1)} ms`);
    expect(p(0.95)).toBeLessThanOrEqual(150);
    // Rights hold at scale: Maria never gets a message of the closed discussion.
    const hits = await search(sys.k, DEV.acme, DEV.maria, { q: 'invoice', types: ['core.message'], limit: 50 });
    expect(hits.length).toBeGreaterThan(0);
    const roots = (await sys.admin.query(`select acl_ref from core.entity where id = any($1::uuid[])`, [hits.map((h) => h.id)])).rows.map((r) => r.acl_ref);
    expect(roots).not.toContain(closed);
  }, 300_000); // filling 50 000 rows takes a while on a loaded machine; the timing assertion is the p95 above
});
