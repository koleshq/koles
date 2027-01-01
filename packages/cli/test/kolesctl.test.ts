/**
 * kolesctl: what each command checks, writes and would run. Programs are stood in for by a recorder, except in the last part:
 * a real backup of a real database, restored over changed data — with the Postgres 17 client of this machine.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { portableRoles } from '../src/backup.ts';
import { resetDemo } from '../src/demo.ts';
import { doctor, healthy, report, type Probes } from '../src/doctor.ts';
import { readEnv, withValue } from '../src/env.ts';
import { envFile } from '../src/install.ts';
import { main, type World } from '../src/main.ts';
import { Fail, run, typed, type Cmd } from '../src/run.ts';
import { compareVersions, VERSION } from '../src/version.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kolesctl-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
let dir: string;
beforeEach(() => fs.mkdirSync((dir = path.join(root, `t${n++}`))));

const at = () => path.join(dir, 'koles');
const file = () => path.join(dir, '.env');
const installArgs = (...more: string[]) => ['install', '--dir', at(), '--url', 'https://koles.example.com', '--admin-email', 'Me@Example.com', ...more];
const up = (...more: string[]) => ['upgrade', '--dir', dir, ...more];

/** A terminal whose programs only write down that they were called. */
function world(over: Partial<World> & { answers?: (c: Cmd) => string | Error | undefined } = {}) {
  const ran: Cmd[] = [];
  const said: string[] = [];
  const w: World = {
    env: {},
    net: { healthy: () => Promise.resolve(true) },
    say: (l) => said.push(l),
    run: (c) => {
      ran.push(c);
      const a = over.answers?.(c) ?? (c.args.includes('--services') ? 'koles\ndb\n' : c.args.includes('--version') ? 'pg_dump (PostgreSQL) 17.12' : '');
      if (a instanceof Error) return Promise.reject(a);
      if (c.stdout) fs.writeFileSync(c.stdout, 'data');
      return Promise.resolve(a);
    },
    ...over,
  };
  return { w, ran, said, text: () => said.join('\n'), commands: () => ran.map(typed) };
}
const code = async (argv: string[], w: World) => main(argv, w).catch((e: unknown) => (e instanceof Fail ? `${e.code}: ${e.message}` : Promise.reject(e as Error)));

/* ------------------------------------------------------------------ arguments */

describe('arguments', () => {
  it('help, version, and mistakes that name themselves with exit code 2', async () => {
    const { w, text } = world();
    expect(await code(['--help'], w)).toBe(0);
    expect(text()).toMatch(/kolesctl doctor[\s\S]*backup[\s\S]*restore[\s\S]*install[\s\S]*upgrade/);
    expect(await code([], w)).toBe(2);
    for (const [argv, why] of [
      [['dance'], /unknown command "dance"/],
      [['doctor', '--loud'], /Unknown option '--loud'/],
      [['backup', 'here'], /Unexpected argument|too many/],
      [['backup', '--to='], /--to is empty/],
      [['backup'], /set DATABASE_URL/],
      [['backup', '--dir', 'x', '--env-file', 'y'], /do not go together/],
      [['restore'], /which backup/],
      [['restore', 'a', 'b'], /too many arguments: b/],
      [['install'], /--url is needed/],
      [['install', '--url', 'koles.example.com'], /--url is the address/],
      [['install', '--url', 'https://koles.example.com/chat'], /without a path/],
      [['install', '--url', 'https://k.example.com', '--port', '80a'], /--port is a number/],
      [['install', '--url', 'https://k.example.com', '--admin-email', "a'b@c"], /--admin-email/],
      [['install', '--url', 'https://k.example.com', '--version', 'latest'], /latest is not a version/],
      [['upgrade'], /--version is needed/],
      [['demo'], /kolesctl demo reset/],
      [['demo', 'wipe'], /kolesctl demo reset/],
      [['demo', 'reset'], /set DATABASE_URL/],
      [['demo', 'reset', '--dir', 'x', '--env-file', 'y'], /do not go together/],
      [['upgrade', '--version', '1.2'], /takes one release/],
    ] as const) {
      const r = await code([...argv], w);
      expect([argv, r]).toEqual([argv, expect.stringMatching(why)]);
      expect(r).toMatch(/^2: /);
    }
  });

  it('versions are ordered as releases are', () => {
    const order = ['v0.3.9', 'v0.4.0-rc.2', 'v0.4.0-rc.10', 'v0.4.0', 'v0.10.0', 'v1.0.0'];
    expect(order.toReversed().toSorted(compareVersions)).toEqual(order);
  });
});

/* ------------------------------------------------------------------ demo */

describe('demo reset', () => {
  const env = { DATABASE_URL: 'postgres://koles:secret-of-db@db:5432/koles' };
  const ask = async (answer: 'done' | 'no-demo' | 'no-answer' | Error) => {
    const said: string[] = [];
    const asked: string[] = [];
    const r = await resetDemo(env, (l) => said.push(l), async (url) => {
      asked.push(url);
      if (answer instanceof Error) throw answer;
      return answer;
    }).then(() => 0, (e: unknown) => (e as Fail).message);
    return { r, said: said.join('\n'), asked };
  };

  it('waits for the server; a database that is not a demo’s, a silent server and a silent database are errors', async () => {
    const done = await ask('done');
    expect([done.r, done.said, done.asked]).toEqual([0, expect.stringMatching(/new workspaces are ready/), [env.DATABASE_URL]]);
    expect((await ask('no-demo')).r).toMatch(/nothing was touched/);
    expect((await ask('no-answer')).r).toMatch(/is its server running/);
    const broken = await ask(new Error('connect ECONNREFUSED'));
    expect(broken.r).toMatch(/ECONNREFUSED/);
    expect(`${broken.r}${broken.said}`).not.toContain('secret-of-db');
  });

  it('with Docker Compose it asks inside the container', async () => {
    const { w, commands } = world();
    expect(await code(['demo', 'reset', '--dir', dir], w)).toBe(0);
    expect(commands().at(-1)).toMatch(/exec -T koles kolesctl demo reset$/);
  });
});

