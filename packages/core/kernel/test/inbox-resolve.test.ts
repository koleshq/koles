/**
 * ADR 0020: the producer's side of the inbox and the directory of members.
 *
 *   resolve    `ctx.inbox.resolve` — a module closes its own waiting items on the server: `done` (Done, marked `resolvedBy`)
 *              or `withdrawn` (gone); by dedup key, kind + subject or ids, for some recipients or all; another producer's
 *              item → `forbidden` (a dedup key is the producer's own namespace); the actor's core mention about the module's
 *              object — only their own and only as done; the recipient sees it live; the undo of the command transaction
 *              brings the items back in their earlier state (a later one — later), unless the recipient acted since;
 *              another space's items are out of reach.
 *   open       `ctx.inbox.open` — what the module may resolve, and nothing else.
 *   members    `ctx.members()` / `ctx.member(id)` in commands and queries — this space's people with name, role, time zone,
 *              never the email; a guest reads the same directory the client shows everyone; another space is not there.
 *
 * `ir` and `ir2` — table-less test modules (their objects live in the graph).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, defineCommand, defineModule, defineQuery, DEV, KolesError, type Change, type InboxItemData } from '../src/index.ts';
import { boot, profileModules } from './harness.ts';

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };
const GIA = '0199a000-0000-7000-8000-0000000020a0'; // a guest of Acme
const G: Who = { tenantId: DEV.acme, actorId: GIA, source: 'api' };

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-ir-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- no tables: the objects live in the graph\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');

/** A producer: things, items about them, and the producer's side of those items. */
const producer = (name: string) =>
  defineModule({
    name,
    version: '0.0.1',
    title: `Resolve probe ${name}`,
    migrations,
    entities: { thing: { title: 'Thing', edit: 'write' } },
    permissions: { roles: { owner: ['write', 'read'], member: ['write', 'read'], guest: ['read'] }, groups: { crew: ['read'] } },
    commands: {
      [`${name}.thing.create`]: defineCommand({
        input: z.object({ title: z.string(), notify: z.array(z.uuid()), dedupKey: z.string().optional() }),
        description: 'a thing and an item about it for these people',
        action: 'write',
        handler: async (ctx, i) => {
          const id = randomUUID();
          ctx.entity({ id, type: `${name}.thing`, title: i.title, state: 'open', audience: null, data: { title: i.title } });
          ctx.notify({ recipients: i.notify, kind: `${name}.ask`, section: 'asks', subjectId: id, title: `Asks: ${i.title}`, dedupKey: i.dedupKey });
          return { id };
        },
      }),
      [`${name}.thing.resolve`]: defineCommand({
        input: z.object({ sel: z.record(z.string(), z.unknown()), recipients: z.array(z.uuid()).optional(), as: z.enum(['done', 'withdrawn']) }),
        description: 'close items (ctx.inbox.resolve)',
        action: 'write',
        handler: async (ctx, i) => ctx.inbox.resolve({ ...(i.sel as { ids: string[] }), ...(i.recipients ? { recipients: i.recipients } : {}), as: i.as }),
      }),
      [`${name}.inbox.open`]: defineCommand({
        input: z.object({ filter: z.record(z.string(), z.unknown()).optional() }),
        description: 'the items it may resolve (ctx.inbox.open)',
        action: 'read',
        handler: async (ctx, i) => ({ items: await ctx.inbox.open(i.filter) }),
      }),
      [`${name}.room.create`]: defineCommand({
        input: z.object({ title: z.string() }),
        description: 'a standalone discussion of this module',
        action: 'write',
        handler: async (ctx, i) => ctx.discussion.create({ title: i.title, audience: null }),
      }),
      [`${name}.dir.read`]: defineCommand({
        input: z.object({}),
        description: 'the directory of members (ctx.members / ctx.member)',
        action: 'read',
        handler: async (ctx) => {
          const all = await ctx.members();
          all[0]!.name = 'mutated'; // a copy: the command's cache is not the module's to change
          return { all: await ctx.members(), me: await ctx.member(ctx.actorId), bob: await ctx.member(DEV.bob) };
        },
      }),
    },
    queries: {
      [`${name}.dir`]: defineQuery({ input: z.object({}), description: 'the directory in a query', handler: async (ctx) => ({ all: await ctx.members(), maria: await ctx.member(DEV.maria) }) }),
    },
  });

