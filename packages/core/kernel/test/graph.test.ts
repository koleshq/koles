/**
 * The graph (ADR 0018 §1): relations visible only with both ends, link → undo; `owner_id`; visibility through a
 * root (`acl_ref`) — widening the root opens N children with 0 new sync_log rows of theirs; lazy types — not in the
 * bootstrap, in the stream, in pages of 50; RLS on core.relation. Runs against `gp`, a table-less test module declared
 * here: an eager `gp.topic` (a root with its own audience), a lazy `gp.note` and an eager `gp.memo` seen through a topic.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, defineCommand, defineModule, DEV, DEV_EMAIL, FsBlobStore, KolesError, openapi, page, SPACE_HEADER, type Change, type CommandContext, type EntityRow } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, Jar, profileModules, until } from './harness.ts';
import { SyncStore, type PageQuery } from '../../client/src/store.ts';

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };

/* ------------------------------------------------------------------ the test module */

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-gp-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- gp keeps no tables: its objects live in the graph only\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');

/** The entity row, deleted or not (the module reads the shared graph, which its role may). */
async function row(ctx: CommandContext, id: string): Promise<EntityRow> {
  const r = (await ctx.db.execute(sql`select * from core.entity where id = ${id}`)).rows[0] as EntityRow | undefined;
  if (!r) throw new KolesError('not_found', 'not found');
  return r;
}
const note = (id: string, topicId: string, title: string, parentId: string | null = null, deleted = false) =>
  ({ id, type: 'gp.note', title, state: 'open', audience: null, aclRef: topicId, data: { title, topicId, parentId }, deleted }) as const;
const aud = z.array(z.uuid()).nullable();

