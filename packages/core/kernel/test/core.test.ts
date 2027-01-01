/**
 * Core suite. Runs against the probe module + whatever product modules the profile installs (KOLES_MODULES),
 * so `pnpm test:profile:core+tasks` proves "core + one module" passes the whole core suite (criterion 7).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { bootstrap, changes, DEV, KolesError, RealtimeHub, rollback, installModule, openapi, toolsFrom } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, profileModules, until } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let installed: string[];
type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };
const create = (who: Who, title: string, secret = false) => sys.k.execute({ ...who, command: 'probe.item.create', input: { title, secret } }).then((r) => (r.result as { id: string }).id);

beforeAll(async () => {
  const modules = [probe, ...(await profileModules())];
  installed = modules.map((m) => m.name);
  sys = await boot('koles_test_core', modules);
});
afterAll(() => sys?.close());

describe('module contract enforced by the database (criterion 2)', () => {
  it('every table of every installed module has forced RLS and a tenant policy', async () => {
    const rows = (
      await sys.admin.query(`select n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity,
        exists(select 1 from pg_policy p where p.polrelid = c.oid) as has_policy
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'r' and n.nspname like 'mod\\_%'`)
    ).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect([r.nspname, r.relname, r.relrowsecurity, r.relforcerowsecurity, r.has_policy]).toEqual([r.nspname, r.relname, true, true, true]);
    const schemas = new Set<string>(rows.map((r) => r.nspname));
    expect([...schemas].toSorted()).toEqual(installed.map((m) => `mod_${m}`).toSorted());
  });

  it('a module role cannot read another module schema nor write the graph; the gateway role alone can do nothing', async () => {
    const tables = (await sys.admin.query(`select table_schema, table_name from information_schema.tables where table_schema like 'mod\\_%'`)).rows;
    const c = await sys.db.pool.connect();
    const denied = async (sql: string) => {
      await c.query('savepoint s');
      try {
        await c.query(sql);
        await c.query('release savepoint s');
        return false;
      } catch (e) {
        await c.query('rollback to savepoint s');
        return /permission denied/.test((e as Error).message);
      }
    };
    try {
      await c.query('begin');
      await c.query(`select set_config('app.tenant_id', $1, true)`, [DEV.acme]);
      for (const t of tables) expect(await denied(`select 1 from ${t.table_schema}.${t.table_name}`)).toBe(true); // no role yet
      for (const me of installed) {
        await c.query(`set local role mod_${me}`);
        for (const t of tables.filter((x) => x.table_schema !== `mod_${me}`)) expect(await denied(`select 1 from ${t.table_schema}.${t.table_name}`), `${me} → ${t.table_schema}`).toBe(true);
        expect(await denied(`insert into core.entity (id, tenant_id, type, module, title, state, data) values (gen_random_uuid(), '${DEV.acme}', 'x.y', 'x', 't', 'open', '{}')`)).toBe(true);
        expect(await denied(`select 1 from core.entity limit 1`)).toBe(false); // the shared graph is readable
      }
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  it('module write and graph registration commit in ONE transaction (same xmin) under different roles', async () => {
    const id = await create(A, 'atomic');
    const mod = (await sys.admin.query(`select xmin::text from mod_probe.item where id = $1`, [id])).rows[0].xmin;
    const ent = (await sys.admin.query(`select xmin::text from core.entity where id = $1`, [id])).rows[0].xmin;
    const log = (await sys.admin.query(`select xmin::text from core.sync_log where entity_id = $1`, [id])).rows[0].xmin;
    expect(ent).toBe(mod);
    expect(log).toBe(mod);
  });

  it('a failure in the core stage rolls back the module write', async () => {
    const id = randomUUID();
    await expect(sys.k.execute({ ...A, command: 'probe.item.write_then_fail', input: { id } })).rejects.toThrow(/own entity types/);
    expect((await sys.admin.query(`select 1 from mod_probe.item where id = $1`, [id])).rowCount).toBe(0);
    expect((await sys.admin.query(`select 1 from core.entity where id = $1`, [id])).rowCount).toBe(0);
  });
});

const insertItem = (id: string, tenantId: string, upsert: string) => `insert into mod_probe.item (id, tenant_id, title) values ('${id}', '${tenantId}', 'x') ${upsert}`;
/** What a command of B's answers whose handler meets this error of the database. */
const answer = async (sql: string) => {
  const query = sys.db.tx.bind(sys.db);
  const tx = vi.spyOn(sys.db, 'tx').mockImplementationOnce((t, a, fn) =>
    query(t, a, async (x) => {
      await x.query('set local role mod_probe');
      await x.query(sql);
      return fn(x);
    }),
  );
  try {
    return await create(B, 'never').then(() => null, (e: unknown) => e as KolesError);
  } finally {
    tx.mockRestore();
  }
};

