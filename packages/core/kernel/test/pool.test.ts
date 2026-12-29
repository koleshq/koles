/**
 * The pool is never asked for a second client by a request that holds one (M4 gate, 2026-09-29): the sync head read the
 * installation's identity with its own pool client inside the caller's transaction; once as many requests as the pool
 * has clients did that at the same moment (the identity's 30 s cache had just expired, every connected browser pulled
 * `changes`), each held its transaction and waited for a client nobody returned — `pg_stat_activity` showed all 20
 * connections `idle in transaction` right after the head query, and the server answered nothing any more.
 * Here: pools of one and two clients, the cache forgotten, heads read concurrently — they finish, and nothing leaks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, Db, DEV, Kernel, syncHead } from '../src/index.ts';
import type { Tx } from '../src/db.ts';
import { forgetInstallation } from '../src/sync.ts';
import probe from './probe/probe.ts';
import { boot, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
const small: Kernel[] = [];

beforeAll(async () => {
  sys = await boot('koles_test_pool', [probe, ...(await profileModules())], { events: false });
});
afterAll(async () => {
  for (const k of small) await k.db.close();
  await sys?.close();
});

async function kernelWith(max: number) {
  const k = new Kernel({ db: new Db(sys.cfg.appUrl, max), modules: [probe, ...(await profileModules())], internalSecret: 'test-secret' });
  small.push(k);
  return k;
}

/** Settles within `ms`, or fails the test — a deadlocked pool never settles. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms: the pool is deadlocked`)), ms))]);
}

const jit = async (tx: Tx) => (await tx.query('show jit')).rows[0]!.jit as string;

it('no transaction of the server compiles its queries: JIT costs a search far more than it saves', async () => {
  expect([await sys.db.tx(DEV.acme, DEV.alex, jit), await sys.db.systemTx(jit)]).toEqual(['off', 'off']);
});

describe('the sync head never takes a second pool client inside a transaction', () => {
  it('a pool of 1: a head, a bootstrap and changes with the identity to be read again all finish', async () => {
    const k = await kernelWith(1);
    forgetInstallation();
    const head = await within(syncHead(k, DEV.acme, DEV.alex), 5000);
    forgetInstallation();
    const b = await within(bootstrap(k, DEV.acme, DEV.alex), 5000);
    forgetInstallation();
    const c = await within(changes(k, DEV.acme, DEV.alex, 0, 10), 5000);
    expect(b.epoch).toBe(head.epoch);
    expect(c.epoch).toBe(head.epoch);
    expect(k.db.pool.totalCount - k.db.pool.idleCount).toBe(0);
  });

  it('a pool of 2, 12 readers at the moment the cache expires (the gate’s case, scaled down) — all answer, 0 clients leaked', async () => {
    const k = await kernelWith(2);
    forgetInstallation();
    const all = await within(Promise.all(Array.from({ length: 12 }, (_, i) => (i % 3 === 0 ? bootstrap(k, DEV.acme, DEV.alex) : changes(k, DEV.acme, DEV.maria, 0, 10)))), 10_000);
    expect(new Set(all.map((x) => x.epoch)).size).toBe(1);
    expect(k.db.pool.totalCount - k.db.pool.idleCount).toBe(0);
    expect(k.db.pool.waitingCount).toBe(0);
  });
});
