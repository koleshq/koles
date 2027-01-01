/**
 * The public demo (KOLES_DEMO=1, ADR 0029): one click gives a workspace of one's own; visitors do not meet; every way out of the
 * server and up in rights is shut; uploads and commands have an end; a reset leaves nothing; a database that is not a demo's is
 * never wiped.
 */
import fs from 'node:fs';
import type { Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Budget, createAuth, createHttp, Demo, DEMO_COMMANDS, DEMO_LIMITS, demoPlace, FsBlobStore, Kernel, nextReset, networkOf, NoMailer, refuseDemoData, refuseRealData, RealtimeHub, requestReset, seedColleagues, seedWorkspace, SPACE_HEADER, SYSTEM_ACTOR_ID, type DemoMode } from '../src/index.ts';
import { pictureOf } from '../src/demo/policy.ts';
import { boot, Jar, profileModules, until } from './harness.ts';

const DB = 'koles_test_demo';
const MODE: DemoMode = { resetHours: 6, spaces: 8, trafficMb: 1000 };
const HOUR = 3_600_000;
const files = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-'));

let sys: Awaited<ReturnType<typeof boot>>;
let k: Kernel;
let demo: Demo;
let auth: ReturnType<typeof createAuth>;
let http: ReturnType<typeof createHttp>;
/** The clock of the demo, moved by hand. */
let time = Date.parse('2026-12-31T13:00:00Z');
let ip = 0;

beforeAll(async () => {
  const modules = await profileModules();
  sys = await boot(DB, modules, { seed: false });
  const budget = new Budget(() => time);
  k = new Kernel({ db: sys.db, modules, mailer: new NoMailer(), publicUrl: 'https://demo.example.com', blobs: new FsBlobStore(files), files: { maxBytes: DEMO_LIMITS.fileBytes }, transcriber: null, guard: budget.guard, meter: budget.meter });
  demo = new Demo(k, sys.cfg.adminUrl, MODE, budget, { now: () => time, spare: 1 });
  await demo.start({ tick: false });
  auth = createAuth({ kernel: k, mailer: k.mailer, publicUrl: k.publicUrl, secret: 's'.repeat(32), mail: false, registration: { mode: 'invite_only', adminEmail: null } });
  http = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: demo, trustProxy: true });
});
afterAll(async () => {
  await demo?.stop();
  await auth?.close();
  await sys?.close();
  fs.rmSync(files, { recursive: true, force: true });
});

interface Visitor {
  jar: Jar;
  space: string;
}
async function call(v: Partial<Visitor> | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body instanceof Uint8Array;
  const res = await http.app.request(url, {
    method,
    headers: { origin: k.publicUrl, 'content-type': 'application/json', 'x-koles-source': 'ui', 'x-forwarded-for': `198.51.100.${ip}`, ...(v?.jar?.header && { cookie: v.jar.header }), ...(v?.space && { [SPACE_HEADER]: v.space }), ...headers },
    body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
  });
  v?.jar?.take(res);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text.startsWith('{') ? JSON.parse(text) : text };
}
/** A new browser at an address of its own. */
async function enter(jar = new Jar()): Promise<Visitor> {
  ip++;
  const r = await call({ jar }, 'POST', '/v1/demo/enter');
  expect([200, 201]).toContain(r.status);
  return { jar, space: r.body.space };
}
const command = (v: Visitor, name: string, input: unknown) => call(v, 'POST', `/v1/commands/${name}`, { input });
/** Something of the workspace a file or a message can hang on. */
const anObject = async (v: Visitor) => ((await call(v, 'GET', '/v1/sync/bootstrap')).body.entities as Array<{ id: string; type: string }>).find((e) => e.type === 'tasks.task' || e.type === 'messenger.channel')!.id;

const objects = async (v: Visitor, type: string) => ((await call(v, 'GET', '/v1/sync/bootstrap')).body.entities as Array<{ id: string; type: string }>).filter((e) => e.type === type).map((e) => e.id);
const idOf = async (v: Visitor) => (await sys.admin.query(`select id from core.tenant where slug = $1`, [v.space])).rows[0].id as string;
/** A body whose sender has stopped. */
const never = () => new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 });

const text = (s: string) => new TextEncoder().encode(s);
const rows = async (name: string) => (await sys.admin.query(`select id, title from core.entity where tenant_id = $1 and type in ('tasks.task', 'core.message') order by id`, [demoPlace(name).tenantId])).rows;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const upload = (v: Visitor, parent: string, bytes: Uint8Array, mime = 'image/png') => call(v, 'POST', `/v1/files?parent=${parent}&name=a.png`, bytes, { 'content-type': mime });