const gp = defineModule({
  name: 'gp',
  version: '0.0.1',
  title: 'Graph probe',
  migrations,
  entities: {
    topic: { title: 'Topic', edit: 'write' },
    note: { title: 'Note', edit: 'write', sync: 'lazy', searchable: ['title'] },
    memo: { title: 'Memo', edit: 'write' },
  },
  relations: {
    cites: { from: 'gp.note', to: '*', cardinality: 'many' },
    primary: { from: 'gp.topic', to: '*', cardinality: 'one' },
  },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  jobs: { seed: { schedule: '17 3 * * *', command: 'gp.topic.seed', input: {} } },
  commands: {
    'gp.topic.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), title: z.string(), audience: aud.default(null), ownerId: z.uuid().nullish() }),
      description: 'create a topic',
      action: 'write',
      handler: async (ctx, i) => {
        const id = i.id ?? randomUUID();
        ctx.entity({ id, type: 'gp.topic', title: i.title, state: 'open', audience: i.audience, data: { title: i.title }, ...(i.ownerId !== undefined ? { ownerId: i.ownerId } : {}) });
        return { id };
      },
    }),
    'gp.topic.set_audience': defineCommand({
      input: z.object({ id: z.uuid(), audience: aud }),
      description: 'widen or narrow a topic',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity({ id: i.id, type: 'gp.topic', title: r.title, state: 'open', audience: i.audience, data: r.data });
      },
    }),
    'gp.topic.update': defineCommand({
      input: z.object({ id: z.uuid(), title: z.string().optional() }),
      description: 'rename a topic',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        const title = i.title ?? r.title;
        ctx.entity({ id: i.id, type: 'gp.topic', title, state: 'open', audience: r.audience, data: { title } });
      },
    }),
    'gp.topic.delete': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'delete a topic',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity({ id: i.id, type: 'gp.topic', title: r.title, state: 'open', audience: r.audience, data: r.data, deleted: true });
      },
    }),
    'gp.topic.restore': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'restore a topic',
      action: 'write',
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity({ id: i.id, type: 'gp.topic', title: r.title, state: 'open', audience: r.audience, data: r.data });
      },
    }),
    /** The job's command: the system actor creates a topic — it owns nothing. */
    'gp.topic.seed': defineCommand({
      input: z.object({}),
      description: 'job: a topic by the system',
      system: true,
      handler: async (ctx) => {
        const id = randomUUID();
        ctx.entity({ id, type: 'gp.topic', title: 'by the system', state: 'open', audience: null, data: { title: 'by the system' } });
        return { id };
      },
    }),
    'gp.note.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), topicId: z.uuid(), title: z.string(), parentId: z.uuid().nullish(), cite: z.uuid().optional() }),
      description: 'a note seen through its topic; optionally citing an entity in the same command',
      action: 'write',
      target: (i) => i.topicId,
      handler: async (ctx, i) => {
        const id = i.id ?? randomUUID();
        ctx.entity(note(id, i.topicId, i.title, i.parentId ?? null));
        const relation = i.cite ? ctx.relate({ type: 'gp.cites', fromId: id, toId: i.cite }) : null;
        return { id, relation };
      },
    }),
    'gp.note.bulk': defineCommand({
      input: z.object({ topicId: z.uuid(), count: z.number().int().min(1).max(500), prefix: z.string() }),
      description: 'many notes at once',
      action: 'write',
      target: (i) => i.topicId,
      handler: async (ctx, i) => {
        const ids: string[] = [];
        for (let n = 0; n < i.count; n++) {
          const id = randomUUID();
          ids.push(id);
          ctx.entity(note(id, i.topicId, `${i.prefix} ${n}`));
        }
        return { ids };
      },
    }),
    'gp.note.update': defineCommand({
      input: z.object({ id: z.uuid(), title: z.string().optional() }),
      description: 'rename a note',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity(note(i.id, r.acl_ref!, i.title ?? r.title, (r.data.parentId as string | null) ?? null));
      },
    }),
    'gp.note.delete': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'delete a note',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity(note(i.id, r.acl_ref!, r.title, (r.data.parentId as string | null) ?? null, true));
      },
    }),
    'gp.note.restore': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'restore a note',
      action: 'write',
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity(note(i.id, r.acl_ref!, r.title, (r.data.parentId as string | null) ?? null));
      },
    }),
    'gp.note.uncite': defineCommand({
      input: z.object({ noteId: z.uuid(), toId: z.uuid() }),
      description: 'drop a citation',
      action: 'write',
      target: (i) => i.noteId,
      handler: async (ctx, i) => ctx.unrelate({ type: 'gp.cites', fromId: i.noteId, toId: i.toId }),
    }),
    'gp.memo.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), rootId: z.uuid(), title: z.string(), audience: aud.default(null) }),
      description: 'an eager entity seen through a root (the audience is for the refusal test)',
      action: 'write',
      handler: async (ctx, i) => {
        const id = i.id ?? randomUUID();
        ctx.entity({ id, type: 'gp.memo', title: i.title, state: 'open', audience: i.audience, aclRef: i.rootId, data: { title: i.title } });
        return { id };
      },
    }),
    'gp.memo.update': defineCommand({
      input: z.object({ id: z.uuid(), title: z.string().optional(), ownerId: z.uuid().nullish() }),
      description: 'rename a memo, or hand it to another owner',
      action: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        const title = i.title ?? r.title;
        ctx.entity({ id: i.id, type: 'gp.memo', title, state: 'open', audience: null, data: { title }, ...(i.ownerId !== undefined ? { ownerId: i.ownerId } : {}) });
      },
    }),
    'gp.memo.reroot': defineCommand({
      input: z.object({ id: z.uuid(), rootId: z.uuid() }),
      description: 'give an existing topic a root (refused: it is a root itself)',
      action: 'write',
      handler: async (ctx, i) => {
        const r = await row(ctx, i.id);
        ctx.entity({ id: i.id, type: r.type, title: r.title, state: 'open', audience: null, aclRef: i.rootId, data: r.data });
      },
    }),
    'gp.bad.relate': defineCommand({
      input: z.object({ fromId: z.uuid(), toId: z.uuid() }),
      description: 'writes a relation type of another module',
      action: 'write',
      handler: async (ctx, i) => ctx.relate({ type: 'probe.links', fromId: i.fromId, toId: i.toId }),
    }),
  },
});

/* ------------------------------------------------------------------ harness */

const blobRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-graph-files-'));
let sys: Awaited<ReturnType<typeof boot>>;
const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as Record<string, any>);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as KolesError).code ?? (e as Error).message;
  }
  return 'ok';
};
const topic = async (who: Who, title: string, audience: string[] | null = null) => (await run(who, 'gp.topic.create', { title, audience })).id as string;
const probeItem = async (who: Who, title: string) => (await run(who, 'probe.item.create', { title })).id as string;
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
const upserts = (cs: Change[]) => cs.flatMap((c) => (c.op === 'upsert' ? [c.entity.id] : []));
const deletes = (cs: Change[]) => cs.flatMap((c) => (c.op === 'delete' ? [c.id] : []));
const links = (cs: Change[]) => cs.flatMap((c) => (c.op === 'link' ? [c.relation.id] : []));
const acl = (cs: Change[]) => cs.flatMap((c) => (c.op === 'acl' ? [`${c.change}:${c.rootId}`] : []));

beforeAll(async () => {
  sys = await boot('koles_test_graph', [probe, gp, ...(await profileModules())], { events: false, blobs: new FsBlobStore(blobRoot) });
});
afterAll(async () => {
  await sys?.close();
  fs.rmSync(migrations, { recursive: true, force: true });
  fs.rmSync(blobRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ relations */

describe('relations: typed edges, visible only with both ends (ADR 0018 §1)', () => {
  it('two people: a relation to a private entity reaches neither the bootstrap nor the stream of the one who cannot see it — until they can', async () => {
    const pub = await topic(A, 'rel public');
    const priv = await topic(A, 'rel private', [DEV.alex]);
    const start = await head();
    const { id: rel } = await run(A, 'core.relation.link', { type: 'core.related', fromId: pub, toId: priv });

    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).relations.map((r) => r.id)).toContain(rel);
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).relations.map((r) => r.id)).not.toContain(rel);
    expect(links(await all(A, start))).toEqual([rel]);
    expect(links(await all(M, start))).toEqual([]);
    // Maria cannot link to what she does not see — nor learn that it exists
    expect(await fails(run(M, 'core.relation.link', { type: 'core.related', fromId: pub, toId: priv }))).toBe('not_found');
    // a page of the public end carries the relation only for Alex
    expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'gp.topic' })).relations.map((r) => r.id)).toContain(rel);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'gp.topic' })).relations.map((r) => r.id)).not.toContain(rel);

    // Alex lets Maria see the private end: the stream gives her the entity and then the relation
    const widen = await head();
    await run(A, 'gp.topic.set_audience', { id: priv, audience: [DEV.alex, DEV.maria] });
    const m = await all(M, widen);
    expect(upserts(m)).toContain(priv);
    expect(links(m)).toEqual([rel]);
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).relations.map((r) => r.id)).toContain(rel);

    // and hides it again: a delete of the entity, after which the client drops its relations
    const narrow = await head();
    await run(A, 'gp.topic.set_audience', { id: priv, audience: [DEV.alex] });
    expect(deletes(await all(M, narrow))).toContain(priv);
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).relations.map((r) => r.id)).not.toContain(rel);
  });

  it('link → undo removes the relation; unlink → undo links it again; audit, events, idempotency', async () => {
    const a = await topic(A, 'undo a');
    const b = await probeItem(A, 'undo b');
    const tx = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.relation.link', input: { type: 'core.related', fromId: a, toId: b, meta: { why: 'test' } } }] });
    const rel = (tx.results[0] as { id: string }).id;
    const live = async () => (await sys.admin.query(`select id, meta from core.relation where type = 'core.related' and from_id = $1 and to_id = $2 and deleted_at is null`, [a, b])).rows;
    expect(await live()).toEqual([{ id: rel, meta: { why: 'test' } }]);
    expect((await sys.admin.query(`select count(*)::int as n from core.outbox where name = 'core.relation.linked' and payload->>'id' = $1`, [rel])).rows[0].n).toBe(1);
    expect((await sys.admin.query(`select count(*)::int as n from core.audit_log where command = 'core.relation.link' and tx_id = $1`, [tx.txId])).rows[0].n).toBe(1);

    const start = await head();
    const undone = await sys.k.undo({ ...A, txId: tx.txId });
    expect(undone.undone.map((u) => u.id)).toEqual([rel]);
    expect(undone.conflicts).toEqual([]);
    expect(await live()).toEqual([]);
    const stream = await all(A, start);
    expect(stream.some((c) => c.op === 'unlink' && c.id === rel)).toBe(true);

    // the same link again is idempotent by content: one live relation
    const again = await run(A, 'core.relation.link', { type: 'core.related', fromId: a, toId: b });
    expect(await run(A, 'core.relation.link', { type: 'core.related', fromId: a, toId: b })).toEqual({ id: again.id, created: false });
    const cut = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.relation.unlink', input: { id: again.id } }] });
    expect(await live()).toEqual([]);
    const back = await sys.k.undo({ ...A, txId: cut.txId });
    expect(back.undone.map((u) => u.id)).toEqual([again.id]);
    expect((await live()).length).toBe(1);
  });

  it('a module relates from its own command — to an entity the same command creates — and only with its own types', async () => {
    const t = await topic(A, 'cite root');
    const target = await probeItem(A, 'cited');
    const r = await run(A, 'gp.note.create', { topicId: t, title: 'citing', cite: target });
    const rows = (await sys.admin.query(`select id, type, from_id, to_id, created_by from core.relation where id = $1`, [r.relation])).rows;
    expect(rows).toEqual([{ id: r.relation, type: 'gp.cites', from_id: r.id, to_id: target, created_by: DEV.alex }]);
    await run(A, 'gp.note.uncite', { noteId: r.id, toId: target });
    expect((await sys.admin.query(`select deleted_at from core.relation where id = $1`, [r.relation])).rows[0].deleted_at).not.toBeNull();
    expect(await fails(run(A, 'gp.bad.relate', { fromId: t, toId: target }))).toMatch(/only write its own relation types/);
  });

  it('declarations are enforced: types of the ends, cardinality one, unknown type, another space’s entity, the edit right', async () => {
    const t1 = await topic(A, 'card 1');
    const t2 = await topic(A, 'card 2');
    const t3 = await topic(A, 'card 3');
    const item = await probeItem(A, 'card item');
    expect(await fails(run(A, 'core.relation.link', { type: 'gp.cites', fromId: t1, toId: t2 }))).toBe('bad_input'); // cites goes from a note
    expect(await fails(run(A, 'core.relation.link', { type: 'gp.nope', fromId: t1, toId: t2 }))).toBe('bad_input');
    expect(await fails(run(A, 'core.relation.link', { type: 'core.related', fromId: t1, toId: t1 }))).toBe('bad_input');
    await run(A, 'core.relation.link', { type: 'gp.primary', fromId: t1, toId: t2 });
    expect(await fails(run(A, 'core.relation.link', { type: 'gp.primary', fromId: t1, toId: t3 }))).toBe('conflict');
    const foreign = await probeItem(B, 'globex item');
    expect(await fails(run(A, 'core.relation.link', { type: 'core.related', fromId: t1, toId: foreign }))).toBe('not_found');
    // a disabled module: its relation types are not created, its objects cannot be related
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'gp', false);
    try {
      expect(await fails(run(A, 'core.relation.link', { type: 'gp.primary', fromId: t3, toId: item }))).toBe('module_disabled');
      expect(await fails(run(A, 'core.relation.link', { type: 'core.related', fromId: t3, toId: item }))).toBe('not_found'); // its objects are hidden
      // a disabled module's relations are hidden from the bootstrap
      expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).relations.some((r) => r.type === 'gp.primary')).toBe(false);
    } finally {
      await sys.k.setEnabled(DEV.acme, DEV.alex, 'gp', true);
    }
    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).relations.some((r) => r.type === 'gp.primary' && r.fromId === t1)).toBe(true);
  });
});

