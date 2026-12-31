/**
 * Installation-level migrations (ADR 0004): core first, then every module in the build profile.
 * Enabling a module for a tenant never runs DDL — see registry.enableForTenant.
 *
 * After a module's migrations the runner enforces the module contract on the database itself:
 * own schema + own role, every table has tenant_id with forced RLS, read-only access to core.entity,
 * nothing else. A module cannot forget tenant isolation — the install fails instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { APP_LOGIN, ident, moduleRole, QUEUE_LOGIN } from './db.ts';
import type { ModuleManifest } from './manifest.ts';

export const CORE_MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

interface MigrationFile {
  id: string;
  up: string;
  down: string;
}

function readMigrations(dir: string): MigrationFile[] {
  const ups = fs.readdirSync(dir).filter((f) => f.endsWith('.up.sql')).toSorted();
  return ups.map((f) => {
    const id = f.replace(/\.up\.sql$/, '');
    const down = path.join(dir, `${id}.down.sql`);
    if (!fs.existsSync(down)) throw new Error(`migration ${dir}/${id} has no .down.sql — every migration must be reversible (principle 11)`);
    return { id, up: fs.readFileSync(path.join(dir, f), 'utf8'), down: fs.readFileSync(down, 'utf8') };
  });
}

/** Not there yet rather than wrong: refused, no such name yet, reset while it starts, «the database system is starting up». */
const NOT_YET = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', '57P03']);

/**
 * Waits for a Postgres that starts later than the server: Render, Railway and Fly.io have no `depends_on`. Only silence is
 * waited out — a wrong password or a missing database fails at once.
 */
export async function waitForDb(adminUrl: string, opts: { ms?: number; every?: number; onWait?: (why: string) => void } = {}): Promise<void> {
  const until = Date.now() + (opts.ms ?? 90_000);
  for (let first = true; ; first = false) {
    const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
    c.on('error', () => {});
    try {
      await c.connect();
      return;
    } catch (e) {
      const { code, message } = e as Error & { code?: string };
      const waits = NOT_YET.has(code ?? '') || /timeout|terminated unexpectedly/i.test(message);
      if (!waits || Date.now() > until) throw e;
      if (first) opts.onWait?.(code ?? message);
      await new Promise((r) => setTimeout(r, opts.every ?? 1000));
    } finally {
      await c.end().catch(() => {});
    }
  }
}

async function roleExists(c: pg.Client, role: string) {
  return (await c.query('select 1 from pg_roles where rolname = $1', [role])).rowCount === 1;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Name → password of the logins this installation connects with; a login without a password in its address is left as it is. */
function loginPasswords(urls: { appUrl: string; queueUrl: string } | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of urls ? [urls.appUrl, urls.queueUrl] : []) {
    const url = new URL(raw);
    const name = decodeURIComponent(url.username);
    if ((name === APP_LOGIN || name === QUEUE_LOGIN) && url.password) out.set(name, decodeURIComponent(url.password));
  }
  return out;
}

/**
 * Roles belong to the whole Postgres server, while an advisory lock (`koles.install`) is per database: two databases of one
 * server installed at the same moment would both see a role missing and both create it (`duplicate key … pg_authid`), or
 * grant at once (`tuple concurrently updated`). `pg_authid` is a shared catalog, so a lock on it holds across databases;
 * it stops other writers of roles only — connecting and reading go on.
 */
async function withRolesLocked<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('begin');
  try {
    await c.query('lock table pg_catalog.pg_authid in share row exclusive mode');
    const out = await fn();
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback');
    throw e;
  }
}

export async function ensureRoles(c: pg.Client, database: string, urls?: { appUrl: string; queueUrl: string }) {
  const roles: Array<[string, string]> = [
    ['koles_core', 'nologin'],
    ['koles_system', 'nologin bypassrls'],
    [APP_LOGIN, 'login noinherit'],
    [QUEUE_LOGIN, 'login'],
  ];
  try {
    await withRolesLocked(c, async () => {
      for (const [name, attrs] of roles) {
        if (!(await roleExists(c, name))) await c.query(`create role ${name} ${attrs}`);
      }
      // Set at every install, so a new password in the environment takes effect with the next start.
      for (const [name, password] of loginPasswords(urls)) await c.query(`alter role ${ident(name)} password ${c.escapeLiteral(password)}`);
      await c.query(`grant koles_core, koles_system to ${APP_LOGIN}`);
      await c.query(`grant connect on database ${quoted(database)} to ${APP_LOGIN}, ${QUEUE_LOGIN}`);
      await c.query(`grant create on database ${quoted(database)} to ${QUEUE_LOGIN}`);
    });
  } catch (e) {
    if ((e as { code?: string }).code !== '42501') throw e;
    throw new Error(`the administrator's database login (${c.user}) may not create the roles of Koles: it has to be a superuser (${(e as Error).message})`, { cause: e });
  }
}

async function applied(c: pg.Client, module: string): Promise<Set<string>> {
  const exists = (await c.query(`select to_regclass('core.module_migration') as t`)).rows[0].t;
  if (!exists) return new Set();
  return new Set((await c.query('select id from core.module_migration where module = $1', [module])).rows.map((r) => r.id));
}

/**
 * A migration that waits for a lock holds up everyone who comes after it, readers too. So it waits this long, lets them
 * through and tries again: a server that still runs next to this one, or a long report, does not stop the space.
 */
const LOCK_WAIT = { ms: 3_000, pause: 500, tries: 100 };
const LOCK_TIMEOUT = '55P03';

