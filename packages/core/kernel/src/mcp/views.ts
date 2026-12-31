/**
 * Ready-made reads (ADR 0024): a work item, a board, a thread, the digest. One call instead of three or four, a short text for
 * the model and the same facts as data for a widget. Everything goes through `page()` — the caller's visibility, modules and
 * field classes — and what a field is called comes from the module's `agent` section, never from here. A field closed in the
 * space is simply not there; a section that would need it is left out.
 */
import { z } from 'zod';
import { as, CORE_ROLE } from '../db.ts';
import { page, type PageQuery } from '../graph.ts';
import { UnknownField } from '../kernel.ts';
import { spacePathOf } from '../spaces.ts';
import type { ClientEntity } from '../sync.ts';
import { auditPersonal, badInput, dayIn, inSpace, myZone, people, tool, View, type Call, type Tool } from './call.ts';
import { Unavailable } from './errors.ts';
import type { Json } from './schema.ts';
import { clean, isUuid } from './shape.ts';

const CONTAINERS = 200;
const BOARD = { dflt: 50, max: 100, over: 10 } as const;
const REPLIES = 50;
const AHEAD_DAYS = 7;
const DIGEST = { inbox: 50, shown: 10, tasks: 20, unread: 200 } as const;

/* ------------------------------------------------------------------ shared */

const read = (c: Call, q: Omit<PageQuery, 'modules'>) => page(c.k, c.who.tenantId, c.who.actorId, { ...q, modules: c.grant.modules });
/** A page, or null where a field it filters by is closed here or no object has it. */
const readIf = async (c: Call, q: Omit<PageQuery, 'modules'>) => {
  try {
    return await read(c, q);
  } catch (e) {
    if (e instanceof UnknownField) return null;
    throw e;
  }
};
const text = (v: unknown): string | null => (typeof v === 'string' && v ? clean(v) : null);
const same = (a: string | null, b: string) => a?.toLowerCase() === b.trim().toLowerCase();
const count = (n: number, more?: boolean) => `${n}${more ? '+' : ''}`;
const line = (s: string, max: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};
const id = (v: unknown): string | null => (isUuid(v) ? v : null);

/** Lines up to the size of an answer; the rest is counted, not lost silently. */
function fitLines(c: Call, lines: string[]): string {
  const room = c.maxChars - 200;
  let used = 0;
  let n = 0;
  while (n < lines.length && (used += lines[n]!.length + 1) <= room) n++;
  if (n === lines.length) return lines.join('\n');
  if (!n) return `${lines[0]!.slice(0, room)}…`;
  return [...lines.slice(0, n), `(${lines.length - n} more lines do not fit: narrow the request)`].join('\n');
}

const homeOf = (c: Call): Promise<{ url: string; name: string }> =>
  inSpace(c, async (tx) => {
    await as(tx, CORE_ROLE);
    const t = (await tx.query(`select slug, name from core.tenant where id = $1`, [c.who.tenantId])).rows[0] as { slug: string; name: string };
    return { url: `${c.k.publicUrl}${spacePathOf(t.slug)}`, name: clean(t.name) };
  });

/** Personal fields that went into a view are journalled like in any answer (D63). */
const audited = (c: Call, entities: ClientEntity[], fields: ReadonlyArray<string | undefined>) =>
  auditPersonal(
    c,
    entities.map((e) => ({ entityId: e.id, fields: fields.filter((f): f is string => !!f && c.cat.classes.classOf(e.type, f) !== 'public' && e.data?.[f] !== null && e.data?.[f] !== undefined) })),
  );

/* ------------------------------------------------------------------ work items */

type Work = NonNullable<Call['cat']['agent']['work']>;
const workOf = (c: Call): Work => {
  const w = c.cat.agent.work;
  if (!w) throw new Unavailable('not_available');
  return w;
};

