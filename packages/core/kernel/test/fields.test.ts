/**
 * K6: field sensitivity classes (ADR 0014, ADR 0018 §5) and groups of modules (ADR 0018 §6), through the test
 * module `dossier` (test/probe/dossier.ts): a card about Sam with `phone` personal and `salary` restricted, both classes'
 * audiences Sam and the group `dossier.staff` (Hana). Oli is an ordinary member — the outsider; Gia a guest.
 *
 *   personal    absent for the outsider (the key, not an empty value) in the bootstrap, the stream, a page, one by id (and
 *               `GET /v1/entities/:id`), search (not found by its value), AI context (personal and shared), export, a
 *               module's query, `ctx.getEntity`, and events (payload); present for Sam and Hana
 *   restricted  in no stream and no journal row for anyone; read only by `readRestricted` / `GET …/restricted`, each read an
 *               audit row with its channel (15-minute repeat by the same session: no new row); never in an AI context (D63)
 *   AI audit    D63: a row with the channel `ai` names exactly the non-public fields the model got — none for an outsider,
 *               a shared context with one, or a card the budget left out
 *   manifest    a searchable non-public field or a group granting a foreign action stops the server
 *   overrides   an admin's class takes effect at once on reads, both ways; the job re-journals (live clean-up) and re-indexes;
 *               undo; ≤ 60 s for 10 000 entities (KOLES_PERF)
 *   groups      `ctx.can` and the bus count the group; owners and admins set members (audited, undoable), never a guest; the
 *               group as a class audience opens and closes fields live; a guest's or a disabled module's group does not act
 *   RLS         another space reads none of these rows
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AI_LIMITS,
  as,
  bootstrap,
  buildContext,
  changes,
  checkClassAudience,
  CORE_ROLE,
  DEV,
  DEV_EMAIL,
  entityById,
  exportEntities,
  exportManifest,
  Kernel,
  KolesError,
  page,
  readRestricted,
  search,
  toolsFor,
  type AiLimits,
  type Change,
  type ClientEntity,
  type ModuleManifest,
} from '../src/index.ts';
import { boot, client, profileModules } from './harness.ts';
import dossier, { STAFF_GROUP } from './probe/dossier.ts';

let sys: Awaited<ReturnType<typeof boot>>;
type Who = { tenantId: string; actorId: string; source: 'api' };
const HANA = '0199a000-0000-7000-8000-00000000f1a1'; // staff (member, in dossier.staff)
const SAM = '0199a000-0000-7000-8000-00000000f1a2'; // the card is about Sam (member)
const OLI = '0199a000-0000-7000-8000-00000000f1a3'; // an ordinary member: the outsider
const GIA = '0199a000-0000-7000-8000-00000000f1a4'; // a guest
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const who = (actorId: string): Who => ({ tenantId: DEV.acme, actorId, source: 'api' });

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = (w: Who, command: string, input: unknown) => sys.k.execute({ ...w, command, input }).then((r) => r.result as any);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  return 'ok';
};
const head = async (tenant = DEV.acme) => Number((await sys.admin.query(`select seq from core.tenant_sync where tenant_id = $1`, [tenant])).rows[0].seq);
const stream = async (actorId: string, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, DEV.acme, actorId, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
const upsertsOf = (cs: Change[], id: string) => cs.flatMap((c) => (c.op === 'upsert' && c.entity.id === id ? [c.entity] : []));
const inBoot = async (actorId: string, id: string) => (await bootstrap(sys.k, DEV.acme, actorId)).entities.find((e) => e.id === id);
const has = (e: { data: Record<string, unknown> } | null | undefined, key: string) => !!e && Object.hasOwn(e.data, key);
const reads = async (entityId: string) =>
  (await sys.admin.query(`select actor_id, source, input, meta from core.audit_log where command = 'core.field.read' and input->>'entityId' = $1 order by id`, [entityId])).rows as Array<{
    actor_id: string;
    source: string;
    input: { entityId: string; fields: string[]; channel: string };
    meta: { sid: string | null };
  }>;
const runJob = () => sys.k.runCoreJob('field.reclass', { tenantId: DEV.acme });
const setClass = (field: string, cls: string, w: Who = A) => run(w, 'core.field.setClass', { type: 'dossier.card', field, class: cls });

/** The card as the AI context gives it to `actorId` (with `viewers`: the shared context). */
const ctx = async (actorId: string, viewers?: string[]) =>
  (await buildContext(sys.k, { tenantId: DEV.acme, actorId, text: WORD, viewers, today: '2026-09-29' })).candidates.find((c) => c.id === cardId);
/** The card as `w` exports it. */
const exported = (w: string) => exportEntities(sys.k, DEV.acme, w, { types: ['dossier.card'] }).then((es) => es.find((e) => e.id === cardId));
/** A kernel over a changed copy of the dossier manifest (the registration checks). */
const variant = (patch: (m: ModuleManifest) => ModuleManifest) => () =>
  new Kernel({ db: sys.db, modules: [patch({ ...dossier, entities: { ...dossier.entities }, permissions: { ...dossier.permissions } })], internalSecret: 'x' });
/** The error code of `checkClassAudience`, or 'ok'. */
const code = (ca: unknown) => {
  try {
    checkClassAudience('dossier.card', cardId, ca);
    return 'ok';
  } catch (e) {
    return (e as KolesError).code;
  }
};

const WORD = `kx${randomUUID().slice(0, 6)}`;
const BIOWORD = `bw${randomUUID().slice(0, 6)}`;
const PHONE = `ph${randomUUID().slice(0, 6)}`;
let cardId: string;

