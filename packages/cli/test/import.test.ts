/**
 * kolesctl import (ADR 0027), on a real database: what a synthetic Slack workspace and a Linear one become, that the numbers
 * before and after meet, that every loss is listed, and that a second run adds nothing twice.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, createHttp, DEV, DevMailer, entityById, FsBlobStore, search, type GetNet } from '@koles/core';
import { withLinks } from '../../modules/tasks/src/commands/import.ts';
import { boot, profileModules } from '../../core/kernel/test/harness.ts';
import { parseCsv } from '../src/import/csv.ts';
import { importFrom, type ImportOptions, type ImportWorld } from '../src/import/index.ts';
import type { Report } from '../src/import/report.ts';
import { pieces } from '../src/import/space.ts';
import { slackTime } from '../src/import/slack.ts';
import { Zip } from '../src/import/zip.ts';
import { main } from '../src/main.ts';
import { Fail, typed, type Cmd } from '../src/run.ts';
import { linearApi, linearCsv, LINEAR_ROWS, PNG, slackFiles, ts, zipOf } from './fixtures.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-import-'));
const TOKEN = 'lin_api_very_secret';
let sys: Awaited<ReturnType<typeof boot>>;
let env: Record<string, string>;
let n = 0;
const said: string[] = [];

beforeAll(async () => {
  sys = await boot('koles_test_import', await profileModules(), { blobs: new FsBlobStore(path.join(root, 'files')) });
  env = { ...(process.env as Record<string, string>), KOLES_DB_ADMIN_URL: sys.cfg.adminUrl, KOLES_DB_APP_URL: sys.cfg.appUrl, KOLES_FILES_DIR: path.join(root, 'files'), LINEAR_KEY: TOKEN };
});
afterAll(async () => {
  await sys.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Slack's and Linear's file servers: `answers` by the name of the file. */
const web = (answers: Record<string, () => { status: number; body?: Buffer; type?: string }>) => {
  const asked: Array<{ url: string; headers: Record<string, string> }> = [];
  const get: GetNet = {
    lookup: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
    get: (url, _a, headers) => {
      asked.push({ url: url.href, headers });
      const a = answers[url.pathname.split('/').at(-1)!]?.() ?? { status: 404 };
      return Promise.resolve(Object.assign(Readable.from([a.body ?? Buffer.alloc(0)]), { statusCode: a.status, headers: { 'content-type': a.type ?? 'image/png' } }) as unknown as IncomingMessage);
    },
  };
  return { get, asked };
};

/** What a second run finds: ENG-1 went to the private team, or ENG itself became one, under another key; both with something new. */
const since = (how: 'moved' | 'renamed') => {
  const api = linearApi(TOKEN);
  const issues = api.data.issues as Array<Record<string, any>>;
  if (how === 'moved') Object.assign(issues[0]!, { identifier: 'SEC-9', previousIdentifiers: ['ENG-1'], team: { id: 't2' } });
  else {
    Object.assign(api.data.teams![0] as object, { key: 'CORE', visibility: 'private' });
    for (const i of issues) if (i.identifier.startsWith('ENG-')) Object.assign(i, { previousIdentifiers: [i.identifier, ...i.previousIdentifiers], identifier: i.identifier.replace('ENG', 'CORE') });
  }
  issues.push({ ...issues[0]!, id: 'i8', identifier: how === 'moved' ? 'SEC-10' : 'CORE-8', previousIdentifiers: [], title: 'A hidden subtask', description: null, parent: { identifier: issues[0]!.identifier } });
  api.data.comments!.push({ ...(api.data.comments![1] as object), id: 'c8', body: 'a word for the team ![s](https://uploads.linear.app/w/f8/shot.png)', reactions: [] });
  api.data.issueRelations!.push({ id: 'r8', type: 'related', issue: { id: 'i1' }, relatedIssue: { id: 'i8' } });
  return { ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch };
};
const put = (name: string, data: string | Buffer) => {
  const f = path.join(root, `${n++}-${name}`);
  fs.writeFileSync(f, data);
  return f;
};
const go = async (o: Partial<ImportOptions>, w: ImportWorld['web'] = web({})) => {
  const report = path.join(root, `report-${n++}.json`);
  const r = await importFrom({ from: 'slack', file: undefined, space: 'acme', people: 'create', files: true, dryRun: false, report, ...o }, { env, run: () => Promise.reject(new Error('no programs')), say: (l) => said.push(l), web: { wait: () => Promise.resolve(), ...w } });
  return { r: r!, text: fs.readFileSync(report, 'utf8') };
};
const sql = async <T = Record<string, any>>(q: string, params: unknown[] = []) => (await sys.admin.query(q, params)).rows as T[];
const count = async (what: string) => Number((await sql(`select count(*) as n from ${what}`))[0]!.n);
/** Everything there is, to compare before and after. */
const TABLES = ['core.account', 'core.membership', 'core.message', 'core.message_reaction', 'core.file', 'core.entity', 'core.relation', 'core.import_map', 'core.inbox_item', 'core.outbox', 'mod_messenger.channel', 'mod_tasks.task', 'mod_tasks.project', 'mod_tasks.label', 'mod_tasks.task_label', 'mod_tasks.dependency', 'mod_tasks.activity'];
const world = async () => Object.fromEntries((await sql<{ t: string; n: number }>(TABLES.map((t) => `select '${t}' as t, count(*)::int as n from ${t}`).join(' union all '))).map((r) => [r.t, r.n]));
/** found = imported + already + lost, for each kind; and each lost one is on the list. */
const whole = (r: Report) => {
  for (const [kind, c] of Object.entries(r.counts)) {
    expect(c.imported + c.already + c.lost, kind).toBe(c.found);
    expect(r.losses.filter((l) => l.kind === kind).length, kind).toBe(c.lost);
  }
  for (const l of r.losses) expect(l.id && l.reason, JSON.stringify(l)).toBeTruthy();
  const key = r.losses.map((l) => `${l.kind} ${l.id}`);
  expect(new Set(key).size).toBe(key.length);
};
const turned = (c: Report['counts']) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { ...v, imported: 0, already: v.imported + v.already }]));

const all = async (body: AsyncIterable<Uint8Array>) => {
  const parts: Uint8Array[] = [];
  for await (const p of body) parts.push(p);
  return Buffer.concat(parts);
};
/** A task by its key. */
const key = async (k: string) => (await sql(`select data from core.entity where type = 'tasks.task' and data->>'key' = $1`, [k]))[0]?.data as Record<string, any> | undefined;
const code = (argv: string[], run: ImportWorld['run'] = () => Promise.reject(new Error('no programs'))) =>
  main(argv, { env, run, net: { healthy: () => Promise.resolve(true) }, say: (l: string) => void said.push(l) }).catch((e: unknown) => (e instanceof Fail ? `${e.code}: ${e.message}` : Promise.reject(e as Error)));

describe('reading', () => {
  it('a zip: stored and deflated entries; damage, a lie about the size and a password are refused', async () => {
    const z = new Zip(put('a.zip', zipOf({ 'a.json': [1], 'd/b.bin': PNG }, { stored: ['d/b.bin'] })));
    expect(z.json('a.json')).toEqual([1]);
    expect(await all(z.stream('d/b.bin'))).toEqual(PNG);
    z.close();
    const big = new Zip(put('zip64.zip', zipOf({ 'a.json': [1], 'd/b.bin': PNG }, { zip64: true })));
    expect([big.entries().map((e) => e.name), big.json('a.json'), await all(big.stream('d/b.bin'))]).toEqual([['a.json', 'd/b.bin'], [1], PNG]);
    big.close();
    const bomb = new Zip(put('bomb.zip', zipOf({ 'a.json': 'x'.repeat(5_000_000) }, { lie: () => 100 })));
    expect(() => bomb.text('a.json')).toThrow('damaged');
    await expect(all(bomb.stream('a.json'))).rejects.toThrow('larger than the zip says');
    bomb.close();
    const good = zipOf({ 'a.json': '{"a":1}' }, { stored: ['a.json'] });
    const bad = Buffer.from(good);
    bad[good.indexOf('{"a"')] = 0x20;
    const b = new Zip(put('bad.zip', bad));
    expect(() => b.text('a.json')).toThrow('checksum');
    b.close();
    for (const f of [put('short.zip', good.subarray(0, 40)), put('not.zip', 'hello')]) expect(() => new Zip(f)).toThrow(Fail);
  });

  it('CSV with quotes, commas and line breaks; Slack’s time; a long text in pieces', () => {
    expect(parseCsv('\uFEFFa,b\r\n"1, ""x""\n2",\r\n,3\n')).toEqual([{ a: '1, "x"\n2', b: '' }, { a: '', b: '3' }]);
    expect(() => parseCsv('a\n"b')).toThrow('never closed');
    expect([slackTime('1700000000.000200'), slackTime('now')]).toEqual(['2023-11-14T22:13:20.000200Z', null]);
    const long = `${'a'.repeat(9000)}\n${'б😀'.repeat(5000)}`;
    expect(pieces(long).every((p) => p.length <= 10_000)).toBe(true);
    expect(pieces(long).join('')).toBe(long.replace('\n', ''));
  });
});

