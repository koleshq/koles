/**
 * Identity and spaces (ADR 0012, ADR 0016 §8): sign-in by email code through Better Auth, the space from
 * `x-koles-space` checked against membership, the personal-space rule, invites, roles, device sessions.
 * Every request goes through the real HTTP surface with a cookie jar, the code comes from the dev mailbox.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actionsOf, createAuth, createHttp, DEV, DEV_EMAIL, Kernel, MAX_DEVICE_SESSIONS, OTP_ATTEMPTS, baseSlug, domainRefusal, isPublicDomain, normalizeDomain } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;

beforeAll(async () => {
  sys = await boot('koles_test_identity', [probe], { events: false });
  web = client(sys.k);
});
afterAll(async () => {
  await web?.close();
  await sys?.close();
});

const invite = async (jar: Jar, space: string, email: string, role = 'member') => web.json(jar, 'POST', '/v1/commands/core.invite.create', { input: { email, role } }, space);
const tokenIn = (email: string) => /\/invite\/([\w-]+)/.exec(web.mailbox.inbox(email)[0]?.text ?? '')?.[1];

describe('sign-in by email code', () => {
  it('the code from the letter gives a session cookie; /v1/me knows the account and its spaces with roles', async () => {
    const jar = await web.signIn(DEV_EMAIL.alex);
    expect(jar.names().some((n) => n.startsWith('koles.session_token'))).toBe(true);
    const letter = web.mailbox.inbox(DEV_EMAIL.alex)[0]!;
    expect(letter.text).toMatch(/code is \d{6}\b/);
    expect(letter.text).toContain(`${sys.k.publicUrl}/login#email=${encodeURIComponent(DEV_EMAIL.alex)}&code=`); // the secondary link
    const me = await web.json(jar, 'GET', '/v1/me');
    expect(me.status).toBe(200);
    expect(me.body.account).toMatchObject({ id: DEV.alex, email: DEV_EMAIL.alex, emailVerified: true });
    expect(me.body.spaces).toEqual([{ id: DEV.acme, slug: 'acme', name: 'Acme', kind: 'team', role: 'owner' }]);
    const inAcme = await web.json(jar, 'GET', '/v1/me', undefined, 'acme');
    expect(inAcme.body).toMatchObject({ role: 'owner', tenant: { slug: 'acme' }, enabled: ['probe'] });
    expect(inAcme.body.members.map((m: { email: string; role: string }) => `${m.email}:${m.role}`)).toEqual([`${DEV_EMAIL.alex}:owner`, `${DEV_EMAIL.maria}:member`]);
    // a member's time zone (the profile shows their local time, W2): the zone their browser last reported, or null
    for (const m of inAcme.body.members as Array<{ timeZone?: unknown }>) expect(m.timeZone === null || typeof m.timeZone === 'string').toBe(true);
  });

  it('sessions last 30 days (sliding); the sign-in tables are global and closed to module roles; invites are tenant-isolated', async () => {
    await web.signIn(DEV_EMAIL.maria);
    const left = Number((await sys.admin.query(`select extract(epoch from max(expires_at) - now()) as s from core.session where account_id = $1`, [DEV.maria])).rows[0].s);
    expect(left / 86400).toBeGreaterThan(29.9);
    expect(left / 86400).toBeLessThanOrEqual(30);
    const cols = (await sys.admin.query(`select table_name from information_schema.columns where table_schema = 'core' and column_name = 'tenant_id' and table_name = any($1)`, [['account', 'auth_identity', 'session', 'verification']])).rows;
    expect(cols).toEqual([]);
    const inv = (await sys.admin.query(`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'core.invite'::regclass`)).rows[0];
    expect(inv).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const c = await sys.db.pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role mod_probe');
      await expect(c.query('select token from core.session limit 1')).rejects.toThrow(/permission denied/);
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  it('a wrong code counts: after 5 wrong attempts even the right code is refused', async () => {
    const jar = await web.sendCode('tries@corp.test');
    const code = web.codeFor('tries@corp.test');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < OTP_ATTEMPTS; i++) expect((await web.call(jar, 'POST', '/api/auth/sign-in/email-otp', { email: 'tries@corp.test', otp: wrong })).status).toBe(400);
    expect((await web.call(jar, 'POST', '/api/auth/sign-in/email-otp', { email: 'tries@corp.test', otp: code })).status).not.toBe(200);
  });

  it('the dev mailbox is served only in dev mode', async () => {
    expect((await web.json(null, 'GET', `/v1/dev/mail?to=${DEV_EMAIL.alex}`)).body.mail.length).toBeGreaterThan(0);
    const prod = createHttp(sys.k, null, { auth: web.http.auth() });
    expect((await prod.app.request(`/v1/dev/mail?to=${DEV_EMAIL.alex}`)).status).toBe(404);
  });

  it('outside dev mode the auth secret is mandatory', () => {
    const k = new Kernel({ db: sys.db, modules: [], internalSecret: 'x' });
    expect(() => createAuth({ kernel: k, mailer: k.mailer, publicUrl: k.publicUrl, dev: false })).toThrow(/KOLES_AUTH_SECRET/);
  });
});

describe('who × where on every request', () => {
  it('no session cookie → 401 unauthenticated', async () => {
    for (const [m, p] of [['GET', '/v1/sync/bootstrap'], ['GET', '/v1/me'], ['POST', '/v1/commands/probe.item.create'], ['POST', '/v1/spaces']] as const) {
      const r = await web.json(null, m, p, m === 'POST' ? { input: { title: 'x' } } : undefined, 'acme');
      expect([p, r.status, r.body.error.code]).toEqual([p, 401, 'unauthenticated']);
    }
  });

  it('a space you are not in → 403 not_a_member; a space that does not exist answers the same', async () => {
    const bob = await web.signIn(DEV_EMAIL.bob);
    for (const space of ['acme', 'no-such-space']) {
      const r = await web.json(bob, 'GET', '/v1/sync/bootstrap', undefined, space);
      expect([space, r.status, r.body.error.code]).toEqual([space, 403, 'not_a_member']);
    }
    expect((await web.json(bob, 'POST', '/v1/commands/probe.item.create', { input: { title: 'into acme' } }, 'acme')).status).toBe(403);
    expect((await web.json(bob, 'GET', '/v1/me', undefined, 'acme')).body.error.code).toBe('not_a_member');
    expect((await web.json(bob, 'GET', '/v1/sync/bootstrap', undefined, 'globex')).status).toBe(200);
  });
});

describe('the personal space (ADR 0012 §3)', () => {
  it('is created at the first sign-in from a public domain, with the modules enabled', async () => {
    const jar = await web.signIn('Kim.Personal@Gmail.com');
    const me = await web.json(jar, 'GET', '/v1/me');
    expect(me.body.account.email).toBe('kim.personal@gmail.com');
    expect(me.body.spaces).toMatchObject([{ slug: 'p-kim-personal', kind: 'personal', role: 'owner', name: 'Personal' }]);
    expect((await web.json(jar, 'GET', '/v1/me', undefined, 'p-kim-personal')).body.enabled).toEqual(['probe']);
    await web.signIn('kim.personal@gmail.com'); // the second sign-in creates nothing
    expect((await web.json(jar, 'GET', '/v1/me')).body.spaces).toHaveLength(1);
  });

  it('is not created for a work domain', async () => {
    const jar = await web.signIn('dana@acme.com');
    expect((await web.json(jar, 'GET', '/v1/me')).body).toMatchObject({ spaces: [], invites: [] });
  });

  it('is not created while an invite waits for the address; the invite shows instead', async () => {
    const alex = await web.signIn(DEV_EMAIL.alex);
    expect((await invite(alex, 'acme', 'sam.invited@gmail.com')).status).toBe(200);
    const sam = await web.signIn('sam.invited@gmail.com');
    const me = await web.json(sam, 'GET', '/v1/me');
    expect(me.body.spaces).toEqual([]);
    expect(me.body.invites).toMatchObject([{ space: { slug: 'acme', name: 'Acme' }, role: 'member', invitedBy: 'Alex' }]);
  });

  it('public domains are the grill list, gmx.* included', () => {
    expect(['a@gmail.com', 'a@yandex.ru', 'a@gmx.de', 'a@proton.me', 'a@mail.ru'].every(isPublicDomain)).toBe(true);
    expect(['a@acme.com', 'a@gmx.acme.com', 'a@corp.test'].some(isPublicDomain)).toBe(false);
  });
});

describe('team spaces and invites', () => {
  it('creating a space: slug from the name, the creator is owner, modules enabled, audited', async () => {
    const dana = await web.signIn('dana@acme.com');
    const r = await web.json(dana, 'POST', '/v1/spaces', { name: 'Acme' });
    expect(r.status).toBe(200);
    expect(r.body.result).toMatchObject({ slug: 'acme-2', name: 'Acme', kind: 'team' });
    expect((await web.json(dana, 'GET', '/v1/me', undefined, 'acme-2')).body).toMatchObject({ role: 'owner', enabled: ['probe'] });
    const danaId = (await web.json(dana, 'GET', '/v1/me')).body.account.id;
    expect((await sys.admin.query(`select actor_id, source from core.audit_log where command = 'core.space.create' and tenant_id = $1`, [r.body.result.id])).rows).toEqual([{ actor_id: danaId, source: 'ui' }]);
    expect(baseSlug('team', 'P. Diddy')).toBe('pdiddy');
    expect(baseSlug('team', 'Login')).toBe('login-space');
    expect(baseSlug('team', 'Рога и копыта')).toBe('roga-i-kopyta');
    expect((await web.json(dana, 'POST', '/v1/commands/core.space.create', { input: { name: 'x' } }, 'acme-2')).status).toBe(404); // own endpoint only
  });

  it('an invite is accepted only by the account whose verified email it names', async () => {
    const alex = await web.signIn(DEV_EMAIL.alex);
    expect((await invite(alex, 'acme', 'lee.guest@corp.test', 'guest')).body.result).toMatchObject({ email: 'lee.guest@corp.test', role: 'guest' });
    const token = tokenIn('lee.guest@corp.test')!;
    expect(web.mailbox.inbox('lee.guest@corp.test')[0]!.text).toContain(`${sys.k.publicUrl}/invite/${token}`);
    expect((await web.json(null, 'GET', `/v1/invites/${token}`)).body).toMatchObject({ email: 'lee.guest@corp.test', space: { slug: 'acme' }, status: 'pending' });

    expect((await web.json(null, 'POST', '/v1/invites/accept', { token })).status).toBe(401);
    const eve = await web.signIn('eve@corp.test');
    const stolen = await web.json(eve, 'POST', '/v1/invites/accept', { token });
    expect([stolen.status, stolen.body.error.code]).toEqual([403, 'invite_email_mismatch']);
    expect((await web.json(eve, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).status).toBe(403);

    const lee = await web.signIn('lee.guest@corp.test');
    const ok = await web.json(lee, 'POST', '/v1/invites/accept', { token });
    expect(ok.body.result).toMatchObject({ slug: 'acme', role: 'guest' });
    expect((await web.json(lee, 'GET', '/v1/me', undefined, 'acme')).body.role).toBe('guest');
    expect((await web.json(lee, 'POST', '/v1/invites/accept', { token })).status).toBe(200); // accepting twice is harmless
    expect((await web.json(null, 'GET', `/v1/invites/${token}`)).body.status).toBe('accepted');
    const audit = (await sys.admin.query(`select input from core.audit_log where command = 'core.invite.accept'`)).rows.map((r) => JSON.stringify(r.input));
    expect(audit.some((x) => x.includes(token))).toBe(false); // the token never reaches the audit log
  });

  it('an invite from the home screen is accepted by id; a revoked one is gone; managers only', async () => {
    const alex = await web.signIn(DEV_EMAIL.alex);
    const bob = await web.signIn(DEV_EMAIL.bob);
    await invite(bob, 'globex', 'sam.invited@gmail.com', 'admin');
    const sam = await web.signIn('sam.invited@gmail.com');
    const waiting = (await web.json(sam, 'GET', '/v1/me')).body.invites as Array<{ id: string; space: { slug: string } }>;
    expect(waiting.map((i) => i.space.slug).toSorted()).toEqual(['acme', 'globex']);
    for (const i of waiting) expect((await web.json(sam, 'POST', '/v1/invites/accept', { id: i.id })).status).toBe(200);
    expect((await web.json(sam, 'GET', '/v1/me')).body.spaces.map((s: { slug: string; role: string }) => `${s.slug}:${s.role}`)).toEqual(['acme:member', 'globex:admin']);

    const made = await invite(alex, 'acme', 'zoe.revoked@corp.test');
    expect((await web.json(alex, 'GET', '/v1/space/invites', undefined, 'acme')).body.invites.map((i: { email: string }) => i.email)).toContain('zoe.revoked@corp.test');
    expect((await web.json(alex, 'POST', '/v1/commands/core.invite.revoke', { input: { id: made.body.result.id } }, 'acme')).status).toBe(200);
    const zoe = await web.signIn('zoe.revoked@corp.test');
    const gone = await web.json(zoe, 'POST', '/v1/invites/accept', { token: tokenIn('zoe.revoked@corp.test') });
    expect([gone.status, gone.body.error.code]).toEqual([410, 'invite_invalid']);

    const maria = await web.signIn(DEV_EMAIL.maria);
    expect((await invite(maria, 'acme', 'x@corp.test')).body.error.code).toBe('forbidden'); // a member cannot invite
    expect((await web.json(maria, 'GET', '/v1/space/invites', undefined, 'acme')).status).toBe(403);
    const kim = await web.signIn('kim.personal@gmail.com');
    expect((await invite(kim, 'p-kim-personal', 'x@corp.test')).status).toBe(409); // a personal space has one member
  });
});

describe('roles', () => {
  it('admin inherits the owner actions unless the module declares admin itself', async () => {
    expect(actionsOf({ owner: ['a', 'b'], member: ['a'] }, 'admin')).toEqual(['a', 'b']);
    expect(actionsOf({ owner: ['a', 'b'], admin: ['a'] }, 'admin')).toEqual(['a']);
    expect(actionsOf({ owner: ['a'] }, 'member')).toEqual([]);
    // Through the bus: a manifest where only the owner may write.
    const strict = { ...probe, permissions: { roles: { owner: ['write'], guest: [] } } };
    const k = new Kernel({ db: sys.db, modules: [strict], internalSecret: 'x' });
    const run = () => k.execute({ tenantId: DEV.acme, actorId: DEV.maria, source: 'api', command: 'probe.item.create', input: { title: 'by admin' } });
    await expect(run()).rejects.toMatchObject({ code: 'forbidden' }); // member: nothing declared
    await sys.admin.query(`update core.membership set role = 'admin' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    try {
      await expect(run()).resolves.toMatchObject({ seq: expect.any(Number) });
      const maria = await web.signIn(DEV_EMAIL.maria);
      expect((await invite(maria, 'acme', 'by.admin@corp.test')).status).toBe(200); // core: admin manages like owner
      expect((await web.json(maria, 'PUT', '/v1/modules/probe', { enabled: true }, 'acme')).status).toBe(200);
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    }
  });

  it('the last owner can neither leave nor be removed; members are removed by managers only', async () => {
    const bob = await web.signIn(DEV_EMAIL.bob);
    for (const [cmd, input] of [['core.space.leave', {}], ['core.member.remove', { accountId: DEV.bob }]] as const) {
      const r = await web.json(bob, 'POST', `/v1/commands/${cmd}`, { input }, 'globex');
      expect([cmd, r.status, r.body.error.code]).toEqual([cmd, 409, 'last_owner']);
    }
    const sam = await web.signIn('sam.invited@gmail.com'); // admin of globex from the invite above
    expect((await web.json(sam, 'POST', '/v1/commands/core.member.remove', { input: { accountId: DEV.bob } }, 'globex')).body.error.code).toBe('forbidden'); // only an owner removes an owner
    const lee = await web.signIn('lee.guest@corp.test');
    expect((await web.json(lee, 'POST', '/v1/commands/core.member.remove', { input: { accountId: DEV.maria } }, 'acme')).status).toBe(403);
    const leeId = (await web.json(lee, 'GET', '/v1/me')).body.account.id;
    expect((await web.json(bob, 'POST', '/v1/commands/core.member.remove', { input: { accountId: leeId } }, 'globex')).status).toBe(404); // not in globex
    const alex = await web.signIn(DEV_EMAIL.alex);
    expect((await web.json(alex, 'POST', '/v1/commands/core.member.remove', { input: { accountId: leeId } }, 'acme')).status).toBe(200);
    expect((await web.json(lee, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).body.error.code).toBe('not_a_member');
    expect((await web.json(sam, 'POST', '/v1/commands/core.space.leave', { input: {} }, 'globex')).status).toBe(200);
    expect((await web.json(sam, 'GET', '/v1/me')).body.spaces.map((s: { slug: string }) => s.slug)).toEqual(['acme']);
  });
});

describe('device sessions (multi-session, ≤ 5 accounts per device)', () => {
  it('a 6th account signs in and becomes active but is not kept on the device list; the first five stay', async () => {
    const device = new Jar();
    const emails = Array.from({ length: MAX_DEVICE_SESSIONS + 1 }, (_, i) => `device${i + 1}@corp.test`);
    for (const e of emails) await web.signIn(e, device);
    const list = (await web.json(device, 'GET', '/api/auth/multi-session/list-device-sessions')).body as Array<{ user: { email: string } }>;
    expect(list.map((s) => s.user.email).toSorted()).toEqual(emails.slice(0, MAX_DEVICE_SESSIONS));
    expect((await web.json(device, 'GET', '/api/auth/get-session')).body.user.email).toBe(emails.at(-1));
    await web.signIn(emails[0]!, device); // the same account again replaces its own session, it does not add one
    expect((await web.json(device, 'GET', '/api/auth/multi-session/list-device-sessions')).body).toHaveLength(MAX_DEVICE_SESSIONS);
    expect(Number((await sys.admin.query(`select count(*) from core.session s join core.account a on a.id = s.account_id where a.email = $1`, [emails[0]])).rows[0].count)).toBe(1);
  });

  it('signing out ends the device sessions: the cookie no longer opens anything', async () => {
    const jar = await web.signIn(DEV_EMAIL.alex);
    expect((await web.json(jar, 'GET', '/v1/me')).status).toBe(200);
    const stale = jar.header;
    expect((await web.call(jar, 'POST', '/api/auth/sign-out', {})).status).toBe(200);
    const r = await web.http.app.request('/v1/me', { headers: { cookie: stale } });
    expect(r.status).toBe(401);
  });
});

describe('several accounts on one device (ADR 0012 §6)', () => {
  it('a space opens through whichever signed-in account is its member; the default account does not matter', async () => {
    const device = await web.signIn(DEV_EMAIL.alex);
    await web.signIn(DEV_EMAIL.bob, device); // "add account": Bob is now the default
    expect((await web.json(device, 'GET', '/v1/me')).body.account.email).toBe(DEV_EMAIL.bob);
    expect((await web.json(device, 'GET', '/v1/me', undefined, 'acme')).body).toMatchObject({ account: { email: DEV_EMAIL.alex }, role: 'owner' });
    expect((await web.json(device, 'GET', '/v1/me', undefined, 'globex')).body).toMatchObject({ account: { email: DEV_EMAIL.bob }, role: 'owner' });
    expect((await web.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).status).toBe(200);
    // A tab pinned to Bob stays Bob's: Acme is not his.
    const pinned = await web.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme', { 'x-koles-account': DEV.bob });
    expect([pinned.status, pinned.body.error.code]).toEqual([403, 'not_a_member']);
    expect((await web.json(device, 'GET', '/v1/me', undefined, undefined, { 'x-koles-account': DEV.maria })).status).toBe(401); // not on this device
    const none = await web.json(device, 'GET', '/v1/me', undefined, 'no-such-space');
    expect(none.body.error).toMatchObject({ code: 'not_a_member', details: { accounts: [DEV_EMAIL.bob, DEV_EMAIL.alex] } });
  });

  it('lists the device accounts with their spaces (never a session token), switches the default, signs one out', async () => {
    const device = await web.signIn(DEV_EMAIL.alex);
    await web.signIn(DEV_EMAIL.bob, device);
    const list = await web.json(device, 'GET', '/v1/accounts');
    expect(JSON.stringify(list.body)).not.toMatch(/token/i);
    expect(list.body.max).toBe(5);
    expect(list.body.accounts.map((a: { account: { email: string }; active: boolean; spaces: Array<{ slug: string }> }) => [a.account.email, a.active, a.spaces.map((s) => s.slug)])).toEqual([
      [DEV_EMAIL.bob, true, ['globex']],
      [DEV_EMAIL.alex, false, ['acme']],
    ]);
    expect((await web.json(device, 'POST', '/v1/accounts/active', { accountId: DEV.alex })).status).toBe(200);
    expect((await web.json(device, 'GET', '/v1/me')).body.account.email).toBe(DEV_EMAIL.alex);
    expect((await web.json(device, 'POST', '/v1/accounts/active', { accountId: DEV.maria })).status).toBe(401);

    expect((await web.json(device, 'POST', '/v1/accounts/sign-out', { accountId: DEV.bob })).status).toBe(200);
    expect((await web.json(device, 'GET', '/v1/accounts')).body.accounts.map((a: { account: { email: string } }) => a.account.email)).toEqual([DEV_EMAIL.alex]);
    expect((await web.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'globex')).body.error.code).toBe('not_a_member');
    expect((await web.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).status).toBe(200); // Alex is still signed in
  });
});

describe('the 7-day re-check in team spaces (ADR 0012, consequences)', () => {
  it('after 7 days a team space asks for the code again, a personal one does not; a fresh sign-in clears it', async () => {
    let offset = 0;
    const clock = client(sys.k, { now: () => Date.now() + offset });
    try {
      const device = await clock.signIn(DEV_EMAIL.alex);
      await clock.signIn('kim.personal@gmail.com', device);
      offset = 6.9 * 86_400_000;
      expect((await clock.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).status).toBe(200);
      offset = 8 * 86_400_000;
      const r = await clock.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme');
      expect([r.status, r.body.error.code, r.body.error.details]).toEqual([401, 'reauth_required', { accountId: DEV.alex, email: DEV_EMAIL.alex }]);
      expect((await clock.json(device, 'POST', '/v1/commands/probe.item.create', { input: { title: 'stale' } }, 'acme')).body.error.code).toBe('reauth_required');
      expect((await clock.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'p-kim-personal')).status).toBe(200); // personal: no re-check
      expect((await clock.json(device, 'GET', '/v1/me')).status).toBe(200); // the account itself stays signed in

      // Real clock, proof aged through the dev hook, then the code again.
      offset = 0;
      const aged = await clock.json(device, 'POST', '/v1/dev/age-session', { days: 8, accountId: DEV.alex });
      expect(aged.body.aged).toEqual([DEV_EMAIL.alex]);
      expect((await clock.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).body.error.code).toBe('reauth_required');
      await clock.signIn(DEV_EMAIL.alex, device);
      expect((await clock.json(device, 'GET', '/v1/sync/bootstrap', undefined, 'acme')).status).toBe(200);
      expect((await clock.json(device, 'GET', '/v1/accounts')).body.accounts).toHaveLength(2); // Kim is still there
    } finally {
      await clock.close();
    }
  });
});

/* ---------------------------------------------------------------- S1: domains, join requests, make it a team (ADR 0012 §3–4) */

