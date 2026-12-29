/**
 *   backup    a folder `koles-<time>/`: the database (`pg_dump`), the roles its grants name, the uploaded files, and
 *             `manifest.json` with the size and SHA-256 of each. The server may be running: the dump is one snapshot. The
 *             database goes first — a file it names is erased 30 days after its deletion at the earliest, so the archive
 *             made next has all of them.
 *   restore   checks every sum before anything is touched; loads the dump into a NEW database and unpacks the files beside
 *             the old ones; only then swaps both. What was there stays under another name, for the person to delete.
 *
 * `.env` is not copied: a backup is often kept where the secrets must not be. It is said at the end.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Fail, typed, type Cmd, type Run } from './run.ts';
import type { Place } from './place.ts';

const FORMAT = 1;
const PG_MAJOR = 17;
const DUMP = 'database.dump';
const ROLES = 'roles.sql';
const FILES = 'files.tar.gz';

export interface Manifest {
  format: number;
  createdAt: string;
  version: string | null;
  database: string;
  /** Absent with a reason: the files are in a bucket, or were left out on purpose. */
  withoutFiles?: string;
  parts: Record<string, { bytes: number; sha256: string }>;
}

export interface Io {
  run: Run;
  say: (line: string) => void;
  now?: Date;
}

async function sumOf(file: string) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return { bytes: fs.statSync(file).size, sha256: hash.digest('hex') };
}

const size = (n: number) => (n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
const stamp = (d: Date) => d.toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '').replace('T', '-');

/**
 * The roles of Koles as statements that may be run on a server that has them already. Without passwords: the server sets
 * those of its logins at every start.
 */
export function portableRoles(sql: string): string {
  const role = String.raw`"?((?:koles_|mod_)[a-z0-9_]+)"?`;
  const out: string[] = [];
  for (const line of sql.split('\n')) {
    const made = new RegExp(`^CREATE ROLE ${role};$`).exec(line);
    if (made) out.push(`do $$ begin if not exists (select from pg_roles where rolname = '${made[1]}') then create role "${made[1]}"; end if; end $$;`);
    else if (new RegExp(`^ALTER ROLE ${role} WITH `).test(line)) out.push(line);
    else if (new RegExp(`^GRANT ${role} TO ${role}[ ;]`).test(line)) out.push(line.replace(/ GRANTED BY .*;$/, ';'));
  }
  return `${out.join('\n')}\n`;
}

/** Stops where the uploaded files are in no volume. */
const mustBeKept = (place: Place, otherwise: string) =>
  place.filesKept ? `${place.filesKept} || { echo "the folder of uploaded files $FILES (KOLES_FILES_DIR) is in no volume: what is in it is lost with the container of Koles. Copy the files out with docker compose cp before the container is replaced, and keep them in a folder under /data${otherwise}" >&2; exit 3; }; ` : '';

/** An older `pg_dump` refuses a newer server, and an older `pg_restore` a newer dump — after the work has begun. */
async function checkTools(place: Place, io: Io, program: 'pg_dump' | 'pg_restore') {
  const said = await io.run(place.pg(program, ['--version']));
  const major = Number(/(\d+)(?:\.\d+)?/.exec(said)?.[1]);
  if (!(major >= PG_MAJOR)) throw new Fail(`${program} is version ${major || '?'}, Koles runs on Postgres ${PG_MAJOR}: install postgresql-client-${PG_MAJOR}, or set PG_BIN to its folder`);
}