beforeAll(async () => {
  sys = await boot('koles_test_fields', [dossier, ...(await profileModules())], { events: false });
  const people = [
    [HANA, 'hana@acme.test', 'Hana', 'member'],
    [SAM, 'sam@acme.test', 'Sam', 'member'],
    [OLI, 'oli@acme.test', 'Oli', 'member'],
    [GIA, 'gia@outside.test', 'Gia', 'guest'],
  ] as const;
  for (const [id, email, name, role] of people) {
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, $3, true) on conflict do nothing`, [id, email, name]);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3) on conflict do nothing`, [DEV.acme, id, role]);
  }
  await run(A, 'core.group.add', { group: STAFF_GROUP, accountId: HANA });
  cardId = (await run(A, 'dossier.card.create', { subjectId: SAM, nickname: `Sammy ${WORD}`, bio: `likes ${BIOWORD}`, phone: `+357 ${PHONE}`, salary: 4200 })).id;
  await sys.k.reclassing;
});
afterAll(async () => {
  await sys?.k.reclassing;
  await sys?.close();
});

describe('personal: the key is absent for whoever is outside the class audience (ADR 0018 §5)', () => {
  it('bootstrap', async () => {
    expect(has(await inBoot(OLI, cardId), 'phone')).toBe(false);
    expect((await inBoot(OLI, cardId))!.data.nickname).toBe(`Sammy ${WORD}`); // the object itself is seen
    expect((await inBoot(SAM, cardId))!.data.phone).toBe(`+357 ${PHONE}`);
    expect((await inBoot(HANA, cardId))!.data.phone).toBe(`+357 ${PHONE}`); // through the group
    expect(has(await inBoot(DEV.alex, cardId), 'phone')).toBe(false); // an owner of the space is not in the audience
  });

  it('the stream', async () => {
    const from = await head();
    await run(A, 'dossier.card.update', { id: cardId, bio: `likes ${BIOWORD} a lot` });
    const [oli] = upsertsOf(await stream(OLI, from), cardId);
    const [sam] = upsertsOf(await stream(SAM, from), cardId);
    expect(oli && has(oli, 'phone')).toBe(false);
    expect(oli!.data.bio).toBe(`likes ${BIOWORD} a lot`);
    expect(sam!.data.phone).toBe(`+357 ${PHONE}`);
    // from the beginning of the journal too (the create row)
    expect(upsertsOf(await stream(OLI, 0), cardId).every((e) => !has(e, 'phone'))).toBe(true);
  });

  it('a page and one entity by id (and GET /v1/entities/:id)', async () => {
    const p = (await page(sys.k, DEV.acme, OLI, { type: 'dossier.card' })).entities.find((e) => e.id === cardId);
    expect(p && has(p, 'phone')).toBe(false);
    expect(has(await entityById(sys.k, DEV.acme, OLI, cardId), 'phone')).toBe(false);
    expect((await entityById(sys.k, DEV.acme, SAM, cardId))!.data.phone).toBe(`+357 ${PHONE}`);
    const c = client(sys.k);
    const maria = await c.signIn(DEV_EMAIL.maria);
    const r = await c.json(maria, 'GET', `/v1/entities/${cardId}`, undefined, 'acme');
    expect(r.status).toBe(200);
    expect(Object.hasOwn(r.body.entity.data, 'phone')).toBe(false);
    expect(Object.hasOwn(r.body.entity.data, 'salary')).toBe(false);
  });

  it('search: never found by its value (only public fields are indexed)', async () => {
    for (const w of [OLI, SAM, HANA]) expect((await search(sys.k, DEV.acme, w, { q: PHONE })).map((h) => h.id)).not.toContain(cardId);
    expect((await search(sys.k, DEV.acme, OLI, { q: WORD })).map((h) => h.id)).toContain(cardId);
    const hit = (await search(sys.k, DEV.acme, OLI, { q: BIOWORD })).find((h) => h.id === cardId);
    expect(hit?.snippet ?? '').not.toContain(PHONE);
  });

  it('AI context: personal (the caller) and shared (every viewer must be in the audience)', async () => {
    const oli = await ctx(OLI);
    expect(oli).toBeTruthy();
    expect(Object.hasOwn(oli!.data ?? {}, 'phone')).toBe(false);
    expect((await ctx(SAM))!.data!.phone).toBe(`+357 ${PHONE}`);
    // Sam and Hana are both in the audience → in; Sam with Oli → out (the intersection, ADR 0011)
    expect((await ctx(SAM, [HANA]))!.data!.phone).toBe(`+357 ${PHONE}`);
    expect(Object.hasOwn((await ctx(SAM, [OLI]))!.data ?? {}, 'phone')).toBe(false);
  });

  it('export', async () => {
    expect(has(await exported(OLI), 'phone')).toBe(false);
    expect(has(await exported(OLI), 'salary')).toBe(false);
    expect((await exported(SAM))!.data.phone).toBe(`+357 ${PHONE}`);
    expect(has(await exported(SAM), 'salary')).toBe(false); // restricted only on request, audited
  });

  it('a module query (flat rows and nested data), and ctx.getEntity', async () => {
    type Q = { items: Array<Record<string, unknown>>; byId: Record<string, { data: Record<string, unknown> }> };
    const q = async (w: string) => (await sys.k.query({ tenantId: DEV.acme, actorId: w, command: 'dossier.cards', input: {} })) as Q;
    const oli = await q(OLI);
    const row = oli.items.find((x) => x.id === cardId)!;
    expect(Object.hasOwn(row, 'phone')).toBe(false);
    expect(Object.hasOwn(row, 'salary')).toBe(false);
    expect(row.nickname).toBe(`Sammy ${WORD}`);
    expect(Object.keys(oli.byId[cardId]!.data).toSorted()).toEqual(['nickname']);
    const sam = await q(SAM);
    expect(sam.items.find((x) => x.id === cardId)!.phone).toBe(`+357 ${PHONE}`);
    expect(Object.hasOwn(sam.items.find((x) => x.id === cardId)!, 'salary')).toBe(false); // restricted: only the audited read
    const peek = async (w: string) => (await run(who(w), 'dossier.card.peek', { id: cardId })) as Record<string, unknown>;
    expect(Object.hasOwn(await peek(OLI), 'phone')).toBe(false);
    expect(Object.hasOwn(await peek(SAM), 'salary')).toBe(false);
    expect((await peek(SAM)).phone).toBe(`+357 ${PHONE}`);
  });

  it('events: a payload with a non-public field is refused; a public one goes out', async () => {
    expect(await fails(run(A, 'dossier.card.leak', { id: cardId })).catch((e: Error) => e.message)).toMatch(/public fields only/);
    await run(A, 'dossier.card.announce', { id: cardId });
    const out = (await sys.admin.query(`select payload from core.outbox where name like 'dossier.card.%' order by at`)).rows.map((r) => r.payload as Record<string, unknown>);
    expect(out.some((p) => Object.hasOwn(p, 'salary') || Object.hasOwn(p, 'phone'))).toBe(false);
    expect(out.some((p) => p.nickname === `Sammy ${WORD}`)).toBe(true);
  });
});

