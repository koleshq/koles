/**
 * `pnpm bench --lazy` (scripts/bench.ts): lazy entity types, ADR 0018 §1 — in-process against the local Postgres, on a
 * fresh database. Lives here, not in scripts/, because it declares a module (zod, pg resolve from the kernel package).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { z } from 'zod';
import { as, bootstrap, CORE_ROLE, Db, dbConfigFromEnv, defineCommand, defineModule, DEV, installCore, installModule, Kernel, page, seedDev, type ModuleManifest } from '../src/index.ts';

/**
 * ADR 0018 §1 criterion: the bootstrap of a space with 5 000 tasks and 20 000 lazy entities is not larger than the
 * bootstrap of the same space before the lazy ones were added. In-process (a lazy type needs a module that declares one),
 * on a fresh database; the cursor is normalised in the size — it is a number that only grows with the journal.
 */
export async function benchLazy(opts: { keep: boolean; fmt: (xs: number[]) => string }): Promise<number> {
  const { fmt } = opts;
  const NAME = 'koles_bench_lazy';
  const TASKS = 5_000;
  const LAZY = 20_000;
  const admin = new pg.Client({ connectionString: dbConfigFromEnv('postgres').adminUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${NAME} with (force)`);
  await admin.query(`create database ${NAME}`);
  await admin.end();
  const cfg = dbConfigFromEnv(NAME);
  const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-bench-lazy-'));
  fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1;\n');
  fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');
  // A module whose `msg` is lazy and seen through a `room` — the shape of a messenger channel.
  const bench = defineModule({
    name: 'lzbench',
    version: '0.0.1',
    title: 'Lazy bench',
    migrations,
    entities: { room: { title: 'Room' }, msg: { title: 'Message', sync: 'lazy' } },
    permissions: { roles: { owner: ['write'], member: ['write'] } },
    commands: {
      'lzbench.room.create': defineCommand({
        input: z.object({ title: z.string() }),
        description: 'a room',
        action: 'write',
        handler: async (ctx, i) => {
          const id = randomUUID();
          ctx.entity({ id, type: 'lzbench.room', title: i.title, state: 'open', audience: null, data: { title: i.title } });
          return { id };
        },
      }),
      'lzbench.msg.bulk': defineCommand({
        input: z.object({ roomId: z.uuid(), from: z.number().int(), count: z.number().int().max(1000) }),
        description: 'messages in a room',
        action: 'write',
        handler: async (ctx, i) => {
          for (let n = i.from; n < i.from + i.count; n++) {
            const body = `bench message ${n}: a line of a usual chat message, a few words longer than a task title`;
            ctx.entity({ id: randomUUID(), type: 'lzbench.msg', title: body.slice(0, 40), state: 'open', audience: null, aclRef: i.roomId, data: { body, roomId: i.roomId, n } });
          }
        },
      }),
    },
  });
  const tasks = ((await import('../../../modules/tasks/src/server.ts')) as { default: ModuleManifest }).default;
  await installCore(cfg.adminUrl);
  for (const m of [tasks, bench]) await installModule(cfg.adminUrl, m);
  const db = new Db(cfg.appUrl);
  const k = new Kernel({ db, modules: [tasks, bench], internalSecret: 'bench' });
  try {
    await seedDev(cfg.adminUrl, k);
    const A = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };
    const t0 = performance.now();
    const projects: string[] = [];
    for (let p = 0; p < 10; p++) projects.push(((await k.execute({ ...A, command: 'tasks.project.create', input: { name: `Bench lazy ${p}` } })).result as { id: string }).id);
    const have = (await bootstrap(k, DEV.acme, DEV.alex)).entities.filter((e) => e.type === 'tasks.task').length;
    const steps = Array.from({ length: Math.max(0, TASKS - have) }, (_, i) => ({ command: 'tasks.task.create', input: { title: `bench-lazy task ${i} with a title of a usual length`, projectId: i % 7 ? projects[i % 10] : null } }));
    for (let i = 0; i < steps.length; i += 100) await k.executeBatch({ ...A, steps: steps.slice(i, i + 100) });
    const room = ((await k.execute({ ...A, command: 'lzbench.room.create', input: { title: 'Bench room' } })).result as { id: string }).id;
    console.log(`seeded ${steps.length} tasks in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

    const measure = async () => {
      let body = await bootstrap(k, DEV.acme, DEV.alex);
      for (let i = 0; i < 3; i++) body = await bootstrap(k, DEV.acme, DEV.alex); // warm-up
      const ms: number[] = [];
      for (let r = 0; r < 15; r++) {
        const t = performance.now();
        body = await bootstrap(k, DEV.acme, DEV.alex);
        ms.push(performance.now() - t);
      }
      const bytes = Buffer.byteLength(JSON.stringify({ ...body, cursor: 0 }));
      return { ms, bytes, entities: body.entities.length, tasks: body.entities.filter((e) => e.type === 'tasks.task').length };
    };
    const without = await measure();
    console.log(`bootstrap, ${without.tasks} tasks (${without.entities} entities), no lazy:   ${(without.bytes / 1024 / 1024).toFixed(3)} MiB  server`, fmt(without.ms));

    const t1 = performance.now();
    for (let from = 0; from < LAZY; from += 500) await k.execute({ ...A, command: 'lzbench.msg.bulk', input: { roomId: room, from, count: 500 } });
    const lazyCount = await db.tx(DEV.acme, DEV.alex, async (tx) => {
      await as(tx, CORE_ROLE);
      return Number((await tx.query(`select count(*) as n from core.entity where type = 'lzbench.msg'`)).rows[0].n);
    });
    console.log(`seeded ${lazyCount} lazy entities in ${((performance.now() - t1) / 1000).toFixed(1)} s`);
    const withLazy = await measure();
    console.log(`bootstrap, ${withLazy.tasks} tasks (${withLazy.entities} entities), +${lazyCount} lazy: ${(withLazy.bytes / 1024 / 1024).toFixed(3)} MiB  server`, fmt(withLazy.ms));

    const pageMs: number[] = [];
    let before: string | undefined;
    for (let r = 0; r < 40; r++) {
      const t = performance.now();
      const p = await page(k, DEV.acme, DEV.alex, { type: 'lzbench.msg', aclRef: room, before });
      pageMs.push(performance.now() - t);
      if (p.entities.length !== 50) throw new Error(`a page of ${p.entities.length}, expected 50`);
      before = r % 10 === 9 ? undefined : (p.next ?? undefined); // walk 10 pages back, then from the newest again
    }
    console.log(`page of 50 of ${lazyCount} lazy entities (by root)  server`, fmt(pageMs));
    const ok = withLazy.bytes <= without.bytes && withLazy.entities === without.entities;
    console.log(ok ? `PASS: bootstrap not larger with ${lazyCount} lazy entities (${withLazy.bytes} ≤ ${without.bytes} B)` : `FAIL: bootstrap grew ${without.bytes} → ${withLazy.bytes} B`);
    return ok ? 0 : 1;
  } finally {
    await db.close();
    fs.rmSync(migrations, { recursive: true, force: true });
    if (!opts.keep) {
      const c = new pg.Client({ connectionString: dbConfigFromEnv('postgres').adminUrl });
      await c.connect();
      await c.query(`drop database if exists ${NAME} with (force)`);
      await c.end();
    }
  }
}