/** A channel of Acme by its name. */
const channelOf = async (name: string) => (await sql(`select id, data from core.entity where type = 'messenger.channel' and tenant_id = $1 and data->>'name' = $2`, [DEV.acme, name]))[0];
const bodiesOf = async (discussionId: string) => (await sql(`select body from core.message where discussion_id = $1`, [discussionId])).map((m) => m.body);
/** #launch, archived in Slack or not, and #plans. */
const archFiles = (archived: boolean, more: object[] = []): ReturnType<typeof slackFiles> => ({
  'users.json': [{ id: 'U2', team_id: 'T0ARCH', name: 'nina', profile: { real_name: 'Nina Park', email: 'nina@acme.test' } }],
  'channels.json': [{ id: 'C7', name: 'launch', creator: 'U2', members: ['U2'], is_archived: archived }, ...more],
  'launch/2023-11-14.json': [{ type: 'message', user: 'U2', text: 'the launch of 2019', ts: ts(1) }],
  'plans/2023-11-14.json': [{ type: 'message', user: 'U2', text: 'a plan', ts: ts(2) }],
});

/** #payroll of a workspace of its own, in the file and with the flags given; a message for each number. */
const payroll = (team: string, at: 'channels.json' | 'groups.json', members: string[], days: number[], more: object = {}) =>
  put(
    'payroll.zip',
    zipOf({
      'users.json': ['Nina Park', 'Omar Diaz'].map((name, i) => ({ id: `U${i + 2}`, team_id: team, name, profile: { real_name: name, email: `${name.split(' ')[0]!.toLowerCase()}@acme.test` } })),
      'channels.json': [],
      [at]: [{ id: 'C5', name: `payroll-${team.toLowerCase()}`, creator: 'U2', members, ...more }],
      [`payroll-${team.toLowerCase()}/2023-11-14.json`]: days.map((d) => ({ type: 'message', user: 'U2', text: `salary ${d}`, ts: ts(d), ...(d > 1 && { files: [{ id: `F${d}`, name: 'pay.png', mimetype: 'image/png', mode: 'hosted', url_private_download: 'https://files.slack.com/pay.png' }] }) })),
    }),
  );