describe('restricted: never streamed, read only by the audited request (ADR 0018 §5)', () => {
  it('is in no journal row and in no bootstrap or stream — not even for Sam or staff', async () => {
    const n = Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where entity_id = $1 and data ? 'salary'`, [cardId])).rows[0].n);
    expect(n).toBe(0);
    expect((await sys.admin.query(`select data->>'salary' as s from core.entity where id = $1`, [cardId])).rows[0].s).toBe('4200'); // kept in the graph
    for (const w of [SAM, HANA, OLI, DEV.alex]) {
      expect(has(await inBoot(w, cardId), 'salary')).toBe(false);
      expect(upsertsOf(await stream(w, 0), cardId).some((e) => has(e, 'salary'))).toBe(false);
    }
  });

  it('the audited read: Sam and staff read it; each read is an audit row with its channel; a repeat in 15 minutes writes none', async () => {
    const before = (await reads(cardId)).length;
    expect(await readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: cardId, channel: 'api', sid: 's1' })).toEqual({ id: cardId, type: 'dossier.card', fields: { salary: 4200 } });
    expect((await readRestricted(sys.k, { tenantId: DEV.acme, actorId: HANA, id: cardId, fields: ['salary'], channel: 'ui', sid: 's2' })).fields.salary).toBe(4200);
    await readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: cardId, channel: 'api', sid: 's1' }); // the same read again
    const rows = (await reads(cardId)).slice(before);
    expect(rows.map((r) => [r.actor_id, r.input.channel, r.input.fields, r.meta.sid])).toEqual([
      [SAM, 'api', ['salary'], 's1'],
      [HANA, 'ui', ['salary'], 's2'],
    ]);
    await readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: cardId, channel: 'api', sid: 's3' }); // another session
    expect((await reads(cardId)).length).toBe(before + 3);
  });

  it('refused outside the audience (forbidden), for a hidden object (not_found), for a field that is not restricted (bad_input)', async () => {
    expect(await fails(readRestricted(sys.k, { tenantId: DEV.acme, actorId: OLI, id: cardId, channel: 'api' }))).toBe('forbidden');
    expect(await fails(readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: randomUUID(), channel: 'api' }))).toBe('not_found');
    expect(await fails(readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: cardId, fields: ['phone'], channel: 'api' }))).toBe('bad_input');
    expect(await fails(readRestricted(sys.k, { tenantId: DEV.globex, actorId: DEV.bob, id: cardId, channel: 'api' }))).toBe('not_found'); // another space
  });

  it('HTTP: GET /v1/entities/:id/restricted — channel ui from the web app, api otherwise, the session in the audit', async () => {
    const mariaCard = (await run(A, 'dossier.card.create', { subjectId: DEV.maria, nickname: 'Maria card', salary: 5100 })).id as string;
    const c = client(sys.k);
    const maria = await c.signIn(DEV_EMAIL.maria);
    const ui = await c.json(maria, 'GET', `/v1/entities/${mariaCard}/restricted?fields=salary`, undefined, 'acme', { 'x-koles-source': 'ui' });
    expect(ui).toEqual({ status: 200, body: { id: mariaCard, type: 'dossier.card', fields: { salary: 5100 } } });
    const api = await c.json(maria, 'GET', `/v1/entities/${mariaCard}/restricted`, undefined, 'acme');
    expect(api.status).toBe(200);
    const rows = await reads(mariaCard);
    expect(rows.map((r) => r.input.channel)).toEqual(['ui', 'api']);
    expect(rows[0]!.meta.sid).toMatch(/^[0-9a-f]{16}$/);
    const alex = await c.signIn(DEV_EMAIL.alex);
    expect((await c.json(alex, 'GET', `/v1/entities/${mariaCard}/restricted`, undefined, 'acme')).status).toBe(403);
    expect((await c.json(alex, 'GET', `/v1/entities/${mariaCard}/restricted?fields=nickname`, undefined, 'acme')).status).toBe(400);
  });

  it('AI context: never in the prompt, not even for its audience (D63); export on request, channel export', async () => {
    for (const w of [OLI, SAM, HANA]) expect(Object.hasOwn((await ctx(w))!.data ?? {}, 'salary')).toBe(false);
    expect((await reads(cardId)).some((r) => r.input.channel === 'ai' && r.input.fields.includes('salary'))).toBe(false);
    const ex = (await exportEntities(sys.k, DEV.acme, SAM, { types: ['dossier.card'], restricted: true })).find((e) => e.id === cardId)!;
    expect(ex.data.salary).toBe(4200);
    expect((await exportEntities(sys.k, DEV.acme, OLI, { types: ['dossier.card'], restricted: true })).find((e) => e.id === cardId)!.data.salary).toBeUndefined();
    expect((await reads(cardId)).at(-1)!.input.channel).toBe('export');
  });
});

describe('the AI context and its audit: what the model gets is what is audited (D63)', () => {
  // A card of its own (a word of its own): the audit rows of this block are its alone.
  const word = `ai${randomUUID().slice(0, 6)}`;
  let id: string;
  const aiReads = async () => (await reads(id)).filter((r) => r.input.channel === 'ai').map((r) => [r.actor_id, r.input.fields] as const);
  const cardIn = async (actorId: string, viewers?: string[], limits?: AiLimits) =>
    (await buildContext(sys.k, { tenantId: DEV.acme, actorId, text: word, viewers, today: '2026-09-29' }, limits)).candidates.find((c) => c.id === id);

  beforeAll(async () => {
    id = (await run(A, 'dossier.card.create', { subjectId: SAM, nickname: `Sam ${word}`, bio: 'plays the oboe', phone: '+357 700', salary: 5300 })).id;
  });

  it('an outsider (Oli): neither the personal nor the restricted field, and no audit row', async () => {
    const item = await cardIn(OLI);
    expect(item!.data).toEqual({ nickname: `Sam ${word}`, bio: 'plays the oboe', subjectId: SAM });
    expect(await aiReads()).toEqual([]);
  });

  it('a shared context with an outsider (Hana with Oli): the personal field stays out, nothing is audited', async () => {
    expect(Object.hasOwn((await cardIn(HANA, [OLI]))!.data ?? {}, 'phone')).toBe(false);
    expect(await aiReads()).toEqual([]);
  });

  it('a budget the card does not fit: it is not sent, so it is not audited', async () => {
    const oli = await buildContext(sys.k, { tenantId: DEV.acme, actorId: OLI, text: word, today: '2026-09-29' });
    const tight = { ...AI_LIMITS, contextTokens: oli.tokens - 1 }; // Oli's header fits it, Hana's card (with the phone) does not
    expect(await cardIn(HANA, undefined, tight)).toBeUndefined();
    expect(await aiReads()).toEqual([]);
  });

  it('staff (Hana, in the audience through the group) asks about Sam: the phone goes in and is audited — exactly it; the salary never', async () => {
    const item = await cardIn(HANA);
    // the headline (the searchable fields as declared), then the references, then the classed fields the viewer reads
    expect(Object.keys(item!.data!)).toEqual(['nickname', 'bio', 'subjectId', 'phone']);
    expect(item!.data!.phone).toBe('+357 700');
    expect(await aiReads()).toEqual([[HANA, ['phone']]]);
    expect((await cardIn(HANA))!.data!.phone).toBe('+357 700'); // the same read again within 15 minutes: no new row
    expect(await aiReads()).toEqual([[HANA, ['phone']]]);
  });

  it('Sam about himself — in both audiences: the phone, never the salary; a shared context with staff audits every viewer', async () => {
    expect(Object.hasOwn((await cardIn(SAM))!.data!, 'salary')).toBe(false);
    expect(await aiReads()).toEqual([
      [HANA, ['phone']],
      [SAM, ['phone']],
    ]);
    const shared = await cardIn(SAM, [HANA]);
    expect(shared!.data!.phone).toBe('+357 700');
    expect((await aiReads()).length).toBe(2); // both rows were written in the last 15 minutes
    expect((await reads(id)).some((r) => r.input.fields.includes('salary'))).toBe(false);
  });
});

describe('the manifest (ADR 0018 §5–6)', () => {
  it('a searchable field that is not public: the server does not start', () => {
    expect(variant((m) => ({ ...m, entities: { card: { ...m.entities.card!, searchable: ['nickname', 'phone'] } } }))).toThrow(/searchable field phone is personal/);
    expect(variant((m) => ({ ...m, entities: { card: { ...m.entities.card!, searchable: ['salary'] } } }))).toThrow(/searchable field salary is restricted/);
  });
  it('an unknown class, a group granting an action the module does not have, a bad group name: the server does not start', () => {
    expect(variant((m) => ({ ...m, entities: { card: { ...m.entities.card!, fields: { phone: 'secret' as 'personal' } } } }))).toThrow(/has the class secret/);
    expect(variant((m) => ({ ...m, permissions: { ...m.permissions, groups: { staff: ['fly'] } } }))).toThrow(/grants fly/);
    expect(variant((m) => ({ ...m, permissions: { ...m.permissions, groups: { 'H R': ['pay'] } } }))).toThrow(/snake_case/);
    expect(variant((m) => m)).not.toThrow();
  });
  it('a remote manifest is checked the same way', () => {
    const json = exportManifest(dossier);
    const bad = { ...json, entities: { card: { ...json.entities.card!, searchable: ['phone'] } } };
    expect(() => new Kernel({ db: sys.db, modules: [], remotes: [{ url: 'http://x', manifest: bad }], internalSecret: 'x' })).toThrow(/searchable field phone/);
    expect(json.permissions.groups).toEqual({ staff: ['pay', 'write'] });
    expect(json.entities.card!.fields).toEqual({ phone: 'personal', salary: 'restricted' });
  });
  it('a malformed class audience given to ctx.entity is refused', () => {
    expect(code({ personal: { accounts: [SAM], groups: [STAFF_GROUP] } })).toBe('ok');
    expect(code(null)).toBe('ok');
    expect(code({ personal: { accounts: ['sam'], groups: [] } })).toBe('bad_input');
    expect(code({ personal: { accounts: [], groups: ['staff'] } })).toBe('bad_input');
    expect(code({ secret: { accounts: [], groups: [] } })).toBe('bad_input');
  });
});

describe('an admin overrides a class — both ways, at once, without a restart (ADR 0014 §2, ADR 0018 §5)', () => {
  it('only owners and admins; an unknown type is not_found; a core type is not overridable', async () => {
    expect(await fails(setClass('phone', 'public', who(OLI)))).toBe('forbidden');
    expect(await fails(run(A, 'core.field.setClass', { type: 'dossier.nope', field: 'x', class: 'personal' }))).toBe('not_found');
    expect(await fails(run(A, 'core.field.setClass', { type: 'core.message', field: 'body', class: 'personal' }))).toBe('not_found');
    expect(await fails(run(A, 'core.field.setClass', { type: 'dossier.card', field: 'bad-name', class: 'personal' }))).toBe('bad_input');
  });

  it('loosening personal → public: reads give the field at once; the job streams it to whoever lacked it', async () => {
    const from = await head();
    expect((await setClass('phone', 'public')).changed).toBe(true);
    expect((await inBoot(OLI, cardId))!.data.phone).toBe(`+357 ${PHONE}`); // at once, before the job
    await sys.k.reclassing;
    await runJob(); // nothing left: the kick ran it
    const [e] = upsertsOf(await stream(OLI, from), cardId);
    expect(e!.data.phone).toBe(`+357 ${PHONE}`);
    expect(e!.version).toBe((await entityById(sys.k, DEV.acme, OLI, cardId))!.version); // nothing was edited: same version
  });

  it('tightening public → personal (a searchable field): cut at once; the stream cleans the clients live; the index drops it', async () => {
    const from = await head();
    await setClass('bio', 'personal');
    expect(has(await inBoot(OLI, cardId), 'bio')).toBe(false);
    expect((await inBoot(SAM, cardId))!.data.bio).toBeDefined();
    await sys.k.reclassing;
    const [e] = upsertsOf(await stream(OLI, from), cardId);
    expect(e && has(e, 'bio')).toBe(false); // the client replaces its snapshot: the key is gone
    expect((await search(sys.k, DEV.acme, OLI, { q: BIOWORD })).map((h) => h.id)).not.toContain(cardId);
    expect((await search(sys.k, DEV.acme, SAM, { q: BIOWORD })).map((h) => h.id)).not.toContain(cardId); // not searchable for anyone
    // and an event payload loses it on its way out
    await run(A, 'dossier.card.echo', { id: cardId });
    const echoed = (await sys.admin.query(`select payload from core.outbox where name = 'dossier.card.echoed' order by at desc limit 1`)).rows[0].payload as Record<string, unknown>;
    expect(Object.hasOwn(echoed, 'bio')).toBe(false);
    expect(echoed.nickname).toBe(`Sammy ${WORD}`);
  });

  it('tightening to restricted: out of every stream and new journal row; the audited read gives it; loosening back streams it', async () => {
    const from = await head();
    await setClass('phone', 'restricted');
    await sys.k.reclassing;
    expect(upsertsOf(await stream(SAM, from), cardId).map((e) => has(e, 'phone'))).toEqual([false]);
    expect(Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where entity_id = $1 and seq > $2 and data ? 'phone'`, [cardId, from])).rows[0].n)).toBe(0);
    // older journal rows still hold it (ADR 0018 §5 minus) — cut on read: the stream from 0 never gives it
    expect(upsertsOf(await stream(SAM, 0), cardId).some((e) => has(e, 'phone'))).toBe(false);
    expect((await readRestricted(sys.k, { tenantId: DEV.acme, actorId: SAM, id: cardId, fields: ['phone'], channel: 'api' })).fields.phone).toBe(`+357 ${PHONE}`);
    const back = await head();
    await setClass('phone', 'personal');
    await sys.k.reclassing;
    expect(upsertsOf(await stream(SAM, back), cardId).map((e) => e.data.phone)).toEqual([`+357 ${PHONE}`]);
    expect(upsertsOf(await stream(OLI, back), cardId).map((e) => has(e, 'phone'))).toEqual([false]);
  });

  it('loosening restricted → personal (salary): the job publishes it to the audience', async () => {
    const from = await head();
    await setClass('salary', 'personal');
    await sys.k.reclassing;
    expect(upsertsOf(await stream(HANA, from), cardId).map((e) => e.data.salary)).toEqual([4200]);
    expect(upsertsOf(await stream(OLI, from), cardId).map((e) => has(e, 'salary'))).toEqual([false]);
    await setClass('salary', 'restricted');
    await sys.k.reclassing;
    expect(has(await inBoot(HANA, cardId), 'salary')).toBe(false);
  });

  it('undo of a class change (a command transaction) sets the class back; someone changing it since is a conflict', async () => {
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.field.setClass', input: { type: 'dossier.card', field: 'nickname', class: 'personal' } }] });
    expect(has(await inBoot(OLI, cardId), 'nickname')).toBe(false);
    const u = await sys.k.undo({ ...A, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect((await inBoot(OLI, cardId))!.data.nickname).toBe(`Sammy ${WORD}`);
    const b2 = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.field.setClass', input: { type: 'dossier.card', field: 'nickname', class: 'personal' } }] });
    await setClass('nickname', 'restricted'); // someone else, after
    const u2 = await sys.k.undo({ ...A, txId: b2.txId });
    expect(u2.conflicts.map((c) => c.reason)).toEqual(['changed after it was applied']);
    await setClass('nickname', 'public');
    await sys.k.reclassing;
    const audited = (await sys.admin.query(`select count(*)::int as n from core.audit_log where command = 'core.field.setClass' and tenant_id = $1`, [DEV.acme])).rows[0].n as number;
    expect(audited).toBeGreaterThan(5);
  });

  it('/v1/me gives owners and admins the declared classes and the overrides; members none', async () => {
    const c = client(sys.k);
    const alex = await c.signIn(DEV_EMAIL.alex);
    const me = (await c.json(alex, 'GET', '/v1/me', undefined, 'acme')).body;
    expect(me.fields.types.find((t: { type: string }) => t.type === 'dossier.card').declared).toEqual({ phone: 'personal', salary: 'restricted' });
    expect(me.fields.overrides.find((o: { field: string }) => o.field === 'bio')).toMatchObject({ type: 'dossier.card', class: 'personal', pending: false });
    const maria = await c.signIn(DEV_EMAIL.maria);
    expect((await c.json(maria, 'GET', '/v1/me', undefined, 'acme')).body.fields).toBeUndefined();
  });

  describe.skipIf(!process.env.KOLES_PERF)('perf', () => {
    it('the job re-journals and re-indexes 10 000 entities of a type in ≤ 60 s', async () => {
      await sys.admin.query(
        `insert into core.entity (id, tenant_id, type, module, title, state, audience, data, version, search_text, class_audience)
         select gen_random_uuid(), $1, 'dossier.card', 'dossier', 'perf ' || g, 'open', null,
                jsonb_build_object('nickname', 'perf ' || g, 'bio', 'perf bio ' || g, 'phone', 'p' || g, 'salary', g), 1, 'perf ' || g || E'\\nperf bio ' || g, null
         from generate_series(1, 10000) g`,
        [DEV.globex],
      );
      const t0 = performance.now();
      await sys.k.execute({ tenantId: DEV.globex, actorId: DEV.bob, source: 'api', command: 'core.field.setClass', input: { type: 'dossier.card', field: 'bio', class: 'restricted' } });
      await sys.k.reclassing;
      const ms = performance.now() - t0;
      console.log(`[fields] reclass 10 000 entities (re-journal + re-index): ${Math.round(ms)} ms`);
      expect(ms).toBeLessThan(60_000);
      const left = Number((await sys.admin.query(`select count(*)::int as n from core.entity where tenant_id = $1 and type = 'dossier.card' and search_text like '%perf bio%'`, [DEV.globex])).rows[0].n);
      expect(left).toBe(0);
      const journalled = Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where tenant_id = $1 and type = 'dossier.card' and not (data ? 'bio')`, [DEV.globex])).rows[0].n);
      expect(journalled).toBe(10_000);
    }, 120_000);
  });
});

describe('groups of a module (ADR 0018 §6)', () => {
  it('ctx.can and the bus count the group: Hana (in dossier.staff) may pay, Oli may not', async () => {
    expect(await run(who(HANA), 'dossier.card.can', {})).toEqual({ pay: true, write: true, fly: false });
    expect(await run(who(OLI), 'dossier.card.can', {})).toEqual({ pay: false, write: true, fly: false });
    expect(await fails(run(who(OLI), 'dossier.card.pay', { id: cardId, salary: 1 }))).toBe('forbidden');
    expect(await fails(run(who(HANA), 'dossier.card.pay', { id: cardId, salary: 4300 }))).toBe('ok');
    expect(await fails(run(A, 'dossier.card.pay', { id: cardId, salary: 4300 }))).toBe('forbidden'); // an owner is not staff
    // AI tools and the palette follow
    expect((await toolsFor(sys.k, DEV.acme, HANA)).tools.map((t) => t.command)).toContain('dossier.card.pay');
    expect((await toolsFor(sys.k, DEV.acme, OLI)).tools.map((t) => t.command)).not.toContain('dossier.card.pay');
  });

  it('only owners and admins set members; never a guest; an unknown group is not_found; every change audited', async () => {
    expect(await fails(run(who(OLI), 'core.group.add', { group: STAFF_GROUP, accountId: OLI }))).toBe('forbidden');
    expect(await fails(run(A, 'core.group.add', { group: STAFF_GROUP, accountId: GIA }))).toBe('bad_input');
    expect(await fails(run(A, 'core.group.add', { group: 'dossier.nope', accountId: OLI }))).toBe('not_found');
    expect(await fails(run(A, 'core.group.add', { group: STAFF_GROUP, accountId: DEV.bob }))).toBe('not_found'); // not a member here
    expect((await run(A, 'core.group.add', { group: STAFF_GROUP, accountId: HANA })).changed).toBe(false); // already in
    const audit = (await sys.admin.query(`select input from core.audit_log where command = 'core.group.add' and tenant_id = $1`, [DEV.acme])).rows.map((r) => r.input);
    expect(audit).toContainEqual({ group: STAFF_GROUP, accountId: HANA });
  });

  it('as a class audience: joining opens the personal field live, leaving closes it live; undo of the batch reverts', async () => {
    const from = await head();
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'core.group.add', input: { group: STAFF_GROUP, accountId: OLI } }] });
    expect((await inBoot(OLI, cardId))!.data.phone).toBe(`+357 ${PHONE}`);
    expect(upsertsOf(await stream(OLI, from), cardId).map((e) => e.data.phone)).toEqual([`+357 ${PHONE}`]); // one journal record, read live
    expect(Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where entity_id = $1 and seq > $2`, [cardId, from])).rows[0].n)).toBe(0); // no entity row rewritten
    expect(await run(who(OLI), 'dossier.card.can', {})).toMatchObject({ pay: true });
    const mid = await head();
    const u = await sys.k.undo({ ...A, txId: b.txId });
    expect(u.undone.map((x) => x.type)).toEqual(['core.group']);
    expect(has(await inBoot(OLI, cardId), 'phone')).toBe(false);
    expect(upsertsOf(await stream(OLI, mid), cardId).map((e) => has(e, 'phone'))).toEqual([false]); // cleaned live
    expect(await run(who(OLI), 'dossier.card.can', {})).toMatchObject({ pay: false });
    // the other readers get nothing from it
    expect(upsertsOf(await stream(SAM, from), cardId)).toEqual([]);
  });

  it("a guest's group does not act (a member made a guest loses it live); leaving the space drops the membership", async () => {
    const from = await head();
    await run(A, 'core.member.setRole', { accountId: HANA, role: 'guest' });
    expect(await fails(run(who(HANA), 'dossier.card.can', {}))).toBe('forbidden'); // a guest has no `write` either
    expect(upsertsOf(await stream(HANA, from), cardId).map((e) => has(e, 'phone'))).toEqual([false]);
    const mid = await head();
    await run(A, 'core.member.setRole', { accountId: HANA, role: 'member' });
    expect(upsertsOf(await stream(HANA, mid), cardId).map((e) => e.data.phone)).toEqual([`+357 ${PHONE}`]);
    expect(await run(who(HANA), 'dossier.card.can', {})).toMatchObject({ pay: true });
    // removal from the space takes the group row with it
    const TMP = randomUUID();
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, 'Tmp', true)`, [TMP, `${TMP}@acme.test`]);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member')`, [DEV.acme, TMP]);
    await run(A, 'core.group.add', { group: STAFF_GROUP, accountId: TMP });
    await run(A, 'core.member.remove', { accountId: TMP });
    expect(Number((await sys.admin.query(`select count(*)::int as n from core.group_member where account_id = $1`, [TMP])).rows[0].n)).toBe(0);
  });

  it('a disabled module: its groups do not act, the membership stays', async () => {
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'dossier', false);
    try {
      const c = client(sys.k);
      const alex = await c.signIn(DEV_EMAIL.alex);
      const me = (await c.json(alex, 'GET', '/v1/me', undefined, 'acme')).body;
      expect(me.groups.some((g: { name: string }) => g.name === STAFF_GROUP)).toBe(false);
      expect(Number((await sys.admin.query(`select count(*)::int as n from core.group_member where group_id = $1`, [STAFF_GROUP])).rows[0].n)).toBeGreaterThan(0);
    } finally {
      await sys.k.setEnabled(DEV.acme, DEV.alex, 'dossier', true);
    }
  });

  it('/v1/me: the groups of the enabled modules with their members; the caller’s commands include the group’s', async () => {
    const c = client(sys.k);
    const maria = await c.signIn(DEV_EMAIL.maria);
    let me = (await c.json(maria, 'GET', '/v1/me', undefined, 'acme')).body;
    const g = me.groups.find((x: { name: string }) => x.name === STAFF_GROUP);
    expect(g).toMatchObject({ module: 'dossier', actions: ['pay', 'write'] });
    expect(g.members).toContain(HANA);
    expect(me.commands.map((x: { name: string }) => x.name)).not.toContain('dossier.card.pay');
    await run(A, 'core.group.add', { group: STAFF_GROUP, accountId: DEV.maria });
    me = (await c.json(maria, 'GET', '/v1/me', undefined, 'acme')).body;
    expect(me.commands.map((x: { name: string }) => x.name)).toContain('dossier.card.pay');
    await run(A, 'core.group.remove', { group: STAFF_GROUP, accountId: DEV.maria });
  });
});

