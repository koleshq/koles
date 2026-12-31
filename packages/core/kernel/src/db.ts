import crypto from 'node:crypto';
import pg from 'pg';
import { secretFrom } from './secret-file.ts';

export interface DbConfig {
  /** Runtime gateway role: LOGIN NOINHERIT — has no privileges until a transaction does SET LOCAL ROLE. */
  appUrl: string;
  /** Owner/superuser — migrations and role setup only, never used to serve requests. */
  adminUrl: string;
  /** pg-boss connection (owns the pgboss schema). */
  queueUrl: string;
}

export const APP_LOGIN = 'koles_app';
export const QUEUE_LOGIN = 'koles_queue';

/**
 * The three connections of a server.
 *
 *   administrator  KOLES_DB_ADMIN_URL, else DATABASE_URL, else built from KOLES_PG_HOST / _PORT / _USER / _PASSWORD and KOLES_DB_NAME
 *   gateway, queue KOLES_DB_URL / KOLES_QUEUE_URL, else the administrator's address with the logins `koles_app` / `koles_queue`
 *
 * An address without a password takes KOLES_PG_PASSWORD, which needs no percent-encoding: deploy templates pass it that way.
 * KOLES_PG_PASSWORD_FILE names a file that holds it instead.
 *
 * The passwords of those two logins are KOLES_DB_APP_PASSWORD / KOLES_DB_QUEUE_PASSWORD, or are derived from the
 * administrator's password (HMAC), and the installer sets them on the roles (migrate.ts) — so one password is enough to start.
 * Without an administrator's password (trust authentication, local development) they have none.
 *
 * `database` replaces the database name of every address (the tests make a database per file).
 */
export function dbConfigFromEnv(database?: string, env: Record<string, string | undefined> = process.env): DbConfig {
  const of = (name: string) => env[name]?.trim() || undefined;
  const parse = (name: string, raw: string) => {
    // the value holds a password: never quote it in the message
    if (!/^postgres(ql)?:\/\//.test(raw) || !URL.canParse(raw)) throw new Error(`${name} is not a postgres:// address (special characters in the password must be percent-encoded)`);
    const url = new URL(raw);
    if (database) url.pathname = `/${encodeURIComponent(database)}`;
    return url;
  };

  const adminName = of('KOLES_DB_ADMIN_URL') ? 'KOLES_DB_ADMIN_URL' : 'DATABASE_URL';
  const given = of(adminName);
  const admin = given
    ? parse(adminName, given)
    : parse('KOLES_PG_*', `postgres://${of('KOLES_PG_HOST') ?? 'localhost'}:${of('KOLES_PG_PORT') ?? '54329'}/${encodeURIComponent(of('KOLES_DB_NAME') ?? 'koles')}`);
  if (!given) {
    admin.username = encodeURIComponent(of('KOLES_PG_USER') ?? 'postgres');
    admin.password = encodeURIComponent(secretFrom(env, 'KOLES_PG_PASSWORD') ?? '');
  }
  else if (!admin.password) admin.password = encodeURIComponent(secretFrom(env, 'KOLES_PG_PASSWORD') ?? '');
  const adminPassword = decodeURIComponent(admin.password);

  const login = (name: string, urlVar: string, passwordVar: string) => {
    const explicit = of(urlVar);
    if (explicit) return parse(urlVar, explicit).href;
    if (!admin.hostname) throw new Error(`${adminName} has no host: set KOLES_DB_URL and KOLES_QUEUE_URL too`);
    const url = new URL(admin.href);
    url.username = name;
    url.password = encodeURIComponent(of(passwordVar) ?? (adminPassword ? crypto.createHmac('sha256', adminPassword).update(`koles:${name}`).digest('hex') : ''));
    return url.href;
  };
  return {
    appUrl: login(APP_LOGIN, 'KOLES_DB_URL', 'KOLES_DB_APP_PASSWORD'),
    adminUrl: admin.href,
    queueUrl: login(QUEUE_LOGIN, 'KOLES_QUEUE_URL', 'KOLES_DB_QUEUE_PASSWORD'),
  };
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
export function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`bad identifier: ${name}`);
  return name;
}