export async function backup(place: Place, opts: { to: string; files: boolean; dryRun: boolean; forUpgrade?: boolean }, io: Io): Promise<string | null> {
  const at = io.now ?? new Date();
  const target = path.join(path.resolve(opts.to), `koles-${stamp(at)}`);
  const work = `${target}.partial`;
  const withoutFiles = place.filesInBucket ? 'KOLES_BLOB=s3: the files are in the bucket' : opts.files ? null : 'left out with --no-files';
  if (!withoutFiles && place.filesUnknown) throw new Fail(`${place.filesUnknown}, or leave the files out with --no-files`, 2);
  const dump = place.pg('pg_dump', ['--format=custom', `--dbname=${place.database}`], { stdout: path.join(work, DUMP) });
  const roles = place.pg('pg_dumpall', ['--roles-only', '--no-role-passwords']);
  // `upgrade` has no --no-files, and with its --no-backup files in no volume would go with the old container
  const [orSkip, otherwise] = opts.forUpgrade ? ['', ', then run the upgrade again'] : [', or use --no-files', '; or use --no-files'];
  // GNU tar ends with 1 when an upload came or went meanwhile: the archive is whole, that file is not in the dump either
  const files = place.files(`[ -d "$FILES" ] || { echo "there is no folder of uploaded files $FILES: check KOLES_FILES_DIR${orSkip}" >&2; exit 3; }; ` + mustBeKept(place, otherwise) + '{ tar -C "$FILES" -czf - . || { [ $? = 1 ] && tar --version | grep -q GNU; }; }', { stdout: path.join(work, FILES) });

  if (opts.dryRun) {
    io.say(`Would back up ${place.title} to ${target}:`);
    for (const c of [dump, roles, ...(withoutFiles ? [] : [files])]) io.say(`  ${typed(c)}`);
    if (withoutFiles) io.say(`  no files: ${withoutFiles}`);
    io.say('Nothing was written.');
    return null;
  }
  if (fs.existsSync(target)) throw new Fail(`${target} exists already`);
  await checkTools(place, io, 'pg_dump');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    io.say(`Backing up ${place.title}…`);
    await io.run(dump);
    fs.writeFileSync(path.join(work, ROLES), portableRoles(await io.run(roles)), { mode: 0o600 });
    if (!withoutFiles) await io.run(files);
    const parts: Manifest['parts'] = {};
    for (const name of [DUMP, ROLES, ...(withoutFiles ? [] : [FILES])]) {
      parts[name] = await sumOf(path.join(work, name));
      io.say(`  ${name}  ${size(parts[name].bytes)}`);
    }
    const manifest: Manifest = { format: FORMAT, createdAt: at.toISOString(), version: place.version, database: place.database, ...(withoutFiles && { withoutFiles }), parts };
    fs.writeFileSync(path.join(work, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(work, target);
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true }); // made above, by this run
    throw e;
  }
  if (withoutFiles) io.say(`  no files: ${withoutFiles}`);
  io.say(`Done: ${target}`);
  io.say('Keep a copy on another machine, and keep .env separately: it holds the secrets and is not in the backup.');
  return target;
}

/** Reads the manifest and compares every part with it; the first difference stops everything. */
export async function verifyBackup(from: string): Promise<Manifest> {
  const file = path.join(from, 'manifest.json');
  if (!fs.existsSync(file)) throw new Fail(`${from} is not a backup of kolesctl: it has no manifest.json${from.endsWith('.partial') ? ' (it was interrupted)' : ''}`);
  let m: Manifest;
  try {
    m = JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
  } catch {
    throw new Fail(`${file} is damaged`);
  }
  if (m.format !== FORMAT) throw new Fail(`this backup has format ${m.format}, this kolesctl reads ${FORMAT}: use the kolesctl it was made with, or a newer one`);
  const names = Object.keys(m.parts ?? {});
  const known = [DUMP, ROLES, FILES];
  if (!names.includes(DUMP) || !names.includes(ROLES) || !(names.includes(FILES) || m.withoutFiles) || names.some((n) => !known.includes(n))) throw new Fail(`${file} does not name the parts of a backup`);
  for (const name of names) {
    const part = path.join(from, name);
    if (!fs.existsSync(part)) throw new Fail(`the backup is not whole: ${name} is missing`);
    const sum = await sumOf(part);
    if (sum.sha256 !== m.parts[name]!.sha256) throw new Fail(`${name} is damaged: its checksum differs from the one in manifest.json. Nothing was changed`);
  }
  return m;
}

const sqlIdent = (s: string) => `"${s.replaceAll('"', '""')}"`;
const sqlText = (s: string) => `'${s.replaceAll("'", "''")}'`;

