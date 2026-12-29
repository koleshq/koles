/** Synthetic exports in the shape of the real ones: a Slack workspace of six people, a Linear workspace as CSV and as its API. */
import { crc32, deflateRawSync } from 'node:zlib';

/** A zip with the entries as given: deflated, or stored for the ones in `stored`. */
export function zipOf(files: Record<string, string | Buffer | object>, o: { stored?: readonly string[]; lie?: (name: string) => number | undefined; zip64?: boolean } = {}): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, v] of Object.entries(files)) {
    const data = Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v));
    const store = o.stored?.includes(name);
    const packed = store ? data : deflateRawSync(data);
    const n = Buffer.from(name);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0);
    h.writeUInt16LE(0x800, 2);
    h.writeUInt16LE(store ? 0 : 8, 4);
    h.writeUInt32LE(crc32(data), 10);
    h.writeUInt32LE(packed.length, 14);
    h.writeUInt32LE(o.lie?.(name) ?? data.length, 18);
    h.writeUInt16LE(n.length, 22);
    local.push(Buffer.from('PK\x03\x04', 'latin1'), h, n, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), h, tail, n);
    at += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  if (o.zip64) {
    // as in an export of over 65 535 files: the numbers are in a record of their own, and the old one says to look there
    const [r, l, e] = [Buffer.alloc(56), Buffer.alloc(20), Buffer.alloc(22, 0xff)];
    r.write('PK\x06\x06', 0, 'latin1');
    r.writeBigUInt64LE(44n, 4);
    r.writeBigUInt64LE(BigInt(Object.keys(files).length), 24);
    r.writeBigUInt64LE(BigInt(Object.keys(files).length), 32);
    r.writeBigUInt64LE(BigInt(dir.length), 40);
    r.writeBigUInt64LE(BigInt(at), 48);
    l.write('PK\x06\x07', 0, 'latin1');
    l.writeBigUInt64LE(BigInt(at + dir.length), 8);
    l.writeUInt32LE(1, 16);
    e.write('PK\x05\x06', 0, 'latin1');
    e.writeUInt16LE(0, 20);
    return Buffer.concat([...local, dir, r, l, e]);
  }
  const end = Buffer.alloc(18);
  end.writeUInt16LE(Object.keys(files).length, 4);
  end.writeUInt16LE(Object.keys(files).length, 6);
  end.writeUInt32LE(dir.length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...local, dir, Buffer.from('PK\x05\x06', 'latin1'), end]);
}

/* ------------------------------------------------------------------ Slack */

const user = (id: string, name: string, more: object = {}) => ({ id, team_id: 'T0ACME', name: name.split(' ')[0]!.toLowerCase(), deleted: false, is_bot: false, profile: { real_name: name, display_name: '', email: `${name.split(' ')[0]!.toLowerCase()}@acme.test` }, ...more });
const T0 = 1_700_000_000;
export const ts = (n: number) => `${T0 + n * 60}.000${100 + (n % 100)}`;
const msg = (n: number, u: string, text: string, more: object = {}) => ({ type: 'message', user: u, text, ts: ts(n), team: 'T0ACME', ...more });
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const file = (id: string, name: string, more: object = {}) => ({ id, name, title: name, mimetype: 'image/png', filetype: 'png', size: PNG.length, mode: 'hosted', user: 'U1', url_private_download: `https://files.slack.com/files-pri/T0ACME-${id}/download/${name}?t=xoxe-secret`, ...more });

/**
 * Six people (one deactivated, one guest, one with an account already), an app and Slackbot; #general (is in Koles already),
 * #dev, the archived #old, a private #board, a group DM and two DMs, one of them with the person who left.
 */
