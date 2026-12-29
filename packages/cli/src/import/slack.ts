/**
 * A Slack export (ADR 0027, docs/migrate/slack.md): people, channels with their threads, messages, reactions, mentions, links
 * and files. The zip is Slack's own (`users.json`, `channels.json`, a folder per channel with a file per day), or the same
 * with the files in `__uploads/<file id>/`, as slackdump makes it.
 *
 * Messages are read day by day in order, so a root is always here before its replies.
 */
import { attachmentText, blocksText, EMOJI_KINDS_MAX, emojiOf, FetchRefused, linkAddress, MENTIONS_MAX, mrkdwn, openGet, plainName, type GetNet } from '@koles/core';
import { DM_MAX_PEOPLE, NAME_MAX, normalizeName } from '@koles/mod-messenger/shared';
import { Fail } from '../run.ts';
import { pieces, Space, type Message } from './space.ts';
import type { Zip } from './zip.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);


const DOWNLOAD_MS = 5 * 60_000;
/** What stands in a text for the name of a conversation its readers may not know of: `#private-channel`. */
const PRIVATE = 'private-channel';
/** What people wrote. Any other `subtype` is a line of Slack's own: «joined the channel», «set the topic». */
const WRITTEN = new Set(['', 'bot_message', 'me_message', 'thread_broadcast', 'file_share', 'file_comment', 'slackbot_response', 'tombstone']);
/** Files at the root of an export that hold nothing to import. */
const IGNORED = new Set(['users.json', 'org_users.json', 'channels.json', 'groups.json', 'mpims.json', 'dms.json']);
const KINDS = ['channels.json', 'groups.json', 'mpims.json', 'dms.json'] as const;
/** What a conversation is: by the file it is in, and by what it says of itself — a private one may be listed in channels.json. */
const kindOf = (file: (typeof KINDS)[number], c: Obj): Conversation['kind'] =>
  file === 'dms.json' || c.is_im === true ? 'dm' : file === 'mpims.json' || c.is_mpim === true ? 'mpim' : file === 'groups.json' || c.is_private === true || c.is_group === true ? 'group' : 'channel';

interface Who {
  name: string;
  accountId: string | null;
}
interface Conversation {
  id: string;
  kind: 'channel' | 'group' | 'mpim' | 'dm';
  folder: string;
  title: string;
  raw: Obj;
  members: string[];
}
/** Where a conversation goes; `sees` — who reads it there. */
interface Place {
  discussionId: string;
  sees: (accountId: string) => boolean;
  /** Why nothing new may go there. */
  closed?: string | null;
}
interface Draft {
  first: Message;
  all: Message[];
  reactions: number;
  mentions: number;
  links: number;
  files: Obj[];
}

/** `1700000000.000200` → an instant with its microseconds: they are the order of messages. */
export function slackTime(ts: string): string | null {
  const m = /^(\d{9,11})(?:\.(\d{1,6}))?$/.exec(ts);
  return m ? `${new Date(Number(m[1]) * 1000).toISOString().slice(0, 19)}.${(m[2] ?? '').padEnd(6, '0')}Z` : null;
}

export class SlackImport {
  readonly #zip: Zip;
  readonly #s: Space;
  readonly #root: string;
  readonly #users = new Map<string, Who>();
  readonly #conversations: Conversation[] = [];
  readonly #o: { files: boolean; net?: GetNet; say: (line: string) => void };

  constructor(zip: Zip, root: string, space: Space, o: { files: boolean; net?: GetNet; say: (line: string) => void }) {
    this.#zip = zip;
    this.#root = root;
    this.#s = space;
    this.#o = o;
  }

