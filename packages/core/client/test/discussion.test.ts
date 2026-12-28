/**
 * The discussion UI's logic without a browser (K3, ADR 0018 §2 and §7): RichText parsing and its safety, mentions,
 * grouping, quotes, the client slots (collection, isolation, a disabled module draws nothing, linkify), the predictors of
 * the core's message commands, and drafts kept next to the cache. The components themselves — `tests/e2e/discussion.spec.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { SyncStore, type ClientEntity, type PredictContext } from '../src/store.ts';
import { collectSlots, linkifyText, messageActionsFor, type LinkifyContext, type SlotContext } from '../src/slots.ts';
import { linkedEntities, parseBlocks, parseInline, parseOptions, safeHref, type Inline } from '../src/discussion/rich-text.tsx';
import { DISCUSSION_PREDICTORS } from '../src/discussion/predictors.ts';
import {
  belongs,
  chronological,
  continuesGroup,
  dayLabel,
  excerpt,
  feedQuery,
  insertMention,
  mentionable,
  mentionMatches,
  mentionQuery,
  mentionsIn,
  rootOf,
  withQuote,
  type DiscussionMessage,
  type MessageData,
} from '../src/discussion/model.ts';

const ALEX = '0199a000-0000-7000-8000-00000000a1e0';
const MARIA = '0199a000-0000-7000-8000-0000000a4a1a';
const BOB = '0199a000-0000-7000-8000-000000000b0b';
const PEOPLE = [
  { id: ALEX, name: 'Alex' },
  { id: MARIA, name: 'Maria Petrova' },
  { id: BOB, name: 'Bob' },
];

const text = (xs: Inline[]): string => xs.map((x) => ('v' in x ? x.v : 'c' in x ? text(x.c) : '')).join('');

describe('RichText: the prototype’s markup, parsed into a tree (never HTML)', () => {
  it('bold, italic, strike, code, links, bare URLs', () => {
    expect(parseInline('**b** _i_ *j* ~~s~~ `c` [site](https://example.com) see https://koles.app/x.')).toEqual([
      { t: 'b', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'i', c: [{ t: 'text', v: 'i' }] },
      { t: 'text', v: ' ' },
      { t: 'i', c: [{ t: 'text', v: 'j' }] },
      { t: 'text', v: ' ' },
      { t: 's', c: [{ t: 'text', v: 's' }] },
      { t: 'text', v: ' ' },
      { t: 'code', v: 'c' },
      { t: 'text', v: ' ' },
      { t: 'link', href: 'https://example.com/', c: [{ t: 'text', v: 'site' }] },
      { t: 'text', v: ' see ' },
      { t: 'link', href: 'https://koles.app/x', c: [{ t: 'text', v: 'https://koles.app/x' }] },
      { t: 'text', v: '.' },
    ]);
    // snake_case and 2*3*4 are not italics; code keeps its markup literally
    expect(parseInline('snake_case_name and 2*3*4')).toEqual([{ t: 'text', v: 'snake_case_name and 2*3*4' }]);
    expect(parseInline('`**not bold**`')).toEqual([{ t: 'code', v: '**not bold**' }]);
  });

  it('blocks: lists, numbered lists, quotes, code fences, gaps', () => {
    const b = parseBlocks('Plan:\n- one\n- **two**\n\n1. first\n2. second\n> quoted _line_\n> more\n```\nconst a = 1;\n```\n\n\nend');
    expect(b.map((x) => x.t)).toEqual(['p', 'ul', 'gap', 'ol', 'quote', 'pre', 'gap', 'p']);
    expect(b[1]).toEqual({ t: 'ul', items: [[{ t: 'text', v: 'one' }], [{ t: 'b', c: [{ t: 'text', v: 'two' }] }]] });
    expect(b[3]).toMatchObject({ t: 'ol', start: 1 });
    expect(b[4]).toMatchObject({ t: 'quote', blocks: [{ t: 'p' }, { t: 'p' }] });
    expect(b[5]).toEqual({ t: 'pre', v: 'const a = 1;' });
  });

  it('is safe: HTML stays text, only http(s)/mailto/same-site links are links', () => {
    const evil = parseInline('<img src=x onerror=alert(1)> [click](javascript:alert(1)) [x](data:text/html,hi) [ok](/acme/m/tasks) [m](mailto:a@b.co)');
    expect(evil.filter((x) => x.t === 'link').map((x) => (x as { href: string }).href)).toEqual(['/acme/m/tasks', 'mailto:a@b.co']);
    expect(text(evil)).toContain('<img src=x onerror=alert(1)>');
    expect(text(evil)).toContain('[click](javascript:alert(1))');
    expect(safeHref('JAVASCRIPT:alert(1)')).toBeNull();
    expect(safeHref('//evil.example/x')).toBeNull();
    expect(safeHref('vbscript:x')).toBeNull();
    // the sign-in screen reads an address and a code from its link: never from a message
    for (const url of ['/login#email=a@b.co&code=123456', '/login', '/LOGIN?add=1', '/x/../login#code=1', '/%6cogin', '/login/']) expect(safeHref(url), url).toBeNull();
    expect(safeHref('/login-team/m/tasks')).toBe('/login-team/m/tasks');
  });

  it('draws only the mentioned people as mentions (by name, longest first)', () => {
    const o = { mentions: [PEOPLE[1]!] };
    expect(parseInline('hi @Maria Petrova and @Bob, and mail@Maria Petrova', o)).toEqual([
      { t: 'text', v: 'hi ' },
      { t: 'mention', id: MARIA, v: '@Maria Petrova' },
      { t: 'text', v: ' and @Bob, and mail@Maria Petrova' },
    ]);
  });
});

const m = (authorId: string, createdAt: string): MessageData => ({ authorId, createdAt, discussionId: 'd', subjectId: null, parentId: null, body: '' });
const msg = (id: string, data: Partial<MessageData>): ClientEntity => ({ id, type: 'core.message', module: 'core', title: '', state: 'open', version: 1, data: { createdAt: '2026-09-28T10:00:00Z', ...data } });

describe('model: grouping, days, mentions, quotes, which messages a feed shows', () => {
  it('groups one author’s messages within 5 minutes on the same day', () => {
    expect(continuesGroup(undefined, m(ALEX, '2026-09-28T10:00:00Z'))).toBe(false);
    expect(continuesGroup(m(ALEX, '2026-09-28T10:00:00Z'), m(ALEX, '2026-09-28T10:04:59Z'))).toBe(true);
    expect(continuesGroup(m(ALEX, '2026-09-28T10:00:00Z'), m(ALEX, '2026-09-28T10:05:01Z'))).toBe(false);
    expect(continuesGroup(m(ALEX, '2026-09-28T10:00:00Z'), m(MARIA, '2026-09-28T10:01:00Z'))).toBe(false);
  });

  it('labels days: Today, Yesterday, then dates', () => {
    const now = new Date(2026, 8, 28, 15, 0).getTime();
    expect(dayLabel(new Date(2026, 8, 28, 9, 0).toISOString(), now)).toBe('Today');
    expect(dayLabel(new Date(2026, 8, 27, 23, 0).toISOString(), now)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 8, 24, 12, 0).toISOString(), now)).toBe('Thursday');
    expect(dayLabel(new Date(2026, 7, 3, 12, 0).toISOString(), now)).toBe('Mon, Aug 3');
    expect(dayLabel(new Date(2025, 7, 4, 12, 0).toISOString(), now)).toBe('Mon, Aug 4, 2025');
  });

  it('offers only people who see the discussion, never the author; finds them by any word; reads @query before the caret', () => {
    expect(mentionable(PEOPLE, null, ALEX).map((p) => p.name)).toEqual(['Maria Petrova', 'Bob']);
    expect(mentionable(PEOPLE, [ALEX, BOB], ALEX).map((p) => p.name)).toEqual(['Bob']);
    expect(mentionMatches(PEOPLE, 'pe').map((p) => p.name)).toEqual(['Maria Petrova']);
    expect(mentionMatches(PEOPLE, '').length).toBe(3);
    expect(mentionQuery('hello @Ma')).toBe('Ma');
    expect(mentionQuery('hello@Ma')).toBeNull();
    expect(mentionQuery('@')).toBe('');
    expect(mentionsIn('ping @Maria Petrova and @Bobby, @Alex', PEOPLE)).toEqual([MARIA, ALEX]);
  });

  it('a picked mention replaces the @query before the caret, keeps the rest, and puts the caret right after it', () => {
    // the caret the composer sets in the same commit — the e2e flake was a caret placed a frame later, after typed keys
    expect(insertMention('Hey @Ma', 7, 'Maria')).toEqual({ text: 'Hey @Maria ', caret: 11 });
    expect(insertMention('Hey @Ma and more', 7, 'Maria Petrova')).toEqual({ text: 'Hey @Maria Petrova  and more', caret: 19 });
    expect(insertMention('@', 1, 'Bob')).toEqual({ text: '@Bob ', caret: 5 });
    // the name is literal text, not a replacement pattern
    expect(insertMention('cc @jo', 6, 'Jo $1 $& Doe')).toEqual({ text: 'cc @Jo $1 $& Doe ', caret: 17 });
    // no @query before the caret: nothing replaced
    expect(insertMention('plain', 5, 'Maria')).toEqual({ text: 'plain', caret: 5 });
  });

  it('writes a quote as a block with the author, drops the quoted message’s own quotes', () => {
    expect(withQuote({ id: 'q', authorId: MARIA, body: '> older\nThe plan is **fine**\nsecond line' }, 'Maria Petrova', 'Agreed')).toBe('> **Maria Petrova**\n> The plan is **fine**\n> second line\n\nAgreed');
    expect(withQuote(null, 'x', 'plain')).toBe('plain');
    expect(excerpt('> **Maria**\n> quoted\nThe _reply_ text')).toBe('The reply text');
  });

  it('a feed reads its root’s slice and keeps the messages of its own discussion, oldest first', () => {
    const d: ClientEntity = { id: 'D', type: 'core.discussion', module: 'core', title: 'x', state: 'open', version: 1, aclRef: 'TASK', data: { subjectId: 'TASK' } };
    expect(rootOf({ discussionId: 'D' }, d, undefined)).toBe('TASK');
    expect(rootOf({ discussionId: 'S' }, { ...d, id: 'S', aclRef: undefined }, undefined)).toBe('S');
    expect(rootOf({ subjectId: 'TASK' }, undefined, { ...d, id: 'TASK', aclRef: 'PROJECT' })).toBe('PROJECT');
    expect(feedQuery('TASK')).toEqual({ type: 'core.message', aclRef: 'TASK' });
    expect(belongs({ discussionId: 'D' }, msg('1', { discussionId: 'D' }))).toBe(true);
    expect(belongs({ discussionId: 'D' }, msg('2', { discussionId: 'OTHER' }))).toBe(false);
    expect(belongs({ subjectId: 'TASK' }, msg('3', { discussionId: null, subjectId: 'TASK' }))).toBe(true);
    expect(belongs({ discussionId: 'D' }, msg('4', { discussionId: 'D', deleted: true }))).toBe(false);
    expect(chronological([msg('b', { createdAt: '2026-09-28T10:00:01Z' }), msg('a', { createdAt: '2026-09-28T10:00:01Z' }), msg('c', { createdAt: '2026-09-28T09:00:00Z' })]).map((x) => x.id)).toEqual(['c', 'a', 'b']);
  });
});

const at = (id: string, min: number, data: Partial<MessageData> = {}, version = 1): ClientEntity => ({
  ...msg(id, { discussionId: 'D', createdAt: `2026-09-28T10:${String(min).padStart(2, '0')}:00Z`, ...data }),
  aclRef: 'D',
  version,
});

/**
 * A store after a reload: an empty cache at a saved cursor; the server's history of discussion D is
 * `m10 … m1` (a minute apart) and `a-tie` (same time as m8, smaller id — older in the page order); pages of 3.
 */