/* ------------------------------------------------------------------ doctor */

describe('doctor', () => {
  const ENV = { DATABASE_URL: 'postgres://koles@db:5432/koles', KOLES_PG_PASSWORD: 'secret-of-db', KOLES_AUTH_SECRET: 'a'.repeat(32), KOLES_PUBLIC_URL: 'https://koles.example.com', KOLES_SMTP_HOST: 'mail', KOLES_SMTP_FROM: 'k@example.com', KOLES_ADMIN_EMAIL: 'me@example.com', PORT: '8080' };
  const GB = 1024 ** 3;
  const well: Probes = { node: '24.1.0', db: () => Promise.resolve({ major: 17, superuser: true, people: 3 }), health: () => Promise.resolve(200), disk: () => ({ free: 50 * GB, writable: true }), smtp: () => Promise.resolve() };
  const look = async (env: Record<string, string | undefined> = ENV, over: Partial<Probes> = {}, opts = {}) => {
    const checks = await doctor(env, opts, { ...well, ...over });
    return { checks, ok: healthy(checks), of: (name: string) => checks.find((c) => c.name === name)! };
  };

  it('a healthy server: every check passes', async () => {
    const { checks, ok } = await look();
    expect(checks.map((c) => [c.name, c.status])).toEqual([['Node', 'ok'], ['Settings', 'ok'], ['Postgres', 'ok'], ['Server', 'ok'], ['Files', 'ok'], ['Mail', 'ok']]);
    expect(ok).toBe(true);
    expect(report(checks)).toMatch(/Koles is healthy\.$/);
  });

  it('KOLES_MIGRATE=0 with logins of its own: no administrator’s address and no superuser are asked for', async () => {
    const { DATABASE_URL: _, ...rest } = ENV;
    const asked: string[] = [];
    const db = (url: string) => {
      asked.push(url);
      return Promise.resolve({ major: 17, superuser: false, people: 3 });
    };
    const r = await look({ ...rest, KOLES_MIGRATE: '0', KOLES_DB_URL: 'postgres://koles_app:x@pg:5432/koles', KOLES_QUEUE_URL: 'postgres://koles_queue:x@pg:5432/koles' }, { db });
    expect([r.ok, r.of('Postgres').status, new URL(asked[0]!).username]).toEqual([true, 'ok', 'koles_app']);
    expect((await look({ ...rest, KOLES_MIGRATE: '0' })).ok).toBe(false);
  });

  it('every failure is found and comes with what to do; passwords are never shown', async () => {
    const cases: Array<[string, Record<string, string | undefined>, Partial<Probes>, RegExp]> = [
      ['Node', ENV, { node: '22.17.0' }, /install Node 22\.18/],
      ['Settings', { ...ENV, KOLES_AUTH_SECRET: 'short' }, {}, /at least 32 characters/],
      ['Settings', { ...ENV, KOLES_AUTH_SECRET: undefined, KOLES_PUBLIC_URL: ' ' }, {}, /not set: KOLES_AUTH_SECRET, KOLES_PUBLIC_URL/],
      ['Settings', { ...ENV, DATABASE_URL: undefined }, {}, /not set: DATABASE_URL/],
      ['Postgres', ENV, { db: () => Promise.reject(new Error('password authentication failed')) }, /db:5432\/koles: password authentication failed/],
      ['Postgres', ENV, { db: () => Promise.resolve({ major: 16, superuser: true, people: 1 }) }, /Koles needs Postgres 17/],
      ['Postgres', ENV, { db: () => Promise.resolve({ major: 17, superuser: false, people: null }) }, /superuser/],
      ['Server', ENV, { health: () => Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })) }, /ECONNREFUSED[\s\S]*start Koles/],
      ['Server', ENV, { health: () => Promise.resolve(502) }, /answered 502/],
      ['Files', ENV, { disk: () => ({ free: 50 * 1024 ** 2, writable: true }) }, /50 MB free/],
      ['Files', ENV, { disk: () => ({ free: GB * 9, writable: false }) }, /not writable/],
      ['Mail', ENV, { smtp: () => Promise.reject(new Error('timeout')) }, /blocks outgoing mail ports/],
      ['Mail', { ...ENV, KOLES_SMTP_FROM: undefined }, {}, /settings are not complete/],
    ];
    for (const [name, env, over, why] of cases) {
      const r = await look(env, over);
      expect([name, r.ok]).toEqual([name, false]);
      expect(`${r.of(name).detail} ${r.of(name).fix ?? ''}`).toMatch(why);
      expect(report(r.checks)).not.toContain('secret-of-db');
    }
  });

  it('without a mail server: a note, not a failure — with the setup link while nobody has an account', async () => {
    const env = { ...ENV, KOLES_SMTP_HOST: undefined, KOLES_SMTP_FROM: undefined };
    const fresh = await look(env, { db: () => Promise.resolve({ major: 17, superuser: true, people: 0 }) });
    expect(fresh.of('Mail')).toMatchObject({ status: 'warn', detail: expect.stringContaining('setup link') });
    const used = await look(env);
    expect(used.of('Mail')).toMatchObject({ status: 'warn', detail: expect.stringContaining('nobody can sign in with a code') });
    expect([fresh.ok, used.ok]).toEqual([true, true]);
  });

  it('a mail server but no KOLES_ADMIN_EMAIL: the setup link, until somebody has an account', async () => {
    const env = { ...ENV, KOLES_ADMIN_EMAIL: undefined };
    for (const people of [0, null]) {
      const r = await look(env, { db: () => Promise.resolve({ major: 17, superuser: true, people }) });
      expect([r.ok, r.of('First administrator')]).toEqual([true, { name: 'First administrator', status: 'warn', detail: expect.stringContaining('only the setup link'), fix: expect.stringContaining('/setup link') }]);
    }
    expect((await look(env)).of('First administrator')).toBeUndefined();
  });

  it('the database: an address without a password takes KOLES_PG_PASSWORD, and without one doctor names the variable', async () => {
    const asked: string[] = [];
    const db = (url: string) => {
      asked.push(url);
      return Promise.reject(new Error('password authentication failed'));
    };
    const with_ = await look({ ...ENV, KOLES_PG_PASSWORD: 'p@ss/%x' }, { db });
    expect(new URL(asked[0]!).password).toBe('p%40ss%2F%25x');
    expect(with_.of('Postgres').fix).toContain('the login and password');
    expect(report(with_.checks)).not.toMatch(/p@ss|p%40ss/);
    expect((await look({ ...ENV, KOLES_PG_PASSWORD: undefined }, { db })).of('Postgres').fix).toContain('set KOLES_PG_PASSWORD');
    const parts = { ...ENV, DATABASE_URL: undefined, KOLES_PG_HOST: 'pg', KOLES_PG_PORT: '5432', KOLES_PG_USER: 'koles' };
    expect((await look(parts)).of('Postgres')).toMatchObject({ status: 'ok', detail: 'pg:5432/koles, version 17' });
  });

  it('secrets in files and the address of Render are seen as the server sees them', async () => {
    const [auth, pgFile] = ['auth', 'postgres'].map((f) => path.join(dir, f)) as [string, string];
    fs.writeFileSync(auth, 'b'.repeat(64));
    fs.writeFileSync(pgFile, 'from-file');
    let asked = '';
    const db = (url: string) => {
      asked = url;
      return well.db(url);
    };
    const files = { ...ENV, KOLES_AUTH_SECRET: '', KOLES_PG_PASSWORD: undefined, KOLES_AUTH_SECRET_FILE: auth, KOLES_PG_PASSWORD_FILE: pgFile };
    const r = await look(files, { db });
    expect([r.ok, new URL(asked).password]).toEqual([true, 'from-file']);
    expect(report(r.checks)).not.toMatch(/from-file|bbbb/);
    const gone = await look({ ...files, KOLES_AUTH_SECRET_FILE: `${auth}-no`, KOLES_PG_PASSWORD_FILE: `${pgFile}-no` });
    expect(gone.of('Settings').detail).toContain('KOLES_AUTH_SECRET_FILE: cannot read');
    expect(gone.of('Postgres')).toMatchObject({ status: 'fail', detail: expect.stringContaining('KOLES_PG_PASSWORD_FILE: cannot read'), fix: expect.stringContaining('readable') });

    const render = await look({ ...ENV, KOLES_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: 'https://koles.onrender.com' });
    expect([render.ok, render.of('Settings').detail]).toEqual([true, 'https://koles.onrender.com']);
  });

  it('little space is a note; --skip-health and a bucket leave their checks out', async () => {
    expect((await look(ENV, { disk: () => ({ free: 500 * 1024 ** 2, writable: true }) })).of('Files').status).toBe('warn');
    const r = await look({ ...ENV, KOLES_BLOB: 's3' }, { health: () => Promise.reject(new Error('down')), disk: () => { throw new Error('no disk'); } }, { health: false });
    expect([r.ok, r.of('Server')]).toEqual([true, undefined]);
  });

  it('the command: exit code 1 when something is wrong, JSON for programs; --dir asks inside the container', async () => {
    const { w, text } = world({ env: {} });
    expect(await code(['doctor', '--skip-health', '--json'], w)).toBe(1);
    expect(JSON.parse(text())).toMatchObject({ healthy: false });
    const c = world();
    expect(await code(['doctor', '--dir', dir], c.w)).toBe(0);
    expect(c.commands().at(-1)).toBe(`docker compose --project-directory ${dir} exec -T koles kolesctl doctor`);
  });
});

