/**
 * Where a Koles lives: a folder with a Compose file (`--dir`), or this machine itself — `DATABASE_URL` and a folder of
 * files, as with a server run by Node. Backup and restore are written once over what differs: how a program reaches the
 * database and the files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { dbConfigFromEnv } from '@koles/core/db';
import { readEnv, type Env } from './env.ts';
import { Fail, type Cmd, type Run } from './run.ts';

export interface Place {
  kind: 'compose' | 'here';
  /** For people: «Docker Compose in /opt/koles». */
  title: string;
  database: string;
  /** The files are in a bucket (KOLES_BLOB=s3): not ours to copy. */
  filesInBucket: boolean;
  version: string | null;
  /** A Postgres client program against the server; `database` — another one than Koles's. */
  pg(program: 'pg_dump' | 'pg_dumpall' | 'pg_restore' | 'psql', args: string[], io?: Pick<Cmd, 'stdin' | 'stdout'>): Cmd;
  /** Why it is not known where the files are; null — it is. Guessed, a backup could be made of an empty folder. */
  filesUnknown: string | null;
  /** A shell condition: `$FILES` outlives the container. Null — it is a folder of this machine. */
  filesKept: string | null;
  /** A shell line where the files are; `$FILES` in it is their folder. */
  files(line: string, io?: Pick<Cmd, 'stdin' | 'stdout'>): Cmd;
  /** Before the data is replaced, and after. Null: the person does it. */
  stop: Cmd | null;
  start: Cmd | null;
}

/**
 * The project is the one named in the `.env` of the folder: Compose prefers a COMPOSE_PROJECT_NAME exported in the shell, and
 * with it a command would reach the containers and volumes of another installation. As `-p` and not as a variable, so that a
 * command printed for a person to repeat reaches the same one.
 */
export function compose(dir: string, ...args: string[]): Cmd {
  const file = path.join(dir, '.env');
  const project = fs.existsSync(file) ? readEnv(file).COMPOSE_PROJECT_NAME?.trim() : undefined;
  return { cmd: 'docker', args: ['compose', ...(project ? ['-p', project] : []), '--project-directory', dir, ...args] };
}

/** The service of the app: `koles` in the files of kolesctl and `deploy/`, `app` in the repository's own Compose file. */
export async function appService(dir: string, run: Run): Promise<string> {
  const services = (await run(compose(dir, 'config', '--services'))).split('\n').map((s) => s.trim());
  const app = ['koles', 'app'].find((s) => services.includes(s));
  if (!app || !services.includes('db')) throw new Fail(`the Compose project in ${dir} has no services koles (or app) and db: it is not a Koles of kolesctl or of the repository`);
  return app;
}

/**
 * True in the shell when `$FILES` is in a volume. Outside every volume the uploads are in the app's container alone. `files()`
 * runs in a container of its own, where the entry point has just made that folder, empty: a backup would look whole and hold
 * no file, and restored files would go with that container. What decides is the mount nearest to the folder: the root of the
 * container and a tmpfs keep nothing. Field 5 of mountinfo is the mount point (a space in it is written \040), and the type
 * of the file system comes after " - ".
 */
const IN_A_VOLUME = `DIR="$(readlink -f "$FILES")/" awk '{ at = $5; gsub(/\\\\040/, " ", at); if (at != "/" && index(ENVIRON["DIR"], at "/") == 1 && length(at) >= n) { n = length(at); split($0, half, " - "); kept = half[2] !~ /^tmpfs / } } END { exit !kept }' /proc/self/mountinfo`;

export async function composePlace(dir: string, run: Run): Promise<Place> {
  const env = readEnv(path.join(dir, '.env'));
  const app = await appService(dir, run);
  return {
    kind: 'compose',
    title: `Docker Compose in ${dir}`,
    database: 'koles',
    filesInBucket: env.KOLES_BLOB?.trim() === 's3',
    version: env.KOLES_VERSION ?? env.KOLES_IMAGE?.split(':').at(-1) ?? null,
    // inside the container of the database: its own client programs, its own socket, no password. The login goes last: --version is read
    // only as the first argument
    pg: (program, args, more) => ({ ...compose(dir, 'exec', '-T', 'db', program, ...args, '-U', 'koles'), ...more }),
    filesUnknown: null,
    filesKept: IN_A_VOLUME,
    // a container of its own, so it works while the app is stopped; the entry point of the image gives it the right user. The folder
    // is asked of its environment, where the server finds it too: .env may name another one than the image
    files: (line, more) => ({ ...compose(dir, 'run', '--rm', '--no-deps', '-T', app, 'sh', '-c', `FILES="\${KOLES_FILES_DIR:-/data/files}"; FILES="\${FILES%/}"; ${line}`), ...more }),
    stop: compose(dir, 'stop', app),
    start: compose(dir, 'up', '-d', '--no-build', app),
  };
}

export function herePlace(env: Env): Place {
  if (!env.DATABASE_URL && !env.KOLES_DB_ADMIN_URL && !env.KOLES_PG_HOST) throw new Fail('no database is named: set DATABASE_URL (or KOLES_PG_*), give --env-file, or --dir for an installation with Docker Compose', 2);
  let url: URL;
  try {
    url = new URL(dbConfigFromEnv(undefined, env).adminUrl);
  } catch (e) {
    throw new Fail((e as Error).message, 2);
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  const ssl = url.searchParams.get('sslmode');
  const login = { PGHOST: decodeURIComponent(url.hostname), PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), ...(url.password && { PGPASSWORD: decodeURIComponent(url.password) }), ...(ssl && { PGSSLMODE: ssl }) };
  const named = env.KOLES_FILES_DIR?.trim();
  const files = path.resolve(named || '.');
  const program = (name: string) => (env.PG_BIN ? path.join(env.PG_BIN, name) : name);
  return {
    kind: 'here',
    title: `${url.host}/${database}`,
    database,
    filesInBucket: env.KOLES_BLOB?.trim() === 's3',
    version: env.KOLES_VERSION ?? null,
    pg: (name, args, io) => ({ cmd: program(name), args, env: login, ...io }),
    filesUnknown: named ? null : 'set KOLES_FILES_DIR to the folder where the server keeps uploaded files',
    filesKept: null,
    files: (line, io) => ({ cmd: 'sh', args: ['-c', line], env: { FILES: files }, ...io }),
    stop: null,
    start: null,
  };
}

export async function placeOf(opts: { dir?: string; envFile?: string }, env: Env, run: Run): Promise<Place> {
  if (opts.dir && opts.envFile) throw new Fail('--dir and --env-file do not go together: the folder has its own .env', 2);
  if (opts.dir) {
    const dir = path.resolve(opts.dir);
    if (!fs.existsSync(dir)) throw new Fail(`${dir} does not exist`, 2);
    return composePlace(dir, run);
  }
  return herePlace(opts.envFile ? { ...env, ...readEnv(opts.envFile) } : env);
}
