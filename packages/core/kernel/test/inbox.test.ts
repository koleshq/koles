/**
 * Inbox and notifications in the core (ADR 0018 §3): an item is seen by its recipient only (bootstrap, stream,
 * search, pages); a mention of B by A is an item for B and not for A, a self-mention and a mention of someone who does
 * not see the discussion are none; `ctx.notify` from a module (kinds of its own, recipients who do not see the subject
 * skipped, a repeat folded into one item, a subject created by the same command); an item is not wider than its subject
 * (a subject made private or deleted hides it — on read and live — and brings it back); the recipient's actions with undo;
 * "not for me" as a quality signal; `later` presets in the recipient's time zone and the wake job with a stand-in clock;
 * the archive of handled items after 30 days; RLS. `iq` — a table-less test module that notifies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, defineCommand, defineModule, DEV, inboxSignals, KolesError, laterUntil, openapi, page, search, wallTime, type Change, type InboxItemData } from '../src/index.ts';
import { boot, profileModules } from './harness.ts';

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };
const BERLIN = 'Europe/Berlin';

/* ------------------------------------------------------------------ the test module: ctx.notify from a module */

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-iq-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- iq keeps no tables: its objects live in the graph\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');
const aud = z.array(z.uuid()).nullable();
const thing = (id: string, title: string, audience: string[] | null) => ({ id, type: 'iq.thing', title, state: 'open' as const, audience, data: { title } });

