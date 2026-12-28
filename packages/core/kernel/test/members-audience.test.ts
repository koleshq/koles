/**
 * ADR 0019: the members marker of an audience — every member of the space but a guest, read against the role now —
 * on every path of the read rule (bootstrap, stream, pages, one entity by id, search, AI context, inbox, mentions); a role
 * change across `guest` opens / closes it live with no entity row rewritten (one `member` record of the journal); the set
 * rule (`viewersSql`) equals the per-person rule with guests among the viewers; a read-only discussion is read as before and
 * takes no message, edit or reaction. Runs on core-owned discussions only — the same under every module profile.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  as,
  AUDIENCE_MEMBERS,
  bootstrap,
  buildContext,
  changes,
  CORE_ROLE,
  DEV,
  entityById,
  KolesError,
  page,
  search,
  viewersOf,
  viewersSql,
  visibleSql,
  type Change,
} from '../src/index.ts';
import { boot, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
type Who = { tenantId: string; actorId: string; source: 'api' };
const GIA = '0199a000-0000-7000-8000-0000000019a0'; // a guest of Acme
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const G: Who = { tenantId: DEV.acme, actorId: GIA, source: 'api' };

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as Record<string, any>);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  return 'ok';
};
const head = async () => Number((await sys.admin.query(`select seq from core.tenant_sync where tenant_id = $1`, [DEV.acme])).rows[0].seq);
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
const acl = (cs: Change[]) => cs.flatMap((c) => (c.op === 'acl' ? [`${c.change}:${c.rootId}`] : []));
const boot1 = async (who: string) => (await bootstrap(sys.k, DEV.acme, who)).entities;
const sees = async (who: string, id: string) => (await boot1(who)).some((e) => e.id === id);
const pageOf = async (who: string, root: string) => (await page(sys.k, DEV.acme, who, { aclRef: root })).entities.map((e) => e.id);
const hits = async (who: string, q: string) => (await search(sys.k, DEV.acme, who, { q })).map((h) => h.id);
const aiIds = async (who: string, text: string) => (await buildContext(sys.k, { tenantId: DEV.acme, actorId: who, text, today: '2026-09-29' })).candidates.map((c) => c.id);
const logRows = async (ids: string[]) => Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where entity_id = any($1::uuid[])`, [ids])).rows[0].n);
const memberRows = async () => Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where tenant_id = $1 and kind = 'member'`, [DEV.acme])).rows[0].n);
const post = async (who: Who, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await run(who, 'core.message.post', { id: randomUUID(), discussionId, body, ...extra })) as { id: string; mentions: string[] };
const setRole = (who: Who, accountId: string, role: string) => run(who, 'core.member.setRole', { accountId, role });

const WORD = `qx${randomUUID().slice(0, 6)}`;
let room: string; // a core-owned discussion for every member but guests
const said: string[] = [];

beforeAll(async () => {
  sys = await boot('koles_test_members_audience', await profileModules(), { events: false });
  await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, 'gia@outside.test', 'Gia', true) on conflict do nothing`, [GIA]);
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, GIA]);
  room = (await run(A, 'core.discussion.create', { title: 'Everyone but guests', audience: [AUDIENCE_MEMBERS] })).id;
  for (let i = 0; i < 3; i++) said.push((await post(A, room, `${WORD} note ${i}`)).id);
});
afterAll(() => sys?.close());

describe('the members marker (ADR 0019 §1)', () => {
  it('is stored in the audience as given (with the creator); a stranger is still refused; it is never an account', async () => {
    expect((await sys.admin.query(`select audience from core.entity where id = $1`, [room])).rows[0].audience).toEqual([AUDIENCE_MEMBERS, DEV.alex].toSorted());
    expect(await fails(run(A, 'core.discussion.create', { title: 'x', audience: [AUDIENCE_MEMBERS, randomUUID()] }))).toBe('bad_input');
    await expect(sys.admin.query(`insert into core.account (id, email, name) values ($1, 'marker@x.test', 'Marker')`, [AUDIENCE_MEMBERS])).rejects.toThrow(/account_not_reserved/);
  });

  it('a member who never opened anything sees it everywhere: bootstrap, page, by id, search, AI context', async () => {
    expect(await sees(DEV.maria, room)).toBe(true);
    expect((await pageOf(DEV.maria, room)).toSorted()).toEqual(said.toSorted());
    expect(await entityById(sys.k, DEV.acme, DEV.maria, said[0]!)).not.toBeNull();
    expect(await hits(DEV.maria, WORD)).toEqual(expect.arrayContaining(said));
    expect(await aiIds(DEV.maria, `${WORD} note`)).toEqual(expect.arrayContaining([said[0]]));
  });

  it('a guest sees none of it — bootstrap, page, by id, search, AI context, viewers, mentions, inbox — until listed', async () => {
    expect(await sees(GIA, room)).toBe(false);
    expect(await pageOf(GIA, room)).toEqual([]);
    expect(await entityById(sys.k, DEV.acme, GIA, said[0]!)).toBeNull();
    expect(await hits(GIA, WORD)).toEqual([]);
    expect(await aiIds(GIA, `${WORD} note`)).toEqual([]);
    expect(await viewersOf(sys.k, DEV.acme, DEV.alex, room)).toEqual([DEV.alex, DEV.maria].toSorted());
    expect(await fails(post(G, room, 'let me in'))).toBe('not_found');
    // a mention of the guest stays text: no mention, no inbox item; Maria's lands
    const m = await post(A, room, `${WORD} @Gia @Maria`, { mentions: [GIA, DEV.maria] });
    expect(m.mentions).toEqual([DEV.maria]);
    expect((await boot1(GIA)).some((e) => e.type === 'core.inbox_item')).toBe(false);
    expect((await boot1(DEV.maria)).some((e) => e.type === 'core.inbox_item' && e.data.subjectId === m.id)).toBe(true);
    said.push(m.id);
    // listed next to the marker: the guest is in
    await run(A, 'core.discussion.update', { id: room, audience: [AUDIENCE_MEMBERS, DEV.alex, GIA] });
    expect(await sees(GIA, room)).toBe(true);
    expect(await hits(GIA, WORD)).toEqual(expect.arrayContaining(said));
    expect(await viewersOf(sys.k, DEV.acme, DEV.alex, room)).toEqual([DEV.alex, DEV.maria, GIA].toSorted());
    await run(A, 'core.discussion.update', { id: room, audience: [AUDIENCE_MEMBERS, DEV.alex] });
    expect(await sees(GIA, room)).toBe(false);
  });

  it('a guest made a member gets it live, a member made a guest loses it — one `member` record, no row of the room', async () => {
    const rows = await logRows([room, ...said]);
    const records = await memberRows();
    const up = await head();
    expect(await setRole(A, GIA, 'member')).toMatchObject({ changed: true, was: 'guest', role: 'member' });
    expect(await logRows([room, ...said])).toBe(rows); // criterion: no entity row rewritten
    expect(await memberRows()).toBe(records + 1);
    const opened = await all(G, up);
    expect(upserts(opened)).toContain(room);
    expect(acl(opened)).toEqual([`widened:${room}`]);
    expect(upserts(await all(M, up))).toEqual([]); // the record is Gia's alone
    expect(await sees(GIA, room)).toBe(true);
    expect((await pageOf(GIA, room)).toSorted()).toEqual(said.toSorted());
    // as a member she is mentioned: an inbox item of hers about the room
    const ping = await post(A, room, `${WORD} ping @Gia`, { mentions: [GIA] });
    said.push(ping.id);
    const item = (await boot1(GIA)).find((e) => e.type === 'core.inbox_item' && e.data.subjectId === ping.id)!;
    expect(item).toBeTruthy();

    const rows2 = await logRows([room, ...said]);
    const down = await head();
    await setRole(A, GIA, 'guest');
    expect(await logRows([room, ...said])).toBe(rows2);
    const closed = await all(G, down);
    expect(deletes(closed)).toEqual(expect.arrayContaining([room, item.id]));
    expect(acl(closed)).toEqual([`narrowed:${room}`]);
    expect(await sees(GIA, room)).toBe(false);
    expect(await sees(GIA, item.id)).toBe(false); // the derived item is never wider than its subject
    expect(await hits(GIA, WORD)).toEqual([]);
    expect(await entityById(sys.k, DEV.acme, GIA, ping.id)).toBeNull();

    const again = await head();
    await setRole(A, GIA, 'member');
    const back = await all(G, again);
    expect(upserts(back)).toEqual(expect.arrayContaining([room, item.id]));
    await setRole(A, GIA, 'guest');
  });

  it('a client that missed the record catches up to the role now: gained and lost again in one read — nothing left', async () => {
    const start = await head();
    await setRole(A, GIA, 'member');
    await setRole(A, GIA, 'guest');
    const cs = await all(G, start);
    expect(deletes(cs)).toContain(room);
    expect(upserts(cs)).not.toContain(room); // read with the role now (guest): only takes away
  });

  it('core.member.setRole: owners and admins; an owner only makes or unmakes an owner; the last owner stays', async () => {
    expect(await fails(setRole(M, GIA, 'member'))).toBe('forbidden');
    expect(await fails(setRole(A, randomUUID(), 'member'))).toBe('not_found');
    expect(await setRole(A, GIA, 'guest')).toMatchObject({ changed: false });
    expect(await fails(setRole(A, DEV.alex, 'member'))).toBe('last_owner');
    await setRole(A, DEV.maria, 'admin');
    try {
      expect(await fails(setRole(M, GIA, 'owner'))).toBe('forbidden');
      expect(await fails(setRole(M, DEV.alex, 'member'))).toBe('forbidden');
    } finally {
      await setRole(A, DEV.maria, 'member');
    }
  });
});

describe('viewersSql = visibleSql for each viewer, guests among them (ADR 0011, 0019)', () => {
  it('over every entity of the space: marker, marker + a listed guest, roots, inbox items', async () => {
    const listed = (await run(A, 'core.discussion.create', { title: 'with a guest', audience: [AUDIENCE_MEMBERS, GIA] })).id as string;
    await post(A, listed, 'hello @Gia', { mentions: [GIA] }); // an inbox item of the guest
    const sets = [[GIA], [DEV.alex, GIA], [DEV.maria, GIA], [DEV.alex, DEV.maria], [DEV.maria]];
    const marked = Number((await sys.admin.query(`select count(*)::int as n from core.entity where tenant_id = $1 and $2::uuid = any(audience)`, [DEV.acme, AUDIENCE_MEMBERS])).rows[0].n);
    expect(marked).toBeGreaterThan(1);
    await sys.k.db.tx(DEV.acme, DEV.alex, async (tx) => {
      await as(tx, CORE_ROLE);
      for (const v of sets) {
        const bySet = (await tx.query(`select e.id from core.entity e where ${viewersSql('$1')} order by e.id`, [v])).rows.map((r) => r.id);
        const each = (await tx.query(`select e.id from core.entity e where ${v.map((_, i) => visibleSql(`$${i + 1}::uuid`, 'e.audience')).join(' and ')} order by e.id`, v)).rows.map((r) => r.id);
        expect({ v, ids: bySet }).toEqual({ v, ids: each });
      }
      const guestSees = (await tx.query(`select e.id from core.entity e where ${viewersSql('$1')}`, [[GIA]])).rows.map((r) => r.id);
      expect(guestSees).toContain(listed);
      expect(guestSees).not.toContain(room);
    });
  });
});

describe('a read-only discussion (ADR 0019 §2)', () => {
  it('reads as before; post, reply, edit, react, unreact refused; delete and restore work; undo lifts the flag', async () => {
    const d = (await run(A, 'core.discussion.create', { title: 'Frozen', audience: null })).id as string;
    const first = await post(A, d, `${WORD} frozen history`);
    await run(M, 'core.message.react', { id: first.id, emoji: '👍' });
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.discussion.update', input: { id: d, readOnly: true } }] });
    expect((await boot1(DEV.maria)).find((e) => e.id === d)?.data.readOnly).toBe(true);
    expect(await fails(post(M, d, 'more'))).toBe('conflict');
    expect(await fails(post(M, d, 'a reply', { parentId: first.id }))).toBe('conflict');
    expect(await fails(run(A, 'core.message.edit', { id: first.id, body: 'changed' }))).toBe('conflict');
    expect(await fails(run(M, 'core.message.react', { id: first.id, emoji: '🎉' }))).toBe('conflict');
    expect(await fails(run(M, 'core.message.unreact', { id: first.id, emoji: '👍' }))).toBe('conflict');
    // read as before: page, search, by id
    expect(await pageOf(DEV.maria, d)).toEqual([first.id]);
    expect(await hits(DEV.maria, 'frozen')).toContain(first.id);
    expect((await entityById(sys.k, DEV.acme, DEV.maria, first.id))?.data.reactions).toEqual({ '👍': [DEV.maria] });
    // the undo of the update takes the flag back
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect((await sys.admin.query(`select read_only from core.discussion where id = $1`, [d])).rows[0].read_only).toBe(false);
    expect((await post(M, d, 'writable again')).id).toBeTruthy();
    // moderation in a frozen one: the author deletes and restores
    await run(A, 'core.discussion.update', { id: d, readOnly: true });
    await run(A, 'core.message.delete', { id: first.id });
    expect(await pageOf(DEV.maria, d)).not.toContain(first.id);
    await run(A, 'core.message.restore', { id: first.id });
    expect(await pageOf(DEV.maria, d)).toContain(first.id);
    await run(A, 'core.discussion.update', { id: d, readOnly: false });
    // a member other than its creator (and not an admin) may not freeze it
    expect(await fails(run(M, 'core.discussion.update', { id: d, readOnly: true }))).toBe('forbidden');
  });
});
