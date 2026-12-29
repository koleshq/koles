/**
 * Where the license key comes from, who changes it, what is written down about it (ADR 0025), and the optional question
 * about a renewal. The key itself must not turn up anywhere but in its own row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, DEV, DEV_EMAIL, installModule, Kernel, LICENSE_REFRESH_URL, LICENSE_TTL_MS, licensedPeople, type KernelOptions, type LicenseOptions } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { claimsOf, EXPIRES, GRACE_ENDS, ISSUED, LICENSE_ID, licenseKey, signed, stranger, TEST_KEYS } from './license-kit.ts';
import probe from './probe/probe.ts';
import pro from './probe/probe-pro.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar; // the administrator of the server, owner of acme
let bob: Jar; // owner of globex, nobody to the server
let maria: Jar;
let clock = ISSUED + DAY_MS;
const now = () => clock;
const key = licenseKey();
const set = (jar: Jar, k: string, space = 'acme') => web.json(jar, 'POST', '/v1/commands/core.license.set', { input: { key: k } }, space);
const remove = (jar: Jar) => web.json(jar, 'POST', '/v1/commands/core.license.remove', { input: {} }, 'acme');
const me = async (jar: Jar, space = 'acme') => (await web.json(jar, 'GET', '/v1/me', undefined, space)).body as { license?: Record<string, unknown>; commands: Array<{ name: string }> };
/** Another process of the same installation, or the same one after a restart. */
const kernel = (license: LicenseOptions = {}, more: Partial<KernelOptions> = {}) => new Kernel({ db: sys.db, modules: [probe, pro], adminEmail: DEV_EMAIL.alex, edition: 'pro', license: { publicKeys: TEST_KEYS, now, ...license }, ...more });

beforeAll(async () => {
  sys = await boot('koles_test_license_store', [probe, pro], { events: false, kernel: { adminEmail: DEV_EMAIL.alex.toUpperCase(), edition: 'pro', features: ['sso.oidc'], license: { publicKeys: TEST_KEYS, now } } });
  web = client(sys.k);
  alex = await web.signIn(DEV_EMAIL.alex);
  bob = await web.signIn(DEV_EMAIL.bob);
  maria = await web.signIn(DEV_EMAIL.maria);
});
afterAll(async () => {
  await web.close();
  await sys.close();
});
beforeEach(async () => {
  clock = ISSUED + DAY_MS;
  await sys.admin.query('delete from core.license');
  await sys.k.license.reload();
  vi.restoreAllMocks();
});