/* ------------------------------------------------------------------ install, upgrade */

describe('install', () => {

  it('writes a private .env with secrets of its own and the pinned release, starts it and shows the setup link', async () => {
    const link = 'https://koles.example.com/setup#token=abc_DEF-1';
    const c = world({ answers: (x) => (x.args.includes('logs') ? `…\n  ${link}\n` : undefined) });
    expect(await code(installArgs(), c.w)).toBe(0);
    const env = readEnv(path.join(at(), '.env'));
    expect(env).toMatchObject({ KOLES_VERSION: VERSION, KOLES_PUBLIC_URL: 'https://koles.example.com', KOLES_ADMIN_EMAIL: 'me@example.com', KOLES_BIND: '127.0.0.1', KOLES_PORT: '8080', KOLES_TRUST_PROXY: '1', KOLES_SMTP_HOST: '' });
    expect(env.KOLES_AUTH_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(env.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(env.POSTGRES_PASSWORD).not.toBe(env.KOLES_AUTH_SECRET);
    expect(fs.statSync(path.join(at(), '.env')).mode & 0o777).toBe(0o600);
    const compose = `docker compose -p ${env.COMPOSE_PROJECT_NAME} --project-directory ${at()}`;
    expect(c.commands().slice(3, 5)).toEqual([`${compose} pull`, `${compose} up -d`]);
    expect(c.text()).toContain(`set KOLES_SMTP_* in .env, then: ${compose} up -d`);
    expect(c.text()).toContain(link);
    expect(c.text()).not.toContain(env.KOLES_AUTH_SECRET);
  });

  it('two installations never share a secret; the server accepts what is written', async () => {
    const o = { url: 'http://localhost:8080', version: VERSION, port: 8080 };
    expect(envFile(o)).not.toBe(envFile(o));
    const { serverConfig } = await import('@koles/core/config');
    fs.writeFileSync(path.join(dir, '.env'), envFile(o));
    expect(serverConfig(readEnv(path.join(dir, '.env')))).toMatchObject({ dev: false, smtp: null, publicUrl: 'http://localhost:8080' });
  });

  // the project name decides whose containers and volumes `up` and `down -v` reach
  it('each installation is a Docker project of its own, apart from the repository’s Compose file and from another folder', async () => {
    const project = async (folder: string, w: World) => {
      expect(await code(['install', '--dir', path.join(dir, folder), '--url', 'http://localhost:8080'], w)).toBe(0);
      return readEnv(path.join(dir, folder, '.env')).COMPOSE_PROJECT_NAME!;
    };
    const [a, b] = [await project('koles', world().w), await project('other', world().w)];
    for (const p of [a, b]) expect(p).toMatch(/^koles-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    // a name in the file would be shared by all of them; the repository's own is `koles`
    expect(fs.readFileSync(path.join(dir, 'koles', 'docker-compose.yml'), 'utf8')).not.toMatch(/^name:/m);
    expect(fs.readFileSync(path.resolve(import.meta.dirname, '../../../docker-compose.yml'), 'utf8')).toMatch(/^name: koles$/m);
  });

  it.each(['ps', 'volume'])('a project that Docker knows already (%s) is refused before anything is written', async (what) => {
    const c = world({ answers: (x) => (x.args[0] === what ? 'c0ffee\n' : undefined) });
    expect(await code(installArgs(), c.w)).toMatch(/^1: Docker has containers or volumes of a project koles-[0-9a-f]{8} already\. Nothing was written/);
    expect(fs.existsSync(at())).toBe(false);
    expect(c.commands().join()).not.toMatch(/pull|up -d/);
  });

  it('a start that fails says how to go on: the files stay, and the command is not run again', async () => {
    const c = world({ answers: (x) => (x.args.includes('pull') ? new Fail('TLS handshake timeout') : undefined) });
    const said = await code(installArgs(), c.w);
    expect(said).toMatch(/TLS handshake timeout[\s\S]*did not start/);
    const compose = `docker compose -p ${readEnv(path.join(at(), '.env')).COMPOSE_PROJECT_NAME} --project-directory ${at()}`;
    expect(said).toContain(`${compose} pull && ${compose} up -d`);
    expect(said).toContain(`${compose} logs koles`);
    expect(fs.readdirSync(at()).toSorted()).toEqual(['.env', 'docker-compose.yml']);
  });

  // Compose takes a COMPOSE_PROJECT_NAME of the shell before the one in .env
  it('every command names the project of the folder, whatever the shell has exported', async () => {
    const c = world();
    expect(await code(installArgs(), c.w)).toBe(0);
    const project = readEnv(path.join(at(), '.env')).COMPOSE_PROJECT_NAME;
    const here = c.ran.filter((x) => x.args.includes('--project-directory'));
    expect(here.map((x) => x.args.slice(0, 3))).toEqual(here.map(() => ['compose', '-p', project]));
    expect(here.length).toBeGreaterThan(2);
    const b = world();
    expect(await code(['backup', '--dir', at(), '--to', dir], b.w)).toBe(0);
    expect(b.ran.every((x) => x.args[2] === project)).toBe(true);
    // the printed ones too: a person repeats them in that same shell
    const silent = { net: { healthy: () => Promise.resolve(false) } };
    const printed = [
      await code(['upgrade', '--dir', at(), '--version', 'v99.0.0', '--no-backup'], world(silent).w),
      await code(['install', '--dir', path.join(dir, 'b'), '--url', 'http://localhost:8080'], world(silent).w),
    ].flatMap((s) => String(s).match(/docker compose .*/g) ?? []);
    expect(printed).toEqual([`docker compose -p ${project} --project-directory ${at()} logs koles`, expect.stringMatching(/^docker compose -p koles-[0-9a-f]{8} --project-directory .*\/b logs koles$/)]);
    const only = world();
    expect(await code(['install', '--dir', path.join(dir, 'c'), '--url', 'http://localhost:8080', '--no-start'], only.w)).toBe(0);
    expect(only.text()).toMatch(/then: docker compose -p koles-[0-9a-f]{8} --project-directory .*\/c up -d/);
  });

  it('--dry-run writes and runs nothing; --no-start only writes', async () => {
    const dry = world();
    expect(await code(installArgs('--dry-run'), dry.w)).toBe(0);
    expect([dry.ran, fs.existsSync(at())]).toEqual([[], false]);
    const quiet = world();
    expect(await code(installArgs('--no-start'), quiet.w)).toBe(0);
    expect(quiet.ran).toEqual([]);
    expect(fs.readdirSync(at()).toSorted()).toEqual(['.env', 'docker-compose.yml']);
  });

  it('never overwrites an installation; without Docker nothing is written; a server that stays silent is an error', async () => {
    const none = world({ answers: () => new Fail('docker was not found') });
    expect(await code(installArgs(), none.w)).toMatch(/docker was not found/);
    expect(fs.existsSync(at())).toBe(false);
    const silent = world({ net: { healthy: () => Promise.resolve(false) } });
    expect(await code(installArgs(), silent.w)).toMatch(/^1: Koles does not answer/);
    const before = fs.readFileSync(path.join(at(), '.env'), 'utf8');
    expect(await code(installArgs(), world().w)).toMatch(/exists already/);
    expect(fs.readFileSync(path.join(at(), '.env'), 'utf8')).toBe(before);
  });
});

describe('upgrade', () => {
  beforeEach(() => fs.writeFileSync(file(), '# mine\nKOLES_VERSION=v0.4.0\nPOSTGRES_PASSWORD=$ecret$1\n#KOLES_PORT=1\nKOLES_PORT=9000\n'));
  it('backs up, changes only the version, pulls, starts', async () => {
    const c = world();
    expect(await code(up('--version', 'v0.5.0'), c.w)).toBe(0);
    expect(fs.readFileSync(file(), 'utf8')).toBe('# mine\nKOLES_VERSION=v0.5.0\nPOSTGRES_PASSWORD=$ecret$1\n#KOLES_PORT=1\nKOLES_PORT=9000\n');
    const order = c.commands().map((x) => /pg_dump |pull koles|up -d/.exec(x)?.[0]).filter(Boolean);
    expect(order).toEqual(['pg_dump ', 'pg_dump ', 'pull koles', 'up -d']); // its version, then the dump
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('the same release: nothing to do; an older one is refused', async () => {
    const c = world();
    expect(await code(up('--version', 'v0.4.0'), c.w)).toBe(0);
    expect(c.ran).toEqual([]);
    expect(await code(up('--version', 'v0.3.0'), c.w)).toMatch(/older than v0\.4\.0/);
  });

  it('a release that cannot be downloaded leaves .env as it was; one that does not answer says how to go back', async () => {
    const before = fs.readFileSync(file(), 'utf8');
    const c = world({ answers: (x) => (x.args.includes('pull') ? new Fail('manifest unknown') : undefined) });
    expect(await code(up('--version', 'v0.5.0', '--no-backup'), c.w)).toMatch(/manifest unknown[\s\S]*nothing was changed/);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(c.commands().join()).not.toMatch(/pg_dump|up -d/);
    const silent = world({ net: { healthy: () => Promise.resolve(false) } });
    expect(await code(up('--version', 'v0.5.0'), silent.w)).toMatch(/set KOLES_VERSION=v0\.4\.0[\s\S]*kolesctl restore .*backups\/koles-/);
  });

  it('a release whose containers do not start says how to go back too', async () => {
    const c = world({ answers: (x) => (x.args.includes('up') ? new Fail('port is already allocated') : undefined) });
    expect(await code(up('--version', 'v0.5.0'), c.w)).toMatch(/port is already allocated[\s\S]*did not start[\s\S]*set KOLES_VERSION=v0\.4\.0[\s\S]*kolesctl restore .*backups\/koles-/);
  });

  it('--dry-run changes nothing; an installation of another kind is told what to do', async () => {
    const before = fs.readFileSync(file(), 'utf8');
    const c = world();
    expect(await code(up('--version', 'v0.5.0', '--dry-run'), c.w)).toBe(0);
    expect(c.text()).toMatch(/pg_dump[\s\S]*KOLES_VERSION=v0\.5\.0[\s\S]*pull koles[\s\S]*Nothing was changed/);
    expect(c.commands().every((x) => x.endsWith('config --services'))).toBe(true);
    expect([fs.readFileSync(file(), 'utf8'), fs.existsSync(path.join(dir, 'backups'))]).toEqual([before, false]);
    fs.writeFileSync(file(), 'KOLES_IMAGE=ghcr.io/koleshq/koles:v0.4.0\n');
    expect(await code(up('--version', 'v0.5.0'), c.w)).toMatch(/KOLES_IMAGE=/);
  });

  it('a value goes into .env as it is', () => {
    expect(withValue('A=1\nB=2', 'B', '$&$1')).toBe('A=1\nB=$&$1');
    expect(withValue('A=1', 'B', '2')).toBe('A=1\nB=2\n');
  });
});

/* ------------------------------------------------------------------ backup, restore */

const HERE = { DATABASE_URL: 'postgres://koles:pa%24s@db.example:6000/work', KOLES_FILES_DIR: '/srv/files' };

// stands in for the container: runs its shell line here, with the environment and the mounts the container would have
const mount = (point: string, type = 'ext4', id = 2) => `${id} 1 254:32 /var/lib/docker/volumes/x ${point.replaceAll(' ', '\\040')} rw,relatime - ${type} /dev/vdc rw`;
const inContainer = (filesDir: string | undefined, mounts: string[] = [mount(dir)]) => {
  const c = world();
  const fake = c.w.run;
  const info = path.join(root, `mountinfo-${n++}`);
  fs.writeFileSync(info, [mount('/', 'overlay', 1), ...mounts, ''].join('\n'));
  c.w.run = (x) => (x.args.includes('sh') ? run({ cmd: 'sh', args: x.args.slice(x.args.indexOf('sh') + 1).map((a) => a.replaceAll('/proc/self/mountinfo', info)), env: { KOLES_FILES_DIR: filesDir ?? '' }, stdin: x.stdin, stdout: x.stdout }) : fake(x));
  return c;
};
const down = (x: Cmd) => (x.args.includes('up') ? new Fail('port is already allocated') : undefined);

describe('backup and restore', () => {
  it('--dry-run shows the commands, runs nothing, and keeps the password out of them', async () => {
    const c = world({ env: HERE });
    expect(await code(['backup', '--to', dir, '--dry-run'], c.w)).toBe(0);
    expect(c.text()).toMatch(/pg_dump --format=custom --dbname=work > .*database\.dump[\s\S]*pg_dumpall --roles-only --no-role-passwords[\s\S]*tar -C[\s\S]*Nothing was written/);
    expect(c.text()).not.toContain('pa$s');
    expect([c.ran, fs.readdirSync(dir)]).toEqual([[], []]);
  });

  it('the parts are private and summed; a failure leaves nothing that looks like a backup', async () => {
    const c = world({ env: HERE });
    expect(await code(['backup', '--to', dir], c.w)).toBe(0);
    const [name] = fs.readdirSync(dir) as [string];
    expect(name).toMatch(/^koles-\d{8}-\d{6}$/);
    expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o700);
    const m = JSON.parse(fs.readFileSync(path.join(dir, name, 'manifest.json'), 'utf8'));
    expect(Object.keys(m.parts)).toEqual(['database.dump', 'roles.sql', 'files.tar.gz']);
    expect(m.parts['database.dump']).toEqual({ bytes: 4, sha256: '3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7' });
    expect(c.ran.find((x) => x.args.includes('--dbname=work'))!.env).toMatchObject({ PGPASSWORD: 'pa$s', PGHOST: 'db.example', PGPORT: '6000' });

    const to = path.join(dir, 'failed');
    const f = world({ env: HERE, answers: (x) => (x.cmd === 'sh' ? new Fail('disk full') : undefined) });
    expect(await code(['backup', '--to', to], f.w)).toMatch(/disk full/);
    expect(fs.readdirSync(to)).toEqual([]);
  });

  it('files in a bucket, or left out: the manifest says so; an old client is refused before anything is written', async () => {
    const c = world({ env: { ...HERE, KOLES_BLOB: 's3' } });
    expect(await code(['backup', '--to', dir], c.w)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]!, 'manifest.json'), 'utf8')).withoutFiles).toMatch(/bucket/);
    const old = world({ env: HERE, answers: (x) => (x.args.includes('--version') ? 'pg_dump (PostgreSQL) 16.4' : undefined) });
    expect(await code(['backup', '--to', path.join(dir, 'x')], old.w)).toMatch(/version 16, Koles runs on Postgres 17/);
    expect(fs.existsSync(path.join(dir, 'x'))).toBe(false);
  });

  // a server started by systemd has KOLES_FILES_DIR, the shell of its operator does not
  it('without KOLES_FILES_DIR nothing is guessed: not in a backup, not in a restore', async () => {
    const { KOLES_FILES_DIR: _, ...bare } = HERE;
    const c = world({ env: bare });
    expect(await code(['backup', '--to', dir], c.w)).toMatch(/^2: set KOLES_FILES_DIR .*--no-files/);
    expect([c.ran, fs.readdirSync(dir)]).toEqual([[], []]);
    expect(await code(['backup', '--to', dir, '--no-files'], c.w)).toBe(0);
    const whole = path.join(dir, 'whole');
    await code(['backup', '--to', whole], world({ env: HERE }).w);
    expect(await code(['restore', path.join(whole, fs.readdirSync(whole)[0]!), '--yes'], world({ env: bare }).w)).toMatch(/^2: the backup holds uploaded files: set KOLES_FILES_DIR/);
  });

  it('a folder of files that is not there fails the backup, and is not made', async () => {
    const files = path.join(dir, 'nowhere');
    const c = world({ env: { ...HERE, KOLES_FILES_DIR: files } });
    const fake = c.w.run;
    c.w.run = (x) => (x.cmd === 'sh' ? run(x) : fake(x));
    expect(await code(['backup', '--to', path.join(dir, 'b')], c.w)).toMatch(/there is no folder of uploaded files .*nowhere/);
    expect([fs.existsSync(files), fs.readdirSync(path.join(dir, 'b'))]).toEqual([false, []]);
  });

  // the server gets every KOLES_* of .env, so its files may be elsewhere than in the image's folder
  it('with Docker Compose the files are where KOLES_FILES_DIR of the container says; a folder that is not there is an error', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\nKOLES_FILES_DIR=/data/uploads\n');
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, 'photo'), 'contents');
    for (const written of [uploads, `${uploads}/`]) {
      const to = path.join(dir, written.endsWith('/') ? 'b' : 'a');
      expect(await code(['backup', '--dir', dir, '--to', to], inContainer(written).w)).toBe(0);
      const from = path.join(to, fs.readdirSync(to)[0]!);
      expect(execFileSync('tar', ['-tzf', path.join(from, 'files.tar.gz')]).toString()).toContain('./photo');
      fs.writeFileSync(path.join(uploads, 'photo'), 'overwritten');
      expect(await code(['restore', from, '--dir', dir, '--yes'], inContainer(written).w)).toBe(0);
      expect(fs.readFileSync(path.join(uploads, 'photo'), 'utf8')).toBe('contents');
      for (const f of fs.readdirSync(dir)) if (f.startsWith('uploads.before-')) fs.rmSync(path.join(dir, f), { recursive: true });
    }
    expect(await code(['backup', '--dir', dir, '--to', path.join(dir, 'c')], inContainer(path.join(dir, 'gone')).w)).toMatch(/there is no folder of uploaded files .*gone/);
  });

  // its entry point makes the folder in every container, so it is there, and empty, in the one that reads the files
  it('with Docker Compose, files outside every volume are never a backup without files, and never restored into a container that goes', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\n');
    const uploads = path.join(dir, 'srv', 'my uploads');
    fs.mkdirSync(uploads, { recursive: true });
    const to = path.join(dir, 'b');
    const tryIt = (mounts: string[], ...more: string[]) => code(['backup', '--dir', dir, '--to', to, ...more], inContainer(uploads, mounts).w);
    for (const mounts of [[], [mount('/data')], [mount(`${uploads}-other`)], [mount(path.join(dir, 'srv')), mount(uploads, 'tmpfs', 3)]]) {
      expect(await tryIt(mounts)).toMatch(/my uploads \(KOLES_FILES_DIR\) is in no volume[\s\S]*under \/data; or use --no-files/);
      expect(fs.readdirSync(to)).toEqual([]);
    }
    // the backup of an upgrade names no flag that would lose them, and the upgrade stops there
    const u = inContainer(uploads, []);
    const said = await code(up('--version', 'v0.5.0'), u.w);
    expect(said).toMatch(/is in no volume[\s\S]*under \/data, then run the upgrade again/);
    expect(await code(up('--version', 'v0.5.0'), inContainer(path.join(dir, 'gone')).w)).toMatch(/there is no folder of uploaded files .*check KOLES_FILES_DIR$/m);
    expect(said).not.toContain('--no-');
    expect(u.commands().join('\n')).not.toMatch(/pull koles|up -d/);
    expect(readEnv(file()).KOLES_VERSION).toBe('v0.4.0');
    expect(await tryIt([], '--no-files')).toBe(0);
    fs.rmSync(to, { recursive: true });
    // a volume over the folder, and one mounted as the folder itself
    for (const volume of [path.join(dir, 'srv'), uploads]) {
      expect(await tryIt([mount('/data'), mount(volume)])).toBe(0);
      expect(await code(['restore', path.join(to, fs.readdirSync(to)[0]!), '--dir', dir, '--yes'], inContainer(uploads, []).w)).toMatch(/is in no volume[\s\S]*The current data was not changed/);
      fs.rmSync(to, { recursive: true });
    }
    // a link in the volume that leads out of it
    const link = path.join(dir, 'link');
    fs.symlinkSync(uploads, link);
    expect(await code(['backup', '--dir', dir, '--to', to], inContainer(link, [mount(link)]).w)).toMatch(/is in no volume/);
  });

  it('restore: a folder of files that is a mount of its own is refused before anything is loaded', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\n');
    await code(['backup', '--dir', dir, '--to', dir], world().w);
    const from = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('koles-'))!);
    const r = world({ answers: (x) => (x.args.some((a) => a.includes('mountinfo')) ? new Fail('/uploads is a volume of its own') : undefined) });
    expect(await code(['restore', from, '--dir', dir, '--yes'], r.w)).toMatch(/volume of its own[\s\S]*The current data was not changed/);
    expect(r.commands().join('\n')).not.toMatch(/create database|stop koles|rename to/);
  });

  it('restore: a Koles that does not start again does not hide what happened to the data', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\n');
    await code(['backup', '--dir', dir, '--to', dir], world().w);
    const from = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('koles-'))!);
    const whole = world({ answers: down });
    expect(await code(['restore', from, '--dir', dir, '--yes'], whole.w)).toMatch(/^1: The data is restored\. Koles did not start again: port is already allocated/);
    expect(whole.text()).toMatch(/kept: the database koles_before_/);
    const half = world({ answers: (x) => (x.args.some((a) => a.includes('mv "$FILES"')) ? new Fail('read-only file system') : down(x)) });
    expect(await code(['restore', from, '--dir', dir, '--yes'], half.w)).toMatch(/read-only file system[\s\S]*The database is restored, the files are not[\s\S]*koles_before_[\s\S]*did not start again: port is already allocated/);
  });

  it('restore: a switch that fails leaves the old data in place, takes the loaded copy away and starts Koles again', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\n');
    await code(['backup', '--dir', dir, '--to', dir], world().w);
    const from = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('koles-'))!);
    const r = world({ answers: (x) => (x.args.some((a) => a.includes('rename to')) ? new Fail('database is being accessed by other users') : undefined) });
    expect(await code(['restore', from, '--dir', dir, '--yes'], r.w)).toMatch(/being accessed[\s\S]*The switch did not happen: the current data was not changed/);
    const order = r.commands().map((x) => /stop koles|rename to|drop database|rm -rf|mv "\$FILES"|up -d/.exec(x)?.[0]).filter(Boolean);
    expect(order).toEqual(['stop koles', 'rename to', 'drop database', 'rm -rf', 'up -d']);
  });

  it('restore: a damaged or foreign folder stops it before anything runs; without --yes only --dry-run', async () => {
    const c = world({ env: HERE });
    await code(['backup', '--to', dir], c.w);
    const from = path.join(dir, fs.readdirSync(dir)[0]!);
    const r = world({ env: HERE });
    expect(await code(['restore', from], r.w)).toMatch(/^2: this replaces the data/);
    expect(await code(['restore', from, '--dry-run'], r.w)).toBe(0);
    expect(r.text()).toMatch(/checksums match[\s\S]*create database "work_restore_[\s\S]*pg_restore[\s\S]*rename to[\s\S]*Nothing was changed/);
    expect(await code(['restore', dir, '--yes'], r.w)).toMatch(/not a backup of kolesctl/);
    fs.writeFileSync(path.join(from, 'files.tar.gz'), 'dat4');
    expect(await code(['restore', from, '--yes'], r.w)).toMatch(/files\.tar\.gz is damaged[\s\S]*Nothing was changed/);
    fs.rmSync(path.join(from, 'files.tar.gz'));
    expect(await code(['restore', from, '--yes'], r.w)).toMatch(/files\.tar\.gz is missing/);
    fs.writeFileSync(path.join(from, 'manifest.json'), '{');
    expect(await code(['restore', from, '--yes'], r.w)).toMatch(/manifest\.json is damaged/);
    expect(r.ran).toEqual([]);
  });

  it('restore: a load that fails takes away what it made and never reaches the current data', async () => {
    const c = world({ env: HERE });
    await code(['backup', '--to', dir], c.w);
    const r = world({ env: HERE, answers: (x) => (x.cmd === 'pg_restore' && !x.args.includes('--version') ? new Fail('broken dump') : undefined) });
    expect(await code(['restore', path.join(dir, fs.readdirSync(dir)[0]!), '--yes'], r.w)).toMatch(/broken dump\nThe current data was not changed/);
    expect(r.commands().join('\n')).toMatch(/drop database if exists "work_restore_/);
    expect(r.commands().join('\n')).not.toMatch(/rename to|terminate/);
  });

  it('with Docker Compose: the programs of the containers, the app stopped only for the switch', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'KOLES_VERSION=v0.4.0\n');
    const c = world();
    await code(['backup', '--dir', dir, '--to', dir], c.w);
    expect(c.commands()).toContain(`docker compose --project-directory ${dir} exec -T db pg_dump --version -U koles`); // elsewhere pg_dump refuses it
    const from = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('koles-'))!);
    const r = world();
    expect(await code(['restore', from, '--dir', dir, '--yes'], r.w)).toBe(0);
    const order = r.commands().map((x) => /pg_restore --exit|stop koles|rename to|mv "\$FILES"|up -d/.exec(x)?.[0]).filter(Boolean);
    expect(order).toEqual(['pg_restore --exit', 'stop koles', 'rename to', 'mv "$FILES"', 'up -d']);
  });

  it('roles can be made on a server that has them; others stay out', () => {
    expect(portableRoles(['CREATE ROLE koles;', 'ALTER ROLE koles WITH SUPERUSER;', 'CREATE ROLE koles_system;', 'ALTER ROLE koles_system WITH NOSUPERUSER BYPASSRLS;', 'CREATE ROLE mod_tasks;', 'GRANT koles_core TO koles_app WITH INHERIT FALSE GRANTED BY koles;', 'GRANT pg_read_all_data TO someone;', 'CREATE ROLE "evil"; drop'].join('\n'))).toBe(
      [
        `do $$ begin if not exists (select from pg_roles where rolname = 'koles_system') then create role "koles_system"; end if; end $$;`,
        'ALTER ROLE koles_system WITH NOSUPERUSER BYPASSRLS;',
        `do $$ begin if not exists (select from pg_roles where rolname = 'mod_tasks') then create role "mod_tasks"; end if; end $$;`,
        'GRANT koles_core TO koles_app WITH INHERIT FALSE;',
        '',
      ].join('\n'),
    );
  });
});

