/**
 * A public demo (KOLES_DEMO=1, ADR 0029): every visitor gets a workspace of their own, made in advance and full of life, and all
 * of it is wiped on a schedule.
 *
 * It destroys its database and its files, so both must be its own: the first start puts a mark there (the schema `koles_demo`, the
 * file `.koles-demo`), and only where nothing is yet; without the marks nothing is ever wiped, and an ordinary server refuses to
 * start on what has them. Both look before they change anything (`refuseRealData`, `refuseDemoData`). One process serves a demo: what
 * a visitor has used up is counted in its memory.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { FsBlobStore, type BlobStore } from '../blob/index.ts';
import { ConfigError, type DemoMode } from '../config.ts';
import { ident, SYSTEM_ROLE } from '../db.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { RateLimit } from '../rate-limit.ts';
import { Budget, DEMO_LIMITS } from './policy.ts';
import { Seats } from './seats.ts';
import { placeOf, seedColleagues, seedWorkspace, type Place } from './seed.ts';
import { asIfJustMade } from './times.ts';

/** Workspaces kept ready, so that nobody waits for theirs to be filled. */
const SPARE = 3;
const TICK_MS = 15_000;
/** How long an entry waits for a workspace when many come at once. */
const ENTER_WAIT_MS = 45_000;
/** What outlives a reset: what the installation is, and the accounts, of which only the people go. */
const KEPT = ['module_migration', 'module_install', 'push_vapid', 'account'];
const HOUR = 3_600_000;
/** Closed for longer than this, it does not get well by itself: a reset takes seconds and is tried again and again. */
const STUCK_MS = 5 * 60_000;

async function asAdmin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/**
 * What was being written when the demo closed still holds its locks, in an order of its own: a wait that is too long or crosses
 * another one (`lock_not_available`, `deadlock_detected`) gives everything back and begins again, and `push` ends what has been
 * running all that time. The end is near: nothing new is let in.
 */