describe('entering', () => {
  it('one click: a session and a workspace with people, work and a mention; the same one the next time', async () => {
    expect((await call(null, 'GET', '/v1/auth-config')).body).toMatchObject({ emailCode: false, google: false, registration: 'invite_only', demoMode: { resetHours: 6, nextResetAt: '2026-12-31T18:00:00.000Z' } });
    const v = await enter();
    const me = (await call(v, 'GET', '/v1/me')).body;
    expect(me).toMatchObject({ role: 'member', account: { name: 'Guest' }, tenant: { name: 'Acorn Bikes', slug: v.space }, demo: { resetHours: 6 } });
    expect(me.members).toHaveLength(6);
    expect(me.spaces).toHaveLength(1);
    const { entities } = (await call(v, 'GET', '/v1/sync/bootstrap')).body as { entities: Array<{ type: string; title: string; data: Record<string, unknown> }> };
    if (k.moduleNames.includes('tasks')) {
      const tasks = entities.filter((e) => e.type === 'tasks.task');
      expect(new Set(tasks.map((t) => t.data.category))).toEqual(new Set(['todo', 'doing', 'done']));
      expect(tasks.filter((t) => t.data.startOn && t.data.dueOn).length).toBeGreaterThan(8);
      expect(tasks.filter((t) => t.data.assigneeId === me.account.id).length).toBeGreaterThan(1);
      expect(entities.find((e) => e.type === 'tasks.view')).toMatchObject({ title: 'Timeline', data: { layout: 'gantt' } });
    }
    if (k.moduleNames.includes('messenger')) {
      expect(entities.filter((e) => e.type === 'messenger.channel')).toHaveLength(6);
      expect(entities.filter((e) => e.type === 'core.inbox_item')).toHaveLength(1);
    }
    expect((await call(v, 'POST', '/v1/demo/enter')).body).toEqual({ space: v.space });
  });

  it('two visitors never meet: not the space, not an object, not a file', async () => {
    const [a, b] = [await enter(), await enter()];
    expect(a.space).not.toBe(b.space);
    expect((await call({ jar: b.jar, space: a.space }, 'GET', '/v1/me')).body.error.code).toBe('not_a_member');
    const parent = await anObject(a);
    const file = (await upload(a, parent, PNG)).body.id as string;
    expect((await call(a, 'GET', `/v1/files/${file}`)).status).toBe(200);
    expect((await call(b, 'GET', `/v1/files/${file}`)).status).toBe(404);
    expect((await call(b, 'GET', `/v1/entities/${parent}`)).status).toBe(404);
    expect((await upload(b, parent, PNG)).status).toBe(404);
  });

  it('the same content for the same workspace, whenever it is made', async () => {
    await seedColleagues(k);
    await seedWorkspace(k, demoPlace('same'), new Date('2026-12-31T00:10:00Z'));
    const first = await rows('same');
    expect(first.length).toBeGreaterThan(20);
    await demo.reset();
    await seedWorkspace(k, demoPlace('same'), new Date('2027-03-01T23:50:00Z'));
    expect(await rows('same')).toEqual(first);
    await demo.reset();
  });

  it('an address gets so many workspaces an hour; another site cannot ask for one', async () => {
    ip = 200;
    expect((await call(null, 'POST', '/v1/demo/enter', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    // counted before anything is made
    for (let i = 0; i < DEMO_LIMITS.entriesPerHour; i++) demo.entries.take('198.51.100.200');
    const r = await call(null, 'POST', '/v1/demo/enter');
    expect([r.status, r.body.error.code, Number(r.headers.get('retry-after')) > 0]).toEqual([429, 'rate_limited', true]);
    ip = 0;
  });

  it('behind Render an address is the visitor’s: not what they write themselves, not the proxy they share', async () => {
    const was = http;
    http = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: demo, clientIpHeader: 'cf-connecting-ip' });
    try {
      // what its edge passes on: the client's own word, the client, a server of Cloudflare's, a private address of Render's
      const from = (client: string, said: string) => call(null, 'POST', '/v1/demo/enter', undefined, { 'cf-connecting-ip': client, 'x-forwarded-for': `${said}, ${client}, 192.0.2.250, 10.0.0.9` });
      for (let i = 0; i < DEMO_LIMITS.entriesPerHour; i++) demo.entries.take('192.0.2.1');
      expect((await from('192.0.2.1', '192.0.2.77')).status).toBe(429);
      expect((await from('192.0.2.2', '192.0.2.1')).status).toBe(201);
    } finally {
      http = was;
    }
  });

  it('when all workspaces are given out it says when to come back', async () => {
    await demo.reset();
    const all = await Promise.all(Array.from({ length: MODE.spaces }, () => demo.claim()));
    expect(new Set(all.map((p) => p.slug)).size).toBe(MODE.spaces);
    await expect(demo.claim()).rejects.toMatchObject({ code: 'unavailable', details: { retryAfter: expect.any(Number) } });
    await demo.reset();
  });
});

describe('what a visitor cannot do', () => {
  it('no core command outside the list, alone, in a batch or as an account', async () => {
    const v = await enter();
    const closed = k.coreCommands().map(([name]) => name).filter((name) => !DEMO_COMMANDS.has(name));
    // the ones that would send a letter, call an address, make a token, a space or an administrator
    for (const name of ['core.invite.create', 'core.webhook.create', 'core.hook.create', 'core.token.create', 'core.space.create', 'core.member.setRole', 'core.domain.add', 'core.import.people', 'core.space.leave']) expect(closed).toContain(name);
    for (const name of closed) {
      expect([name, (await command(v, name, {})).status]).toEqual([name, expect.toSatisfy((s: number) => s === 403 || s === 404)]);
      expect([name, (await call(v, 'POST', '/v1/batch', { steps: [{ command: name, input: {} }] })).status]).toEqual([name, expect.toSatisfy((s: number) => s === 403 || s === 404)]);
      expect(() => demo.budget.guard({ tenantId: 't', actorId: 'a', source: 'ui', command: name, input: {} })).toThrow(/switched off in the demo/);
    }
    time += 61_000;
    for (const [method, url, body] of [['POST', '/v1/spaces', { name: 'Mine' }], ['POST', '/v1/tokens', { name: 'x', scopes: ['read'], days: 7 }], ['PUT', '/v1/modules/tasks', { enabled: false }], ['PUT', '/v1/space/api-policy', { enabled: true }]] as const) expect([url, (await call(v, method, url, body)).status]).toEqual([url, 403]);
    expect((await sys.admin.query(`select count(*)::int as n from core.api_token`)).rows[0].n).toBe(0);
  });

  it('no mail, no webhooks, no MCP, no push, no sign-in: the addresses do not exist', async () => {
    const v = await enter();
    for (const [method, url] of [
      ['POST', '/api/auth/email-otp/send-verification-otp'],
      ['POST', '/api/auth/sign-in/email-otp'],
      ['POST', '/api/auth/sign-in/social'],
      ['POST', '/api/auth/update-user'],
      ['GET', '/api/auth/get-session'],
      ['POST', '/v1/demo/sign-in'],
      ['POST', '/v1/auth/bootstrap'],
      ['GET', '/v1/webhooks'],
      ['POST', '/v1/webhooks'],
      ['POST', '/v1/incoming-webhooks'],
      ['POST', '/v1/hooks/abc'],
      ['POST', '/v1/push/subscribe'],
      ['GET', '/v1/dev/mail'],
      ['POST', '/mcp'],
      ['POST', '/oauth/register'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/internal/manifest'],
    ] as const) expect([url, (await call(v, method, url, method === 'POST' ? {} : undefined)).status]).toEqual([url, 404]);
    await expect(k.mailer.send({ to: 'a@example.com', subject: '', text: '' })).rejects.toThrow(/no mail server/);
    expect(k.webhooks).toBeNull();
    expect((await call(v, 'POST', '/v1/ai/ask', { question: 'hi' })).body.error.code).toBe('ai_disabled');
  });

  it('signing out works, and the way back is another workspace', async () => {
    const v = await enter();
    const { account } = (await call(v, 'GET', '/v1/me')).body;
    expect((await call(v, 'POST', '/v1/accounts/sign-out', { accountId: account.id })).status).toBe(200);
    expect((await call(v, 'GET', '/v1/me')).status).toBe(401);
    expect((await enter(v.jar)).space).not.toBe(v.space);
  });
});

describe('limits', () => {
  it('a file is a small picture, whatever it is called, and there are ten', async () => {
    const v = await enter();
    const parent = await anObject(v);
    for (const [bytes, mime] of [[text('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), 'image/svg+xml'], [text('<script>alert(1)</script>'), 'image/png'], [text('%PDF-1.7'), 'application/pdf'], [new Uint8Array(), 'image/png']] as const) {
      const r = await upload(v, parent, bytes, mime);
      expect([mime, r.status, r.body.error.message]).toEqual([mime, 400, expect.stringContaining('only pictures')]);
    }
    const big = new Uint8Array(DEMO_LIMITS.fileBytes + 1);
    big.set(PNG);
    expect((await upload(v, parent, big)).body.error).toMatchObject({ code: 'file_too_large', details: { maxBytes: DEMO_LIMITS.fileBytes } });
    // called a page, it is served as the picture it is
    const first = await upload(v, parent, PNG, 'text/html');
    expect(first.status).toBe(201);
    expect((await call(v, 'GET', `/v1/files/${first.body.id}`)).headers.get('content-type')).toBe('image/png');
    for (let i = 1; i < DEMO_LIMITS.files; i++) expect((await upload(v, parent, PNG)).status).toBe(201);
    await command(v, 'core.file.delete', { id: first.body.id });
    expect((await upload(v, parent, PNG)).body.error.code).toBe('quota_exceeded');
  });

  it('commands per minute and per workspace, the size of a body, requests per minute', async () => {
    const v = await enter();
    const parent = await anObject(v);
    const post = (body: string) => command(v, 'core.message.post', { subjectId: parent, body });
    if (k.moduleNames.includes('tasks')) expect((await post('hello')).status).toBe(200);
    expect((await post('x'.repeat(DEMO_LIMITS.bodyBytes))).status).toBe(413);

    const who = { tenantId: 'space-1', actorId: 'visitor-1', source: 'ui' as const, command: 'tasks.task.create' };
    const guard = (input: unknown) => demo.budget.guard({ ...who, input });
    for (let i = 0; i < DEMO_LIMITS.commandsPerMinute; i++) guard({});
    expect(() => guard({})).toThrow(/Too many requests/);
    time += 61_000;
    guard({});
    expect(() => guard({ title: 'x'.repeat(DEMO_LIMITS.inputBytes) })).toThrow(/workspace is full/);
    // in bytes, not in characters: each of these takes three
    expect(() => guard({ title: '字'.repeat(DEMO_LIMITS.inputBytes / 2) })).toThrow(/workspace is full/);
    const seen: number[] = [];
    const counting = new Kernel({ db: sys.db, modules: [], mailer: new NoMailer(), publicUrl: k.publicUrl, transcriber: null, meter: (w) => void seen.push(w.bytes) });
    counting.metered({ tenantId: 'space-1', source: 'ui' }, [{ title: '字字', data: { a: '字' } }]);
    expect(seen).toEqual([6 + '{"a":""}'.length + 3]);
    for (let i = 0; i < DEMO_LIMITS.requestsPerMinute; i++) demo.budget.request('visitor-2');
    expect(() => demo.budget.request('visitor-2')).toThrow(/Too many requests/);
    // what the server does itself is never refused
    await expect(k.execute({ tenantId: demoPlace('none').tenantId, actorId: SYSTEM_ACTOR_ID, source: 'system', command: 'core.invite.create', input: {} })).rejects.not.toThrow(/switched off/);
  });
});

describe('what a short request may set off', () => {
  // the workspaces of the earlier tests make room for these
  beforeAll(() => demo.reset());

  it('a workspace has room for so many records: a command, a batch or an undo over it leaves nothing', async () => {
    const v = await enter();
    const tasks = k.moduleNames.includes('tasks');
    const [fromId, toId] = (await objects(v, tasks ? 'tasks.task' : 'messenger.channel')) as [string, string];
    const done = await call(v, 'POST', '/v1/batch', { steps: [{ command: 'core.relation.link', input: { type: 'core.related', fromId, toId } }] });
    expect([done.status, done.body.error]).toEqual([200, undefined]);
    const copied = tasks && (await call(v, 'POST', '/v1/batch', { steps: [{ command: 'tasks.task.duplicate', input: { id: fromId } }] }));
    const tenantId = await idOf(v);
    // its own content is counted already
    expect(() => demo.budget.meter({ tenantId, own: false, rows: DEMO_LIMITS.records, bytes: 0 })).toThrow(/workspace is full/);
    demo.budget.meter({ tenantId, own: true, rows: DEMO_LIMITS.records, bytes: 0 });
    const before = (await objects(v, 'tasks.task')).length;
    const full = { status: 413, body: { error: { code: 'quota_exceeded' } } };
    // an undo reports a link it could not take back, and gives up on an object
    expect((await call(v, 'POST', '/v1/undo', { txId: done.body.txId })).body).toMatchObject({ undone: [], conflicts: [{ reason: expect.stringContaining('workspace is full') }] });
    if (copied) {
      expect(await call(v, 'POST', '/v1/undo', { txId: copied.body.txId })).toMatchObject(full);
      expect(await command(v, 'tasks.task.duplicate', { id: fromId })).toMatchObject(full);
    }
    expect(await objects(v, 'tasks.task')).toHaveLength(before);
    // the neighbour has all of theirs
    const w = await enter();
    if (tasks) expect((await command(w, 'tasks.task.duplicate', { id: (await objects(w, 'tasks.task'))[0] })).status).toBe(200);
    demo.budget.meter({ tenantId: 'space-2', own: false, rows: 1, bytes: DEMO_LIMITS.recordBytes });
    expect(() => demo.budget.meter({ tenantId: 'space-2', own: false, rows: 1, bytes: 1 })).toThrow(/workspace is full/);
  });

  it('an undo is a command like the others', async () => {
    const v = await enter();
    const me = (await call(v, 'GET', '/v1/me')).body.account.id as string;
    const undo = () => call(v, 'POST', '/v1/undo', { txId: demoPlace('no such').tenantId });
    expect((await undo()).status).toBe(404);
    for (let i = 1; i < DEMO_LIMITS.commandsPerMinute; i++) demo.budget.guard({ tenantId: 'space-3', actorId: me, source: 'ui', command: 'core.message.post', input: {} });
    expect((await undo()).body.error.code).toBe('rate_limited');
    time += 61_000;
    expect((await undo()).status).toBe(404);
  });

  it('a few requests of one visitor at a time, the others wait their turn; two patterns of one address are one turn', async () => {
    let now = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
    };
    await Promise.all(Array.from({ length: 12 }, () => demo.budget.turn({ accountId: 'visitor-3', ip: null }, work)));
    expect(most).toBe(DEMO_LIMITS.atOnce);
    const v = await enter();
    for (const url of ['/v1/tokens', '/v1/files/usage']) {
      const all = await Promise.all(Array.from({ length: 12 }, () => call(v, 'GET', url)));
      expect(new Set(all.map((r) => r.status)).size).toBe(1);
    }
  });

  it('the requests that find out for themselves who asks wait their turn too; a queue has an end', async () => {
    const v = await enter();
    const { account } = (await call(v, 'GET', '/v1/me')).body;
    const file = (await upload(v, await anObject(v), PNG)).body.id as string;
    const who = { accountId: account.id as string, ip: null };
    const waiting: Array<() => void> = [];
    const hold = () => demo.budget.turn(who, () => new Promise<void>((r) => void waiting.push(r)));
    const held = Array.from({ length: DEMO_LIMITS.atOnce }, hold);
    await until(async () => waiting.length === DEMO_LIMITS.atOnce);
    let answered = 0;
    const asked = ['/v1/me', '/v1/accounts', `/v1/files/${file}`].map((url) => call(v, 'GET', url).then((r) => (answered++, r.status)));
    await new Promise((r) => setTimeout(r, 300));
    expect(answered).toBe(0);
    waiting.splice(0).forEach((go) => go());
    await Promise.all(held);
    expect(await Promise.all(asked)).toEqual([200, 200, 200]);

    const other = { accountId: 'visitor-4', ip: null };
    const queue = Array.from({ length: DEMO_LIMITS.atOnce + DEMO_LIMITS.waiting }, () => demo.budget.turn(other, () => new Promise<void>((r) => void waiting.push(r))));
    await expect(demo.budget.turn(other, async () => {})).rejects.toMatchObject({ code: 'rate_limited' });
    for (let done = 0; done < queue.length; ) {
      await until(async () => waiting.length > 0);
      done += waiting.length;
      waiting.splice(0).forEach((go) => go());
    }
    await Promise.all(queue);
    await demo.budget.turn(other, async () => {});
  });

  it('an address has a limit of requests, signed in or not; an IPv6 network is one address', async () => {
    ip = 210;
    for (let i = 0; i < DEMO_LIMITS.addressPerMinute; i++) demo.budget.address('198.51.100.210');
    expect((await call(null, 'GET', '/v1/me')).status).toBe(429);
    expect((await call(null, 'GET', '/v1/health')).status).toBe(200);
    ip = 0;
    expect((await call(null, 'GET', '/v1/me')).status).toBe(401);
    for (const a of ['2001:db8:1:2::1', '2001:db8:1:2:ffff::', '2001:DB8:1:2:0:0:0:3%eth0', '2001:0db8:0001:0002::192.0.2.1']) expect([a, networkOf(a)]).toEqual([a, '2001:db8:1:2::/64']);
    expect(networkOf('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect([networkOf('::1'), networkOf('::ffff:192.0.2.1'), networkOf('192.0.2.1'), networkOf(null)]).toEqual(['0:0:0:0::/64', '192.0.2.1', '192.0.2.1', 'unknown']);
  });

  it('an upload is refused before it is read, has its time, and a failed one costs no place', async () => {
    const v = await enter();
    const parent = await anObject(v);
    await expect(pictureOf(never(), DEMO_LIMITS.fileBytes + 1)).rejects.toMatchObject({ code: 'file_too_large' });
    await expect(pictureOf(never(), null, 20)).rejects.toThrow(/too long/);
    // nothing that failed is counted among the ten
    for (let i = 0; i < DEMO_LIMITS.files + 1; i++) expect((await upload(v, parent, text('no picture'))).status).toBe(400);
    expect((await upload(v, demoPlace('no such').tenantId, PNG)).status).toBe(404);
    for (let i = 0; i < DEMO_LIMITS.files; i++) expect((await upload(v, parent, PNG)).status).toBe(201);
    expect((await upload(v, parent, PNG)).body.error.code).toBe('quota_exceeded');

    const waiting: Array<() => void> = [];
    const slow = (n: number, from = n) => demo.budget.upload({ tenantId: `space-${n}`, accountId: `visitor-${n}`, ip: `192.0.2.${from}` }, () => new Promise<void>((r) => void waiting.push(r)));
    const held = [slow(10), slow(10)];
    await expect(slow(10)).rejects.toMatchObject({ code: 'unavailable' });
    // the workspaces of one address do not take the places of everybody
    held.push(slow(11, 10));
    await expect(slow(12, 10)).rejects.toMatchObject({ code: 'unavailable' });
    for (let n = 13; held.length < DEMO_LIMITS.allUploadsAtOnce; n++) held.push(slow(n));
    await expect(slow(30)).rejects.toMatchObject({ code: 'unavailable' });
    waiting.forEach((go) => go());
    await Promise.all(held);
    const again = slow(12, 10);
    waiting.at(-1)!();
    await again;
    for (let i = 3; i < DEMO_LIMITS.uploadsPerTenMinutes; i++) await demo.budget.upload({ tenantId: 'space-x', accountId: 'visitor-10', ip: null }, () => Promise.reject(new Error('no'))).catch(() => {});
    await expect(slow(10)).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('the messages of a socket are requests too', async () => {
    const v = await enter();
    const hub = new RealtimeHub(k, sys.cfg.appUrl);
    await hub.start();
    const server = createHttp(k, hub, { auth, ai: null, mcp: null, oauth: null, demoMode: demo }).listen(0, '127.0.0.1') as Server;
    try {
      await until(async () => !!server.address());
      const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/ws?space=${v.space}`, { headers: { cookie: v.jar.header, origin: k.publicUrl } } as unknown as string[]);
      const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
      const pong = new Promise<string>((r) => ws.addEventListener('message', (e) => r(String(e.data)), { once: true }));
      await new Promise((r) => ws.addEventListener('open', r));
      ws.send('{"type":"ping"}');
      expect(JSON.parse(await pong)).toEqual({ type: 'pong' });
      for (let i = 0; i < DEMO_LIMITS.requestsPerMinute; i++) ws.send('{"type":"ping"}');
      expect(await closed).toBe(1008);
    } finally {
      server.closeAllConnections();
      server.close();
      await hub.stop();
      time += 61_000;
    }
  });
});

/** A real server: what is asked here is about connections. */
async function served<T>(over: Demo, fn: (port: number, server: Server) => Promise<T>): Promise<T> {
  const hub = new RealtimeHub(k, sys.cfg.appUrl);
  await hub.start();
  const server = createHttp(k, hub, { auth, ai: null, mcp: null, oauth: null, demoMode: over, trustProxy: true }).listen(0, '127.0.0.1') as Server;
  try {
    await until(async () => !!server.address());
    return await fn((server.address() as AddressInfo).port, server);
  } finally {
    server.closeAllConnections();
    server.close();
    await hub.stop();
  }
}
/** Sends this and says what the first line of the answer is, or null when there is none in time. */
const raw = (port: number, head: string[], body = '') =>
  new Promise<string | null>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`${head.join('\r\n')}\r\n\r\n${body}`));
    const end = (v: string | null) => {
      clearTimeout(timer);
      s.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => end(null), 3000);
    s.on('error', () => end(null));
    s.once('data', (d) => end(d.toString().split('\r\n')[0]!));
  });
/** The same demo with so many bytes a day. */
async function limited(bytes: number, fn: (d: Demo) => Promise<void>, webDist?: string): Promise<void> {
  const d = new Demo(k, sys.cfg.adminUrl, MODE, new Budget(() => time, bytes), { now: () => time, spare: 1 });
  d.closed = false;
  const was = http;
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  http = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: d, trustProxy: true, webDist });
  try {
    await fn(d);
  } finally {
    http = was;
    warned.mockRestore();
    await d.stop();
  }
}
/** Asks until it is refused; how often it was not, and the refusal. */
async function pull(v: Visitor | null, url: string, most = 200) {
  for (let n = 0; n < most; n++) {
    const r = await call(v, 'GET', url);
    if (r.status !== 200) return { n, r };
  }
  throw new Error(`${url} was never refused`);
}

describe('one person cannot take it down', () => {
  beforeAll(() => demo.reset());

  it('a body that never ends is answered at once, whatever the address, and is not kept', async () => {
    await served(demo, async (port, server) => {
      const chunk = `${(16 * 1024).toString(16)}\r\n${'x'.repeat(16 * 1024)}\r\n`;
      for (const url of ['/v1/commands/x', '/v1/demo/enter', '/api/auth/sign-out', '/internal/commands/x', '/mcp', '/'])
        expect([url, await raw(port, [`POST ${url} HTTP/1.1`, 'Host: demo', 'Transfer-Encoding: chunked'], chunk)]).toEqual([url, 'HTTP/1.1 411 Length Required']);
      // one that says its length is not waited for either before it is known who sends it
      expect(await raw(port, ['POST /v1/commands/x HTTP/1.1', 'Host: demo', `${SPACE_HEADER}: x`, 'Content-Length: 200000'], 'x'.repeat(1000))).toBe('HTTP/1.1 401 Unauthorized');
      // the address has its limit before anything is read
      for (let i = 0; i < DEMO_LIMITS.addressPerMinute; i++) demo.budget.address('198.51.100.220');
      expect(await raw(port, ['POST /v1/commands/x HTTP/1.1', 'Host: demo', 'X-Forwarded-For: 198.51.100.220', 'Transfer-Encoding: chunked'], chunk)).toBe('HTTP/1.1 429 Too Many Requests');
      expect([server.requestTimeout, server.headersTimeout, server.maxConnections]).toEqual([DEMO_LIMITS.requestMs, DEMO_LIMITS.headersMs, MODE.spaces * DEMO_LIMITS.sockets + DEMO_LIMITS.connections]);

      // an upload of a client that does not know the size has its own reader
      const v = await enter();
      const r = await fetch(`http://127.0.0.1:${port}/v1/files?parent=${await anObject(v)}&name=a.png`, { method: 'POST', duplex: 'half', headers: { origin: k.publicUrl, cookie: v.jar.header, [SPACE_HEADER]: v.space, 'content-type': 'image/png' }, body: new Response(PNG).body } as RequestInit);
      expect(r.status).toBe(201);
    });
  });

  it('an ordinary server takes a body without a length, as before', async () => {
    const plain = createHttp(sys.k, null, { auth, ai: null, mcp: null, oauth: null }).listen(0, '127.0.0.1') as Server;
    try {
      await until(async () => !!plain.address());
      expect(await raw((plain.address() as AddressInfo).port, ['POST /v1/commands/x HTTP/1.1', 'Host: koles', `${SPACE_HEADER}: x`, 'Transfer-Encoding: chunked'], '2\r\n{}\r\n0\r\n\r\n')).toBe('HTTP/1.1 401 Unauthorized');
      expect(plain.maxConnections).toBeFalsy();
    } finally {
      plain.closeAllConnections();
      plain.close();
    }
  });

  it('one visitor downloads their share of the day and no more; the neighbour, the next day and a reset', async () => {
    const v = await enter();
    const w = await enter();
    const from = ip;
    const big = new Uint8Array(100_000);
    big.set(PNG);
    const file = (await upload(v, await anObject(v), big)).body.id as string;
    await limited(4_000_000, async (d) => {
      ip = 1;
      const { n, r } = await pull(v, `/v1/files/${file}`);
      expect([n, r.status, r.body.error.code, Number(r.headers.get('retry-after')) > 0]).toEqual([4, 429, 'rate_limited', true]);
      // nor the whole workspace instead
      expect((await call(v, 'GET', '/v1/sync/bootstrap')).status).toBe(429);
      expect((await call(w, 'GET', '/v1/sync/bootstrap')).status).toBe(200);
      // the host goes on counting after a reset, and so does the demo
      d.budget.clear();
      expect((await call(v, 'GET', `/v1/files/${file}`)).status).toBe(429);
      const was = time;
      time += 24 * HOUR;
      expect((await call(v, 'GET', `/v1/files/${file}`)).status).toBe(200);
      time = was;
    });
    await limited(4_000_000, async () => {
      // what is asked for at once is not sent at once
      const all = await Promise.all(Array.from({ length: 40 }, () => call(v, 'GET', `/v1/files/${file}`)));
      expect(all.filter((r) => r.status === 200).length).toBeLessThanOrEqual(4 + DEMO_LIMITS.atOnce);
    });
    ip = from;
  });

  it('nor does one address, with the files of the app or many workspaces; when all is sent the pictures go first', async () => {
    const v = await enter();
    const from = ip;
    const file = (await upload(v, await anObject(v), PNG)).body.id as string;
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-web-'));
    fs.mkdirSync(path.join(dist, 'assets'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(dist, 'assets/app-1.js'), 'x'.repeat(99_500));
    try {
      await limited(1_600_000, async () => {
        ip = 2;
        const { n, r } = await pull(null, '/assets/app-1.js');
        // a page a person opens says it in words
        expect([n, r.status, r.body]).toEqual([4, 429, expect.stringMatching(/^This is as much as the demo sends .* Come back after midnight UTC/)]);
        expect((await call(v, 'GET', '/v1/me')).body.error.code).toBe('rate_limited');
        expect((await call(null, 'HEAD', '/v1/health')).status).toBe(200);
        for (ip = 3; ip < 5; ip++) await pull(null, '/assets/app-1.js');
        // three quarters of the day are gone
        expect((await call(v, 'GET', `/v1/files/${file}`)).body.error).toMatchObject({ code: 'rate_limited', message: expect.stringContaining('no more pictures') });
        const page = await call(v, 'GET', '/assets/app-1.js', undefined, { 'accept-encoding': 'gzip' });
        expect([page.status, page.headers.get('cache-control')]).toEqual([200, 'public, max-age=31536000, immutable']);
        await pull(null, '/assets/app-1.js');
        ip = 6;
        expect([(await call(null, 'GET', '/')).status, (await call(v, 'GET', '/v1/me')).body.error.code, (await call(null, 'GET', '/v1/health')).status]).toEqual([503, 'unavailable', 200]);
      }, dist);
      // compressed beside it, it is sent and counted so
      fs.writeFileSync(path.join(dist, 'assets/app-1.js.gz'), 'small');
      await limited(1_600_000, async () => {
        const r = await call(null, 'GET', '/assets/app-1.js', undefined, { 'accept-encoding': 'gzip' });
        expect([r.headers.get('content-encoding'), r.headers.get('content-length')]).toEqual(['gzip', '5']);
      }, dist);
    } finally {
      ip = from;
      fs.rmSync(dist, { recursive: true, force: true });
    }
  });

  it('what a socket sends is counted too: everything since the beginning is one short hello away', async () => {
    const v = await enter();
    const whole = JSON.stringify((await call(v, 'GET', '/v1/sync/changes?since=0')).body).length;
    const d = new Demo(k, sys.cfg.adminUrl, MODE, new Budget(() => time, whole * 25), { now: () => time, spare: 1 });
    d.closed = false;
    await served(d, async (port) => {
      const { epoch } = (await call(v, 'GET', '/v1/sync/bootstrap')).body as { epoch: string };
      const hello = () =>
        new Promise<number | 'changes'>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?space=${v.space}`, { headers: { cookie: v.jar.header, origin: k.publicUrl } } as unknown as string[]);
          ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'hello', cursor: 0, epoch })));
          ws.addEventListener('close', (e) => resolve(e.code));
          ws.addEventListener('message', (e) => {
            if (!String(e.data).includes('"changes"')) return;
            resolve('changes');
            ws.close();
          });
        });
      const got = [];
      for (let i = 0; i < 6 && got.at(-1) !== 1013; i++) got.push(await hello());
      expect([got[0], got.at(-1)]).toEqual(['changes', 1013]);
    });
  });
});

describe('the reset', () => {
  it('leaves nothing of the visitors: rows, files, sessions; the server is ready for the next ones', async () => {
    const v = await enter();
    const parent = await anObject(v);
    await upload(v, parent, PNG);
    expect(fs.readdirSync(path.join(files, 't')).length).toBeGreaterThan(0);
    const { tenantId } = (await sys.admin.query(`select tenant_id as "tenantId" from koles_demo.workspace where slug = $1`, [v.space])).rows[0] as { tenantId: string };

    await demo.reset();
    expect(fs.existsSync(path.join(files, 't'))).toBe(false);
    expect((await call(v, 'GET', '/v1/me')).status).toBe(401);
    const tables = (await sys.admin.query(`select table_schema || '.' || table_name as t from information_schema.columns where column_name = 'tenant_id' and (table_schema = 'core' or table_schema like 'mod_%')`)).rows as Array<{ t: string }>;
    expect(tables.length).toBeGreaterThan(20);
    for (const { t } of tables) expect([t, (await sys.admin.query(`select count(*)::int as n from ${t} where tenant_id = $1`, [tenantId])).rows[0].n]).toEqual([t, 0]);
    expect((await sys.admin.query(`select count(*)::int as n from core.session`)).rows[0].n).toBe(0);
    expect((await sys.admin.query(`select id from core.account where kind = 'system'`)).rows).toEqual([{ id: SYSTEM_ACTOR_ID }]);
    expect((await enter(v.jar)).space).not.toBe(v.space);
  });

  it('while it runs nobody is let in, and the server says so', async () => {
    demo.closed = true;
    const r = await call(null, 'POST', '/v1/demo/enter');
    expect([r.status, r.body.error.code, r.headers.get('retry-after')]).toEqual([503, 'unavailable', '30']);
    expect((await call(null, 'GET', '/v1/health')).status).toBe(200);
    expect((await call(null, 'GET', '/v1/auth-config')).status).toBe(200);
    // a platform restarts what stays like this
    time += 5 * 60_000;
    expect((await call(null, 'GET', '/v1/health')).status).toBe(200);
    demo.closed = true;
    time += 1000;
    expect((await call(null, 'GET', '/v1/health')).status).toBe(503);
    // an open tab goes to the door instead of an error
    for (const url of ['/v1/me', '/v1/accounts']) expect([url, (await call(null, 'GET', url)).status]).toEqual([url, 401]);
    demo.closed = false;
    expect((await call(null, 'GET', '/v1/health')).status).toBe(200);
  });

  it('a workspace it overtook between its filling and the list is never given out', async () => {
    await demo.reset();
    const other = new Demo(k, sys.cfg.adminUrl, MODE, new Budget(() => time), { now: () => time, spare: 1 });
    const real = k.db.systemTx.bind(k.db);
    let overtaken = false;
    const spy = vi.spyOn(k.db, 'systemTx').mockImplementation(async (fn) => {
      if (!overtaken && String(fn).includes('insert into koles_demo.workspace')) {
        overtaken = true;
        await other.reset();
      }
      return real(fn);
    });
    try {
      // the second has to wait for a new one, which the reset then takes away
      const [, second] = [await demo.claim(), await demo.claim()];
      expect(overtaken).toBe(true);
      expect((await sys.admin.query(`select 1 from core.account where id = $1`, [second.accountId])).rowCount).toBe(1);
      await other.stop();
    } finally {
      spy.mockRestore();
    }
    const gone = await sys.admin.query(`select slug from koles_demo.workspace w where not exists (select 1 from core.account where id = w.account_id) or not exists (select 1 from core.tenant where id = w.tenant_id)`);
    expect(gone.rows).toEqual([]);
    // whoever is at the door when it begins is told to come again, and starts no new workspace under its hands
    demo.closed = true;
    await expect(demo.claim()).rejects.toMatchObject({ code: 'unavailable', details: { retryAfter: 30 } });
    demo.closed = false;
  });

  it('gets past somebody who is still writing, whatever the order of their locks', async () => {
    const c = new pg.Client({ connectionString: sys.cfg.adminUrl });
    await c.connect();
    try {
      await c.query(`begin; lock table core.tenant in row exclusive mode`);
      const done = demo.reset();
      // the reset has the first tables by now and waits for this one; asking for one of the first makes it a deadlock
      await new Promise((r) => setTimeout(r, 400));
      await c.query(`lock table core.entity in row exclusive mode`).catch(() => {});
      await c.query('rollback');
      await done;
      expect(demo.closed).toBe(false);
    } finally {
      await c.end();
    }
  });

  it('ends a long statement that holds what it needs', async () => {
    const c = new pg.Client({ connectionString: sys.cfg.appUrl });
    await c.connect();
    try {
      await c.query(`begin; set local role koles_core; select set_config('app.tenant_id', '${demoPlace('none').tenantId}', true); select * from core.entity`);
      const busy = c.query('select pg_sleep(60)').then(
        () => 'slept',
        (e: { code: string }) => e.code,
      );
      await demo.reset();
      expect(await busy).toBe('57014');
      expect(demo.closed).toBe(false);
    } finally {
      await c.end();
    }
  });

  it('comes early when the database has grown too large, counted from the last reset and not from a restart', async () => {
    const v = await enter();
    const again = async () => {
      const d = new Demo(k, sys.cfg.adminUrl, MODE, new Budget(() => time), { now: () => time, spare: 1 });
      await d.start({ tick: false });
      await d.tick();
      await d.stop();
    };
    await again();
    expect((await call(v, 'GET', '/v1/me')).status).toBe(200);
    expect(Number((await sys.admin.query(`select empty_bytes as n from koles_demo.state`)).rows[0].n)).toBeGreaterThan(1024 * 1024);
    await sys.admin.query(`update koles_demo.state set empty_bytes = -$1::bigint`, [DEMO_LIMITS.databaseBytes]);
    await again();
    expect((await call(v, 'GET', '/v1/me')).status).toBe(401);
  });

  it('comes by the clock at the same hours, and once at the start when it was missed', async () => {
    expect(new Date(nextReset(Date.parse('2026-12-31T17:59:59Z'), 6)).toISOString()).toBe('2026-12-31T18:00:00.000Z');
    expect(new Date(nextReset(Date.parse('2026-12-31T18:00:00Z'), 6)).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    const v = await enter();
    await demo.tick();
    expect((await call(v, 'GET', '/v1/me')).status).toBe(200);
    time += 6 * HOUR;
    await demo.tick();
    expect((await call(v, 'GET', '/v1/me')).status).toBe(401);

    const w = await enter();
    const again = () => new Demo(k, sys.cfg.adminUrl, MODE, new Budget(() => time), { now: () => time, spare: 1 });
    await again().start({ tick: false });
    expect((await call(w, 'GET', '/v1/me')).status).toBe(200);
    time += 6 * HOUR;
    await again().start({ tick: false });
    expect((await call(w, 'GET', '/v1/me')).status).toBe(401);
  });

  it('comes when an operator asks (`kolesctl demo reset`), who hears when it is done', async () => {
    const v = await enter();
    expect(await requestReset(sys.cfg.adminUrl, { ms: 50, every: 10 })).toBe('no-answer');
    const asked = requestReset(sys.cfg.adminUrl, { ms: 30_000, every: 20 });
    await demo.tick();
    expect(await asked).toBe('done');
    expect((await call(v, 'GET', '/v1/me')).status).toBe(401);
  });
});

describe('a database that is not a demo’s', () => {
  it('is never wiped: the demo refuses one with people, kolesctl one without the mark, a server one with it', async () => {
    const real = await boot('koles_test_demo_real', [], { events: false });
    try {
      const other = new Demo(real.k, real.cfg.adminUrl, MODE, new Budget(Date.now));
      await expect(other.start({ tick: false })).rejects.toThrow(/has people or spaces in it/);
      await expect(other.reset()).rejects.toThrow(/no mark of a demo/);
      expect(await requestReset(real.cfg.adminUrl)).toBe('no-demo');
      expect((await real.admin.query(`select count(*)::int as n from core.account where kind = 'person'`)).rows[0].n).toBe(3);
      await expect(refuseRealData(real.cfg.adminUrl, null)).rejects.toThrow(/has people or spaces in it/);
      await expect(refuseRealData(sys.cfg.adminUrl, k.blobs)).resolves.toBeUndefined();
      // the role of the server is enough to ask
      await expect(refuseDemoData(real.cfg.appUrl, null)).resolves.toBeUndefined();
      await expect(refuseDemoData(sys.cfg.appUrl, null)).rejects.toThrow(/belongs to a demo/);
    } finally {
      await real.close();
    }
  });

  it('nor are files that are not: a folder with files and no mark is refused before anything is touched, a server refuses a marked one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-real-'));
    const real = await boot('koles_test_demo_files', [], { seed: false, events: false });
    const over = (root: string) => new Kernel({ db: real.db, modules: [], mailer: new NoMailer(), publicUrl: 'https://demo.example.com', blobs: new FsBlobStore(root), files: { maxBytes: 1 }, transcriber: null });
    try {
      const file = path.join(dir, 't', 'space', 'file');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'real');
      const start = () => new Demo(over(dir), real.cfg.adminUrl, MODE, new Budget(Date.now)).start({ tick: false });
      await expect(start()).rejects.toThrow(/has files of another server in it/);
      expect(fs.readFileSync(file, 'utf8')).toBe('real');
      expect((await real.admin.query(`select 1 from pg_namespace where nspname = 'koles_demo'`)).rowCount).toBe(0);
      await expect(refuseRealData(real.cfg.adminUrl, new FsBlobStore(dir))).rejects.toThrow(/has files of another server in it/);
      await expect(refuseDemoData(real.cfg.adminUrl, new FsBlobStore(dir))).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(files, '.koles-demo'))).toBe(true);
      await expect(refuseDemoData(real.cfg.adminUrl, new FsBlobStore(files))).rejects.toThrow(/files folder .* belongs to a demo/);
    } finally {
      await real.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the visitors’ connection cannot read or write the list of workspaces under the role of a request', async () => {
    const c = new pg.Client({ connectionString: sys.cfg.appUrl });
    await c.connect();
    try {
      await expect(c.query(`set role koles_core; select * from koles_demo.workspace`)).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });
});
