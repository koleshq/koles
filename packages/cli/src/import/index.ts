/** `kolesctl import`: opens the server's database and files, picks the space and the person, runs one importer, writes the report. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { as, blobStoreFromEnv, CORE_ROLE, Db, dbConfigFromEnv, fileLimitsFromEnv, Kernel, KolesError, type GetNet } from '@koles/core';
import messenger from '@koles/mod-messenger/server';
import tasks from '@koles/mod-tasks/server';
import { readEnv, type Env } from '../env.ts';
import { appService, compose, herePlace } from '../place.ts';
import { Fail, type Run } from '../run.ts';
import { fromApi, fromCsv, together, type Fetch } from './linear-data.ts';
import { LinearImport } from './linear.ts';
import { Report } from './report.ts';
import { SlackImport } from './slack.ts';
import { Space, type Member } from './space.ts';
import { Zip } from './zip.ts';

export interface ImportOptions {
  from: string | undefined;
  file: string | undefined;
  dir?: string;
  envFile?: string;
  space?: string;
  /** The owner or admin it runs as; default — an owner. */
  as?: string;
  people: string;
  files: boolean;
  dryRun: boolean;
  report?: string;
  /** Tells two Linear workspaces apart. */
  workspace?: string;
  tokenEnv?: string;
  /** Keys of the teams only the CSV has that everyone may read, with commas. */
  publicTeams?: string;
  /** Keys of the private teams whose projects here are to be read by the people of the team and by nobody else, with commas. */
  privateTeams?: string;
}
export interface ImportWorld {
  env: Env;
  run: Run;
  say: (line: string) => void;
  /** The tests stand in for Slack and Linear. */
  web?: { get?: GetNet; fetch?: Fetch; wait?: (ms: number) => Promise<void> };
}

const typo = (m: string) => new Fail(m, 2);
const keys = (list = '') => new Set(list.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean));

function check(o: ImportOptions, env: Env): { token: string | null } {
  if (o.from !== 'slack' && o.from !== 'linear') throw typo('import from what? kolesctl import slack <export.zip>, or kolesctl import linear [export.csv] [--token-env NAME]');
  if (!['create', 'match'].includes(o.people)) throw typo('--people is create (an account for everyone who has none) or match (only those who are in the space)');
  if (o.workspace && !/^[\w-]{1,60}$/.test(o.workspace)) throw typo('--workspace is a short name: letters, digits, - and _');
  if (o.from === 'slack') {
    if (!o.file) throw typo('which file? kolesctl import slack <export.zip>');
    if (o.tokenEnv || o.workspace) throw typo('--token-env and --workspace are for linear');
    if (o.publicTeams || o.privateTeams) throw typo('--public-teams and --private-teams are for linear');
    return { token: null };
  }
  if (o.publicTeams && !(o.file && o.tokenEnv)) throw typo('--public-teams is for an import from both the CSV and the API: it names the teams the key does not see');
  if (o.privateTeams && !o.tokenEnv) throw typo('--private-teams needs --token-env: only the API says who is in a team');
  if (!o.tokenEnv) {
    if (!o.file) throw typo('give the CSV of Linear, or --token-env with the name of the variable that holds an API key, or both');
    return { token: null };
  }
  // the flag takes a name; whoever puts the key itself here must not see it repeated on the screen
  if (!/^[A-Za-z_]\w*$/.test(o.tokenEnv) || /^lin_/i.test(o.tokenEnv)) throw typo('--token-env takes the name of a variable, such as LINEAR_API_KEY, not the key itself');
  const token = env[o.tokenEnv]?.trim();
  if (!token) throw typo(`the variable ${o.tokenEnv} is empty or not exported`);
  if (/\s/.test(token)) throw typo(`the variable ${o.tokenEnv} does not hold an API key`);
  return { token };
}

