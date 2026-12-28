/**
 * Core for the client's batch/undo and cache (ADR 0017 §4): `POST /v1/batch` takes the client's txId and
 * replays a retry instead of running it twice; the sync API reports the space's data epoch, stable across reads and
 * writes and new after the dev reset (`POST /v1/dev/reset-space`), so a client drops a cache of another life of the data.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, changes, DEV, DEV_EMAIL, needsReset, syncHead } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;

beforeAll(async () => {
  sys = await boot('koles_test_client_core', [probe, ...(await profileModules())]);
});
afterAll(() => sys?.close());

const A = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };
const count = async (sql: string, args: unknown[] = []) => Number((await sys.admin.query(sql, args)).rows[0].n);

async function web(email: string = DEV_EMAIL.alex) {
  const c = client(sys.k);
  const jar = await c.signIn(email);
  const call = (p: string, body: unknown, space = email === DEV_EMAIL.bob ? 'globex' : 'acme') => c.json(jar, 'POST', p, body, space);
  const get = (p: string, space = email === DEV_EMAIL.bob ? 'globex' : 'acme') => c.json(jar, 'GET', p, undefined, space);
  return { call, get, close: () => c.close() };
}

describe('POST /v1/batch with the client’s txId (ADR 0017 §4)', () => {
  it('a retry of the same txId by the same person returns the first result with replayed: true and runs nothing', async () => {
    const w = await web();
    const maria = await web(DEV_EMAIL.maria);
    try {
      const txId = randomUUID();
      const steps = [
        { command: 'probe.item.create', input: { title: 'Replay one' } },
        { command: 'probe.item.create', input: { title: 'Replay two' } },
        { command: 'probe.item.create', input: { title: 'Replay three' } },
      ];
      const first = await w.call('/v1/batch', { txId, steps });
      expect(first.status).toBe(200);
      expect(first.body.txId).toBe(txId);
      expect(first.body.replayed).toBeUndefined();
      const before = {
        entities: await count(`select count(*) as n from core.entity where title like 'Replay %'`),
        audit: await count(`select count(*) as n from core.audit_log where tx_id = $1`, [txId]),
        seq: await count(`select seq as n from core.tenant_sync where tenant_id = $1`, [DEV.acme]),
      };
      expect(before.entities).toBe(3);

      const again = await w.call('/v1/batch', { txId, steps });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ txId, replayed: true, results: first.body.results, seq: first.body.seq });
      expect(await count(`select count(*) as n from core.entity where title like 'Replay %'`)).toBe(before.entities);
      expect(await count(`select count(*) as n from core.audit_log where tx_id = $1`, [txId])).toBe(before.audit);
      expect(await count(`select seq as n from core.tenant_sync where tenant_id = $1`, [DEV.acme])).toBe(before.seq);
      expect(await count(`select count(*) as n from core.command_tx where id = $1`, [txId])).toBe(1);

      // someone else's txId is never replayed to them
      expect((await maria.call('/v1/batch', { txId, steps })).status).toBe(409);
      // the replayed batch is still one undo
      const u = (await w.call('/v1/undo', { txId })).body;
      expect(u.undone).toHaveLength(3);
      expect(u.conflicts).toEqual([]);
    } finally {
      await w.close();
      await maria.close();
    }
  });

  it('a refused batch leaves nothing, and the same txId may be sent again (the refusal is not stored)', async () => {
    const w = await web();
    try {
      const txId = randomUUID();
      const bad = await w.call('/v1/batch', { txId, steps: [{ command: 'probe.item.create', input: { title: 'Refused one' } }, { command: 'probe.item.create', input: { title: '' } }] });
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toMatch(/step 2 \(probe\.item\.create\)/);
      expect(await count(`select count(*) as n from core.entity where title = 'Refused one'`)).toBe(0);
      expect(await count(`select count(*) as n from core.command_tx where id = $1`, [txId])).toBe(0);
      const ok = await w.call('/v1/batch', { txId, steps: [{ command: 'probe.item.create', input: { title: 'Refused one' } }] });
      expect(ok.status).toBe(200);
      expect(ok.body.replayed).toBeUndefined();
    } finally {
      await w.close();
    }
  });

  it('without `replay` (an AI plan) a second apply of the same txId is refused; with it, replayed', async () => {
    const txId = randomUUID();
    await sys.k.executeBatch({ ...A, txId, steps: [{ command: 'probe.item.create', input: { title: 'Plan once' } }] });
    await expect(sys.k.executeBatch({ ...A, txId, steps: [{ command: 'probe.item.create', input: { title: 'Plan once' } }] })).rejects.toMatchObject({ code: 'conflict' });
    // the same call as a client retry replays instead
    expect(await sys.k.executeBatch({ ...A, txId, replay: true, steps: [{ command: 'probe.item.create', input: { title: 'Plan once' } }] })).toMatchObject({ txId, replayed: true });
  });
});

describe('data epoch of a space', () => {
  it('bootstrap and changes report the same epoch; it is stable across reads and writes and differs per space', async () => {
    const b1 = await bootstrap(sys.k, DEV.acme, DEV.alex);
    expect(b1.epoch).toMatch(/^[0-9a-f-]{36}\.\d+\.\d+\.\d+$/); // tenant epoch . cluster id . timeline . database oid
    await sys.k.execute({ ...A, command: 'probe.item.create', input: { title: 'Epoch stays' } });
    const b2 = await bootstrap(sys.k, DEV.acme, DEV.maria);
    expect(b2.epoch).toBe(b1.epoch);
    expect(b2.cursor).toBeGreaterThan(b1.cursor);
    expect((await changes(sys.k, DEV.acme, DEV.alex, b1.cursor)).epoch).toBe(b1.epoch);
    expect(await syncHead(sys.k, DEV.acme, DEV.alex)).toEqual({ epoch: b1.epoch, cursor: b2.cursor });
    const g = await bootstrap(sys.k, DEV.globex, DEV.bob);
    expect(g.epoch).not.toBe(b1.epoch);
    expect(g.epoch.split('.').slice(1)).toEqual(b1.epoch.split('.').slice(1)); // same installation
  });

  it('needsReset: another epoch, a missing one, or a cursor ahead of the journal (a restore rolled it back)', () => {
    const head = { epoch: 'e1.1.1.1', cursor: 10 };
    expect(needsReset(head, { epoch: 'e1.1.1.1', cursor: 10 })).toBe(false);
    expect(needsReset(head, { epoch: 'e1.1.1.1', cursor: 3 })).toBe(false);
    expect(needsReset(head, { epoch: 'e1.1.1.1', cursor: 11 })).toBe(true);
    expect(needsReset(head, { epoch: 'e2.1.1.1', cursor: 3 })).toBe(true);
    expect(needsReset(head, { cursor: 3 })).toBe(true);
  });

  it('POST /v1/dev/reset-space: owner only; the space’s data starts a new life with a new epoch; other spaces untouched', async () => {
    const w = await web();
    const maria = await web(DEV_EMAIL.maria);
    try {
      const old = (await sys.k.execute({ ...A, command: 'probe.item.create', input: { title: 'From the old life' } })).result as { id: string };
      const before = await syncHead(sys.k, DEV.acme, DEV.alex);
      const globex = await bootstrap(sys.k, DEV.globex, DEV.bob);
      expect((await maria.call('/v1/dev/reset-space', {})).status).toBe(403);

      const r = await w.call('/v1/dev/reset-space', {});
      expect(r.status).toBe(200);
      expect(r.body.epoch).not.toBe(before.epoch);
      expect(r.body.epoch.split('.').slice(1)).toEqual(before.epoch.split('.').slice(1));
      expect(r.body.cursor).toBeLessThan(before.cursor); // the journal restarted (only the modules' onEnable seed is in it)
      const after = await bootstrap(sys.k, DEV.acme, DEV.alex);
      expect(after.epoch).toBe(r.body.epoch);
      expect(after.entities.some((e) => e.id === old.id)).toBe(false);
      expect(await count(`select count(*) as n from mod_probe.item where tenant_id = $1`, [DEV.acme])).toBe(0);
      expect(await count(`select count(*) as n from core.sync_log where tenant_id = $1 and entity_id = $2`, [DEV.acme, old.id])).toBe(0);
      expect(await count(`select count(*) as n from core.membership where tenant_id = $1`, [DEV.acme])).toBe(2); // people stay
      if (after.modules.includes('tasks')) expect(after.entities.some((e) => e.type === 'tasks.project')).toBe(true); // onEnable seeded again
      // a client of the old life is told to reset: another epoch
      expect(needsReset(await syncHead(sys.k, DEV.acme, DEV.alex), before)).toBe(true);
      // Globex is another space: same epoch, same data
      const g2 = await bootstrap(sys.k, DEV.globex, DEV.bob);
      expect(g2.epoch).toBe(globex.epoch);
      expect(g2.entities.map((e) => e.id).toSorted()).toEqual(globex.entities.map((e) => e.id).toSorted());
      // the space works on: a command after the reset
      expect((await w.call('/v1/batch', { steps: [{ command: 'probe.item.create', input: { title: 'New life' } }] })).status).toBe(200);
    } finally {
      await w.close();
      await maria.close();
    }
  });
});