const add = (jar: Jar, space: string, domain: string, policy?: string) => web.json(jar, 'POST', '/v1/commands/core.domain.add', { input: { domain, ...(policy ? { policy } : {}) } }, space);
const setPolicy = (jar: Jar, space: string, domain: string, policy: string) => web.json(jar, 'POST', '/v1/commands/core.domain.setPolicy', { input: { domain, policy } }, space);
const joinGlobex = (jar: Jar) => web.json(jar, 'POST', '/v1/join', { spaceId: DEV.globex });
const inGlobex = (jar: Jar, command: string, id: string) => web.json(jar, 'POST', '/v1/batch', { steps: [{ command, input: { id } }] }, 'globex');
const undoInGlobex = (jar: Jar, txId: string) => web.json(jar, 'POST', '/v1/undo', { txId }, 'globex');

describe('mail domains bound to a team space (ADR 0012 §4)', () => {

  it('the rules: a domain like example.com, never a public one, only one you have a verified address on', () => {
    const bob = { email: DEV_EMAIL.bob, emailVerified: true };
    expect(domainRefusal('globex.test', bob)).toBeNull();
    expect(domainRefusal('gmail.com', { email: 'a@gmail.com', emailVerified: true })).toMatchObject({ code: 'forbidden', message: expect.stringMatching(/public mail provider/) });
    expect(domainRefusal('gmx.de', { email: 'a@gmx.de', emailVerified: true })?.code).toBe('forbidden');
    expect(domainRefusal('acme.test', bob)).toMatchObject({ code: 'forbidden', message: expect.stringContaining(`you are ${DEV_EMAIL.bob}`) });
    expect(domainRefusal('globex.test', { ...bob, emailVerified: false })?.code).toBe('forbidden'); // unverified: never
    expect(domainRefusal('sub.globex.test', bob)?.code).toBe('forbidden'); // exactly the address's domain
    for (const bad of ['globex', 'glo bex.test', '', 'a@b.test']) expect(domainRefusal(bad, bob)?.code).toBe('bad_input');
    expect(normalizeDomain(' @Globex.TEST. ')).toBe('globex.test');
  });

  it('an admin binds the domain of their verified address (default: ask to join); refusals say why; members and personal spaces cannot', async () => {
    const bob = await web.signIn(DEV_EMAIL.bob);
    const pub = await add(bob, 'globex', 'gmail.com');
    expect([pub.status, pub.body.error.code]).toEqual([403, 'forbidden']);
    expect(pub.body.error.message).toMatch(/gmail\.com is a public mail provider/);
    const other = await add(bob, 'globex', 'acme.test');
    expect([other.status, other.body.error.message]).toEqual([403, `You can bind only a domain you have a verified address on — you are ${DEV_EMAIL.bob}.`]);
    expect((await add(bob, 'globex', 'not a domain')).status).toBe(400);

    const ok = await add(bob, 'globex', '@Globex.test');
    expect([ok.status, ok.body.result]).toEqual([200, { domain: 'globex.test', policy: 'request' }]);
    expect((await add(bob, 'globex', 'globex.test')).status).toBe(409); // bound already
    expect((await web.json(bob, 'GET', '/v1/me', undefined, 'globex')).body.domains).toEqual([{ domain: 'globex.test', policy: 'request' }]);

    const maria = await web.signIn(DEV_EMAIL.maria);
    expect((await add(maria, 'acme', 'acme.test')).body.error.code).toBe('forbidden'); // a member does not bind
    const solo = await web.signIn('solo.bind@gmail.com');
    expect((await add(solo, 'p-solo-bind', 'gmail.com')).status).toBe(409); // a personal space has no domains
    // Isolation: a domain of Globex is not a domain of Acme.
    expect((await web.json(maria, 'GET', '/v1/me', undefined, 'acme')).body.domains).toEqual([]);
    expect((await setPolicy(bob, 'globex', 'unbound.test', 'auto')).status).toBe(404);
  });
});