describe('slack', () => {
  let zip: string;
  let dry: Report;
  let first: Report;
  beforeAll(() => void (zip = put('slack.zip', zipOf(slackFiles()))));

  it('a dry run counts everything and writes nothing', async () => {
    const before = await world();
    dry = (await go({ file: zip, dryRun: true })).r;
    expect(await world()).toEqual(before);
    whole(dry);
  });

  it('people, channels, threads, reactions, mentions, files and links come over; the numbers meet; a file Slack refuses is a loss', async () => {
    const before = await world();
    const { r, text } = await go({ file: zip }, web({ 'later.png': () => ({ status: 302 }) }));
    first = r;
    whole(r);
    const c = r.counts;
    expect(c).toEqual({
      people: { found: 8, imported: 4, already: 0, lost: 4 },
      channels: { found: 4, imported: 4, already: 0, lost: 0 },
      messages: { found: 23, imported: 19, already: 0, lost: 4 },
      reactions: { found: 7, imported: 4, already: 0, lost: 3 },
      mentions: { found: 4, imported: 2, already: 0, lost: 2 },
      links: { found: 5, imported: 5, already: 0, lost: 0 },
      files: { found: 3, imported: 1, already: 0, lost: 2 },
      'link previews': { found: 1, imported: 0, already: 0, lost: 1 },
      pins: { found: 1, imported: 0, already: 0, lost: 1 },
      'direct messages': { found: 3, imported: 2, already: 0, lost: 1 },
      other: { found: 1, imported: 0, already: 0, lost: 1 },
    });
    // the dry run said the same, but for the file it could not know about
    const { files: _a, ...said1 } = dry.counts;
    const { files: _b, ...did } = c;
    expect(did).toEqual(said1);

    // and the database has as many
    const after = await world();
    const grew = (t: string) => after[t]! - before[t]!;
    const extra = r.changed.filter((x) => x.reason.includes('in 2 parts')).length;
    expect(grew('core.message')).toBe(c.messages!.imported + extra);
    expect(grew('core.message_reaction')).toBe(c.reactions!.imported);
    expect(grew('core.file')).toBe(c.files!.imported);
    expect(grew('core.account')).toBe(c.people!.imported - 1); // Alex has an account
    expect(grew('core.inbox_item')).toBe(0); // and nobody is told
    expect(grew('core.outbox')).toBe(0); // no event, so no push and no webhook
    const bodies = await sql<{ body: string; mentions: string[] }>(`select body, mentions from core.message where source = 'import'`);
    expect(bodies.reduce((s, m) => s + (m.body.match(/https?:\/\//g)?.length ?? 0), 0)).toBe(c.links!.imported);
    expect(bodies.reduce((s, m) => s + m.mentions.length, 0)).toBe(c.mentions!.imported);
    // no words of a message, no key of a file in the report
    for (const secret of ['Welcome', 'xoxe', 'backend']) expect(text + said.join('\n')).not.toContain(secret);
  });

  it('what it looks like: names, threads, order, privacy, the archive', async () => {
    const of = (channel: string) =>
      sql(
        `select e.data, m.created_at, m.parent_id, p.body as parent from core.message m join core.entity e on e.id = m.id left join core.message p on p.id = m.parent_id join mod_messenger.channel c on c.discussion_id = m.discussion_id where c.name = $1 and m.source = 'import' order by m.created_at`,
        [channel],
      );
    const nina = (await sql(`select id, name from core.account where email = 'nina@acme.test'`))[0]!;
    const general = await of('general');
    expect(general.map((m) => m.data.body)).toEqual([
      expect.stringMatching(/^Welcome @Nina Park and @Lena Gone! See \[the handbook\]\(https:\/\/acme\.example\/handbook\) & #dev$/),
      'I leave a note here',
      '> [Build 7](https://ci.example/7)\n> passed',
      '**fixed** see https://git.example/pr/1',
    ]);
    expect(general[0]!.data).toMatchObject({ authorId: DEV.alex, mentions: [nina.id], source: 'import', reactions: { '👍': [nina.id, expect.any(String)] } });
    expect(general[1]!.data.authorName).toBe('Lena Gone');
    expect(general[2]!.data.authorName).toBe('Build Bot');
    expect(general[3]!.data.editedAt).toBeTruthy();
    expect(new Date(general[0]!.created_at).getTime()).toBe(1_700_000_060_000);

    const dev = await of('dev');
    const thread = dev.filter((m) => m.parent === 'Release plan').map((m) => m.data.body);
    expect(thread).toEqual(['I take the **backend**', 'and I the tests', 'shipped']);
    expect(dev.find((m) => m.data.body === 'still here')!.parent).toBe('_This message was deleted in Slack._');
    expect(dev.find((m) => m.data.body === 'an answer to something gone')!.parent).toBeNull();
    expect(dev.find((m) => m.data.body.startsWith('the design'))!.data.body).toBe('the design\n_File: gone.png (not imported)_\n[Plan](https://docs.example/plan)');
    expect(dev.find((m) => m.data.body === 'Release plan')!.data.replyCount).toBe(3);

    const ch = Object.fromEntries((await sql(`select data from core.entity where type = 'messenger.channel'`)).map((e) => [e.data.name ?? `dm${e.data.memberIds.length}`, e.data]));
    expect(ch.dev).toMatchObject({ topic: 'Code & [builds](https://ci.example)', isPrivate: false, mode: 'chat', createdBy: nina.id });
    expect(ch.old.archived).toBe(true);
    expect(ch.board.memberIds).toHaveLength(2);
    expect(ch.board.memberIds).not.toContain(DEV.alex);
    expect((await sql(`select count(*)::int as n from core.entity where tenant_id = $1 and type = 'messenger.channel' and data->>'name' = 'general'`, [DEV.acme]))[0]!.n).toBe(1);
    // a message of a private channel is seen through it: by its two people, not by the admin who ran the import
    const [secret] = await sql(`select id from core.message where body like 'only for%'`);
    expect(await entityById(sys.k, DEV.acme, nina.id, secret!.id)).not.toBeNull();
    expect(await entityById(sys.k, DEV.acme, DEV.alex, secret!.id)).toBeNull();
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'only for' })).map((h) => h.id)).not.toContain(secret!.id);
    expect((await sql(`select role from core.membership m join core.account a on a.id = m.account_id where a.email = 'gus@acme.test'`))[0]!.role).toBe('guest');
    const f = (await sql(`select name, size, storage_key from core.file`))[0]!;
    expect(f).toMatchObject({ name: 'design.png', size: String(PNG.length) });
    expect(fs.readFileSync(path.join(root, 'files', f.storage_key))).toEqual(PNG);
  });

  it('again: no duplicates, the same losses; the file that failed comes now', async () => {
    const before = await world();
    const net = web({ 'later.png': () => ({ status: 200, body: PNG }) });
    const { r } = await go({ file: zip }, net);
    whole(r);
    expect(net.asked.map((a) => new URL(a.url).hostname)).toEqual(['files.slack.com']);
    const after = await world();
    expect(after).toEqual({ ...before, 'core.file': before['core.file']! + 1, 'core.entity': before['core.entity']! + 1, 'core.import_map': before['core.import_map']! + 1 });
    const { files, ...rest } = r.counts;
    expect(files).toEqual({ found: 3, imported: 1, already: 1, lost: 1 });
    const { files: _f, ...was } = turned(first.counts);
    expect(rest).toEqual(was);
    expect(r.losses).toEqual(first.losses.filter((l) => !l.id.startsWith('F2@')));
  });

  it('a later export adds only what is new; what was deleted here stays deleted', async () => {
    const [gone] = await sql(`select id from core.message where body = 'I leave a note here'`);
    await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.message.delete', input: { id: gone!.id } });
    const files = slackFiles();
    files['general/2023-11-16.json'] = [{ type: 'message', user: 'U2', text: 'news', ts: ts(3000) }, { type: 'message', user: 'U3', text: 'to an old one', ts: ts(3001), thread_ts: ts(1) }];
    const before = await world();
    const { r } = await go({ file: put('later.zip', zipOf(files)) });
    expect(r.counts.messages).toMatchObject({ imported: 2, already: 19 });
    expect((await world())['core.message']).toBe(before['core.message']! + 2);
    expect((await sql(`select p.body from core.message m join core.message p on p.id = m.parent_id where m.body = 'to an old one'`))[0]!.body).toContain('Welcome');
    expect((await sql(`select deleted_at from core.message where id = $1`, [gone!.id]))[0]!.deleted_at).not.toBeNull();
  });

  it('cut in the middle, it goes on from there', async () => {
    const files: ReturnType<typeof slackFiles> = { ...slackFiles(), 'dev/2023-11-15.json': 'not json' };
    // another workspace, so nothing of it is here
    files['users.json'] = JSON.parse(JSON.stringify(files['users.json']).replaceAll('T0ACME', 'T0NEXT')) as object;
    const report = path.join(root, 'cut.json');
    await expect(go({ file: put('cut.zip', zipOf(files)), report })).rejects.toThrow('not JSON');
    expect(JSON.parse(fs.readFileSync(report, 'utf8')).notes.join()).toContain('stopped before its end');
    files['dev/2023-11-15.json'] = slackFiles()['dev/2023-11-15.json']!;
    const { r } = await go({ file: put('whole.zip', zipOf(files)) });
    whole(r);
    expect(r.counts.messages).toMatchObject({ found: 23, lost: 4 });
    expect(r.counts.messages!.already).toBeGreaterThan(0);
    expect(r.counts.messages!.imported).toBeGreaterThan(0);
    const [twice] = await sql(`select count(*)::int as n from core.message where body = 'Release plan'`);
    expect(twice!.n).toBe(2); // one from each workspace
    // #dev is of the first one; a private #board never joins another
    expect((await sql(`select data->>'name' as name from core.entity where type = 'messenger.channel' and data->>'name' like 'board%' order by 1`)).map((x) => x.name)).toEqual(['board', 'board-slack']);
  });

  it('private stays private: only the people who were in it, archived or not; the one who runs the import is not added', async () => {
    const files = slackFiles();
    files['users.json'] = JSON.parse(JSON.stringify(files['users.json']).replaceAll('T0ACME', 'T0PRIV')) as object;
    files['channels.json'] = [{ id: 'C1', name: 'general', creator: 'U1', members: ['U1'] }];
    files['groups.json'] = [
      { id: 'G7', name: 'vault', creator: 'U2', members: ['U2', 'U3'], is_archived: true },
      { id: 'G8', name: 'lobby', creator: 'U4', members: ['U4', 'U5'] },
    ];
    files['mpims.json'] = [];
    files['dms.json'] = [{ id: 'D7', members: ['U2', 'U3'] }];
    files['vault/2023-11-14.json'] = [{ type: 'message', user: 'U4', text: 'the code is 1234', ts: ts(1) }];
    files['lobby/2023-11-14.json'] = [{ type: 'message', user: 'U5', text: 'anybody?', ts: ts(1) }];
    files['D7/2023-11-14.json'] = [{ type: 'message', user: 'U2', text: 'between us', ts: ts(1) }];
    const file = put('private.zip', zipOf(files));
    const before = await world();
    const { r } = await go({ file });
    whole(r);
    const two = (await sql(`select id from core.account where email in ('nina@acme.test', 'omar@acme.test') order by id`)).map((x) => x.id as string);
    for (const text of ['the code is 1234', 'between us']) {
      const [m] = await sql(`select m.id, m.created_at, c.id as channel, c.archived_at, e.data, e.audience from core.message m join mod_messenger.channel c on c.discussion_id = m.discussion_id join core.entity e on e.id = c.id where m.body = $1`, [text]);
      expect((await sql(`select account_id from mod_messenger.channel_member where channel_id = $1 order by account_id`, [m!.channel])).map((x) => x.account_id), text).toEqual(two);
      expect([m!.data.memberIds, m!.audience], text).toEqual([two, two]);
      expect(await entityById(sys.k, DEV.acme, DEV.alex, m!.id)).toBeNull();
      expect(new Date(m!.created_at).getTime()).toBe(1_700_000_060_000);
      expect(!!m!.archived_at).toBe(text.startsWith('the code'));
    }
    // nobody could read it, so it does not come, and is not given to the admin instead
    expect(r.losses).toContainEqual({ kind: 'channels', id: 'G8', reason: expect.stringContaining('nobody to show it to') });
    expect(await count(`core.message where body = 'anybody?'`)).toBe(0);
    const after = await world();
    for (const t of ['core.inbox_item', 'core.outbox']) expect(after[t], t).toBe(before[t]);
    const again = (await go({ file })).r;
    expect(await world()).toEqual(after);
    expect(again.counts).toEqual(turned(r.counts));
  });

  it('an archived channel never joins a live one of its name, nor closes it: it comes under a name of its own, and the report says so', async () => {
    const live = (await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'messenger.channel.create', input: { name: 'launch', mode: 'chat' } })).result as { id: string; discussionId: string };
    await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.message.post', input: { discussionId: live.discussionId, body: 'ours' } });
    // the archived one comes first, and a live one of the same export has a name an archived one here holds
    const old = (await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'messenger.channel.create', input: { name: 'plans', mode: 'chat' } })).result as { id: string };
    await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'messenger.channel.archive', input: { id: old.id } });
    const file = put('arch.zip', zipOf(archFiles(true, [{ id: 'C8', name: 'plans', creator: 'U2', members: ['U2'] }])));
    const before = await channelOf('launch');
    const counted = (await go({ file, dryRun: true })).r;
    const { r } = await go({ file });
    whole(r);
    expect([r.counts, r.changed]).toEqual([counted.counts, counted.changed]);
    expect(r.counts.channels).toEqual({ found: 2, imported: 2, already: 0, lost: 0 });
    expect(r.changed).toContainEqual({ kind: 'channels', id: 'C7', reason: 'archived in Slack, and its name is taken here: it is a channel of its own, #launch-archived' });
    expect(r.changed).toContainEqual({ kind: 'channels', id: 'C8', reason: 'the channel of its name here is archived: it is a channel of its own, #plans-slack' });
    expect(await channelOf('launch')).toEqual(before); // open, with its own people
    expect(await bodiesOf(live.discussionId)).toEqual(['ours']);
    const own = (await channelOf('launch-archived'))!;
    expect([own.data.archived, await bodiesOf(own.data.discussionId as string)]).toEqual([true, ['the launch of 2019']]);
    expect((await channelOf('plans'))!.data.archived).toBe(true);
    expect((await channelOf('plans-slack'))!.data.archived).toBe(false);
    const after = await world();
    expect((await go({ file })).r.counts).toEqual(turned(r.counts));
    expect(await world()).toEqual(after);

    // joined while it was live in Slack, archived there since: ours stays open
    const next = (archived: boolean) => put('since.zip', zipOf({ ...archFiles(archived), 'users.json': [{ id: 'U2', team_id: 'T0SINCE', name: 'nina', profile: { real_name: 'Nina Park', email: 'nina@acme.test' } }] }));
    expect((await go({ file: next(false) })).r.changed).toContainEqual({ kind: 'channels', id: 'C7', reason: 'joined with the public channel of the same name that is here' });
    expect((await go({ file: next(true) })).r.changed).toContainEqual({ kind: 'channels', id: 'C7', reason: 'archived in Slack since: the channel here it was joined with stays open' });
    expect((await channelOf('launch'))!.data.archived).toBe(false);
  });


  it.each([
    ['groups.json', {}],
    ['channels.json', { is_private: true }],
  ] as const)('a channel made private in Slack since (%s %o): nothing new goes into the public one here', async (at, more) => {
    const team = `T0PAY${at.length}`;
    const open = (await go({ file: payroll(team, 'channels.json', ['U2', 'U3'], [1]) })).r;
    expect(open.counts.messages).toMatchObject({ imported: 1 });
    const c = (await channelOf(`payroll-${team.toLowerCase()}`))!;
    expect(c.data.isPrivate).toBe(false);
    const before = await world();
    const net = web({ 'pay.png': () => ({ status: 200, body: PNG }) });
    for (const dryRun of [true, false]) {
      const { r } = await go({ file: payroll(team, at, ['U2', 'U3'], [1, 2], more), dryRun }, net);
      whole(r);
      expect(r.counts.messages).toEqual({ found: 2, imported: 0, already: 1, lost: 1 });
      expect(r.losses).toContainEqual({ kind: 'messages', id: `C5:${ts(2)}`, reason: expect.stringContaining('private there now') });
      expect(r.changed).toContainEqual({ kind: 'channels', id: 'C5', reason: expect.stringContaining('everyone in the space reads it') });
    }
    expect([await world(), net.asked]).toEqual([before, []]);
    expect(await bodiesOf(c.data.discussionId)).toEqual(['salary 1']);
  });

  it('a channel that says it is private is private, whatever file lists it', async () => {
    await go({ file: payroll('T0FLAG', 'channels.json', ['U2'], [1], { is_private: true }) });
    const c = (await channelOf('payroll-t0flag'))!;
    expect(c.data).toMatchObject({ isPrivate: true, memberIds: [(await sql(`select id from core.account where email = 'nina@acme.test'`))[0]!.id] });
  });

  it('the name of a private channel is not told in another conversation; one listed twice, once as private, is private', async () => {
    const files = slackFiles();
    files['users.json'] = JSON.parse(JSON.stringify(files['users.json']).replaceAll('T0ACME', 'T0NAME')) as object;
    files['channels.json'] = [{ id: 'C1', name: 'general', creator: 'U1', members: ['U1'] }, { id: 'G9', name: 'merger', creator: 'U2', members: ['U2'] }];
    files['groups.json'] = [{ id: 'G9', name: 'merger', creator: 'U2', members: ['U2'] }];
    files['mpims.json'] = [];
    files['dms.json'] = [];
    files['general/2023-11-14.json'] = [{ type: 'message', user: 'U1', text: 'names: <#G9> <#G9|merger> <#G404|takeover> <#C1|general>', ts: ts(1) }];
    files['merger/2023-11-14.json'] = [{ type: 'message', user: 'U2', text: 'inside <#G9|merger>', ts: ts(1) }];
    const { r } = await go({ file: put('names.zip', zipOf(files)) });
    whole(r);
    expect(await count(`core.message where body = 'names: #private-channel #private-channel #private-channel #general'`)).toBe(1);
    expect(await count(`core.message where body = 'inside #merger'`)).toBe(1);
    const [c] = await sql(`select audience from core.entity where type = 'messenger.channel' and data->>'name' like 'merger%'`);
    expect(c!.audience).toHaveLength(1);
  });

  it('a private channel: who left it in Slack does not read what came since; taken out here, it goes on; who joined it is reported', async () => {
    await go({ file: payroll('T0LEFT', 'groups.json', ['U2', 'U3'], [1]) });
    const c = (await channelOf('payroll-t0left'))!;
    const next = payroll('T0LEFT', 'groups.json', ['U2'], [1, 3]);
    const { r } = await go({ file: next, files: false });
    whole(r);
    expect(r.counts.messages).toEqual({ found: 2, imported: 0, already: 1, lost: 1 });
    expect(r.changed).toContainEqual({ kind: 'channels', id: 'C5', reason: expect.stringContaining('1 of the people who read it here') });
    expect(await bodiesOf(c.data.discussionId)).toEqual(['salary 1']);
    const [nina, omar] = (await sql(`select id from core.account where email in ('nina@acme.test', 'omar@acme.test') order by email`)).map((a) => a.id as string);
    await sys.k.execute({ tenantId: DEV.acme, actorId: nina!, source: 'ui', command: 'messenger.member.remove', input: { id: c.id, accountId: omar! } });
    expect((await go({ file: next, files: false })).r.counts.messages).toEqual({ found: 2, imported: 1, already: 1, lost: 0 });
    const more = (await go({ file: payroll('T0LEFT', 'groups.json', ['U2', 'U3'], [1, 3, 4]), files: false })).r;
    expect(more.counts.messages).toMatchObject({ imported: 1 });
    expect(more.changed).toContainEqual({ kind: 'channels', id: 'C5', reason: expect.stringContaining('1 of its people are not in it here') });
    expect((await channelOf('payroll-t0left'))!.data.memberIds).toEqual([nina]);
  });

  it('--people match makes no accounts', async () => {
    const files = slackFiles();
    files['users.json'] = [{ id: 'U7', team_id: 'T0ACME', name: 'new', profile: { real_name: 'New One', email: 'new@acme.test' } }];
    const before = await count('core.account');
    const { r } = await go({ file: put('match.zip', zipOf(files)), people: 'match', dryRun: true });
    expect(r.losses).toContainEqual({ kind: 'people', id: 'U7', reason: expect.stringContaining('--people match') });
    expect(await count('core.account')).toBe(before);
  });
});

