/**
 * The first administrator of a server without a mail server or without KOLES_ADMIN_EMAIL (ADR 0026): the link works while nobody has an account, once, for
 * an hour; wrong, late and used links get one answer; the token is never in an answer or in the database; codes are refused to
 * everyone alike, and nobody is asked for a code the server cannot send. A fresh database, no seed, no KOLES_DEV.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuth, createHttp, DevMailer, hasPeople, issueSetupToken, Kernel, mayRegister, NoMailer, setupNotice, setupOpen, SETUP_TTL_MS, waitForDb, type HttpOptions } from '../src/index.ts';
import { boot, Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let k: Kernel;
const closers: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  sys = await boot('koles_test_bootstrap', [], { seed: false, events: false });
  k = new Kernel({ db: sys.db, modules: [], mailer: new NoMailer(), publicUrl: 'https://koles.example.com' });
});
afterAll(async () => {
  for (const c of closers) await c();
  await sys?.close();
});
beforeEach(() => sys.admin.query(`delete from core.membership; delete from core.account where kind = 'person'; delete from core.bootstrap_token`));

const from = (ip: string) => ({ 'x-forwarded-for': ip });
const viaFly = (client: string, i: number) => ({ 'fly-client-ip': client, 'x-forwarded-for': `10.0.0.${i}` });
const GOOD = { email: 'Owner@Corp.test', name: 'Olga Owner', space: 'Corp' };

function server(opts: Partial<HttpOptions> & { adminEmail?: string; mail?: boolean; mode?: 'open' | 'invite_only'; mailer?: DevMailer } = {}) {
  const mail = opts.mail ?? false;
  const adminEmail = opts.adminEmail ?? null;
  const auth = createAuth({ kernel: k, mailer: opts.mailer ?? k.mailer, publicUrl: k.publicUrl, secret: 's'.repeat(32), mail, registration: { mode: opts.mode ?? 'invite_only', adminEmail }, codeLimits: null });
  closers.push(() => auth.close());
  const http = createHttp(k, null, { auth, ai: null, setup: auth.setupLink ? { adminEmail } : null, trustProxy: true, ...opts });
  const call = async (method: string, path: string, body?: unknown, jar?: Jar, headers: Record<string, string> = {}) => {
    const res = await http.app.request(path, { method, headers: { origin: k.publicUrl, 'content-type': 'application/json', ...(jar?.header && { cookie: jar.header }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    jar?.take(res);
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
  };
  return { call, setup: (token: string, over: object = {}, jar?: Jar, headers?: Record<string, string>) => call('POST', '/v1/auth/bootstrap', { token, ...GOOD, ...over }, jar, headers) };
}

describe('the setup link', () => {
  it('nobody has an account: the link makes the first administrator, signed in, the owner of the first space', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    expect(token).toMatch(/^[\w-]{43}$/);
    expect((await web.call('GET', '/v1/auth-config')).body).toMatchObject({ emailCode: false, setup: { email: 'ask' } });

    const jar = new Jar();
    const r = await web.setup(token, {}, jar);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ user: { id: expect.any(String), email: 'owner@corp.test' }, space: { slug: 'corp', name: 'Corp' } });
    expect(r.headers.get('cache-control')).toBe('no-store');

    const me = await web.call('GET', '/v1/me', undefined, jar);
    expect(me.body.account).toMatchObject({ email: 'owner@corp.test', name: 'Olga Owner', emailVerified: true });
    expect(me.body.spaces).toMatchObject([{ slug: 'corp', kind: 'team', role: 'owner' }]);
    expect((await web.call('GET', '/v1/auth-config')).body.setup).toBeUndefined();
  });

  it('works once: the second try fails, for another address too', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    expect((await web.setup(token)).status).toBe(201);
    const second = await web.setup(token, { email: 'thief@corp.test' });
    expect([second.status, second.body.error.code]).toEqual([403, 'forbidden']);
    expect((await sys.admin.query(`select count(*)::int as n from core.account where kind = 'person'`)).rows[0].n).toBe(1);
  });

  it('ten at the same moment: one wins', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => web.setup(token, { email: `p${i}@corp.test` }, undefined, { 'x-forwarded-for': `198.51.100.${i}` })));
    expect(all.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([201, ...Array.from({ length: 9 }, () => 403)]);
    expect((await sys.admin.query(`select count(*)::int as n from core.account where kind = 'person'`)).rows[0].n).toBe(1);
  });

  it('somebody has an account: no new link, and one printed earlier is dead', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    await sys.admin.query(`insert into core.account (id, email, name) values (gen_random_uuid(), 'first@corp.test', 'First')`);
    expect(await setupOpen(k)).toBe(false);
    expect((await web.setup(token)).status).toBe(403);
    expect(await issueSetupToken(k)).toBeNull();
  });

  it('wrong, late and replaced links get the same answer as a used one', async () => {
    let now = Date.now();
    const web = server({ now: () => now });
    const none = await web.setup('x'.repeat(43)); // no link was ever made
    const old = (await issueSetupToken(k, now))!;
    const token = (await issueSetupToken(k, now))!; // a restart
    const replaced = await web.setup(old);
    const wrong = await web.setup(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`);
    now += SETUP_TTL_MS + 1000;
    const late = await web.setup(token);
    for (const r of [none, replaced, wrong, late]) expect([r.status, r.text]).toEqual([403, none.text]);
    expect(await hasPeople(k)).toBe(false);
    // the sign-in screen goes on sending people to the log: a form for a code would help nobody
    expect((await web.call('GET', '/v1/auth-config')).body.setup).toEqual({ email: 'ask', expired: true });
  });

  it('a mistake in the form does not use the link up', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    for (const over of [{ email: 'nobody' }, { email: undefined }, { name: ' ' }, { space: '' }, { name: 'a\nb' }, { email: 'system@koles.invalid' }]) expect((await web.setup(token, over)).status).toBe(400);
    expect((await web.setup(token)).status).toBe(201);
  });

  it('KOLES_ADMIN_EMAIL is the address, whatever the form says', async () => {
    const web = server({ adminEmail: 'boss@corp.test' });
    const token = (await issueSetupToken(k))!;
    const config = await web.call('GET', '/v1/auth-config');
    expect(config.body.setup).toEqual({ email: 'fixed' });
    expect(config.text).not.toContain('boss@');
    // without the link a right guess and a wrong one get the same answer
    const guesses = [await web.setup('guess', { email: 'boss@corp.test' }), await web.setup('guess', { email: 'other@corp.test' })];
    expect(guesses.map((r) => r.status)).toEqual([403, 403]);
    expect(guesses[0]!.text).toBe(guesses[1]!.text);
    expect((await web.setup(token)).status).toBe(400);
    expect((await web.setup(token, { email: undefined })).body.user.email).toBe('boss@corp.test');
  });

  it('guessing is limited per client address, and does not shut out the one who has the link', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    for (let i = 0; i < 10; i++) expect((await web.setup('guess', {}, undefined, from('203.0.113.7'))).status).toBe(403);
    const limited = await web.setup('guess', {}, undefined, from('203.0.113.7'));
    expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '900']);
    expect((await web.setup('guess', {}, undefined, from('203.0.113.8'))).status).toBe(403);
    // a proxy that hides the clients makes them one address
    expect((await web.setup(token, {}, undefined, from('203.0.113.7'))).status).toBe(201);
  });

  it('behind a platform that names the client in a header of its own, that header counts and X-Forwarded-For does not', async () => {
    const web = server({ clientIpHeader: 'fly-client-ip', trustProxy: false });
    for (let i = 0; i < 10; i++) await web.setup('guess', {}, undefined, viaFly('203.0.113.7', i));
    expect((await web.setup('guess', {}, undefined, viaFly('203.0.113.7', 99))).status).toBe(429);
    expect((await web.setup('guess', {}, undefined, viaFly('203.0.113.8', 99))).status).toBe(403);
  });

  it('the token is in the printed link only: not in an answer, not in the database', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    expect(setupNotice(k.publicUrl, token)).toContain(`https://koles.example.com/setup#token=${token}`);
    const row = JSON.stringify((await sys.admin.query(`select * from core.bootstrap_token`)).rows);
    expect(row).not.toContain(token);
    const answers = [await web.call('GET', '/v1/auth-config'), await web.setup('wrong'), await web.setup(token, { name: '' }), await web.setup(token), await web.setup(token)];
    expect(answers.map((r) => r.status)).toEqual([200, 403, 400, 201, 403]);
    for (const r of answers) expect(r.text).not.toContain(token);
  });

  it('a page of another site cannot use it; a server with mail and KOLES_ADMIN_EMAIL has no such endpoint', async () => {
    const token = (await issueSetupToken(k))!;
    expect((await server().setup(token, {}, undefined, { origin: 'https://evil.example' })).body.error.message).toMatch(/another site/);
    expect((await server({ mail: true, adminEmail: 'boss@corp.test' }).setup(token)).status).toBe(404);
  });
});

describe('a server without mail', () => {
  it('codes are refused to everyone alike, and the first stranger does not get the server', async () => {
    const web = server();
    const token = (await issueSetupToken(k))!;
    const ask = (email: string) => web.call('POST', '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
    const stranger = await ask('stranger@corp.test');
    expect(stranger.status).toBe(503);
    expect(await mayRegister(k, { mode: 'invite_only', adminEmail: null }, 'stranger@corp.test')).toBe(false);
    await web.setup(token);
    expect((await ask('owner@corp.test')).text).toBe(stranger.text);
  });

  it('nobody is asked for a code it cannot send: a team space opens after 7 days, a token is created after one', async () => {
    let now = Date.now();
    const options = { now: () => now };
    const web = server(options);
    const jar = new Jar();
    const { slug } = (await web.setup((await issueSetupToken(k, now))!, {}, jar)).body.space;
    now += 8 * 86_400_000;
    const inCorp = { 'x-koles-space': slug as string };
    expect((await web.call('GET', '/v1/me', undefined, jar, inCorp)).status).toBe(200);
    expect((await web.call('POST', '/v1/tokens', { name: 'agent' }, jar, inCorp)).status).toBe(201);
    // once there is a mail server the checks are back
    const withMail = server({ ...options, mail: true });
    expect((await withMail.call('GET', '/v1/me', undefined, jar, inCorp)).body.error.code).toBe('reauth_required');
  });
});

const send = (web: ReturnType<typeof server>, email: string) => web.call('POST', '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
const enter = (web: ReturnType<typeof server>, email: string, box: DevMailer) => web.call('POST', '/api/auth/sign-in/email-otp', { email, otp: /code is (\d{6})/.exec(box.inbox(email)[0]?.text ?? '')?.[1] ?? '000000' });

describe('a server with mail but without KOLES_ADMIN_EMAIL', () => {
  it.each(['invite_only', 'open'] as const)('%s: the first to ask for a code gets neither a letter nor the server; the link does it, and then codes work', async (mode) => {
    const mailer = new DevMailer();
    const web = server({ mail: true, mode, mailer });
    const token = (await issueSetupToken(k))!;
    expect((await web.call('GET', '/v1/auth-config')).body).toMatchObject({ emailCode: true, setup: { email: 'ask' } });
    expect((await send(web, 'first@corp.test')).status).toBe(200); // the answer everybody gets
    expect(mailer.inbox('first@corp.test')).toEqual([]);
    expect((await enter(web, 'first@corp.test', mailer)).status).not.toBe(200);
    expect(await hasPeople(k)).toBe(false);

    expect((await web.setup(token)).status).toBe(201);
    expect((await web.setup(token, { email: 'thief@corp.test' })).status).toBe(403);
    expect((await web.call('GET', '/v1/auth-config')).body.setup).toBeUndefined();
    await send(web, 'owner@corp.test');
    expect((await enter(web, 'owner@corp.test', mailer)).status).toBe(200);
    expect(await mayRegister(k, { mode, adminEmail: null }, 'later@corp.test')).toBe(mode === 'open');
  });

  it('with KOLES_ADMIN_EMAIL that address signs in with a code and there is no link', async () => {
    const mailer = new DevMailer();
    const web = server({ mail: true, adminEmail: 'boss@corp.test', mailer });
    await send(web, 'boss@corp.test');
    expect((await enter(web, 'boss@corp.test', mailer)).status).toBe(200);
  });

  it('one more reason to register (a Pro build’s SSO) counts only after the server has its first account, and only for whom it names', async () => {
    const reg = { mode: 'invite_only' as const, adminEmail: null, also: (email: string) => Promise.resolve(email === 'sso@corp.test') };
    expect(await mayRegister(k, reg, 'sso@corp.test')).toBe(false);
    expect((await server().setup((await issueSetupToken(k))!)).status).toBe(201);
    expect(await mayRegister(k, reg, 'sso@corp.test')).toBe(true);
    expect(await mayRegister(k, reg, 'other@corp.test')).toBe(false);
  });

  it('development mode alone lets the first person in without the link', async () => {
    expect(await mayRegister(k, { mode: 'open', adminEmail: null, freeFirst: true }, 'dev@corp.test')).toBe(true);
    expect(await mayRegister(k, { mode: 'open', adminEmail: null }, 'dev@corp.test')).toBe(false);
  });

  it('the notice says why there is a link', () => {
    expect(setupNotice(k.publicUrl, 't')).toContain('no mail server');
    expect(setupNotice(k.publicUrl, 't', true)).toContain('KOLES_ADMIN_EMAIL is not set');
  });
});

describe('a database that starts later than the server', () => {
  it('is waited for; a wrong one is not', async () => {
    const waits: string[] = [];
    const closed = 'postgres://postgres@127.0.0.1:1/koles';
    await expect(waitForDb(closed, { ms: 60, every: 20, onWait: (w) => waits.push(w) })).rejects.toThrow(/ECONNREFUSED/);
    expect(waits).toEqual(['ECONNREFUSED']); // said once
    await waitForDb(sys.cfg.adminUrl);
    const missing = new URL(sys.cfg.adminUrl);
    missing.pathname = '/koles_no_such_database';
    const at = Date.now();
    await expect(waitForDb(missing.href)).rejects.toThrow(/does not exist/);
    expect(Date.now() - at).toBeLessThan(5000);
  });
});