/* ------------------------------------------------------------------ owner */

describe('owner of an object (core.entity.owner_id)', () => {
  it('the actor by default, the system actor never, kept on later writes, set explicitly; GET /v1/entities?owner= pages what the caller sees', async () => {
    const t = await topic(A, 'owned by alex');
    const owner = async (id: string) => (await sys.admin.query(`select owner_id from core.entity where id = $1`, [id])).rows[0].owner_id;
    expect(await owner(t)).toBe(DEV.alex);
    await run(M, 'gp.topic.update', { id: t, title: 'renamed by maria' });
    expect(await owner(t)).toBe(DEV.alex);
    const given = (await run(A, 'gp.topic.create', { title: 'given to maria', ownerId: DEV.maria })).id;
    expect(await owner(given)).toBe(DEV.maria);
    const nobody = (await run(A, 'gp.topic.create', { title: 'nobody', ownerId: null })).id;
    expect(await owner(nobody)).toBeNull();
    const job = await sys.k.runJob('gp', 'seed', { tenantId: DEV.acme });
    expect(await owner((job.ran[0]!.result as { id: string }).id)).toBeNull();

    const secret = await topic(A, 'owned secret', [DEV.alex]);
    const c = client(sys.k);
    try {
      const maria = await c.signIn(DEV_EMAIL.maria);
      const r = await c.json(maria, 'GET', `/v1/entities?owner=${DEV.alex}&type=gp.topic&limit=200`, undefined, 'acme');
      expect(r.status).toBe(200);
      const ids = (r.body.entities as Array<{ id: string }>).map((e) => e.id);
      expect(ids).toContain(t);
      expect(ids).not.toContain(secret);
      expect(ids).not.toContain(given);
      expect((await c.json(maria, 'GET', '/v1/entities?type=gp.topic', undefined, 'acme')).status).toBe(400);
    } finally {
      await c.close();
    }
  });
});