describe('where you land: spaces bound to your domain, and a link never tells a space exists (grill S8)', () => {
  it('a verified address on the bound domain sees the space; nobody else does, and joining it answers like a space that does not exist', async () => {
    const jo = await web.signIn('jo@globex.test');
    const land = (await web.json(jo, 'GET', '/v1/me')).body;
    expect(land.spaces).toEqual([]);
    expect(land.domainSpaces).toEqual([{ id: DEV.globex, slug: 'globex', name: 'Globex', members: expect.any(Number), policy: 'request', domain: 'globex.test', member: false, request: null }]);
    expect((await web.json(await web.signIn(DEV_EMAIL.bob), 'GET', '/v1/me')).body.domainSpaces).toMatchObject([{ slug: 'globex', member: true }]);

    const eve = await web.signIn('eve@corp.test');
    expect((await web.json(eve, 'GET', '/v1/me')).body.domainSpaces).toEqual([]);
    const answers = [];
    for (const spaceId of [DEV.globex, '0199a000-0000-7000-8000-00000000dead', 'not-a-uuid']) answers.push(await web.json(eve, 'POST', '/v1/join', { spaceId }));
    const alex = await web.signIn(DEV_EMAIL.alex);
    answers.push(await web.json(alex, 'POST', '/v1/join', { spaceId: DEV.globex }));
    for (const a of answers) expect([a.status, a.body.error]).toEqual([404, { code: 'not_found', message: 'no such space' }]);
    expect((await web.json(null, 'POST', '/v1/join', { spaceId: DEV.globex })).status).toBe(401);
    expect(Number((await sys.admin.query(`select count(*) from core.join_request`)).rows[0].count)).toBe(0);
  });

  it('policy off hides the space from the domain again', async () => {
    const bob = await web.signIn(DEV_EMAIL.bob);
    const jo = await web.signIn('jo@globex.test');
    expect((await web.json(bob, 'POST', '/v1/commands/core.domain.setPolicy', { input: { domain: 'globex.test', policy: 'off' } }, 'globex')).body.result).toEqual({ domain: 'globex.test', policy: 'off', was: 'request' });
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces).toEqual([]);
    expect((await web.json(jo, 'POST', '/v1/join', { spaceId: DEV.globex })).body.error.code).toBe('not_found');
    await web.json(bob, 'POST', '/v1/commands/core.domain.setPolicy', { input: { domain: 'globex.test', policy: 'request' } }, 'globex');
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces).toHaveLength(1);
  });
});

