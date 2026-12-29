/**
 * `kolesctl doctor`: is this server all right, and if not — what to do. Checks what the server itself will need, with the
 * server's own reading of its settings (`serverConfig`), in the environment it runs in: in a container that is
 * `docker compose exec koles kolesctl doctor`, which `--dir` does.
 *
 * `fail` — it does not work, or will not; `warn` — it works with a limit worth knowing; `skip` — an earlier failure hides it.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { givenPublicUrl, serverConfig } from '@koles/core/config';
import { dbConfigFromEnv } from '@koles/core/db';
import { SmtpMailer, type SmtpConfig } from '@koles/core/mailer';
import type { Env } from './env.ts';

export type Status = 'ok' | 'warn' | 'fail' | 'skip';
export interface Check {
  name: string;
  status: Status;
  detail: string;
  /** What to do about it. */
  fix?: string;
}

const NODE_MIN = [22, 18] as const;
const PG_MAJOR = 17;
const MB = 1024 ** 2;
const DISK_FAIL = 200 * MB;
const DISK_WARN = 1024 * MB;

export interface DbFacts {
  major: number;
  superuser: boolean;
  /** People with an account; null — Koles has not made its tables yet. */
  people: number | null;
}

/** The outside world, for the tests to stand in for. */
export interface Probes {
  node: string;
  db(adminUrl: string): Promise<DbFacts>;
  health(url: string): Promise<number>;
  /** Free bytes where the folder is, and whether this user may write there. */
  disk(dir: string): { free: number; writable: boolean };
  smtp(cfg: SmtpConfig): Promise<void>;
}

