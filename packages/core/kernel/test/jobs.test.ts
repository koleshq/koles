/**
 * ADR 0017 §1–2 (lane L5a-2a): module jobs, the system actor, system commands, the account's time zone and the
 * caller's role inside a command. Through the probe module (its `sweep` job and `probe.item.sweep` system command).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBoss } from 'pg-boss';
import { cronError, Db, DEV, DEV_EMAIL, EventBus, Kernel, KolesError, openapi, SYSTEM_ACTOR_ID, SYSTEM_EMAIL, toolsFor, type ModuleManifest } from '../src/index.ts';
import { canonicalTimeZone } from '../src/spaces.ts';
import probe from './probe/probe.ts';
import { boot, client, until, type Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;

type Who = { tenantId: string; actorId: string; source: 'ui' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'ui' };
const create = async (who: Who, title: string, secret = false) => ((await sys.k.execute({ ...who, command: 'probe.item.create', input: { title, secret } })).result as { id: string }).id;
const hits = async (id: string) => (await sys.admin.query(`select hits from mod_probe.item where id = $1`, [id])).rows[0].hits as number;
const retitle = (id: string, title: string) => sys.admin.query(`update mod_probe.item set title = $2 where id = $1`, [id, title]);

beforeAll(async () => {
  sys = await boot('koles_test_jobs', [probe], { events: false });
  web = client(sys.k);
  alex = await web.signIn(DEV_EMAIL.alex);
});
afterAll(async () => {
  await web?.close();
  await sys?.close();
});

/* ======================================================================== declaration */

const withJob = (job: NonNullable<ModuleManifest['jobs']>[string], name = 'sweep'): ModuleManifest => ({ ...probe, jobs: { [name]: job } });
const build = (m: ModuleManifest) => () => new Kernel({ db: new Db('postgres://nobody@127.0.0.1:1/none'), modules: [m], internalSecret: 'x' });

describe('a job declaration is checked at startup (ADR 0017 §1)', () => {
  it('cron: 5 fields, ranges, steps, lists, names', () => {
    for (const ok of ['* * * * *', '*/5 * * * *', '0 9 * * 1-5', '17 3 1,15 JAN-MAR SUN', '0 0 * * 7']) expect(cronError(ok)).toBeNull();
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '*/0 * * * *', '5-1 * * * *', 'every minute please x', '@daily']) expect(cronError(bad)).not.toBeNull();
  });

  it('a bad cron, a foreign or unknown command, a non-system command or an input the schema rejects → the kernel is not built', () => {
    expect(build(withJob({ schedule: '61 * * * *', command: 'probe.item.sweep', input: { mark: 'x' } }))).toThrow(/module probe, job sweep: schedule/);
    expect(build(withJob({ schedule: '* * * * *', command: 'tasks.task.purge' }))).toThrow(/not a command of probe/);
    expect(build(withJob({ schedule: '* * * * *', command: 'probe.item.nope' }))).toThrow(/unknown command/);
    expect(build(withJob({ schedule: '* * * * *', command: 'probe.item.create', input: { title: 'x' } }))).toThrow(/must be a system command/);
    expect(build(withJob({ schedule: '* * * * *', command: 'probe.item.sweep', input: { mark: '' } }))).toThrow(/input does not match/);
    expect(build(withJob({ schedule: '* * * * *', command: 'probe.item.sweep', input: { mark: 'x' } }, 'bad name'))).toThrow(/job name/);
    expect(build(probe)).not.toThrow();
  });
});

/* ======================================================================== ticks */

