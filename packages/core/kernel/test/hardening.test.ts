/**
 * Limits and checks in front of the application: body and frame sizes, the page a request comes from, response headers,
 * idempotency keys that are a person's own, how often AI and invites may be asked for, and a time limit on a statement.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiRateFromEnv, createHttp, Db, DEV, DEV_EMAIL, FakeProvider, INVITE_RATE, inviteRateFromEnv, Kernel, RealtimeHub, SPACE_HEADER, SYSTEM_ACTOR_ID } from '../src/index.ts';
import { BODY_MAX_BYTES, WS_MAX_BYTES, WS_PER_ACCOUNT } from '../src/http.ts';
import { MAX_OWNED_SPACES } from '../src/spaces.ts';
import probe from './probe/probe.ts';
import { boot, client, Jar, until } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;

beforeAll(async () => {
  sys = await boot('koles_test_hardening', [probe], { events: false });
  web = client(sys.k);
  [alex, maria] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria)];
});
afterAll(async () => {
  await web?.close();
  await sys?.close();
});

const create = (jar: Jar, title: string, key?: string) => web.json(jar, 'POST', '/v1/commands/probe.item.create', { input: { title } }, 'acme', key ? { 'idempotency-key': key } : {});

const big = (bytes: number) => ({ input: { title: 'x'.repeat(bytes) } });
/** A change of the account, asked for by a page of `origin` (none: not a browser). */
const postFrom = (origin?: string) =>
  web.http.app.request('/v1/spaces', { method: 'POST', headers: { cookie: alex.header, 'content-type': 'text/plain', ...(origin ? { origin } : {}) }, body: JSON.stringify({ name: '' }) });
const invites = (actorId: string, n: number) => ({ tenantId: DEV.acme, actorId, source: 'ui' as const, steps: Array.from({ length: n }, () => ({ command: 'core.invite.create', input: { email: `${randomUUID()}@guests.test` } })) });

describe('idempotency keys', () => {
  it('a member cannot take the key of a job’s next tick', async () => {
    const tick = '2031-01-01T03:17:00.000Z';
    const key = `job:probe.sweep:${DEV.acme}:${tick}`;
    expect((await create(maria, 'squatter', key)).status).toBe(200);
    const run = await sys.k.runJob('probe', 'sweep', { tenantId: DEV.acme, tick });
    expect(run.failed).toEqual([]);
    expect(run.ran).toMatchObject([{ tenantId: DEV.acme, replayed: false }]);
    expect((await sys.k.runJob('probe', 'sweep', { tenantId: DEV.acme, tick })).ran[0]!.replayed).toBe(true);
  });

  it('one person’s key does not return another’s result; their own retry does', async () => {
    const key = randomUUID();
    const first = await create(alex, 'mine', key);
    const other = await create(maria, 'hers', key);
    expect(other.body.replayed).toBe(false);
    expect(other.body.result.id).not.toBe(first.body.result.id);
    const again = await create(alex, 'mine', key);
    expect(again.body).toMatchObject({ replayed: true, result: { id: first.body.result.id } });
  });

  it('a key used for one command is refused for another; an endless key is refused', async () => {
    const key = randomUUID();
    const { body } = await create(alex, 'once', key);
    const r = await web.json(alex, 'POST', '/v1/commands/probe.item.set_secret', { input: { id: body.result.id, secret: true } }, 'acme', { 'idempotency-key': key });
    expect([r.status, r.body.error.code]).toEqual([409, 'conflict']);
    expect((await create(alex, 'long', 'k'.repeat(201))).status).toBe(400);
  });
});

describe('the size of a request', () => {
  it('a body over the limit is 413 before it is read, with and without a declared length', async () => {
    const r = await web.json(alex, 'POST', '/v1/commands/probe.item.create', big(BODY_MAX_BYTES.api), 'acme', { 'content-length': String(BODY_MAX_BYTES.api + 100) });
    expect([r.status, r.body.error.code]).toEqual([413, 'body_too_large']);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    });
    const res = await web.http.app.request('/v1/commands/probe.item.create', { method: 'POST', headers: { origin: sys.k.publicUrl, cookie: alex.header, [SPACE_HEADER]: 'acme' }, body: endless, duplex: 'half' } as RequestInit);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(sent).toBeLessThan(BODY_MAX_BYTES.api * 2);
  });

  it('sign-in endpoints take little, and need no session to refuse the rest', async () => {
    const r = await web.json(null, 'POST', '/api/auth/email-otp/send-verification-otp', { email: 'x'.repeat(BODY_MAX_BYTES.auth), type: 'sign-in' }, undefined, { 'content-length': String(BODY_MAX_BYTES.auth + 100) });
    expect(r.status).toBe(413);
  });
});