interface Item {
  id: string;
  key: string | null;
  title: string;
  category: string | null;
  priority: string | null;
  assigneeId: string | null;
  start: string | null;
  due: string | null;
  over: boolean;
  projectId: string | null;
  url: string;
}
const itemOf = (w: Work, home: string, e: ClientEntity): Item => {
  const get = (f: string | undefined) => (f ? text(e.data?.[f]) : null);
  const key = get(w.fields.key);
  return {
    id: e.id,
    key,
    title: clean(e.title),
    category: get(w.fields.category),
    priority: get(w.fields.priority),
    assigneeId: id(e.data?.[w.fields.assignee]),
    start: get(w.fields.start),
    due: get(w.fields.due),
    over: e.state !== 'open',
    projectId: id(e.data?.[w.fields.container]),
    url: `${home}${w.path.replace('{key}', encodeURIComponent(key ?? e.id))}`,
  };
};
const itemFields = (w: Work) => [w.fields.key, w.fields.category, w.fields.priority, w.fields.assignee, w.fields.start, w.fields.due, w.fields.container];

const titleOf = (w: Work, category: string | null) => w.categories.find((x) => x.id === category)?.title ?? category;
/** `WEB-12 Fix login · In progress · high · Maria · due 2026-12-30 (overdue) · <id>` */
const itemLine = (w: Work, i: Item, names: Record<string, string>, today: string) =>
  [`${i.key ?? 'item'} ${line(i.title, 200)}`, titleOf(w, i.category), i.priority, i.assigneeId && (names[i.assigneeId] ?? 'someone'), i.due && `due ${i.due}${!i.over && i.due < today ? ' (overdue)' : ''}`, i.id].filter(Boolean).join(' · ');

/** What a widget may offer: the commands and the fields of them this caller has. */
function actions(c: Call, w: Work) {
  const props = (name: string) => (c.cat.commands.get(name)?.input as { properties?: Json } | undefined)?.properties ?? {};
  const up = props(w.update);
  const make = props(w.create);
  const offered = { category: w.fields.category, priority: w.fields.priority, assignee: w.fields.assignee };
  return {
    update: c.cat.commands.has(w.update) ? { command: w.update, fields: Object.fromEntries(Object.entries(offered).filter(([, f]) => f in up)) } : null,
    create: c.cat.commands.has(w.create) && w.fields.container in make ? { command: w.create, container: w.fields.container, ...(w.fields.source && w.fields.source in make && { source: w.fields.source }) } : null,
  };
}
const words = (w: Work) => ({ categories: w.categories, priorities: w.priorities });

const projectsOf = async (c: Call, w: Work) =>
  (await read(c, { type: w.container, where: { state: 'open' }, limit: CONTAINERS })).entities.map((e) => ({ id: e.id, key: text(e.data?.[w.containerKey]), name: clean(e.title) })).toSorted((a, b) => a.name.localeCompare(b.name));
type Project = Awaited<ReturnType<typeof projectsOf>>[number];

/** One item by its id, its key or an older key. */
async function find(c: Call, w: Work, ref: string): Promise<ClientEntity | undefined> {
  const given: unknown = ref; // else the type guard leaves nothing of a string that is no uuid
  if (isUuid(given)) return (await read(c, { type: w.type, ids: [ref], limit: 1 })).entities[0];
  const key = ref.trim().toUpperCase();
  const now = await readIf(c, { type: w.type, where: { [w.fields.key]: key }, limit: 1 });
  if (now?.entities[0] || !w.fields.aliases) return now?.entities[0];
  return (await readIf(c, { type: w.type, where: { [w.fields.aliases]: { has: key } }, limit: 1 }))?.entities[0];
}