describe('a tick runs in every space where the module is enabled, as the system actor', () => {
  it('runs where probe is enabled and not where it is switched off', async () => {
    const a = await create(A, 'sweep-me');
    const b = await create(B, 'sweep-me');
    await sys.k.setEnabled(DEV.globex, DEV.bob, 'probe', false);
    try {
      const run = await sys.k.runJob('probe', 'sweep');
      expect(run.job).toBe('probe.sweep');
      expect(run.ran.map((r) => r.tenantId)).toEqual([DEV.acme]);
      expect(run.failed).toEqual([]);
      expect(await hits(a)).toBe(1);
      expect(await hits(b)).toBe(0);
      // one space only
      expect((await sys.k.runJob('probe', 'sweep', { tenantId: DEV.globex })).ran).toEqual([]);
    } finally {
      await sys.k.setEnabled(DEV.globex, DEV.bob, 'probe', true);
    }
    const run = await sys.k.runJob('probe', 'sweep', { tenantId: DEV.globex });
    expect(run.ran.map((r) => r.tenantId)).toEqual([DEV.globex]);
    expect(await hits(b)).toBe(1);
  });

  it('a failure in one space is logged and does not stop the others', async () => {
    const a = await create(A, 'sweep-me');
    const fail = await create(B, 'sweep-fail');
    try {
      const run = await sys.k.runJob('probe', 'sweep');
      expect(run.failed).toEqual([{ tenantId: DEV.globex, error: expect.objectContaining({ message: expect.stringMatching(/on purpose/) }) }]);
      expect(run.ran.map((r) => r.tenantId)).toEqual([DEV.acme]);
      expect(await hits(a)).toBe(1);
    } finally {
      await retitle(fail, 'fixed');
    }
  });

  it('the system actor: audited as itself with source=system and {job, tick}; no role, every can, sees secrets; a repeated tick replays', async () => {
    await create(A, 'Private of Alex', true);
    const a = await create(A, 'sweep-me');
    const tick = '2026-09-28T03:17:00.000Z';
    const first = await sys.k.runJob('probe', 'sweep', { tenantId: DEV.acme, tick });
    expect(first.ran[0]).toMatchObject({ replayed: false, result: { mark: 'swept', role: null, can: true, seesSecret: true } });
    const again = await sys.k.runJob('probe', 'sweep', { tenantId: DEV.acme, tick }); // at-least-once delivery of the same tick
    expect(again.ran[0]!.replayed).toBe(true);
    expect(await hits(a)).toBe(1);
    const audit = (await sys.admin.query(`select actor_id, source, meta from core.audit_log where command = 'probe.item.sweep' and meta->>'tick' = $1`, [tick])).rows;
    expect(audit).toEqual([{ actor_id: SYSTEM_ACTOR_ID, source: 'system', meta: { job: 'probe.sweep', tick } }]);
    const key = (await sys.admin.query(`select key from core.command_log where command = 'probe.item.sweep' and key like $1`, [`%${tick}`])).rows;
    expect(key).toEqual([{ key: `job:probe.sweep:${DEV.acme}:${tick}` }]);
  });

  it('a subscriber of an event the system actor caused runs as it too; the same event from a non-member is refused', async () => {
    const id = await create(A, 'Poked by the system', true);
    const event = { id: crypto.randomUUID(), name: 'probe.item.poked', tenantId: DEV.acme, actorId: SYSTEM_ACTOR_ID, payload: { id }, at: new Date().toISOString() };
    expect(await sys.k.consume('probe', event)).toBe(1);
    expect(await hits(id)).toBe(1);
    const row = (await sys.admin.query(`select actor_id, source from core.audit_log where command = 'probe.item.hit' and input->>'id' = $1`, [id])).rows;
    expect(row).toEqual([{ actor_id: SYSTEM_ACTOR_ID, source: 'event' }]);
    await expect(sys.k.consume('probe', { ...event, id: crypto.randomUUID(), tenantId: DEV.globex, actorId: DEV.alex })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('pg-boss: the schedule is registered in UTC, a stale job.* schedule is dropped, a delivered tick runs through runJob', async () => {
    const raw = new PgBoss({ connectionString: sys.cfg.queueUrl });
    await raw.start();
    await raw.createQueue('job.probe.gone');
    await raw.schedule('job.probe.gone', '0 0 * * *', null, { tz: 'UTC' });
    await raw.stop({ graceful: false });
    const bus = new EventBus(sys.k, sys.cfg.queueUrl);
    await bus.start({ dispatch: false, consume: false, jobs: true });
    try {
      const names = await bus.jobSchedules();
      // The module's job, and the core's own (ADR 0018 §2: the purge of deleted messages' text; §3: the inbox wake; §4 / M4:
      // the sweep of recordings whose transcription was lost; §5 / K6: the re-journal after a field class change; the purge of deleted files; ADR 0027: webhooks waiting for another try; ADR 0030: texts that did not settle) — the stale one is gone.
      expect(names.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
        { name: 'job.core.api.purge', cron: '17 3 * * *', timezone: 'UTC' },
        { name: 'job.core.collab.settle', cron: '* * * * *', timezone: 'UTC' },
        { name: 'job.core.field.reclass', cron: '* * * * *', timezone: 'UTC' },
        { name: 'job.core.file.purge', cron: '37 * * * *', timezone: 'UTC' },
        { name: 'job.core.file.transcribe', cron: '* * * * *', timezone: 'UTC' },
        { name: 'job.core.inbox.wake', cron: '* * * * *', timezone: 'UTC' },
        { name: 'job.core.message-purge', cron: '*/5 * * * *', timezone: 'UTC' },
        { name: 'job.core.webhook.sweep', cron: '* * * * *', timezone: 'UTC' },
        { name: 'job.probe.sweep', cron: '17 3 * * *', timezone: 'UTC' },
      ]);
      const a = await create(A, 'sweep-me');
      await bus.fireJob('probe', 'sweep');
      await until(async () => bus.ticks.length > 0, 15_000);
      expect(bus.ticks[0]).toMatchObject({ job: 'probe.sweep', ran: 2, failed: 0 });
      expect(bus.ticks[0]!.tick).toMatch(/:00\.000Z$/); // the minute the job was created in
      expect(await hits(a)).toBe(1);
    } finally {
      await bus.stop();
    }
  });
});

/* ======================================================================== system commands */

describe('a system command runs only as the system actor', () => {
  it('HTTP /v1/commands and /v1/batch → 403; the bus refuses a person and a non-privileged system actor', async () => {
    const r = await web.json(alex, 'POST', '/v1/commands/probe.item.sweep', { input: { mark: 'x' } }, 'acme');
    expect(r.status).toBe(403);
    const b = await web.json(alex, 'POST', '/v1/batch', { steps: [{ command: 'probe.item.sweep', input: { mark: 'x' } }] }, 'acme');
    expect(b.status).toBe(403);
    await expect(sys.k.execute({ ...A, command: 'probe.item.sweep', input: { mark: 'x' } })).rejects.toMatchObject({ code: 'forbidden' });
    // the plain entry point never elevates, even with the system actor's id
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: SYSTEM_ACTOR_ID, source: 'api', command: 'probe.item.sweep', input: { mark: 'x' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: SYSTEM_ACTOR_ID, source: 'api', command: 'probe.item.create', input: { title: 'x' } })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('not in the palette (/v1/me), not an AI tool, not applicable through an AI plan, not in the OpenAPI', async () => {
    const me = await web.json(alex, 'GET', '/v1/me', undefined, 'acme');
    const names = me.body.commands.map((c: { name: string }) => c.name);
    expect(names).toContain('probe.item.create');
    expect(names).not.toContain('probe.item.sweep');
    expect((await toolsFor(sys.k, DEV.acme, DEV.alex)).tools.map((t) => t.command)).not.toContain('probe.item.sweep');
    const apply = await web.json(alex, 'POST', '/v1/ai/apply', { runId: crypto.randomUUID(), steps: [{ command: 'probe.item.sweep', input: { mark: 'x' } }] }, 'acme');
    expect(apply.status).toBe(403);
    const spec = openapi(sys.k.manifests()) as { paths: Record<string, unknown> };
    expect(spec.paths['/v1/commands/probe.item.create']).toBeDefined();
    expect(spec.paths['/v1/commands/probe.item.sweep']).toBeUndefined();
    expect(spec.paths['/v1/me/time-zone']).toBeDefined();
  });
});

/* ======================================================================== the system account */

describe('the system actor is an account that is not a person', () => {
  it('one row, kind=system, created by the migration; a second one is refused by the database', async () => {
    const rows = (await sys.admin.query(`select id, email, name, kind from core.account where kind = 'system'`)).rows;
    expect(rows).toEqual([{ id: SYSTEM_ACTOR_ID, email: SYSTEM_EMAIL, name: 'Система', kind: 'system' }]);
    await expect(sys.admin.query(`insert into core.account (id, email, name, kind) values (gen_random_uuid(), 'x@koles.invalid', 'X', 'system')`)).rejects.toThrow(/account_one_system/);
    await expect(sys.admin.query(`insert into core.account (id, email, name, kind) values (gen_random_uuid(), 'y@koles.invalid', 'Y', 'robot')`)).rejects.toThrow(/account_kind_check/);
  });

  it('cannot sign in: no code is sent to its address and a code sign-in is refused', async () => {
    await expect(web.sendCode(SYSTEM_EMAIL)).rejects.toThrow(/send code 403/);
    expect(web.mailbox.inbox(SYSTEM_EMAIL)).toEqual([]);
    const r = await web.call(null, 'POST', '/api/auth/sign-in/email-otp', { email: SYSTEM_EMAIL, otp: '123456' });
    expect(r.status).toBe(403);
    expect((await sys.admin.query(`select count(*)::int as n from core.session where account_id = $1`, [SYSTEM_ACTOR_ID])).rows[0].n).toBe(0);
  });

  it('cannot be invited into a space and is in no member list', async () => {
    const r = await web.json(alex, 'POST', '/v1/commands/core.invite.create', { input: { email: SYSTEM_EMAIL, role: 'member' } }, 'acme');
    expect(r.status).toBe(403);
    const me = await web.json(alex, 'GET', '/v1/me', undefined, 'acme');
    expect(me.body.members.map((m: { id: string }) => m.id)).not.toContain(SYSTEM_ACTOR_ID);
  });
});

/* ======================================================================== time zone + role in the command */

describe('the account time zone (ADR 0017 §2) and the caller in the command context', () => {
  it('canonical IANA names only: offsets, abbreviations of nothing, empty and unknown names are refused', () => {
    expect(canonicalTimeZone('europe/moscow')).toBe('Europe/Moscow');
    expect(canonicalTimeZone('UTC')).toBe('UTC');
    expect(canonicalTimeZone('Etc/UTC')).toBe('UTC');
    for (const bad of ['+03:00', '-0500', '', '  ', 'Mars/Olympus_Mons']) expect(canonicalTimeZone(bad)).toBeNull();
  });

  it('PUT /v1/me/time-zone stores the canonical name; /v1/me returns it; bad names → 400; signed out → 401', async () => {
    const before = await web.json(alex, 'GET', '/v1/me');
    expect(before.body.account.timeZone).toBeNull();
    const ok = await web.json(alex, 'PUT', '/v1/me/time-zone', { timeZone: 'europe/moscow' });
    expect(ok).toEqual({ status: 200, body: { timeZone: 'Europe/Moscow' } });
    expect((await web.json(alex, 'GET', '/v1/me')).body.account.timeZone).toBe('Europe/Moscow');
    expect((await web.json(alex, 'GET', '/v1/me', undefined, 'acme')).body.account.timeZone).toBe('Europe/Moscow');
    for (const timeZone of ['+03:00', '', 'Mars/Olympus_Mons', 42, undefined]) {
      const r = await web.json(alex, 'PUT', '/v1/me/time-zone', { timeZone });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('bad_input');
    }
    expect((await web.json(null, 'PUT', '/v1/me/time-zone', { timeZone: 'UTC' })).status).toBe(401);
    // an account-level command: audited under the account itself
    const audit = (await sys.admin.query(`select tenant_id, actor_id, input from core.audit_log where command = 'core.account.setTimeZone' order by id`)).rows;
    expect(audit[0]).toEqual({ tenant_id: DEV.alex, actor_id: DEV.alex, input: { timeZone: 'europe/moscow' } });
  });

  it('ctx.timeZoneOf in a command and a query: a member’s zone, UTC when unset or not a member; ctx.role and ctx.can', async () => {
    await web.json(alex, 'PUT', '/v1/me/time-zone', { timeZone: 'Asia/Tokyo' });
    const who = async (accountId: string) => (await sys.k.execute({ ...A, command: 'probe.item.whoami', input: { accountId } })).result;
    expect(await who(DEV.alex)).toEqual({ role: 'owner', canWrite: true, canFly: false, timeZone: 'Asia/Tokyo' });
    expect(await who(DEV.maria)).toMatchObject({ timeZone: 'UTC' }); // a member without a zone
    expect(await who(DEV.bob)).toMatchObject({ timeZone: 'UTC' }); // not a member of Acme
    expect(await who('not-an-id')).toMatchObject({ timeZone: 'UTC' });
    const m = await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.maria, source: 'ui', command: 'probe.item.whoami', input: { accountId: DEV.alex } });
    expect(m.result).toEqual({ role: 'member', canWrite: true, canFly: false, timeZone: 'Asia/Tokyo' });
    expect(await sys.k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'probe.zone', input: { accountId: DEV.alex } })).toBe('Asia/Tokyo');
    // Globex does not see Alex's zone — he is not a member there
    expect(await sys.k.query({ tenantId: DEV.globex, actorId: DEV.bob, command: 'probe.zone', input: { accountId: DEV.alex } })).toBe('UTC');
  });

  it('a system command that is not declared by a job is still refused to people (KolesError, not a crash)', async () => {
    const e = await sys.k.execute({ ...B, command: 'probe.item.sweep', input: { mark: 'x' } }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(KolesError);
  });
});