describe('entering a key', () => {
  it('the administrator enters it and it works at once; replaced; removed', async () => {
    expect(sys.k.license.state()).toBe('community');
    const r = await set(alex, `  ${key.slice(0, 100)}\n${key.slice(100)} `);
    expect([r.status, r.body.result]).toEqual([200, { licenseId: LICENSE_ID, tier: 'pro', expiresAt: claimsOf().expiresAt }]);
    expect([sys.k.license.state(), sys.k.license.canWrite('probe'), sys.k.license.canWrite('other')]).toEqual(['active', true, false]);
    expect((await set(alex, licenseKey({ features: ['other'] }))).status).toBe(200);
    expect([sys.k.license.canWrite('probe'), sys.k.license.canWrite('other')]).toEqual([false, true]);
    expect((await sys.admin.query('select count(*)::int as n from core.license')).rows[0].n).toBe(1);
    expect((await remove(alex)).status).toBe(200);
    expect(sys.k.license.state()).toBe('community');
    expect((await remove(alex)).status).toBe(404);
  });

  it('a wrong one is refused with the reason, and the present one stays', async () => {
    await set(alex, key);
    const answers = [
      ['not-a-key', 'malformed'],
      [key.slice(0, -30), 'signature'],
      [signed(claimsOf(), { key: stranger.privateKey }), 'signature'],
      [licenseKey({ issuedAt: '2020-01-01T00:00:00Z', expiresAt: '2021-01-01T00:00:00Z' }), 'expired'],
    ] as const;
    for (const [bad, problem] of answers) {
      const r = await set(alex, bad);
      expect([r.status, r.body.error.code, r.body.error.details]).toEqual([400, 'bad_input', { problem }]);
      expect(JSON.stringify(r.body)).not.toContain(bad);
    }
    expect((await set(alex, 'x'.repeat(9000))).status).toBe(400);
    expect(sys.k.license.state()).toBe('active');
    // one that is in its grace is still a license
    expect((await set(alex, licenseKey({ expiresAt: new Date(clock - DAY_MS).toISOString() }))).status).toBe(200);
    expect(sys.k.license.state()).toBe('grace');
  });

  it('nobody else: an owner of a space, a member, an unverified address, an API token, a server without an administrator', async () => {
    for (const [jar, space] of [[bob, 'globex'], [maria, 'acme']] as const) expect((await set(jar, key, space)).body.error?.code).toBe('forbidden');
    await sys.admin.query(`update core.account set email_verified = false where id = $1`, [DEV.alex]);
    const unverified = await set(alex, key);
    await sys.admin.query(`update core.account set email_verified = true where id = $1`, [DEV.alex]);
    expect(unverified.body.error?.code).toBe('forbidden');
    const as = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const, command: 'core.license.set', input: { key } };
    await expect(sys.k.execute({ ...as, grant: { tokenId: LICENSE_ID, scopes: ['read', 'write', 'delete', 'admin'], modules: ['probe'] } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(kernel({}, { adminEmail: null }).execute(as)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await sys.admin.query('select 1 from core.license')).rowCount).toBe(0);
  });

  it('the key is in its row and nowhere else: not in the audit, the log of results, `/v1/me`, OpenAPI or the console', async () => {
    const said: string[] = [];
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(' ')));
    await set(alex, key);
    await remove(alex);
    await set(alex, key);
    await set(alex, `${key}x`);
    const secret = key.split('.')[2]!;
    const audit = (await sys.admin.query(`select input from core.audit_log where command like 'core.license.%' order by id`)).rows.map((r) => r.input);
    expect(audit.slice(-3)).toEqual([{ licenseId: LICENSE_ID, tier: 'pro', expiresAt: claimsOf().expiresAt }, {}, { licenseId: LICENSE_ID, tier: 'pro', expiresAt: claimsOf().expiresAt }]);
    const tables = (await sys.admin.query(`select table_name from information_schema.tables where table_schema = 'core' and table_type = 'BASE TABLE' and table_name <> 'license'`)).rows.map((r) => r.table_name as string);
    for (const t of tables) expect((await sys.admin.query(`select 1 from core."${t}" x where x::text like $1 limit 1`, [`%${secret}%`])).rowCount, t).toBe(0);
    for (const p of ['/v1/me', '/v1/openapi.json']) expect(await (await web.call(alex, 'GET', p, undefined, 'acme')).text(), p).not.toContain(secret);
    expect(said.join('\n')).not.toContain(secret);
  });

  it('the row is closed to every role but the core’s', async () => {
    await set(alex, key);
    for (const role of ['mod_probe', 'mod_probe_pro', 'koles_system', 'koles_app']) {
      const c = await sys.db.pool.connect();
      try {
        await c.query('begin');
        if (role !== 'koles_app') await c.query(`set local role ${role}`);
        await expect(c.query('select key from core.license'), role).rejects.toThrow(/permission denied/);
      } finally {
        await c.query('rollback');
        c.release();
      }
    }
  });
});