describe('the page a request comes from', () => {
  it('a change asked for by another site is refused, a client without a page is not', async () => {
    expect((await postFrom('https://evil.example')).status).toBe(403);
    expect((await postFrom('null')).status).toBe(403);
    expect((await postFrom(sys.k.publicUrl)).status).toBe(400); // let through to the check of its input
    expect((await postFrom()).status).toBe(400);
  });

  it('outside development another port of this machine is another site too', async () => {
    const prod = createHttp(sys.k, null, { auth: web.http.auth(), ai: null });
    const r = await prod.app.request('/v1/spaces', { method: 'POST', headers: { cookie: alex.header, origin: 'http://localhost:9999' }, body: '{}' });
    expect(r.status).toBe(403);
  });

  it('the page may not be framed and runs its own scripts only; the API says nosniff; HSTS goes with https', async () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-dist-'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Koles</title>');
    try {
      const k = new Kernel({ db: sys.db, modules: [probe], publicUrl: 'https://koles.example.com' });
      const { app } = createHttp(k, null, { auth: web.http.auth(), ai: null, webDist: dist });
      const page = await app.request('/acme/m/tasks');
      expect(await page.text()).toContain('<title>Koles</title>');
      expect(page.headers.get('x-frame-options')).toBe('DENY');
      expect(page.headers.get('content-security-policy')).toMatch(/script-src 'self';.*connect-src 'self' wss:\/\/koles\.example\.com;.*frame-ancestors 'none'/);
      expect(page.headers.get('strict-transport-security')).toMatch(/^max-age=\d+$/);
      const api = await app.request('/v1/health');
      expect(api.headers.get('x-content-type-options')).toBe('nosniff');
      expect(api.headers.get('content-security-policy')).toBeNull();
      expect((await web.http.app.request('/v1/health')).headers.get('strict-transport-security')).toBeNull();
    } finally {
      fs.rmSync(dist, { recursive: true, force: true });
    }
  });
});

describe('WebSocket', () => {
  let server: Server;
  let hub: RealtimeHub;
  beforeAll(async () => {
    hub = new RealtimeHub(sys.k, sys.cfg.appUrl);
    await hub.start();
    server = createHttp(sys.k, hub, { dev: true, auth: web.http.auth(), ai: null }).listen(0, '127.0.0.1') as Server;
    await until(async () => !!server.address());
  });
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await hub?.stop();
  });

  /** Node's own client takes headers, which the browser's does not. */
  const open = (headers: Record<string, string> = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/ws?space=acme`, { headers: { cookie: alex.header, origin: sys.k.publicUrl, ...headers } } as unknown as string[]);
    const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
    const opened = new Promise<boolean>((r) => {
      ws.addEventListener('open', () => r(true));
      ws.addEventListener('error', () => r(false));
    });
    return { ws, closed, opened };
  };

  it('streams to a member; a frame over the limit and a frame that is not a message close the socket', async () => {
    const a = open();
    expect(await a.opened).toBe(true);
    const pong = new Promise<string>((r) => a.ws.addEventListener('message', (e) => r(String(e.data))));
    a.ws.send(JSON.stringify({ type: 'ping' }));
    expect(JSON.parse(await pong)).toEqual({ type: 'pong' });
    a.ws.send('x'.repeat(WS_MAX_BYTES + 1));
    expect(await a.closed).not.toBe(1000);

    for (const junk of ['not json', 'null', '7']) {
      const b = open();
      await b.opened;
      b.ws.send(junk);
      expect(await b.closed, junk).toBe(1003);
    }
  });

  it('another site cannot open one with the person’s cookie', async () => {
    expect(await open({ origin: 'https://evil.example' }).opened).toBe(false);
  });

  it('one account holds a limited number of them, and a closed one makes room', async () => {
    const all = Array.from({ length: WS_PER_ACCOUNT }, () => open());
    expect((await Promise.all(all.map((x) => x.opened))).every(Boolean)).toBe(true);
    expect(await open().closed).toBe(1013);
    all[0]!.ws.close();
    await all[0]!.closed;
    const next = open();
    await next.opened;
    const pong = new Promise<boolean>((r) => next.ws.addEventListener('message', () => r(true)));
    next.ws.send(JSON.stringify({ type: 'ping' }));
    expect(await pong).toBe(true);
    for (const x of [...all, next]) x.ws.close();
    await Promise.all([...all, next].map((x) => x.closed));
  });
});

describe('how often', () => {
  it('AI: per person and per space, 429 with Retry-After; applying and undoing a plan are not counted', async () => {
    let at = Date.now();
    const { app } = createHttp(sys.k, null, { auth: web.http.auth(), ai: new FakeProvider(), aiRate: { perPerson: 2, perSpace: 3 }, now: () => at });
    const ask = (jar: Jar, what = 'suggest', body: unknown = { text: 'hello', action: 'rephrase' }) =>
      app.request(`/v1/ai/${what}`, { method: 'POST', headers: { origin: sys.k.publicUrl, cookie: jar.header, 'content-type': 'application/json', [SPACE_HEADER]: 'acme' }, body: JSON.stringify(body) });
    expect([(await ask(alex)).status, (await ask(alex)).status]).toEqual([200, 200]);
    const refused = await ask(alex);
    expect(refused.status).toBe(429);
    expect((await refused.json()).error.code).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await ask(alex, 'undo', { runId: randomUUID() })).status).toBe(404);
    expect((await ask(maria)).status).toBe(200);
    expect((await ask(maria)).status).toBe(429); // the space's own limit
    at += 3_600_001;
    expect((await ask(maria)).status).toBe(200);
  });

  it('invites: per person over all commands of a batch, and per space', async () => {
    const k = new Kernel({ db: sys.db, modules: [probe], inviteRate: { perPerson: 3, perSpace: 4 } });
    await k.executeBatch(invites(DEV.alex, 2));
    await expect(k.executeBatch(invites(DEV.alex, 2))).rejects.toMatchObject({ code: 'rate_limited' });
    await sys.admin.query(`update core.membership set role = 'admin' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
    try {
      await k.executeBatch(invites(DEV.maria, 1));
      await expect(k.executeBatch(invites(DEV.maria, 1))).rejects.toMatchObject({ code: 'rate_limited' });
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
    }
  });

  it('the limits come from the environment', () => {
    expect(inviteRateFromEnv({})).toEqual(INVITE_RATE);
    expect(aiRateFromEnv({ KOLES_AI_PER_PERSON_PER_MINUTE: '5' })).toMatchObject({ perPerson: 5 });
    expect(() => aiRateFromEnv({ KOLES_AI_PER_SPACE_PER_HOUR: '0' })).toThrow(/KOLES_AI_PER_SPACE_PER_HOUR/);
  });
});

