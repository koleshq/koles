/**
 * No two visitors of a public demo may reach each other (KOLES_DEMO=1, ADR 0029): a workspace belongs to one session in one place,
 * for a while; whatever could carry a word from one to another is refused by the server; and no answer depends on what is in somebody
 * else's workspace. What is open is a list: this file fails when something joins it without an answer here.
 */
import fs from 'node:fs';
import type { Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Budget, createAuth, createHttp, Demo, DEMO_COMMANDS, DEMO_LIMITS, DEMO_ROUTES, demoAuth, demoIds, FsBlobStore, Kernel, NoMailer, originOf, ownIds, RealtimeHub, SPACE_HEADER, type DemoMode } from '../src/index.ts';
import { WELCOME } from '../src/demo/content.ts';
import { placeOf, seedWorkspace } from '../src/demo/seed.ts';
import { boot, Jar, profileModules, until } from './harness.ts';

const MODE: DemoMode = { resetHours: 6, spaces: 60, trafficMb: 1000 };
const MINUTE = 60_000;
const files = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-isolation-'));
const NOBODY = '11111111-2222-4333-8444-555555555555';

let sys: Awaited<ReturnType<typeof boot>>;
let k: Kernel;
let demo: Demo;
let auth: ReturnType<typeof createAuth>;
let http: ReturnType<typeof createHttp>;
let time = Date.parse('2026-12-31T13:00:00Z');
let lastIp = 0;
let has: (module: string) => boolean;