describe('where the key comes from', () => {
  it('another process learns of a change within a minute; a silent database leaves the last known license', async () => {
    const other = kernel();
    await other.license.fresh();
    await set(alex, key);
    await other.license.fresh();
    expect(other.license.state()).toBe('community');
    clock += LICENSE_TTL_MS;
    await other.license.fresh();
    expect(other.license.state()).toBe('active');

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sys.admin.query('alter table core.license rename to license_away');
    try {
      clock += LICENSE_TTL_MS;
      await other.license.fresh();
      expect(other.license.state()).toBe('active');
      expect(error).toHaveBeenCalled();
      // never read at all: Community
      const cold = kernel();
      await cold.license.fresh();
      expect(cold.license.state()).toBe('community');
    } finally {
      await sys.admin.query('alter table core.license_away rename to license');
    }
  });

  it('KOLES_LICENSE_KEY wins over the stored one, a bad one too; commands do not change it', async () => {
    await set(alex, key);
    const env = kernel({ key: licenseKey({ org: 'From env' }) });
    await env.license.fresh();
    expect(env.license.claims?.org).toBe('From env');
    const cmd = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' as const, command: 'core.license.set', input: { key } };
    await expect(env.execute(cmd)).rejects.toMatchObject({ code: 'conflict' });
    await expect(env.execute({ ...cmd, command: 'core.license.remove', input: {} })).rejects.toMatchObject({ code: 'conflict' });

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [bad, problem] of [['rubbish', 'malformed'], [signed(claimsOf(), { key: stranger.privateKey }), 'signature']] as const) {
      const k = kernel({ key: bad });
      await k.license.fresh();
      expect([k.license.state(), k.license.problem, k.license.canWrite('probe')]).toEqual(['community', problem, false]);
      expect(error.mock.lastCall?.join(' ')).toMatch(/KOLES_LICENSE_KEY is not accepted/);
      expect(error.mock.lastCall?.join(' ')).not.toContain(bad);
    }
    for (const none of [undefined, null, '', '  ']) expect(kernel({ key: none }).license.fromEnv).toBe(false);
  });

  it('a stored key this build no longer trusts: Community with the reason, said once', async () => {
    await set(alex, key);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const k = kernel({ publicKeys: {} });
    for (let i = 0; i < 3; i++, clock += LICENSE_TTL_MS) await k.license.fresh();
    expect([k.license.state(), k.license.problem]).toEqual(['community', 'signature']);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('who sees it', () => {
  it('owners and admins of a team space, and the administrator anywhere; others hear nothing', async () => {
    await set(alex, licenseKey({ features: ['probe', 'sso.oidc', 'other'], seats: 1 }));
    const mine = (await me(alex)).license!;
    expect(mine).toMatchObject({ state: 'active', org: 'Acme Ltd', tier: 'pro', seats: 1, people: 3, manage: 'here', admin: true, revoked: false, problem: null, graceUntil: new Date(GRACE_ENDS).toISOString() });
    expect(mine.features).toEqual([{ name: 'probe', built: true }, { name: 'sso.oidc', built: true }, { name: 'other', built: false }]);
    const his = (await me(bob, 'globex')).license!;
    // anybody may create a team space: its owner hears whether Pro works, not whose license it is, how long and for how many
    expect(his).toEqual({ state: 'active', problem: null, org: null, tier: null, expiresAt: null, graceUntil: null, seats: null, people: null, features: (mine.features as Array<{ built: boolean }>).filter((f) => f.built), manage: 'admin', admin: false });
    expect((await me(maria)).license).toBeUndefined();
    // everyone owns a personal space: only the administrator sees the license there
    const own = async (jar: Jar) => {
      const r = await web.json(jar, 'POST', '/v1/spaces', { name: 'Mine', kind: 'personal' });
      return (await me(jar, r.body.result.slug)).license;
    };
    expect(await own(maria)).toBeUndefined();
    expect(await own(alex)).toMatchObject({ manage: 'here' });
  });

  it('a Community build says nothing about licenses, with a key or without', async () => {
    const plain = client(kernel({ key }, { edition: undefined }));
    const jar = await plain.signIn(DEV_EMAIL.alex);
    expect((await plain.json(jar, 'GET', '/v1/me', undefined, 'acme')).body).not.toHaveProperty('license');
    expect(JSON.stringify((await plain.json(jar, 'GET', '/v1/openapi.json', undefined, 'acme')).body)).not.toContain('core.license');
    expect((await plain.json(jar, 'POST', '/v1/commands/core.license.set', { input: { key } }, 'acme')).body.error.code).toBe('unknown_command');
    await plain.close();
  });

  it('people: accounts that are not guests in some team space, each once', async () => {
    const before = await licensedPeople(sys.db);
    const add = (tenant: string, account: string, role: string) => sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3)`, [tenant, account, role]);
    await add(DEV.globex, DEV.maria, 'member');
    expect(await licensedPeople(sys.db)).toBe(before);
    const id = '0199a000-0000-7000-8000-0000000a0001';
    await sys.admin.query(`insert into core.account (id, email, name) values ($1, 'guest@example.com', 'Guest')`, [id]);
    await add(DEV.globex, id, 'guest');
    expect(await licensedPeople(sys.db)).toBe(before);
    await sys.admin.query(`update core.membership set role = 'member' where account_id = $1`, [id]);
    expect(await licensedPeople(sys.db)).toBe(before + 1);
    // the only seat was taken long ago: nobody is stopped
    await set(alex, licenseKey({ seats: 1 }));
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.invite.create', input: { email: 'more@example.com' } })).resolves.toBeTruthy();
  });
});

/** The license service, played: each answer in turn, the last one for good. */
const answers = (...list: Array<() => Response | Promise<Response>>) => vi.fn<typeof fetch>(async () => (list.length > 1 ? list.shift()! : list[0]!)());
const json = (body: unknown, status = 200) => () => Response.json(body, { status });
const asking = async (f: typeof fetch, opts: LicenseOptions = {}) => {
  if (!opts.key) await sys.admin.query(`insert into core.license (key, set_by) values ($1, $2) on conflict (id) do update set key = excluded.key`, [key, DEV.alex]);
  const k = kernel({ refresh: true, fetch: f, ...opts });
  await k.license.fresh();
  return k;
};
const flood = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(8192).fill(32)) }));

describe('the question about a renewal (KOLES_LICENSE_REFRESH=1)', () => {
  const renewed = licenseKey({ issuedAt: new Date(ISSUED + 300 * DAY_MS).toISOString(), expiresAt: new Date(EXPIRES + 365 * DAY_MS).toISOString() });
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));

  it('off, as by default: not one request, whatever the server does', async () => {
    const f = vi.fn<typeof fetch>();
    const global = vi.spyOn(globalThis, 'fetch');
    const k = await asking(f, { refresh: undefined });
    k.license.start();
    expect(await k.license.refresh()).toBe('off');
    await k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'probe.item.create', input: { title: 'no phone home' } });
    k.license.stop();
    expect(f).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });

  it('sends the key and nothing else, to one address, without following it elsewhere', async () => {
    const f = answers(json({ status: 'active' }));
    expect(await (await asking(f)).license.refresh()).toBe('current');
    const [url, init] = f.mock.calls[0]!;
    expect([url, init!.method, init!.redirect, JSON.parse(init!.body as string)]).toEqual([LICENSE_REFRESH_URL, 'POST', 'error', { key }]);
    expect(init!.headers).toEqual({ 'content-type': 'application/json' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it('no key, or a bad one: there is nothing to ask about', async () => {
    const f = answers(json({ status: 'active' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await kernel({ refresh: true, fetch: f }).license.refresh()).toBe('none');
    expect(await kernel({ refresh: true, fetch: f, key: 'rubbish' }).license.refresh()).toBe('none');
    expect(f).not.toHaveBeenCalled();
  });

  it('valid with a renewed key: stored, and every process has it', async () => {
    const k = await asking(answers(json({ status: 'active', key: renewed })));
    expect(await k.license.refresh()).toBe('renewed');
    expect(k.license.claims?.expiresAt).toBe(new Date(EXPIRES + 365 * DAY_MS).toISOString());
    await sys.k.license.reload();
    expect(sys.k.license.claims?.expiresAt).toBe(k.license.claims?.expiresAt);
    // from the environment: not stored, the administrator is told
    await sys.admin.query('delete from core.license');
    const env = await asking(answers(json({ status: 'active', key: renewed })), { key });
    expect(await env.license.refresh()).toBe('renewed');
    expect([env.license.renewable, env.license.claims?.expiresAt]).toEqual([true, claimsOf().expiresAt]);
    expect((await sys.admin.query('select 1 from core.license')).rowCount).toBe(0);
  });

  it('a new key is not taken on trust: a stranger’s, another license’s or an older one changes nothing', async () => {
    const later = { issuedAt: new Date(ISSUED + DAY_MS).toISOString() };
    for (const bad of [signed(claimsOf(later), { key: stranger.privateKey }), licenseKey({ ...later, licenseId: '0194f0c2-7b1e-7c3a-9d55-000000000000' }), licenseKey({ issuedAt: new Date(ISSUED - 1).toISOString() }), licenseKey({ features: ['probe', 'other'] }), 'rubbish']) {
      const k = await asking(answers(json({ status: 'active', key: bad })));
      expect(await k.license.refresh()).toBe('current');
      expect(k.license.claims).toEqual(claimsOf());
    }
  });

  it('a renewed key that ends earlier or gives fewer features does not replace the present one', async () => {
    const later = { issuedAt: new Date(ISSUED + DAY_MS).toISOString() };
    for (const less of [{ expiresAt: new Date(EXPIRES - DAY_MS).toISOString() }, { gracePeriod: 0 }, { features: [], expiresAt: new Date(EXPIRES + DAY_MS).toISOString() }]) {
      const k = await asking(answers(json({ status: 'active', key: licenseKey({ ...later, ...less }) })));
      expect(await k.license.refresh()).toBe('current');
      expect(k.license.claims).toEqual(claimsOf());
    }
  });

  it('once the present key is over, a renewal with fewer features is taken', async () => {
    const fewer = { issuedAt: new Date(ISSUED + DAY_MS).toISOString(), expiresAt: new Date(EXPIRES + 365 * DAY_MS).toISOString(), features: [] };
    const k = await asking(answers(json({ status: 'active', key: licenseKey(fewer) })));
    clock = GRACE_ENDS - 1;
    expect(await k.license.refresh()).toBe('current');
    clock = GRACE_ENDS;
    expect(await k.license.refresh()).toBe('renewed');
    expect(k.license.claims).toMatchObject({ features: [], expiresAt: fewer.expiresAt });
  });

  it('"revoked" about the old key does not stick to one entered meanwhile', async () => {
    let k: Kernel;
    k = await asking(
      answers(async () => {
        await sys.admin.query('update core.license set key = $1', [licenseKey({ org: 'Entered meanwhile' })]);
        await k.license.reload();
        return Response.json({ status: 'revoked' });
      }),
    );
    expect(await k.license.refresh()).toBe('current');
    expect(k.license.revoked).toBe(false);
  });

  it('a key entered while the answer was on its way is not overwritten', async () => {
    const entered = licenseKey({ org: 'Entered meanwhile' });
    const k = await asking(
      answers(async () => {
        await sys.admin.query('update core.license set key = $1', [entered]);
        return Response.json({ status: 'active', key: renewed });
      }),
    );
    await k.license.refresh();
    expect(k.license.claims?.org).toBe('Entered meanwhile');
  });

  it('revoked: the administrator is told, the dates decide as before', async () => {
    const k = await asking(answers(json({ status: 'revoked', key: renewed })));
    expect(await k.license.refresh()).toBe('revoked');
    expect([k.license.revoked, k.license.state(), k.license.canWrite('probe'), k.license.claims]).toEqual([true, 'active', true, claimsOf()]);
    clock = GRACE_ENDS;
    expect([k.license.state(), k.license.canWrite('probe')]).toEqual(['readonly', false]);
  });

  it('no answer — a timeout, no network, 500, nonsense, a flood: active stays active, grace grace, and past the grace nothing comes back', async () => {
    const silent: Array<() => Response | Promise<Response>> = [() => Promise.reject(new DOMException('timed out', 'TimeoutError')), () => Promise.reject(new TypeError('fetch failed')), json({ status: 'active', key: renewed }, 500), json(['?']), () => new Response('<html>'), flood];
    for (const fail of silent) {
      clock = ISSUED + DAY_MS;
      const k = await asking(answers(fail));
      for (const [at, state, writes] of [[EXPIRES - 1, 'active', true], [EXPIRES, 'grace', true], [GRACE_ENDS - 1, 'grace', true], [GRACE_ENDS, 'readonly', false]] as const) {
        clock = at;
        expect(await k.license.refresh()).toBe('unreachable');
        expect([k.license.state(), k.license.canWrite('probe')]).toEqual([state, writes]);
      }
    }
  });
});

it('installing the paid probe twice changes nothing', async () => expect(await installModule(sys.cfg.adminUrl, pro)).toEqual([]));