/** Linear's API with ENG public or private, and what came to it since. */
const engOf = (visibility: string, more = false) => {
  const api = linearApi(TOKEN);
  (api.data.teams![0] as { visibility: string }).visibility = visibility;
  if (more) {
    api.data.issues!.push({ ...(api.data.issues![0] as object), id: 'i8', identifier: 'ENG-8', title: 'A secret plan', description: null });
    api.data.comments!.push({ ...(api.data.comments![1] as object), id: 'c8', body: 'a secret word ![s](https://uploads.linear.app/w/f8/shot.png)', reactions: [] }, { ...(api.data.comments![1] as object), id: 'c10', issueId: 'i8', body: 'on the plan', reactions: [] });
    api.data.issueRelations!.push({ id: 'r8', type: 'related', issue: { id: 'i2' }, relatedIssue: { id: 'i3' } });
  }
  return { ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch };
};

const linearWeb = () => ({ ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: linearApi(TOKEN).fetch });

const accountOf = async (email: string) => (await sql(`select id from core.account where email = $1`, [email]))[0]!.id as string;
/** The project a workspace's team became. */
const projectOf = async (workspace: string, team: string) => (await sql(`select e.id, e.audience, e.data from core.import_map m join core.entity e on e.id = m.entity_id where m.source = $1 and m.external_id = $2`, [`linear:${workspace}`, `team:${team}`]))[0]!;
const taskOf = async (project: string, title: string) => (await sql(`select id, audience, data, deleted_at from core.entity where type = 'tasks.task' and data->>'projectId' = $1 and data->>'title' = $2`, [project, title]))[0]!;
const update = (actorId: string, command: string, input: object) => sys.k.execute({ tenantId: DEV.acme, actorId, source: 'ui', command, input });