describe('tenant isolation (criterion 3)', () => {
  it('another space sees nothing, through the API and through raw SQL under RLS', async () => {
    const id = await create(A, 'acme only');
    const snapB = await bootstrap(sys.k, B.tenantId, B.actorId);
    expect(snapB.entities.find((e) => e.id === id)).toBeUndefined();
    expect(await sys.k.query({ ...B, command: 'probe.item.count', input: {} })).toBe(0);
    const leak = await sys.db.tx(DEV.globex, DEV.bob, async (tx) => {
      await tx.query('set local role mod_probe');
      return (await tx.query(`select count(*)::int as n from mod_probe.item`)).rows[0].n;
    });
    expect(leak).toBe(0);
  });

  it('writing a row into another tenant is rejected by RLS', async () => {
    await expect(
      sys.db.tx(DEV.globex, DEV.bob, async (tx) => {
        await tx.query('set local role mod_probe');
        await tx.query(`insert into mod_probe.item (id, tenant_id, title) values (gen_random_uuid(), $1, 'evil')`, [DEV.acme]);
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it('an id of another space is taken, in fixed words; a row written for a wrong space is our own mistake and stays one', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const theirs = await create(A, 'of acme');
      for (const upsert of ['on conflict (id) do update set title = excluded.title', '']) {
        said.mockClear();
        expect(await answer(insertItem(theirs, B.tenantId, upsert))).toMatchObject({ code: 'conflict', message: 'this id is taken already: try again with a new one' });
        // whoever runs the server reads what it was
        expect(said).toHaveBeenCalledExactlyOnceWith('[kernel] taken already:', expect.objectContaining({ code: upsert ? '42501' : '23505' }));
      }
      // another unique value is not an id
      expect(await answer(`do $$ begin raise exception using errcode = '23505', constraint = 'item_title_key', message = 'duplicate key'; end $$`)).toMatchObject({ code: 'conflict', message: 'there is one like this already' });
      const mistake = await answer(insertItem(randomUUID(), A.tenantId, ''));
      expect(mistake).not.toBeInstanceOf(KolesError);
      expect(mistake).toMatchObject({ code: '42501' });
    } finally {
      said.mockRestore();
    }
  });

  it('a member of one space cannot act in another', async () => {
    await expect(sys.k.execute({ tenantId: DEV.globex, actorId: DEV.alex, source: 'api', command: 'probe.item.create', input: { title: 'x' } })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('command bus', () => {
  it('idempotency: the same key runs once and replays the result', async () => {
    const key = randomUUID();
    const r1 = await sys.k.execute({ ...A, command: 'probe.item.create', input: { title: 'once' }, key });
    const r2 = await sys.k.execute({ ...A, command: 'probe.item.create', input: { title: 'once' }, key });
    expect(r2.replayed).toBe(true);
    expect(r2.result).toEqual(r1.result);
    expect((await sys.admin.query(`select count(*)::int n from mod_probe.item where title = 'once'`)).rows[0].n).toBe(1);
  });

  it('the same request twice at once: both get the one result', async () => {
    for (let i = 0; i < 5; i++) {
      const key = randomUUID();
      const [r1, r2] = await Promise.all([1, 2].map(() => sys.k.execute({ ...A, command: 'probe.item.create', input: { title: `twice ${i}` }, key })));
      expect(r2!.result).toEqual(r1!.result);
      expect([r1!.replayed, r2!.replayed].filter(Boolean)).toHaveLength(1);
      expect((await sys.admin.query(`select count(*)::int n from mod_probe.item where title = $1`, [`twice ${i}`])).rows[0].n).toBe(1);
    }
  });

  it('validation, declared permissions and object visibility are checked by the bus', async () => {
    await expect(sys.k.execute({ ...A, command: 'probe.item.create', input: { title: '' } })).rejects.toMatchObject({ code: 'bad_input' });
    await expect(sys.k.execute({ ...A, command: 'nope.x', input: {} })).rejects.toMatchObject({ code: 'unknown_command' });
    const secret = await create(A, 'alex secret', true);
    await expect(sys.k.execute({ ...M, command: 'probe.item.set_secret', input: { id: secret, secret: false } })).rejects.toMatchObject({ code: 'not_found' });
    await sys.admin.query(`update core.membership set role = 'guest' where account_id = $1`, [DEV.maria]);
    try {
      await expect(create(M, 'guest write')).rejects.toBeInstanceOf(KolesError);
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where account_id = $1`, [DEV.maria]);
    }
  });

  it('every command is audited with its source', async () => {
    await sys.k.execute({ ...A, source: 'ai', command: 'probe.item.create', input: { title: 'by ai' } });
    const row = (await sys.admin.query(`select source, actor_id from core.audit_log where command = 'probe.item.create' and input->>'title' = 'by ai'`)).rows[0];
    expect(row).toMatchObject({ source: 'ai', actor_id: DEV.alex });
  });
});

describe('sync journal = realtime for every entity (criterion 8)', () => {
  it('changes since a cursor are ordered, permission-filtered, and a lost audience becomes a delete', async () => {
    const start = (await bootstrap(sys.k, M.tenantId, M.actorId)).cursor;
    const pub = await create(A, 'public');
    const priv = await create(A, 'private', true);
    const m1 = await changes(sys.k, M.tenantId, M.actorId, start);
    expect(m1.changes.map((c) => (c.op === 'upsert' ? c.entity.id : c.op === 'delete' ? c.id : null))).toContain(pub);
    expect(m1.changes.some((c) => c.op === 'upsert' && c.entity.id === priv)).toBe(false);
    const seqs = m1.changes.map((c) => c.seq);
    expect(seqs.toSorted((a, b) => a - b)).toEqual(seqs);
    // Alex makes the public one private → Maria must receive a delete for it
    await sys.k.execute({ ...A, command: 'probe.item.set_secret', input: { id: pub, secret: true } });
    const m2 = await changes(sys.k, M.tenantId, M.actorId, m1.cursor);
    expect(m2.changes).toEqual([expect.objectContaining({ op: 'delete', id: pub })]);
  });

  it('the hub pushes committed changes to connected sockets, filtered per person, and replays from a cursor', async () => {
    const hub = new RealtimeHub(sys.k, sys.cfg.appUrl);
    await hub.start();
    const got: Record<string, string[]> = { alex: [], maria: [], bob: [] };
    const sock = (who: string) => ({ send: (d: string) => got[who]!.push(d), close() {} });
    const cur = (await bootstrap(sys.k, DEV.acme, DEV.alex)).cursor;
    const offA = hub.attach(DEV.acme, DEV.alex, cur, sock('alex'));
    const offM = hub.attach(DEV.acme, DEV.maria, cur, sock('maria'));
    const offB = hub.attach(DEV.globex, DEV.bob, 0, sock('bob'));
    await new Promise((r) => setTimeout(r, 200));
    for (const k of Object.keys(got)) got[k] = [];
    const t0 = Date.now();
    const pub = await create(A, 'pushed');
    const priv = await create(A, 'pushed secret', true);
    await until(async () => got.alex!.join().includes(priv) && got.maria!.join().includes(pub));
    const latency = Date.now() - t0;
    expect(got.maria!.join()).not.toContain(priv);
    expect(got.bob!.join()).not.toContain(pub);
    expect(latency).toBeLessThan(1000);
    // reconnect from an old cursor replays what was missed
    const late: string[] = [];
    const offL = hub.attach(DEV.acme, DEV.maria, cur, { send: (d) => late.push(d), close() {} });
    await until(async () => late.join().includes(pub));
    for (const off of [offA, offM, offB, offL]) off();
    await hub.stop();
  });
});

describe('outbox → subscribers (criterion 4, in-process part)', () => {
  it('an event reaches the subscriber through the queue, and redelivery is idempotent', async () => {
    const id = await create(A, 'poke me');
    await sys.k.execute({ ...A, command: 'probe.item.poke', input: { id } });
    await until(async () => (await sys.admin.query(`select hits from mod_probe.item where id = $1`, [id])).rows[0].hits === 1);
    const ev = (await sys.admin.query(`select * from core.outbox where name = 'probe.item.poked' and payload->>'id' = $1`, [id])).rows[0];
    const event = { id: ev.id, name: ev.name, tenantId: ev.tenant_id, actorId: ev.actor_id, payload: ev.payload, at: ev.at.toISOString() };
    await sys.k.consume('probe', event); // at-least-once: the same event again
    await sys.k.consume('probe', event);
    expect((await sys.admin.query(`select hits from mod_probe.item where id = $1`, [id])).rows[0].hits).toBe(1);
    const e = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.find((x) => x.id === id)!;
    expect(e.data.hits).toBe(1); // the derived change went through the journal too
  });
});

describe('module lifecycle (principle 10) and migrations (principle 11)', () => {
  it('disable hides entities and rejects commands; enable brings them back without migration', async () => {
    const id = await create(A, 'survives');
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe', false);
    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.some((e) => e.id === id)).toBe(false);
    await expect(create(A, 'while off')).rejects.toMatchObject({ code: 'module_disabled' });
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe', true);
    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.some((e) => e.id === id)).toBe(true);
  });

  it('module migrations roll back and re-apply', async () => {
    const other = await boot('koles_test_core_mig', [probe], { seed: false, events: false });
    try {
      expect(await rollback(other.cfg.adminUrl, 'probe', probe.migrations, 1)).toEqual(['0001_init']);
      expect((await other.admin.query(`select to_regclass('mod_probe.item') as t`)).rows[0].t).toBeNull();
      expect(await installModule(other.cfg.adminUrl, probe)).toEqual(['0001_init']);
      expect((await other.admin.query(`select to_regclass('mod_probe.item') as t`)).rows[0].t).toBe('mod_probe.item');
    } finally {
      await other.close();
    }
  });
});

describe('generated surface (criterion 6)', () => {
  it('OpenAPI and AI tools come from the manifests of installed modules', async () => {
    const spec = openapi(sys.k.manifests());
    for (const m of sys.k.manifests())
      for (const [c, d] of Object.entries(m.commands)) {
        // a system command (ADR 0017 §1) is run only by the system actor: not part of the public API
        if (d.system) expect(spec.paths[`/v1/commands/${c}`]).toBeUndefined();
        else expect(spec.paths[`/v1/commands/${c}`]).toBeDefined();
      }
    const tools = toolsFrom(sys.k.manifests());
    const t = tools.find((x) => x.command === 'probe.item.create')!;
    expect(t.input_schema).toMatchObject({ type: 'object', properties: { title: { type: 'string', minLength: 1 } } });
    expect(tools.some((x) => x.command === 'probe.item.hit')).toBe(false); // ai: false
    expect(tools.some((x) => x.command === 'probe.item.sweep')).toBe(false); // system: true
  });
  // AI plan → apply → undo through the same command path: test/ai.test.ts.
});