export async function restore(place: Place, opts: { from: string; yes: boolean; dryRun: boolean }, io: Io): Promise<void> {
  const from = path.resolve(opts.from);
  const m = await verifyBackup(from);
  const at = stamp(io.now ?? new Date());
  const [db, fresh, old] = [place.database, `${place.database}_restore_${at}`, `${place.database}_before_${at}`];
  const hasFiles = FILES in m.parts;
  if (hasFiles && place.filesInBucket) throw new Fail('the backup holds files, but this server keeps them in a bucket (KOLES_BLOB=s3)');
  if (hasFiles && place.filesUnknown) throw new Fail(`the backup holds uploaded files: ${place.filesUnknown}`, 2);
  const psql = (sql: string[], io2?: Pick<Cmd, 'stdin'>) => place.pg('psql', ['--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', '--dbname=postgres', ...sql.flatMap((s) => ['--command', s])], io2);

  // The old files are moved aside and the new ones into their place: a folder that is a mount of its own cannot be moved, and
  // what is unpacked beside it would be outside the volume. Asked before anything is loaded.
  const canMove = place.files(mustBeKept(place, '') + 'if grep -qsF " $FILES " /proc/self/mountinfo; then echo "$FILES is a volume of its own and cannot be replaced as a whole: mount the folder above it, or unpack files.tar.gz into it by hand" >&2; exit 3; fi');
  const prepare: Cmd[] = [
    ...(hasFiles ? [canMove] : []),
    { ...place.pg('psql', ['--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1', '--dbname=postgres', '--file=-']), stdin: path.join(from, ROLES) },
    psql([`create database ${sqlIdent(fresh)}`]),
    place.pg('pg_restore', ['--exit-on-error', `--dbname=${fresh}`], { stdin: path.join(from, DUMP) }),
    ...(hasFiles ? [place.files(`mkdir -p "$FILES.restore-${at}" && tar -C "$FILES.restore-${at}" -xzf -`, { stdin: path.join(from, FILES) })] : []),
  ];
  // one session: a client that comes back between the statements would hold the old name
  const swapDb = psql([
    `do $$ begin perform pg_terminate_backend(pid) from pg_stat_activity where datname = ${sqlText(db)} and pid <> pg_backend_pid(); if exists (select from pg_database where datname = ${sqlText(db)}) then execute ${sqlText(`alter database ${sqlIdent(db)} rename to ${sqlIdent(old)}`)}; end if; execute ${sqlText(`alter database ${sqlIdent(fresh)} rename to ${sqlIdent(db)}`)}; end $$`,
  ]);
  const swapFiles = hasFiles ? place.files(`{ [ ! -e "$FILES" ] || mv "$FILES" "$FILES.before-${at}"; } && mv "$FILES.restore-${at}" "$FILES"`) : null;
  const steps = [...prepare, ...(place.stop ? [place.stop] : []), swapDb, ...(swapFiles ? [swapFiles] : []), ...(place.start ? [place.start] : [])];

  io.say(`Backup of ${m.createdAt}${m.version ? `, Koles ${m.version}` : ''}: checksums match.`);
  if (m.withoutFiles) io.say(`It has no files (${m.withoutFiles}): only the database is restored.`);
  if (opts.dryRun) {
    io.say(`Would restore it over ${place.title}:`);
    for (const c of steps) io.say(`  ${typed(c)}`);
    io.say('Nothing was changed.');
    return;
  }
  if (!opts.yes) throw new Fail(`this replaces the data of ${place.title} with the backup. Look at the steps with --dry-run, then repeat with --yes`, 2);
  if (!place.stop) io.say('Koles must not be running now: the restore disconnects it from the database.');
  await checkTools(place, io, 'pg_restore');
  const undo = async () => {
    await io.run(psql([`drop database if exists ${sqlIdent(fresh)}`])).catch(() => {});
    if (hasFiles) await io.run(place.files(`rm -rf "$FILES.restore-${at}"`)).catch(() => {});
  };
  try {
    io.say('Loading the backup beside the current data…');
    for (const c of prepare) await io.run(c);
  } catch (e) {
    // the current data has not been touched: take away what this run made
    await undo();
    throw new Fail(`${(e as Error).message}\nThe current data was not changed.`);
  }
  io.say('Switching over…');
  let switched = false;
  // said together with what happened to the data, never instead of it
  let notStarted = '';
  const startAgain = async () => {
    if (place.start) await io.run(place.start).catch((e: Error) => void (notStarted = `Koles did not start again: ${e.message}`));
  };
  const failed = async (e: unknown, what: string) => {
    await startAgain();
    return new Fail([(e as Error).message, what, notStarted].filter(Boolean).join('\n'));
  };
  try {
    if (place.stop) await io.run(place.stop);
    await io.run(swapDb);
    switched = true;
    if (swapFiles) await io.run(swapFiles);
  } catch (e) {
    if (switched) throw await failed(e, `The database is restored, the files are not: the unpacked copy is beside the folder of the files under .restore-${at}. The database from before is kept as ${old}.`);
    // one statement renames both or none: the old data is in its place, and what this run loaded goes
    await undo();
    throw await failed(e, 'The switch did not happen: the current data was not changed.');
  }
  await startAgain();
  io.say(`Restored.${place.start ? '' : ' Start Koles now.'}`);
  io.say(`What was there before is kept: the database ${old}${hasFiles ? ` and the files under .before-${at}` : ''}. Delete it when you are sure.`);
  if (notStarted) throw new Fail(`The data is restored. ${notStarted}`);
}