describe('linear', () => {
  it('CSV: numbers, statuses, people, labels, dates, three levels; a dry run says the same; again adds nothing', async () => {
    const file = put('linear.csv', linearCsv());
    const before = await world();
    const dry = (await go({ from: 'linear', file, dryRun: true })).r;
    expect(await world()).toEqual(before);
    const { r } = await go({ from: 'linear', file });
    whole(r);
    expect(r.counts).toEqual(dry.counts);
    expect([r.losses, r.changed]).toEqual([dry.losses, dry.changed]);
    expect(r.counts).toEqual({
      people: { found: 3, imported: 2, already: 0, lost: 1 },
      teams: { found: 2, imported: 2, already: 0, lost: 0 },
      issues: { found: LINEAR_ROWS.length, imported: 6, already: 0, lost: 1 },
      'subtask links': { found: 4, imported: 3, already: 0, lost: 1 },
      labels: { found: 3, imported: 3, already: 0, lost: 0 },
      files: { found: 1, imported: 0, already: 0, lost: 1 },
      estimates: { found: 1, imported: 0, already: 0, lost: 1 },
      cycles: { found: 1, imported: 0, already: 0, lost: 1 },
      milestones: { found: 1, imported: 0, already: 0, lost: 1 },
      assignees: { found: 1, imported: 0, already: 0, lost: 1 },
      projects: { found: 1, imported: 1, already: 0, lost: 0 },
    });
    const after = await world();
    expect(after['mod_tasks.task']! - before['mod_tasks.task']!).toBe(6);
    expect(after['mod_tasks.task_label']! - before['mod_tasks.task_label']!).toBe(3);
    expect(after['core.inbox_item']).toBe(before['core.inbox_item']);
    expect(after['core.outbox']).toBe(before['core.outbox']);

    const one = (await key('ENG-1'))!;
    expect(one).toMatchObject({ title: 'Sign-in, "magic" links', category: 'done', priority: 'high', estimate: 3, source: 'import', description: 'Steps:\n\n1. open\n2. click, wait' });
    expect(new Date(one.createdAt).toISOString()).toBe('2024-03-01T10:00:00.000Z');
    expect(new Date(one.completedAt).toISOString()).toBe('2024-03-04T10:00:00.000Z');
    const [omar] = await sql(`select id from core.account where email = 'omar@acme.test'`);
    expect(one.assigneeId).toBe(omar!.id);
    const id = async (k: string) => (await sql(`select id from core.entity where data->>'key' = $1 and type = 'tasks.task'`, [k]))[0]!.id;
    expect(await key('ENG-2')).toMatchObject({ category: 'doing', priority: 'urgent', dueOn: '2024-04-01', parentId: await id('ENG-1'), estimate: null });
    expect((await key('ENG-4'))!.parentId).toBe(await id('ENG-2')); // the fourth level is lifted
    expect((await key('ENG-7'))!.category).toBe('cancelled');
    // a key too long for a project here: the old one still finds the task
    const design = (await sql(`select data from core.entity where type = 'tasks.task' and data->>'title' = 'A page'`))[0]!.data;
    expect(design.aliases).toEqual(['DESIGN1-9']);
    // the next task made by hand does not take a number that is used
    const p = one.projectId as string;
    const made = await sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'tasks.task.create', input: { title: 'by hand', projectId: p } });
    expect((made.result as { key: string }).key).toBe('ENG-8');

    const still = await world();
    const again = (await go({ from: 'linear', file })).r;
    expect(await world()).toEqual(still);
    whole(again);
    expect(again.counts).toEqual(turned(r.counts));
    expect(again.losses).toEqual(r.losses);
  });

  it('API: meets the CSV by keys, brings comments, relations, links and files; the key is never written', async () => {
    const api = linearApi(TOKEN);
    const net = web({ 'shot.png': () => ({ status: 200, body: PNG }) });
    const before = await world();
    said.length = 0;
    const dry = (await go({ from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'other', dryRun: true }, { ...net, fetch: linearApi(TOKEN).fetch })).r;
    expect([await world(), net.asked]).toEqual([before, []]);
    const { r, text } = await go({ from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'other' }, { ...net, fetch: api.fetch });
    whole(r);
    expect(r.counts).toEqual(dry.counts);
    expect(r.counts).toMatchObject({
      people: { found: 4, imported: 2, lost: 2 },
      teams: { imported: 2 },
      issues: { found: 5, imported: 4, lost: 1 },
      comments: { found: 5, imported: 3, lost: 2 },
      reactions: { found: 2, imported: 1, lost: 1 },
      relations: { found: 6, imported: 3, lost: 3 },
      links: { found: 1, imported: 1 },
      files: { found: 1, imported: 1 },
      initiatives: { found: 1, lost: 1 },
    });
    const after = await world();
    expect(after['core.message']! - before['core.message']!).toBe(3);
    for (const t of ['core.inbox_item', 'core.outbox']) expect(after[t], t).toBe(before[t]);
    expect(after['mod_tasks.dependency']! - before['mod_tasks.dependency']!).toBe(3);
    expect(after['core.file']! - before['core.file']!).toBe(1);
    // the key went to Linear's two addresses and nowhere else
    expect(net.asked).toEqual([{ url: 'https://uploads.linear.app/w/f1/shot.png', headers: { authorization: TOKEN } }]);
    expect(new Set(api.asked)).toEqual(new Set(['https://api.linear.app/graphql']));
    const logs = JSON.stringify([await sql(`select input from core.audit_log`), await sql(`select result from core.command_log`)]);
    for (const where of [text, said.join('\n'), logs]) expect(where).not.toContain(TOKEN);

    // ENG is taken by the CSV of another workspace: new keys, the old one of a moved issue still finds it
    const moved = (await sql(`select id, data from core.entity where type = 'tasks.task' and data->>'title' = 'Moved here'`))[0]!;
    expect(moved.data.aliases).toEqual(['OPS-5']);
    const [signIn] = await sql(`select id, data from core.entity where type = 'tasks.task' and data->>'title' = 'Sign-in'`);
    expect(signIn!.data.description).toContain('**Links**\n- [PR 12](https://git.example/pr/12)');
    expect(signIn!.data.deps.map((d: { type: string }) => d.type)).toEqual(['blocks', 'relates']);
    const talk = await sql(`select m.body, m.author_name, m.parent_id is not null as reply from core.message m join core.discussion d on d.id = m.discussion_id where d.subject_id = $1 order by m.parent_id nulls first`, [signIn!.id]);
    expect(talk).toEqual([{ body: 'Looks **good**', author_name: null, reply: false }, { body: 'a reply', author_name: 'Lena Gone', reply: true }]);
    // a private team is a private project of its own people: not of the one who runs the import
    const [hole] = await sql(`select audience from core.entity where type = 'tasks.task' and data->>'title' = 'A hole'`);
    const [nina] = await sql(`select id from core.account where email = 'nina@acme.test'`);
    expect(hole!.audience).toEqual([nina!.id]);

    const again = (await go({ from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'other' }, { ...net, fetch: linearApi(TOKEN).fetch })).r;
    expect(await world()).toEqual(after);
    expect(again.counts).toEqual(turned(r.counts));
    expect(net.asked).toHaveLength(1);
  });

  it('a private team whole, run by an admin outside it: tasks, comments and relations come, and the admin sees none of it', async () => {
    const api = linearApi(TOKEN);
    const [sec] = api.data.issues!.filter((i) => (i as { identifier: string }).identifier === 'SEC-1') as object[];
    api.data.issues!.push({ ...sec, id: 'i6', identifier: 'SEC-2', title: 'Another hole', creator: null, botActor: { name: 'Scanner' } });
    api.data.issueRelations = [{ id: 'r9', type: 'blocks', issue: { id: 'i5' }, relatedIssue: { id: 'i6' } }];
    api.data.comments = [{ id: 'c9', body: 'keep it quiet', createdAt: '2024-03-07T10:00:00.000Z', editedAt: null, issueId: 'i6', parentId: null, user: { id: 'u4' }, botActor: null, externalUser: null, reactions: [] }];
    const o = { from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'third' } as const;
    const w = { ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch };
    const { r } = await go(o, w);
    whole(r);
    expect(r.counts).toMatchObject({ teams: { imported: 2 }, relations: { imported: 1 }, comments: { imported: 1 } });
    const [nina] = await sql(`select id from core.account where email = 'nina@acme.test'`);
    const [t] = await sql(`select id, audience, data from core.entity where type = 'tasks.task' and data->>'title' = 'Another hole'`);
    expect(t!.audience).toEqual([nina!.id]);
    expect((await sql(`select person_id from mod_tasks.project_member where project_id = $1`, [t!.data.projectId])).map((x) => x.person_id)).toEqual([nina!.id]);
    expect(await entityById(sys.k, DEV.acme, DEV.alex, t!.id)).toBeNull();
    // its creator has no account: named in the text, and nobody is made to follow it in their place
    expect(t!.data.description).toContain('Created in Linear by Scanner');
    expect(await sql(`select person_id from mod_tasks.task_watcher where task_id = $1`, [t!.id])).toEqual([]);
    const [c] = await sql(`select author_name, created_at from core.message where body = 'keep it quiet'`);
    expect([c!.author_name, new Date(c!.created_at).toISOString()]).toEqual(['Lena Gone', '2024-03-07T10:00:00.000Z']);
    const still = await world();
    const again = (await go(o, w)).r;
    expect(await world()).toEqual(still);
    expect(again.counts).toEqual(turned(r.counts));
  });

  it('a team made private in Linear since: nothing new goes into the public project here, nor to its tasks', async () => {
    const o = { from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'turned' } as const;
    await go(o, engOf('public'));
    const before = await world();
    const { r } = await go(o, engOf('private', true));
    whole(r);
    expect(await world()).toEqual(before);
    expect(r.counts.issues).toMatchObject({ imported: 0, already: 4, lost: 2 }); // ENG-8, and the one in the trash
    expect(r.counts.relations).toMatchObject({ imported: 0, already: 3 });
    for (const [kind, id] of [['issues', 'ENG-8'], ['comments', 'c8'], ['relations', 'r8']]) expect(r.losses).toContainEqual({ kind, id, reason: expect.stringContaining('private there now') });
    expect(r.losses).toContainEqual({ kind: 'comments', id: 'c10', reason: 'its issue is not imported' });
  });

  it.each(['moved', 'renamed'] as const)('an issue whose team is private now, %s: its public task here gets nothing new, and a new subtask does not hang under it', async (how) => {
    const o = { from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: `since-${how}` } as const;
    await go(o, engOf('public'));
    const [nina] = await sql(`select id from core.account where email = 'nina@acme.test'`);
    const files = await count('core.file');
    const messages = await count('core.message');
    const { r } = await go(o, since(how));
    whole(r);
    const old = how === 'moved' ? 'SEC-9' : 'CORE-1';
    for (const [kind, id] of [['comments', 'c8'], ['relations', 'r8']]) expect(r.losses).toContainEqual({ kind, id, reason: expect.stringContaining('private there now') });
    expect(r.counts.files).toMatchObject({ imported: 0, already: 1 }); // the one of ENG-1 is known by its old key
    expect(r.changed).toContainEqual({ kind: 'issues', id: old, reason: expect.stringContaining('private there now') });
    expect([await count('core.file'), await count('core.message')]).toEqual([files, messages]);
    // who reads a subtask is decided by the task at the top: this one stands by itself in the private project
    const [t] = await sql(`select audience, data from core.entity where type = 'tasks.task' and data->>'title' = 'A hidden subtask' order by created_at desc limit 1`);
    expect([t!.audience, t!.data.parentId]).toEqual([[nina!.id], null]);
    expect(r.losses).toContainEqual({ kind: 'subtask links', id: how === 'moved' ? 'SEC-10' : 'CORE-8', reason: expect.stringContaining('in another project') });
    const still = await world();
    await go(o, since(how));
    expect(await world()).toEqual(still);
  });

  it('labels and projects of a private team are not told to the space: only names it knows already become labels', async () => {
    const api = linearApi(TOKEN);
    const issues = api.data.issues as Array<Record<string, any>>;
    api.data.issueLabels!.push({ id: 'l2', name: 'Acquisition', parent: null }, { id: 'l3', name: 'Shared by both', parent: null });
    // the private issue comes first in the data: the order of the teams must not matter
    api.data.teams!.reverse();
    Object.assign(issues.find((i) => i.identifier === 'SEC-1')!, { title: 'Quiet', labelIds: ['l2', 'l3'], project: { name: 'Purchase of X' } });
    Object.assign(issues[1]!, { labelIds: ['l3'] });
    const o = { from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'labels' } as const;
    const w = { ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch };
    const dry = (await go({ ...o, dryRun: true }, w)).r;
    const { r } = await go(o, w);
    whole(r);
    expect(dry.counts.labels).toEqual(r.counts.labels);
    const names = (await sql(`select data->>'name' as name from core.entity where type = 'tasks.label' and audience is null`)).map((x) => x.name as string);
    expect(names).toContain('Shared by both');
    expect(names.filter((x) => /Acquisition|Purchase/.test(x))).toEqual([]);
    const [t] = await sql(`select data from core.entity where type = 'tasks.task' and data->>'title' = 'Quiet'`);
    expect(t!.data.description).toContain('**Labels in Linear:** Acquisition, Purchase of X');
    expect(t!.data.labelIds).toHaveLength(1);
    expect(r.changed).toContainEqual({ kind: 'issues', id: 'SEC-1', reason: expect.stringContaining('only a private team has') });
    expect(r.changed).toContainEqual({ kind: 'projects', id: 'Purchase of X', reason: expect.stringContaining('in the descriptions') });
    const again = (await go(o, w)).r;
    expect(again.counts).toEqual(turned(r.counts));
  });

  it('a CSV does not say that a team is private: into its private project here come no labels of the space', async () => {
    const o = { from: 'linear', workspace: 'quiet' } as const;
    await go({ ...o, tokenEnv: 'LINEAR_KEY' }, linearWeb()); // SEC is private
    const row = (r: Record<string, string>) => linearCsv([{ Team: 'Security', Status: 'Todo', Created: '2024-03-08T10:00:00.000Z', ...r }]);
    const alone = (await go({ ...o, file: put('sec.csv', row({ ID: 'SEC-20', Title: 'From the CSV', Labels: 'Layoffs', Project: 'Sale of Y' })) })).r;
    whole(alone);
    expect((await sql(`select data->>'name' as name from core.entity where type = 'tasks.label'`)).map((x) => x.name as string).filter((x) => /Layoffs|Sale of Y/.test(x))).toEqual([]);
    const [t] = await sql(`select audience, data from core.entity where type = 'tasks.task' and data->>'title' = 'From the CSV'`);
    expect([t!.audience, t!.data.labelIds]).toEqual([[await accountOf('nina@acme.test')], []]);
    expect(t!.data.description).toContain('**Labels in Linear:** Layoffs, Sale of Y');
    expect(alone.changed).toContainEqual({ kind: 'issues', id: 'SEC-20', reason: expect.stringContaining('only a private team has') });
  });

  it('the API and the CSV together: they meet by keys; a team only the CSV has comes when it is said to be public', async () => {
    const file = put('both.csv', linearCsv());
    const o = { from: 'linear', file, tokenEnv: 'LINEAR_KEY', workspace: 'both' } as const;
    const { r } = await go(o, linearWeb());
    whole(r);
    expect(r.counts.teams).toEqual({ found: 3, imported: 2, already: 0, lost: 1 });
    expect(r.losses).toContainEqual({ kind: 'teams', id: 'DESIGN1', reason: expect.stringContaining('--public-teams') });
    expect(r.losses).toContainEqual({ kind: 'issues', id: 'DESIGN1-9', reason: 'its team is not imported' });
    expect(r.counts.issues).toMatchObject({ found: 8, imported: 5 }); // ENG-1…4 of both once; ENG-7 of the CSV alone
    expect((await go({ ...o, publicTeams: 'design1' }, linearWeb())).r.counts.teams).toEqual({ found: 3, imported: 1, already: 2, lost: 0 });
    // not said again: what is here stays, and nothing new goes there
    const third = (await go(o, linearWeb())).r;
    expect(third.changed).toContainEqual({ kind: 'teams', id: 'DESIGN1', reason: expect.stringContaining('--public-teams') });
    expect(third.counts.teams).toMatchObject({ already: 3 });
  });

  it('a CSV alone: it is said who will read it; a name of a file that is not encoded stops nothing; every loss is named', async () => {
    said.length = 0;
    const { r } = await go({ from: 'linear', file: put('alone.csv', linearCsv()), workspace: 'alone', dryRun: true });
    for (const where of [said.join('\n'), r.notes.join('\n')]) expect(where).toContain('Everyone in the space will read: Engineering (ENG), Design (DESIGN1)');

    const api = linearApi(TOKEN);
    const sec = api.data.issues!.find((i) => (i as { identifier: string }).identifier === 'SEC-1') as Record<string, unknown>;
    Object.assign(sec, { description: 'https://uploads.linear.app/a/b/100%.png', assignee: { id: 'u1' }, estimate: null });
    const o = { from: 'linear', tokenEnv: 'LINEAR_KEY', workspace: 'odd' } as const;
    const w = { ...web({ '100%.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch };
    const odd = (await go(o, w)).r;
    whole(odd);
    expect(await sql(`select 1 from core.file where name = '100%.png'`)).toHaveLength(1);
    expect(odd.losses).toContainEqual({ kind: 'assignees', id: 'SEC-1', reason: 'the person is not in the private project' });
    api.data.issues!.push({ ...sec, id: 'i9', identifier: 'SEC-9', title: 'With points', estimate: 3 });
    expect((await go(o, w)).r.losses).toContainEqual({ kind: 'estimates', id: 'SEC-9', reason: 'the project was made without estimates' });
  });

  /** What docs/migrate/linear.md and the report tell a person to do when something did not come: each of them is tried here. */
  describe('what a person is told to do', () => {
    const PRIVATE = { from: 'linear', tokenEnv: 'LINEAR_KEY' } as const;

    it.each(['CSV', 'API'] as const)('a team that is private now, first imported from the %s as a public one: by hand its importer stays in the project, --private-teams leaves it to the team', async (first) => {
      const workspace = `shut-${first}`;
      const o = { ...PRIVATE, workspace };
      if (first === 'CSV') await go({ from: 'linear', file: put('first.csv', linearCsv()), workspace });
      else await go(o, engOf('public'));
      const nina = await accountOf('nina@acme.test');
      const { id } = await projectOf(workspace, 'ENG');
      // by hand, as an owner who is not in the team: whoever does it cannot leave it, so it does not help
      await update(DEV.alex, 'tasks.project.update', { id, isPrivate: true, memberIds: [nina] });
      expect((await projectOf(workspace, 'ENG')).audience.toSorted()).toEqual([DEV.alex, nina].toSorted());
      const held = (await go(o, engOf('private', true))).r;
      expect(held.losses).toContainEqual({ kind: 'issues', id: 'ENG-8', reason: expect.stringContaining('1 of the people') });
      expect(held.changed).toContainEqual({ kind: 'teams', id: 'ENG', reason: expect.stringContaining('--private-teams ENG') });

      const still = await world();
      const dry = (await go({ ...o, privateTeams: 'eng', dryRun: true }, engOf('private', true))).r;
      expect(await world()).toEqual(still);
      const { r } = await go({ ...o, privateTeams: 'eng' }, engOf('private', true));
      whole(r);
      expect([r.counts, r.losses, r.changed]).toEqual([dry.counts, dry.losses, dry.changed]);
      const p = await projectOf(workspace, 'ENG');
      expect([p.audience, p.data.isPrivate, p.data.createdBy]).toEqual([[nina], true, nina]);
      const plan = await taskOf(id, 'A secret plan');
      expect(plan.audience).toEqual([nina]);
      const old = await taskOf(id, first === 'CSV' ? 'Sign-in, "magic" links' : 'Sign-in');
      expect(old.audience).toEqual([nina]);
      expect(old.data.description).toContain('**Links**\n- [PR 12](https://git.example/pr/12)');
      for (const t of [plan, old]) expect(await entityById(sys.k, DEV.acme, DEV.alex, t.id)).toBeNull();
      const talk = (await sql(`select m.body from core.message m join core.discussion d on d.id = m.discussion_id where d.subject_id = $1`, [old.id])).map((m) => m.body as string);
      expect(talk.some((b) => b.startsWith('a secret word'))).toBe(true);
      expect(old.data.deps.length + (await taskOf(id, first === 'CSV' ? 'Letters' : 'Moved here')).data.deps.length).toBeGreaterThan(0);

      // it holds without the flag, and after the team changes its project by hand: the one who ran the import does not come back
      const after = await world();
      const again = (await go(o, engOf('private', true))).r;
      expect([await world(), again.counts.issues!.lost]).toEqual([after, 1]);
      await update(nina, 'tasks.project.update', { id, memberIds: [nina, DEV.maria] });
      expect((await go(o, engOf('private', true))).r.changed).toContainEqual({ kind: 'teams', id: 'ENG', reason: expect.stringContaining('1 of the people') });
      expect((await go({ ...o, privateTeams: 'ENG' }, engOf('private', true))).r.changed).toContainEqual({ kind: 'teams', id: 'ENG', reason: expect.stringContaining('1 taken out, 0 added') });
      expect((await projectOf(workspace, 'ENG')).audience).toEqual([nina]);
    });

    it('a public project, straight with --private-teams; who joined the team since is added, who left it is not in it, its creator too', async () => {
      const workspace = 'shut-at-once';
      const o = { ...PRIVATE, workspace, privateTeams: 'ENG,SEC' };
      await go({ ...PRIVATE, workspace }, engOf('public'));
      const { r } = await go(o, engOf('private', true));
      whole(r);
      expect(r.losses.filter((l) => l.reason.includes('private there now'))).toEqual([]);
      const nina = await accountOf('nina@acme.test');
      expect((await projectOf(workspace, 'ENG')).audience).toEqual([nina]);
      const api = linearApi(TOKEN);
      (api.data.teams![0] as { visibility: string }).visibility = 'private';
      api.data.users!.push({ id: 'u5', name: 'Maria', displayName: 'maria', email: 'maria@acme.test', active: true, app: false, guest: false });
      api.members.t1 = ['u5'];
      await go(o, { ...web({ 'shot.png': () => ({ status: 200, body: PNG }) }), fetch: api.fetch });
      const p = await projectOf(workspace, 'ENG');
      expect([p.audience, p.data.createdBy]).toEqual([[DEV.maria], DEV.maria]);
      // nobody of the team has an account that can hold a project: nothing is changed, and the report says why
      api.members.t1 = ['u4'];
      const none = (await go(o, { ...web({}), fetch: api.fetch })).r;
      expect(none.changed).toContainEqual({ kind: 'teams', id: 'ENG', reason: expect.stringContaining('nobody in the team has a full account') });
      expect((await projectOf(workspace, 'ENG')).audience).toEqual([DEV.maria]);
      await expect(go({ ...o, privateTeams: 'NOPE' }, engOf('private'))).rejects.toThrow('NOPE is not a private team');
      await expect(go({ ...o, privateTeams: 'ENG' }, engOf('public'))).rejects.toThrow('ENG is not a private team');
    });

    it('an issue that went to a private team: its task is moved to the project of that team by hand, and the next import goes on', async () => {
      const workspace = 'shut-moved';
      const o = { ...PRIVATE, workspace };
      await go(o, engOf('public'));
      expect((await go(o, since('moved'))).r.changed).toContainEqual({ kind: 'issues', id: 'SEC-9', reason: expect.stringContaining('move it to the one of its own') });
      const nina = await accountOf('nina@acme.test');
      const [from, to] = [await projectOf(workspace, 'ENG'), await projectOf(workspace, 'SEC')];
      const { id } = await taskOf(from.id, 'Sign-in');
      await update(nina, 'tasks.task.update', { id, projectId: to.id });
      const { r } = await go(o, since('moved'));
      whole(r);
      expect(r.losses.filter((l) => l.reason.includes('private there now'))).toEqual([]);
      expect(await sql(`select 1 from core.message m join core.discussion d on d.id = m.discussion_id where d.subject_id = $1 and m.body like 'a word for the team%'`, [id])).toHaveLength(1);
      expect((await taskOf(to.id, 'Sign-in')).audience).toEqual([nina]);
    });

    it('the CSV first and the key later: links come to the tasks that are here, once; one taken out here stays out', async () => {
      const workspace = 'links';
      const o = { ...PRIVATE, workspace };
      await go({ from: 'linear', file: put('links.csv', linearCsv()), workspace });
      const { id: project } = await projectOf(workspace, 'ENG');
      const dry = (await go({ ...o, dryRun: true }, linearWeb())).r;
      const { r } = await go(o, linearWeb());
      whole(r);
      expect(r.counts).toEqual(dry.counts);
      expect(r.counts).toMatchObject({ links: { found: 1, imported: 1 }, comments: { imported: 3 }, relations: { imported: 3 } });
      const one = await taskOf(project, 'Sign-in, "magic" links');
      expect(one.data.description).toBe('Steps:\n\n1. open\n2. click, wait\n\n**Links**\n- [PR 12](https://git.example/pr/12)');
      // stopped before it could remember the link: it is not written twice
      await sql(`delete from core.import_map where source = $1 and external_id like 'link:%'`, [`linear:${workspace}`]);
      expect((await go(o, linearWeb())).r.counts.links).toEqual({ found: 1, imported: 0, already: 1, lost: 0 });
      expect((await taskOf(project, 'Sign-in, "magic" links')).data.description).toBe(one.data.description);
      // a link added in Linear since comes, one deleted here does not
      await update(DEV.alex, 'tasks.task.update', { id: one.id, description: 'Rewritten here' });
      await update(DEV.alex, 'tasks.task.delete', { id: (await taskOf(project, 'Letters')).id });
      const api = linearApi(TOKEN);
      api.data.attachments!.push({ id: 'a2', title: 'PR [13]', url: 'https://git.example/pr/13', issue: { id: 'i1' } }, { id: 'a3', title: 'PR 14', url: 'https://git.example/pr/14', issue: { id: 'i2' } });
      const more = (await go(o, { ...linearWeb(), fetch: api.fetch })).r;
      whole(more);
      expect(more.counts.links).toEqual({ found: 3, imported: 1, already: 1, lost: 1 });
      expect(more.losses).toContainEqual({ kind: 'links', id: 'a3', reason: 'its task was deleted here' });
      expect((await taskOf(project, 'Sign-in, "magic" links')).data.description).toBe('Rewritten here\n\n**Links**\n- [PR 13](https://git.example/pr/13)');
    });

    it('files left out, or too large for the server: the next run brings them', async () => {
      const o = { ...PRIVATE, workspace: 'later-files' };
      expect((await go({ ...o, files: false }, linearWeb())).r.counts.files).toEqual({ found: 1, imported: 0, already: 0, lost: 1 });
      env.KOLES_FILE_MAX_BYTES = '10';
      try {
        expect((await go(o, linearWeb())).r.losses).toContainEqual({ kind: 'files', id: expect.any(String), reason: expect.stringContaining('larger than this server takes') });
      } finally {
        delete env.KOLES_FILE_MAX_BYTES;
      }
      expect((await go(o, linearWeb())).r.counts.files).toEqual({ found: 1, imported: 1, already: 0, lost: 0 });
    });

    it('a private team of more than two hundred people comes whole, and its members can be changed after', async () => {
      const api = linearApi(TOKEN);
      const crowd = Array.from({ length: 230 }, (_, i) => ({ id: `m${i}`, name: `Person ${i}`, displayName: `p${i}`, email: `crowd${i}@acme.test`, active: true, app: false, guest: false }));
      api.data.users!.push(...crowd);
      api.members.t2 = ['u2', ...crowd.map((c) => c.id)];
      const { r } = await go({ ...PRIVATE, workspace: 'crowd' }, { ...linearWeb(), fetch: api.fetch });
      whole(r);
      expect(r.changed.filter((c) => c.kind === 'teams' && c.id === 'SEC' && c.reason.includes('people'))).toEqual([]);
      const p = await projectOf('crowd', 'SEC');
      expect(p.audience).toHaveLength(231);
      await update(p.data.createdBy, 'tasks.project.update', { id: p.id, memberIds: [...p.audience, DEV.maria] });
      expect((await projectOf('crowd', 'SEC')).audience).toHaveLength(232);
    });

    it('stopped right after a project was made: the same command goes on in it, and does not take its key for a stranger’s', async () => {
      const api = linearApi(TOKEN);
      api.data.teams = [{ id: 't1', key: 'ZED', name: 'Zed', visibility: 'public' }];
      const issues = api.data.issues as Array<Record<string, any>>;
      api.data.issues = [];
      const o = { ...PRIVATE, workspace: 'stopped' };
      await go(o, { ...linearWeb(), fetch: api.fetch });
      await sql(`delete from core.import_map where source = 'linear:stopped' and external_id = 'team:ZED'`);
      api.data.issues = issues.filter((i) => i.identifier.startsWith('ENG-')).map((i) => ({ ...i, identifier: i.identifier.replace('ENG', 'ZED'), previousIdentifiers: [], parent: null }));
      const { r } = await go(o, { ...linearWeb(), fetch: api.fetch });
      whole(r);
      expect(r.changed.filter((c) => c.kind === 'teams')).toEqual([]);
      expect((await key('ZED-1'))!.title).toBe('Sign-in');
    });

    it('a number that is another task’s here: the report says that the old number finds that one', async () => {
      const { r } = await go({ ...PRIVATE, workspace: 'strangers' }, linearWeb());
      expect(r.changed).toContainEqual({ kind: 'teams', id: 'ENG', reason: expect.stringContaining('another project here has this key') });
      expect(r.changed).toContainEqual({ kind: 'issues', id: 'ENG-1', reason: expect.stringContaining('another task here has the number ENG-1') });
    });
  });

  it('links go to the end of the list there is, or to a new one above the line about the author', () => {
    const l = ['- [b](https://b.test)'];
    expect(withLinks('', l)).toBe('**Links**\n- [b](https://b.test)');
    expect(withLinks('text\n\n**Links**\n- [a](https://a.test)\n\n_Created in Linear by Ann_', l)).toBe('text\n\n**Links**\n- [a](https://a.test)\n- [b](https://b.test)\n\n_Created in Linear by Ann_');
    expect(withLinks('text\n\n_Created in Linear by Ann_', l)).toBe('text\n\n**Links**\n- [b](https://b.test)\n\n_Created in Linear by Ann_');
    expect(withLinks('_Created in Linear by Ann_', l)).toBe('**Links**\n- [b](https://b.test)\n\n_Created in Linear by Ann_');
  });

  it('a key that is not accepted', async () => {
    await expect(go({ from: 'linear', tokenEnv: 'LINEAR_KEY', dryRun: true }, { fetch: linearApi('another').fetch })).rejects.toThrow('does not accept the key');
  });
});

/** After both imports: what an account made by one is worth to a stranger, and how its owner gets in. */
describe('accounts made by an import', () => {
  it('have no password, no session and no key; nobody was written to; the code sent to the address is the only way in', async () => {
    const made = await sql<{ id: string; email: string; source: string }>(
      `select distinct a.id, a.email, split_part(m.source, ':', 1) as source from core.import_map m join core.account a on a.id = m.entity_id where m.external_id like 'person:%' and a.id <> all($1::uuid[])`,
      [Object.values(DEV)],
    );
    expect(new Set(made.map((a) => a.source))).toEqual(new Set(['slack', 'linear']));
    const ids = [...new Set(made.map((a) => a.id))];
    for (const t of ['auth_identity', 'session', 'api_token', 'oauth_grant', 'push_subscriptions']) expect(await sql(`select 1 from core.${t} where account_id = any($1::uuid[])`, [ids]), t).toEqual([]);
    expect(await sql(`select 1 from core.verification`)).toEqual([]);
    expect(await sql(`select 1 from core.account where id = any($1::uuid[]) and email_verified`, [ids])).toEqual([]);

    // a server as it runs outside development: people come by invitation only
    const box = new DevMailer();
    const auth = createAuth({ kernel: sys.k, mailer: box, publicUrl: sys.k.publicUrl, secret: 'x'.repeat(40), registration: { mode: 'invite_only', adminEmail: null }, codeLimits: null });
    try {
      const { app } = createHttp(sys.k, null, { auth, ai: null });
      const email = 'nina@acme.test';
      const { id } = made.find((a) => a.email === email)!;
      const post = (p: string, body: unknown) => app.request(p, { method: 'POST', headers: { origin: sys.k.publicUrl, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const sessions = () => sql(`select 1 from core.session where account_id = $1`, [id]);
      for (const [p, body] of [
        ['/api/auth/sign-in/email', { email, password: '' }],
        ['/api/auth/sign-in/email', { email, password: 'password' }],
        ['/api/auth/sign-up/email', { email, password: 'a long password', name: 'Not Nina' }],
        ['/api/auth/request-password-reset', { email }],
        ['/api/auth/email-otp/reset-password', { email, otp: '000000', password: 'a long password' }],
        ['/api/auth/sign-in/email-otp', { email, otp: '000000' }],
      ] as const) expect((await post(p, body)).ok, p).toBe(false);
      // it answers everybody alike, and sends nothing
      await post('/api/auth/email-otp/request-password-reset', { email });
      expect([await sessions(), box.inbox(email)]).toEqual([[], []]);

      expect((await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
      const otp = /code is (\d{6})/.exec(box.inbox(email)[0]!.text)![1]!;
      expect((await post('/api/auth/sign-in/email-otp', { email, otp: otp === '111111' ? '222222' : '111111' })).ok).toBe(false);
      expect(await sessions()).toHaveLength(0);
      const r = await post('/api/auth/sign-in/email-otp', { email, otp });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { user: { id: string } }).user.id).toBe(id); // the account the import made, with what it holds
      expect(await sessions()).toHaveLength(1);
      expect(await sql(`select 1 from core.auth_identity where account_id = $1 and password is not null`, [id])).toEqual([]);
    } finally {
      await auth.close();
    }
  });
});

describe('the command line', () => {
  it('mistakes name themselves, and a key given in place of its name is not repeated', async () => {
    const file = put('x.csv', linearCsv());
    for (const [argv, why] of [
      [[], /^2: import from what/],
      [['jira'], /^2: import from what/],
      [['slack'], /^2: which file/],
      [['slack', 'nowhere.zip'], /^2: nowhere.zip does not exist/],
      [['slack', file, '--token-env', 'X'], /^2: .*for linear/],
      [['linear'], /^2: give the CSV/],
      [['linear', file, '--public-teams', 'ENG'], /^2: --public-teams is for an import from both/],
      [['linear', file, '--private-teams', 'ENG'], /^2: --private-teams needs --token-env/],
      [['slack', file, '--private-teams', 'ENG'], /^2: .*for linear/],
      [['linear', '--token-env', 'NOT_SET_ANYWHERE'], /^2: the variable NOT_SET_ANYWHERE is empty/],
      [['linear', file, '--people', 'all'], /^2: --people is create/],
      [['linear', file, '--space', 'nope'], /^2: there is no team space "nope" \(there are: acme/],
      [['linear', file, '--space', 'acme', '--as', 'maria@acme.test'], /^2: the person of --as is not an owner or admin/],
      [['slack', file, '--space', 'acme'], /not a zip/],
    ] as const) expect([argv, await code(['import', ...argv])]).toEqual([argv, expect.stringMatching(why)]);
    const r = await code(['import', 'linear', '--token-env', TOKEN]);
    expect(r).toMatch(/^2: --token-env takes the name/);
    expect(r).not.toContain(TOKEN);
  });

  it('--dir runs the same command inside the container, on a copy, and takes the report out; the key is not on the command line', async () => {
    const dir = path.join(root, 'compose');
    fs.mkdirSync(dir);
    const ran: Cmd[] = [];
    const record = (c: Cmd) => {
      ran.push(c);
      return Promise.resolve(c.args.includes('--services') ? 'koles\ndb\n' : '');
    };
    const file = put('y.csv', 'x');
    const report = path.join(root, 'out.json');
    expect(await code(['import', 'linear', file, '--dir', dir, '--token-env', 'LINEAR_KEY', '--private-teams', 'SEC', '--space', 'acme', '--dry-run', '--report', report], record)).toBe(0);
    const lines = ran.slice(1).map((c) => typed(c).replace(`docker compose --project-directory ${dir} exec -T `, '').replace(/koles-import-[0-9a-f]{12}/g, 'BOX'));
    expect(lines).toEqual([
      `koles koles-entrypoint sh -c 'umask 077 && mkdir /tmp/BOX'`,
      `koles koles-entrypoint sh -c 'umask 077 && cat > /tmp/BOX/export' < ${file}`,
      `-e LINEAR_KEY koles kolesctl import linear /tmp/BOX/export --space acme --token-env LINEAR_KEY --private-teams SEC --dry-run --people create --report /tmp/BOX/report.json`,
      `koles koles-entrypoint sh -c 'cat /tmp/BOX/report.json' > ${report}`,
      `koles koles-entrypoint sh -c 'rm -rf /tmp/BOX'`,
    ]);
    expect(JSON.stringify(ran)).not.toContain(TOKEN);
  });
});