/* ------------------------------------------------------------------ acl_ref */

describe('visibility through a root (acl_ref, D22)', () => {
  it('adding a person to the root opens its N children with 0 new sync_log rows of theirs; narrowing closes them', async () => {
    const root = await topic(A, 'acl root', [DEV.alex]);
    const N = 30;
    const { ids: notes } = (await run(A, 'gp.note.bulk', { topicId: root, count: N, prefix: 'acl child' })) as { ids: string[] };
    const memo = (await run(A, 'gp.memo.create', { rootId: root, title: 'acl memo' })).id as string;
    const children = [...notes, memo];
    const childRows = async () => Number((await sys.admin.query(`select count(*) as n from core.sync_log where entity_id = any($1::uuid[])`, [children])).rows[0].n);
    const stored = (await sys.admin.query(`select distinct acl_ref, audience from core.entity where id = any($1::uuid[])`, [children])).rows;
    expect(stored).toEqual([{ acl_ref: root, audience: null }]);

    // Maria sees nothing of it: not in the bootstrap, not in a page, not a target
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => children.includes(e.id))).toBe(false);
    expect((await page(sys.k, DEV.acme, DEV.maria, { aclRef: root })).entities).toEqual([]);
    expect(await fails(run(M, 'gp.note.update', { id: notes[0], title: 'x' }))).toBe('not_found');

    const before = await childRows();
    const start = await head();
    await run(A, 'gp.topic.set_audience', { id: root, audience: [DEV.alex, DEV.maria] });
    expect(await childRows()).toBe(before); // criterion: 0 new sync_log rows for the children

    const m = await all(M, start);
    expect(upserts(m)).toEqual([root, memo]); // the root, then its eager child read live — no lazy note
    expect(acl(m)).toEqual([`widened:${root}`]);
    const p = await page(sys.k, DEV.acme, DEV.maria, { aclRef: root });
    expect(p.entities.map((e) => e.id).toSorted()).toEqual(children.toSorted()); // the lazy notes the client pages, and the memo it already got
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', aclRef: root })).entities.length).toBe(N);
    expect(p.entities.every((e) => e.aclRef === root)).toBe(true);
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.map((e) => e.id)).toContain(memo);
    await run(M, 'gp.note.update', { id: notes[0], title: 'maria was here' }); // a target now

    const narrow = await head();
    await run(A, 'gp.topic.set_audience', { id: root, audience: [DEV.alex] });
    expect(await childRows()).toBe(before + 1); // only Maria's rename above
    const n = await all(M, narrow);
    expect(acl(n)).toEqual([`narrowed:${root}`]);
    expect(deletes(n).toSorted()).toEqual([root, memo].toSorted());
    expect((await page(sys.k, DEV.acme, DEV.maria, { aclRef: root })).entities).toEqual([]);
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => children.includes(e.id))).toBe(false);
  });

  it('deleting the root hides its children; restoring it gives them back (widened)', async () => {
    const root = await topic(A, 'deleted root');
    const memo = (await run(A, 'gp.memo.create', { rootId: root, title: 'orphan memo' })).id as string;
    await run(A, 'gp.topic.delete', { id: root });
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.id === memo)).toBe(false);
    const start = await head();
    await run(A, 'gp.topic.restore', { id: root });
    const m = await all(M, start);
    expect(acl(m)).toEqual([`widened:${root}`]);
    expect(upserts(m)).toEqual([root, memo]);
  });

  it('a root is unrolled (no chains), a child has no audience of its own, a root takes no root, a root of another space is refused', async () => {
    const root = await topic(A, 'chain root');
    const memo = (await run(A, 'gp.memo.create', { rootId: root, title: 'chain memo' })).id as string;
    const deeper = (await run(A, 'gp.memo.create', { rootId: memo, title: 'chain deeper' })).id as string;
    expect((await sys.admin.query(`select acl_ref from core.entity where id = $1`, [deeper])).rows[0].acl_ref).toBe(root);
    expect(await fails(run(A, 'gp.memo.create', { rootId: root, title: 'both', audience: [DEV.alex] }))).toBe('bad_input');
    const other = await topic(A, 'another root');
    expect(await fails(run(A, 'gp.memo.reroot', { id: root, rootId: other }))).toBe('bad_input');
    const foreign = await topic(B, 'globex root');
    expect(await fails(run(A, 'gp.memo.create', { rootId: foreign, title: 'cross-space' }))).toBe('bad_input');
  });

  it('a file attached to a child is read through the child’s root', async () => {
    const root = await topic(A, 'file root', [DEV.alex]);
    const memo = (await run(A, 'gp.memo.create', { rootId: root, title: 'memo with a file' })).id as string;
    const c = client(sys.k);
    try {
      const [alex, maria] = [await c.signIn(DEV_EMAIL.alex), await c.signIn(DEV_EMAIL.maria)];
      const put = async (jar: Jar) => {
        const res = await c.http.app.request(`/v1/files?parent=${memo}&name=a.txt`, {
          method: 'POST',
          headers: { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: 'acme', 'content-type': 'text/plain', 'content-length': '5' },
          body: new TextEncoder().encode('hello'),
          duplex: 'half',
        } as RequestInit);
        return { status: res.status, body: (await res.json()) as { id: string } };
      };
      expect((await put(maria)).status).toBe(404); // Maria cannot attach to a memo she does not see
      const up = await put(alex);
      expect(up.status).toBe(201);
      expect((await sys.admin.query(`select acl_ref, audience from core.entity where id = $1`, [up.body.id])).rows[0]).toEqual({ acl_ref: root, audience: null });
      const get = async (jar: Jar) => (await c.http.app.request(`/v1/files/${up.body.id}`, { headers: { origin: sys.k.publicUrl, cookie: jar.header } })).status;
      expect(await get(alex)).toBe(200);
      expect(await get(maria)).toBe(404);
      await run(A, 'gp.topic.set_audience', { id: root, audience: null });
      expect(await get(maria)).toBe(200);
    } finally {
      await c.close();
    }
  });
});