const iq = defineModule({
  name: 'iq',
  version: '0.0.1',
  title: 'Inbox probe',
  migrations,
  entities: { thing: { title: 'Thing', edit: 'write' } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  commands: {
    'iq.thing.create': defineCommand({
      input: z.object({ title: z.string(), audience: aud.default(null), notify: z.array(z.uuid()).optional() }),
      description: 'a thing (and, with `notify`, an item about it for these people — in the same command)',
      action: 'write',
      handler: async (ctx, i) => {
        const id = randomUUID();
        ctx.entity(thing(id, i.title, i.audience));
        if (i.notify) ctx.notify({ recipients: i.notify, kind: 'iq.assigned', section: 'assigned', subjectId: id, title: `Assigned: ${i.title}` });
        return { id };
      },
    }),
    'iq.thing.share': defineCommand({
      input: z.object({ id: z.uuid(), audience: aud }),
      description: 'set who sees the thing',
      action: 'write',
      handler: async (ctx, i) => {
        const e = (await ctx.getEntity(i.id))!;
        ctx.entity(thing(i.id, e.title, i.audience));
        return { id: i.id };
      },
    }),
    'iq.thing.ping': defineCommand({
      input: z.object({ id: z.uuid(), to: z.array(z.uuid()), kind: z.string().default('iq.ping'), dedupKey: z.string().optional(), preview: z.string().optional() }),
      description: 'tell people about the thing',
      action: 'write',
      handler: async (ctx, i) => {
        ctx.notify({ recipients: i.to, kind: i.kind, section: 'pings', subjectId: i.id, title: 'pinged you', preview: i.preview ?? 'have a look', dedupKey: i.dedupKey });
        return { id: i.id };
      },
    }),
  },
});

/* ------------------------------------------------------------------ harness */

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
const head = async (tenantId = DEV.acme) => Number((await sys.admin.query(`select coalesce(max(seq), 0) as seq from core.tenant_sync where tenant_id = $1`, [tenantId])).rows[0].seq);
const all = async (who: Who, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, who.tenantId, who.actorId, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
type Item = { id: string; data: InboxItemData };
/** The inbox items `who` has in a fresh bootstrap. */
const inboxOf = async (who: Who): Promise<Item[]> => (await bootstrap(sys.k, who.tenantId, who.actorId)).entities.filter((e) => e.type === 'core.inbox_item') as unknown as Item[];
const itemAbout = async (who: Who, subjectId: string) => (await inboxOf(who)).find((i) => i.data.subjectId === subjectId);
const standalone = async (who: Who, title: string, audience: string[] | null) => (await run(who, 'core.discussion.create', { title, audience })).id as string;
const post = async (who: Who, input: Record<string, unknown>) => (await run(who, 'core.message.post', input)) as { id: string; discussionId: string; mentions: string[] };
const row = async (id: string) => (await sys.admin.query(`select * from core.inbox_item where id = $1`, [id])).rows[0];

beforeAll(async () => {
  sys = await boot('koles_test_inbox', [iq, ...(await profileModules())], { events: false });
  await sys.admin.query(`update core.account set time_zone = $2 where id = $1`, [DEV.maria, BERLIN]);
});
afterAll(() => sys?.close());

/* ------------------------------------------------------------------ mentions */

describe('a mention is an inbox item of the mentioned — and of nobody else', () => {
  it('A mentions B: B has it (bootstrap, stream, search), A and another space do not', async () => {
    const d = await standalone(A, 'Launch plan quokka', null);
    const since = await head();
    const m = await post(A, { discussionId: d, body: 'Could you **check** the launch plan, @Maria?', mentions: [DEV.maria] });
    expect(m.mentions).toEqual([DEV.maria]);

    const item = await itemAbout(M, m.id);
    expect(item?.data).toMatchObject({
      recipientId: DEV.maria,
      kind: 'core.mention',
      group: 'core',
      section: 'mentions',
      subjectType: 'core.message',
      openId: d,
      context: 'Launch plan quokka',
      actorId: DEV.alex,
      title: 'mentioned you',
      preview: 'Could you check the launch plan, @Maria?',
      state: 'open',
      laterUntil: null,
      count: 1,
    });
    expect(await itemAbout(A, m.id)).toBeUndefined();
    expect((await inboxOf(B)).length).toBe(0);

    // The stream: Maria gets the item as it is written; Alex's stream has no trace of it.
    const mariaStream = await all(M, since);
    expect(mariaStream.some((c) => c.op === 'upsert' && c.entity.id === item!.id)).toBe(true);
    const alexStream = await all(A, since);
    expect(alexStream.some((c) => (c.op === 'upsert' && c.entity.id === item!.id) || (c.op === 'delete' && c.id === item!.id))).toBe(false);

    // Search (its context is searchable): Maria finds it, Alex does not — nor through a page of the type.
    const hits = async (who: Who) => (await search(sys.k, who.tenantId, who.actorId, { q: 'quokka', types: ['core.inbox_item'] })).map((h) => h.id);
    expect(await hits(M)).toEqual([item!.id]);
    expect(await hits(A)).toEqual([]);
    expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'core.inbox_item' })).entities.map((e) => e.id)).not.toContain(item!.id);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.inbox_item' })).entities.map((e) => e.id)).toContain(item!.id);
    // Its owner is the recipient; its audience is exactly the recipient.
    const e = (await sys.admin.query(`select audience, owner_id, module from core.entity where id = $1`, [item!.id])).rows[0];
    expect(e).toEqual({ audience: [DEV.maria], owner_id: DEV.maria, module: 'core' });
  });

  it('a self-mention is none; a mention of someone who does not see the discussion is none', async () => {
    const d = await standalone(A, 'Solo notes', [DEV.alex]);
    const self = await post(A, { discussionId: d, body: 'note to @Alex', mentions: [DEV.alex] });
    expect(self.mentions).toEqual([DEV.alex]);
    expect(await itemAbout(A, self.id)).toBeUndefined();
    const hidden = await post(A, { discussionId: d, body: 'maybe @Maria knows', mentions: [DEV.maria] });
    expect(hidden.mentions).toEqual([]);
    expect(await itemAbout(M, hidden.id)).toBeUndefined();
  });

  it('an edit that adds a mention notifies the newly mentioned only; a repeat folds into the same item', async () => {
    const d = await standalone(A, 'Edits', null);
    const m = await post(A, { discussionId: d, body: 'draft' });
    expect(await itemAbout(M, m.id)).toBeUndefined();
    await run(A, 'core.message.edit', { id: m.id, body: 'draft for @Maria', mentions: [DEV.maria] });
    const first = await itemAbout(M, m.id);
    expect(first?.data).toMatchObject({ preview: 'draft for @Maria', count: 1 });
    await run(A, 'core.message.edit', { id: m.id, body: 'draft for @Maria, v2' }); // mentions unchanged: nobody new
    expect((await itemAbout(M, m.id))?.data.count).toBe(1);
  });

  it('the item of a deleted message is hidden — on read and live — and back with its restore', async () => {
    const d = await standalone(A, 'Deletions', null);
    const m = await post(A, { discussionId: d, body: 'ping @Maria', mentions: [DEV.maria] });
    const item = (await itemAbout(M, m.id))!;
    const since = await head();
    await run(A, 'core.message.delete', { id: m.id });
    expect(await itemAbout(M, m.id)).toBeUndefined();
    expect((await all(M, since)).some((c) => c.op === 'delete' && c.id === item.id)).toBe(true);
    const back = await head();
    await run(A, 'core.message.restore', { id: m.id });
    expect((await itemAbout(M, m.id))?.id).toBe(item.id);
    expect((await all(M, back)).some((c) => c.op === 'upsert' && c.entity.id === item.id)).toBe(true);
  });
});

