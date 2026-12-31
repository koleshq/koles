/**
 * The five tools at work (ADR 0023): filters, tables, cursors and cuts of a read; one command, a preview that writes nothing,
 * a safe retry, an undo of one's own; a batch with new ids, all or nothing; files by links; what a restricted field (D63)
 * gives away through any of them — nothing.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL, FsBlobStore } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { agent, makeToken, objects } from './mcp-kit.ts';
import dossier, { STAFF_GROUP } from './probe/dossier.ts';
import probe from './probe/probe.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let a: ReturnType<typeof agent>;
let token = '';
const ALL = { scopes: ['read', 'write', 'delete', 'admin'] };
const items = async () => (await sys.admin.query(`select count(*)::int as n from mod_probe.item`)).rows[0].n as number;
const run = (command: string, input: unknown, actorId: string = DEV.alex) => sys.k.execute({ tenantId: DEV.acme, actorId, source: 'api', command, input }).then((r) => r.result as any);

const audit = async () => (await sys.admin.query(`select count(*)::int as n from core.audit_log`)).rows[0].n as number;

const same = async (f: (name: string) => Promise<unknown>) => expect(JSON.stringify(await f('salary')).replaceAll('salary', 'F')).toBe(JSON.stringify(await f('nosuch')).replaceAll('nosuch', 'F'));

const personalReads = async () => (await sys.admin.query(`select count(*)::int as n from core.audit_log where command = 'core.field.read' and input->>'channel' = 'ai'`)).rows[0].n as number;

const list = async (where: unknown, more: Record<string, unknown> = {}) => a.query({ op: 'list', type: 'probe.item', where, limit: 100, ...more });

beforeAll(async () => {
  sys = await boot('koles_test_mcp_tools', [probe, dossier], { events: false, transcriber: null, blobs: new FsBlobStore(mkdtempSync('/tmp/koles-mcp-tools-')) });
  web = client(sys.k);
  [alex, maria] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria)];
  token = (await makeToken(web, alex, 'acme', ALL)).token;
  a = agent(web, token);
});
afterAll(async () => {
  await web.close();
  await sys.close();
});

describe('koles_context and koles_discover', () => {
  it('says where, who and what', async () => {
    const c = await a.context();
    expect(c).toMatchObject({ space: { name: 'Acme', slug: 'acme', kind: 'team' }, me: { id: DEV.alex, name: 'Alex', role: 'owner', today: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) }, token: { can: ['read', 'write', 'delete', 'admin'] }, limits: { batchSteps: 25 } });
    expect(c.modules.map((m: { name: string }) => m.name)).toEqual(['probe', 'dossier', 'core']);
    expect(JSON.stringify(c)).not.toContain('@');
  });

  it('lists, searches, and gives the schema with an example that works', async () => {
    const all = await a.all();
    expect(all).toContainEqual(['probe.item.create', 'command', 'write', 'create an item']);
    expect(all.map((r) => r[0])).not.toContain('probe.item.sweep'); // a system command
    expect(all.map((r) => r[0])).not.toContain('probe.zone'); // a query that does not say who may ask
    expect((await a.discover({ q: 'rename item' })).items[0][0]).toBe('probe.item.update');
    expect((await a.discover({ kind: 'query', module: 'probe' })).items).toEqual([['probe.item.count', 'query', 'read', 'count items']]);
    const d = await a.discover({ names: ['probe.item.create', 'nosuch.thing', 'core.undo'] });
    expect(d['probe.item.create']).toMatchObject({ kind: 'command', effect: 'write', input: { type: 'object', required: ['title'] }, example: { title: expect.any(String) } });
    expect(d['nosuch.thing']).toBeNull();
    expect(d['core.undo'].input.required).toEqual(['tx']);
    expect((await a.execute('probe.item.create', d['probe.item.create'].example)).ok).toBe(true);
    expect(await a.discover({ names: ['probe.item'] })).toMatchObject({ 'probe.item': { kind: 'entity', fields: { title: 'string', hits: 'number' } } });
    expect((await a.tool('koles_discover', { nonsense: 1 })).error.code).toBe('bad_input');
  });
});

describe('koles_query', () => {
  const tag = randomUUID().slice(0, 8);
  const ids: string[] = [];
  beforeAll(async () => {
    for (let i = 0; i < 7; i++) {
      const id = (await run('probe.item.create', { title: `${tag} n${i}` })).id as string;
      ids.push(id);
      for (let j = 0; j < i; j++) await run('probe.item.hit', { id });
    }
  });
  const hits = async (where: unknown) => objects(await list({ title: { gte: tag, lt: `${tag}~` }, ...(where as object) })).map((r) => r.hits as number).toSorted((x, y) => x - y);

  it('filters by value, set, range, null and state', async () => {
    expect(await hits({ hits: 3 })).toEqual([3]);
    expect(await hits({ hits: { in: [1, 5, 99] } })).toEqual([1, 5]);
    expect(await hits({ hits: { gt: 2, lte: 4 } })).toEqual([3, 4]);
    expect(await hits({ hits: { gte: '2' } })).toEqual([]); // a string is not a number
    expect(await hits({ hits: { null: true } })).toEqual([]);
    expect(await hits({ hits: { null: false } })).toHaveLength(7);
    expect(await hits({ state: 'open' })).toHaveLength(7);
    expect(await hits({ state: { in: ['closed'] } })).toEqual([]);
    expect(await hits({ hits: { has: 1 } })).toEqual([]);
  });

  it('names and values never become SQL; an unknown field is refused', async () => {
    expect((await list({ "hits') or 1=1 --": 1 })).error).toMatchObject({ code: 'bad_input' });
    expect((await list({ title: "x' or 1=1 --" })).rows).toEqual([]);
    expect((await list({ nosuch: 1 })).error.message).toBe('where: no field "nosuch" to filter by');
    expect((await list({ hits: { like: 'x' } })).error.message).toMatch(/^where: each field takes/);
    expect((await list(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, 1])))).error.message).toMatch(/at most 6/);
  });

  it('pages by a cursor, newest first, without a gap or a repeat', async () => {
    const seen: string[] = [];
    for (let cursor: string | null | undefined; cursor !== null; ) {
      const p = await a.query({ op: 'list', type: 'probe.item', where: { title: { gte: tag, lt: `${tag}~` } }, limit: 3, ...(cursor && { cursor }) });
      expect(p.rows.length).toBeLessThanOrEqual(3);
      seen.push(...objects(p).map((r) => r.id));
      cursor = p.next;
    }
    expect(seen).toEqual(ids.toReversed());
    expect((await a.query({ op: 'list', type: 'probe.item', cursor: 'nonsense' })).error.code).toBe('bad_input');
  });

  it('an answer that would be too long is a shorter page with an exact cursor; one long object is cut and says so', async () => {
    const body = 'long '.repeat(700); // 3 500 characters each
    const on = (await run('probe.item.create', { title: 'talk' })).id as string;
    for (let i = 0; i < 12; i++) await run('core.message.post', { subjectId: on, body: `${i} ${body}` });
    const seen: string[] = [];
    let pages = 0;
    for (let cursor: string | null | undefined; cursor !== null; pages++) {
      const p = await a.query({ op: 'list', type: 'core.message', within: on, fields: ['body'], limit: 12, ...(cursor && { cursor }) });
      expect(JSON.stringify(p).length).toBeLessThanOrEqual(16_000);
      seen.push(...objects(p).map((r) => (r.body as string).split(' ')[0]!));
      cursor = p.next;
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => String(11 - i)));
    expect(pages).toBeGreaterThan(1);
    const short = await a.query({ op: 'list', type: 'core.message', within: on, limit: 12 });
    expect(objects(short)[0]!.body).toHaveLength(201); // 200 and the ellipsis
    expect(short.people).toEqual({ [DEV.alex]: 'Alex' });
    const one = (await run('core.message.post', { subjectId: on, body: '"'.repeat(10_000) })).id as string;
    expect(await a.query({ op: 'get', ids: [one], fields: ['body'] })).toMatchObject({ shortened: true });
  });

  it('get keeps the order asked for, names the missing, takes whole fields and says which are absent', async () => {
    const lost = randomUUID();
    const r = await a.query({ op: 'get', ids: [ids[2], lost, ids[0]], fields: ['hits', 'nosuch'] });
    expect(r).toMatchObject({ cols: ['id', 'type', 'version', 'title', 'hits'], missing: [lost], absent: ['nosuch'] });
    expect(r.rows.map((x: unknown[]) => x[0])).toEqual([ids[2], ids[0]]);
  });

  it('search, a module’s query, the core’s', async () => {
    expect((await a.query({ op: 'search', q: `${tag} n4` })).rows[0].slice(0, 3)).toEqual([ids[4], 'probe.item', `${tag} n4`]);
    expect((await a.query({ op: 'run', name: 'probe.item.count' })).result).toBe(await items());
    const { members } = (await a.query({ op: 'run', name: 'core.members', input: { name: 'mar' } })).result;
    expect(members).toEqual([{ id: DEV.maria, name: 'Maria', role: 'member', timeZone: 'UTC', groups: [] }]);
    expect((await a.query({ op: 'run', name: 'core.members', input: { email: 'x' } })).error.message).toBe('unknown field "email"');
  });

  it('characters that hide text are taken out', async () => {
    const id = (await run('probe.item.create', { title: 'pay\u202e\u200b\u{e0041} me' })).id;
    expect(objects(await a.query({ op: 'get', ids: [id] }))[0]!.title).toBe('pay me');
  });
});

describe('koles_execute', () => {
  it('expectedVersion: checked in one command and in the step of a batch; the answer has the version for the next change', async () => {
    const id = (await run('probe.item.create', { title: 'v1' })).id as string;
    const first = await a.execute('probe.item.update', { id, title: 'v2' }, { expectedVersion: 1 });
    expect(first).toMatchObject({ ok: true, version: 2 });
    expect((await a.execute('probe.item.update', { id, title: 'late' }, { expectedVersion: 1, preview: true })).error.code).toBe('version_conflict');
    const steps = [{ command: 'probe.item.update', input: { id, title: 'late' }, expectedVersion: 1 }];
    expect((await a.tool('koles_batch', { steps })).error).toMatchObject({ code: 'version_conflict', step: 1, version: 2, current: { title: 'v2' } });
    expect(await a.tool('koles_batch', { steps: [{ ...steps[0], expectedVersion: 2 }] })).toMatchObject({ ok: true, versions: { [id]: 3 } });
    // the same `tx` with another version is another request, not a retry
    const tx = randomUUID();
    expect((await a.execute('probe.item.update', { id, title: 'v4' }, { expectedVersion: 3, tx })).ok).toBe(true);
    expect(await a.execute('probe.item.update', { id, title: 'v4' }, { expectedVersion: 3, tx })).toMatchObject({ replayed: true, version: 4 });
    expect((await a.execute('probe.item.update', { id, title: 'v4' }, { expectedVersion: 4, tx })).error.code).toBe('conflict');
  });
  it('writes; wrong input of an available command says what is wrong', async () => {
    const r = await a.execute('probe.item.create', { title: 'made' });
    expect(r).toMatchObject({ ok: true, tx: expect.any(String), undo: expect.any(String), result: { id: expect.any(String) } });
    expect((await a.execute('probe.item.create', { title: 5 })).error).toMatchObject({ code: 'bad_input', fields: [expect.stringMatching(/^title: /)] });
    expect((await a.execute('probe.item.create', { title: 'x', colour: 'red' })).error.message).toBe('unknown field "colour"');
  });

  it('a preview runs the command and keeps nothing', async () => {
    const before = await items();
    const rows = await audit();
    const r = await a.execute('probe.item.create', { title: 'only a thought' }, { preview: true });
    expect(r).toEqual({ ok: true, preview: true, changes: [{ op: 'create', type: 'probe.item', id: expect.any(String), title: 'only a thought' }] });
    expect(await items()).toBe(before);
    expect(await audit()).toBe(rows);
    const id = (await run('probe.item.create', { title: 'stays' })).id;
    expect((await a.execute('probe.item.delete', { id }, { preview: true })).changes).toMatchObject([{ op: 'delete' }]);
    expect((await a.query({ op: 'get', ids: [id] })).rows).toHaveLength(1);
    expect((await a.execute('probe.item.delete', { id: randomUUID() }, { preview: true })).error.code).toBe('not_found');
  });

  it('a retry with the same `tx` runs once; the same `tx` for something else is a conflict', async () => {
    const tx = randomUUID();
    const first = await a.execute('probe.item.create', { title: 'once' }, { tx });
    const before = await items();
    expect(await a.execute('probe.item.create', { title: 'once' }, { tx })).toMatchObject({ replayed: true, result: first.result, tx });
    expect((await a.execute('probe.item.create', { title: 'twice' }, { tx })).error.code).toBe('conflict');
    expect(await items()).toBe(before);
  });

  it('undoes what it did — without the scope `delete`', async () => {
    const w = agent(web, (await makeToken(web, alex, 'acme')).token);
    const r = await w.execute('probe.item.create', { title: 'a mistake' });
    expect((await w.execute('probe.item.delete', { id: r.result.id })).error).toEqual({ code: 'not_found', message: 'no such capability' });
    expect(await w.execute('core.undo', { tx: r.tx })).toMatchObject({ ok: true, undone: [{ id: r.result.id }], conflicts: [] });
    expect((await w.query({ op: 'get', ids: [r.result.id] })).missing).toEqual([r.result.id]);
    expect((await w.execute('core.undo', { tx: r.tx })).error.code).toBe('conflict');
  });
});

describe('koles_batch', () => {
  it('new ids tie steps together; one undo', async () => {
    const r = await a.batch([
      ['probe.item.create', { id: '$new:one', title: 'first' }],
      ['probe.item.create', { id: '$new:two', title: 'second' }],
      ['core.relation.link', { type: 'core.related', fromId: '$new:one', toId: '$new:two' }],
    ]);
    expect(r).toMatchObject({ ok: true, new: { one: expect.any(String), two: expect.any(String) } });
    expect(r.results).toHaveLength(3);
    const got = await a.query({ op: 'get', ids: [r.new.one, r.new.two] });
    expect(got.relations).toEqual([['core.related', r.new.one, r.new.two]]);
    await a.execute('core.undo', { tx: r.tx });
    expect((await a.query({ op: 'get', ids: [r.new.one, r.new.two] })).missing).toHaveLength(2);
  });

  it('a retried batch gives the same ids', async () => {
    const tx = randomUUID();
    const steps: Array<[string, unknown]> = [['probe.item.create', { id: '$new:x', title: 'again' }]];
    const first = await a.batch(steps, { tx });
    expect(await a.batch(steps, { tx })).toMatchObject({ replayed: true, new: first.new });
  });

  it('all or nothing, and every step is looked at before the first runs', async () => {
    const before = await items();
    expect((await a.batch([['probe.item.create', { title: 'ok' }], ['probe.item.update', { id: randomUUID(), title: 'x' }]])).error).toEqual({ code: 'not_found', message: 'object not found', step: 2 });
    expect((await a.batch([['probe.item.create', { title: 'ok' }], ['nosuch.x', {}]])).error).toEqual({ code: 'not_found', message: 'no such capability', step: 2 });
    expect((await a.batch([['probe.item.create', { title: 'ok' }], ['core.undo', { tx: randomUUID() }]])).error).toMatchObject({ code: 'bad_input', step: 2 });
    expect((await a.batch(Array.from({ length: 26 }, () => ['probe.item.create', { title: 'x' }]))).error.code).toBe('bad_input');
    expect(await items()).toBe(before);
  });
});

describe('files', () => {
  it('up and down by links, never through the token’s holder’s cookies; the upload works once', async () => {
    const parent = (await run('probe.item.create', { title: 'with a file' })).id as string;
    const up = await a.execute('core.file.upload', { parent, name: 'a.bin', size: 5, mime: 'application/octet-stream' });
    expect(up).toMatchObject({ ok: true, method: 'PUT' });
    expect(up.url).toMatch(/\/v1\/files\/ticket\//);
    const path = new URL(up.url).pathname;
    const put = (body: string) => web.http.app.request(path, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length) }, body });
    expect((await put('123456')).status).toBe(400);
    const made = await put('hello');
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    expect(((await (await put('other')).json()) as { id: string }).id).toBe(id);
    const down = (await a.query({ op: 'run', name: 'core.file.download', input: { id } })).url ?? (await a.query({ op: 'run', name: 'core.file.download', input: { id } })).url;
    const got = await web.http.app.request(new URL(down).pathname);
    expect([got.status, await got.text(), got.headers.get('content-disposition')?.split(';')[0]]).toEqual([200, 'hello', 'attachment']);
    // a link of one kind is not the other, a changed one is nothing
    expect((await web.http.app.request(path)).status).toBe(404);
    expect((await web.http.app.request(`${new URL(down).pathname}x`)).status).toBe(404);
    expect((await web.http.app.request('/v1/files/ticket/bm9uc2Vuc2U.AAAA')).status).toBe(404);
  });

  it('a short text comes at once; a link dies with its token', async () => {
    const parent = (await run('probe.item.create', { title: 'notes' })).id as string;
    const t = await makeToken(web, alex, 'acme');
    const b = agent(web, t.token);
    const put = async (name: string, mime: string, body: string) => {
      const u = await b.execute('core.file.upload', { parent, name, size: body.length, mime });
      return ((await (await web.http.app.request(new URL(u.url).pathname, { method: 'PUT', body })).json()) as { id: string }).id;
    };
    const text = await put('n.md', 'text/markdown', '# notes');
    expect(await b.query({ op: 'run', name: 'core.file.download', input: { id: text } })).toMatchObject({ name: 'n.md', text: '# notes' });
    const bin = await put('n.bin', 'application/octet-stream', 'bytes');
    const { url } = await b.query({ op: 'run', name: 'core.file.download', input: { id: bin } });
    await web.json(alex, 'DELETE', `/v1/tokens/${t.id}`, undefined, 'acme');
    expect((await web.http.app.request(new URL(url).pathname)).status).toBe(404);
  });
});

describe('restricted fields (D63)', () => {
  const SALARY = 777_123;
  let card = '';
  let staff: ReturnType<typeof agent>;
  beforeAll(async () => {
    await run('core.group.add', { group: STAFF_GROUP, accountId: DEV.alex });
    card = (await run('dossier.card.create', { subjectId: DEV.maria, nickname: 'Mimi', bio: 'about Mimi', phone: '+1 555 0100', salary: SALARY })).id;
    staff = agent(web, (await makeToken(web, alex, 'acme', ALL)).token); // Alex is in the class audience: reads it in the app
  });

  it('no name, no value, through any tool, for the one who may read it in the app too', async () => {
    await staff.all();
    const d = await staff.discover({ names: ['dossier.card.create', 'dossier.card.update', 'dossier.card', 'dossier.cards'] });
    expect(Object.keys(d['dossier.card.create'].input.properties)).not.toContain('salary');
    expect(d['dossier.card'].fields).toMatchObject({ phone: 'string', nickname: 'string' });
    await staff.query({ op: 'get', ids: [card] });
    await staff.query({ op: 'list', type: 'dossier.card' });
    await staff.query({ op: 'search', q: String(SALARY) });
    const run1 = await staff.query({ op: 'run', name: 'dossier.cards' });
    expect(run1.result.items[0]).toMatchObject({ nickname: 'Mimi', phone: '+1 555 0100' });
    await staff.execute('dossier.card.peek', { id: card });
    await staff.execute('dossier.card.update', { id: card, bio: 'changed' });
    await staff.execute('dossier.card.update', { id: card, bio: 'thought' }, { preview: true });
    expect(staff.raw.join('\n')).not.toMatch(/salary|777123/i);
  });

  it('a change from an older version is refused with the values now — but for a field that is not public, which is not even named', async () => {
    const [{ version }] = objects(await staff.query({ op: 'get', ids: [card], fields: ['nickname'] })) as [{ version: number }];
    await run('dossier.card.update', { id: card, nickname: 'Mi', phone: '+1 555 0100 ext. 7' });
    const nick = (await staff.execute('dossier.card.update', { id: card, nickname: 'Mia' }, { expectedVersion: version })).error;
    expect(nick).toEqual({ code: 'version_conflict', message: `someone changed title, nickname since version ${version}: put your change into the current value and send expectedVersion ${version + 1}`, version: version + 1, current: { title: 'Mi', nickname: 'Mi' } });
    const phone = (await staff.execute('dossier.card.update', { id: card, phone: '1' }, { expectedVersion: version })).error;
    expect(phone).toEqual({ code: 'version_conflict', message: `someone changed it since version ${version}: read it again and send expectedVersion ${version + 1}`, version: version + 1 });
    expect(await staff.execute('dossier.card.update', { id: card, nickname: 'Mimi', phone: '+1 555 0100' }, { expectedVersion: version + 1 })).toMatchObject({ ok: true, version: version + 2 });
  });

  it('asking about it by name is asking about a field that does not exist', async () => {
    await same((n) => staff.query({ op: 'list', type: 'dossier.card', where: { [n]: { gt: 1 } } }));
    await same((n) => staff.query({ op: 'get', ids: [card], fields: [n] }));
    await same((n) => staff.execute('dossier.card.update', { id: card, [n]: 1 }));
    await same((n) => staff.execute('dossier.card.create', { subjectId: DEV.maria, nickname: 'x', [n]: 1 }));
    // it cannot be called without the closed field: it is not there
    expect((await staff.execute('dossier.card.pay', { id: card, salary: 1 })).error).toEqual({ code: 'not_found', message: 'no such capability' });
    expect((await sys.admin.query(`select salary from mod_dossier.card where id = $1`, [card])).rows[0].salary).toBe(SALARY);
  });

  it('and with no object to look at, neither tells it is there', async () => {
    await run('core.group.remove', { group: STAFF_GROUP, accountId: DEV.alex });
    const none = await makeToken(web, maria, 'acme');
    await sys.admin.query(`update core.entity set audience = array[$1::uuid] where id = $2`, [DEV.alex, card]);
    const m = agent(web, none.token);
    const q = (n: string) => m.query({ op: 'list', type: 'dossier.card', where: { [n]: 1 } });
    expect(await q('salary')).toEqual(await q('nosuch'));
    await sys.admin.query(`update core.entity set audience = null where id = $1`, [card]);
    await run('core.group.add', { group: STAFF_GROUP, accountId: DEV.alex });
  });

  it('a field the space closes is closed at once; the class is not a token’s to change', async () => {
    expect((await staff.query({ op: 'get', ids: [card], fields: ['bio'] })).cols).toContain('bio');
    await run('core.field.setClass', { type: 'dossier.card', field: 'bio', class: 'restricted' });
    expect((await staff.query({ op: 'get', ids: [card], fields: ['bio'] })).absent).toEqual(['bio']);
    expect(Object.keys((await staff.discover({ names: ['dossier.card.update'] }))['dossier.card.update'].input.properties)).not.toContain('bio');
    expect((await staff.execute('core.field.setClass', { type: 'dossier.card', field: 'bio', class: 'public' })).error.message).toBe('no such capability');
    await run('core.field.setClass', { type: 'dossier.card', field: 'bio', class: 'public' });
  });

  it('a personal field goes to its audience, and the read is journalled; an outsider gets no key', async () => {
    const fresh = agent(web, (await makeToken(web, alex, 'acme')).token);
    const n = await personalReads();
    expect(objects(await fresh.query({ op: 'get', ids: [card] }))[0]!.phone).toBe('+1 555 0100');
    expect(await personalReads()).toBe(n + 1);
    await fresh.query({ op: 'get', ids: [card], fields: ['nickname'] }); // not in the answer — not read
    expect(await personalReads()).toBe(n + 1);
    const other = (await run('dossier.card.create', { subjectId: DEV.alex, nickname: 'Al', phone: '+1 555 0199' })).id;
    const outsider = agent(web, (await makeToken(web, maria, 'acme')).token);
    expect(await outsider.query({ op: 'get', ids: [other], fields: ['phone'] })).toMatchObject({ absent: ['phone'] });
    expect(outsider.raw.join()).not.toContain('0199');
  });
});