/* ------------------------------------------------------------------ lazy types and pages */

describe('lazy entity types (D21) and pages', () => {
  it('a lazy entity is not in the bootstrap, arrives through the stream, and its history comes in pages of 50 (200 at most)', async () => {
    const t = await topic(A, 'lazy pages');
    const start = await head();
    const { ids } = (await run(A, 'gp.note.bulk', { topicId: t, count: 230, prefix: 'lazy' })) as { ids: string[] };
    expect((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.type === 'gp.note')).toBe(false);
    expect(upserts(await all(M, start)).filter((id) => ids.includes(id)).length).toBe(230);

    const seen: string[] = [];
    const sizes: number[] = [];
    let before: string | undefined;
    for (;;) {
      const p = await page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', aclRef: t, before });
      sizes.push(p.entities.length);
      seen.push(...p.entities.map((e) => e.id));
      if (!p.next) break;
      before = p.next;
    }
    expect(sizes).toEqual([50, 50, 50, 50, 30]);
    expect(new Set(seen).size).toBe(230);
    // newest first by (created_at, id); one command writes them all at one created_at, so the id decides
    expect(seen).toEqual(ids.toSorted().toReversed());

    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', aclRef: t, limit: 500 })).entities.length).toBe(200); // capped at 200
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', aclRef: t, limit: 7 })).entities.length).toBe(7);
    expect(await fails(page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', limit: 0 }))).toBe('bad_input');
    expect(await fails(page(sys.k, DEV.acme, DEV.maria, {}))).toBe('bad_input');
    expect(await fails(page(sys.k, DEV.acme, DEV.maria, { type: 'gp.note', before: 'garbage' }))).toBe('bad_input');
  });

  it('a thread: parent= pages the replies; a relation of a lazy entity comes with its page', async () => {
    const t = await topic(A, 'thread');
    const head1 = (await run(A, 'gp.note.create', { topicId: t, title: 'question' })).id as string;
    const cited = await probeItem(A, 'cited by a reply');
    const reply = await run(A, 'gp.note.create', { topicId: t, title: 'answer', parentId: head1, cite: cited });
    const p = await page(sys.k, DEV.acme, DEV.alex, { parent: head1 });
    expect(p.entities.map((e) => e.id)).toEqual([reply.id]);
    expect(p.relations.map((r) => r.id)).toEqual([reply.relation]);
    // a lazy end keeps the relation out of the bootstrap
    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).relations.some((r) => r.id === reply.relation)).toBe(false);
  });

  it('HTTP: GET /v1/entities/page answers pages with a cursor; OpenAPI describes the routes and the relation commands', async () => {
    const t = await topic(A, 'http pages');
    await run(A, 'gp.note.bulk', { topicId: t, count: 60, prefix: 'http' });
    const c = client(sys.k);
    try {
      const maria = await c.signIn(DEV_EMAIL.maria);
      const first = await c.json(maria, 'GET', `/v1/entities/page?type=gp.note&aclRef=${t}`, undefined, 'acme');
      expect(first.status).toBe(200);
      expect(first.body.entities.length).toBe(50);
      expect(first.body.relations).toEqual([]);
      const second = await c.json(maria, 'GET', `/v1/entities/page?type=gp.note&aclRef=${t}&before=${first.body.next}`, undefined, 'acme');
      expect(second.body.entities.length).toBe(10);
      expect(second.body.next).toBeNull();
      const bob = await c.signIn(DEV_EMAIL.bob);
      // another space: nothing of acme's, whatever it asks for
      expect((await c.json(bob, 'GET', `/v1/entities/page?aclRef=${t}`, undefined, 'globex')).body.entities).toEqual([]);
    } finally {
      await c.close();
    }
    const doc = openapi(sys.k.manifests()) as { paths: Record<string, unknown> };
    for (const p of ['/v1/entities/page', '/v1/entities', '/v1/commands/core.relation.link', '/v1/commands/core.relation.unlink']) expect(doc.paths[p], p).toBeDefined();
  });
});