/* ------------------------------------------------------------------ ctx.notify */

describe('ctx.notify from a module', () => {
  it('reaches only recipients who see the subject (the rest are skipped and counted); kinds are the module’s own', async () => {
    const t = (await run(A, 'iq.thing.create', { title: 'Alex only', audience: [DEV.alex] })).id as string;
    const skipped = sys.k.inboxMetrics.skipped;
    await run(A, 'iq.thing.ping', { id: t, to: [DEV.maria, DEV.alex] });
    expect(await itemAbout(M, t)).toBeUndefined();
    expect((await itemAbout(A, t))?.data).toMatchObject({ kind: 'iq.ping', group: 'iq', section: 'pings', openId: t, context: 'Alex only', parentModule: 'iq' });
    expect(sys.k.inboxMetrics.skipped).toBe(skipped + 1);
    // Another module's kind, an invisible or missing subject, a bad section: refused, nothing written.
    expect(await fails(run(A, 'iq.thing.ping', { id: t, to: [DEV.alex], kind: 'core.mention' }))).toBe('bad_input');
    expect(await fails(run(M, 'iq.thing.ping', { id: t, to: [DEV.maria] }))).toBe('not_found');
    expect(await fails(run(A, 'iq.thing.ping', { id: randomUUID(), to: [DEV.alex] }))).toBe('not_found');
  });

  it('an item about an object the same command creates; a repeat of the dedup key counts up instead of a second item', async () => {
    const t = (await run(A, 'iq.thing.create', { title: 'Review budget', notify: [DEV.maria] })).id as string;
    expect((await itemAbout(M, t))?.data).toMatchObject({ kind: 'iq.assigned', title: 'Assigned: Review budget', count: 1 });
    const other = (await run(A, 'iq.thing.create', { title: 'Folded' })).id as string;
    for (const preview of ['one', 'two', 'three']) await run(A, 'iq.thing.ping', { id: other, to: [DEV.maria], dedupKey: 'weekly', preview });
    const items = (await inboxOf(M)).filter((i) => i.data.subjectId === other);
    expect(items).toHaveLength(1);
    expect(items[0]!.data).toMatchObject({ count: 3, preview: 'three' });
    // Once handled, the key opens a new item.
    await run(M, 'core.inbox.done', { id: items[0]!.id });
    await run(A, 'iq.thing.ping', { id: other, to: [DEV.maria], dedupKey: 'weekly' });
    const open = (await inboxOf(M)).filter((i) => i.data.subjectId === other && i.data.state === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(items[0]!.id);
  });

  it('an item is not wider than its subject: made private — gone for the recipient (on read and live); shared again — back', async () => {
    const t = (await run(A, 'iq.thing.create', { title: 'Shared plan' })).id as string;
    await run(A, 'iq.thing.ping', { id: t, to: [DEV.maria] });
    const item = (await itemAbout(M, t))!;
    const since = await head();
    await run(A, 'iq.thing.share', { id: t, audience: [DEV.alex] });
    expect(await itemAbout(M, t)).toBeUndefined();
    expect((await all(M, since)).some((c) => c.op === 'delete' && c.id === item.id)).toBe(true);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'Shared plan', types: ['core.inbox_item'] })).length).toBe(0);
    await run(A, 'iq.thing.share', { id: t, audience: null });
    expect((await itemAbout(M, t))?.id).toBe(item.id);

    // The item of a mention in a task's discussion follows the task (its root), not only the message.
    const d = await standalone(A, 'Rooted', null);
    const m = await post(A, { discussionId: d, body: '@Maria', mentions: [DEV.maria] });
    expect(await itemAbout(M, m.id)).toBeDefined();
    await run(A, 'core.discussion.update', { id: d, audience: [DEV.alex] });
    expect(await itemAbout(M, m.id)).toBeUndefined();
    await run(A, 'core.discussion.update', { id: d, audience: null });
    expect(await itemAbout(M, m.id)).toBeDefined();
  });
});