/** A command's refusal as `code: message`, or 'ok' (D61 names the field). */
const why = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return `${e.code}: ${e.message}`;
    throw e;
  }
  return 'ok';
};
const notYours = (f: string) => `forbidden: field dossier.card.${f} is not yours to change`;

describe('writing a field one cannot read: «не видишь — не меняешь» (D61)', () => {
  /** A card of its own for this block (Sam's, written by Alex); what core.entity holds of it. */
  let w: string;
  const data = async (id = w) => (await sys.admin.query(`select data from core.entity where id = $1`, [id])).rows[0].data as Record<string, unknown>;
  const update = (actor: string, patch: Record<string, unknown>) => run(who(actor), 'dossier.card.update', { id: w, ...patch });
  const batch = (actor: string, ...patches: Array<Record<string, unknown>>) =>
    sys.k.executeBatch({ ...who(actor), steps: patches.map((p) => ({ command: 'dossier.card.update', input: { id: w, ...p } })) });

  beforeAll(async () => {
    await setClass('bio', 'public'); // an earlier block left it personal
    await sys.k.reclassing;
    w = (await run(A, 'dossier.card.create', { subjectId: SAM, nickname: 'D61 card', bio: 'plain', phone: '+357 100', salary: 1000 })).id;
  });

  it('a new object is not checked: Alex (in no audience) created this one with both fields, Oli may create one too', async () => {
    expect(await data()).toMatchObject({ phone: '+357 100', salary: 1000 });
    expect(await why(run(who(OLI), 'dossier.card.create', { subjectId: SAM, nickname: 'D61 by Oli', phone: '+357 1', salary: 1 }))).toBe('ok');
  });

  it('personal: the outsider changing it is refused by the field’s name; leaving it out or sending it back unchanged is no change', async () => {
    expect(await why(update(OLI, { phone: '' }))).toBe(notYours('phone')); // a form's neutral value in place of the hidden one
    expect(await why(update(OLI, { phone: '+357 666' }))).toBe(notYours('phone'));
    expect(await why(update(DEV.alex, { phone: '+357 666' }))).toBe(notYours('phone')); // an owner of the space is not in the audience
    expect(await why(update(OLI, { bio: 'edited by Oli' }))).toBe('ok'); // a public field; phone left out
    expect(await why(update(OLI, { bio: 'edited by Oli again', phone: '+357 100' }))).toBe('ok'); // the same value
    expect(await data()).toMatchObject({ phone: '+357 100', bio: 'edited by Oli again' });
  });

  it('personal: the person the card is about and the staff group change it', async () => {
    expect(await why(update(SAM, { phone: '+357 200' }))).toBe('ok');
    expect(await why(update(HANA, { phone: '+357 300' }))).toBe('ok');
    expect((await data()).phone).toBe('+357 300');
  });

  it('restricted: only its audience — a member of dossier.staff and Sam; not an ordinary member, not the owner', async () => {
    expect(await why(update(HANA, { salary: 1100 }))).toBe('ok');
    expect(await why(update(SAM, { salary: 1200 }))).toBe('ok');
    expect(await why(update(OLI, { salary: 9999 }))).toBe(notYours('salary')); // holds `write`, not the class
    expect(await why(update(DEV.alex, { salary: 9999 }))).toBe(notYours('salary'));
    expect((await data()).salary).toBe(1200);
    // the restricted value still reaches no journal row
    const rows = (await sys.admin.query(`select data from core.sync_log where entity_id = $1`, [w])).rows as Array<{ data: Record<string, unknown> }>;
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.some((r) => Object.hasOwn(r.data, 'salary'))).toBe(false);
  });

  it('a batch with one refused write rolls back whole', async () => {
    const before = await data();
    const v = Number((await sys.admin.query(`select version from core.entity where id = $1`, [w])).rows[0].version);
    const r = sys.k.executeBatch({ ...who(OLI), steps: [
      { command: 'dossier.card.update', input: { id: w, bio: 'step one' } },
      { command: 'dossier.card.update', input: { id: w, phone: '+357 666' } },
    ] });
    await expect(r).rejects.toThrow('step 2 (dossier.card.update): field dossier.card.phone is not yours to change');
    await expect(r).rejects.toMatchObject({ code: 'forbidden' });
    expect(await data()).toEqual(before);
    expect(Number((await sys.admin.query(`select version from core.entity where id = $1`, [w])).rows[0].version)).toBe(v);
  });

  it('undo of what staff changed sets both fields back — even after Hana has left the group (the batch is hers, nobody changed the card since)', async () => {
    const before = await data();
    const b = await batch(HANA, { phone: '+357 400' }, { salary: 1500 });
    expect(await data()).toMatchObject({ phone: '+357 400', salary: 1500 });
    const u = await sys.k.undo({ ...who(HANA), txId: b.txId });
    expect(u.conflicts).toEqual([]);
    expect(await data()).toMatchObject({ phone: before.phone, salary: before.salary });

    const b2 = await batch(HANA, { phone: '+357 500' }, { salary: 1600 });
    await run(A, 'core.group.remove', { group: STAFF_GROUP, accountId: HANA });
    expect(await why(update(HANA, { phone: '+357 501' }))).toBe(notYours('phone')); // out of the audience now
    const u2 = await sys.k.undo({ ...who(HANA), txId: b2.txId });
    expect(u2.conflicts).toEqual([]);
    expect(await data()).toMatchObject({ phone: before.phone, salary: before.salary });
    await run(A, 'core.group.add', { group: STAFF_GROUP, accountId: HANA });
  });

  it('undo writes back only the earlier value: the class became stricter since — a direct write is refused, the undo passes', async () => {
    const b = await batch(OLI, { bio: 'Oli’s bio' });
    await setClass('bio', 'personal');
    try {
      expect(await why(update(OLI, { bio: 'Oli’s bio, again' }))).toBe(notYours('bio'));
      expect(await why(update(SAM, { bio: 'Oli’s bio' }))).toBe('ok'); // Sam is in the audience; the same value, the version moves …
      await setClass('bio', 'public');
      await sys.k.reclassing;
      // … so undo of Oli's batch now is a conflict: an undo never overwrites someone's later edit
      expect((await sys.k.undo({ ...who(OLI), txId: b.txId })).conflicts.map((c) => c.reason)).toEqual(['changed after it was applied']);

      const b2 = await batch(OLI, { bio: 'Oli’s second bio' });
      await setClass('bio', 'personal');
      expect(await why(update(OLI, { bio: 'x' }))).toBe(notYours('bio'));
      const u = await sys.k.undo({ ...who(OLI), txId: b2.txId });
      expect(u.conflicts).toEqual([]);
      expect((await data()).bio).toBe('Oli’s bio');
    } finally {
      await setClass('bio', 'public');
      await sys.k.reclassing;
    }
  });

  it('an admin’s override takes effect on the right to write at once, both ways', async () => {
    await setClass('phone', 'public');
    try {
      expect(await why(update(OLI, { phone: '+357 700' }))).toBe('ok');
    } finally {
      await setClass('phone', 'personal');
    }
    expect(await why(update(OLI, { phone: '+357 701' }))).toBe(notYours('phone'));
    await setClass('nickname', 'restricted');
    try {
      expect(await why(update(OLI, { nickname: 'D61 renamed' }))).toBe(notYours('nickname'));
      expect(await why(update(HANA, { nickname: 'D61 renamed' }))).toBe('ok');
    } finally {
      await setClass('nickname', 'public');
      await sys.k.reclassing;
    }
    expect((await data()).phone).toBe('+357 700');
  });

  it('the system actor is not checked: a job of the module raises a restricted field no audience names it in', async () => {
    await update(HANA, { bio: 'index-me' });
    const before = (await data()).salary as number;
    const r = await sys.k.runJob('dossier', 'index', { tenantId: DEV.acme });
    expect(r.failed).toEqual([]);
    expect((await data()).salary).toBe(before + 1);
    await update(HANA, { bio: 'plain' });
  });
});

describe('isolation (RLS)', () => {
  it('another space reads no group member and no override of this one', async () => {
    const n = await sys.k.db.tx(DEV.globex, DEV.bob, async (tx) => {
      await as(tx, CORE_ROLE);
      const g = Number((await tx.query(`select count(*)::int as n from core.group_member`)).rows[0].n);
      const o = Number((await tx.query(`select count(*)::int as n from core.field_class_override where tenant_id = $1`, [DEV.acme])).rows[0].n);
      return g + o;
    });
    expect(n).toBe(0);
    expect(Number((await sys.admin.query(`select count(*)::int as n from core.group_member where tenant_id = $1`, [DEV.acme])).rows[0].n)).toBeGreaterThan(0);
    // and a module role reads neither table
    await expect(
      sys.k.db.tx(DEV.acme, DEV.alex, async (tx) => {
        await as(tx, 'mod_dossier');
        await tx.query(`select 1 from core.group_member`);
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it('a card of another space is none of this one’s business (the lens is per space)', async () => {
    const e: ClientEntity | null = await entityById(sys.k, DEV.globex, DEV.bob, cardId);
    expect(e).toBeNull();
  });
});