describe('join requests → the inbox of every owner and admin', () => {
  type Ent = { id: string; type: string; data: Record<string, unknown> };
  const entities = async (jar: Jar, space: string) => (await web.json(jar, 'GET', '/v1/sync/bootstrap', undefined, space)).body.entities as Ent[];
  const requestsIn = async (jar: Jar, space: string) => (await entities(jar, space)).filter((e) => e.type === 'core.join_request');
  const itemsIn = async (jar: Jar, space: string, kind: string) => (await entities(jar, space)).filter((e) => e.type === 'core.inbox_item' && e.data.kind === kind);
  let bob: Jar, ada: Jar, max: Jar, jo: Jar, requestId: string;

  beforeAll(async () => {
    bob = await web.signIn(DEV_EMAIL.bob);
    // a second admin and a plain member in Globex
    for (const [email, role] of [['ada.admin@corp.test', 'admin'], ['max.member@corp.test', 'member']] as const) {
      await invite(bob, 'globex', email, role);
      const token = tokenIn(email);
      const jar = await web.signIn(email);
      expect((await web.json(jar, 'POST', '/v1/invites/accept', { token })).status).toBe(200);
    }
    ada = await web.signIn('ada.admin@corp.test');
    max = await web.signIn('max.member@corp.test');
    jo = await web.signIn('jo@globex.test');
  });

  it('asking creates one request and one item per owner and admin; asking again adds nothing; members do not see it', async () => {
    const r = await joinGlobex(jo);
    expect(r.body.result).toMatchObject({ status: 'pending', slug: 'globex', name: 'Globex', id: expect.any(String) });
    requestId = r.body.result.id;
    expect((await joinGlobex(jo)).body.result).toMatchObject({ status: 'pending', id: requestId });
    expect(Number((await sys.admin.query(`select count(*) from core.join_request`)).rows[0].count)).toBe(1);

    const [req] = await requestsIn(bob, 'globex');
    expect(req).toMatchObject({ id: requestId, data: { email: 'jo@globex.test', domain: 'globex.test', status: 'pending' } });
    for (const admin of [bob, ada]) {
      const items = await itemsIn(admin, 'globex', 'core.join_request');
      expect(items).toHaveLength(1);
      expect(items[0]!.data).toMatchObject({ section: 'requests', group: 'core', subjectId: requestId, title: 'asks to join', context: 'jo@globex.test', count: 1, state: 'open' });
    }
    expect(await requestsIn(max, 'globex')).toEqual([]);
    expect(await itemsIn(max, 'globex', 'core.join_request')).toEqual([]);
    expect((await web.json(jo, 'GET', '/v1/sync/bootstrap', undefined, 'globex')).status).toBe(403); // still not a member
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces[0]).toMatchObject({ slug: 'globex', request: 'pending', member: false });
    // Tenant isolation below the API: the request row is not readable from Acme.
    const seen = async (tenantId: string) =>
      sys.db.tx(tenantId, DEV.alex, async (tx) => {
        await tx.query('set local role koles_core');
        return Number((await tx.query(`select count(*) from core.join_request`)).rows[0].count);
      });
    expect([await seen(DEV.acme), await seen(DEV.globex)]).toEqual([0, 1]);
    // The approve of a member, or from another space, does not reach it.
    expect((await inGlobex(max, 'core.join.approve', requestId)).status).toBe(403);
    expect((await web.json(await web.signIn(DEV_EMAIL.alex), 'POST', '/v1/commands/core.join.approve', { input: { id: requestId } }, 'acme')).status).toBe(404);
  });

  it('a new admin sees the requests that wait', async () => {
    await invite(bob, 'globex', 'new.admin@corp.test', 'admin');
    const token = tokenIn('new.admin@corp.test');
    const neo = await web.signIn('new.admin@corp.test');
    expect((await web.json(neo, 'POST', '/v1/invites/accept', { token })).status).toBe(200);
    expect((await requestsIn(neo, 'globex')).map((e) => e.id)).toEqual([requestId]);
    const neoId = (await web.json(neo, 'GET', '/v1/me')).body.account.id;
    expect((await web.json(bob, 'POST', '/v1/commands/core.member.remove', { input: { accountId: neoId } }, 'globex')).status).toBe(200);
    expect(((await sys.admin.query(`select audience from core.entity where id = $1`, [requestId])).rows[0].audience as string[]).includes(neoId)).toBe(false);
  });

  it('approve: the person is a member, hears about it (inbox + letter); every admin’s item leaves; undo takes it all back', async () => {
    const done = await inGlobex(bob, 'core.join.approve', requestId);
    expect(done.status).toBe(200);
    expect((await web.json(jo, 'GET', '/v1/me')).body.spaces.map((s: { slug: string; role: string }) => `${s.slug}:${s.role}`)).toEqual(['globex:member']);
    expect(await itemsIn(jo, 'globex', 'core.join_approved')).toMatchObject([{ data: { title: 'approved your request', preview: 'You’re a member of Globex now.', context: 'Welcome to Globex' } }]);
    expect(web.mailbox.inbox('jo@globex.test').find((m) => m.subject === 'You’re in Globex on Koles')?.text).toContain(`${sys.k.publicUrl}/globex`);
    for (const admin of [bob, ada]) {
      expect(await requestsIn(admin, 'globex')).toEqual([]);
      expect(await itemsIn(admin, 'globex', 'core.join_request')).toEqual([]);
    }
    expect((await inGlobex(ada, 'core.join.approve', requestId)).status).toBe(409); // decided already

    const back = await undoInGlobex(bob, done.body.txId);
    expect([back.status, back.body.conflicts]).toEqual([200, []]);
    expect((await web.json(jo, 'GET', '/v1/sync/bootstrap', undefined, 'globex')).status).toBe(403);
    expect((await requestsIn(ada, 'globex')).map((e) => e.data.status)).toEqual(['pending']);
    expect(await itemsIn(ada, 'globex', 'core.join_request')).toHaveLength(1);
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces[0]).toMatchObject({ request: 'pending', member: false });
  });

  it('decline hides it from the admins; asking again after a decline adds nothing; undo brings it back', async () => {
    const done = await inGlobex(ada, 'core.join.decline', requestId);
    expect(done.status).toBe(200);
    expect(await requestsIn(bob, 'globex')).toEqual([]);
    expect(await itemsIn(bob, 'globex', 'core.join_request')).toEqual([]);
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces[0]).toMatchObject({ request: 'declined' });
    expect((await joinGlobex(jo)).body.result).toMatchObject({ status: 'declined', id: requestId });
    expect(Number((await sys.admin.query(`select count(*) from core.inbox_item where kind = 'core.join_request'`)).rows[0].count)).toBe(2); // bob + ada, no new ones
    expect((await undoInGlobex(ada, done.body.txId)).body.conflicts).toEqual([]);
    expect((await requestsIn(bob, 'globex')).map((e) => e.data.status)).toEqual(['pending']);
  });

  it('join instantly: policy auto lets a colleague in at once, and a waiting request of theirs closes', async () => {
    await web.json(bob, 'POST', '/v1/commands/core.domain.setPolicy', { input: { domain: 'globex.test', policy: 'auto' } }, 'globex');
    const kai = await web.signIn('kai@globex.test');
    expect((await web.json(kai, 'GET', '/v1/me')).body.domainSpaces[0]).toMatchObject({ policy: 'auto', member: false });
    expect((await web.json(kai, 'POST', '/v1/join', { spaceId: DEV.globex })).body.result).toEqual({ status: 'member', slug: 'globex', name: 'Globex' });
    expect((await web.json(kai, 'GET', '/v1/me', undefined, 'globex')).body.role).toBe('member');
    expect(Number((await sys.admin.query(`select count(*) from core.join_request r join core.account a on a.id = r.account_id where a.email = 'kai@globex.test'`)).rows[0].count)).toBe(0);

    expect((await joinGlobex(jo)).body.result.status).toBe('member'); // Jo's request was waiting
    expect((await sys.admin.query(`select status from core.join_request where id = $1`, [requestId])).rows[0].status).toBe('approved');
    expect(await itemsIn(bob, 'globex', 'core.join_request')).toEqual([]);
    expect((await joinGlobex(jo)).body.result.status).toBe('member'); // idempotent
    await web.json(bob, 'POST', '/v1/commands/core.domain.setPolicy', { input: { domain: 'globex.test', policy: 'request' } }, 'globex');
    expect((await web.json(bob, 'POST', '/v1/commands/core.domain.remove', { input: { domain: 'globex.test' } }, 'globex')).body.result).toEqual({ domain: 'globex.test', policy: 'request' });
    expect((await web.json(jo, 'GET', '/v1/me')).body.domainSpaces).toEqual([]);
  });
});

