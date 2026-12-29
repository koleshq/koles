/**
 * The Objects section of the messenger (D31) against a real Postgres: the discussions of other modules' objects that
 * are a person's — they wrote there, were mentioned, or follow the object (`assigneeId` / `watcherIds` of its snapshot) —
 * with their unread counts, moved by the subscriber of `core.message.*`; opening one marks it read; who does not see the
 * object gets no row (and the client lists none). A probe module stands in for any module's object; with the tasks module
 * in the profile, the same runs on a task's own discussion (what its Discussion tab writes: `core.message.post {subjectId}`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, defineCommand, defineModule, DEV, KolesError, type ModuleManifest, type Source } from '@koles/core';
import type { ClientEntity } from '@koles/client';
import messenger from '../src/server.ts';
import { OBJECT_READ, followersOf, objectUnread, type ObjectReadData } from '../src/shared.ts';
import { subscribers, type MessageEvent } from '../src/subscribers.ts';
import { discussionSeen, needsMark, objectLabel, objectsOf, OBJECTS_MAX, setSeenStore } from '../src/client/objects.tsx';
import { messengerSidebar } from '../src/client/sidebar.tsx';
import { route } from '../src/client/model.ts';
import { makePredictors } from '../src/client/predictors.ts';
import { boot, profileModules, until } from '../../../core/kernel/test/harness.ts';

type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const inProfile = (m: string) => !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes(m);

const ev = (p: Partial<MessageEvent>) => ({ name: 'core.message.posted', payload: { messageId: 'm', discussionId: 'd', ownerModule: null, authorId: 'a', parentId: null, createdAt: '', ...p } }) as never;
const mark = (id: string, d: Partial<ObjectReadData>) => ent(id, OBJECT_READ, 'messenger', 'Object discussion', { discussionId: 'd1', subjectId: 's1', accountId: 'me', why: 'mention', lastReadAt: null, unread: 0, createdAt: '2026-09-29T08:00:00.000Z', ...d });
const get = (id: string) => (id === 's1' ? ent('s1', 'tasks.task', 'tasks', 'Plan', { key: 'WEB-7' }) : undefined);
const ent = (id: string, type: string, module: string, title: string, data: Record<string, unknown>): ClientEntity => ({ id, type, module, title, state: 'open', version: 1, data });

/* ------------------------------------------------------------------ a probe module: an object of “another module” */

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-objects-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- the probe keeps no tables\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');
const probe = defineModule({
  name: 'probe',
  version: '0.0.1',
  title: 'Probe',
  migrations,
  entities: { thing: { title: 'Thing', edit: 'write' } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  commands: {
    'probe.thing.create': defineCommand({
      input: z.object({ title: z.string(), key: z.string().optional(), audience: z.array(z.uuid()).nullable().default(null), assigneeId: z.uuid().nullable().default(null), watcherIds: z.array(z.uuid()).default([]) }),
      description: 'a thing with followers',
      action: 'write',
      handler: async (ctx, i) => {
        const id = randomUUID();
        ctx.entity({ id, type: 'probe.thing', title: i.title, state: 'open', audience: i.audience, data: { key: i.key ?? null, assigneeId: i.assigneeId, watcherIds: i.watcherIds } });
        return { id };
      },
    }),
  },
});

let sys: Awaited<ReturnType<typeof boot>>;
// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
const post = async (who: Who, input: Record<string, unknown>) => (await run(who, 'core.message.post', { id: randomUUID(), ...input })) as { id: string; discussionId: string };
const thing = async (input: Record<string, unknown>) => (await run(A, 'probe.thing.create', input)).id as string;

/** A person's mark of a discussion, as their client gets it (their bootstrap). */
async function markOf(who: string, discussionId: string) {
  const e = (await bootstrap(sys.k, DEV.acme, who)).entities.find((x) => x.type === OBJECT_READ && (x.data as unknown as ObjectReadData).discussionId === discussionId);
  return e ? (e.data as unknown as ObjectReadData) : undefined;
}
const unreadIs = (who: string, discussionId: string, n: number) => until(async () => (await markOf(who, discussionId))?.unread === n);

beforeAll(async () => {
  const mods: ModuleManifest[] = await profileModules();
  if (!mods.some((m) => m.name === 'messenger')) mods.push(messenger);
  sys = await boot('koles_test_messenger_objects', [probe, ...mods]);
});
afterAll(async () => {
  await sys?.close();
  fs.rmSync(migrations, { recursive: true, force: true });
});

describe('Objects — whose an object’s discussion is, and what is unread in it', () => {
  it('the author and the mentioned get a row; the mentioned has it unread, the author not; reading clears it; a deleted message leaves', async () => {
    const t = await thing({ title: 'Plan the launch', key: 'PRB-1' });
    const m1 = await post(A, { subjectId: t, body: 'Maria, a look before Friday?', mentions: [DEV.maria] });
    await unreadIs(DEV.maria, m1.discussionId, 1);
    expect(await markOf(DEV.maria, m1.discussionId)).toMatchObject({ subjectId: t, accountId: DEV.maria, why: 'mention', lastReadAt: null });
    expect(await markOf(DEV.alex, m1.discussionId)).toMatchObject({ subjectId: t, why: 'author', unread: 0 });
    // a second message counts up for Maria; nobody's own message is unread
    const m2 = await post(A, { subjectId: t, body: 'and the budget' });
    await unreadIs(DEV.maria, m1.discussionId, 2);
    // deleted — it leaves the count; restored — it comes back
    await run(A, 'core.message.delete', { id: m2.id });
    await unreadIs(DEV.maria, m1.discussionId, 1);
    await run(A, 'core.message.restore', { id: m2.id });
    await unreadIs(DEV.maria, m1.discussionId, 2);
    // Maria opens it: read
    expect(await run(M, 'messenger.object.read', { discussionId: m1.discussionId })).toEqual({ changed: true });
    expect(await markOf(DEV.maria, m1.discussionId)).toMatchObject({ unread: 0, lastReadAt: expect.any(String) });
    expect(await run(M, 'messenger.object.read', { discussionId: m1.discussionId })).toEqual({ changed: false });
    // her answer keeps it read for her and makes it unread for Alex
    await post(M, { subjectId: t, body: 'Sure' });
    await unreadIs(DEV.alex, m1.discussionId, 1);
    expect((await markOf(DEV.maria, m1.discussionId))?.unread).toBe(0);
    // a mark is one person's: Maria's is not in Alex's store
    const alexSees = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.filter((e) => e.type === OBJECT_READ && (e.data as unknown as ObjectReadData).discussionId === m1.discussionId);
    expect(alexSees.map((e) => (e.data as unknown as ObjectReadData).accountId)).toEqual([DEV.alex]);
  });

  it('a follower (assignee, watcher) gets it without being mentioned; one who does not see the object gets nothing', async () => {
    const open = await thing({ title: 'Watched', watcherIds: [DEV.maria] });
    const d1 = await post(A, { subjectId: open, body: 'status update' });
    await unreadIs(DEV.maria, d1.discussionId, 1);
    expect((await markOf(DEV.maria, d1.discussionId))?.why).toBe('follower');

    // Alex's own thing: Maria is its watcher and mentioned, but does not see it — no mention (the core's rule), no row
    const hidden = await thing({ title: 'Secret plan', audience: [DEV.alex], watcherIds: [DEV.maria], assigneeId: DEV.maria });
    const d2 = await post(A, { subjectId: hidden, body: 'Maria?', mentions: [DEV.maria] });
    await until(async () => (await markOf(DEV.alex, d2.discussionId)) !== undefined);
    const after = await post(A, { subjectId: hidden, body: 'one more' });
    await until(async () => (await sys.admin.query(`select 1 from core.message where id = $1`, [after.id])).rowCount === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(await markOf(DEV.maria, d2.discussionId)).toBeUndefined();
    const rows = (await sys.admin.query(`select account_id from mod_messenger.object_read where discussion_id = $1`, [d2.discussionId])).rows.map((r) => r.account_id);
    expect(rows).toEqual([DEV.alex]);
  });

  it('only the subscriber moves the counters; a channel’s messages are not objects', async () => {
    const t = await thing({ title: 'Guarded' });
    const d = await post(A, { subjectId: t, body: 'x' });
    const input = { kind: 'posted', messageId: randomUUID(), discussionId: d.discussionId, subjectId: t, authorId: DEV.alex, mentions: [DEV.maria], createdAt: new Date().toISOString() };
    await expect(run(A, 'messenger.object.track', input)).rejects.toMatchObject({ code: 'forbidden' } satisfies Partial<KolesError>);
    const commands = (x: ReturnType<typeof ev>) => subscribers['core.message.posted'](x).map((c) => c.command);
    expect(commands(ev({ ownerModule: 'messenger', subjectId: null }))).not.toContain('messenger.object.track');
    expect(commands(ev({ subjectId: 'thing' }))).toEqual(['messenger.object.track']);
    expect(subscribers['core.message.edited'](ev({ subjectId: 'thing', mentions: [] }))).toEqual([]);
  });
});

describe.skipIf(!inProfile('tasks'))('Objects — a task’s Discussion tab', () => {
  it('a message in the task’s discussion puts it into the Objects of its author and the mentioned; one who does not see the task gets none', async () => {
    const project = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project' and deleted_at is null order by created_at limit 1`, [DEV.acme])).rows[0]?.id as string;
    const task = (await run(A, 'tasks.task.create', { title: 'Draft the brief', projectId: project })).id as string;
    const m = await post(A, { subjectId: task, body: 'Maria, the numbers?', mentions: [DEV.maria] });
    await unreadIs(DEV.maria, m.discussionId, 1);
    expect(await markOf(DEV.alex, m.discussionId)).toMatchObject({ why: 'author', unread: 0 });
    await run(M, 'messenger.object.read', { discussionId: m.discussionId });
    await unreadIs(DEV.maria, m.discussionId, 0);

    const mine = (await run(A, 'tasks.task.create', { title: 'Private one', projectId: null })).id as string;
    const p = await post(A, { subjectId: mine, body: 'Maria?', mentions: [DEV.maria] });
    await until(async () => (await markOf(DEV.alex, p.discussionId)) !== undefined);
    expect(await markOf(DEV.maria, p.discussionId)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ the pure rules and the client */

describe('Objects — rules and the sidebar', () => {
  const mods = [
    { name: 'tasks', title: 'Tasks', icon: 'tasks' as const },
    { name: 'messenger', title: 'Messages', icon: 'chat' as const },
  ];

  it('followers are read from the snapshot’s conventional fields; one’s own message is never unread', () => {
    const u = '0199a000-0000-7000-8000-00000000a1e0';
    expect(followersOf({ assigneeId: u, watcherIds: [u, 'nope', 3] })).toEqual([u]);
    expect(followersOf({ title: 'x' })).toEqual([]);
    expect(objectUnread({ accountId: 'a', lastReadAt: null }, { authorId: 'b', createdAt: '2026-01-01T00:00:00Z' })).toBe(true);
    expect(objectUnread({ accountId: 'a', lastReadAt: null }, { authorId: 'a', createdAt: '2026-01-01T00:00:00Z' })).toBe(false);
    expect(objectUnread({ accountId: 'a', lastReadAt: '2026-01-02T00:00:00Z' }, { authorId: 'b', createdAt: '2026-01-01T00:00:00Z' })).toBe(false);
  });

  it('a row per mark whose object I see, titled by the object, latest first; an object not in my store is not listed', () => {
    const store = new Map<string, ClientEntity>([
      ['s1', ent('s1', 'tasks.task', 'tasks', 'Plan the launch', { key: 'WEB-7' })],
      ['s2', ent('s2', 'tasks.cycle', 'tasks', 'Cycle 3', {})],
      ['d1', ent('d1', 'core.discussion', 'core', 'Plan the launch', { subjectId: 's1', lastMessageAt: '2026-09-29T09:00:00.000Z' })],
      ['d2', ent('d2', 'core.discussion', 'core', 'Cycle 3', { subjectId: 's2', lastMessageAt: '2026-09-29T10:00:00.000Z' })],
    ]);
    const reads = [
      mark('r1', { unread: 2 }),
      mark('r2', { discussionId: 'd2', subjectId: 's2', why: 'author' }),
      mark('r3', { discussionId: 'd3', subjectId: 'hidden', unread: 5 }),
      mark('r4', { discussionId: 'd4', subjectId: 's1', accountId: 'someone else' }),
    ];
    const list = objectsOf(reads, (id) => store.get(id), 'me', mods);
    expect(list.map((o) => [o.label, o.unread, o.icon])).toEqual([
      ['Cycle 3', 0, 'tasks'],
      ['WEB-7 Plan the launch', 2, 'tasks'],
    ]);
    expect(objectLabel(ent('x', 't', 'm', 'WEB-7 already keyed', { key: 'WEB-7' }))).toBe('WEB-7 already keyed');
    // the read ones beyond the limit fall off; the unread ones stay
    const many = Array.from({ length: OBJECTS_MAX + 3 }, (_, n) => mark(`m${n}`, { discussionId: `x${n}`, subjectId: 's2', unread: n === 0 ? 1 : 0, createdAt: `2026-09-${String(n + 1).padStart(2, '0')}T00:00:00.000Z` }));
    const cut = objectsOf(many, (id) => store.get(id), 'me', mods);
    expect(cut).toHaveLength(OBJECTS_MAX + 1);
    expect(cut.some((o) => o.discussionId === 'x0')).toBe(true);
  });

  it('the section follows Direct messages, only when it has rows; a row opens `o/<discussion>` and is bold while unread', () => {
    const me = { account: { id: 'me' }, members: [] } as never;
    const none = messengerSidebar([], route(['o', 'd1']), me, { channel: false, dm: false });
    expect(none.map((s) => s.id)).not.toContain('objects');
    const rows = objectsOf([mark('r1', { unread: 2 })], (id) => (id === 's1' ? ent('s1', 'tasks.task', 'tasks', 'Plan', { key: 'WEB-7' }) : undefined), 'me', mods);
    const secs = messengerSidebar([], route(['o', 'd1']), me, { channel: false, dm: false }, undefined, undefined, undefined, undefined, rows);
    expect(secs.map((s) => s.id)).toEqual(['channels', 'dms', 'objects', 'decisions']);
    const row = secs.find((s) => s.id === 'objects')!.rows[0]!;
    expect(row).toMatchObject({ label: 'WEB-7 Plan', sub: 'o/d1', count: 2, unread: true, active: true, icon: { props: { name: 'tasks' } }, testId: 'messenger-nav-object-s1' });
  });

  it('opening one predicts it read at once', () => {
    const r = mark('r1', { unread: 3 });
    const patches = makePredictors(() => [r])['messenger.object.read']!({ discussionId: 'd1' }, { actorId: 'me', now: '2026-09-29T11:00:00.000Z', get: () => undefined });
    expect(patches).toEqual([{ op: 'upsert', entity: { ...r, data: { ...r.data, unread: 0, lastReadAt: '2026-09-29T11:00:00.000Z' } } }]);
  });

  it('a row of an object whose module shows its discussion hands it over (`?open=<ticket>`); else it is drawn here', () => {
    const me = { account: { id: 'me' }, members: [] } as never;
    const own = objectsOf([mark('r1', {})], get, 'me', mods, OBJECTS_MAX, new Map([['tasks.task', 'tasks']]));
    const none = objectsOf([mark('r1', {})], get, 'me', mods);
    expect([own[0]!.handoff, none[0]!.handoff]).toEqual([true, false]);
    const sub = (rows: typeof own) => messengerSidebar([], route([]), me, { channel: false, dm: false }, undefined, undefined, undefined, undefined, rows, 'T-1').find((x) => x.id === 'objects')!.rows[0]!.sub;
    expect([sub(own), sub(none)]).toEqual(['o/d1?open=T-1', 'o/d1']);
  });

  it('slots.discussionSeen: read to its end anywhere → `messenger.object.read`, only when there is something to mark', () => {
    const runs: unknown[] = [];
    let marks = [mark('r1', { unread: 2 })];
    setSeenStore({ entitiesOf: () => marks, run: (command: string, input: unknown) => {
        runs.push([command, input]);
        return Promise.resolve();
      } } as never);
    discussionSeen({ discussionId: 'd1', subjectId: 's1', lastMessageAt: 't' });
    discussionSeen({ discussionId: 'd2', subjectId: 's2', lastMessageAt: 't' }); // not mine
    discussionSeen({ discussionId: 'd1', subjectId: null, lastMessageAt: 't' }); // a standalone one (a channel's)
    marks = [mark('r1', { unread: 0, lastReadAt: '2026-09-29T09:00:00.000Z' })];
    discussionSeen({ discussionId: 'd1', subjectId: 's1', lastMessageAt: 't' }); // nothing unread
    setSeenStore(null);
    discussionSeen({ discussionId: 'd1', subjectId: 's1', lastMessageAt: 't' });
    expect(runs).toEqual([['messenger.object.read', { discussionId: 'd1' }]]);
    expect(needsMark([mark('r1', { lastReadAt: null })], { discussionId: 'd1' })).toBe(true);
  });
});