describe('names that go into letters', () => {
  it('a profile name is one line of up to 80 characters, and there is no picture to set', async () => {
    const jar = await web.signIn('names@corp.test');
    const set = async (body: unknown) => (await web.json(jar, 'POST', '/api/auth/update-user', body)).status;
    expect(await set({ name: 'Ada Lovelace' })).toBe(200);
    for (const bad of [{ name: 'x'.repeat(81) }, { name: 'Koles\nYour account is locked' }, { name: ' ' }, { name: 'abc\u202egnp' }, { image: 'https://evil.example/x.png' }]) expect(await set(bad), JSON.stringify(bad)).toBe(400);
    expect((await web.json(jar, 'GET', '/v1/me')).body.account.name).toBe('Ada Lovelace');
    expect((await web.json(jar, 'POST', '/v1/spaces', { name: 'Two\nlines' })).status).toBe(400);
  });

  it('one account owns a limited number of spaces', async () => {
    const jar = await web.signIn('collector@corp.test');
    const me = (await web.json(jar, 'GET', '/v1/me')).body.account.id as string;
    await sys.admin.query(
      `with t as (insert into core.tenant (id, name, slug, kind) select gen_random_uuid(), 'Filler', 'filler-' || n, 'team' from generate_series(1, $2::int) n returning id)
       insert into core.membership (tenant_id, account_id, role) select id, $1, 'owner' from t`,
      [me, MAX_OWNED_SPACES],
    );
    expect((await web.json(jar, 'POST', '/v1/spaces', { name: 'One more' })).body.error.code).toBe('conflict');
  });
});

describe('a statement has a time limit', () => {
  it('a runaway query is cut off and its connection serves the next request, without the limit outside a transaction', async () => {
    const db = new Db(sys.cfg.appUrl, 1, 300);
    try {
      await expect(db.tx(DEV.acme, SYSTEM_ACTOR_ID, (tx) => tx.query('select pg_sleep(20)'))).rejects.toThrow(/statement timeout/);
      expect(await db.tx(DEV.acme, SYSTEM_ACTOR_ID, async (tx) => (await tx.query('show statement_timeout')).rows[0].statement_timeout)).toBe('300ms');
      expect((await db.pool.query('show statement_timeout')).rows[0].statement_timeout).toBe('0');
      expect(await sys.db.tx(DEV.acme, SYSTEM_ACTOR_ID, async (tx) => (await tx.query('show statement_timeout')).rows[0].statement_timeout)).toBe('15s');
    } finally {
      await db.close();
    }
  });
});
