/**
 *   install   a folder with `docker-compose.yml` and a `.env` whose secrets are made here; pulls the pinned release, starts it
 *             and shows the setup link. Never touches an existing `.env`: its database password is the one in the volume.
 *             Each installation is a Compose project of its own (COMPOSE_PROJECT_NAME in its `.env`): containers and
 *             volumes belong to the project, and a second Koles under one name would take over the first one's.
 *   upgrade   to one named release: a backup, the new version in `.env`, pull, start, health check. A release that does not
 *             answer is named with the way back; the database may have been migrated, so it does not go back by itself.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, type Io } from './backup.ts';
import { readEnv, withValue, writeSecret, type Env } from './env.ts';
import { appService, compose, composePlace } from './place.ts';
import { Fail, typed, type Cmd } from './run.ts';
import { compareVersions } from './version.ts';

const TEMPLATE = path.resolve(import.meta.dirname, '../templates/docker-compose.yml');

export interface InstallOptions {
  dir: string;
  url: string;
  adminEmail?: string;
  version: string;
  port: number;
  start: boolean;
  dryRun: boolean;
}

export interface Net {
  /** Waits until the server answers; false — it did not in time. */
  healthy(url: string, ms: number): Promise<boolean>;
}
export const NET: Net = {
  async healthy(url, ms) {
    for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 1000)))
      if (await fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false)) return true;
    return false;
  },
};