let sys: Awaited<ReturnType<typeof boot>>;
// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as any);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as KolesError).code ?? (e as Error).message;
  }
  return 'ok';
};
const head = async (tenantId = DEV.acme) => Number((await sys.admin.query(`select coalesce(max(seq), 0) as seq from core.tenant_sync where tenant_id = $1`, [tenantId])).rows[0].seq);
const stream = async (who: Who, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, who.tenantId, who.actorId, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
type Item = { id: string; data: InboxItemData };
const inboxOf = async (who: Who): Promise<Item[]> => (await bootstrap(sys.k, who.tenantId, who.actorId)).entities.filter((e) => e.type === 'core.inbox_item') as unknown as Item[];
const itemOf = async (who: Who, subjectId: string) => (await inboxOf(who)).find((i) => i.data.subjectId === subjectId);
const row = async (id: string) => (await sys.admin.query(`select state, resolved_by, archived_at, later_until from core.inbox_item where id = $1`, [id])).rows[0];
/** A thing of `module` by Alex with an item for each of `to`; returns the thing and the items by recipient. */
const thing = async (to: string[], opts: { module?: string; dedupKey?: string } = {}) => {
  const m = opts.module ?? 'ir';
  const { id } = await run(A, `${m}.thing.create`, { title: `thing ${randomUUID().slice(0, 4)}`, notify: to, dedupKey: opts.dedupKey });
  const items = (await sys.admin.query(`select id, recipient_id from core.inbox_item where subject_id = $1`, [id])).rows as Array<{ id: string; recipient_id: string }>;
  return { id, item: Object.fromEntries(items.map((x) => [x.recipient_id, x.id])) as Record<string, string> };
};

beforeAll(async () => {
  sys = await boot('koles_test_inbox_resolve', [producer('ir'), producer('ir2'), ...(await profileModules())], { events: false });
  await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, 'gia@outside.test', 'Gia', true) on conflict do nothing`, [GIA]);
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, GIA]);
  await sys.admin.query(`update core.account set time_zone = 'Europe/Berlin' where id = $1`, [DEV.maria]);
  for (const t of [DEV.acme, DEV.globex]) for (const m of ['ir', 'ir2']) await sys.k.setEnabled(t, t === DEV.acme ? DEV.alex : DEV.bob, m, true);
});
afterAll(() => sys?.close());

/* ------------------------------------------------------------------ resolve */

describe('ctx.inbox.resolve: the producer closes its own items on the server', () => {
  it('done by dedup key: the item goes to Done marked resolved — live, for the recipient only', async () => {
    const t = await thing([DEV.maria], { dedupKey: `k-${randomUUID()}` });
    const since = await head();
    const r = await run(A, 'ir.thing.resolve', { sel: { dedupKey: (await sys.admin.query(`select dedup_key from core.inbox_item where id = $1`, [t.item[DEV.maria]])).rows[0].dedup_key }, as: 'done' });
    expect(r.ids).toEqual([t.item[DEV.maria]]);
    expect((await itemOf(M, t.id))?.data).toMatchObject({ state: 'done', resolvedBy: 'ir' });
    expect(await row(t.item[DEV.maria]!)).toMatchObject({ state: 'done', resolved_by: 'ir', archived_at: null });
    const live = (await stream(M, since)).find((c) => c.op === 'upsert' && c.entity.id === t.item[DEV.maria]);
    expect(live && live.op === 'upsert' && live.entity.data).toMatchObject({ state: 'done', resolvedBy: 'ir' });
    expect((await stream(A, since)).some((c) => (c.op === 'upsert' && c.entity.id === t.item[DEV.maria]) || (c.op === 'delete' && c.id === t.item[DEV.maria]))).toBe(false);
    // again: nothing is waiting any more
    expect((await run(A, 'ir.thing.resolve', { sel: { kind: 'ir.ask', subjectId: t.id }, as: 'done' })).ids).toEqual([]);
    // audited
    const audit = (await sys.admin.query(`select input from core.audit_log where command = 'core.inbox.resolve' and input->'items' ? $1`, [t.item[DEV.maria]])).rows;
    expect(audit).toEqual([{ input: { module: 'ir', as: 'done', items: [t.item[DEV.maria]] } }]);
  });

  it('withdrawn by kind + subject: the item is gone — out of the bootstrap, a delete in the stream, no action on it', async () => {
    const t = await thing([DEV.maria]);
    const since = await head();
    expect((await run(A, 'ir.thing.resolve', { sel: { kind: 'ir.ask', subjectId: t.id }, as: 'withdrawn' })).ids).toEqual([t.item[DEV.maria]]);
    expect(await itemOf(M, t.id)).toBeUndefined();
    expect((await stream(M, since)).some((c) => c.op === 'delete' && c.id === t.item[DEV.maria])).toBe(true);
    const r = await row(t.item[DEV.maria]!);
    expect(r).toMatchObject({ state: 'withdrawn', resolved_by: 'ir' });
    expect(r.archived_at).not.toBeNull();
    expect(await fails(run(M, 'core.inbox.restore', { id: t.item[DEV.maria] }))).toBe('not_found');
    // a new notification with the same key is a new item (the withdrawn one does not count up)
    const key = `w-${randomUUID()}`;
    const t2 = await thing([DEV.maria], { dedupKey: key });
    await run(A, 'ir.thing.resolve', { sel: { dedupKey: key }, as: 'withdrawn' });
    await run(A, 'ir.thing.create', { title: 'again', notify: [DEV.maria], dedupKey: key });
    expect((await sys.admin.query(`select count(*)::int as n from core.inbox_item where dedup_key = $1`, [key])).rows[0].n).toBe(2);
    expect(await itemOf(M, t2.id)).toBeUndefined();
  });

  it('recipients: only theirs; the others keep waiting', async () => {
    const t = await thing([DEV.maria, GIA]);
    expect((await run(A, 'ir.thing.resolve', { sel: { kind: 'ir.ask', subjectId: t.id }, recipients: [DEV.maria], as: 'done' })).ids).toEqual([t.item[DEV.maria]]);
    expect((await row(t.item[GIA]!)).state).toBe('open');
    expect((await itemOf(G, t.id))?.data.state).toBe('open');
  });

  it('another producer’s items: by id or kind → forbidden; a dedup key never reaches them', async () => {
    const key = `shared-${randomUUID()}`;
    const mine = await thing([DEV.maria], { dedupKey: key });
    const theirs = await thing([DEV.maria], { module: 'ir2', dedupKey: key });
    expect(await fails(run(A, 'ir.thing.resolve', { sel: { ids: [theirs.item[DEV.maria]] }, as: 'done' }))).toBe('forbidden');
    expect(await fails(run(A, 'ir.thing.resolve', { sel: { ids: [mine.item[DEV.maria], theirs.item[DEV.maria]] }, as: 'done' }))).toBe('forbidden');
    expect(await fails(run(A, 'ir.thing.resolve', { sel: { kind: 'ir2.ask', subjectId: theirs.id }, as: 'withdrawn' }))).toBe('forbidden');
    expect((await row(mine.item[DEV.maria]!)).state).toBe('open'); // all or nothing
    expect((await run(A, 'ir.thing.resolve', { sel: { dedupKey: key }, as: 'done' })).ids).toEqual([mine.item[DEV.maria]]);
    expect((await row(theirs.item[DEV.maria]!)).state).toBe('open');
    expect(await fails(run(A, 'ir.thing.resolve', { sel: { kind: 'nope' }, as: 'done' }))).toBe('bad_input');
  });

  it('a core mention in the module’s discussion: the actor’s own, as done — not someone else’s, not withdrawn', async () => {
    const room = (await run(A, 'ir.room.create', { title: 'Room' })).id as string;
    const msg = (await run(M, 'core.message.post', { discussionId: room, body: 'Can you look, @Alex?', mentions: [DEV.alex] })).id as string;
    const mention = await itemOf(A, msg);
    expect(mention?.data).toMatchObject({ kind: 'core.mention', parentModule: 'ir', state: 'open' });
    // open(): Alex's module sees his mention; Maria's command does not
    expect((await run(A, 'ir.inbox.open', { filter: { kinds: ['core.mention'] } })).items.map((x: { id: string }) => x.id)).toContain(mention!.id);
    expect((await run(M, 'ir.inbox.open', { filter: { kinds: ['core.mention'] } })).items.map((x: { id: string }) => x.id)).not.toContain(mention!.id);
    expect(await fails(run(M, 'ir.thing.resolve', { sel: { kind: 'core.mention', subjectId: msg }, as: 'done' }))).toBe('forbidden');
    expect(await fails(run(A, 'ir.thing.resolve', { sel: { kind: 'core.mention', subjectId: msg }, as: 'withdrawn' }))).toBe('forbidden');
    expect(await fails(run(A, 'ir2.thing.resolve', { sel: { kind: 'core.mention', subjectId: msg }, as: 'done' }))).toBe('forbidden'); // not ir2's object
    expect((await run(A, 'ir.thing.resolve', { sel: { kind: 'core.mention', subjectId: msg }, as: 'done' })).ids).toEqual([mention!.id]);
    expect((await itemOf(A, msg))?.data).toMatchObject({ state: 'done', resolvedBy: 'ir' });
  });

  it('open(): the module’s own waiting items with facts, filtered; handled ones and another producer’s are not there', async () => {
    const t = await thing([DEV.maria, GIA]);
    const other = await thing([DEV.maria], { module: 'ir2' });
    const got = (await run(A, 'ir.inbox.open', { filter: { subjectIds: [t.id, other.id] } })).items as Array<Record<string, unknown>>;
    expect(got.map((x) => String(x.id)).toSorted((a, b) => a.localeCompare(b))).toEqual([t.item[DEV.maria]!, t.item[GIA]!].toSorted((a, b) => a.localeCompare(b)));
    expect(got.find((x) => x.recipientId === DEV.maria)).toMatchObject({ kind: 'ir.ask', subjectId: t.id, openId: t.id, state: 'open', dedupKey: null });
    expect(Object.keys(got[0]!)).not.toContain('title');
    expect((await run(A, 'ir.inbox.open', { filter: { subjectIds: [t.id], recipients: [GIA] } })).items).toHaveLength(1);
    await run(M, 'core.inbox.done', { id: t.item[DEV.maria] });
    expect((await run(A, 'ir.inbox.open', { filter: { subjectIds: [t.id] } })).items.map((x: { id: string }) => x.id)).toEqual([t.item[GIA]]);
  });

  it('the recipient’s own action replaces the mark: restored, it waits again without “resolved”', async () => {
    const t = await thing([DEV.maria]);
    await run(A, 'ir.thing.resolve', { sel: { ids: [t.item[DEV.maria]] }, as: 'done' });
    await run(M, 'core.inbox.restore', { id: t.item[DEV.maria] });
    const it1 = await itemOf(M, t.id);
    expect(it1?.data.state).toBe('open');
    expect(it1?.data.resolvedBy).toBeUndefined();
    expect((await row(t.item[DEV.maria]!)).resolved_by).toBeNull();
  });
});

describe('undo: the command transaction that resolved brings the items back', () => {
  it('done → undo → waiting again, live, for a recipient who is not the one undoing', async () => {
    const t = await thing([DEV.maria]);
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'ir.thing.resolve', input: { sel: { kind: 'ir.ask', subjectId: t.id }, as: 'done' } }] });
    expect((await row(t.item[DEV.maria]!)).state).toBe('done');
    const since = await head();
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect(u.undone.map((x) => x.id)).toEqual([t.item[DEV.maria]]);
    expect(await row(t.item[DEV.maria]!)).toMatchObject({ state: 'open', resolved_by: null });
    expect((await stream(M, since)).some((c) => c.op === 'upsert' && c.entity.id === t.item[DEV.maria] && (c.entity.data as unknown as InboxItemData).state === 'open')).toBe(true);
  });

  it('withdrawn from later → undo → back, later again, in the bootstrap', async () => {
    const t = await thing([DEV.maria]);
    await run(M, 'core.inbox.later', { id: t.item[DEV.maria], preset: 'tomorrow9' });
    const until = (await row(t.item[DEV.maria]!)).later_until as Date;
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'ir.thing.resolve', input: { sel: { ids: [t.item[DEV.maria]] }, as: 'withdrawn' } }] });
    expect(await itemOf(M, t.id)).toBeUndefined();
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect(await row(t.item[DEV.maria]!)).toMatchObject({ state: 'later', resolved_by: null, archived_at: null, later_until: until });
    expect((await itemOf(M, t.id))?.data).toMatchObject({ state: 'later', laterUntil: until.toISOString() });
  });

  it('the recipient acted since: the undo leaves their choice and says so', async () => {
    const t = await thing([DEV.maria]);
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'ir.thing.resolve', input: { sel: { ids: [t.item[DEV.maria]] }, as: 'done' } }] });
    await run(M, 'core.inbox.not_for_me', { id: t.item[DEV.maria] });
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts.map((x) => x.id)).toEqual([t.item[DEV.maria]]);
    expect((await row(t.item[DEV.maria]!)).state).toBe('not_for_me');
  });

  it('a newer item of the same key waits: the undo does not make a second one', async () => {
    const key = `n-${randomUUID()}`;
    const t = await thing([DEV.maria], { dedupKey: key });
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'ir.thing.resolve', input: { sel: { dedupKey: key }, as: 'withdrawn' } }] });
    await run(A, 'ir.thing.create', { title: 'newer', notify: [DEV.maria], dedupKey: key });
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect((await row(t.item[DEV.maria]!)).state).toBe('withdrawn');
    expect((await sys.admin.query(`select count(*)::int as n from core.inbox_item where dedup_key = $1 and state = 'open'`, [key])).rows[0].n).toBe(1);
  });

  it('a person cannot restore someone else’s resolved item outside an undo', async () => {
    const t = await thing([DEV.maria]);
    await run(A, 'ir.thing.resolve', { sel: { ids: [t.item[DEV.maria]] }, as: 'done' });
    expect(await fails(run(A, 'core.inbox.restore', { id: t.item[DEV.maria] }))).toBe('not_found');
  });
});

describe('isolation of spaces', () => {
  it('another space’s items are out of reach: not listed, not resolved', async () => {
    const t = await thing([DEV.maria]);
    expect((await run(B, 'ir.thing.resolve', { sel: { ids: [t.item[DEV.maria]] }, as: 'withdrawn' })).ids).toEqual([]);
    expect((await run(B, 'ir.thing.resolve', { sel: { kind: 'ir.ask', subjectId: t.id }, as: 'done' })).ids).toEqual([]);
    expect((await run(B, 'ir.inbox.open', {})).items).toEqual([]);
    expect((await row(t.item[DEV.maria]!)).state).toBe('open');
  });
});

/* ------------------------------------------------------------------ members */

describe('ctx.members(): the directory of this space', () => {
  const acme = [
    { id: DEV.alex, name: 'Alex', role: 'owner', timeZone: 'UTC', groups: [] },
    { id: GIA, name: 'Gia', role: 'guest', timeZone: 'UTC', groups: [] },
    { id: DEV.maria, name: 'Maria', role: 'member', timeZone: 'Europe/Berlin', groups: [] },
  ];

  it('name, role, time zone of this space’s members — never the email, never another space’s people; a copy per call', async () => {
    const r = await run(A, 'ir.dir.read', {});
    expect(r.all).toEqual(acme);
    expect(r.me).toEqual(acme[0]);
    expect(r.bob).toBeNull();
    expect(JSON.stringify(r)).not.toMatch(/@acme\.test|email/);
  });

  it('a guest reads the same directory the client shows every member', async () => {
    expect((await run(G, 'ir.dir.read', {})).all).toEqual(acme);
  });

  it('another space: only its own people', async () => {
    const r = await run(B, 'ir.dir.read', {});
    expect(r.all).toEqual([{ id: DEV.bob, name: 'Bob', role: 'owner', timeZone: 'UTC', groups: [] }]);
    expect(r.bob).toEqual(r.all[0]);
  });

  it('in a query too', async () => {
    expect(await sys.k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'ir.dir', input: {} })).toEqual({ all: acme, maria: acme[2] });
    expect(await sys.k.query({ tenantId: DEV.globex, actorId: DEV.bob, command: 'ir.dir', input: {} })).toMatchObject({ maria: null });
  });

  it('D64: each member’s groups of the calling module — never another module’s; the module role still reads no group table', async () => {
    await run(A, 'core.group.add', { group: 'ir.crew', accountId: DEV.maria });
    await run(A, 'core.group.add', { group: 'ir2.crew', accountId: DEV.alex });
    try {
      const ir = (await run(A, 'ir.dir.read', {})).all as Array<{ id: string; groups: string[] }>;
      expect(Object.fromEntries(ir.map((m) => [m.id, m.groups]))).toEqual({ [DEV.alex]: [], [GIA]: [], [DEV.maria]: ['ir.crew'] });
      const ir2 = (await run(A, 'ir2.dir.read', {})).all as Array<{ id: string; groups: string[] }>;
      expect(Object.fromEntries(ir2.map((m) => [m.id, m.groups]))).toEqual({ [DEV.alex]: ['ir2.crew'], [GIA]: [], [DEV.maria]: [] });
      // in a query too, and the same for every caller (a guest included)
      expect(await sys.k.query({ tenantId: DEV.acme, actorId: GIA, command: 'ir.dir', input: {} })).toMatchObject({ maria: { groups: ['ir.crew'] } });
      const priv = (await sys.admin.query(`select has_table_privilege('mod_ir', 'core.group_member', 'select') as g`)).rows[0];
      expect(priv).toEqual({ g: false });
    } finally {
      await run(A, 'core.group.remove', { group: 'ir.crew', accountId: DEV.maria });
      await run(A, 'core.group.remove', { group: 'ir2.crew', accountId: DEV.alex });
    }
  });

  it('the module role reads the function, not the tables', async () => {
    const c = sys.admin;
    const roles = (await c.query(`select has_function_privilege('mod_ir', 'core.member_directory()', 'execute') as fn, has_table_privilege('mod_ir', 'core.account', 'select') as acc, has_table_privilege('mod_ir', 'core.membership', 'select') as mem`)).rows[0];
    expect(roles).toEqual({ fn: true, acc: false, mem: false });
  });
});