function reloaded(opts: { onPage?: (store: SyncStore, n: number) => void } = {}) {
  const history = [at('m10', 10), at('m9', 9), at('m8', 8), at('a-tie', 8), at('m7', 7), at('m6', 6), at('m5', 5), at('m4', 4), at('m3', 3), at('m2', 2), at('m1', 1)];
  const store = new SyncStore({ accountId: ALEX, tenantId: 't', space: 'acme' });
  store.cursor = 5; // the saved cursor: the stream catches up from here
  let requests = 0;
  store.http = (async (_method: string, path: string) => {
    requests++;
    opts.onPage?.(store, requests);
    const before = new URLSearchParams(path.split('?')[1]).get('before');
    const from = before ? history.findIndex((e) => e.id === before) + 1 : 0;
    const slice = history.slice(from, from + 3);
    return { entities: slice, relations: [], next: from + 3 < history.length ? slice.at(-1)!.id : null };
  }) as SyncStore['http'];
  const q = feedQuery('D');
  const ids = () => store.pageItems(q).map((e) => e.id);
  return { store, q, ids, history, requests: () => requests };
}

describe('a page slice holds only really new messages in its head (SyncStore)', () => {
  it('after a reload the stream’s catch-up of older messages adds no row and no duplicate; an edit of a loaded one updates it in place', async () => {
    const r = reloaded();
    await r.store.loadPage(r.q);
    expect(r.ids()).toEqual(['m10', 'm9', 'm8']);
    // the catch-up replays the whole history (oldest first, as the journal has it), an edit of m9 and one of the unloaded m2
    const replay = r.history.toReversed().map((entity, i) => ({ seq: 6 + i, op: 'upsert' as const, entity }));
    r.store.applyChanges(20, [...replay, { seq: 18, op: 'upsert', entity: at('m9', 9, { body: 'edited' }, 2) }, { seq: 19, op: 'upsert', entity: at('m2', 2, { body: 'edited' }, 2) }]);
    expect(r.ids()).toEqual(['m10', 'm9', 'm8']);
    expect(r.store.pageState(r.q)?.head).toEqual([]);
    expect(r.store.pageItems(r.q)[1]?.data.body).toBe('edited');
    // a message created after the page: on top, once
    r.store.applyChanges(21, [{ seq: 21, op: 'upsert', entity: at('m11', 11) }]);
    r.store.applyChanges(21, [{ seq: 21, op: 'upsert', entity: at('m11', 11) }]);
    expect(r.ids()).toEqual(['m11', 'm10', 'm9', 'm8']);
    // the older ones come with their pages, in order, each once — the tie included, m2 with its edit
    while (r.store.pageState(r.q)?.next !== null) await r.store.loadPage(r.q);
    expect(r.ids()).toEqual(['m11', ...r.history.map((e) => e.id)]);
    expect(new Set(r.ids()).size).toBe(12);
    expect(r.store.visible().get('m2')?.data.body).toBe('edited');
    expect(r.requests()).toBe(4);
  });

  it('a message of the same time as the top: the head takes it only when it is newer in the page order (a larger id)', async () => {
    const r = reloaded();
    await r.store.loadPage(r.q);
    r.store.applyChanges(30, [
      { seq: 29, op: 'upsert', entity: at('m10-a', 10) }, // same time as m10, larger id: newer
      { seq: 30, op: 'upsert', entity: at('m1', 10) }, // same time as m10, smaller id: older — its page brings it
    ]);
    expect(r.ids()).toEqual(['m10-a', 'm10', 'm9', 'm8']);
  });

  it('what the stream brought while the first page was on its way joins the head if it is newer than the page', async () => {
    const r = reloaded({
      onPage: (store, n) => {
        if (n === 1) store.applyChanges(40, [{ seq: 39, op: 'upsert', entity: at('m12', 12) }, { seq: 40, op: 'upsert', entity: at('m3', 3) }]);
      },
    });
    await r.store.loadPage(r.q);
    expect(r.ids()).toEqual(['m12', 'm10', 'm9', 'm8']);
  });

  it('with every page loaded, anything of the slice the stream brings joins it (a widened root, a message without createdAt)', async () => {
    const r = reloaded();
    for (let i = 0; i < 4; i++) await r.store.loadPage(r.q);
    expect(r.store.pageState(r.q)?.next).toBeNull();
    r.store.applyChanges(50, [{ seq: 50, op: 'upsert', entity: at('m0', 0) }]);
    expect(r.ids()[0]).toBe('m0');
    // older pages remain and the place is unknown (no createdAt): the head takes it — a new entity is never lost
    const s = reloaded();
    await s.store.loadPage(s.q);
    const bare = { ...at('x', 0), data: { discussionId: 'D' } };
    s.store.applyChanges(51, [{ seq: 51, op: 'upsert', entity: bare }]);
    expect(s.ids()).toEqual(['x', 'm10', 'm9', 'm8']);
  });
});

