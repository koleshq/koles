#!/usr/bin/env node
/**
 * kolesctl — looks after a Koles of your own: doctor, backup, restore, install, upgrade, import, demo. Node and `pg`, nothing else;
 * the rest is done by the programs that are there anyway (Docker Compose, the Postgres client, tar). `import` and `demo` alone work
 * through the server's own code, which they load only then.
 *
 * Exit codes: 0 — done, or healthy; 1 — it did not work, or something needs fixing; 2 — the command was typed wrong.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { backup, restore } from './backup.ts';
import { doctor, healthy, report } from './doctor.ts';
import { readEnv, type Env } from './env.ts';
import { checkEmail, checkPort, checkUrl, install, NET, upgrade, type Net } from './install.ts';
import { appService, compose, placeOf } from './place.ts';
import { Fail, run, type Run } from './run.ts';
import { checkVersion, VERSION } from './version.ts';

const USAGE = `kolesctl ${VERSION} — looks after a Koles server

  kolesctl doctor   [--dir <folder>] [--env-file <file>] [--url <health url>] [--skip-health] [--json]
      Checks Node, settings, Postgres, the server, disk space and mail; says how to fix what is wrong.

  kolesctl backup   [--dir <folder>] [--env-file <file>] [--to <folder>] [--no-files] [--dry-run]
      Writes the database and the uploaded files with their checksums to <folder>/koles-<time> (default: ./backups).

  kolesctl restore  <backup folder> [--dir <folder>] [--env-file <file>] [--dry-run] --yes
      Checks the sums, then replaces the data. What was there is kept under another name.

  kolesctl install  --url https://koles.example.com [--dir ./koles] [--admin-email you@example.com]
                    [--port 8080] [--version ${VERSION}] [--no-start] [--dry-run]
      Writes docker-compose.yml and .env with new secrets, starts Koles and shows the setup link.

  kolesctl upgrade  --version vX.Y.Z [--dir ./koles] [--to <folder>] [--no-backup] [--dry-run]
      Backs up, moves to that release and checks that it answers.

  kolesctl import   slack <export.zip> | linear [export.csv] [--token-env <NAME>] [--dir <folder>] [--env-file <file>]
                    [--space <address>] [--as <email>] [--dry-run] [--people create|match] [--no-files]
                    [--workspace <name>] [--public-teams <KEY,KEY>] [--private-teams <KEY,KEY>] [--report <file>]
      Moves people, conversations and issues into a space. Running it again adds only what is new. --dry-run counts
      everything and writes nothing. --token-env names the variable that holds the Linear API key.
      --public-teams names the teams only the CSV has that everyone in the space may read. --private-teams leaves only the
      people of these private teams in their projects here, whoever is in them now.

  kolesctl demo reset   [--dir <folder>] [--env-file <file>]
      A public demo (KOLES_DEMO=1) alone: its server wipes everything and fills new workspaces now, and not at the next hour.

--dir is an installation with Docker Compose. Without it doctor, backup and restore use the environment (DATABASE_URL,
KOLES_FILES_DIR …) or --env-file; backup and restore then need the Postgres 17 client programs (PG_BIN: their folder).`;

export interface World {
  env: Env;
  run: Run;
  net: Net;
  say: (line: string) => void;
}

function args<T extends NonNullable<ParseArgsConfig['options']>>(argv: string[], options: T, positionals = 0) {
  let r;
  try {
    r = parseArgs({ args: argv, options, allowPositionals: positionals > 0, allowNegative: true, strict: true });
  } catch (e) {
    throw new Fail(`${(e as Error).message.split('. ')[0]}. See kolesctl --help`, 2);
  }
  if (r.positionals.length > positionals) throw new Fail(`too many arguments: ${r.positionals.slice(positionals).join(' ')}`, 2);
  for (const [k, v] of Object.entries(r.values)) if (v === '') throw new Fail(`--${k} is empty`, 2);
  return r;
}

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const where = { dir: text, 'env-file': text } as const;

/** One command; answers the exit code. */
export async function main(argv: string[], w: World): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      w.say(USAGE);
      return command ? 0 : 2;
    case '--version':
    case '-v':
      w.say(VERSION);
      return 0;
    case 'doctor': {
      const { values: o } = args(rest, { ...where, url: text, 'skip-health': flag, json: flag });
      if (o.dir) {
        // the network and the files of the server are its container's
        if (o['env-file'] || o.url) throw new Fail('--dir runs the check inside the container: --env-file and --url do not apply', 2);
        const dir = path.resolve(o.dir);
        const c = compose(dir, 'exec', '-T', await appService(dir, w.run), 'kolesctl', 'doctor', ...(o['skip-health'] ? ['--skip-health'] : []), ...(o.json ? ['--json'] : []));
        await w.run({ ...c, show: true });
        return 0;
      }
      const checks = await doctor(o['env-file'] ? { ...w.env, ...readEnv(o['env-file']) } : w.env, { health: o['skip-health'] ? false : o.url });
      w.say(o.json ? JSON.stringify({ healthy: healthy(checks), checks }, null, 2) : report(checks));
      return healthy(checks) ? 0 : 1;
    }
    case 'backup': {
      const { values: o } = args(rest, { ...where, to: text, files: flag, 'dry-run': flag });
      await backup(await placeOf({ dir: o.dir, envFile: o['env-file'] }, w.env, w.run), { to: o.to ?? 'backups', files: o.files ?? true, dryRun: !!o['dry-run'] }, w);
      return 0;
    }
    case 'restore': {
      const { values: o, positionals } = args(rest, { ...where, yes: flag, 'dry-run': flag }, 1);
      if (!positionals[0]) throw new Fail('which backup? kolesctl restore backups/koles-<time>', 2);
      await restore(await placeOf({ dir: o.dir, envFile: o['env-file'] }, w.env, w.run), { from: positionals[0], yes: !!o.yes, dryRun: !!o['dry-run'] }, w);
      return 0;
    }
    case 'install': {
      const { values: o } = args(rest, { dir: text, url: text, 'admin-email': text, port: text, version: text, start: flag, 'dry-run': flag });
      if (!o.url) throw new Fail('--url is needed: the address people will open, such as https://koles.example.com (http://localhost:8080 to try it out)', 2);
      await install({ dir: o.dir ?? 'koles', url: checkUrl(o.url), ...(o['admin-email'] && { adminEmail: checkEmail(o['admin-email']) }), port: checkPort(o.port ?? '8080'), version: checkVersion(o.version ?? VERSION), start: o.start ?? true, dryRun: !!o['dry-run'] }, w, w.net);
      return 0;
    }
    case 'upgrade': {
      const { values: o } = args(rest, { dir: text, version: text, to: text, backup: flag, 'dry-run': flag });
      if (!o.version) throw new Fail(`--version is needed: the release to move to, such as ${VERSION}`, 2);
      await upgrade({ dir: o.dir ?? 'koles', version: checkVersion(o.version), backup: o.backup ?? true, ...(o.to && { to: o.to }), dryRun: !!o['dry-run'] }, w, w.net);
      return 0;
    }
    case 'import': {
      const { values: o, positionals } = args(rest, { ...where, space: text, as: text, people: text, files: flag, 'dry-run': flag, report: text, workspace: text, 'token-env': text, 'public-teams': text, 'private-teams': text }, 2);
      const { importFrom } = await import('./import/index.ts');
      await importFrom({ from: positionals[0], file: positionals[1], dir: o.dir, envFile: o['env-file'], space: o.space, as: o.as, people: o.people ?? 'create', files: o.files ?? true, dryRun: !!o['dry-run'], report: o.report, workspace: o.workspace, tokenEnv: o['token-env'], publicTeams: o['public-teams'], privateTeams: o['private-teams'] }, w);
      return 0;
    }
    case 'demo': {
      const { values: o, positionals } = args(rest, where, 1);
      if (positionals[0] !== 'reset') throw new Fail('what about the demo? kolesctl demo reset', 2);
      if (o.dir) {
        // as doctor: the database of a Compose project is reached from its own network
        if (o['env-file']) throw new Fail('--dir and --env-file do not go together: the folder has its own .env', 2);
        const dir = path.resolve(o.dir);
        await w.run({ ...compose(dir, 'exec', '-T', await appService(dir, w.run), 'kolesctl', 'demo', 'reset'), show: true });
        return 0;
      }
      const { resetDemo } = await import('./demo.ts');
      await resetDemo(o['env-file'] ? { ...w.env, ...readEnv(o['env-file']) } : w.env, w.say);
      return 0;
    }
    default:
      throw new Fail(`unknown command ${JSON.stringify(command)}. See kolesctl --help`, 2);
  }
}

// not import.meta.main: Node 22 does not have it
if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  process.exitCode = await main(process.argv.slice(2), { env: process.env, run, net: NET, say: (l) => console.log(l) }).catch((e: unknown) => {
    if (!(e instanceof Fail)) throw e;
    console.error(`kolesctl: ${e.message}`);
    return e.code;
  });
}