export const PROBES: Probes = {
  node: process.versions.node,
  async db(adminUrl) {
    const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000, query_timeout: 5000 });
    c.on('error', () => {});
    try {
      await c.connect();
      const r = (await c.query(`select current_setting('server_version_num')::int / 10000 as major, (select rolsuper from pg_roles where rolname = current_user) as superuser, to_regclass('core.account') is not null as installed`)).rows[0] as { major: number; superuser: boolean; installed: boolean };
      const people = r.installed ? ((await c.query(`select count(*)::int as n from core.account where kind = 'person'`)).rows[0] as { n: number }).n : null;
      return { major: r.major, superuser: r.superuser, people };
    } finally {
      await c.end().catch(() => {});
    }
  },
  health: async (url) => (await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' })).status,
  disk(dir) {
    // the folder may not exist before the first start: its nearest parent says the same
    let at = path.resolve(dir);
    while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
    const s = fs.statfsSync(at);
    let writable = true;
    try {
      fs.accessSync(at, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    return { free: s.bavail * s.bsize, writable };
  },
  smtp: (cfg) => new SmtpMailer(cfg).verify(),
};

const said = (e: unknown) => {
  const { message, code } = e as Error & { code?: string };
  return message || code || String(e);
};
const seen = (v: string | undefined) => !!v?.trim();

export async function doctor(env: Env, opts: { health?: string | false } = {}, probes: Probes = PROBES): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: Status, detail: string, fix?: string) => void out.push({ name, status, detail, ...(fix && { fix }) });

  const [major = 0, minor = 0] = probes.node.split('.').map(Number);
  if (major > NODE_MIN[0] || (major === NODE_MIN[0] && minor >= NODE_MIN[1])) add('Node', 'ok', `v${probes.node}`);
  else add('Node', 'fail', `v${probes.node} cannot run Koles`, `install Node ${NODE_MIN.join('.')} or newer, or use the Docker image`);

  // KOLES_MIGRATE=0: somebody else makes the tables, and this server has only the logins that work with them
  const migrates = env.KOLES_MIGRATE?.trim() !== '0' || !seen(env.KOLES_DB_URL);
  // every missing one at once, before the first-problem-only check of the server
  const missing = [
    ...(!migrates || seen(env.DATABASE_URL) || seen(env.KOLES_DB_ADMIN_URL) || seen(env.KOLES_PG_HOST) ? [] : ['DATABASE_URL (postgres://user:password@host:5432/koles, or KOLES_PG_*)']),
    ...(seen(env.KOLES_AUTH_SECRET) || seen(env.KOLES_AUTH_SECRET_FILE) || env.KOLES_DEV === '1' ? [] : ['KOLES_AUTH_SECRET (openssl rand -hex 32)']),
    ...(givenPublicUrl(env) || env.KOLES_DEV === '1' ? [] : ['KOLES_PUBLIC_URL (the address people open, such as https://koles.example.com)']),
  ];
  let cfg: ReturnType<typeof serverConfig> | null = null;
  try {
    cfg = serverConfig(env);
  } catch (e) {
    if (!missing.length) add('Settings', 'fail', said(e), 'correct the value and restart');
  }
  if (missing.length) add('Settings', 'fail', `not set: ${missing.map((m) => m.split(' ')[0]).join(', ')}`, `set ${missing.join('; ')}`);
  else if (cfg) add('Settings', 'ok', cfg.publicUrl);

  let db: DbFacts | null = null;
  if (missing.some((m) => m.startsWith('DATABASE_URL'))) add('Postgres', 'skip', 'no address');
  else {
    try {
      const urls = dbConfigFromEnv(undefined, env);
      const adminUrl = migrates ? urls.adminUrl : urls.appUrl;
      const { host, pathname } = new URL(adminUrl);
      try {
        db = await probes.db(adminUrl);
        if (db.major < PG_MAJOR) add('Postgres', 'fail', `${host} runs version ${db.major}`, `Koles needs Postgres ${PG_MAJOR}`);
        else if (migrates && !db.superuser) add('Postgres', 'fail', `the login of ${host} is not a superuser`, 'Koles creates its own roles: give it a superuser (the POSTGRES_USER of the official image is one; managed databases often have none)');
        else add('Postgres', 'ok', `${host}${pathname}, version ${db.major}`);
      } catch (e) {
        const bare = !new URL(adminUrl).password;
        add('Postgres', 'fail', `${host}${pathname}: ${said(e)}`, bare ? 'the address has no password: set KOLES_PG_PASSWORD (as it is, without percent-encoding), or check that Postgres is running and reachable from here' : 'check that Postgres is running and reachable from here, and the login and password');
      }
    } catch (e) {
      add('Postgres', 'fail', said(e), said(e).startsWith('KOLES_PG_PASSWORD_FILE') ? 'the file must exist, hold the password and be readable for the user Koles runs as' : 'correct DATABASE_URL, or leave it out and set KOLES_PG_HOST, _PORT, _USER, _PASSWORD and KOLES_DB_NAME');
    }
  }

  if (opts.health !== false) {
    const url = opts.health ?? `http://127.0.0.1:${env.PORT?.trim() || 4010}/v1/health`;
    try {
      const status = await probes.health(url);
      if (status === 200) add('Server', 'ok', url);
      else add('Server', 'fail', `${url} answered ${status}`, 'another program may be on this port: check PORT, or give --url');
    } catch (e) {
      const why = (e as { cause?: unknown }).cause ?? e;
      add('Server', 'fail', `${url}: ${said(why)}`, 'start Koles, or read why it stopped in its log; before the first start use --skip-health');
    }
  }

  if (env.KOLES_BLOB?.trim() === 's3') add('Files', 'ok', 'in a bucket (KOLES_BLOB=s3)');
  else {
    const dir = path.resolve(env.KOLES_FILES_DIR?.trim() || '.local/files');
    try {
      const { free, writable } = probes.disk(dir);
      const left = free < 1024 * MB ? `${Math.floor(free / MB)} MB free` : `${(free / 1024 / MB).toFixed(1)} GB free`;
      if (!writable) add('Files', 'fail', `${dir} is not writable for this user`, `give the folder to the user Koles runs as (in the image: chown -R 1000:1000)`);
      else if (free < DISK_FAIL) add('Files', 'fail', `${dir}: ${left}`, 'free some space: uploads and the database will start to fail');
      else if (free < DISK_WARN) add('Files', 'warn', `${dir}: ${left}`, 'free some space soon');
      else add('Files', 'ok', `${dir}, ${left}`);
    } catch (e) {
      add('Files', 'fail', `${dir}: ${said(e)}`, 'check KOLES_FILES_DIR');
    }
  }

  if (!cfg) add('Mail', 'skip', 'the settings are not complete');
  else if (cfg.dev) add('Mail', 'ok', 'development mode: letters are printed');
  else if (cfg.smtp) {
    try {
      await probes.smtp(cfg.smtp);
      add('Mail', 'ok', `${cfg.smtp.host}:${cfg.smtp.port}`);
    } catch (e) {
      add('Mail', 'fail', `${cfg.smtp.host}:${cfg.smtp.port}: ${said(e)}`, 'nobody can receive a sign-in code: check KOLES_SMTP_*, and whether your host blocks outgoing mail ports');
    }
  } else if (db?.people) add('Mail', 'warn', 'no mail server: people who are signed in stay so, nobody can sign in with a code or be invited', 'set KOLES_SMTP_HOST and KOLES_SMTP_FROM, then restart');
  else add('Mail', 'warn', 'no mail server; the first administrator comes in by the setup link', 'open the /setup link from the log of the server; a restart prints a new one');

  if (cfg?.smtp && db && !db.people && !seen(env.KOLES_ADMIN_EMAIL)) add('First administrator', 'warn', 'nobody has an account and KOLES_ADMIN_EMAIL is not set: only the setup link makes the first one', 'open the /setup link from the log of the server (a restart prints a new one), or set KOLES_ADMIN_EMAIL and restart');
  return out;
}

const MARK: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗', skip: '–' };
export function report(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.flatMap((c) => [`${MARK[c.status]} ${c.name.padEnd(width)}  ${c.detail}`, ...(c.fix ? [`  ${' '.repeat(width)}  → ${c.fix}`] : [])]);
  const [bad, notes] = [checks.filter((c) => c.status === 'fail').length, checks.filter((c) => c.status === 'warn').length];
  return [...lines, '', bad ? `${bad} ${bad === 1 ? 'problem' : 'problems'} to fix.` : `Koles is healthy${notes ? `, with ${notes} ${notes === 1 ? 'note' : 'notes'}` : ''}.`].join('\n');
}
export const healthy = (checks: Check[]) => !checks.some((c) => c.status === 'fail');