/* ------------------------------------------------------------------ the recipient's actions */

/** A new open item of Maria's about a new thing. */
async function fresh(title: string) {
  const t = (await run(A, 'iq.thing.create', { title })).id as string;
  await run(A, 'iq.thing.ping', { id: t, to: [DEV.maria] });
  return (await itemAbout(M, t))!.id;
}
const state = async (id: string) => (await row(id)).state as string;
const fmt = (d: Date, tz: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(d);

describe('done, later, not for me, restore — the recipient’s, each undoable', () => {

  it('only the recipient acts on an item; done / restore; the same state again changes nothing', async () => {
    const id = await fresh('Only mine');
    for (const c of ['core.inbox.done', 'core.inbox.not_for_me', 'core.inbox.restore']) expect(await fails(run(A, c, { id }))).toBe('not_found');
    expect(await fails(run(A, 'core.inbox.later', { id, preset: 'in3h' }))).toBe('not_found');
    expect(await run(M, 'core.inbox.done', { id })).toMatchObject({ state: 'done', changed: true });
    expect(await run(M, 'core.inbox.done', { id })).toMatchObject({ changed: false });
    const e = (await sys.admin.query(`select state, data from core.entity where id = $1`, [id])).rows[0];
    expect(e.state).toBe('closed');
    expect(e.data.state).toBe('done');
    await run(M, 'core.inbox.restore', { id });
    expect(await state(id)).toBe('open');
  });

  it('undo (a command transaction) brings the earlier state back: done → open, later → open, not for me → open', async () => {
    for (const step of [
      { command: 'core.inbox.done', input: {} },
      { command: 'core.inbox.later', input: { preset: 'tomorrow9' } },
      { command: 'core.inbox.not_for_me', input: {} },
    ]) {
      const id = await fresh(`Undo ${step.command}`);
      const b = await sys.k.executeBatch({ ...M, steps: [{ command: step.command, input: { id, ...step.input } }] });
      expect(await state(id)).not.toBe('open');
      const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.maria, txId: b.txId });
      expect(u.conflicts).toEqual([]);
      expect(u.undone.map((x) => x.id)).toEqual([id]);
      expect(await state(id)).toBe('open');
      expect((await row(id)).later_until).toBeNull();
    }
    // Undo of a restore puts it back where it was (done).
    const id = await fresh('Undo restore');
    await run(M, 'core.inbox.done', { id });
    const b = await sys.k.executeBatch({ ...M, steps: [{ command: 'core.inbox.restore', input: { id } }] });
    await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.maria, txId: b.txId });
    expect(await state(id)).toBe('done');
  });

  it('“not for me” writes a quality signal for its producer — counted per group and kind; a restore withdraws it', async () => {
    const before = (await inboxSignals(sys.k, DEV.acme, DEV.alex)).signals.find((s) => s.group === 'iq' && s.kind === 'iq.ping')?.notForMe ?? 0;
    const a = await fresh('Noise 1');
    const b = await fresh('Noise 2');
    await run(M, 'core.inbox.not_for_me', { id: a });
    await run(M, 'core.inbox.not_for_me', { id: b });
    await run(M, 'core.inbox.not_for_me', { id: b }); // again: no second signal
    const audit = (await sys.admin.query(`select input from core.audit_log where command = 'core.inbox.signal' and input->>'itemId' = $1`, [a])).rows;
    expect(audit.map((r) => r.input)).toEqual([{ signal: 'not_for_me', itemId: a, kind: 'iq.ping', group: 'iq' }]);
    const count = async () => (await inboxSignals(sys.k, DEV.acme, DEV.alex)).signals.find((s) => s.group === 'iq' && s.kind === 'iq.ping')?.notForMe ?? 0;
    expect(await count()).toBe(before + 2);
    await run(M, 'core.inbox.restore', { id: b });
    expect(await count()).toBe(before + 1);
    // Owners and admins read it; a member does not.
    expect(await fails(inboxSignals(sys.k, DEV.acme, DEV.maria))).toBe('forbidden');
  });

  it('later: an ISO time or a preset in the recipient’s zone; not in the past, not beyond a year', async () => {
    const id = await fresh('Later bounds');
    expect(await fails(run(M, 'core.inbox.later', { id, until: new Date(Date.now() - 60_000).toISOString() }))).toBe('bad_input');
    expect(await fails(run(M, 'core.inbox.later', { id, until: new Date(Date.now() + 400 * 86_400_000).toISOString() }))).toBe('bad_input');
    expect(await fails(run(M, 'core.inbox.later', { id, preset: 'someday' }))).toBe('bad_input');
    const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
    expect(await run(M, 'core.inbox.later', { id, until })).toMatchObject({ state: 'later', laterUntil: until });
    const r = await run(M, 'core.inbox.later', { id, preset: 'tomorrow9' });
    const at = new Date(r.laterUntil as string);
    // 9:00 tomorrow on Maria's (Berlin) clock, whatever the server's zone.
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: BERLIN, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)).toBe('09:00');
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: BERLIN }).format(d);
    expect(day(at)).toBe(day(new Date(Date.now() + 86_400_000)));
  });
});