describe('make it a team (ADR 0012 §3)', () => {
  it('personal → team, one way: the data and the owner stay, the slug becomes a team slug; only its owner, only once', async () => {
    const lin = await web.signIn('lin.solo@gmail.com');
    expect((await web.json(lin, 'POST', '/v1/commands/probe.item.create', { input: { title: 'kept' } }, 'p-lin-solo')).status).toBe(200);
    expect((await invite(lin, 'p-lin-solo', 'x@corp.test')).status).toBe(409); // "Only you" until it is a team
    const r = await web.json(lin, 'POST', '/v1/commands/core.space.makeTeam', { input: { name: 'Lin Studio' } }, 'p-lin-solo');
    expect(r.body.result).toMatchObject({ slug: 'lin-studio', name: 'Lin Studio', kind: 'team' });
    expect((await web.json(lin, 'GET', '/v1/me')).body.spaces).toMatchObject([{ slug: 'lin-studio', kind: 'team', role: 'owner', name: 'Lin Studio' }]);
    expect((await web.json(lin, 'GET', '/v1/sync/bootstrap', undefined, 'p-lin-solo')).body.error.code).toBe('not_a_member'); // the old URL is gone
    const ents = (await web.json(lin, 'GET', '/v1/sync/bootstrap', undefined, 'lin-studio')).body.entities as Array<{ title: string }>;
    expect(ents.some((e) => e.title === 'kept')).toBe(true);
    expect((await web.json(lin, 'POST', '/v1/commands/core.space.makeTeam', { input: { name: 'Again' } }, 'lin-studio')).status).toBe(409);
    expect((await invite(lin, 'lin-studio', 'x@corp.test')).status).toBe(200);
    expect((await web.json(await web.signIn(DEV_EMAIL.maria), 'POST', '/v1/commands/core.space.makeTeam', { input: { name: 'Mine' } }, 'acme')).status).toBe(403);
  });
});