export function slackFiles(): Record<string, string | Buffer | object> {
  return {
    'users.json': [
      user('U1', 'Alex Kim'),
      user('U2', 'Nina Park'),
      user('U3', 'Omar Diaz'),
      user('U4', 'Lena Gone', { deleted: true }),
      user('U5', 'Gus Guest', { is_restricted: true }),
      user('U6', 'Zoe NoMail', { profile: { real_name: 'Zoe NoMail' } }),
      user('B1', 'Build Bot', { is_bot: true }),
      { id: 'USLACKBOT', team_id: 'T0ACME', name: 'slackbot', profile: { real_name: 'Slackbot' } },
    ],
    'channels.json': [
      { id: 'C1', name: 'general', creator: 'U1', members: ['U1', 'U2', 'U3', 'U5'], topic: { value: 'All of us' }, is_archived: false },
      { id: 'C2', name: 'dev', creator: 'U2', members: ['U2', 'U3', 'U4'], topic: { value: '' }, purpose: { value: 'Code &amp; <https://ci.example|builds>' }, pins: [{ id: ts(1), type: 'C', user: 'U2' }] },
      { id: 'C3', name: 'old', creator: 'U4', members: ['U2'], is_archived: true },
    ],
    'groups.json': [{ id: 'G1', name: 'board', creator: 'U2', members: ['U2', 'U3'] }],
    'mpims.json': [{ id: 'M1', name: 'mpdm-alex--nina--omar-1', members: ['U1', 'U2', 'U3'] }],
    'dms.json': [{ id: 'D1', members: ['U1', 'U2'] }, { id: 'D2', members: ['U1', 'U4'] }],
    'integration_logs.json': [{ service_id: '1', user_id: 'U1' }],
    'general/2023-11-14.json': [
      msg(1, 'U1', 'Welcome <@U2> and <@U4>! See <https://acme.example/handbook|the handbook> &amp; <#C2|dev>', { reactions: [{ name: 'tada', users: ['U2', 'U3', 'U4'], count: 4 }, { name: '+1::skin-tone-2', users: ['U2'], count: 1 }, { name: '+1', users: ['U2', 'U3'], count: 2 }] }),
      msg(2, 'U3', '<@U3> has joined the channel', { subtype: 'channel_join' }),
      msg(3, 'U4', 'I leave a note here'),
      { type: 'message', subtype: 'bot_message', bot_id: 'B1', username: 'Build Bot', text: '', ts: ts(4), attachments: [{ title: 'Build 7', title_link: 'https://ci.example/7', text: 'passed' }] },
    ],
    'general/2023-11-15.json': [
      msg(1500, 'U2', 'fixed', { edited: { user: 'U2', ts: ts(1501) }, blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'fixed', style: { bold: true } }, { type: 'text', text: ' see ' }, { type: 'link', url: 'https://git.example/pr/1' }] }] }] }),
    ],
    'dev/2023-11-14.json': [
      msg(1, 'U2', 'Release plan', { thread_ts: ts(1), reply_count: 3, reply_users: ['U3'] }),
      msg(2, 'U3', 'I take the *backend*', { thread_ts: ts(1), parent_user_id: 'U2' }),
      msg(3, 'U4', 'and I the tests', { thread_ts: ts(1), parent_user_id: 'U2' }),
      msg(4, 'U3', 'an answer to something gone', { thread_ts: ts(-50) }),
      { type: 'message', subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.', ts: ts(5), thread_ts: ts(5), reply_count: 1 },
      msg(6, 'U2', 'still here', { thread_ts: ts(5) }),
      msg(7, 'U2', 'the design', { files: [file('F1', 'design.png'), file('F2', 'later.png'), file('F3', 'gone.png', { mode: 'tombstone' }), { id: 'F4', title: 'Plan', mode: 'external', is_external: true, external_type: 'gdrive', url_private: 'https://docs.example/plan' }] }),
      msg(8, 'U2', '<https://blog.example/post>', { attachments: [{ from_url: 'https://blog.example/post', title: 'A post', service_name: 'Blog', text: 'words' }] }),
      msg(9, 'U3', `${'long '.repeat(2500)}end`),
    ],
    // a second day: a reply to a root of the day before, and it is broadcast to the channel
    'dev/2023-11-15.json': [msg(1441, 'U2', 'shipped', { subtype: 'thread_broadcast', thread_ts: ts(1) }), msg(1442, 'U2', '', {})],
    'old/2023-11-14.json': [msg(1, 'U4', 'the first message of the company')],
    'board/2023-11-14.json': [msg(1, 'U2', 'only for <@U3>, not for <@U1>')],
    'mpdm-alex--nina--omar-1/2023-11-14.json': [msg(1, 'U1', 'the three of us')],
    'D1/2023-11-14.json': [msg(1, 'U1', 'hi Nina'), msg(2, 'U2', 'hi')],
    'D2/2023-11-14.json': [msg(1, 'U4', 'bye'), msg(2, 'U1', 'bye!')],
    '__uploads/F1/design.png': PNG,
  };
}