beforeAll(async () => {
  const modules = await profileModules();
  has = (m) => modules.some((x) => x.name === m);
  sys = await boot('koles_test_demo_isolation', modules, { seed: false });
  const budget = new Budget(() => time);
  k = new Kernel({ db: sys.db, modules, mailer: new NoMailer(), publicUrl: 'https://demo.example.com', blobs: new FsBlobStore(files), transcriber: null, guard: budget.guard, ids: demoIds, meter: budget.meter });
  demo = new Demo(k, sys.cfg.adminUrl, MODE, budget, { now: () => time, spare: 2 });
  await demo.start({ tick: false });
  auth = createAuth({ kernel: k, mailer: k.mailer, publicUrl: k.publicUrl, secret: 's'.repeat(32), ...demoAuth, registration: { mode: 'invite_only', adminEmail: null } });
  http = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: demo, clientIpHeader: 'cf-connecting-ip' });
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
  ip: string;
}
interface Answer {
  status: number;
  headers: Headers;
  text: string;
  // oxlint-disable-next-line typescript/no-explicit-any -- an answer of the API
  body: any;
}
async function call(v: Partial<Visitor> | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await http.app.request(url, {
    method,
    headers: { origin: k.publicUrl, 'content-type': 'application/json', 'x-koles-source': 'ui', 'cf-connecting-ip': v?.ip ?? '203.0.113.250', ...(v?.jar?.header && { cookie: v.jar.header }), ...(v?.space && { [SPACE_HEADER]: v.space }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  v?.jar?.take(res);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text.startsWith('{') ? JSON.parse(text) : text };
}
async function enter(ip = `203.0.113.${++lastIp}`, jar = new Jar()): Promise<Visitor> {
  const r = await call({ jar, ip }, 'POST', '/v1/demo/enter');
  expect(r.status).toBe(201);
  return { jar, space: r.body.space, ip };
}
const command = (v: Visitor, name: string, input: unknown) => call(v, 'POST', `/v1/commands/${name}`, { input });
const done = async (v: Visitor, name: string, input: unknown) => {
  const r = await command(v, name, input);
  expect([name, r.status, r.body.error]).toEqual([name, 200, undefined]);
  return r;
};
const meOf = async (v: Visitor) => (await call(v, 'GET', '/v1/me')).body;
interface Entity {
  id: string;
  type: string;
  title: string;
  data: Record<string, unknown>;
}
const entities = async (v: Visitor) => (await call(v, 'GET', '/v1/sync/bootstrap')).body.entities as Entity[];
/** The same browser with the same cookies, elsewhere. */
const from = (v: Visitor, ip: string): Visitor => ({ ...v, ip, jar: Object.assign(new Jar(), { take: (r: Response) => r, map: new Map(v.jar.names().map((n) => [n, v.jar.header.split('; ').find((p) => p.startsWith(`${n}=`))!.slice(n.length + 1)])) }) });

/** Statuses of `GET /v1/me` with the cookies of `v`, from these addresses; the country is Cloudflare's word. */
const asks = async (v: Visitor, ips: string[], headers: Record<string, string> = {}) => {
  const all: number[] = [];
  for (const ip of ips) all.push((await call({ ...v, ip }, 'GET', '/v1/me', undefined, headers)).status);
  return all;
};
const browser = { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' };
const enterAs = async (ip: string, headers: Record<string, string>): Promise<Visitor> => {
  const jar = new Jar();
  const r = await call({ jar, ip }, 'POST', '/v1/demo/enter', undefined, headers);
  expect(r.status).toBe(201);
  return { jar, space: r.body.space, ip };
};

/** A real server: what is asked here is about open pages. */
async function served<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const hub = new RealtimeHub(k, sys.cfg.appUrl);
  await hub.start();
  const server = createHttp(k, hub, { auth, ai: null, mcp: null, oauth: null, demoMode: demo, clientIpHeader: 'cf-connecting-ip' }).listen(0, '127.0.0.1') as Server;
  try {
    await until(async () => !!server.address());
    return await fn((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    server.close();
    await hub.stop();
  }
}
function page(port: number, v: Visitor, space = v.space, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?space=${space}`, { headers: { cookie: v.jar.header, origin: k.publicUrl, 'cf-connecting-ip': v.ip, ...headers } } as unknown as string[]);
  const heard: string[] = [];
  ws.addEventListener('message', (e) => heard.push(String(e.data)));
  return { ws, heard, closed: new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code))), open: new Promise((r) => ws.addEventListener('open', r)) };
}

describe('a workspace is of one session, in one place, for a while', () => {
  it('its cookies are short, and no script and no other site has them', async () => {
    const r = await call({ jar: new Jar(), ip: '203.0.113.240' }, 'POST', '/v1/demo/enter');
    const cookies = r.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const line of cookies) {
      const attrs = line.split('; ').slice(1).map((a) => a.toLowerCase());
      expect(attrs).toEqual(expect.arrayContaining(['httponly', 'secure', 'samesite=strict', `max-age=${DEMO_LIMITS.sessionMs / 1000}`]));
      expect(attrs.some((a) => a.startsWith('domain='))).toBe(false);
    }
    expect([DEMO_LIMITS.sessionMs / MINUTE, DEMO_LIMITS.idleMs / MINUTE]).toEqual([240, 60]);
    // the row in the database ends then too, and is not made longer by use
    const { rows } = await sys.admin.query(`select extract(epoch from expires_at - created_at)::int as s from core.session`);
    expect(new Set(rows.map((x) => Math.round(x.s / 60)))).toEqual(new Set([240]));
  });

  it('a cookie handed to somebody else opens nothing: no data, no socket, no way in', async () => {
    const a = await enter();
    const copy = from(a, '198.51.100.241');
    for (const url of ['/v1/me', '/v1/sync/bootstrap', '/v1/search?q=a', '/v1/entities/page?type=core.message']) expect([url, (await call(copy, 'GET', url)).status]).toEqual([url, 401]);
    expect((await call(copy, 'GET', '/v1/accounts')).body.accounts).toEqual([]);
    // as `deploy/demo/README.md` asks, with no space named
    expect((await call({ ...copy, space: undefined }, 'GET', '/v1/me')).status).toBe(401);
    expect((await call({ ...a, space: undefined }, 'GET', '/v1/me')).status).toBe(200);
    expect((await command(copy, 'core.message.post', { subjectId: NOBODY, body: 'hi' })).status).toBe(401);
    // at the door they get a workspace of their own, not this one
    const other = await call(from(a, '198.51.100.241'), 'POST', '/v1/demo/enter');
    expect([other.status, other.body.space === a.space]).toEqual([201, false]);
    await served(async (port) => {
      expect(await page(port, copy).closed).toBe(4001);
      const mine = page(port, a);
      await mine.open;
      mine.ws.send('{"type":"ping"}');
      await until(async () => mine.heard.length > 0);
      mine.ws.close();
    });
    // and it goes on for its owner
    expect((await call(a, 'GET', '/v1/me')).status).toBe(200);
  });

  it('a place is a part of a network, not one address; a word about another address changes nothing', async () => {
    const a = await enter('2001:db8:7:1::5');
    expect(await asks(a, ['2001:db8:7:1:9:9:9:9', '2001:db8:7:2::5', '2001:db8:8:1::5'])).toEqual([200, 200, 401]);
    const b = await enter('192.0.2.7');
    expect(await asks(b, ['192.0.200.9', '::ffff:192.0.2.8', '192.1.2.7', '2001:db8:7:1::5'])).toEqual([200, 200, 401, 401]);
    const said = { 'x-forwarded-for': '192.0.2.7', 'x-real-ip': '192.0.2.7', 'true-client-ip': '192.0.2.7', forwarded: 'for=192.0.2.7' };
    expect(await asks(b, ['198.51.100.7'], said)).toEqual([401]);
  });

  it('an address that changes with every request keeps the workspace: to read, to write, with an open page, at the door', async () => {
    const here = { ...browser, 'cf-ipcountry': 'CY' };
    const a = await enterAs('104.28.202.101', here);
    // as it was on the live demo: two networks of Cloudflare WARP in turn
    const turns = ['104.28.234.17', '104.28.202.104', '104.28.234.9', '104.28.202.101', '104.28.7.1'];
    expect(await asks(a, turns, here)).toEqual([200, 200, 200, 200, 200]);
    expect((await call({ ...a, ip: turns[0] }, 'POST', '/v1/commands/core.discussion.create', { input: { title: 'moving' } }, here)).status).toBe(200);
    expect((await call({ ...a, ip: turns[1] }, 'GET', '/v1/sync/bootstrap', undefined, here)).text).toContain('moving');
    const again = await call({ ...a, ip: turns[2] }, 'POST', '/v1/demo/enter', undefined, here);
    expect([again.status, again.body.space]).toEqual([200, a.space]);
    await served(async (port) => {
      const mine = page(port, { ...a, ip: turns[4]! }, a.space, here);
      await mine.open;
      mine.ws.send('{"type":"ping"}');
      await until(async () => mine.heard.length > 0);
      mine.ws.close();
    });
  });

  it('a relay that changes its operator too is one place in one country, and every other place is in one country too', async () => {
    const here = { ...browser, 'cf-ipcountry': 'US' };
    const relays = ['104.28.1.1', '140.248.1.1', '146.75.1.1', '172.224.1.1', '172.225.1.1', '172.226.1.1', '2606:54c0:1::1', '2606:54c3:1::1', '2a02:26f7:1::1', '2a04:4e41:1::1', '2a09:bac1:1d20:58::1', '2a09:bac5:2784:3adc::1'];
    const a = await enterAs('172.225.9.9', here);
    expect(await asks(a, relays, here)).toEqual(relays.map(() => 200));
    // the neighbours of these ranges are not relays
    const beside = ['104.27.1.1', '104.29.1.1', '140.24.8.1', '172.223.1.1', '172.227.1.1', '146.74.1.1', '2606:54b0::1', '2a02:26f6::1', '2a09:bac8::1', '192.0.2.1'];
    expect(await asks(a, beside, here)).toEqual(beside.map(() => 401));
    // the same relay in another country, or where nobody names one
    expect(await asks(a, relays, { ...here, 'cf-ipcountry': 'DE' })).toEqual(relays.map(() => 401));
    expect(await asks(a, relays, browser)).toEqual(relays.map(() => 401));
    const home = await enterAs('192.0.2.30', here);
    expect(await asks(home, [...relays, '198.51.100.30'], here)).toEqual([...relays, ''].map(() => 401));
    // parts of one /16 may be in different countries; at the address of the entry nobody asks for one
    expect(await asks(home, ['192.0.2.30', '192.0.3.30'], here)).toEqual([200, 200]);
    expect(await asks(home, ['192.0.2.30', '192.0.3.30'], { ...here, 'cf-ipcountry': 'DE' })).toEqual([200, 401]);
  });

  it('where nobody trusted names the country, a relay is not one place for the whole world', async () => {
    const a = await enterAs('104.28.1.1', browser);
    expect(await asks(a, ['104.28.200.1', '172.225.1.1'], browser)).toEqual([200, 401]);
    // a proxy that is not Cloudflare passes on what the visitor wrote
    const plain = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: demo, trustProxy: true });
    const ask = (method: string, url: string, ip: string, cookie = '') => plain.app.request(url, { method, headers: { origin: k.publicUrl, ...browser, cookie, 'x-forwarded-for': ip, 'cf-ipcountry': 'CY' } });
    const jar = new Jar();
    jar.take(await ask('POST', '/v1/demo/enter', '104.28.1.2'));
    const got = [];
    for (const ip of ['104.28.1.2', '104.28.200.1', '172.225.1.1']) got.push((await ask('GET', '/v1/me', ip, jar.header)).status);
    expect(got).toEqual([200, 200, 401]);
  });

  it('from another address only the same browser comes in; from the one it was entered from the browser is not asked', async () => {
    const here = { ...browser, 'cf-ipcountry': 'CY' };
    for (const [ip, near] of [['104.28.202.101', '104.28.234.5'], ['192.0.2.40', '192.0.3.40']] as const) {
      const a = await enterAs(ip, here);
      for (const agent of ['curl/8.14.1', '', `${browser['user-agent']}.`]) expect([near, agent, await asks(a, [near], { ...here, 'user-agent': agent })]).toEqual([near, agent, [401]]);
      // a word about the browser does not help from elsewhere
      expect(await asks(a, ['198.51.100.9'], here)).toEqual([401]);
      await served(async (port) => {
        expect(await page(port, { ...a, ip: near }, a.space, { ...here, 'user-agent': 'curl/8.14.1' }).closed).toBe(4001);
        expect(await page(port, { ...a, ip: '198.51.100.9' }, a.space, here).closed).toBe(4001);
        const mine = page(port, { ...a, ip: near }, a.space, here);
        await mine.open;
        mine.ws.send('{"type":"ping"}');
        await until(async () => mine.heard.length > 0);
        mine.ws.close();
      });
      // what was let in from a second address makes that one no better: the seat is where it was given
      expect(await asks(a, [near], here)).toEqual([200]);
      expect(await asks(a, [near], { ...here, 'user-agent': 'curl/8.14.1' })).toEqual([401]);
      expect(await asks(a, [ip], { ...here, 'user-agent': 'curl/8.14.1' })).toEqual([200]);
    }
  });

  it('the limits of an address are still of one address, not of everybody in its part of the network', async () => {
    for (let i = 0; i < DEMO_LIMITS.entriesPerHour; i++) demo.entries.take('104.28.60.1');
    expect((await call({ ip: '104.28.60.1' }, 'POST', '/v1/demo/enter')).status).toBe(429);
    expect((await call({ ip: '104.28.60.2' }, 'POST', '/v1/demo/enter')).status).toBe(201);
  });

  it('without the header that names the visitor nobody is let in: they would all be in one place', async () => {
    const a = await enter();
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [method, url] of [['GET', '/v1/me'], ['GET', '/v1/sync/bootstrap'], ['POST', '/v1/demo/enter']] as const) expect([url, (await call({ ...a, ip: '' }, method, url)).status]).toEqual([url, 503]);
      expect(said).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('KOLES_CLIENT_IP_HEADER'));
      // the platform that asks whether the server lives has none
      expect((await call({ ip: '' }, 'GET', '/v1/health')).status).toBe(200);
    } finally {
      said.mockRestore();
    }
    expect((await call(a, 'GET', '/v1/me')).status).toBe(200);
  });

  it('two visitors behind one address do not meet, and the cookies of both in one browser are one workspace', async () => {
    const ip = '203.0.113.242';
    const [a, b] = [await enter(ip), await enter(ip)];
    expect(a.space).not.toBe(b.space);
    expect((await call({ ...b, space: a.space }, 'GET', '/v1/me')).body.error.code).toBe('not_a_member');
    const both = await call({ ip }, 'GET', '/v1/accounts', undefined, { cookie: `${a.jar.header}; ${b.jar.header}` });
    expect(both.body.accounts.map((x: { spaces: Array<{ slug: string }> }) => x.spaces.map((s) => s.slug))).toEqual([[a.space]]);
    expect((await call({ ip, space: b.space }, 'GET', '/v1/me', undefined, { cookie: `${a.jar.header}; ${b.jar.header}` })).status).toBe(403);
    // the cookie beside the session's own names an account too: alone it is nothing
    const beside = a.jar.header.split('; ').filter((p) => p.includes('_multi-')).join('; ');
    expect(beside).not.toBe('');
    expect((await call({ ip, space: a.space }, 'GET', '/v1/me', undefined, { cookie: beside })).status).toBe(401);
  });

  it('the cookie of one session under the name of another is nobody: not at once, and not after its own time', async () => {
    const [ann, bob] = [await enter(), await enter()];
    const [name, value] = [bob.jar.names().find((n) => n.endsWith('session_token'))!, (v: Visitor) => v.jar.header.split('; ').find((p) => /session_token=/.test(p))!.split('=')[1]!];
    // Better Auth believes the signature of the value, and that is good whatever the name of the cookie says
    const beside = bob.jar.names().find((n) => n.includes('_multi-'))!;
    const forged = [`${name}=${value(bob)}; ${beside}=${value(ann)}`, `${beside}=${value(ann)}; ${name}=${value(bob)}`, `${name}=${value(bob)}; ${beside}=${value(bob)}; ${beside}=${value(ann)}`];
    const closed = async () => {
      for (const cookie of forged) {
        for (const url of ['/v1/me', '/v1/sync/bootstrap', '/v1/search?q=a']) expect([url, (await call({ ip: bob.ip, space: ann.space }, 'GET', url, undefined, { cookie })).status]).toEqual([url, 403]);
        expect((await call({ ip: bob.ip, space: ann.space }, 'GET', '/v1/me', undefined, { cookie, 'x-koles-account': (await meOf(bob)).account.id })).status).toBe(403);
        expect((await call({ ip: bob.ip, space: ann.space }, 'POST', '/v1/commands/core.discussion.create', { input: { title: 'hi' } }, { cookie })).status).toBe(403);
        const { accounts } = (await call({ ip: bob.ip }, 'GET', '/v1/accounts', undefined, { cookie })).body;
        expect(accounts.flatMap((x: { spaces: Array<{ slug: string }> }) => x.spaces.map((s) => s.slug))).toEqual([bob.space]);
        expect((await call({ ip: bob.ip }, 'POST', '/v1/demo/enter', undefined, { cookie })).body.space).toBe(bob.space);
      }
      await served(async (port) => {
        for (const cookie of forged) expect(await page(port, { ...bob, jar: { header: cookie } as Jar }, ann.space).closed).toBe(4001);
      });
    };
    await closed();
    time += DEMO_LIMITS.idleMs - MINUTE;
    expect((await call(bob, 'GET', '/v1/me')).status).toBe(200);
    time += 2 * MINUTE;
    await closed();
  });

  it('whatever the cookies let in, only the session of the seat opens a space', async () => {
    const [ann, bob] = [await enter(), await enter()];
    const seat = demo.seats.of(bob.jar.header, originOf(bob.ip))!;
    const of = vi.spyOn(demo.seats, 'of').mockReturnValue({ id: seat.id, cookies: ann.jar.header });
    try {
      for (const url of ['/v1/me', '/v1/sync/bootstrap']) expect([url, (await call({ ip: bob.ip, space: ann.space }, 'GET', url)).status]).toEqual([url, 401]);
      await served(async (port) => expect(await page(port, { ...bob, space: ann.space }).closed).toBe(4001));
    } finally {
      of.mockRestore();
    }
  });

  it('it ends after an hour without its visitor and after four in all, for an open page too', async () => {
    const [idle, busy] = [await enter(), await enter()];
    await served(async (port) => {
      const open = page(port, idle);
      await open.open;
      time += DEMO_LIMITS.idleMs - MINUTE;
      // an open page that nobody uses asks too: that keeps nothing open
      open.ws.send('{"type":"ping"}');
      await until(async () => open.heard.length > 0);
      expect((await call(busy, 'GET', '/v1/me')).status).toBe(200);
      time += 2 * MINUTE;
      expect((await call(idle, 'GET', '/v1/me')).status).toBe(401);
      open.ws.send('{"type":"ping"}');
      expect(await open.closed).toBe(4001);

      const late = page(port, busy);
      await late.open;
      for (let spent = DEMO_LIMITS.idleMs + MINUTE; spent < DEMO_LIMITS.sessionMs - MINUTE; ) {
        const step = Math.min(50 * MINUTE, DEMO_LIMITS.sessionMs - MINUTE - spent);
        time += step;
        spent += step;
        expect((await call(busy, 'GET', '/v1/me')).status).toBe(200);
      }
      // what somebody writes is not sent to a page whose time is over
      const { epoch, cursor } = (await call(busy, 'GET', '/v1/sync/bootstrap')).body;
      late.ws.send(JSON.stringify({ type: 'hello', cursor, epoch }));
      late.ws.send('{"type":"ping"}');
      await until(async () => late.heard.some((h) => h.includes('pong')));
      time += MINUTE;
      expect((await call(busy, 'GET', '/v1/me')).status).toBe(401);
      late.ws.send('{"type":"ping"}');
      expect(await late.closed).toBe(4001);
    });
    const again = await call(busy, 'POST', '/v1/demo/enter');
    expect([again.status, again.body.space === busy.space]).toEqual([201, false]);
  });

  it('leaving ends it everywhere, and a restart of the server too', async () => {
    const a = await enter();
    const other = from(a, a.ip);
    expect((await call(a, 'POST', '/v1/accounts/sign-out', { accountId: (await meOf(a)).account.id })).status).toBe(200);
    expect((await call(other, 'GET', '/v1/me')).status).toBe(401);

    const b = await enter();
    const was = http;
    http = createHttp(k, null, { auth, ai: null, mcp: null, oauth: null, demoMode: Object.assign(new Demo(k, sys.cfg.adminUrl, MODE, demo.budget, { now: () => time }), { closed: false }), clientIpHeader: 'cf-connecting-ip' });
    try {
      expect((await call(b, 'GET', '/v1/me')).status).toBe(401);
    } finally {
      http = was;
    }
    expect((await call(b, 'GET', '/v1/me')).status).toBe(200);
  });
});

/* ------------------------------------------------------------------ what is open is a list */

/** Everything of a demo that is shut, by what it could carry from one visitor to another. */
const SHUT: Record<string, Array<[method: string, url: string, body?: unknown]>> = {
  'files and pictures': [['POST', `/v1/files?parent=${NOBODY}&name=a.png`], ['GET', '/v1/files/usage'], ['GET', `/v1/files/${NOBODY}`], ['POST', '/v1/files/ticket/x'], ['GET', '/v1/files/ticket/x']],
  'invites and guests': [['GET', '/v1/space/invites'], ['GET', '/v1/invites/x'], ['POST', '/v1/invites/accept', { token: 'x' }], ['POST', '/v1/join', { spaceId: NOBODY }], ['GET', '/v1/space/join-requests']],
  'other spaces': [['POST', '/v1/spaces', { name: 'Ours' }], ['POST', '/v1/accounts/active', { accountId: NOBODY }], ['PUT', '/v1/modules/tasks', { enabled: false }]],
  'tokens, MCP and OAuth': [['GET', '/v1/tokens'], ['POST', '/v1/tokens', { name: 'x', scopes: ['read'], days: 7 }], ['DELETE', `/v1/tokens/${NOBODY}`], ['PUT', '/v1/space/api-policy', { enabled: true }], ['POST', '/mcp'], ['GET', '/mcp'], ['POST', '/oauth/register'], ['POST', '/oauth/token'], ['GET', '/v1/oauth/grants'], ['GET', '/.well-known/oauth-authorization-server'], ['GET', '/v1/openapi.json']],
  'webhooks and push': [['GET', '/v1/webhooks'], ['POST', '/v1/webhooks', { url: 'https://example.com' }], ['POST', '/v1/incoming-webhooks'], ['POST', '/v1/hooks/abc'], ['POST', '/v1/push/subscribe', {}], ['GET', '/v1/push/key']],
  'mail and sign-in': [['POST', '/api/auth/email-otp/send-verification-otp', { email: 'a@example.com', type: 'sign-in' }], ['POST', '/api/auth/sign-in/email-otp', { email: 'a@example.com', otp: '000000' }], ['POST', '/api/auth/sign-in/social', {}], ['POST', '/api/auth/update-user', { name: 'x' }], ['POST', '/v1/demo/sign-in', {}], ['POST', '/v1/auth/bootstrap', {}]],
  'import and export': [['POST', '/v1/import'], ['GET', '/v1/export'], ['POST', '/v1/space/export'], ['POST', '/v1/queries/core.export']],
  AI: [['POST', '/v1/ai/ask', { question: 'hi' }], ['POST', '/v1/ai/plan', {}], ['POST', '/v1/ai/catchup', {}], ['GET', '/v1/ai/tools']],
  'what is inside': [['GET', '/internal/manifest'], ['POST', '/internal/commands/x'], ['GET', '/v1/dev/mail'], ['POST', '/v1/dev/reset-space'], ['GET', '/v1/reads'], ['GET', `/v1/entities/${NOBODY}/restricted`], ['GET', `/v1/entities/${NOBODY}/reads`]],
};

/** Everything a visitor can read without having done anything. */
async function readAll(v: Visitor): Promise<Array<[string, string]>> {
  const all = await entities(v);
  const types = [...new Set([...all.map((e) => e.type), 'core.message', 'core.discussion', 'core.inbox_item'])];
  const urls = ['/v1/me', '/v1/accounts', '/v1/sync/bootstrap', '/v1/sync/changes?since=0', ...(await meOf(v)).members.map((m: { id: string }) => `/v1/entities?owner=${m.id}`), '/v1/search?q=a', ...types.map((t) => `/v1/entities/page?type=${t}&limit=200`), ...all.slice(0, 40).map((e) => `/v1/entities/${e.id}`)];
  const out: Array<[string, string]> = [];
  for (const url of urls) out.push([url, (await call(v, 'GET', url)).text]);
  for (const t of all.filter((e) => e.type === 'tasks.task').slice(0, 20)) out.push([`activity ${t.id}`, (await call(v, 'POST', '/v1/queries/tasks.task.activity', { input: { taskId: t.id } })).text]);
  const tasks = all.filter((e) => e.type === 'tasks.task').map((e) => e.id);
  if (tasks.length) out.push(['statusSince', (await call(v, 'POST', '/v1/queries/tasks.task.statusSince', { input: { ids: tasks } })).text]);
  for (const [url, text] of out) expect([url, text.includes('"error"')]).toEqual([url, false]);
  return out;
}

/** Everything in a workspace filled at this hour that is a day without a time. */
const daysOf = async (name: string, clock: string) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(clock) });
  try {
    await seedWorkspace(k, placeOf(name), new Date('2027-01-03T12:00:00Z'));
  } finally {
    vi.useRealTimers();
  }
  const { rows } = await sys.admin.query(`select e.type, e.title, e.data::text as data from core.entity e where e.tenant_id = $1`, [placeOf(name).tenantId]);
  return rows.map((r) => `${r.type} ${r.title}: ${(r.data as string).match(/"\w+": "\d{4}-\d\d-\d\d"/g)?.toSorted().join(', ') ?? ''}`).toSorted();
};

describe('a new workspace says nothing of those who came before', () => {
  it('not when it was filled, which is when somebody else entered: its times are counted from the entry of its own visitor', async () => {
    const ready = () => until(async () => Number((await sys.admin.query(`select count(*) as n from koles_demo.workspace where claimed_at is null`)).rows[0].n) >= 2);
    await ready();
    await enter(); // somebody chooses this moment, and a workspace is filled at once
    await ready();
    await enter();
    time += 7 * MINUTE;
    const b = await enter(); // it is this one
    const { rows } = await sys.admin.query(`select created_at from core.tenant where slug = $1`, [b.space]);
    // the clock of the demo stands far behind here, so that what comes from the real one is seen
    const real = (rows[0].created_at as Date).getTime() - MINUTE;
    expect(real).toBeGreaterThan(time + 60 * MINUTE);
    let times = 0;
    const ago = new Set<number>();
    for (const [url, text] of await readAll(b))
      for (const [said] of text.matchAll(/20\d\d-\d\d-\d\d[T ]\d\d:\d\d[\d:.]*/g)) {
        const t = Date.parse(`${said.replace(' ', 'T')}Z`);
        times++;
        expect([url, said, t >= real && t <= Date.now() + MINUTE]).toEqual([url, said, false]);
        if (t > time - 60 * MINUTE && t <= time) ago.add(time - t);
      }
    expect(times).toBeGreaterThan(50);
    // one after another, a second apart: how long each took to make is not told either
    if (has('messenger')) expect(ago.size).toBeGreaterThan(5);
    for (const ms of ago) expect([ms, ms % 1000]).toEqual([ms, 0]);
  });

  it('nor by a day: it is the same plan whichever hour of the day it was filled at', async () => {
    // no zone of the world has the same today at both. A Sunday: cycles begin on Monday, so a today after midnight would make one more
    const [first, last] = [await daysOf('early', '2027-01-03T00:01:00Z'), await daysOf('late', '2027-01-03T23:59:00Z')];
    expect(last).toEqual(first);
    if (!has('tasks')) return;
    expect(first.filter((x) => x.includes('"cycleAt": "2027-01-03"')).length).toBeGreaterThan(3);
    expect(first.filter((x) => x.startsWith('tasks.cycle '))).toHaveLength(3);
  });

  it('the order of what is in it stays, and so do the days of its history', async () => {
    const v = await enter();
    const { rows } = await sys.admin.query(`select m.body, m.created_at from core.message m join core.tenant t on t.id = m.tenant_id where t.slug = $1 order by m.created_at`, [v.space]);
    if (!has('messenger')) return;
    const texts = rows.map((r) => r.body as string);
    expect(WELCOME.map((w) => texts.indexOf(w))).toEqual(WELCOME.map((_, i) => texts.indexOf(WELCOME[0]!) + i));
    expect(rows.filter((r) => (r.created_at as Date).getTime() < time - 12 * 60 * MINUTE).length).toBeGreaterThan(10);
    expect((rows.at(-1).created_at as Date).getTime()).toBeLessThan(time);
  });
});

describe('what is open is a list', () => {
  for (const [channel, all] of Object.entries(SHUT))
    it(`shut: ${channel}`, async () => {
      const v = await enter();
      for (const [method, url, body] of all) expect([method, url, await call(v, method, url, body)]).toEqual([method, url, expect.objectContaining({ status: 404, body: { error: { code: 'not_found', message: 'This is switched off in the demo.' } } })]);
    });

  it('every other address of the server is shut too, whoever asks', async () => {
    const v = await enter();
    const open = new Set(DEMO_ROUTES);
    const routes = new Set(http.app.routes.filter((r) => r.method !== 'ALL' && /^\/(v1|api|internal|mcp|oauth|\.well-known)\b/.test(r.path)).map((r) => `${r.method} ${r.path}`));
    expect(routes.size).toBeGreaterThan(40);
    for (const r of routes) {
      const [method, url] = r.split(' ') as [string, string];
      const shape = r.replace(/:\w+(\{[^}]*\})?/g, ':x');
      if ([...open].some((o) => o.replace(/:\w+/g, ':x') === shape)) continue;
      expect([r, (await call(v, method, url.replace(/:\w+(\{[^}]*\})?/g, NOBODY).replace('*', 'x'))).status]).toEqual([r, 404]);
    }
    for (const url of ['/', '/assets/x', '/anything']) for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) expect([method, url, (await call(v, method, url)).status]).toEqual([method, url, 404]);
    for (const url of ['/v1/%66iles', '/v1//files', '/V1/files', '/v1/files/', '//v1/tokens', '/v1/me/../tokens', '/v1/commands/../tokens']) expect([url, (await call(v, 'POST', url, {})).status]).toEqual([url, 404]);
  });

  it('every command and query outside the list is refused, and the list names nothing that does not exist', async () => {
    const v = await enter();
    const commands = new Set([...k.coreCommands().map(([n]) => n), ...k.localModules.flatMap((m) => Object.keys(m.commands))]);
    const queries = k.localModules.flatMap((m) => Object.keys(m.queries ?? {}));
    for (const name of DEMO_COMMANDS) if (has(name.split('.')[0]!) || (name.startsWith('core.') && name !== 'core.undo')) expect([name, commands.has(name)]).toEqual([name, true]);
    const closed = [...commands].filter((n) => !DEMO_COMMANDS.has(n));
    // those of other people, other spaces, the outside and what nobody has looked at
    for (const name of ['core.invite.create', 'core.member.setRole', 'core.domain.add', 'core.space.create', 'core.token.create', 'core.webhook.create', 'core.hook.create', 'core.import.people', 'core.account.update', 'core.file.delete', 'core.file.setTranscript', 'core.field.read']) if (commands.has(name)) expect(closed).toContain(name);
    if (has('tasks')) expect(closed).toContain('tasks.task.import');
    let n = 0;
    for (const name of closed) {
      if (++n % 60 === 0) time += 61_000;
      for (const r of [await command(v, name, {}), await call(v, 'POST', '/v1/batch', { steps: [{ command: name, input: {} }] })]) expect([name, r.status]).toEqual([name, expect.toSatisfy((s: number) => s === 403 || s === 404)]);
    }
    for (const name of queries) if (!DEMO_ROUTES.includes(`POST /v1/queries/${name}`)) expect([name, (await call(v, 'POST', `/v1/queries/${name}`, { input: {} })).status]).toEqual([name, 404]);
    // and the app is not told of any
    const told = (await meOf(v)).commands as Array<{ name: string }>;
    expect(told.length).toBeGreaterThan(3);
    for (const c of told) expect([c.name, DEMO_COMMANDS.has(c.name)]).toEqual([c.name, true]);
  });

  it('a link in a text is a link: the server asks nobody about it', async () => {
    const v = await enter();
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    const asked = vi.spyOn(globalThis, 'fetch');
    try {
      const all = await entities(v);
      const subject = all.find((e) => e.type === 'tasks.task');
      const channel = all.find((e) => e.type === 'messenger.channel' && !(e.data as { archived?: boolean }).archived);
      const body = 'https://unfurl.example.com/page ![a](https://unfurl.example.com/a.png) :party_parrot:';
      if (subject) {
        await done(v, 'tasks.task.update', { id: subject.id, description: body });
        await done(v, 'core.message.post', { subjectId: subject.id, body });
      }
      if (channel) await done(v, 'core.message.post', { discussionId: channel.data.discussionId, body });
      await new Promise((r) => setTimeout(r, 300));
      expect(asked).not.toHaveBeenCalled();
      const hosts = connect.mock.calls.map((c) => JSON.stringify(c[0]));
      expect(hosts.filter((h) => h.includes('unfurl') || h.includes('"port":443') || h.includes('"port":80'))).toEqual([]);
    } finally {
      connect.mockRestore();
      asked.mockRestore();
    }
  });
});

/* ------------------------------------------------------------------ no answer depends on another workspace */

/** One of each kind of thing a workspace has, made by its visitor or there from the start. */
type Things = Record<string, string>;
const DAY = (n: number) => new Date(time + n * 86_400_000).toISOString().slice(0, 10);

async function things(v: Visitor): Promise<Things> {
  const me = await meOf(v);
  const ids = ownIds(me.tenant.id);
  const fresh = () => ids + crypto.randomUUID().slice(13);
  const t: Things = { tenant: me.tenant.id, me: me.account.id, colleague: me.members.find((m: { id: string }) => m.id !== me.account.id).id };
  const make = async (kind: string, name: string, input: Record<string, unknown>, at = 'id') => {
    t[kind] = fresh();
    await done(v, name, { ...input, [at]: t[kind] });
  };
  if (has('tasks')) {
    await make('project', 'tasks.project.create', { name: 'One', key: 'ONE', preset: 'development', firstCycleOn: DAY(1) });
    await make('project2', 'tasks.project.create', { name: 'Two', key: 'TWO', preset: 'development', firstCycleOn: DAY(1) });
    await make('label', 'tasks.label.create', { name: 'mine' });
    await make('task', 'tasks.task.create', { title: 'zebrafish', projectId: t.project, labelIds: [t.label], recurrence: 'FREQ=DAILY', startOn: DAY(0), description: '- [ ] item' });
    await make('task2', 'tasks.task.create', { title: 'second', projectId: t.project });
    await make('loose', 'tasks.task.create', { title: 'loose' });
    await make('reminder', 'tasks.reminder.create', { taskId: t.task, remindAt: new Date(Date.now() + 86_400_000).toISOString() });
    await make('template', 'tasks.template.create', { fromTaskId: t.task2, name: 'again' });
    await make('view', 'tasks.view.create', { name: 'view', scope: 'all' });
    await make('baseline', 'tasks.baseline.take', { scope: `project:${t.project}`, taskIds: [t.task] });
    await done(v, 'tasks.dependency.add', { from: t.task, to: t.task2, type: 'blocks' });
  }
  if (has('messenger')) {
    t.discussion = fresh();
    await make('channel', 'messenger.channel.create', { discussionId: t.discussion, name: `c-${ids.slice(0, 8)}` });
    await make('other', 'messenger.channel.create', { discussionId: fresh(), name: `d-${ids.slice(0, 8)}` });
    await make('dm', 'messenger.dm.open', { discussionId: fresh(), memberIds: [t.colleague] });
    await make('decision', 'messenger.decision.record', { text: 'we do', channelId: t.channel });
    await make('decision2', 'messenger.decision.record', { text: 'we do not', channelId: t.channel });
    await make('presence', 'messenger.status.set', { text: 'here', emoji: '🙂' });
  }
  await make('talk', 'core.discussion.create', { title: 'talk' });
  t.discussion ??= t.talk!;
  await make('message', 'core.message.post', { discussionId: t.discussion, body: 'quokka' });
  await make('message2', 'core.message.post', { discussionId: t.discussion, body: 'answer', parentId: t.message });
  const link = has('tasks') ? [t.task, t.task2] : [t.message, t.message2];
  await done(v, 'core.relation.link', { type: 'core.related', fromId: link[0], toId: link[1] });
  const all = (await call(v, 'GET', '/v1/sync/bootstrap')).body as { entities: Entity[]; relations?: Array<{ id: string; fromId: string }> };
  t.relation = (await call(v, 'GET', '/v1/sync/changes?since=0')).text.match(new RegExp(`"id":"([0-9a-f-]{36})","type":"core\\.related","fromId":"${link[0]}"`))?.[1] ?? all.relations?.find((r) => r.fromId === link[0])?.id ?? '';
  for (const e of all.entities) if (['core.inbox_item', 'messenger.read_state'].includes(e.type)) t[e.type] = e.id;
  const project = all.entities.find((e) => e.id === t.project)?.data as { statuses?: Array<{ id: string }>; cadenceId?: string } | undefined;
  if (project) {
    t.status = project.statuses![0]!.id;
    t.status2 = project.statuses![1]!.id;
    t.cadence = project.cadenceId ?? all.entities.find((e) => e.type === 'tasks.cadence')?.id ?? '';
    t.cycle = all.entities.find((e) => e.type === 'tasks.cycle' && e.data.cadenceId === t.cadence)?.id ?? '';
  }
  t.tx = (await call(v, 'POST', '/v1/batch', { txId: fresh(), steps: [{ command: 'core.message.react', input: { id: t.message, emoji: '👍' } }] })).body.txId;
  for (const [kind, id] of Object.entries(t)) expect([kind, id]).toEqual([kind, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  return t;
}

/** What has to be done before these can be. */
const FIRST: Record<string, string> = { 'core.discussion.restore': 'core.discussion.archive', 'core.message.restore': 'core.message.delete', 'tasks.task.purge': 'tasks.task.delete' };
/** These take one or the other. */
const EITHER: Record<string, string[][]> = {
  'core.message.post': [['subjectId'], ['discussionId', 'parentId']],
  'core.discussion.create': [['title', 'audience'], ['subjectId']],
  'tasks.project.setWorkflow': [['remap']],
  'tasks.task.update': [['labelIds'], ['addLabelIds', 'removeLabelIds']],
  'tasks.cadence.update': [['projectId'], ['cadenceId']],
};

/** An input for every open command that names something, right but for the one id that is put in its place. */
function inputs(t: Things): Record<string, Record<string, unknown>> {
  const query = { assignees: [t.me], labels: [t.label], projects: [t.project], cycles: [t.cycle] };
  const all: Record<string, Record<string, unknown>> = {
    'core.discussion.create': { id: NOBODY, subjectId: t.loose ?? t.decision, title: 'x', audience: [t.me] },
    'core.discussion.update': { id: t.talk, audience: [t.me] },
    'core.discussion.archive': { id: t.talk },
    'core.discussion.restore': { id: t.talk },
    'core.message.post': { id: NOBODY, discussionId: t.discussion, subjectId: t.task ?? t.decision2, body: 'x', parentId: t.message, mentions: [t.colleague] },
    'core.message.edit': { id: t.message, body: 'quokka 2', mentions: [t.colleague] },
    'core.message.delete': { id: t.message2 },
    'core.message.restore': { id: t.message2 },
    'core.message.react': { id: t.message, emoji: '👀' },
    'core.message.unreact': { id: t.message, emoji: '👀' },
    'core.inbox.done': { id: t['core.inbox_item'] ?? t.message },
    'core.inbox.later': { id: t['core.inbox_item'] ?? t.message, preset: 'in3h' },
    'core.inbox.restore': { id: t['core.inbox_item'] ?? t.message },
    'core.relation.link': { type: 'core.related', fromId: t.message, toId: t.message2 },
    'core.relation.unlink': { id: t.relation },

    'messenger.channel.create': { id: NOBODY, discussionId: NOBODY, name: 'new-one', memberIds: [t.colleague] },
    'messenger.channel.update': { id: t.channel, topic: 'x' },
    'messenger.channel.setMode': { id: t.channel, mode: 'chat' },
    'messenger.channel.archive': { id: t.channel },
    'messenger.channel.restore': { id: t.channel },
    'messenger.channel.join': { id: t.channel },
    'messenger.channel.leave': { id: t.channel },
    'messenger.dm.open': { id: NOBODY, discussionId: NOBODY, memberIds: [t.colleague] },
    'messenger.member.add': { id: t.channel, accountId: t.colleague },
    'messenger.member.remove': { id: t.channel, accountId: t.colleague },
    'messenger.read.mark': { channelId: t.channel },
    'messenger.read.topic': { channelId: t.channel, messageId: t.message },
    'messenger.topic.setTitle': { id: NOBODY, channelId: t.channel, messageId: t.message, title: 'x' },
    'messenger.status.set': { id: NOBODY, text: 'x' },
    'messenger.message.forward': { id: NOBODY, forwardId: NOBODY, sourceId: t.message, channelId: t.other },
    'messenger.sidebar.arrange': { id: NOBODY, starred: [t.channel], channelOrder: [t.channel] },
    'messenger.decision.record': { id: NOBODY, text: 'x', decidedBy: [t.me], sourceMessageId: t.message, channelId: t.channel, projectId: t.project ?? NOBODY, supersedes: t.decision },
    'messenger.decision.update': { id: t.decision, decidedBy: [t.me], projectId: t.project ?? NOBODY },
    'messenger.decision.supersede': { id: t.decision, byId: t.decision2 },
    'messenger.object.read': { discussionId: t.discussion },

    'tasks.project.create': { id: NOBODY, name: 'x', memberIds: [t.colleague] },
    'tasks.project.update': { id: t.project, memberIds: [t.colleague] },
    'tasks.project.setWorkflow': { id: t.project2, statuses: [{ id: NOBODY, name: 'a', category: 'todo' }, { name: 'b', category: 'doing' }, { name: 'c', category: 'done' }, { name: 'd', category: 'cancelled' }], remap: { [NOBODY]: NOBODY } },
    'tasks.project.duplicate': { id: t.project2, newId: NOBODY },
    'tasks.project.delete': { id: t.project2 },
    'tasks.project.restore': { id: t.project2 },
    'tasks.project.shareCadence': { projectId: t.project, withProjectId: t.project2 },
    'tasks.task.create': { id: NOBODY, title: 'x', projectId: t.project, parentId: t.task2, statusId: t.status, assigneeId: t.colleague, labelIds: [t.label], cycleId: t.cycle, fromTemplate: t.template, sourceMessageId: t.message },
    'tasks.task.update': { id: t.task2, projectId: t.project, parentId: t.task, watcherIds: [t.me], statusId: t.status, assigneeId: t.colleague, labelIds: [t.label], cycleId: t.cycle, addLabelIds: [t.label], removeLabelIds: [t.label] },
    'tasks.task.check': { id: t.task, text: 'item', line: 0, done: true },
    'tasks.task.complete': { id: t.task2, done: true },
    'tasks.task.skip': { id: t.task },
    'tasks.task.delete': { id: t.loose },
    'tasks.task.restore': { id: t.loose },
    'tasks.task.purge': { id: t.loose },
    'tasks.task.duplicate': { id: t.task2, newId: NOBODY },
    'tasks.task.markDuplicate': { id: t.loose, of: t.task },
    'tasks.task.follow': { id: t.task, on: true },
    'tasks.task.discard': { id: t.loose },
    'tasks.task.linkMessage': { taskId: t.task, messageId: t.message },
    'tasks.task.unlinkMessage': { taskId: t.task, messageId: t.message },
    'tasks.dependency.add': { from: t.loose, to: t.task2, type: 'relates' },
    'tasks.dependency.remove': { from: t.task, to: t.task2, type: 'blocks' },
    'tasks.label.create': { id: NOBODY, name: 'new' },
    'tasks.label.update': { id: t.label, name: 'mine' },
    'tasks.label.delete': { id: t.label },
    'tasks.label.restore': { id: t.label },
    'tasks.reminder.create': { id: NOBODY, taskId: t.task, remindAt: '2099-01-01T00:00:00Z' },
    'tasks.reminder.delete': { id: t.reminder },
    'tasks.reminder.restore': { id: t.reminder },
    'tasks.template.create': { id: NOBODY, fromTaskId: t.task2, name: 'x' },
    'tasks.template.update': { id: t.template, labelIds: [t.label], projectId: t.project },
    'tasks.template.delete': { id: t.template },
    'tasks.template.restore': { id: t.template },
    'tasks.template.apply': { id: t.template, newId: NOBODY, overrides: { projectId: t.project } },
    'tasks.view.create': { id: NOBODY, name: 'x', scope: t.project, query, sharedProjectId: t.project },
    'tasks.view.update': { id: t.view, scope: t.project, query, sharedProjectId: t.project },
    'tasks.view.delete': { id: t.view },
    'tasks.view.restore': { id: t.view },
    'tasks.baseline.take': { id: NOBODY, scope: `project:${t.project}`, taskIds: [t.task] },
    'tasks.baseline.delete': { id: t.baseline },
    'tasks.baseline.restore': { id: t.baseline },
    'tasks.cadence.update': { projectId: t.project, cadenceId: t.cadence, weeks: 2 },
    'tasks.cycle.update': { id: t.cycle, goal: 'x', capacity: { [t.me!]: 3 } },
  };
  return Object.fromEntries(Object.entries(all).filter(([name]) => name.startsWith('core.') || has(name.split('.')[0]!)));
}

type Path = Array<string | number>;
/** Where an input has an id: in a value, in a key, or inside a longer word. */
function idsIn(v: unknown, at: Path = []): Path[] {
  if (typeof v === 'string') return /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/.test(v) ? [at] : [];
  if (!v || typeof v !== 'object') return [];
  return Object.entries(v).flatMap(([key, x]) => [...(/^[0-9a-f-]{36}$/.test(key) ? [[...at, `key:${key}`]] : []), ...idsIn(x, [...at, key])]);
}
function put(v: unknown, [key, ...rest]: Path, id: string): unknown {
  if (key === undefined) return (v as string).replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/, id);
  if (Array.isArray(v)) return v.map((x, i) => (String(i) === String(key) ? put(x, rest, id) : x));
  const renamed = /^key:(.*)$/.exec(String(key))?.[1];
  return Object.fromEntries(Object.entries(v as object).map(([name, x]) => (name === renamed ? [id, x] : name === String(key) ? [name, put(x, rest, id)] : [name, x])));
}
const shape = (p: Path) => p.map((x) => (/^(\d+|[0-9a-f-]{36}|key:.*)$/.test(String(x)) ? '*' : x)).join('.');
/** Every id in the input's schema, in the same words as `idsIn`: an input that leaves one out tests nothing about it. */
// oxlint-disable-next-line typescript/no-explicit-any -- a JSON schema
function idsOf(s: any, at = ''): string[] {
  if (!s || typeof s !== 'object') return [];
  const deeper = (x: unknown, key: string) => idsOf(x, at ? `${at}.${key}` : key);
  return [
    ...(s.format === 'uuid' ? [at] : []),
    ...Object.entries(s.properties ?? {}).flatMap(([key, x]) => deeper(x, key)),
    ...(s.items ? deeper(s.items, '*') : []),
    ...(typeof s.additionalProperties === 'object' ? deeper(s.additionalProperties, '*') : []),
    ...['anyOf', 'oneOf', 'allOf'].flatMap((key) => (s[key] ?? []).flatMap((x: unknown) => idsOf(x, at))),
  ];
}

/** An answer without what differs from one call to the next: the ids in it, numbers and times. */
const plain = (r: Answer) => `${r.status} ${r.text.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, '<id>').replace(/"\d{4}-\d\d-\d\d(?:T[^"]*)?"/g, '<time>').replace(/\d+(?:\.\d+)?/g, '#')}`;

describe('no answer depends on what is in another workspace', () => {
  let a: Visitor;
  let b: Visitor;
  let theirs: Things;
  let mine: Things;
  let before: string;
  const state = async (v: Visitor) => JSON.stringify((await entities(v)).toSorted((x, y) => x.id.localeCompare(y.id)));
  let asked = 0;
  /** Like a visitor with time: a minute passes before they have asked too much. `cost` — how many commands it is. */
  const patient = async (fn: () => Promise<Answer>, cost = 1) => {
    asked += cost;
    if (asked > 60) {
      asked = 0;
      time += 61_000;
      demo.budget.clear();
      await call(a, 'GET', '/v1/me');
    }
    const r = await fn();
    expect(r.status).not.toBe(429);
    return r;
  };
  beforeAll(async () => {
    a = await enter();
    b = await enter();
    // one of each way an id is kept: what a command names is refused before anyone looks what kind of thing it is
    const all = await things(a);
    theirs = Object.fromEntries(Object.entries(all).filter(([kind]) => ['tenant', 'me', 'task', 'project', 'label', 'status', 'discussion', 'channel', 'message', 'relation', 'tx', 'core.inbox_item', 'messenger.read_state'].includes(kind)));
    mine = await things(b);
    before = await state(a);
  });

  it('every id of a workspace begins as it does; nobody else has one that does', async () => {
    const [x, y] = [ownIds(theirs.tenant!), ownIds(mine.tenant!)];
    expect(x).not.toBe(y);
    expect([(await meOf(a)).demo.ids, (await meOf(b)).demo.ids]).toEqual([x, y]);
    const { rows } = await sys.admin.query(`select tenant_id as t, id from core.entity where left(id::text, 13) in (select left(id::text, 13) from core.tenant) and left(id::text, 13) <> left(tenant_id::text, 13)`);
    expect(rows).toEqual([]);
  });

  it('every open command that takes an id is tried below, with all of its ids', () => {
    const tried = inputs(mine);
    const schemas = new Map<string, unknown>([...k.coreCommands().map(([n, c]) => [n, c.input] as const), ...k.localModules.flatMap((m) => Object.entries(m.commands).map(([n, c]) => [n, c.input] as const))]);
    for (const name of DEMO_COMMANDS) {
      const input = schemas.get(name);
      if (!input) continue;
      const ids = [...new Set(idsOf(input instanceof z.ZodType ? z.toJSONSchema(input, { unrepresentable: 'any', io: 'input' }) : input))].toSorted();
      const here = new Set(idsIn(tried[name]).map(shape));
      expect([name, ids.filter((p) => !here.has(p))]).toEqual([name, []]);
    }
  });

  it('the inputs are right: with ids of one’s own the commands are carried out', async () => {
    const v = await enter();
    const t = await things(v);
    const own = (id: string) => (id === NOBODY ? ownIds(t.tenant!) + crypto.randomUUID().slice(13) : id);
    const refused: string[] = [];
    for (const [name, input] of Object.entries(inputs(t))) {
      if (name.startsWith('core.inbox.') && !t['core.inbox_item']) continue; // the mention at the start is the messenger's
      const all = (EITHER[name] ?? [[]]).map((without) => Object.fromEntries(Object.entries(input).filter(([key]) => !without.includes(key) && (key !== 'projectId' || has('tasks')))));
      for (const one of all) {
        // and taken back, so that the next finds everything as it was
        const ready = idsIn(one).reduce<unknown>((x, p) => put(x, p, own(String(p.reduce<unknown>((y, key) => (y as Record<string, unknown>)?.[key], one)).match(/[0-9a-f-]{36}/)?.[0] ?? NOBODY)), one);
        const steps = [...(FIRST[name] ? [{ command: FIRST[name], input: inputs(t)[FIRST[name]] }] : []), { command: name, input: ready }, { command: 'core.message.edit', input: { id: t.task ?? t.talk, body: 'x' } }];
        const r = await patient(() => call(v, 'POST', '/v1/batch', { steps }), steps.length);
        if (r.body.error?.details?.step !== steps.length - 1) refused.push(`${name}: ${r.body.error?.message}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('an id that somebody else has is answered like one that nobody has, in every command', async () => {
    const differ: string[] = [];
    for (const [name, input] of Object.entries(inputs(mine))) {
      for (const p of idsIn(input)) {
        // what is asked for does not exist, and then it exists somewhere else
        const nobody = plain(await patient(() => command(b, name, put(input, p, crypto.randomUUID()))));
        expect([name, p, nobody]).toEqual([name, p, expect.stringMatching(/^400 .*There is nothing with this id in the workspace/)]);
        for (const [kind, id] of Object.entries(theirs)) {
          const got = plain(await patient(() => command(b, name, put(input, p, id))));
          if (got !== nobody) differ.push(`${name} ${p.join('.')} = their ${kind}:\n  ${got.slice(0, 200)}\n  ${nobody.slice(0, 200)}`);
        }
      }
    }
    expect(differ).toEqual([]);
  }, 120_000);

  it('nor in a batch, an undo, a query, a page or a search', async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- one of the ways below
    const batch = (id: string) => call(b, 'POST', '/v1/batch', { txId: id, steps: [{ command: 'core.message.react', input: { id: mine.message, emoji: '🎉' } }] });
    const ways: Array<(id: string) => Promise<Answer>> = [
      batch,
      (id) => call(b, 'POST', '/v1/undo', { txId: id }),
      (id) => call(b, 'POST', '/v1/accounts/sign-out', { accountId: id }),
      (id) => call(b, 'GET', `/v1/entities/${id}`),
      (id) => call(b, 'GET', `/v1/messages/${id}/revisions`),
      (id) => call(b, 'GET', `/v1/entities?owner=${id}`),
      ...['aclRef', 'parent', 'before'].map((q) => (id: string) => call(b, 'GET', `/v1/entities/page?type=core.message&${q}=${id}`)),
      (id) => call(b, 'GET', `/v1/search?q=${id}`),
      (id) => call(b, 'GET', '/v1/me', undefined, { 'x-koles-account': id }),
      ...(has('tasks') ? [(id: string) => call(b, 'POST', '/v1/queries/tasks.task.activity', { input: { taskId: id } }), (id: string) => call(b, 'POST', '/v1/queries/tasks.task.statusSince', { input: { ids: [id] } })] : []),
    ];
    for (const [i, way] of ways.entries()) {
      const nobody = plain(await patient(() => way(crypto.randomUUID())));
      for (const [kind, id] of Object.entries(theirs)) expect([i, kind, plain(await patient(() => way(id)))]).toEqual([i, kind, nobody]);
    }
    expect((await batch(crypto.randomUUID())).body.error.message).toContain('begins with');
  });

  it('nothing of it is found, listed or named: no text, no person, no space', async () => {
    const [x, y] = [await meOf(a), await meOf(b)];
    expect(y.members.map((m: { id: string }) => m.id)).not.toContain(x.account.id);
    expect(y.spaces.map((s: { slug: string }) => s.slug)).toEqual([b.space]);
    for (const q of ['quokka', ...(has('tasks') ? ['zebrafish'] : [])]) {
      const [found, other] = [(await call(a, 'GET', `/v1/search?q=${q}`)).body.results, (await call(b, 'GET', `/v1/search?q=${q}`)).body.results] as [Entity[], Entity[]];
      expect(found.length).toBeGreaterThan(0);
      for (const r of other) expect(found.map((f) => f.id)).not.toContain(r.id);
    }
    if (has('tasks')) {
      await done(a, 'tasks.project.create', { name: 'Hidden', key: 'HIDE' });
      const key = (r: Answer) => [r.status, r.body];
      expect(key(await call(b, 'POST', '/v1/queries/tasks.task.byKey', { input: { key: 'HIDE-1' } }))).toEqual(key(await call(b, 'POST', '/v1/queries/tasks.task.byKey', { input: { key: 'NONE-1' } })));
      before = await state(a);
    }
    for (const space of [a.space, 'no-such-space']) expect((await call({ ...b, space }, 'GET', '/v1/sync/bootstrap')).body.error).toMatchObject({ code: 'not_a_member' });
    await served(async (port) => {
      const closed = [await page(port, b, a.space).closed, await page(port, b, 'no-such-space').closed];
      expect(closed).toEqual([4001, 4001]);
    });
  });

  it('a name of somebody else in a text reaches nobody, and after all this the first workspace is as it was', async () => {
    const inbox = async () => (await entities(a)).filter((e) => e.type === 'core.inbox_item').length;
    const was = await inbox();
    const post = { discussionId: mine.discussion, body: `@${theirs.me} ${theirs.message} hello` };
    expect((await command(b, 'core.message.post', { ...post, mentions: [theirs.me] })).status).toBe(400);
    await done(b, 'core.message.post', post);
    await new Promise((r) => setTimeout(r, 500));
    expect(await inbox()).toBe(was);
    expect(await state(a)).toBe(before);
    const all = Object.values(theirs);
    const { rows } = await sys.admin.query(`select count(*)::int as n from core.membership where account_id = any($1::uuid[]) and tenant_id <> $2`, [all, theirs.tenant]);
    expect(rows[0].n).toBe(0);
  });
});