  /** The folder of the export inside the zip (packed again on a Mac, it is not at the top) and the team it is of. */
  static look(zip: Zip): { root: string; team: string } {
    const users = zip.entries().map((e) => e.name).filter((n) => /(?:^|\/)users\.json$/.test(n) && !n.startsWith('__MACOSX/')).toSorted((a, b) => a.length - b.length)[0];
    if (users === undefined) throw new Fail('there is no users.json in the zip: is it a Slack export?');
    const n = new Map<string, number>();
    for (const u of list(zip.json(users))) if (!u.is_stranger && str(u.team_id)) n.set(str(u.team_id), (n.get(str(u.team_id)) ?? 0) + 1);
    const team = [...n].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? 'workspace';
    return { root: users.slice(0, -'users.json'.length), team: team.replace(/[^\w-]/g, '_').slice(0, 80) };
  }

  #list(name: string): Obj[] {
    return this.#zip.has(this.#root + name) ? list(this.#zip.json(this.#root + name)) : [];
  }

  async run() {
    await this.#people();
    for (const file of KINDS) {
      for (const c of this.#list(file)) {
        const id = str(c.id);
        const kind = kindOf(file, c);
        const twice = this.#conversations.find((x) => x.id === id);
        // listed twice, once as private: it is private
        if (twice && twice.kind === 'channel') twice.kind = kind;
        if (id && !twice) this.#conversations.push({ id, kind, folder: kind === 'dm' ? id : str(c.name) || id, title: kind === 'dm' ? id : `#${str(c.name) || id}`, raw: c, members: ids(c.members) });
      }
    }
    if (!this.#conversations.length) throw new Fail('the export has no channels');
    const days = this.#days();
    for (const c of this.#conversations) {
      const place = await this.#open(c);
      const n = await this.#talk(c, place, days.get(c.folder) ?? []);
      if (typeof place !== 'string' && !place.closed && c.raw.is_archived && (c.kind === 'channel' || c.kind === 'group')) await this.#archive(c);
      this.#o.say(`${c.title}: ${typeof place === 'string' ? `not imported, ${place}` : place.closed ? `nothing new, ${place.closed}` : `${n} messages`}`);
      days.delete(c.folder);
    }
    for (const [folder, files] of days) for (const f of files) this.#s.report.lost('other', f, `the folder ${folder} belongs to no channel of the export`);
    this.#rest();
  }

  #days(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const { name } of this.#zip.entries()) {
      if (!name.startsWith(this.#root)) continue;
      const m = /^([^/]+)\/\d{4}-\d{2}-\d{2}\.json$/.exec(name.slice(this.#root.length));
      if (m) out.set(m[1]!, [...(out.get(m[1]!) ?? []), name]);
    }
    for (const v of out.values()) v.sort();
    return out;
  }

  /** What else the zip holds: canvases, lists, logs of applications. */
  #rest() {
    for (const { name } of this.#zip.entries()) {
      if (!name.startsWith(this.#root)) continue;
      const own = name.slice(this.#root.length);
      if (own.includes('/') || IGNORED.has(own) || !own.endsWith('.json')) continue;
      const things = this.#zip.json(name);
      const n = Array.isArray(things) ? things : [things];
      n.forEach((x, i) => this.#s.report.lost('other', `${own}#${str(obj(x).id) || i + 1}`, own === 'integration_logs.json' ? 'the log of applications has no counterpart' : `${own}: Koles has nothing like it`));
    }
  }

  /* ---------------------------------------------------------------- people */

  async #people() {
    const all = new Map<string, Obj>();
    for (const u of [...this.#list('org_users.json'), ...this.#list('users.json')]) if (str(u.id)) all.set(str(u.id), u);
    const nameOf = (u: Obj) => {
      const p = obj(u.profile);
      return plainName(str(p.real_name) || str(u.real_name) || str(p.display_name) || str(u.name) || str(u.id));
    };
    const isBot = (u: Obj) => !!u.is_bot || !!u.is_workflow_bot || str(u.id) === 'USLACKBOT';
    const accounts = await this.#s.people(
      [...all.values()].map((u) => ({
        id: str(u.id),
        name: nameOf(u),
        email: isBot(u) ? null : str(obj(u.profile).email) || null,
        guest: !!u.is_restricted || !!u.is_ultra_restricted,
        ...(isBot(u)
          ? { closed: 'an application, not a person: its messages keep its name' }
          : u.deleted
            ? { closed: 'deactivated in Slack: their name stays on what they wrote' }
            : u.is_stranger
              ? { closed: 'from another workspace (Slack Connect): their name stays on what they wrote' }
              : {}),
      })),
    );
    for (const [id, u] of all) {
      const accountId = accounts.get(id) ?? null;
      this.#users.set(id, { accountId, name: (accountId && this.#s.members.get(accountId)?.name) || nameOf(u) });
    }
  }

  /* ---------------------------------------------------------------- conversations */

  /** The discussion the messages go to, or why they cannot. */
  async #open(c: Conversation): Promise<Place | string> {
    const s = this.#s;
    const { report } = s;
    const people = [...new Set(c.members.flatMap((m) => this.#users.get(m)?.accountId ?? []))];
    const isPrivate = c.kind !== 'channel';
    const sees = (id: string) => people.includes(id) || (!isPrivate && s.members.get(id)?.role !== 'guest' && s.members.has(id));
    const kind = c.kind === 'dm' || c.kind === 'mpim' ? 'direct messages' : 'channels';
    const no = (why: string) => {
      report.lost(kind, c.id, why);
      return why;
    };
    const what = `channel:${c.id}`;
    const known = s.map.get(what);
    if (known) {
      const e = await s.entity(known);
      if (!e || e.deleted) return no('it was imported and is gone here since');
      report.done(kind, 'already');
      const here = { isPrivate: e.data.isPrivate !== false, memberIds: ids(e.data.memberIds) };
      const closed = Space.closed({ isPrivate, people }, here);
      const joined = isPrivate && !closed ? people.filter((p) => !here.memberIds.includes(p)).length : 0;
      if (closed) report.change(kind, c.id, closed);
      else if (joined) report.change(kind, c.id, `${joined} of its people are not in it here: a second import adds nobody to a private conversation, do it by hand`);
      return { discussionId: str(e.data.discussionId), closed, sees: (id) => here.memberIds.includes(id) || (!here.isPrivate && s.members.has(id) && s.members.get(id)!.role !== 'guest') };
    }
    const id = s.id(what);
    const discussionId = s.id(`${what}:discussion`);

    if (kind === 'direct messages') {
      const humans = new Set(c.members);
      if (humans.size < 2) return no('a person’s notes to themselves: there is no such conversation here');
      if ([...humans].some((m) => !this.#users.get(m)?.accountId)) return no('one of the people in it has no account here');
      if (people.length < 2) return no('its people have one account here');
      if (people.length > DM_MAX_PEOPLE) return no(`more than ${DM_MAX_PEOPLE} people`);
      const from = people.find((p) => s.members.get(p)?.role !== 'guest');
      if (!from) return no('only guests are in it: a guest cannot open a direct message');
      let at = { id, discussionId };
      if (!s.dry) at = await s.run('messenger.dm.open', { id, discussionId, memberIds: people.filter((p) => p !== from) }, { as: from, key: what });
      await s.remember(what, at.id);
      report.done(kind, 'imported');
      return { discussionId: at.discussionId, sees };
    }

    const base = normalizeName(str(c.raw.name)).slice(0, NAME_MAX - 12) || c.id.toLowerCase();
    const same = await this.#named(base);
    // an archived channel is another conversation than a live one of its name: joined, it would mix into it or close it
    const archived = !!c.raw.is_archived;
    if (same && !same.isPrivate && !isPrivate && !same.archived && !archived) {
      // a public channel with this name (#general): one conversation, not two
      const missing = people.filter((p) => !same.memberIds.includes(p));
      if (!s.dry) for (const p of missing) await s.run('messenger.member.add', { id: same.id, accountId: p }, { key: `${what}:member:${p}` });
      await s.remember(what, same.id);
      report.done(kind, 'imported');
      report.change(kind, c.id, 'joined with the public channel of the same name that is here');
      return { discussionId: same.discussionId, sees };
    }
    const creator = this.#users.get(str(c.raw.creator))?.accountId;
    const may = (p: string | null | undefined): p is string => !!p && people.includes(p) && s.members.get(p)?.role !== 'guest';
    const owner = may(creator) ? creator : people.find(may);
    // whoever runs the import never becomes a member of what they were not in
    if (!owner && isPrivate) return no('a private channel in which nobody has a full account here: there is nobody to show it to');
    let name = base;
    for (let n = 1; await this.#named(name); n++) name = `${base}-${archived ? 'archived' : 'slack'}${n > 1 ? n : ''}`;
    if (same && !isPrivate && !same.isPrivate) report.change(kind, c.id, archived ? `archived in Slack, and its name is taken here: it is a channel of its own, #${name}` : `the channel of its name here is archived: it is a channel of its own, #${name}`);
    else if (name !== str(c.raw.name)) report.change(kind, c.id, 'has another name here: the old one is taken or cannot be used');
    const topic = mrkdwn(str(obj(c.raw.topic).value) || str(obj(c.raw.purpose).value), this.#refs(c)).replace(/\s+/g, ' ').trim();
    if (topic.length > 250) report.change(kind, c.id, 'its topic is cut to 250 characters');
    let at = { id, discussionId };
    if (people.length > 500 && !isPrivate) report.change(kind, c.id, 'more than 500 members: the rest join by themselves');
    if (!s.dry) at = await s.run('messenger.channel.create', { id, discussionId, name, topic: topic.slice(0, 250), isPrivate, mode: 'chat', memberIds: people.slice(0, 500) }, { as: owner ?? s.actorId, key: what });
    // nobody joins a private channel by themselves
    if (!s.dry && isPrivate) for (const p of people.slice(500)) await s.run('messenger.member.add', { id: at.id, accountId: p }, { as: owner!, key: `${what}:member:${p}` });
    this.#made.set(name, { id: at.id, discussionId: at.discussionId, isPrivate, archived, memberIds: people });
    await s.remember(what, at.id);
    report.done(kind, 'imported');
    return { discussionId: at.discussionId, sees };
  }

  /** Channels of this run: a dry run has not written them. */
  readonly #made = new Map<string, { id: string; discussionId: string; isPrivate: boolean; archived: boolean; memberIds: string[] }>();
  async #named(name: string) {
    if (this.#made.has(name)) return this.#made.get(name);
    // the entity, not a query of the module: a private channel is not shown to an admin outside it, and its name is still taken
    const [r] = await this.#s.rows<{ id: string; data: { discussionId: string; isPrivate: boolean; archived?: boolean; memberIds: string[] } }>(
      `select id, data from core.entity where type = 'messenger.channel' and deleted_at is null and data->>'kind' = 'channel' and data->>'name' = $1`,
      [name],
    );
    return r && { id: r.id, discussionId: r.data.discussionId, isPrivate: r.data.isPrivate, archived: !!r.data.archived, memberIds: r.data.memberIds ?? [] };
  }

  async #archive(c: Conversation) {
    const id = this.#s.map.get(`channel:${c.id}`)!;
    const s = this.#s;
    // joined with a channel that was here (it was live in an earlier export): that one is not Slack's to close
    if (id !== s.id(`channel:${c.id}`)) return s.report.change('channels', c.id, 'archived in Slack since: the channel here it was joined with stays open');
    if (s.dry) return;
    // a private channel is not seen by the one who runs the import: its creator archives it
    const by = str((await s.entity(id))?.data.createdBy);
    await s.run('messenger.channel.archive', { id }, { as: s.members.has(by) ? by : s.actorId, key: `channel:${c.id}:archive` });
  }

  /* ---------------------------------------------------------------- messages */

  /** `at` — the conversation the text is in: the name of a private one is not told anywhere else. */
  #refs(at: Conversation, seen?: { people: string[]; links: string[] }) {
    return {
      user: (id: string, label?: string) => {
        seen?.people.push(id);
        return this.#users.get(id)?.name ?? label;
      },
      channel: (id: string, label?: string) => {
        const c = this.#conversations.find((x) => x.id === id);
        if (c) return c === at || c.kind === 'channel' ? str(c.raw.name) : PRIVATE;
        // Slack lists every public channel in an export: of one that is not there nobody knows that it is public
        return label ? PRIVATE : null;
      },
      onLink: (url: string) => void seen?.links.push(url),
    };
  }

  /** Every message of a conversation; `place` is a string — why none of them can come. */
  async #talk(c: Conversation, place: Place | string, days: readonly string[]): Promise<number> {
    const { report } = this.#s;
    const roots = new Set<string>();
    const seen = new Set<string>();
    let batch: Draft[] = [];
    let n = 0;
    const flush = async () => {
      if (typeof place !== 'string') await this.#write(place, batch);
      n += batch.length;
      batch = [];
    };
    for (const day of days) {
      const messages = list(this.#zip.json(day)).toSorted((a, b) => Number(a.ts) - Number(b.ts) || str(a.ts).localeCompare(str(b.ts)));
      for (const m of messages) {
        const ts = str(m.ts);
        const ref = `${c.id}:${ts}`;
        if (seen.has(ts)) continue; // the same message twice, at the edge of two days
        seen.add(ts);
        if (typeof place === 'string') {
          report.lost('messages', ref, `its conversation is not imported: ${place}`);
          continue;
        }
        const d = this.#draft(c, m, ref, place, roots);
        if (!d) continue;
        batch.push(d);
        if (batch.length >= 100) await flush();
      }
    }
    await flush();
    for (const p of list(c.raw.pins)) report.lost('pins', `${c.id}:${str(p.id)}`, 'Koles has no pinned messages');
    return n;
  }

  #draft(c: Conversation, m: Obj, ref: string, place: Place, roots: Set<string>): Draft | null {
    const { report } = this.#s;
    const ts = str(m.ts);
    const at = slackTime(ts);
    const subtype = str(m.subtype);
    const no = (why: string) => (report.lost('messages', ref, why), null);
    if (!at) return no('it has no time');
    if (!WRITTEN.has(subtype)) return no(`a line of Slack’s own (${subtype})`);
    const threadTs = str(m.thread_ts);
    const reply = !!threadTs && threadTs !== ts;
    const deleted = subtype === 'tombstone';
    if (deleted && (reply || !Number(m.reply_count))) return no('deleted in Slack');

    const text = deleted ? { body: '_This message was deleted in Slack._', people: [], links: [] } : this.#text(c, m, ref);
    const files: Obj[] = [];
    const extra: string[] = [];
    for (const f of list(m.files)) {
      const fileRef = `${str(f.id)}@${ref}`;
      const name = str(f.title) || str(f.name) || str(f.id);
      const gone = `_File: ${name} (not imported)_`;
      if (f.is_external || str(f.mode) === 'external') {
        const url = str(f.url_private);
        text.links.push(url);
        extra.push(/^https?:/.test(url) ? `[${name.replace(/[[\]]/g, '')}](${linkAddress(url)})` : name);
      } else if (/^(?:tombstone|hidden_by_limit)$/.test(str(f.mode)) || !str(f.id)) {
        report.lost('files', fileRef, str(f.mode) === 'hidden_by_limit' ? 'Slack does not give it: over the limit of the free plan' : 'deleted in Slack');
        extra.push(gone);
      } else if (/^(?:canvas|quip|list|space)$/.test(str(f.mode)) || /^(?:canvas|quip|list|space)$/.test(str(f.filetype))) {
        report.lost('files', fileRef, 'a canvas or a list: Koles has nothing like it');
        extra.push(gone);
      } else if (!this.#o.files) {
        report.lost('files', fileRef, 'left out (--no-files)');
        extra.push(gone);
      } else files.push(f);
    }
    let body = [text.body, ...extra].filter(Boolean).join('\n');
    if (!body && !files.length) return no('it is empty');
    if (subtype === 'me_message' && body) body = `_${body}_`;

    const user = this.#users.get(str(m.user));
    const app = str(obj(m.bot_profile).name) || str(m.username);
    const authorId = user?.accountId ?? null;
    const authorName = authorId ? null : plainName((subtype === 'bot_message' ? app || user?.name : user?.name || app) || str(obj(m.user_profile).real_name) || str(m.user) || 'App');

    let parentId: string | null = null;
    if (reply && roots.has(threadTs)) parentId = this.#s.id(`message:${c.id}:${threadTs}`);
    else {
      if (reply) report.change('messages', ref, 'a reply whose thread is not in the export: it stands by itself');
      roots.add(ts);
    }

    const mentions = new Set<string>();
    for (const id of new Set(text.people)) {
      const a = this.#users.get(id)?.accountId;
      if (!a) report.lost('mentions', `${ref}@${id}`, 'the person has no account here: their name stays in the text');
      else if (!place.sees(a)) report.lost('mentions', `${ref}@${id}`, 'the person is not in this conversation: their name stays in the text');
      else if (mentions.size >= MENTIONS_MAX && !mentions.has(a)) report.lost('mentions', `${ref}@${id}`, `more than ${MENTIONS_MAX} people are mentioned`);
      else mentions.add(a);
    }
    const { reactions, n } = this.#reactions(m, ref);
    const parts = pieces(body);
    if (parts.length > 1) report.change('messages', ref, `longer than a message here: it is in ${parts.length} parts`);
    const editedAt = slackTime(str(obj(m.edited).ts));
    const [sec, micro] = at.slice(0, -1).split('.') as [string, string];
    const all = parts.map((part, i): Message => ({
      ref,
      id: this.#s.id(`message:${c.id}:${ts}${i ? `#${i}` : ''}`),
      parentId,
      authorId,
      authorName: authorId ? null : authorName || 'App',
      body: part,
      mentions: i ? [] : [...mentions],
      createdAt: `${sec}.${String(Math.min(999_999, Number(micro) + i)).padStart(6, '0')}Z`,
      editedAt,
      reactions: i ? [] : reactions,
    }));
    return { first: all[0]!, all, reactions: n, mentions: mentions.size, links: text.links.length, files };
  }

  #text(c: Conversation, m: Obj, ref: string): { body: string; people: string[]; links: string[] } {
    const { report } = this.#s;
    // the blocks are what Slack shows; `text` is for old messages and for blocks we cannot read
    let seen = { people: [] as string[], links: [] as string[] };
    const blocks = blocksText(m.blocks, this.#refs(c, seen));
    let body = blocks.text;
    if (!body || (blocks.skipped.length && str(m.text))) {
      seen = { people: [], links: [] };
      body = mrkdwn(str(m.text), this.#refs(c, seen));
    }
    if (blocks.skipped.length) report.change('messages', ref, `parts of it have no counterpart: ${blocks.skipped.join(', ')}`);
    for (const [i, a] of list(m.attachments).entries()) {
      // the card Slack draws under a link; the link itself is in the text
      if (str(a.from_url) && !a.is_msg_unfurl && !a.is_share) {
        report.lost('link previews', `${ref}#${i + 1}`, 'Koles does not keep the card of a page: the link stays');
        continue;
      }
      const r = attachmentText(a, this.#refs(c, seen));
      if (r.text) body = [body, r.text].filter(Boolean).join('\n');
    }
    return { body: body.trim(), ...seen };
  }

  #reactions(m: Obj, ref: string): { reactions: Array<{ emoji: string; accountIds: string[] }>; n: number } {
    const { report } = this.#s;
    const out = new Map<string, string[]>();
    let n = 0;
    for (const r of list(m.reactions)) {
      const emoji = emojiOf(str(r.name));
      const users = ids(r.users);
      const lost = (who: string, why: string) => report.lost('reactions', `${ref}:${str(r.name)}@${who}`, why);
      for (const u of users) {
        const a = this.#users.get(u)?.accountId;
        const have = out.get(emoji);
        if (!a) lost(u, 'the person has no account here');
        else if (emoji.length > 32) lost(u, 'the name of the emoji is too long');
        else if (!have && out.size >= EMOJI_KINDS_MAX) lost(u, `more than ${EMOJI_KINDS_MAX} different reactions`);
        else if (have?.includes(a)) lost(u, 'the same emoji from the same person twice');
        else {
          out.set(emoji, [...(have ?? []), a]);
          n++;
        }
      }
      // Slack names only some of the people of a popular reaction
      for (let i = users.length; i < Number(r.count); i++) lost(`#${i + 1}`, 'the export does not say whose it is');
    }
    return { reactions: [...out].map(([emoji, accountIds]) => ({ emoji, accountIds })), n };
  }

  async #write(place: Place, batch: readonly Draft[]) {
    const s = this.#s;
    const fresh = await s.messages({ discussionId: place.discussionId }, batch.flatMap((d) => d.all), place.closed);
    for (const d of batch) {
      if (place.closed && fresh.has(d.first.id)) {
        s.report.lost('messages', d.first.ref, place.closed);
        continue;
      }
      const as = fresh.has(d.first.id) ? 'imported' : 'already';
      s.report.done('messages', as);
      s.report.done('reactions', as, d.reactions);
      s.report.done('mentions', as, d.mentions);
      s.report.done('links', as, d.links);
      for (const f of d.files) {
        const { mimetype } = f;
        await s.file({
          ref: `${str(f.id)}@${d.first.ref}`,
          parentId: d.first.id,
          ownerId: d.first.authorId,
          name: str(f.name) || str(f.title) || str(f.id),
          mime: str(mimetype),
          ...(typeof f.size === 'number' && { size: f.size }),
          createdAt: d.first.createdAt,
          closed: place.closed,
          open: () => this.#bytes(f),
        });
      }
    }
  }

  async #bytes(f: Obj): Promise<{ body: AsyncIterable<Uint8Array>; mime?: string }> {
    const inside = this.#uploads().get(str(f.id));
    if (inside) return { body: this.#zip.stream(inside) };
    const url = str(f.url_private_download) || str(f.url_private);
    if (!url) throw new FetchRefused('the export has no address for it');
    // the address carries a key to the file: it goes to Slack and nowhere else
    if (!URL.canParse(url) || !/(?:^|\.)slack\.com$/.test(new URL(url).hostname)) throw new FetchRefused('its address is not Slack’s');
    const res = await openGet(url, {}, DOWNLOAD_MS, this.#o.net);
    const type = res.headers['content-type'] ?? '';
    if (res.statusCode !== 200 || (/^text\/html/i.test(type) && !/html/i.test(str(f.mimetype)))) {
      res.destroy();
      throw new FetchRefused(res.statusCode === 200 || res.statusCode === 302 ? 'Slack asks to sign in for it: the export is too old, make a new one' : `Slack answered ${res.statusCode}`);
    }
    return { body: res, mime: type };
  }

  #inside: Map<string, string> | null = null;
  #uploads(): Map<string, string> {
    if (this.#inside) return this.#inside;
    this.#inside = new Map();
    for (const { name } of this.#zip.entries()) {
      const m = name.startsWith(this.#root) ? /^__uploads\/([^/]+)\/[^/]+$/.exec(name.slice(this.#root.length)) : null;
      if (m) this.#inside.set(m[1]!, name);
    }
    return this.#inside;
  }
}
