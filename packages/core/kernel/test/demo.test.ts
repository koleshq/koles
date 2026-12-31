/**
 * The public demo (KOLES_DEMO=1, ADR 0028): one click gives a workspace of one's own; visitors do not meet; every way out of the
 * server and up in rights is shut; uploads and commands have an end; a reset leaves nothing; a database that is not a demo's is
 * never wiped.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Budget, createAuth, createHttp, Demo, DEMO_COMMANDS, DEMO_LIMITS, demoPlace, FsBlobStore, Kernel, nextReset, NoMailer, refuseDemoDatabase, requestReset, seedColleagues, seedWorkspace, SPACE_HEADER, SYSTEM_ACTOR_ID, type DemoMode } from '../src/index.ts';
import { boot, Jar, profileModules } from './harness.ts';

const DB = 'koles_test_demo';
const MODE: DemoMode = { resetHours: 6, spaces: 8 };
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
  k = new Kernel({ db: sys.db, modules, mailer: new NoMailer(), publicUrl: 'https://demo.example.com', blobs: new FsBlobStore(files), files: { maxBytes: DEMO_LIMITS.fileBytes }, transcriber: null, guard: budget.guard });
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
    for (let i = 0; i < DEMO_LIMITS.requestsPerMinute; i++) demo.budget.request('visitor-2');
    expect(() => demo.budget.request('visitor-2')).toThrow(/Too many requests/);
    // what the server does itself is never counted or refused
    await expect(k.execute({ tenantId: demoPlace('none').tenantId, actorId: SYSTEM_ACTOR_ID, source: 'system', command: 'core.invite.create', input: {} })).rejects.not.toThrow(/switched off/);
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
    // an open tab goes to the door instead of an error
    for (const url of ['/v1/me', '/v1/accounts']) expect([url, (await call(null, 'GET', url)).status]).toEqual([url, 401]);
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
      await expect(refuseDemoDatabase(real.k)).resolves.toBeUndefined();
      await expect(refuseDemoDatabase(k)).rejects.toThrow(/belongs to a demo/);
    } finally {
      await real.close();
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
