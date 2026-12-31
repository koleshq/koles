/**
 * The database closes connections: a restart, a failover, `pg_terminate_backend`. That used to stop the whole server — an
 * `error` event nobody listened to — and a hub that lost its LISTEN connection would have streamed nothing any more.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootstrap, DEV, RealtimeHub, type Source } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, until } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
const A = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' as Source };
const create = async (title: string) => ((await sys.k.execute({ ...A, command: 'probe.item.create', input: { title } })).result as { id: string }).id;
const LISTENERS = `datname = current_database() and query ilike 'listen koles_%'`;
const listeners = async () => (await sys.admin.query(`select count(*)::int as n from pg_stat_activity where ${LISTENERS}`)).rows[0].n as number;
const kill = async (where: string) => (await sys.admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and ${where}`)).rowCount;

beforeAll(async () => {
  sys = await boot('koles_test_lost_connections', [probe], { events: false });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(async () => {
  vi.restoreAllMocks();
  await sys?.close();
});

describe('the hub’s LISTEN connection is lost', () => {
  it('it connects again, sockets get what was committed meanwhile and a resync, and the stream goes on', async () => {
    const hub = new RealtimeHub(sys.k, sys.cfg.appUrl);
    await hub.start();
    try {
      const got: string[] = [];
      const cursor = (await bootstrap(sys.k, DEV.acme, DEV.alex)).cursor;
      const detach = hub.attach(DEV.acme, DEV.alex, cursor, { send: (d) => got.push(d), close() {} });
      for (const round of ['first', 'second']) {
        got.length = 0;
        expect(await kill(LISTENERS)).toBe(1);
        await until(async () => (await listeners()) === 0, 2000, 1); // nobody hears the next notification
        const missed = await create(`while away, ${round}`);
        await until(async () => got.join().includes(missed));
        await until(async () => got.some((d) => d.includes('"resync"')));
        expect(await listeners()).toBe(1);
        const live = await create(`after it, ${round}`);
        await until(async () => got.join().includes(live));
        // each change once: the cursor, not a second bootstrap
        expect(got.join().split(missed).length - 1).toBe(1);
      }
      detach();
    } finally {
      await hub.stop();
    }
    await until(async () => (await listeners()) === 0);
  });

  it('a stopped hub does not come back', async () => {
    const hub = new RealtimeHub(sys.k, sys.cfg.appUrl);
    await hub.start();
    await kill(LISTENERS);
    await until(async () => (await listeners()) === 0, 2000, 1);
    await hub.stop();
    await new Promise((r) => setTimeout(r, 400));
    expect(await listeners()).toBe(0);
  });

  it('a hub that cannot connect at all fails to start, and does not go on trying', async () => {
    const hub = new RealtimeHub(sys.k, sys.cfg.appUrl.replace(/:(\d+)\//, ':1/'));
    await expect(hub.start()).rejects.toThrow();
    await hub.stop();
  });
});

describe('the pool’s connections are lost', () => {
  it('idle ones: the next request takes a new one', async () => {
    await create('warm');
    const app = `datname = current_database() and usename = 'koles_app'`;
    expect(await kill(app)).toBeGreaterThan(0);
    await until(async () => sys.db.pool.totalCount === 0);
    expect(await create('after')).toBeTruthy();
  });
  it('one in the middle of a request: that request fails, the next one works', async () => {
    const slow = sys.db.tx(DEV.acme, DEV.alex, (tx) => tx.query('select pg_sleep(20)'));
    const failed = expect(slow).rejects.toThrow();
    await until(async () => (await kill(`datname = current_database() and query like 'select pg_sleep%'`)) === 1);
    await failed;
    // and one a request holds between two queries
    await expect(
      sys.db.tx(DEV.acme, DEV.alex, async (tx) => {
        const { pid } = (await tx.query('select pg_backend_pid() as pid')).rows[0] as { pid: number };
        await kill(`pid = ${pid}`);
        await new Promise((r) => setTimeout(r, 100));
        await tx.query('select 1');
      }),
    ).rejects.toThrow();
    expect(await create('and again')).toBeTruthy();
  });
});