/* ------------------------------------------------------------------ Linear */

const COLUMNS = ['ID', 'Team', 'Title', 'Description', 'Status', 'Estimate', 'Priority', 'Project ID', 'Project', 'Creator', 'Assignee', 'Labels', 'Cycle Number', 'Cycle Name', 'Cycle Start', 'Cycle End', 'Created', 'Updated', 'Started', 'Triaged', 'Completed', 'Canceled', 'Archived', 'Due Date', 'Parent issue', 'Initiatives', 'Project Milestone ID', 'Project Milestone', 'SLA Status'];
const q = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
export function linearCsv(rows: ReadonlyArray<Record<string, string>> = LINEAR_ROWS): string {
  return [COLUMNS, ...rows.map((r) => COLUMNS.map((c) => r[c] ?? ''))].map((r) => r.map(q).join(',')).join('\r\n');
}
const eng = (n: number, Title: string, more: Record<string, string> = {}) => ({ ID: `ENG-${n}`, Team: 'Engineering', Title, Status: 'Todo', Priority: 'No priority', Creator: 'nina@acme.test', Created: `2024-03-${String(n % 28 || 28).padStart(2, '0')}T10:00:00.000Z`, ...more });
export const LINEAR_ROWS: ReadonlyArray<Record<string, string>> = [
  eng(1, 'Sign-in, "magic" links', { Description: 'Steps:\n\n1. open\n2. click, wait', Status: 'Done', Priority: 'High', Estimate: '3', Assignee: 'omar@acme.test', Labels: 'Bug, Auth', Project: 'Launch', Started: '2024-03-02T10:00:00.000Z', Completed: '2024-03-04T10:00:00.000Z' }),
  eng(2, 'Letters', { Status: 'In QA', Started: '2024-03-03T10:00:00.000Z', Priority: 'Urgent', Estimate: '4', 'Parent issue': 'ENG-1', 'Cycle Number': '7', 'Due Date': '2024-04-01' }),
  eng(3, 'Third level', { 'Parent issue': 'ENG-2' }),
  eng(4, 'Fourth level', { 'Parent issue': 'ENG-3' }),
  eng(7, 'Not now', { Status: 'Canceled', Canceled: '2024-03-08T10:00:00.000Z', Assignee: 'Lena Gone', 'Project Milestone': 'Beta' }),
  { ...eng(9, 'A page'), ID: 'DESIGN1-9', Team: 'Design', 'Parent issue': 'ENG-1', Description: '![shot](https://uploads.linear.app/a/b/shot.png)' },
  eng(10, 'No id', { ID: '' }),
];