/** The address people open: an origin, https unless it is this machine or a home network that says so. */
export function checkUrl(raw: string): string {
  const u = URL.canParse(raw) ? new URL(raw) : null;
  if (!u || !/^https?:$/.test(u.protocol) || u.pathname !== '/' || u.search || u.hash || u.username) throw new Fail(`--url is the address people will open, without a path: https://koles.example.com; got ${JSON.stringify(raw)}`, 2);
  return u.origin;
}
export function checkEmail(raw: string): string {
  if (!/^[^\s@'"$`\\]+@[^\s@'"$`\\]+$/.test(raw)) throw new Fail(`--admin-email is an email address; got ${JSON.stringify(raw)}`, 2);
  return raw.toLowerCase();
}
export function checkPort(raw: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > 65_535) throw new Fail(`--port is a number from 1 to 65535; got ${JSON.stringify(raw)}`, 2);
  return n;
}

/** A Compose project nobody has: `docker compose down -v` in one installation must never reach the data of another. */
export const newProject = () => `koles-${randomBytes(4).toString('hex')}`;

/** What Docker already has under a project's name: containers, running or not, and volumes. */
async function taken(project: string, io: Io): Promise<boolean> {
  const label = `label=com.docker.compose.project=${project}`;
  for (const args of [['ps', '--all', '--quiet', '--filter', label], ['volume', 'ls', '--quiet', '--filter', label]]) if ((await io.run({ cmd: 'docker', args })).trim()) return true;
  return false;
}

export function envFile(o: Pick<InstallOptions, 'url' | 'adminEmail' | 'version' | 'port'> & { project?: string }, secret = () => randomBytes(32).toString('hex')): string {
  const proxied = o.url.startsWith('https://');
  return `# Koles, written by kolesctl. It holds secrets: keep it private, and keep a copy apart from the backups.
# Every setting: https://github.com/koleshq/koles/blob/main/.env.example

# The name of this installation in Docker: its containers and its volumes, with all data, carry it. Never change it: under
# another name Koles starts empty, and under the name of another installation it takes that one's place.
COMPOSE_PROJECT_NAME=${o.project ?? newProject()}

# The release that runs. Change it with: kolesctl upgrade --version vX.Y.Z
KOLES_VERSION=${o.version}

# The address people open.
KOLES_PUBLIC_URL=${o.url}

# Signs the sessions. Changing it signs everybody out.
KOLES_AUTH_SECRET=${secret()}
# Of the bundled Postgres, set when its volume was created: changing it here alone locks Koles out.
POSTGRES_PASSWORD=${secret()}

# The first administrator. Empty: the setup link in the log asks for the address, with a mail server or without.
KOLES_ADMIN_EMAIL=${o.adminEmail ?? ''}

# The mail server: sign-in codes and invites. Koles starts without it, for the one person who opens the setup link.
KOLES_SMTP_HOST=
KOLES_SMTP_FROM=
# 465: TLS from the first byte. Any other port: STARTTLS, unless KOLES_SMTP_SECURE=1.
#KOLES_SMTP_PORT=587
#KOLES_SMTP_SECURE=
#KOLES_SMTP_USER=
#KOLES_SMTP_PASS=

# Koles listens on this machine only; an HTTPS proxy in front of it (Caddy, nginx, Traefik) serves the address above.
KOLES_BIND=127.0.0.1
KOLES_PORT=${o.port}
# 1 behind exactly one proxy that sets X-Forwarded-For, otherwise empty.
KOLES_TRUST_PROXY=${proxied ? '1' : ''}
`;
}

const healthOf = (env: Env) => {
  const bind = env.KOLES_BIND?.trim() || '127.0.0.1';
  return `http://${bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind}:${env.KOLES_PORT?.trim() || 8080}/v1/health`;
};

export async function install(o: InstallOptions, io: Io, net: Net = NET): Promise<void> {
  const dir = path.resolve(o.dir);
  const [env, yml] = [path.join(dir, '.env'), path.join(dir, 'docker-compose.yml')];
  for (const f of [env, yml]) if (fs.existsSync(f)) throw new Fail(`${f} exists already. To change the version use: kolesctl upgrade --dir ${dir}`);
  const start = (): Cmd[] => [{ ...compose(dir, 'pull'), show: true }, { ...compose(dir, 'up', '-d'), show: true }];
  if (o.dryRun) {
    io.say(`Would write to ${dir}:`);
    io.say('  docker-compose.yml   Koles and Postgres 17');
    io.say(`  .env                 a Docker project of its own (koles-…), KOLES_VERSION=${o.version}, KOLES_PUBLIC_URL=${o.url}, new secrets, mode 0600`);
    if (o.start) {
      io.say('and run:');
      for (const c of start()) io.say(`  ${typed(c)}`);
    }
    io.say('Nothing was written.');
    return;
  }
  const project = newProject();
  if (o.start) {
    // before anything is written
    await io.run({ cmd: 'docker', args: ['compose', 'version'] });
    if (await taken(project, io)) throw new Fail(`Docker has containers or volumes of a project ${project} already. Nothing was written; run the command again`);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(TEMPLATE, yml, fs.constants.COPYFILE_EXCL);
  writeSecret(env, envFile({ ...o, project }));
  io.say(`Wrote ${yml} and ${env}`);
  if (!o.start) return io.say(`Look through .env, then: ${typed(compose(dir, 'up', '-d'))}`);

  try {
    for (const c of start()) await io.run(c);
  } catch (e) {
    // the files stay: their secrets may be in a volume already
    throw new Fail(`${(e as Error).message}\nKoles is installed in ${dir} but did not start. When the cause is gone, go on with:\n  ${start().map(typed).join(' && ')}\nThe setup link is then in its log: ${typed(compose(dir, 'logs', 'koles'))}`);
  }
  const url = healthOf(readEnv(env));
  if (!(await net.healthy(url, 120_000))) throw new Fail(`Koles does not answer at ${url}. Its log: ${typed(compose(dir, 'logs', 'koles'))}`);
  io.say(`Koles ${o.version} is running at ${url.replace('/v1/health', '')}`);
  const link = /https?:\/\/\S+\/setup#token=[\w-]+/.exec(await io.run(compose(dir, 'logs', '--no-log-prefix', 'koles')))?.[0];
  if (link) io.say(`Create the first administrator within an hour:\n\n  ${link}\n`);
  if (o.url.startsWith('https://')) io.say(`Point your HTTPS proxy for ${o.url} at 127.0.0.1:${o.port}, WebSocket included.`);
  io.say(`To invite people, set KOLES_SMTP_* in .env, then: ${typed(compose(dir, 'up', '-d'))}`);
}

export interface UpgradeOptions {
  dir: string;
  version: string;
  backup: boolean;
  to?: string;
  dryRun: boolean;
}

export async function upgrade(o: UpgradeOptions, io: Io, net: Net = NET): Promise<void> {
  const dir = path.resolve(o.dir);
  const file = path.join(dir, '.env');
  const env = readEnv(file);
  const now = env.KOLES_VERSION?.trim();
  if (!now) throw new Fail(`${file} has no KOLES_VERSION: this installation was not made by kolesctl. With the repository's Compose file set KOLES_IMAGE=ghcr.io/koleshq/koles:${o.version}, then docker compose pull && docker compose up -d --no-build`);
  const step = compareVersions(o.version, now);
  if (step === 0) return io.say(`Koles is at ${now} already.`);
  if (step < 0) throw new Fail(`${o.version} is older than ${now}. The database only moves forward: to go back, restore the backup made before the upgrade`);
  const backups = path.resolve(o.to ?? path.join(dir, 'backups'));
  const image = compose(dir, 'pull', 'koles');
  const up = compose(dir, 'up', '-d');
  if (o.dryRun) {
    io.say(`Would upgrade ${dir} from ${now} to ${o.version}:`);
    if (o.backup) await backup(await composePlace(dir, io.run), { to: backups, files: true, dryRun: true, forUpgrade: true }, io);
    io.say(`  KOLES_VERSION=${o.version} in .env`);
    for (const c of [image, up]) io.say(`  ${typed(c)}`);
    io.say('Nothing was changed.');
    return;
  }
  await appService(dir, io.run);
  const before = fs.readFileSync(file, 'utf8');
  const saved = o.backup ? await backup(await composePlace(dir, io.run), { to: backups, files: true, dryRun: false, forUpgrade: true }, io) : null;
  writeSecret(file, withValue(before, 'KOLES_VERSION', o.version));
  try {
    await io.run({ ...image, show: true });
  } catch (e) {
    writeSecret(file, before);
    throw new Fail(`${(e as Error).message}\n${o.version} could not be downloaded. Koles ${now} goes on running, nothing was changed.`);
  }
  let failed = `Koles ${o.version} does not answer`;
  try {
    await io.run({ ...up, show: true });
    if (await net.healthy(healthOf(env), 180_000)) return io.say(`Koles is at ${o.version}.`);
  } catch (e) {
    failed = `${(e as Error).message}\nKoles ${o.version} did not start`;
  }
  throw new Fail(
    [
      `${failed}. Its log: ${typed(compose(dir, 'logs', 'koles'))}`,
      saved
        ? `To go back: set KOLES_VERSION=${now} in ${file}, then: kolesctl restore ${saved} --dir ${dir} --yes`
        : `There is no backup of this upgrade (--no-backup): setting KOLES_VERSION=${now} back works only if the new release did not change the database.`,
    ].join('\n'),
  );
}
