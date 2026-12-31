/**
 * A public demo (KOLES_DEMO=1, ADR 0028): every visitor gets a workspace of their own, made in advance and full of life, and all
 * of it is wiped on a schedule.
 *
 * It destroys its database, so the database must be its own: the first start puts a mark there (the schema `koles_demo`), and
 * only on an empty one; without the mark nothing is ever wiped, and an ordinary server refuses to start on a database that has it
 * (`refuseDemoDatabase`). One process serves a demo: what a visitor has used up is counted in its memory.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { FsBlobStore } from '../blob/index.ts';
import { ConfigError, type DemoMode } from '../config.ts';
import { ident, SYSTEM_ROLE } from '../db.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { RateLimit } from '../rate-limit.ts';
import { Budget, DEMO_LIMITS } from './policy.ts';
import { placeOf, seedColleagues, seedWorkspace, type Place } from './seed.ts';

/** Workspaces kept ready, so that nobody waits for theirs to be filled. */
const SPARE = 3;
const TICK_MS = 15_000;
/** How long an entry waits for a workspace when many come at once. */
const ENTER_WAIT_MS = 45_000;
/** What outlives a reset: what the installation is, and the accounts, of which only the people go. */
const KEPT = ['module_migration', 'module_install', 'push_vapid', 'account'];
const HOUR = 3_600_000;