export const moduleRole = (module: string) => ident(`mod_${module}`);
export const CORE_ROLE = 'koles_core';
export const SYSTEM_ROLE = 'koles_system';

export type Tx = pg.PoolClient;

/** One statement of a request may run this long: a runaway query gives its connection back instead of holding the pool. */
export const STATEMENT_TIMEOUT_MS = 15_000;
/** One of a token's (ADR 0023): agents ask more and wait less than people. */
export const TOKEN_STATEMENT_TIMEOUT_MS = 5_000;

/**
 * A connection the database closes (a restart, a failover, `pg_terminate_backend`) is an `error` event of its client, and an
 * event nobody listens to stops the process. The query it interrupts fails on its own, and the pool drops the client and
 * connects anew: here it only has to be heard — while it is idle (the pool's event) and while a request holds it (its own).
 */
export function surviveLostConnections(pool: pg.Pool, name: string): pg.Pool {
  const log = (e: Error) => console.error(`[${name}] database connection lost: ${e.message}`);
  pool.on('error', log);
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

export class Db {
  readonly pool: pg.Pool;
  private readonly statementTimeout: string;
  private readonly tokenTimeout: string;
  /** What waits for the commit of a transaction in progress. */
  private readonly waiting = new WeakMap<Tx, Array<() => void>>();
  constructor(url: string, max = 20, statementTimeoutMs = STATEMENT_TIMEOUT_MS) {
    this.statementTimeout = String(statementTimeoutMs);
    this.tokenTimeout = String(Math.min(statementTimeoutMs, TOKEN_STATEMENT_TIMEOUT_MS));
    this.pool = surviveLostConnections(new pg.Pool({ connectionString: url, max }), 'db');
  }

  /**
   * Tenant-scoped transaction. Tenant and actor go into transaction-local settings read by RLS policies;
   * the caller switches roles with `as()` for each step. `modules` — the only modules this transaction may see
   * (`Kernel.enabledModules`, ADR 0023: a token's reach); absent — every module enabled in the space.
   *
   * JIT is off in both kinds of transactions: it is on by default in Postgres, and once the tables have statistics it took a
   * search query over its threshold and compiled it for 0.7 s, every time, to save a few ms of its run (an AI answer: 4 s for 40 ms).
   */
  async tx<T>(tenantId: string, actorId: string, fn: (tx: Tx) => Promise<T>, modules?: readonly string[] | null): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('app.tenant_id', $1, true), set_config('app.actor_id', $2, true), set_config('statement_timeout', $3, true), set_config('app.modules', $4, true), set_config('jit', 'off', true)`, [
        tenantId,
        actorId,
        modules ? this.tokenTimeout : this.statementTimeout,
        modules ? modules.map(ident).join(',') : '*',
      ]);
      const out = await fn(client);
      await client.query('commit');
      const after = this.waiting.get(client);
      this.waiting.delete(client);
      for (const f of after ?? []) f();
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      this.waiting.delete(client);
      client.release();
    }
  }

  /** Runs `fn` once the `tx()` transaction in progress commits; after a rollback, never. `fn` must not throw. */
  afterCommit(tx: Tx, fn: () => void) {
    const list = this.waiting.get(tx);
    if (list) list.push(fn);
    else this.waiting.set(tx, [fn]);
  }

  /** Cross-tenant infrastructure transaction (dispatcher) under the BYPASSRLS system role. */
  async systemTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`set local role ${SYSTEM_ROLE}; set local jit = off`);
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  close() {
    return this.pool.end();
  }
}

export async function as(tx: Tx, role: string) {
  await tx.query(`set local role ${ident(role)}`);
}