const LOCK_WAIT_MS = 1500;
const WIPE_MS = 60_000;
async function patiently<T>(fn: () => Promise<T>, push: () => Promise<unknown>): Promise<T> {
  for (const until = performance.now() + WIPE_MS; ; ) {
    try {
      return await fn();
    } catch (e) {
      if (!['55P03', '40P01'].includes((e as { code?: string }).code ?? '') || performance.now() > until) throw e;
      await push();
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const marked = async (c: pg.Client) => !!(await c.query(`select 1 from pg_namespace where nspname = 'koles_demo'`)).rowCount;

/** Statements of visitors that outlived the wait; the younger ones (`kolesctl demo reset` asking how it goes) are not in the way. */
const inTheWay = async (c: pg.Client) =>
  c.query(`select pg_cancel_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend' and state = 'active' and xact_start < now() - interval '1 second'`);

/** The mark of a demo in the folder of its files, and what it wipes there. */
const FILES_MARK = '.koles-demo';
const FILES_WIPED = ['t', 'tmp'];
const exists = (file: string) => fs.access(file).then(() => true, () => false);

/** The folder of a demo's files; one that has files and no mark is somebody else's. null — there is no folder. */
async function ownFiles(blobs: BlobStore | null): Promise<{ root: string; marked: boolean } | null> {
  if (!(blobs instanceof FsBlobStore)) return null;
  const { root } = blobs;
  if (await exists(path.join(root, FILES_MARK))) return { root, marked: true };
  for (const dir of FILES_WIPED)
    if (await exists(path.join(root, dir))) throw new ConfigError(`KOLES_DEMO=1 wipes its files on a schedule, and the folder ${root} has files of another server in it: give the demo an empty KOLES_FILES_DIR of its own`);
  return { root, marked: false };
}

/** The same folder, marked from now on. */
async function demoFiles(k: Kernel): Promise<string | null> {
  const files = await ownFiles(k.blobs);
  if (!files) return null;
  if (!files.marked) {
    await fs.mkdir(files.root, { recursive: true });
    await fs.writeFile(path.join(files.root, FILES_MARK), 'The files of a Koles demo (KOLES_DEMO=1). It deletes them on a schedule.\n');
  }
  return files.root;
}

/** Whether the database is a demo's already; one with people or spaces in it is somebody else's. It may have no tables yet. */
async function ownDatabase(c: pg.Client): Promise<boolean> {
  if (await marked(c)) return true;
  const { rows } = await c.query(`select to_regclass('core.account') is not null and to_regclass('core.tenant') is not null as made`);
  const used = rows[0].made && (await c.query(`select exists (select 1 from core.account where kind = 'person') or exists (select 1 from core.tenant) as used`)).rows[0].used;
  if (used) throw new ConfigError('KOLES_DEMO=1 wipes its database on a schedule, and this one has people or spaces in it: give the demo an empty database of its own');
  return false;
}

/** For a server with KOLES_DEMO=1, before it migrates or handles anything: what is not a demo's stays as it was. */
export async function refuseRealData(adminUrl: string, blobs: BlobStore | null): Promise<void> {
  await asAdmin(adminUrl, ownDatabase);
  await ownFiles(blobs);
}

/** For a server without it, as early: what was a demo's would be wiped if the demo ever came back to it. `url` — of any role. */
export async function refuseDemoData(url: string, blobs: BlobStore | null): Promise<void> {
  if (await asAdmin(url, marked)) throw new ConfigError('this database belongs to a demo (KOLES_DEMO=1), which wipes it on a schedule: give the server another one');
  if (blobs instanceof FsBlobStore && (await exists(path.join(blobs.root, FILES_MARK)))) throw new ConfigError(`the files folder ${blobs.root} belongs to a demo (KOLES_DEMO=1), which wipes it on a schedule: give the server another KOLES_FILES_DIR`);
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

export const startingAfresh = () => new KolesError('unavailable', 'The demo is starting afresh. Try again in a minute.', { retryAfter: 30 });

export class Demo {
  readonly budget: Budget;
  readonly entries: RateLimit;
  readonly seats: Seats;
  readonly mode: DemoMode;
  private shut = true;
  private shutAt: number;
  private readonly k: Kernel;
  private readonly adminUrl: string;
  private readonly now: () => number;
  private readonly spare: number;
  private resetAt = 0;
  private emptyBytes = 0;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private filling?: Promise<void>;
  private entering: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private wiping = false;

  /** `budget` is given to the kernel before the demo has one: its guard is the kernel's (`KernelOptions.guard`). */
  constructor(k: Kernel, adminUrl: string, mode: DemoMode, budget: Budget, { now = Date.now, spare = SPARE }: { now?: () => number; spare?: number } = {}) {
    this.k = k;
    this.adminUrl = adminUrl;
    this.mode = mode;
    this.budget = budget;
    this.now = now;
    this.shutAt = now();
    this.spare = spare;
    this.entries = new RateLimit(DEMO_LIMITS.entriesPerHour, HOUR, now);
    this.seats = new Seats(now);
  }

  /** Between two lives: nobody is let in, and nothing is written. */
  get closed(): boolean {
    return this.shut;
  }
  set closed(v: boolean) {
    if (v && !this.shut) this.shutAt = this.now();
    this.shut = v;
  }

  /** The resets fail one after another: a restart is what is left. */
  get stuck(): boolean {
    return this.shut && this.now() - this.shutAt > STUCK_MS;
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
      const mine = await ownDatabase(c);
      await demoFiles(this.k);
      if (!mine)
        await c.query(`
          begin;
          create schema koles_demo;
          create table koles_demo.state (one boolean primary key default true check (one), reset_at timestamptz, requested_at timestamptz, empty_bytes bigint not null default 0);
          create table koles_demo.workspace (tenant_id uuid primary key, account_id uuid not null unique, slug text not null, email text not null, ready_at timestamptz, claimed_at timestamptz);
          insert into koles_demo.state default values;
          grant usage on schema koles_demo to ${SYSTEM_ROLE};
          grant select, insert, update on koles_demo.workspace to ${SYSTEM_ROLE};
          commit`);
      return (await c.query(`select reset_at as at, empty_bytes as bytes from koles_demo.state`)).rows[0] as { at: Date | null; bytes: string };
    });
    if (!last.at || nextReset(last.at.getTime(), this.mode.resetHours) <= this.now()) await this.reset();
    else {
      this.resetAt = last.at.getTime();
      this.emptyBytes = Number(last.bytes);
      await this.open();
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
      // past the pool of the requests: visitors may have taken all of it
      const s = await asAdmin(this.adminUrl, async (c) => (await c.query(`select requested_at is not null as asked, pg_database_size(current_database()) as bytes from koles_demo.state`)).rows[0] as { asked: boolean; bytes: string });
      if (s.asked || this.nextResetAt.getTime() <= this.now() || Number(s.bytes) > this.emptyBytes + DEMO_LIMITS.databaseBytes) await this.reset();
    })()
      .catch((e: unknown) => console.error('[demo]', e))
      .finally(() => (this.ticking = undefined)));
  }

  /** Everything the visitors left goes, and new workspaces are filled. Whoever is inside is sent to the start page. */
  async reset(): Promise<void> {
    const t0 = performance.now();
    const now = this.now();
    this.closed = true;
    this.wiping = true;
    try {
      await this.filling?.catch(() => {});
      const files = await demoFiles(this.k);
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
      await patiently(() => asAdmin(this.adminUrl, wipe), () => asAdmin(this.adminUrl, inTheWay));
      this.resetAt = now;
      if (files) for (const dir of FILES_WIPED) await fs.rm(path.join(files, dir), { recursive: true, force: true });
      this.budget.clear();
      this.seats.clear();
      this.wiping = false;
      await this.fill(1);
      // measured once in a life: after a restart what has grown since still counts
      this.emptyBytes = await asAdmin(this.adminUrl, async (c) => Number((await c.query(`update koles_demo.state set requested_at = null, empty_bytes = pg_database_size(current_database()) returning empty_bytes`)).rows[0].empty_bytes));
      console.log(`demo: reset in ${Math.round(performance.now() - t0)} ms, the next one at ${this.nextResetAt.toISOString()}`);
      await this.open();
    } catch (e) {
      // stays closed: the next tick tries again
      this.resetAt = 0;
      throw e;
    }
  }

  /** Lets people in once there is one workspace; the others are made behind their backs. On a small server each takes seconds. */
  private async open(): Promise<void> {
    await this.fill(1);
    this.closed = false;
    void this.fill().catch((e: unknown) => console.error('[demo] no new workspace:', e));
  }

  /** Keeps `spare` workspaces ready, one after another. Called again while it runs, it is the run that goes on. */
  private fill(spare = this.spare): Promise<void> {
    return (this.filling ??= (async () => {
      await seedColleagues(this.k);
      for (;;) {
        const { ready, all } = await this.count();
        if (this.stopped || this.wiping || ready >= spare || all >= this.mode.spaces) return;
        const p = placeOf(randomBytes(5).toString('hex'));
        // the days of its plan are of this life, which is never longer than a day: they do not tell when this runs
        await seedWorkspace(this.k, p, new Date(this.resetAt));
        // only if it is still there: a reset may have come between
        await this.k.db.systemTx((tx) =>
          tx.query(
            `insert into koles_demo.workspace (tenant_id, account_id, slug, email, ready_at)
             select t.id, a.id, $3, $4, now() from core.tenant t, core.account a where t.id = $1 and a.id = $2`,
            [p.tenantId, p.accountId, p.slug, p.email],
          ),
        );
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
      if (this.closed) throw startingAfresh();
      const p = await this.take();
      if (p) {
        // for the next one, after the run that may be ending now; the visitor does not wait for it
        void Promise.resolve(this.filling).then(() => this.fill()).catch((e: unknown) => console.error('[demo] no new workspace:', e));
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

  /** One of those that are ready, as if it had just been made for this visitor. One entry after another: each is a connection past the pool. */
  private take(): Promise<Place | undefined> {
    const schemas = ['core', ...this.k.localModules.map((m) => ident(`mod_${m.name}`))];
    const take = async (c: pg.Client) => {
      await c.query('begin');
      await c.query(`set local lock_timeout = ${LOCK_WAIT_MS}`);
      const { rows } = await c.query(
        `update koles_demo.workspace set claimed_at = now()
         where tenant_id = (select tenant_id from koles_demo.workspace where claimed_at is null order by ready_at limit 1)
         returning tenant_id as "tenantId", account_id as "accountId", slug, email`,
      );
      const p = rows[0] as Place | undefined;
      if (p) await asIfJustMade(c, p.tenantId, schemas, new Date(this.now()));
      await c.query('commit');
      return p;
    };
    const mine = this.entering
      .then(() => patiently(() => asAdmin(this.adminUrl, take), async () => {}))
      .catch((e: unknown) => {
        // a reset ends what is in its way
        if (this.closed) throw startingAfresh();
        throw e;
      });
    this.entering = mine.catch(() => {});
    return mine;
  }

  /** The workspace one of these accounts was given, or null. */
  async placeOf(accountIds: string[]): Promise<{ slug: string } | null> {
    if (!accountIds.length) return null;
    return this.k.db.systemTx(async (tx) => ((await tx.query(`select slug from koles_demo.workspace where account_id = any($1::uuid[]) and claimed_at is not null order by claimed_at desc limit 1`, [accountIds])).rows[0] as { slug: string } | undefined) ?? null);
  }
}