const task = tool({
  title: 'Koles: open a task',
  description: 'One task by key (WEB-12) or id: status, priority, assignee, dates, description, link.',
  needs: ['read'],
  widget: 'task',
  when: (cat) => !!cat.agent.work,
  input: z.object({ task: z.string().min(1).max(100) }),
  run: async (c, i) => {
    const w = workOf(c);
    c.note.names = [w.type];
    const e = await find(c, w, i.task);
    if (!e) throw badInput('no such task: search for it with koles_query');
    const home = await homeOf(c);
    const item = itemOf(w, home.url, e);
    const project = item.projectId ? (await read(c, { type: w.container, ids: [item.projectId], limit: 1 })).entities[0] : undefined;
    const description = text(e.data?.[w.fields.description]);
    await audited(c, [e], [...itemFields(w), w.fields.description]);
    const names = (await people(c, [item.assigneeId, c.who.actorId])) ?? {};
    const today = dayIn(await myZone(c));
    const lines = [itemLine(w, item, names, today), ...(project ? [`Project: ${clean(project.title)} · ${project.id}`] : []), ...(item.start ? [`Starts: ${item.start}`] : []), item.url];
    const room = Math.max(500, c.maxChars - lines.join('\n').length - 400);
    // a part of the text with a version would pass for the whole when it is written back
    const whole = !description || description.length <= room;
    lines.splice(-1, 0, whole ? `Version: ${e.version}` : `The description is cut here: ${room} of ${description.length} characters. Do not write it back: the rest would be lost.`);
    if (description) lines.push('', whole ? description : `${description.slice(0, room)}…`);
    return new View(lines.join('\n'), {
      item: { ...item, version: whole ? e.version : null, description: description?.slice(0, room) ?? null },
      project: project ? { id: project.id, name: clean(project.title) } : null,
      people: names,
      me: c.who.actorId,
      today,
      ...words(w),
      can: actions(c, w),
    });
  },
});

const board = tool({
  title: 'Koles: board',
  description: 'Tasks by status. `project`: key, name or id; `assignee`: "me", "none" or a name; `status`: "open" (default), "all" or one status. More filters: koles_query.',
  needs: ['read'],
  widget: 'board',
  when: (cat) => !!cat.agent.work,
  input: z.object({ project: z.string().max(200).optional(), assignee: z.string().max(200).optional(), status: z.string().max(40).optional(), priority: z.string().max(40).optional(), limit: z.number().int().min(1).max(BOARD.max).optional() }),
  run: async (c, i) => {
    const w = workOf(c);
    c.note.names = [w.type];
    let project: Project | undefined;
    if (i.project) {
      const all = await projectsOf(c, w);
      project = all.find((p) => same(p.id, i.project!) || same(p.key, i.project!)) ?? all.find((p) => same(p.name, i.project!));
      if (!project) throw badInput(`no such project; there are: ${line(all.map((p) => `${p.name}${p.key ? ` (${p.key})` : ''}`).join(', '), 600) || 'none'}`);
    }
    const where: NonNullable<PageQuery['where']> = {};
    if (project) where[w.fields.container] = project.id;
    if (i.assignee) where[w.fields.assignee] = i.assignee === 'none' ? null : i.assignee === 'me' ? c.who.actorId : await memberId(c, i.assignee);
    if (i.priority) {
      if (!w.priorities.includes(i.priority)) throw badInput(`priority is one of: ${w.priorities.join(', ')}`);
      where[w.fields.priority] = i.priority;
    }
    const status = i.status ?? 'open';
    const one = w.categories.find((x) => same(x.id, status) || same(x.title, status));
    if (!one && status !== 'open' && status !== 'all') throw badInput(`status is open, all or one of: ${w.categories.map((x) => x.id).join(', ')}`);
    const limit = i.limit ?? BOARD.dflt;
    // the refusal must not name the field: it may be one that is closed here
    const get = async (more: NonNullable<PageQuery['where']>, n: number) => {
      const p = await readIf(c, { type: w.type, where: { ...where, ...more }, limit: n });
      if (!p) throw badInput('this space cannot be filtered that way');
      return p;
    };
    const pages = one ? [await get({ [w.fields.category]: one.id }, limit)] : [await get({ state: 'open' }, limit), ...(status === 'all' ? [await get({ state: 'closed' }, BOARD.over)] : [])];
    const entities = pages.flatMap((p) => p.entities);
    const more = pages.some((p) => p.next);
    const home = await homeOf(c);
    const rank = (p: string | null) => (p === null ? 99 : w.priorities.indexOf(p));
    const items = entities.map((e) => itemOf(w, home.url, e)).toSorted((a, b) => rank(a.priority) - rank(b.priority) || (a.due ?? '9').localeCompare(b.due ?? '9'));
    await audited(c, entities, itemFields(w));
    const names = (await people(c, [c.who.actorId, items.map((x) => x.assigneeId)])) ?? {};
    const today = dayIn(await myZone(c));
    const title = project ? project.name : i.assignee === 'me' ? 'My tasks' : 'Tasks';
    const lines = [`${title}: ${items.length}${more ? '+, the newest are shown' : ''}`];
    for (const col of w.categories) {
      const of = items.filter((x) => x.category === col.id);
      if (of.length) lines.push('', `${col.title} (${of.length})`, ...of.map((x) => `- ${itemLine(w, x, names, today)}`));
    }
    const rest = items.filter((x) => !w.categories.some((col) => col.id === x.category));
    if (rest.length) lines.push('', ...rest.map((x) => `- ${itemLine(w, x, names, today)}`));
    return new View(fitLines(c, lines), { title, space: home.name, items, more, people: names, me: c.who.actorId, today, ...words(w), can: actions(c, w) });
  },
});