/* ------------------------------------------------------------------ the client store */

describe('@koles/client SyncStore: relations, pages, acl markers (loadPage / usePage / useRelations underneath)', () => {
  it('Maria’s store: a widened root loads its watched slice and brings the eager child with its relation; a new child joins the slice live; narrowing evicts all of it', async () => {
    const c = client(sys.k);
    try {
      const maria = await c.signIn(DEV_EMAIL.maria);
      const store = new SyncStore({ accountId: DEV.maria, tenantId: DEV.acme, space: 'acme' });
      // the store's HTTP goes to the in-process app with Maria's cookies
      store.http = (async (method: string, p: string, body?: unknown) => {
        const r = await c.json(maria, method, p, body, 'acme');
        if (r.status >= 400) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
        return r.body;
      }) as SyncStore['http'];
      const pull = async () => {
        for (;;) {
          const r = await changes(sys.k, DEV.acme, DEV.maria, store.cursor);
          store.applyChanges(r.cursor, r.changes);
          if (!r.more) return;
        }
      };

      const pub = await topic(A, 'client public');
      const root = await topic(A, 'client root', [DEV.alex]);
      const { ids: notes } = (await run(A, 'gp.note.bulk', { topicId: root, count: 3, prefix: 'client note' })) as { ids: string[] };
      const memo = (await run(A, 'gp.memo.create', { rootId: root, title: 'client memo' })).id as string;
      const { id: rel } = await run(A, 'core.relation.link', { type: 'core.related', fromId: pub, toId: memo });

      await store.bootstrap();
      const q: PageQuery = { type: 'gp.note', aclRef: root };
      expect(store.relationsOf(pub)).toEqual([]);
      const unwatch = store.watchPage(q);
      await store.loadPage(q);
      expect(store.pageItems(q)).toEqual([]);
      expect(store.pageState(q)).toMatchObject({ loaded: true, next: null });

      await run(A, 'gp.topic.set_audience', { id: root, audience: [DEV.alex, DEV.maria] });
      await pull();
      await until(async () => store.pageItems(q).length === 3);
      expect(store.pageItems(q).map((e) => e.id).toSorted()).toEqual(notes.toSorted());
      expect(store.visible().get(memo)?.aclRef).toBe(root);
      expect(store.relationsOf(pub).map((r) => r.id)).toEqual([rel]);
      expect(store.relationsOf(memo, 'core.related').map((r) => r.id)).toEqual([rel]);

      const fresh = (await run(A, 'gp.note.create', { topicId: root, title: 'client live' })).id as string;
      await pull();
      expect(store.pageItems(q)[0]?.id).toBe(fresh); // the stream's newest on top of the loaded page

      await run(A, 'gp.topic.set_audience', { id: root, audience: [DEV.alex] });
      await pull();
      expect(store.visible().has(memo)).toBe(false);
      expect([...notes, fresh].some((id) => store.visible().has(id))).toBe(false);
      expect(store.relationsOf(pub)).toEqual([]);
      await until(async () => store.pageState(q)?.loaded === true && !store.isPageLoading(q));
      expect(store.pageItems(q)).toEqual([]);
      unwatch();

      // pages further back: the cursor, the end
      const t = await topic(A, 'client pages');
      await run(A, 'gp.note.bulk', { topicId: t, count: 7, prefix: 'paged' });
      const pq: PageQuery = { type: 'gp.note', aclRef: t };
      expect((await store.loadPage(pq, { limit: 3 })).ids.length).toBe(3);
      expect((await store.loadPage(pq, { limit: 3 })).ids.length).toBe(6);
      const last = await store.loadPage(pq, { limit: 3 });
      expect([last.ids.length, last.next]).toEqual([7, null]);
      expect(new Set(last.ids).size).toBe(7);
      // an unlink reaches the store; a deleted end takes its relations with it
      await run(A, 'core.relation.unlink', { id: rel });
      const again = await run(A, 'core.relation.link', { type: 'core.related', fromId: pub, toId: t });
      await pull();
      expect(store.relationsOf(pub).map((r) => r.id)).toEqual([again.id]);
      await run(A, 'gp.topic.delete', { id: t });
      await pull();
      expect(store.relationsOf(pub)).toEqual([]);
    } finally {
      await c.close();
    }
  });
});