const u = (id: string) => ({ id });
/** The API of Linear, as far as the importer asks it: pages of two, whatever size is asked for. */
export function linearApi(token: string) {
  const issue = (n: number, title: string, more: object = {}) => ({ id: `i${n}`, identifier: `ENG-${n}`, previousIdentifiers: [], title, description: null, priority: 0, estimate: null, dueDate: null, createdAt: `2024-03-0${n}T10:00:00.000Z`, completedAt: null, trashed: null, labelIds: [], botActor: null, externalUserCreator: null, team: u('t1'), state: { name: 'Todo' }, assignee: null, creator: u('u2'), parent: null, project: null, projectMilestone: null, cycle: null, ...more });
  const rel = (id: string, type: string, a: number, b: number) => ({ id, type, issue: u(`i${a}`), relatedIssue: u(`i${b}`) });
  const comment = (id: string, issueId: string | null, body: string, more: object = {}) => ({ id, body, createdAt: '2024-03-05T10:00:00.000Z', editedAt: null, issueId, parentId: null, user: u('u2'), botActor: null, externalUser: null, reactions: [], ...more });
  const data: Record<string, unknown[]> = {
    users: [
      { id: 'u1', name: 'Alex Kim', displayName: 'alex', email: 'alex@acme.test', active: true, app: false, guest: false },
      { id: 'u2', name: 'Nina Park', displayName: 'nina', email: 'nina@acme.test', active: true, app: false, guest: false },
      { id: 'u4', name: 'Lena Gone', displayName: 'lena', email: 'lena@acme.test', active: false, app: false, guest: false },
      { id: 'u9', name: 'GitHub', displayName: 'github', email: 'x@linear.linear.app', active: true, app: true, guest: false },
    ],
    teams: [{ id: 't1', key: 'ENG', name: 'Engineering', visibility: 'public' }, { id: 't2', key: 'SEC', name: 'Security', visibility: 'private' }],
    workflowStates: [['Triage', 'triage'], ['Todo', 'unstarted'], ['Doing', 'started'], ['Done', 'completed']].flatMap(([name, type], position) => ['t1', 't2'].map((t) => ({ id: `${t}${name}`, name, type, position, team: u(t) }))),
    issueLabels: [{ id: 'l1', name: 'Bug', parent: { name: 'Type' } }],
    issues: [
      issue(1, 'Sign-in', { labelIds: ['l1'], assignee: u('u1'), description: 'See ![shot](https://uploads.linear.app/w/f1/shot.png)', state: { name: 'Doing' } }),
      issue(2, 'Moved here', { previousIdentifiers: ['OPS-5'], parent: { identifier: 'ENG-1' } }),
      issue(3, 'By an application', { creator: null, botActor: { name: 'GitHub' }, project: { name: 'Launch' }, cycle: { number: 3, name: null } }),
      issue(4, 'In the trash', { trashed: true }),
      issue(5, 'A hole', { identifier: 'SEC-1', team: u('t2'), state: { name: 'Done' }, completedAt: '2024-03-06T10:00:00.000Z' }),
    ],
    comments: [
      comment('c2', 'i1', 'a reply', { parentId: 'c1', user: u('u4'), createdAt: '2024-03-04T10:00:00.000Z' }),
      comment('c1', 'i1', 'Looks **good**', { reactions: [{ emoji: 'eyes', user: u('u1') }, { emoji: '+1', user: u('u4') }] }),
      comment('c3', 'i4', 'on a trashed one'),
      comment('c4', null, 'on a project'),
      comment('c5', 'i3', 'from GitHub', { user: null, botActor: { name: 'GitHub' } }),
    ],
    issueRelations: [rel('r1', 'blocks', 1, 2), rel('r2', 'blocks', 2, 3), rel('r3', 'blocks', 3, 1), rel('r4', 'related', 1, 3), rel('r5', 'similar', 1, 2), rel('r6', 'duplicate', 3, 4)],
    attachments: [{ id: 'a1', title: 'PR 12', url: 'https://git.example/pr/12', issue: u('i1') }],
    initiatives: [{ id: 'n1' }],
    documents: [],
  };
  /** Who is in a private team, by its id. */
  const members: Record<string, string[]> = {};
  const asked: string[] = [];
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(init.body as string) as { query: string; variables: { after: string | null; id?: string } };
    asked.push(url);
    if (new Headers(init.headers).get('authorization') !== token) return Promise.resolve(Response.json({ errors: [{ message: 'no', extensions: { code: 'AUTHENTICATION_ERROR' } }] }, { status: 401 }));
    if (asked.length === 2) return Promise.resolve(Response.json({ errors: [{ message: 'slow down', extensions: { code: 'RATELIMITED' } }] }, { status: 400 }));
    const name = /\{ (\w+)\(/.exec(query)![1]!;
    if (name === 'team') return Promise.resolve(Response.json({ data: { team: { members: { nodes: (members[variables.id!] ?? ['u2']).map(u), pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    const from = Number(variables.after ?? 0);
    const all = data[name]!;
    return Promise.resolve(Response.json({ data: { [name]: { nodes: all.slice(from, from + 2), pageInfo: { hasNextPage: from + 2 < all.length, endCursor: String(from + 2) } } } }));
  };
  return { data, members, asked, fetch };
}