/* ------------------------------------------------------------------ presets */

describe('later presets (the recipient’s time zone)', () => {
  it('tomorrow 9:00, next Monday 9:00 (a week on when today is Monday), in 3 hours; across DST', () => {
    const wed = new Date('2026-10-14T21:30:00Z'); // Wed 23:30 in Berlin, Wed 17:30 in New York
    expect(fmt(laterUntil('tomorrow9', BERLIN, wed), BERLIN)).toBe('2026-10-15 09:00');
    expect(fmt(laterUntil('tomorrow9', 'America/New_York', wed), 'America/New_York')).toBe('2026-10-15 09:00');
    expect(fmt(laterUntil('monday9', BERLIN, wed), BERLIN)).toBe('2026-10-19 09:00');
    const monday = new Date('2026-10-19T06:00:00Z'); // Mon 08:00 in Berlin
    expect(fmt(laterUntil('monday9', BERLIN, monday), BERLIN)).toBe('2026-10-26 09:00'); // DST ended on 25 Oct: still 9:00
    expect(laterUntil('in3h', BERLIN, wed).getTime() - wed.getTime()).toBe(3 * 3_600_000);
    // Saturday before the change: "tomorrow" is the day the clock goes back — 9:00 local is 08:00 UTC.
    expect(laterUntil('tomorrow9', BERLIN, new Date('2026-10-24T12:00:00Z')).toISOString()).toBe('2026-10-25T08:00:00.000Z');
    expect(wallTime('UTC', 2026, 1, 1, 9).toISOString()).toBe('2026-01-01T09:00:00.000Z');
    expect(fmt(laterUntil('tomorrow9', 'Not/AZone', wed), 'UTC')).toBe('2026-10-15 09:00'); // an unknown zone is UTC
  });
});

/* ------------------------------------------------------------------ the wake job */