/* ------------------------------------------------------------------ RLS */

describe('RLS on the graph’s tables', () => {
  it('core.relation has forced RLS and a tenant policy: another space sees 0 rows of it, and none of the new columns leak', async () => {
    const a = await topic(A, 'rls a');
    const b = await topic(A, 'rls b');
    await run(A, 'core.relation.link', { type: 'core.related', fromId: a, toId: b });
    const meta = (await sys.admin.query(`select relrowsecurity, relforcerowsecurity, exists(select 1 from pg_policy p where p.polrelid = c.oid) as policy from pg_class c where oid = 'core.relation'::regclass`)).rows[0];
    expect(meta).toEqual({ relrowsecurity: true, relforcerowsecurity: true, policy: true });
    const count = (tenant: string) =>
      sys.db.tx(tenant, DEV.bob, async (tx) => {
        await tx.query('set local role koles_core');
        return {
          relations: Number((await tx.query(`select count(*) as n from core.relation`)).rows[0].n),
          owned: Number((await tx.query(`select count(*) as n from core.entity where owner_id = $1 or acl_ref is not null`, [DEV.alex])).rows[0].n),
          journal: Number((await tx.query(`select count(*) as n from core.sync_log where kind = 'relation'`)).rows[0].n),
        };
      });
    const mine = await count(DEV.acme);
    expect(mine.relations).toBeGreaterThan(0);
    expect(mine.owned).toBeGreaterThan(0);
    expect(mine.journal).toBeGreaterThan(0);
    expect(await count(DEV.globex)).toEqual({ relations: 0, owned: 0, journal: 0 });
    // a module role cannot read relations at all (they reach modules through the kernel only)
    const denied = await sys.db
      .tx(DEV.acme, DEV.alex, async (tx) => {
        await tx.query('set local role mod_gp');
        await tx.query('select 1 from core.relation limit 1');
        return false;
      })
      .catch((e: Error) => /permission denied/.test(e.message));
    expect(denied).toBe(true);
  });
});