describe('client slots (ADR 0018 §7)', () => {
  const task: ClientEntity = { id: 'task-1', type: 'tasks.task', module: 'tasks', title: 'Fix it', state: 'open', version: 1, data: { key: 'WEB-12', aliases: ['OLD-3'] } };
  const ctx: LinkifyContext = { get: (id) => (id === task.id ? task : undefined), entities: (t) => (t === 'tasks.task' ? [task] : []) };
  const tasks = {
    name: 'tasks',
    slots: {
      linkify: [{ pattern: /\b[A-Z][A-Z0-9]{0,9}-\d{1,7}\b/, resolve: (k: string, c: LinkifyContext) => c.entities('tasks.task').find((e) => e.data.key === k || (e.data.aliases as string[]).includes(k))?.id ?? null }],
      cards: { 'tasks.task': () => null },
      messageActions: () => [{ id: 'create-task', title: 'Create task from message', command: 'tasks.task.create', run: () => undefined }],
    },
  };

  it('linkify turns a key into a link to the object — an unknown key stays text; overlapping and throwing rules are harmless', () => {
    const slots = collectSlots([tasks, { name: 'boom', slots: { linkify: [{ pattern: /WEB/, resolve: () => { throw new Error('boom'); } }] } }]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(linkifyText('see WEB-12, OLD-3 and NOPE-1', slots.linkify, ctx)).toEqual(['see ', { text: 'WEB-12', id: 'task-1', module: 'tasks' }, ', ', { text: 'OLD-3', id: 'task-1', module: 'tasks' }, ' and NOPE-1']);
    err.mockRestore();
    const blocks = parseBlocks('**WEB-12** and `WEB-12` in code', parseOptions([], slots.linkify, ctx));
    expect(linkedEntities(blocks)).toEqual([{ id: 'task-1', module: 'tasks' }]);
    expect(JSON.stringify(blocks)).toContain('{"t":"code","v":"WEB-12"}'); // code is never linkified
  });

  it('a disabled module draws nothing: only the modules passed in (the enabled ones) contribute', () => {
    const on = collectSlots([tasks]);
    const off = collectSlots([]);
    expect(on.cards.has('tasks.task')).toBe(true);
    expect(off.cards.size + off.linkify.length + off.messageActions.length).toBe(0);
    expect(linkifyText('WEB-12', off.linkify, ctx)).toEqual(['WEB-12']);
  });

  it('messageActions: an item whose command the person may not run is hidden; a throwing module gives none, the others stay', () => {
    const broken = { name: 'broken', slots: { messageActions: () => { throw new Error('nope'); } } };
    const slots = collectSlots([broken, tasks]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const message = { id: 'm', body: 'x', authorId: ALEX } as DiscussionMessage;
    const sctx = {} as SlotContext;
    expect(messageActionsFor(slots, message, sctx, () => true).map((a) => `${a.module}:${a.id}`)).toEqual(['tasks:create-task']);
    expect(messageActionsFor(slots, message, sctx, () => false)).toEqual([]);
    expect(err).toHaveBeenCalledTimes(2); // once per call: the broken module is logged, not thrown
    err.mockRestore();
  });

  it('the first module declaring a card for a type draws it', () => {
    const slots = collectSlots([{ name: 'a', slots: { cards: { 'x.y': () => 'a' } } }, { name: 'b', slots: { cards: { 'x.y': () => 'b' } } }]);
    expect(slots.cards.get('x.y')?.module).toBe('a');
  });
});

describe('predictors of the core’s message commands (optimistic, ADR 0004)', () => {
  const now = '2026-09-28T12:00:00.000Z';
  const held = new Map<string, ClientEntity>();
  const ctx: PredictContext = { get: (id) => held.get(id), actorId: ALEX, now };
  const disc: ClientEntity = { id: 'D', type: 'core.discussion', module: 'core', title: 'Design', state: 'open', version: 3, data: { subjectId: null, audience: null } };
  const bound: ClientEntity = { id: 'B', type: 'core.discussion', module: 'core', title: 'Task', state: 'open', version: 1, aclRef: 'T', data: { subjectId: 'T', parentModule: 'tasks' } };
  held.set('D', disc);
  held.set('B', bound);
  const P = DISCUSSION_PREDICTORS;

  it('post: the message under its discussion’s root, by me, now; a reply bumps its thread', () => {
    const [p] = P['core.message.post']!({ id: 'M1', discussionId: 'D', body: 'Hello **there**', mentions: [MARIA] }, ctx);
    expect(p).toMatchObject({ op: 'upsert', entity: { id: 'M1', type: 'core.message', aclRef: 'D', title: 'Hello **there**', data: { discussionId: 'D', authorId: ALEX, createdAt: now, body: 'Hello **there**', mentions: [MARIA], parentId: null, reactions: {} } } });
    const onTask = P['core.message.post']!({ id: 'M2', discussionId: 'B', body: 'x' }, ctx)[0]!;
    expect(onTask.op === 'upsert' && onTask.entity).toMatchObject({ aclRef: 'T', data: { subjectId: 'T', parentModule: 'tasks' } });
    const bySubject = P['core.message.post']!({ id: 'M3', subjectId: 'T', body: 'first' }, ctx)[0]!;
    expect(bySubject.op === 'upsert' && bySubject.entity).toMatchObject({ aclRef: 'T', data: { discussionId: null, subjectId: 'T' } });
    held.set('M1', (p as { entity: ClientEntity }).entity);
    const reply = P['core.message.post']!({ id: 'R1', discussionId: 'D', body: 'reply', parentId: 'M1' }, ctx);
    expect(reply.map((x) => (x.op === 'upsert' ? `${x.entity.id}:${String(x.entity.data.replyCount)}` : x.id))).toEqual(['R1:0', 'M1:1']);
    expect(P['core.message.post']!({ discussionId: 'D', body: 'no id' }, ctx)).toEqual([]);
  });

  it('react / unreact flip my reaction; edit marks edited; delete removes it and un-bumps its thread', () => {
    const r = P['core.message.react']!({ id: 'M1', emoji: '👍' }, ctx)[0]!;
    expect(r.op === 'upsert' && r.entity.data.reactions).toEqual({ '👍': [ALEX] });
    held.set('M1', (r as { entity: ClientEntity }).entity);
    const u = P['core.message.unreact']!({ id: 'M1', emoji: '👍' }, ctx)[0]!;
    expect(u.op === 'upsert' && u.entity.data.reactions).toEqual({});
    const e = P['core.message.edit']!({ id: 'M1', body: 'Hello again', mentions: [] }, ctx)[0]!;
    expect(e.op === 'upsert' && e.entity).toMatchObject({ title: 'Hello again', data: { body: 'Hello again', editedAt: now, mentions: [] } });
    held.set('R1', { id: 'R1', type: 'core.message', module: 'core', title: 'reply', state: 'open', version: 1, data: { parentId: 'M1' } });
    held.set('M1', { ...held.get('M1')!, data: { ...held.get('M1')!.data, replyCount: 1 } });
    expect(P['core.message.delete']!({ id: 'R1' }, ctx).map((x) => (x.op === 'delete' ? `-${x.id}` : `${x.entity.id}:${String(x.entity.data.replyCount)}`))).toEqual(['-R1', 'M1:0']);
  });

  it('a standalone discussion appears at once, its audience with me in it', () => {
    const [d] = P['core.discussion.create']!({ id: 'N', title: 'Launch', audience: [MARIA] }, ctx);
    expect(d).toMatchObject({ op: 'upsert', entity: { id: 'N', type: 'core.discussion', title: 'Launch', data: { audience: [ALEX, MARIA].toSorted(), subjectId: null, messageCount: 0 } } });
    expect(P['core.discussion.create']!({ id: 'N', subjectId: 'T' }, ctx)).toEqual([]);
  });

  it('the store shows a predicted message in its feed slice before the server answers', () => {
    const store = new SyncStore({ accountId: ALEX, tenantId: 't', space: 'acme' });
    store.applyChanges(1, [{ seq: 1, op: 'upsert', entity: disc }]);
    store.pending.push({ key: 'k', command: 'core.message.post', input: { id: 'M9', discussionId: 'D', body: 'optimistic' }, at: Date.now(), status: 'queued' });
    store.registerPredictors({}); // any change re-derives the visible set
    expect(store.pageItems(feedQuery('D')).map((x) => x.id)).toEqual(['M9']);
    expect(store.isPending('M9')).toBe(true);
  });
});

describe('drafts live next to the cache (SyncStore.getLocal / setLocal)', () => {
  it('keeps a value per key and forgets it on undefined (in memory before IndexedDB is open)', async () => {
    const store = new SyncStore({ accountId: ALEX, tenantId: 't', space: 'acme' });
    await store.setLocal('draft:D', { text: 'half-written' });
    expect(await store.getLocal('draft:D')).toEqual({ text: 'half-written' });
    expect(await store.getLocal('draft:other')).toBeUndefined();
    await store.setLocal('draft:D', undefined);
    expect(await store.getLocal('draft:D')).toBeUndefined();
  });
});

describe('slots.discussionSeen (T1, D31): a discussion read to its end tells the modules that keep a reading state', () => {
  it('the wait runs only at the bottom, with the tab visible, for a newest message not told yet', async () => {
    const { armsSeen, SEEN_DWELL_MS } = await import('../src/discussion/feed.tsx');
    const base = { wants: true, newestAt: '2026-09-29T10:00:00.000Z', atBottom: true, visible: true, told: null };
    expect(SEEN_DWELL_MS).toBe(4000);
    expect(armsSeen(base)).toBe(true);
    expect(armsSeen({ ...base, atBottom: false })).toBe(false);
    expect(armsSeen({ ...base, visible: false })).toBe(false);
    expect(armsSeen({ ...base, wants: false })).toBe(false);
    expect(armsSeen({ ...base, newestAt: null })).toBe(false);
    expect(armsSeen({ ...base, told: base.newestAt })).toBe(false); // told once per newest message
    expect(armsSeen({ ...base, told: '2026-09-29T09:00:00.000Z' })).toBe(true); // a new message: again
  });

  it('every enabled module’s slot is told; one that throws is isolated; `discussionViews` maps a type to its module', async () => {
    const { tellDiscussionSeen } = await import('../src/slots.ts');
    const got: string[] = [];
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const slots = collectSlots([
      { name: 'boom', slots: { discussionSeen: () => { throw new Error('boom'); } } },
      { name: 'messenger', slots: { discussionSeen: (s) => got.push(`${s.discussionId}:${s.subjectId}:${s.lastMessageAt}`) } },
      { name: 'tasks', slots: { discussionViews: ['tasks.task', 'tasks.cycle'] } },
      { name: 'other', slots: { discussionViews: ['tasks.task'] } },
    ]);
    tellDiscussionSeen(slots, { discussionId: 'd', subjectId: 's', lastMessageAt: 't' });
    expect(got).toEqual(['d:s:t']);
    expect(err).toHaveBeenCalledOnce();
    err.mockRestore();
    expect([...slots.discussionViews]).toEqual([['tasks.task', 'tasks'], ['tasks.cycle', 'tasks']]);
    expect(collectSlots([]).discussionSeen).toEqual([]);
  });
});