async function memberId(c: Call, name: string): Promise<string> {
  const rows = await inSpace<Array<{ id: string; name: string }>>(c, async (tx) => {
    await as(tx, CORE_ROLE);
    return (await tx.query(`select a.id, a.name from core.membership m join core.account a on a.id = m.account_id where a.id::text = lower($1) or lower(a.name) = lower($1) or lower(split_part(a.name, ' ', 1)) = lower($1)`, [name.trim()])).rows;
  });
  if (rows.length !== 1) throw badInput(rows.length ? `several people are called ${JSON.stringify(clean(name))}: use an id` : `nobody here is called ${JSON.stringify(clean(name))}`);
  return rows[0]!.id;
}

/* ------------------------------------------------------------------ a thread */

const thread = tool({
  title: 'Koles: open a thread',
  description: 'A message with its replies, and tasks already made from it. `message`: an id or a link to it.',
  needs: ['read'],
  widget: 'thread',
  input: z.object({ message: z.string().min(1).max(500) }),
  run: async (c, i) => {
    c.note.names = ['core.message'];
    const asked = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?!.*[0-9a-f]{8}-[0-9a-f]{4}-)/i.exec(i.message)?.[0];
    const message = async (x: string) => (await read(c, { type: 'core.message', ids: [x], limit: 1 })).entities[0];
    const hit = asked ? await message(asked) : undefined;
    const root = hit && id(hit.data.parentId) ? await message(hit.data.parentId as string) : hit;
    if (!root) throw badInput('no such message');
    const p = await read(c, { type: 'core.message', parent: root.id, limit: REPLIES });
    const all = [root, ...p.entities.toReversed()];
    const where = id(root.data.discussionId) ? (await read(c, { type: 'core.discussion', ids: [root.data.discussionId as string], limit: 1 })).entities[0] : undefined;
    const home = await homeOf(c);
    const linkOf = (x: string) => (c.cat.agent.messagePath ? `${home.url}${c.cat.agent.messagePath.replace('{id}', x)}` : null);
    const w = c.cat.agent.work;
    const made = w?.fields.source ? ((await readIf(c, { type: w.type, where: { [w.fields.source]: { in: all.map((m) => m.id) } }, limit: 20 }))?.entities ?? []) : [];
    if (w) await audited(c, made, itemFields(w));
    const tasks = w ? made.map((e) => ({ ...itemOf(w, home.url, e), from: id(e.data?.[w.fields.source!]) })) : [];
    const names = (await people(c, [c.who.actorId, all.map((m) => m.data.authorId), tasks.map((t) => t.assigneeId)])) ?? {};
    const messages = all.map((m) => ({ id: m.id, author: text(m.data.authorName) ?? names[String(m.data.authorId)] ?? 'someone', authorId: id(m.data.authorId), at: text(m.data.createdAt) ?? '', body: text(m.data.body) ?? '' }));
    const today = dayIn(await myZone(c));
    const title = where ? clean(where.title) : null;
    const can = w ? actions(c, w) : null;
    const lines = [`Thread${title ? ` in ${line(title, 200)}` : ''}, ${messages.length - 1} replies${p.next ? ' and older ones' : ''}`];
    const link = linkOf(root.id);
    if (link) lines.push(link);
    for (const m of messages) lines.push('', `${m.author} · ${m.at.slice(0, 16).replace('T', ' ')} · ${m.id}`, m.body.length > 2000 ? `${m.body.slice(0, 2000)}…` : m.body);
    if (tasks.length) lines.push('', 'Tasks from it:', ...tasks.map((t) => `- ${itemLine(w!, t, names, today)}`));
    return new View(fitLines(c, lines), {
      title,
      url: link,
      asked: hit!.id,
      messages: messages.map((m) => ({ ...m, body: m.body.slice(0, 4000) })),
      more: !!p.next,
      tasks,
      projects: can?.create ? await projectsOf(c, w!) : [],
      people: names,
      me: c.who.actorId,
      today,
      ...(w && words(w)),
      can,
    });
  },
});