async function asAdmin<T>(adminUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/**
 * What was being written when the demo closed still holds its locks, in an order of its own: a wait that is too long or crosses
 * another one (`lock_not_available`, `deadlock_detected`) gives everything back and begins again. The end is near: nothing new is let in.
 */
const LOCK_WAIT_MS = 1500;
const WIPE_MS = 60_000;
async function patiently<T>(fn: () => Promise<T>): Promise<T> {
  for (const until = performance.now() + WIPE_MS; ; ) {
    try {
      return await fn();
    } catch (e) {
      if (!['55P03', '40P01'].includes((e as { code?: string }).code ?? '') || performance.now() > until) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const marked = async (c: pg.Client | pg.Pool) => !!(await c.query(`select 1 from pg_namespace where nspname = 'koles_demo'`)).rowCount;

/** For a server without KOLES_DEMO=1: a database that was a demo would be wiped if the demo ever came back to it. */
export async function refuseDemoDatabase(k: Kernel): Promise<void> {
  if (await marked(k.db.pool)) throw new ConfigError('this database belongs to a demo (KOLES_DEMO=1), which wipes it on a schedule: give the server another one');
}

/** The first multiple of `hours` of the UTC day after `from`. */
export const nextReset = (from: number, hours: number) => (Math.floor(from / (hours * HOUR)) + 1) * hours * HOUR;

/** `kolesctl demo reset`: the running server does it, and says when it is done. */
export async function requestReset(adminUrl: string, opts: { ms?: number; every?: number } = {}): Promise<'done' | 'no-demo' | 'no-answer'> {
  return asAdmin(adminUrl, async (c) => {
    if (!(await marked(c))) return 'no-demo';
    await c.query(`update koles_demo.state set requested_at = now()`);
    // the server takes the request back once new workspaces are ready
    for (const until = Date.now() + (opts.ms ?? 180_000); Date.now() < until; ) {
      if (!(await c.query(`select 1 from koles_demo.state where requested_at is not null`)).rowCount) return 'done';
      await new Promise((r) => setTimeout(r, opts.every ?? 1000));
    }
    return 'no-answer';
  });
}

export class Demo {
  readonly budget: Budget;
  readonly entries: RateLimit;
  readonly mode: DemoMode;
  /** Between two lives: nobody is let in, and nothing is written. */
  closed = true;
  private readonly k: Kernel;
  private readonly adminUrl: string;
  private readonly now: () => number;
  private readonly spare: number;
  private resetAt = 0;
  private emptyBytes = 0;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private filling?: Promise<void>;
  private stopped = false;

  /** `budget` is given to the kernel before the demo has one: its guard is the kernel's (`KernelOptions.guard`). */
  constructor(k: Kernel, adminUrl: string, mode: DemoMode, budget: Budget, { now = Date.now, spare = SPARE }: { now?: () => number; spare?: number } = {}) {
    this.k = k;
    this.adminUrl = adminUrl;
    this.mode = mode;
    this.budget = budget;
    this.now = now;
    this.spare = spare;
    this.entries = new RateLimit(DEMO_LIMITS.entriesPerHour, HOUR, now);
  }

  get nextResetAt(): Date {
    return new Date(nextReset(this.resetAt, this.mode.resetHours));
  }

  /** What the app shows of it. */
  view() {
    return { resetHours: this.mode.resetHours, nextResetAt: this.nextResetAt.toISOString() };
  }

  /** Marks the database, wipes it if a reset was missed while the server slept, and fills the first workspaces. */
  async start(opts: { tick?: boolean } = {}): Promise<void> {
    const last = await asAdmin(this.adminUrl, async (c) => {
      if (!(await marked(c))) {
        const used = (await c.query(`select exists (select 1 from core.account where kind = 'person') or exists (select 1 from core.tenant) as used`)).rows[0].used as boolean;
        if (used) throw new ConfigError('KOLES_DEMO=1 wipes its database on a schedule, and this one has people or spaces in it: give the demo an empty database of its own');
        await c.query(`
          begin;
          create schema koles_demo;
          create table koles_demo.state (one boolean primary key default true check (one), reset_at timestamptz, requested_at timestamptz);
          create table koles_demo.workspace (tenant_id uuid primary key, account_id uuid not null unique, slug text not null, email text not null, ready_at timestamptz, claimed_at timestamptz);
          insert into koles_demo.state default values;
          grant usage on schema koles_demo to ${SYSTEM_ROLE};
          grant select, insert, update on koles_demo.workspace to ${SYSTEM_ROLE};
          commit`);
      }
      return (await c.query(`select reset_at from koles_demo.state`)).rows[0].reset_at as Date | null;
    });
    if (!last || nextReset(last.getTime(), this.mode.resetHours) <= this.now()) await this.reset();
    else {
      this.resetAt = last.getTime();
      this.emptyBytes = await this.size();
      await this.fill();
      this.closed = false;
    }
    if (opts.tick === false) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([this.ticking, this.filling]);
  }

  /** Is it time? By the clock, because somebody asked (`kolesctl demo reset`), or because the disk is not endless. */
  tick(): Promise<void> {
    return (this.ticking ??= (async () => {
      const asked = await asAdmin(this.adminUrl, async (c) => !!(await c.query(`select 1 from koles_demo.state where requested_at is not null`)).rowCount);
      if (asked || this.nextResetAt.getTime() <= this.now() || (await this.size()) > this.emptyBytes + DEMO_LIMITS.databaseBytes) await this.reset();
    })()
      .catch((e: unknown) => console.error('[demo]', e))
      .finally(() => (this.ticking = undefined)));
  }

  private async size(): Promise<number> {
    return Number((await this.k.db.pool.query(`select pg_database_size(current_database()) as n`)).rows[0].n);
  }

  /** Everything the visitors left goes, and new workspaces are filled. Whoever is inside is sent to the start page. */
  async reset(): Promise<void> {
    const t0 = performance.now();
    const now = this.now();
    this.closed = true;
    try {
      await this.filling?.catch(() => {});
      const wipe = async (c: pg.Client) => {
        if (!(await marked(c))) throw new Error('the database has no mark of a demo: nothing is wiped');
        await c.query('begin');
        // longer than Postgres's deadlock_timeout: only a waiting query makes autovacuum step aside, after that second
        await c.query(`set local lock_timeout = ${LOCK_WAIT_MS}`);
        const tables = (await c.query(`select format('%I.%I', schemaname, tablename) as t from pg_tables where (schemaname = 'core' and tablename <> all($1)) or schemaname = any($2) order by 1`, [KEPT, this.k.localModules.map((m) => ident(`mod_${m.name}`))])).rows.map((r) => r.t as string);
        // the sockets of these spaces: their people are members of nothing now
        const spaces = (await c.query(`select id from core.tenant`)).rows.map((r) => r.id as string);
        await c.query(`truncate ${tables.join(', ')}, koles_demo.workspace`);
        await c.query(`delete from core.account where kind = 'person'`);
        await c.query(`delete from pgboss.job where name like 'evt.%'`); // events of what is gone
        await c.query(`update koles_demo.state set reset_at = to_timestamp($1::double precision / 1000)`, [now]);
        for (const id of spaces) await c.query(`select pg_notify('koles_tenant', $1)`, [id]);
        await c.query('commit');
      };
      await patiently(() => asAdmin(this.adminUrl, wipe));
      this.resetAt = now;
      if (this.k.blobs instanceof FsBlobStore) for (const dir of ['t', 'tmp']) await fs.rm(path.join(this.k.blobs.root, dir), { recursive: true, force: true });
      this.budget.clear();
      await this.fill();
      this.emptyBytes = await this.size();
      await asAdmin(this.adminUrl, (c) => c.query(`update koles_demo.state set requested_at = null`));
      console.log(`demo: reset in ${Math.round(performance.now() - t0)} ms, the next one at ${this.nextResetAt.toISOString()}`);
      this.closed = false;
    } catch (e) {
      // stays closed: the next tick tries again
      this.resetAt = 0;
      throw e;
    }
  }

  /** Keeps a few workspaces ready, one after another: a small server fills one at a time. */
  private fill(): Promise<void> {
    return (this.filling ??= (async () => {
      await seedColleagues(this.k);
      for (;;) {
        const { ready, all } = await this.count();
        if (this.stopped || ready >= this.spare || all >= this.mode.spaces) return;
        const p = placeOf(randomBytes(5).toString('hex'));
        await seedWorkspace(this.k, p, new Date(this.now()));
        await this.k.db.systemTx((tx) => tx.query(`insert into koles_demo.workspace (tenant_id, account_id, slug, email, ready_at) values ($1, $2, $3, $4, now())`, [p.tenantId, p.accountId, p.slug, p.email]));
      }
    })().finally(() => (this.filling = undefined)));
  }

  private async count(): Promise<{ ready: number; all: number }> {
    return this.k.db.systemTx(async (tx) => {
      const r = (await tx.query(`select count(*) filter (where claimed_at is null) as ready, count(*) as all from koles_demo.workspace`)).rows[0];
      return { ready: Number(r.ready), all: Number(r.all) };
    });
  }

  /** A workspace nobody had before, for the visitor at the door. */
  async claim(): Promise<Place> {
    const until = performance.now() + ENTER_WAIT_MS;
    for (;;) {
      const p = await this.k.db.systemTx(
        async (tx) =>
          (
            await tx.query(
              `update koles_demo.workspace set claimed_at = now()
               where tenant_id = (select tenant_id from koles_demo.workspace where claimed_at is null order by ready_at limit 1 for update skip locked)
               returning tenant_id as "tenantId", account_id as "accountId", slug, email`,
            )
          ).rows[0] as Place | undefined,
      );
      if (p) {
        // for the next one; the visitor does not wait for it
        void this.fill().catch((e: unknown) => console.error('[demo] no new workspace:', e));
        return p;
      }
      if ((await this.count()).all >= this.mode.spaces) {
        const s = Math.max(60, Math.ceil((this.nextResetAt.getTime() - this.now()) / 1000));
        throw new KolesError('unavailable', `The demo is full. It starts afresh in about ${s < 5400 ? `${Math.ceil(s / 60)} min` : `${Math.round(s / 3600)} h`}.`, { retryAfter: s });
      }
      if (performance.now() > until) throw new KolesError('unavailable', 'Many people are coming in right now. Try again in a minute.', { retryAfter: 60 });
      await this.fill();
    }
  }

  /** The workspace one of these accounts was given, or null. */
  async placeOf(accountIds: string[]): Promise<{ slug: string } | null> {
    if (!accountIds.length) return null;
    return this.k.db.systemTx(async (tx) => ((await tx.query(`select slug from koles_demo.workspace where account_id = any($1::uuid[]) and claimed_at is not null order by claimed_at desc limit 1`, [accountIds])).rows[0] as { slug: string } | undefined) ?? null);
  }
}