export async function importFrom(o: ImportOptions, w: ImportWorld): Promise<Report | null> {
  const { token } = check(o, w.env);
  if (o.file && !fs.existsSync(o.file)) throw typo(`${o.file} does not exist`);
  if (o.dir) {
    if (o.envFile) throw typo('--dir and --env-file do not go together: the folder has its own .env');
    await inContainer(path.resolve(o.dir), o, w);
    return null;
  }
  const env = o.envFile ? { ...w.env, ...readEnv(o.envFile) } : w.env;
  herePlace(env); // says what to set when no database is named

  const db = new Db(dbConfigFromEnv(undefined, env).appUrl);
  try {
    const k = new Kernel({ db, modules: [tasks, messenger], blobs: blobStoreFromEnv(path.resolve('.local/files'), env), files: fileLimitsFromEnv(env) });
    const at = await place(k, o);
    const zip = o.from === 'slack' ? new Zip(o.file!) : null;
    try {
      const look = zip && SlackImport.look(zip);
      const source = look ? `slack:${look.team}` : `linear:${o.workspace ?? 'workspace'}`;
      const report = new Report(source, o.dryRun);
      const space = new Space({ k, tenantId: at.tenantId, actorId: at.actor.id, source, report, makeAccounts: o.people === 'create' });
      w.say(`${o.dryRun ? 'Counting' : 'Importing'} into ${at.name} as ${at.actor.name || at.actor.email}${o.dryRun ? ': nothing is written' : ''}`);
      await space.load();
      let stopped: unknown;
      try {
        if (zip) await new SlackImport(zip, look!.root, space, { files: o.files, net: w.web?.get, say: w.say }).run();
        else {
          const csv = o.file ? fromCsv(fs.readFileSync(o.file, 'utf8'), report) : null;
          const api = token ? await fromApi(token, report, { fetch: w.web?.fetch, wait: w.web?.wait, say: w.say }) : null;
          // a CSV does not say it: whoever runs the import has to know before anything is written, so a dry run says it too
          if (csv && !api) {
            const open = `A CSV does not say whether a team is private. Everyone in the space will read: ${csv.teams.map((t) => `${t.name} (${t.key})`).join(', ')}. If one of them is private, import with --token-env`;
            report.note(open);
            w.say(open);
          }
          const isPublic = keys(o.publicTeams);
          const privateTeams = keys(o.privateTeams);
          for (const t of privateTeams) if (!api?.teams.some((x) => x.key === t && x.isPrivate)) throw typo(`--private-teams: ${t} is not a private team the key sees`);
          await new LinearImport(api && csv ? together(api, csv, isPublic) : (api ?? csv)!, space, { files: o.files, token, privateTeams, net: w.web?.get, say: w.say }).run();
        }
      } catch (e) {
        stopped = e;
      }
      if (o.dryRun && o.files && report.counts.files?.imported) report.note('Files were counted and not fetched: some may turn out to be gone.');
      if (stopped) report.note('The import stopped before its end: this report covers a part. Run the same command again, it goes on from here.');
      const file = write(report, o);
      w.say(`\n${report.text()}\n\nThe full report, with every item: ${file}`);
      if (stopped) throw stopped instanceof KolesError ? new Fail(`stopped: ${stopped.message}. Run the same command again: what is imported stays, the rest is added`) : stopped;
      return report;
    } finally {
      zip?.close();
    }
  } finally {
    await db.close();
  }
}

