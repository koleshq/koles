/**
 * What a license opens and closes (ADR 0025), on the paid probe module: in each of the four states, for a module in this
 * process and in another one. The rule under test: reading, erasing and what the system does by itself never stop; a
 * person's write does; Community notices nothing; a new key brings everything back without a restart.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttp, DAY_MS, defineModule, DEV, DEV_EMAIL, exportManifest, toolsFor, type KernelOptions } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { EXPIRES, GRACE_ENDS, ISSUED, licenseKey, TEST_KEYS } from './license-kit.ts';
import { agent, makeToken } from './mcp-kit.ts';
import probe from './probe/probe.ts';
import pro from './probe/probe-pro.ts';

let clock = ISSUED;
const now = () => clock;
const licensed: Pick<KernelOptions, 'license' | 'adminEmail' | 'edition'> = { edition: 'pro', adminEmail: DEV_EMAIL.alex, license: { publicKeys: TEST_KEYS, now } };
type Sys = Awaited<ReturnType<typeof boot>>;

const STATES = ['community', 'active', 'grace', 'readonly'] as const;
type State = (typeof STATES)[number];
const AT: Record<State, number> = { community: ISSUED, active: EXPIRES - 1, grace: GRACE_ENDS - 1, readonly: GRACE_ENDS };
const writes = (s: State) => s === 'active' || s === 'grace';

async function enter(sys: Sys, state: State) {
  await sys.admin.query('delete from core.license');
  if (state !== 'community') await sys.admin.query('insert into core.license (key, set_by) values ($1, $2)', [licenseKey(), DEV.alex]);
  clock = AT[state];
  await sys.k.license.reload();
}

const alex = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' as const };
const maria = { ...alex, actorId: DEV.maria };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error & { code?: string }) => e.code ?? e.message);
const rows = async (sys: Sys, title?: string) => (await sys.admin.query(`select id, title, hits from mod_probe_pro.note where tenant_id = $1 and ($2::text is null or title = $2) order by id`, [DEV.acme, title ?? null])).rows as Array<{ id: string; title: string; hits: number }>;

const steps = (title: string) => [{ command: 'probe.item.create', input: { title } }, { command: 'probe_pro.note.create', input: { title } }];

describe.each(['in this process', 'in another process'])('a paid module %s', (where) => {
  const remote = where === 'in another process';
  let sys: Sys;
  let stop: (() => Promise<void>) | undefined;
  const create = (title: string) => sys.k.execute({ ...alex, command: 'probe_pro.note.create', input: { title } }).then((r) => (r.result as { id: string }).id);

  beforeAll(async () => {
    const name = remote ? 'koles_test_license_net' : 'koles_test_license_gate';
    if (remote) {
      const host = await boot(name, [pro], { seed: false, events: false, kernel: licensed });
      const http = createHttp(host.k, null, { dev: true });
      const server = http.listen(0, '127.0.0.1') as Server;
      await once(server, 'listening');
      sys = await boot(name, [probe], { fresh: false, events: false, kernel: licensed, remotes: [{ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, manifest: exportManifest(pro) }] });
      stop = async () => {
        server.close();
        await http.close();
        await host.close();
      };
      // the host reads the row on its own: at most a minute later, and here the clock has jumped further
    } else sys = await boot(name, [probe, pro], { events: false, kernel: licensed });
    await enter(sys, 'active');
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe_pro', true);
  });
  afterAll(async () => {
    await sys.close();
    await stop?.();
  });

  it.each(STATES)('%s: who may do what', async (state) => {
    await enter(sys, 'active');
    if (remote) clock -= DAY_MS; // so that the next step is more than a minute away for the host too
    const [a, b] = [await create('a'), await create('b')];
    await enter(sys, state);
    const want = writes(state) ? 'ok' : 'license_required';
    const run = (command: string, input: unknown, source: 'ui' | 'api' | 'ai' = 'ui') => code(sys.k.execute({ ...alex, source, command, input }));
    for (const source of ['ui', 'api', 'ai'] as const) expect(await run('probe_pro.note.create', { title: state }, source), source).toBe(want);
    expect(await run('probe_pro.note.delete', { id: a })).toBe(want);
    expect(await run('probe_pro.note.erase', { id: b })).toBe('ok');
    expect(await code(sys.k.query({ ...alex, command: 'probe_pro.note.list', input: {} }))).toBe('ok');
    // Community code next to it
    expect(await run('probe.item.create', { title: 'free' })).toBe('ok');
    // off and back on — in any state: what is there stays readable and can be erased, and is no more writable than before
    const c = await (async () => {
      await enter(sys, 'active');
      const id = await create('c');
      await enter(sys, state);
      return id;
    })();
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe_pro', false);
    expect(await code(sys.k.query({ ...alex, command: 'probe_pro.note.list', input: {} }))).toBe('module_disabled');
    expect(await code(sys.k.setEnabled(DEV.acme, DEV.alex, 'probe_pro', true))).toBe('ok');
    expect(await code(sys.k.query({ ...alex, command: 'probe_pro.note.list', input: {} }))).toBe('ok');
    expect(await run('probe_pro.note.erase', { id: c })).toBe('ok');
    expect(await run('probe_pro.note.create', { title: state })).toBe(want);
    // on for the first time — with a license; switching it off beforehand is not a way around
    await sys.k.setEnabled(DEV.globex, DEV.bob, 'probe_pro', false);
    expect(await code(sys.k.setEnabled(DEV.globex, DEV.bob, 'probe_pro', true))).toBe(want);
    await sys.admin.query(`delete from core.tenant_module where module = 'probe_pro' and tenant_id = $1`, [DEV.globex]);
  });

  it('the refusal is the same words, and comes after those that matter more', async () => {
    await enter(sys, 'readonly');
    const say = (who: { tenantId: string; actorId: string; source: 'ui' }, input: unknown) => sys.k.execute({ ...who, command: 'probe_pro.note.create', input }).catch((e: { code: string; message: string }) => [e.code, e.message]);
    expect(await say(alex, { title: 'x' })).toEqual(['license_required', 'Read-only: ask your server admin.']);
    expect((await say({ ...alex, actorId: DEV.bob }, { title: 'x' }) as string[])[0]).toBe('forbidden');
  });
});

describe('inside one process', () => {
  let sys: Sys;
  let web: ReturnType<typeof client>;
  let jar: Jar;
  const create = (title: string) => sys.k.execute({ ...alex, command: 'probe_pro.note.create', input: { title } }).then((r) => (r.result as { id: string }).id);
  const enabledIn = async (tenant: string) => (await sys.admin.query(`select module from core.tenant_module where tenant_id = $1 and enabled order by module`, [tenant])).rows.map((r) => r.module as string);

  beforeAll(async () => {
    sys = await boot('koles_test_license_one', [probe, pro], { events: false, kernel: licensed });
    web = client(sys.k, { mcp: { rate: null } });
    jar = await web.signIn(DEV_EMAIL.alex);
    await enter(sys, 'active');
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe_pro', true);
  });
  afterAll(async () => {
    await web.close();
    await sys.close();
  });
  beforeEach(() => enter(sys, 'active'));

  it('HTTP says 402 `license_required`; switching the module on says it too', async () => {
    await enter(sys, 'readonly');
    const r = await web.json(jar, 'POST', '/v1/commands/probe_pro.note.create', { input: { title: 'x' } }, 'acme');
    expect([r.status, r.body.error.code]).toEqual([402, 'license_required']);
    const batch = await web.json(jar, 'POST', '/v1/batch', { steps: [{ command: 'probe_pro.note.create', input: { title: 'x' } }] }, 'acme');
    expect([batch.status, batch.body.error.code]).toEqual([402, 'license_required']);
    const bob = await web.signIn(DEV_EMAIL.bob);
    expect((await web.json(bob, 'PUT', '/v1/modules/probe_pro', { enabled: true }, 'globex')).status).toBe(402);
    // a header cannot make a person the system
    expect((await web.json(jar, 'POST', '/v1/commands/probe_pro.note.create', { input: { title: 'x' } }, 'acme', { 'x-koles-source': 'system' })).status).toBe(402);
    expect((await web.json(jar, 'POST', '/v1/queries/probe_pro.note.list', { input: {} }, 'acme')).status).toBe(200);
  });

  it('a batch with one closed command is undone whole', async () => {
    await enter(sys, 'readonly');
    expect(await code(sys.k.executeBatch({ ...alex, steps: steps('half') }))).toBe('license_required');
    expect((await sys.admin.query(`select 1 from core.entity where title = 'half'`)).rowCount).toBe(0);
    await enter(sys, 'grace');
    expect(await code(sys.k.executeBatch({ ...alex, steps: steps('whole') }))).toBe('ok');
    expect((await sys.admin.query(`select 1 from core.entity where title = 'whole'`)).rowCount).toBe(2);
  });

  it('what was done under a license is undone without one', async () => {
    const { txId } = await sys.k.executeBatch({ ...alex, steps: [{ command: 'probe_pro.note.create', input: { title: 'undo me' } }] });
    await enter(sys, 'readonly');
    expect(await sys.k.undo({ ...alex, txId })).toMatchObject({ undone: [{ title: 'undo me' }], conflicts: [] });
  });

  it('events are delivered and jobs run in every state; the job that deletes stops itself', async () => {
    const id = await create('poked');
    await create('old');
    for (const [i, state] of STATES.entries()) {
      await enter(sys, state);
      const event = { id: randomUUID(), name: 'probe_pro.note.poked', tenantId: DEV.acme, actorId: DEV.alex, payload: { id }, at: new Date().toISOString() };
      expect(await sys.k.consume('probe_pro', event), state).toBe(1);
      expect((await rows(sys, 'poked'))[0]!.hits).toBe(i + 1);
      expect((await sys.k.runJob('probe_pro', 'count', { tenantId: DEV.acme })).failed).toEqual([]);
      if (!writes(state)) {
        expect((await sys.k.runJob('probe_pro', 'retention', { tenantId: DEV.acme })).ran[0]!.result).toEqual({ deleted: 0, stopped: true });
        await enter(sys, 'active');
        expect(await rows(sys, 'old')).toHaveLength(1);
      }
      if (state === 'community') continue;
      if (state === 'active') {
        expect((await sys.k.runJob('probe_pro', 'retention', { tenantId: DEV.acme })).ran[0]!.result).toEqual({ deleted: 1, stopped: false });
        await create('old');
      }
    }
  });

  it.each(['community', 'readonly'] as const)('%s: a space is created and becomes a team; the paid module stays off until it is paid for', async (state) => {
    await enter(sys, state);
    const team = await web.json(jar, 'POST', '/v1/spaces', { name: `Team ${state}` });
    expect(team.status).toBe(200);
    expect(await enabledIn(team.body.result.id)).toEqual(['probe']);
    const who = await web.signIn(`p-${state}@example.com`);
    const personal = (await web.json(who, 'GET', '/v1/me')).body.spaces[0] as { slug: string } | undefined;
    const slug = personal?.slug ?? (await web.json(who, 'POST', '/v1/spaces', { name: 'Mine', kind: 'personal' })).body.result.slug;
    const made = await web.json(who, 'POST', '/v1/commands/core.space.makeTeam', { input: { name: `Was personal ${state}` } }, slug);
    expect(made.status).toBe(200);
    expect(await enabledIn(made.body.result.id)).toEqual(['probe']);
    await enter(sys, 'active');
    await sys.k.setEnabled(team.body.result.id, DEV.alex, 'probe_pro', true);
    expect(await enabledIn(team.body.result.id)).toEqual(['probe', 'probe_pro']);
  });

  it('with a license a new space has the paid module, seeded', async () => {
    const team = await web.json(jar, 'POST', '/v1/spaces', { name: 'Paid team' });
    expect(await enabledIn(team.body.result.id)).toEqual(['probe', 'probe_pro']);
    expect((await sys.admin.query(`select title from mod_probe_pro.note where tenant_id = $1`, [team.body.result.id])).rows).toEqual([{ title: 'seeded' }]);
  });

  it('active → read-only → active: the same rows, the module on, and writing again without a restart', async () => {
    await create('kept');
    const before = await rows(sys);
    await enter(sys, 'readonly');
    await code(create('no'));
    expect(await rows(sys)).toEqual(before);
    expect(await enabledIn(DEV.acme)).toContain('probe_pro');
    // the way an administrator does it
    const r = await web.json(jar, 'POST', '/v1/commands/core.license.set', { input: { key: licenseKey({ expiresAt: new Date(clock + 365 * DAY_MS).toISOString() }) } }, 'acme');
    expect(r.status).toBe(200);
    expect(await rows(sys)).toEqual(before);
    expect(await code(create('yes'))).toBe('ok');
  });

  it('a license without this feature opens nothing, whatever its tier', async () => {
    await sys.admin.query('update core.license set key = $1', [licenseKey({ features: ['audit', 'other'], tier: 'enterprise' })]);
    await sys.k.license.reload();
    expect(sys.k.license.state()).toBe('active');
    expect(await code(create('x'))).toBe('license_required');
  });

  it('closed commands are not offered: `/v1/me`, OpenAPI, AI, MCP — where the refusal tells nothing', async () => {
    const { token } = await makeToken(web, jar, 'acme', { scopes: ['read', 'write', 'delete'] });
    const mcp = agent(web, token);
    const offered = async () => {
      const mine = (await web.json(jar, 'GET', '/v1/me', undefined, 'acme')).body.commands.map((c: { name: string }) => c.name) as string[];
      const paths = Object.keys((await web.json(jar, 'GET', '/v1/openapi.json', undefined, 'acme')).body.paths);
      const tools = (await toolsFor(sys.k, DEV.acme, DEV.alex)).tools.map((t) => t.command);
      const catalogue = (await mcp.all()).map((r) => r.join(' '));
      const has = (n: string) => [mine.includes(n), paths.includes(`/v1/commands/${n}`), tools.includes(n), catalogue.some((r) => r.includes(n))];
      return { create: has('probe_pro.note.create'), erase: has('probe_pro.note.erase'), free: has('probe.item.create'), list: [paths.includes('/v1/queries/probe_pro.note.list'), catalogue.some((r) => r.includes('probe_pro.note.list'))] };
    };
    const all = [true, true, true, true];
    expect(await offered()).toEqual({ create: all, erase: all, free: all, list: [true, true] });
    await enter(sys, 'readonly');
    expect(await offered()).toEqual({ create: all.map(() => false), erase: all, free: all, list: [true, true] });
    const closed = await mcp.execute('probe_pro.note.create', { title: 'x' });
    const unknown = await mcp.execute('probe_pro.note.teleport', { title: 'x' });
    expect(closed.error).toEqual(unknown.error);
    expect(closed.error.message).toBe('no such capability');
    expect(await mcp.query({ op: 'run', name: 'probe_pro.note.list' }).then((r: { error?: unknown }) => r.error)).toBeUndefined();
    // tokens do not depend on a license, and none of them reaches it
    expect(await makeToken(web, jar, 'acme')).toBeTruthy();
    expect((await mcp.all()).flat().join(' ')).not.toContain('core.license');
  });

  it('a plan of AI cannot get around it', async () => {
    await enter(sys, 'readonly');
    const r = await web.json(jar, 'POST', '/v1/ai/apply', { runId: randomUUID(), steps: [{ command: 'probe_pro.note.create', input: { title: 'by ai' } }] }, 'acme');
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await rows(sys, 'by ai')).toEqual([]);
  });

  it('a member is refused like the owner, and hears nothing about the license itself', async () => {
    await enter(sys, 'readonly');
    expect(await code(sys.k.execute({ ...maria, command: 'probe_pro.note.create', input: { title: 'x' } }))).toBe('license_required');
    const hers = await web.signIn(DEV_EMAIL.maria);
    expect((await web.json(hers, 'GET', '/v1/me', undefined, 'acme')).body).not.toHaveProperty('license');
  });
});

it('a wrong declaration stops the start', () => {
  const m = { name: 'x', version: '0', title: 'X', migrations: '', entities: {}, permissions: { roles: {} }, commands: {} };
  expect(() => defineModule({ ...m, license: { feature: 'Not a name' } })).toThrow(/license feature/);
  expect(() => defineModule({ ...m, commands: { 'x.a': { ...pro.commands['probe_pro.note.erase'] } } })).toThrow(/needs no license/);
});

/** The run that proves Community does not depend on a license (`KOLES_TEST_LICENSE=readonly`, scripts/verify.sh) really has an ended one. */
it.runIf(process.env.KOLES_TEST_LICENSE === 'readonly')('every other test of this run works on an ended license', async () => {
  const sys = await boot('koles_test_license_env', [probe], { events: false });
  expect(sys.k.license.state()).toBe('readonly');
  await sys.close();
});