describe('the job core.inbox.wake', () => {
  it('brings a `later` item back when its time comes (“tomorrow 9:00” on B’s clock), not a minute before', async () => {
    const t = (await run(A, 'iq.thing.create', { title: 'Wake me' })).id as string;
    await run(A, 'iq.thing.ping', { id: t, to: [DEV.maria] });
    const id = (await itemAbout(M, t))!.id;
    const until = new Date((await run(M, 'core.inbox.later', { id, preset: 'tomorrow9' })).laterUntil as string);
    expect(until.getTime()).toBe(laterUntil('tomorrow9', BERLIN).getTime());

    const early = await sys.k.runCoreJob('inbox.wake', { tenantId: DEV.acme, now: new Date(until.getTime() - 60_000) });
    expect(early.failed).toEqual([]);
    expect((await row(id)).state).toBe('later');

    const since = await head();
    const on = await sys.k.runCoreJob('inbox.wake', { tenantId: DEV.acme, now: new Date(until.getTime() + 1000) });
    expect(on.job).toBe('core.inbox.wake');
    expect(on.ran).toEqual([{ tenantId: DEV.acme, result: expect.objectContaining({ woken: expect.any(Number) }), replayed: false }]);
    expect((await row(id)).state).toBe('open');
    const item = (await itemAbout(M, t))!;
    expect(item.data).toMatchObject({ state: 'open', laterUntil: null });
    // Maria's client hears it live.
    expect((await all(M, since)).some((c) => c.op === 'upsert' && c.entity.id === id && (c.entity.data as unknown as InboxItemData).state === 'open')).toBe(true);
    // A space with nothing due is not visited.
    expect((await sys.k.runCoreJob('inbox.wake', { tenantId: DEV.globex })).ran).toEqual([]);
  });

  it('archives handled items 30 days on: out of the bootstrap — which is then as big as without them', async () => {
    const t = (await run(A, 'iq.thing.create', { title: 'Archive batch' })).id as string;
    const sizeBefore = JSON.stringify((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities).length;
    const n = 40;
    for (let i = 0; i < n; i++) await run(A, 'iq.thing.ping', { id: t, to: [DEV.maria], dedupKey: `a-${i}` });
    const ids = (await inboxOf(M)).filter((x) => x.data.subjectId === t).map((x) => x.id);
    expect(ids).toHaveLength(n);
    await sys.k.executeBatch({ ...M, steps: ids.map((id, i) => ({ command: i % 2 ? 'core.inbox.done' : 'core.inbox.not_for_me', input: { id } })) });
    expect(JSON.stringify((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities).length).toBeGreaterThan(sizeBefore);

    const r = await sys.k.runCoreJob('inbox.wake', { tenantId: DEV.acme, now: new Date(Date.now() + 29 * 86_400_000) });
    expect((r.ran[0]?.result as { archived: number } | undefined)?.archived ?? 0).toBe(0);
    const later = await sys.k.runCoreJob('inbox.wake', { tenantId: DEV.acme, now: new Date(Date.now() + 31 * 86_400_000) });
    expect((later.ran[0]!.result as { archived: number }).archived).toBeGreaterThanOrEqual(n);
    const archived = (await sys.admin.query(`select count(*) from core.inbox_item where id = any($1::uuid[]) and archived_at is not null`, [ids])).rows[0];
    expect(Number(archived.count)).toBe(n);
    expect((await inboxOf(M)).filter((x) => ids.includes(x.id))).toEqual([]);
    // Not bigger than before the 40 items existed (older handled items of this space were archived by the same tick).
    expect(JSON.stringify((await bootstrap(sys.k, DEV.acme, DEV.maria)).entities).length).toBeLessThanOrEqual(sizeBefore);
    // An archived item takes no action any more.
    expect(await fails(run(M, 'core.inbox.restore', { id: ids[0] }))).toBe('not_found');
  });
});

/* ------------------------------------------------------------------ isolation and the surface */

describe('isolation and the surface', () => {
  it('RLS: another space reads 0 rows of core.inbox_item; a module role reads none at all', async () => {
    const count = async (tenant: string) => {
      await sys.admin.query('begin');
      try {
        await sys.admin.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
        await sys.admin.query('set local role koles_core');
        return Number((await sys.admin.query(`select count(*) from core.inbox_item`)).rows[0].count);
      } finally {
        await sys.admin.query('rollback');
      }
    };
    expect(await count(DEV.acme)).toBeGreaterThan(0);
    expect(await count(DEV.globex)).toBe(0);
    await sys.admin.query('begin');
    try {
      await sys.admin.query(`select set_config('app.tenant_id', $1, true)`, [DEV.acme]);
      await sys.admin.query('set local role mod_iq');
      await expect(sys.admin.query(`select count(*) from core.inbox_item`)).rejects.toThrow(/permission denied/);
    } finally {
      await sys.admin.query('rollback');
    }
  });

  it('the commands and the signals endpoint are in the OpenAPI', () => {
    const doc = openapi(sys.k.manifests()) as { paths: Record<string, unknown> };
    for (const c of ['core.inbox.done', 'core.inbox.later', 'core.inbox.not_for_me', 'core.inbox.restore']) expect(doc.paths[`/v1/commands/${c}`]).toBeDefined();
    expect(doc.paths['/v1/inbox/signals']).toBeDefined();
  });
});