/** The space and the person: named, or the only ones there can be. */
async function place(k: Kernel, o: ImportOptions): Promise<{ tenantId: string; name: string; actor: Member }> {
  const spaces = await k.db
    .systemTx(async (tx) => {
      if (!(await tx.query(`select to_regclass('core.import_map') as t`)).rows[0].t) return null;
      return (await tx.query(`select id, slug, name from core.tenant where kind = 'team' order by slug`)).rows as Array<{ id: string; slug: string; name: string }>;
    })
    .catch((e: Error) => {
      throw new Fail(`the database does not answer: ${e.message}`);
    });
  if (!spaces) throw new Fail('the database is of an older Koles: start the server of this version once, then import');
  const named = spaces.map((s) => s.slug).join(', ');
  const t = o.space ? spaces.find((s) => s.slug === o.space) : spaces.length === 1 ? spaces[0] : undefined;
  if (!t) throw typo(o.space ? `there is no team space ${JSON.stringify(o.space)}${named ? ` (there are: ${named})` : ''}` : spaces.length ? `which space? --space with one of: ${named}` : 'there is no team space yet: create one in Koles first');
  const need = o.from === 'slack' ? 'messenger' : 'tasks';
  const { on, managers } = await k.db.tx(t.id, '00000000-0000-0000-0000-000000000000', async (tx) => {
    const enabled = await k.enabledModules(tx);
    await as(tx, CORE_ROLE);
    return {
      on: enabled.has(need),
      managers: (await tx.query(`select a.id, a.email, a.name, m.role from core.membership m join core.account a on a.id = m.account_id where m.role in ('owner', 'admin') order by m.role desc, a.created_at, a.id`)).rows as Member[],
    };
  });
  if (!on) throw new Fail(`${need === 'messenger' ? 'Messages are' : 'Tasks are'} switched off in ${t.name}: an owner turns the module on in the profile menu`);
  const actor = o.as ? managers.find((m) => m.email.toLowerCase() === o.as!.trim().toLowerCase()) : managers[0];
  if (!actor) throw typo(o.as ? 'the person of --as is not an owner or admin of this space' : 'the space has no owner');
  return { tenantId: t.id, name: t.name, actor };
}

const reportName = (o: ImportOptions) => `koles-import-${o.from}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${o.dryRun ? '-dry-run' : ''}.json`;

/** Addresses of people may be in it: for the owner of the file only. */
function write(report: Report, o: ImportOptions): string {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (o.report) {
    fs.writeFileSync(o.report, text, { mode: 0o600 });
    return path.resolve(o.report);
  }
  const name = reportName(o);
  for (const dir of ['.', os.tmpdir()]) {
    try {
      fs.writeFileSync(path.join(dir, name), text, { mode: 0o600, flag: 'wx' });
      return path.resolve(dir, name);
    } catch (e) {
      if (dir !== '.') throw e;
    }
  }
  return name;
}

/** With `--dir` the database and the files belong to the containers: the same command runs in there, on a copy of the file. */
async function inContainer(dir: string, o: ImportOptions, w: ImportWorld) {
  if (!fs.existsSync(dir)) throw typo(`${dir} does not exist`);
  const app = await appService(dir, w.run);
  const box = `/tmp/koles-import-${randomBytes(6).toString('hex')}`;
  // as the user of the server, who has to read what is put there
  const sh = (line: string) => compose(dir, 'exec', '-T', app, 'koles-entrypoint', 'sh', '-c', line);
  const local = path.resolve(o.report ?? reportName(o));
  const flags = [
    ...(o.space ? ['--space', o.space] : []),
    ...(o.as ? ['--as', o.as] : []),
    ...(o.tokenEnv ? ['--token-env', o.tokenEnv] : []),
    ...(o.workspace ? ['--workspace', o.workspace] : []),
    ...(o.publicTeams ? ['--public-teams', o.publicTeams] : []),
    ...(o.privateTeams ? ['--private-teams', o.privateTeams] : []),
    ...(o.files ? [] : ['--no-files']),
    ...(o.dryRun ? ['--dry-run'] : []),
  ];
  await w.run(sh(`umask 077 && mkdir ${box}`));
  let failed: unknown;
  try {
    if (o.file) await w.run({ ...sh(`umask 077 && cat > ${box}/export`), stdin: path.resolve(o.file) });
    // -e with a name alone: the value goes through the environment and is on no command line
    await w.run({ ...compose(dir, 'exec', '-T', ...(o.tokenEnv ? ['-e', o.tokenEnv] : []), app, 'kolesctl', 'import', o.from!, ...(o.file ? [`${box}/export`] : []), ...flags, '--people', o.people, '--report', `${box}/report.json`), show: true });
  } catch (e) {
    failed = e;
  }
  try {
    await w.run({ ...sh(`cat ${box}/report.json`), stdout: local });
    w.say(`The report is copied to ${local}`);
  } catch {
    fs.rmSync(local, { force: true }); // it stopped before there was a report
  }
  await w.run(sh(`rm -rf ${box}`)).catch(() => {});
  if (failed) throw failed;
}