/* ------------------------------------------------------------------ for real */

const bin = process.env.PG_BIN;
const major = (() => {
  try {
    return Number(/(\d+)\./.exec(execFileSync(bin ? path.join(bin, 'pg_dump') : 'pg_dump', ['--version']).toString())?.[1]);
  } catch {
    return 0;
  }
})();

// a machine of a developer may have no client; the CI installs one, so there this part cannot be passed over
describe.skipIf(major < 17 && !process.env.CI)('a real backup', () => {
  it('data changed after the backup comes back as it was, row security and files included; the changed data is kept', async () => {
    const { installCore, dbConfigFromEnv } = await import('@koles/core');
    const DB = 'koles_test_kolesctl';
    const cfg = dbConfigFromEnv(DB);
    const admin = new pg.Client({ connectionString: dbConfigFromEnv('postgres').adminUrl });
    await admin.connect();
    const mine = async () => ((await admin.query(`select datname from pg_database where datname like '${DB}%'`)).rows as Array<{ datname: string }>).map((r) => r.datname);
    const clean = async () => {
      for (const d of await mine()) await admin.query(`drop database "${d}" with (force)`);
    };
    const inDb = async <T>(fn: (c: pg.Client) => Promise<T>, name = DB) => {
      const c = new pg.Client({ connectionString: dbConfigFromEnv(name).adminUrl });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    };
    try {
      await clean();
      await admin.query(`create database ${DB}`);
      await installCore(cfg.adminUrl, cfg);
      await inDb((c) => c.query(`insert into core.account (id, email, name) values (gen_random_uuid(), 'kept@corp.test', 'Kept')`));
      const files = path.join(dir, 'files');
      fs.mkdirSync(path.join(files, 'ab'), { recursive: true });
      fs.writeFileSync(path.join(files, 'ab', 'blob'), 'contents');
      const said: string[] = [];
      const w: World = { env: { DATABASE_URL: cfg.adminUrl, KOLES_FILES_DIR: files, PG_BIN: bin }, run, net: { healthy: () => Promise.resolve(true) }, say: (l) => said.push(l) };

      expect(await code(['backup', '--to', path.join(dir, 'b')], w)).toBe(0);
      const from = path.join(dir, 'b', fs.readdirSync(path.join(dir, 'b'))[0]!);
      const policies = () => inDb(async (c) => (await c.query(`select count(*)::int as n from pg_policies`)).rows[0] as { n: number });
      const wanted = await policies();
      expect(wanted.n).toBeGreaterThan(5);

      await inDb((c) => c.query(`update core.account set name = 'Changed' where email = 'kept@corp.test'`));
      fs.writeFileSync(path.join(files, 'ab', 'blob'), 'overwritten');
      fs.writeFileSync(path.join(files, 'later'), 'x');

      expect(await code(['restore', from, '--yes'], w)).toBe(0);
      const name = (db?: string) => inDb(async (c) => ((await c.query(`select name from core.account where email = 'kept@corp.test'`)).rows[0] as { name: string }).name, db);
      expect(await name()).toBe('Kept');
      expect(await policies()).toEqual(wanted);
      expect(fs.readFileSync(path.join(files, 'ab', 'blob'), 'utf8')).toBe('contents');
      expect(fs.existsSync(path.join(files, 'later'))).toBe(false);
      const old = (await mine()).find((d) => d.includes('_before_'))!;
      expect(await name(old)).toBe('Changed');
      expect(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('files.before-'))!, 'ab', 'blob'), 'utf8')).toBe('overwritten');
      await installCore(cfg.adminUrl, cfg); // the server starts on it: nothing to migrate, roles in place
    } finally {
      await clean();
      await admin.end();
    }
  });
});