async function runUp(c: pg.Client, module: string, dir: string, searchPath?: string) {
  const done = await applied(c, module);
  const ran: string[] = [];
  const todo = readMigrations(dir).filter((m) => !done.has(m.id));
  for (let n = 0, tries = 1; n < todo.length; ) {
    const m = todo[n]!;
    await c.query('begin');
    try {
      await c.query(`set local lock_timeout = ${LOCK_WAIT.ms}`);
      if (searchPath) await c.query(`set local search_path = ${ident(searchPath)}, public`);
      await c.query(m.up);
      await c.query('insert into core.module_migration (module, id) values ($1, $2)', [module, m.id]);
      await c.query('commit');
      ran.push(m.id);
      n++;
      tries = 1;
    } catch (e) {
      await c.query('rollback');
      if ((e as { code?: string }).code === LOCK_TIMEOUT && tries++ < LOCK_WAIT.tries) {
        console.log(`migration ${module}/${m.id} waits for a table in use; trying again`);
        await new Promise((r) => setTimeout(r, LOCK_WAIT.pause));
        continue;
      }
      throw new Error(`migration ${module}/${m.id} failed: ${(e as Error).message}`, { cause: e });
    }
  }
  return ran;
}

/** Grants + RLS derived from the contract, re-applied on every install (idempotent). */
async function enforceModuleContract(c: pg.Client, module: string) {
  const schema = moduleRole(module);
  const role = schema;
  const tables = (await c.query(`select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE'`, [schema])).rows.map((r) => r.table_name as string);
  for (const t of tables) {
    const hasTenant = (await c.query(`select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = 'tenant_id'`, [schema, t])).rowCount;
    if (!hasTenant) throw new Error(`${schema}.${t} has no tenant_id — every module table must be tenant-scoped (ADR 0005)`);
    await c.query(`alter table ${schema}.${ident(t)} enable row level security`);
    await c.query(`alter table ${schema}.${ident(t)} force row level security`);
    await c.query(`drop policy if exists tenant_isolation on ${schema}.${ident(t)}`);
    await c.query(`create policy tenant_isolation on ${schema}.${ident(t)}
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)`);
  }
  await c.query(`revoke all on schema ${schema} from public`);
  await c.query(`grant usage on schema ${schema} to ${role}`);
  await c.query(`grant select, insert, update, delete on all tables in schema ${schema} to ${role}`);
  await c.query(`grant usage on all sequences in schema ${schema} to ${role}`);
  // The shared graph is readable by every module (ADR 0008 §5); writing it is the command bus's job.
  await c.query(`grant usage on schema core to ${role}`);
  await c.query(`grant select on core.entity to ${role}`);
  // The read rule of the graph runs under a module's role too (`ctx.getEntity`): its members marker asks the core whether the
  // reader is a member but not a guest (ADR 0019 §1, 0028_members_audience_security) — one boolean, never the membership.
  await c.query(`grant execute on function core.member_not_guest(uuid) to ${role}`);
  // The directory of the space's members (ADR 0020 §2, 0030_member_directory): id, name, role, time zone — never the email.
  await c.query(`grant execute on function core.member_directory() to ${role}`);
}

/** `urls`: the addresses the server will connect with — their passwords are set on the logins. */
export async function installCore(adminUrl: string, urls?: { appUrl: string; queueUrl: string }) {
  // The first connection of a start: an address that swallows packets must end in a log line, not in a silent wait.
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 10_000 });
  await c.connect().catch((e: Error) => {
    throw new Error(`cannot connect to Postgres at ${c.host}:${c.port}: ${e.message}`, { cause: e });
  });
  try {
    // Two processes of one installation may start together: the second waits (the lock goes with the connection).
    await c.query(`select pg_advisory_lock(hashtext('koles.install'))`);
    await ensureRoles(c, c.database!, urls);
    return await runUp(c, 'core', CORE_MIGRATIONS);
  } finally {
    await c.end();
  }
}

export async function installModule(adminUrl: string, m: ModuleManifest) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(`select pg_advisory_lock(hashtext('koles.install'))`);
    const role = moduleRole(m.name);
    await withRolesLocked(c, async () => {
      if (!(await roleExists(c, role))) await c.query(`create role ${role} nologin`);
      await c.query(`grant ${role} to ${APP_LOGIN}`);
    });
    await c.query(`create schema if not exists ${role}`);
    const ran = await runUp(c, m.name, m.migrations, role);
    await enforceModuleContract(c, m.name);
    await c.query(
      `insert into core.module_install (module, version) values ($1, $2)
       on conflict (module) do update set version = excluded.version`,
      [m.name, m.version],
    );
    return ran;
  } finally {
    await c.end();
  }
}

/** Reverse the last `steps` migrations of a module (or of core). */
export async function rollback(adminUrl: string, module: string, dir: string, steps = 1) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    const done = [...(await applied(c, module))].toSorted().toReversed().slice(0, steps);
    const files = new Map(readMigrations(dir).map((m) => [m.id, m]));
    for (const id of done) {
      const m = files.get(id);
      if (!m) throw new Error(`no files for applied migration ${module}/${id}`);
      await c.query('begin');
      if (module !== 'core') await c.query(`set local search_path = ${moduleRole(module)}, public`);
      await c.query(m.down);
      if (module !== 'core' || id !== '0001_core') await c.query('delete from core.module_migration where module = $1 and id = $2', [module, id]);
      await c.query('commit');
    }
    return done;
  } finally {
    await c.end();
  }
}
