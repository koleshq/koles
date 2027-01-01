/**
 * The start of a server as a person runs it: Community from `main.ts` with no key, with a rubbish one, and another build
 * that calls `startServer` with a paid module (ADR 0025).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Db, dbConfigFromEnv } from '../../../packages/core/kernel/src/index.ts';
import { freshDatabase } from '../../../packages/core/kernel/test/harness.ts';
import { licenseKey } from '../../../packages/core/kernel/test/license-kit.ts';

const root = path.resolve(import.meta.dirname, '../../..');

/** A failed check leaves its server running, and that one would answer the next run: stopped at the end. */
const children = new Set<ChildProcess>();
afterAll(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  children.clear();
});

/**
 * One server at a time, and no demo data unless a test asks for it: the seed is hundreds of commands before the server
 * listens, and five servers starting side by side on a small machine did not answer in time.
 */
async function start(entry: string, port: number, env: Record<string, string>, name = `koles_test_start_${port}`, fresh = true) {
  if (fresh) await freshDatabase(name);
  const child = spawn(process.execPath, [path.join(root, entry)], { env: { ...process.env, KOLES_DB_NAME: name, KOLES_DEV: '1', KOLES_SEED: '', KOLES_ANTHROPIC_API_KEY: '', KOLES_ADMIN_EMAIL: 'alex@acme.test', PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const exited = new Promise<number | null>((r) => child.once('exit', r));
  let up = false;
  for (let i = 0; i < 200 && !up && child.exitCode === null; i++) {
    up = await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  // said here: a stop now would only show as an exit without a code
  if (!up && child.exitCode === null) throw new Error(`the server on ${port} did not answer in time; it printed:\n${out}`);
  return {
    out: () => out,
    stop: async () => {
      child.kill('SIGTERM');
      return exited;
    },
  };
}

/** As the browser asks the server of the setup test. */
const call = (method: string, url: string, body?: unknown, cookie = '') => fetch(`http://127.0.0.1:4055${url}`, { method, headers: { origin: 'http://localhost:4055', 'content-type': 'application/json', cookie }, ...(body !== undefined && { body: JSON.stringify(body) }) });

/** As the browser asks the demo. */
const ask = (method: string, url: string, cookie = '', space = '') => fetch(`http://127.0.0.1:4058${url}`, { method, headers: { origin: 'http://localhost:4058', cookie, ...(space && { 'x-koles-space': space }) } });

describe('a server starts', () => {
  it('Community with the demo data: no key, not a word about licenses', async () => {
    const s = await start('apps/server/src/main.ts', 4041, { KOLES_SEED: '1' });
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/hosts \[tasks, messenger\]/);
    expect(s.out()).not.toMatch(/licen[sc]e/i);
  });

  it('a rubbish key: the start goes on, the log says why without the key', async () => {
    const bad = licenseKey(); // signed by a pair this build does not know
    const s = await start('apps/server/src/main.ts', 4042, { KOLES_LICENSE_KEY: bad });
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/KOLES_LICENSE_KEY is not accepted, working without a license/);
    expect(s.out()).not.toContain(bad);
  });

  it('a wrong setting is one line and an exit', async () => {
    const s = await start('apps/server/src/main.ts', 4043, { KOLES_LICENSE_REFRESH: 'maybe' });
    expect(await s.stop()).toBe(1);
    expect(s.out()).toMatch(/^koles: KOLES_LICENSE_REFRESH is 1 or 0/m);
  });

  it('a Pro build adds its module and says how the license stands', async () => {
    const s = await start('tests/pro/server.ts', 4044, {});
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/hosts \[tasks, messenger, probe_pro\].*license \[community\]/);
  });

  it('without a mail server, for real people: the setup link is printed and works, web push is on', async () => {
    const env = { KOLES_DEV: '', KOLES_ADMIN_EMAIL: '', KOLES_PUBLIC_URL: 'http://localhost:4055', KOLES_AUTH_SECRET: 's'.repeat(32), KOLES_HOST: '127.0.0.1' };
    const s = await start('apps/server/src/main.ts', 4055, env);
    const token = /http:\/\/localhost:4055\/setup#token=([\w-]{43})/.exec(s.out())?.[1];
    const made = await call('POST', '/v1/auth/bootstrap', { token, name: 'Ada', email: 'ada@example.com', space: 'Lab' });
    expect(made.status).toBe(201);
    const cookie = made.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const key = await call('GET', '/v1/push/vapid-public-key', undefined, cookie);
    expect([key.status, await key.json()]).toEqual([200, { publicKey: expect.any(String) }]);
    expect(await s.stop()).toBe(0);
    expect(s.out()).not.toMatch(/\[mail\]|sign-in codes are printed/);
  });

  it('KOLES_MIGRATE=0 needs no administrator’s address of the database', async () => {
    const name = 'koles_test_start_4056';
    const first = await start('apps/server/src/main.ts', 4056, {}, name);
    expect(await first.stop()).toBe(0);
    const { appUrl, queueUrl } = dbConfigFromEnv(name);
    const s = await start('apps/server/src/main.ts', 4057, { KOLES_MIGRATE: '0', KOLES_DB_URL: appUrl, KOLES_QUEUE_URL: queueUrl, KOLES_DB_ADMIN_URL: 'postgres://nobody@127.0.0.1:1/none' }, name, false);
    expect(await fetch('http://127.0.0.1:4057/v1/health').then((r) => r.status)).toBe(200);
    expect(await s.stop()).toBe(0);
    expect(s.out()).not.toMatch(/waiting for Postgres/);
  });

  it('KOLES_DEMO=1: one request and a visitor is in; nothing sends, and an ordinary server refuses that database afterwards', async () => {
    const name = 'koles_test_start_4058';
    // the demo marks its folder as its own, and no other server starts on it
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-start-demo-'));
    const env = { KOLES_FILES_DIR: files, KOLES_DEV: '', KOLES_ADMIN_EMAIL: '', KOLES_PUBLIC_URL: 'http://localhost:4058', KOLES_AUTH_SECRET: 's'.repeat(32), KOLES_HOST: '127.0.0.1' };
    const s = await start('apps/server/src/main.ts', 4058, { ...env, KOLES_DEMO: '1' }, name);
    expect(await (await ask('GET', '/v1/auth-config')).json()).toMatchObject({ emailCode: false, google: false, demoMode: { resetHours: 6 } });
    const entered = await ask('POST', '/v1/demo/enter');
    expect(entered.status).toBe(201);
    const { space } = (await entered.json()) as { space: string };
    for (const line of entered.headers.getSetCookie()) expect(line).toMatch(/; Max-Age=14400; Path=\/; HttpOnly; SameSite=Strict$/);
    const cookie = entered.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    expect(await (await ask('GET', '/v1/me', cookie, space)).json()).toMatchObject({ role: 'member', ai: { enabled: false }, demo: { resetHours: 6 } });
    for (const url of ['/v1/files/usage', '/v1/tokens', '/mcp', '/v1/push/vapid-public-key', '/v1/webhooks', '/.well-known/oauth-authorization-server']) expect([url, (await ask('GET', url, cookie, space)).status]).toEqual([url, 404]);
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/KOLES_DEMO=1: a demo open to everyone; all of its data is wiped every 6 h/);
    expect(s.out()).not.toMatch(/\/setup#token|\[mail\]/);

    const real = await start('apps/server/src/main.ts', 4059, { ...env, KOLES_PUBLIC_URL: 'http://localhost:4059' }, name, false);
    expect(await real.stop()).toBe(1);
    expect(real.out()).toMatch(/^koles: this database belongs to a demo/m);
    const elsewhere = await start('apps/server/src/main.ts', 4060, { ...env, KOLES_PUBLIC_URL: 'http://localhost:4060' });
    expect(await elsewhere.stop()).toBe(1);
    expect(elsewhere.out()).toMatch(/^koles: the files folder .* belongs to a demo/m);
    fs.rmSync(files, { recursive: true, force: true });
    // three servers, one after another
  }, 90_000);

  it('KOLES_DEMO=1 on the database of a real server: refused before a migration or an event touches it', async () => {
    const name = 'koles_test_start_4061';
    const db = new Db((await freshDatabase(name)).adminUrl);
    try {
      // as much of a server as the check looks at; what a start writes would be seen beside it
      await db.pool.query(`create schema core; create table core.account (kind text); create table core.tenant (id int); insert into core.account values ('person')`);
      const files = path.join(os.tmpdir(), `koles-start-none-${process.pid}`);
      const s = await start('apps/server/src/main.ts', 4061, { KOLES_FILES_DIR: files, KOLES_DEV: '', KOLES_ADMIN_EMAIL: '', KOLES_PUBLIC_URL: 'http://localhost:4061', KOLES_AUTH_SECRET: 's'.repeat(32), KOLES_HOST: '127.0.0.1', KOLES_DEMO: '1' }, name, false);
      expect(await s.stop()).toBe(1);
      expect(s.out()).toMatch(/^koles: KOLES_DEMO=1 wipes its database on a schedule, and this one has people or spaces in it/m);
      const made = await db.pool.query(`select schemaname || '.' || tablename as t from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1`);
      expect(made.rows.map((r) => r.t as string)).toEqual(['core.account', 'core.tenant']);
      expect(fs.existsSync(files)).toBe(false);
    } finally {
      await db.close();
    }
  });
});