/* ------------------------------------------------------------------ the digest */

/** The moment a calendar day begins in a time zone. */
function startOf(day: string, zone: string): string {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(utc);
  const at = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const shown = Date.UTC(at('year'), at('month') - 1, at('day'), at('hour'), at('minute'), at('second'));
  return new Date(utc - (shown - utc)).toISOString();
}
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const digest = tool({
  title: 'Koles: digest',
  description: 'What needs the person now and what is new since yesterday (or `since`): inbox and mentions, unread, their overdue and coming tasks, decisions.',
  needs: ['read'],
  widget: 'digest',
  input: z.object({ since: z.iso.date().optional() }),
  run: async (c, i) => {
    c.note.names = ['digest'];
    const zone = await myZone(c);
    const today = dayIn(zone);
    const since = i.since ?? plusDays(today, -1);
    const from = startOf(since, zone);
    const home = await homeOf(c);
    const { work: w, decision: d, unread: u, messagePath } = c.cat.agent;

    const box = await readIf(c, { type: 'core.inbox_item', where: { state: 'open' }, limit: DIGEST.inbox });
    const inbox = (box?.entities ?? []).map((e) => ({
      id: e.id,
      mention: e.data.kind === 'core.mention',
      title: text(e.data.title) ?? clean(e.title),
      preview: text(e.data.preview),
      context: text(e.data.context),
      actorId: id(e.data.actorId),
      at: text(e.data.updatedAt ?? e.data.createdAt),
      isNew: (text(e.data.updatedAt ?? e.data.createdAt) ?? '') >= from,
      messageId: e.data.subjectType === 'core.message' ? id(e.data.subjectId) : null,
      url: messagePath && e.data.subjectType === 'core.message' ? `${home.url}${messagePath.replace('{id}', String(e.data.subjectId))}` : null,
    }));

    let unread: Array<{ id: string; name: string; count: number }> = [];
    if (u) {
      const states = ((await readIf(c, { type: u.type, where: { [u.fields.count]: { gt: 0 } }, limit: DIGEST.unread }))?.entities ?? []).map((e) => ({ place: id(e.data[u.fields.place]), count: Number(e.data[u.fields.count]) })).filter((s) => s.place);
      const places = states.length ? (await read(c, { ids: states.map((s) => s.place!), types: [...c.cat.types.keys()], limit: states.length })).entities : [];
      unread = states.flatMap((s) => places.filter((p) => p.id === s.place && p.state === 'open').map((p) => ({ id: p.id, name: clean(p.title), count: s.count }))).toSorted((a, b) => b.count - a.count);
    }

    const mine = async (due: Record<string, string>) => {
      if (!w) return null;
      const p = await readIf(c, { type: w.type, where: { state: 'open', [w.fields.assignee]: c.who.actorId, [w.fields.due]: due }, limit: DIGEST.tasks });
      if (!p) return null;
      await audited(c, p.entities, itemFields(w));
      return { items: p.entities.map((e) => itemOf(w, home.url, e)).toSorted((a, b) => (a.due ?? '').localeCompare(b.due ?? '')), more: !!p.next };
    };
    const overdue = await mine({ lt: today });
    const coming = await mine({ gte: today, lte: plusDays(today, AHEAD_DAYS) });

    const decided = d ? await readIf(c, { type: d.type, where: { [d.fields.status]: d.active, [d.fields.at]: { gte: from } }, limit: DIGEST.tasks }) : null;
    const decisions = (decided?.entities ?? []).map((e) => ({ id: e.id, key: text(e.data[d!.fields.key]), text: clean(e.title), at: text(e.data[d!.fields.at]) ?? '' }));
    if (d) await audited(c, decided?.entities ?? [], Object.values(d.fields));

    const names = (await people(c, [c.who.actorId, inbox.map((x) => x.actorId)])) ?? {};
    const mentions = inbox.filter((x) => x.mention);
    const lines = [`${names[c.who.actorId] ?? 'Digest'} in ${home.name}, ${today}; new since ${since}`, '', `Inbox: ${count(inbox.length, !!box?.next)} waiting, ${mentions.length} mentions`];
    for (const x of [...mentions, ...inbox.filter((y) => !y.mention)].slice(0, DIGEST.shown)) {
      const who = x.actorId ? (names[x.actorId] ?? 'someone') : null;
      lines.push(`- ${[who, line(x.title, 120), x.context && `in ${line(x.context, 80)}`].filter(Boolean).join(' ')}${x.preview ? `: ${line(x.preview, 200)}` : ''}${x.messageId ? ` · message ${x.messageId}` : ''}`);
    }
    if (inbox.length > DIGEST.shown) lines.push(`- and ${inbox.length - DIGEST.shown} more`);
    if (u) lines.push('', unread.length ? `Unread: ${unread.slice(0, 15).map((x) => `${line(x.name, 60)} ${x.count}`).join(', ')}` : 'Unread: nothing');
    for (const [title, part] of [['Overdue', overdue], [`Due by ${plusDays(today, AHEAD_DAYS)}`, coming]] as const) {
      if (part) lines.push('', `${title}: ${part.items.length ? count(part.items.length, part.more) : 'nothing'}`, ...part.items.map((x) => `- ${itemLine(w!, x, names, today)}`));
    }
    if (d) lines.push('', `Decisions: ${decisions.length || 'nothing new'}`, ...decisions.map((x) => `- ${[x.key, line(x.text, 200), x.at.slice(0, 10)].filter(Boolean).join(' · ')}`));
    return new View(fitLines(c, lines), {
      space: home.name,
      url: home.url,
      since,
      today,
      inbox: inbox.map((x) => ({ ...x, who: x.actorId ? (names[x.actorId] ?? null) : null })),
      moreInbox: !!box?.next,
      unread: u ? unread : null,
      overdue,
      coming,
      decisions: d ? decisions : null,
      people: names,
      me: c.who.actorId,
      ...(w && words(w)),
      can: w ? actions(c, w) : null,
    });
  },
});

export const VIEW_TOOLS: Record<string, Tool> = { koles_digest: digest, koles_task: task, koles_board: board, koles_thread: thread };
