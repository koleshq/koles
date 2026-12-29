/**
 * Discussions and messages (ADR 0009, ADR 0018 §2) — the conversation of the graph, one object whichever module shows it.
 *
 *   discussion  core.discussion (table + eager entity `core.discussion`). Bound to an object (`subject_id`, at most one per
 *               object, created lazily by the first message, seen through the object: `acl_ref = subject`) or standalone
 *               (its audience set by its owner module through `ctx.discussion`, or by a person for a core-owned one).
 *   message     core.message (table + LAZY entity `core.message`, `acl_ref` = the discussion's root of visibility). A thread
 *               is one level: `parent_id` names a message that answers nothing (a reply to a reply is refused). The body is
 *               RichText markup, ≤ 10 000 characters; `searchable: ['body']` puts it into the core's search, so the AI's
 *               context finds it too — both in the caller's rights.
 *   mentions    only people who see the discussion when the message is written; anyone else stays plain text.
 *   reactions   core.message_reaction, ≤ 20 different emoji per message; the summary `{emoji: accountIds}` rides the
 *               message's snapshot.
 *   edit        its author only; the text it replaces becomes a core.message_revision row (`GET /v1/messages/:id/revisions`).
 *   delete      its author or an owner/admin: in the same transaction the text leaves the feed (the snapshot and every
 *               earlier journal row of the message are scrubbed), the search and the AI context. The body stays only in
 *               core.message (the undo snapshot) for the undo window, then the purge job (`message-purge`) erases it, its
 *               revisions and the command transactions' snapshots of it. The audit keeps `{length, sha256}`, never text.
 *   events      core.message.posted / edited / deleted / restored — ids only: `{messageId, discussionId, subjectId,
 *               ownerModule, authorId, mentions, parentId, createdAt}`; a subscriber reads the text in the rights of the
 *               event's actor (module-contract rule 9).
 *   inbox       each mention (a new one of an edit too) is an inbox item of the mentioned, `core.mention` (inbox.ts, §3).
 *
 * Writes go through the core commands core.discussion.* / core.message.* (the bus: audit, idempotency, undo) or, from a
 * module's command, through `ctx.discussion` in that command's transaction. The tables are the core role's only.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { KolesError, modulesSql, visibleSql, type Kernel } from './kernel.ts';
import { type DiscussionApi, type DiscussionView, type EntityChange, type MessageView, type Role, type Source } from './manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import type { GraphWriter } from './graph.ts';
import { editActionOf } from './files.ts';
import { holdsAction } from './fields.ts';
import { AUDIENCE_MEMBERS, SYSTEM_ACTOR_ID } from './system.ts';
import { notifyMentions } from './inbox.ts';

export const DISCUSSION_TYPE = 'core.discussion';
export const MESSAGE_TYPE = 'core.message';
/** ADR 0018 §2: a message body is at most 10 000 characters. */
export const BODY_MAX = 10_000;
export const MENTIONS_MAX = 50;
/** ADR 0018 §2: at most 20 different emoji on one message. */
export const EMOJI_KINDS_MAX = 20;
export const DELETED_TITLE = 'Deleted message';
const TITLE_MAX = 200;
const EXCERPT = 80;

/** Who writes, in which transaction: the command's graph writer (journal, events, sync position) plus role and source. */
export interface DiscussionScope {
  w: GraphWriter;
  role: Role | null;
  source: Source;
}

interface DiscussionRow {
  id: string;
  subject_id: string | null;
  owner_module: string | null;
  title: string;
  message_count: number;
  last_message_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  archived_at: Date | string | null;
  /** ADR 0019 §2: no new message, edit or reaction. */
  read_only: boolean;
}

interface Loaded extends DiscussionRow {
  audience: string[] | null;
  data: Record<string, unknown>;
  vis: boolean;
  enabled: boolean;
}

interface MessageRow {
  id: string;
  discussion_id: string;
  parent_id: string | null;
  author_id: string;
  body: string;
  mentions: string[];
  source: string;
  author_name: string | null;
  rev: number;
  created_at: Date | string;
  edited_at: Date | string | null;
  deleted_at: Date | string | null;
  purged_at: Date | string | null;
}

const iso = (v: Date | string | null | undefined) => (v == null ? null : new Date(v).toISOString());
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGERS: readonly Role[] = ['owner', 'admin'];
const notFound = (what = 'discussion') => new KolesError('not_found', `${what} not found`);

/** What the audit log keeps of a message body: its length and hash (ADR 0018 §2) — a deleted message never lives on there. */
export function digest(body: string): { length: number; sha256: string } {
  return { length: body.length, sha256: createHash('sha256').update(body).digest('hex') };
}

/** The title of a message entity: the first words of its text, on one line. */
export function excerptOf(body: string): string {
  const s = body.replace(/\s+/g, ' ').trim();
  return s.length > EXCERPT ? `${s.slice(0, EXCERPT - 1)}…` : s || 'Message';
}

function checkBody(body: string) {
  if (body.length > BODY_MAX) throw new KolesError('bad_input', `a message is at most ${BODY_MAX} characters`, { max: BODY_MAX, length: body.length });
}

/** The scope's enabled modules, read once per call (core role). */
async function enabledOf(s: DiscussionScope): Promise<string[]> {
  return [...(await s.w.kernel.enabledModules(s.w.tx))];
}

/* ------------------------------------------------------------------ reading */

/** A discussion with its entity, as the actor sees it now. */
async function loadDiscussion(s: DiscussionScope, id: string): Promise<Loaded | null> {
  if (!uuidRe.test(id)) return null;
  const enabled = await enabledOf(s);
  await as(s.w.tx, CORE_ROLE);
  return (
    ((
      await s.w.tx.query(
        `select d.*, e.audience, e.data, ${visibleSql('$2', 'e.audience')} as vis, ${modulesSql('$3', 'e.')} as enabled
         from core.discussion d join core.entity e on e.id = d.id where d.id = $1`,
        [id, s.w.actorId, enabled],
      )
    ).rows[0] as Loaded | undefined) ?? null
  );
}

/** A live discussion the actor may read (the system actor: that exists in this space) — else `not_found`. */
async function seenDiscussion(s: DiscussionScope, id: string, opts: { archived?: boolean } = {}): Promise<Loaded> {
  const d = await loadDiscussion(s, id);
  if (!d || !d.enabled || (!s.w.system && !d.vis) || !!d.archived_at !== !!opts.archived) throw notFound();
  return d;
}

interface SubjectRow {
  id: string;
  type: string;
  module: string;
  title: string;
}

/** The object a discussion is bound to: a live entity of an enabled module, visible to the actor. Core entities take none. */
async function subjectOf(s: DiscussionScope, id: string): Promise<SubjectRow> {
  if (!uuidRe.test(id)) throw new KolesError('bad_input', 'subjectId is an entity id');
  const enabled = await enabledOf(s);
  await as(s.w.tx, CORE_ROLE);
  const r = (
    await s.w.tx.query(
      `select id, type, module, title, ${visibleSql('$2')} as vis from core.entity where id = $1 and deleted_at is null and module = any($3)`,
      [id, s.w.actorId, enabled],
    )
  ).rows[0] as (SubjectRow & { vis: boolean }) | undefined;
  if (!r || (!s.w.system && !r.vis)) throw notFound('object');
  return r;
}

/** A message with its entity's visibility (through the discussion's root, now). */
async function loadMessage(s: DiscussionScope, id: string): Promise<(MessageRow & { vis: boolean; enabled: boolean; archived: boolean; read_only: boolean }) | null> {
  if (!uuidRe.test(id)) return null;
  const enabled = await enabledOf(s);
  await as(s.w.tx, CORE_ROLE);
  return (
    ((
      await s.w.tx.query(
        `select m.*, ${visibleSql('$2', 'e.audience')} as vis, ${modulesSql('$3', 'e.')} as enabled, d.archived_at is not null as archived, d.read_only
         from core.message m join core.entity e on e.id = m.id join core.discussion d on d.id = m.discussion_id where m.id = $1`,
        [id, s.w.actorId, enabled],
      )
    ).rows[0] as (MessageRow & { vis: boolean; enabled: boolean; archived: boolean; read_only: boolean }) | undefined) ?? null
  );
}

async function seenMessage(s: DiscussionScope, id: string, deleted = false) {
  const m = await loadMessage(s, id);
  if (!m || !m.enabled || (!s.w.system && !m.vis) || !!m.deleted_at !== deleted || m.archived) throw notFound('message');
  return m;
}

/** ADR 0019 §2: a read-only discussion is read as before and takes no new message, edit or reaction. */
function assertWritable(d: { read_only: boolean }) {
  if (d.read_only) throw new KolesError('conflict', 'this discussion is read-only', { readOnly: true });
}

/**
 * Who of `ids` may be mentioned in this discussion: members of the space who see it now (the same read rule as the
 * stream — through the discussion's root). Order kept, duplicates dropped; anyone else stays plain text (ADR 0018 §2).
 */
async function visibleMentions(s: DiscussionScope, discussionId: string, ids: readonly string[]): Promise<string[]> {
  const want = [...new Set(ids.filter((x) => uuidRe.test(x)))];
  if (!want.length) return [];
  await as(s.w.tx, CORE_ROLE);
  const rows = (
    await s.w.tx.query(`select m.account_id from core.membership m, core.entity e where e.id = $2 and m.account_id = any($1::uuid[]) and ${visibleSql('m.account_id', 'e.audience')}`, [want, discussionId])
  ).rows as Array<{ account_id: string }>;
  const ok = new Set(rows.map((r) => r.account_id));
  return want.filter((x) => ok.has(x));
}

/* ------------------------------------------------------------------ snapshots */

/** The discussion's snapshot from its row and the entity it has (or, when new, the subject / audience it is given). */
function discussionSnapshot(
  d: DiscussionRow,
  opts: { audience: string[] | null; subject?: SubjectRow | null; prevData?: Record<string, unknown> },
): EntityChange {
  const prev = opts.prevData ?? {};
  const bound = !!d.subject_id;
  const parentModule = bound ? (opts.subject?.module ?? prev.parentModule) : (d.owner_module ?? undefined);
  const data: Record<string, unknown> = {
    subjectId: d.subject_id,
    subjectType: bound ? (opts.subject?.type ?? prev.subjectType ?? null) : null,
    ownerModule: d.owner_module,
    title: d.title,
    messageCount: d.message_count,
    lastMessageAt: iso(d.last_message_at),
    createdBy: d.created_by,
    createdAt: iso(d.created_at),
    readOnly: d.read_only,
  };
  if (!bound) data.audience = opts.audience; // the undo of core.discussion.update reads it back from here
  if (parentModule) data.parentModule = parentModule; // hidden while that module is disabled (module-contract rule 6)
  return {
    id: d.id,
    type: DISCUSSION_TYPE,
    title: d.title,
    state: 'open',
    audience: bound ? null : opts.audience,
    ...(bound && opts.subject ? { aclRef: d.subject_id } : {}),
    data,
    deleted: !!d.archived_at,
  };
}

/** Re-snapshot a discussion after its row changed (counters, archive): same audience, same root. */
async function refreshDiscussion(s: DiscussionScope, id: string, opts: { derived: boolean }) {
  await as(s.w.tx, CORE_ROLE);
  const d = (await s.w.tx.query(`select d.*, e.audience, e.data from core.discussion d join core.entity e on e.id = d.id where d.id = $1`, [id])).rows[0] as Loaded;
  await s.w.kernel.writeCore(s.w, [discussionSnapshot(d, { audience: d.audience, prevData: d.data })], opts);
}

/** The message's snapshot: its row, the reactions summary, the thread counters, its discussion's subject and module. */
async function messageSnapshot(s: DiscussionScope, id: string): Promise<EntityChange> {
  await as(s.w.tx, CORE_ROLE);
  const r = (
    await s.w.tx.query(
      `select m.*, d.subject_id, e.data->>'parentModule' as parent_module,
         (select coalesce(jsonb_object_agg(x.emoji, x.ids), '{}'::jsonb) from (
            select emoji, jsonb_agg(account_id order by created_at, account_id) as ids from core.message_reaction where message_id = m.id group by emoji) x) as reactions,
         (select count(*) from core.message c where c.parent_id = m.id and c.discussion_id = m.discussion_id and c.deleted_at is null) as reply_count,
         (select max(c.created_at) from core.message c where c.parent_id = m.id and c.discussion_id = m.discussion_id and c.deleted_at is null) as last_reply_at
       from core.message m join core.discussion d on d.id = m.discussion_id join core.entity e on e.id = d.id
       where m.id = $1`,
      [id],
    )
  ).rows[0] as MessageRow & { subject_id: string | null; parent_module: string | null; reactions: Record<string, string[]>; reply_count: string; last_reply_at: Date | null };
  const deleted = !!r.deleted_at;
  const data: Record<string, unknown> = {
    discussionId: r.discussion_id,
    subjectId: r.subject_id,
    parentId: r.parent_id,
    authorId: r.author_id,
    ...(r.author_name && { authorName: r.author_name }),
    createdAt: iso(r.created_at),
    ...(deleted
      ? { body: '', deleted: true }
      : {
          body: r.body,
          mentions: r.mentions,
          reactions: r.reactions,
          editedAt: iso(r.edited_at),
          rev: r.rev,
          source: r.source,
          replyCount: Number(r.reply_count),
          lastReplyAt: iso(r.last_reply_at),
        }),
  };
  if (r.parent_module) data.parentModule = r.parent_module;
  return { id: r.id, type: MESSAGE_TYPE, title: deleted ? DELETED_TITLE : excerptOf(r.body), state: 'open', audience: null, aclRef: r.discussion_id, data, deleted };
}

async function writeMessage(s: DiscussionScope, id: string, opts: { derived: boolean }) {
  await s.w.kernel.writeCore(s.w, [await messageSnapshot(s, id)], opts);
}

/* ------------------------------------------------------------------ rights */

/**
 * May the actor change this discussion (archive, restore, link from it)? The system actor: yes. Bound — the right to edit
 * its object (`entities.<type>.edit`, else the action of `<type>.update`, ADR 0018 §1). Standalone — its creator or an
 * owner/admin of the space.
 */
async function mayManage(ctx: { tx: Tx; kernel: Kernel; actorId: string; role: Role | null; system: boolean }, d: DiscussionRow): Promise<boolean> {
  if (ctx.system) return true;
  if (!ctx.role) return false;
  if (d.subject_id) {
    await as(ctx.tx, CORE_ROLE);
    const subj = (await ctx.tx.query(`select type, module from core.entity where id = $1`, [d.subject_id])).rows[0] as { type: string; module: string } | undefined;
    const edit = subj ? editActionOf(ctx.kernel, subj.module, subj.type) : null;
    return !!edit && (await holdsAction(ctx.kernel, ctx.tx, subj!.module, edit.roles, ctx.role, ctx.actorId, edit.action)); // a group's action too (ADR 0018 §6)
  }
  return d.created_by === ctx.actorId || MANAGERS.includes(ctx.role);
}

/**
 * The right to change a core entity of these types, for `core.relation.link` from it (ADR 0018 §1: linking from an entity
 * needs the right to change it): a message — its author (only the author edits a message, §2); a discussion — as
 * `mayManage`. Any other core type (a file) takes no relation from a person yet.
 */
export async function mayChangeCoreEntity(ctx: CoreCommandContext, e: { id: string; type: string }): Promise<boolean> {
  await as(ctx.tx, CORE_ROLE);
  if (e.type === MESSAGE_TYPE) {
    const r = (await ctx.tx.query(`select author_id from core.message where id = $1 and deleted_at is null`, [e.id])).rows[0] as { author_id: string } | undefined;
    return !!r && !!ctx.role && r.author_id === ctx.actorId;
  }
  if (e.type === DISCUSSION_TYPE) {
    const d = (await ctx.tx.query(`select * from core.discussion where id = $1`, [e.id])).rows[0] as DiscussionRow | undefined;
    return !!d && (await mayManage({ ...ctx, system: false }, d));
  }
  return false;
}

/**
 * An audience of a standalone discussion: members of this space (any role, guests included, D41), and the members marker
 * (ADR 0019 §1: every member who is not a guest); null = everyone.
 */
async function checkAudience(s: DiscussionScope, audience: string[] | null, addActor: boolean): Promise<string[] | null> {
  if (audience === null) return null;
  const list = [...new Set([...audience, ...(addActor && s.w.actorId !== SYSTEM_ACTOR_ID ? [s.w.actorId] : [])])].toSorted();
  await as(s.w.tx, CORE_ROLE);
  const members = new Set(((await s.w.tx.query(`select account_id from core.membership where account_id = any($1::uuid[])`, [list])).rows as Array<{ account_id: string }>).map((r) => r.account_id));
  const strangers = list.filter((x) => x !== AUDIENCE_MEMBERS && !members.has(x));
  if (strangers.length) throw new KolesError('bad_input', 'an audience is made of members of this space', { strangers });
  return list;
}

/* ------------------------------------------------------------------ discussions */

/** The object's discussion: the existing one (an archived one comes back), or a new one bound to it (ADR 0018 §2). */
export async function ensureFor(s: DiscussionScope, subjectId: string, id?: string): Promise<{ id: string; created: boolean }> {
  const subject = await subjectOf(s, subjectId);
  await as(s.w.tx, CORE_ROLE);
  const title = subject.title.trim().slice(0, TITLE_MAX) || 'Discussion';
  const fresh = (
    await s.w.tx.query(
      `insert into core.discussion (tenant_id, id, subject_id, title, created_by) values ($1, $2, $3, $4, $5)
       on conflict (tenant_id, subject_id) do nothing returning *`,
      [s.w.tenantId, id ?? randomUUID(), subject.id, title, s.w.actorId],
    )
  ).rows[0] as DiscussionRow | undefined;
  if (fresh) {
    await s.w.kernel.writeCore(s.w, [discussionSnapshot(fresh, { audience: null, subject })]);
    return { id: fresh.id, created: true };
  }
  const row = (await s.w.tx.query(`select * from core.discussion where subject_id = $1`, [subject.id])).rows[0] as DiscussionRow;
  if (row.archived_at) {
    await s.w.tx.query(`update core.discussion set archived_at = null where id = $1`, [row.id]);
    await refreshDiscussion(s, row.id, { derived: false });
  }
  return { id: row.id, created: false };
}

/** A standalone discussion: of a module (`ownerModule`, its audience as given) or core-owned (a person's: they are in it). */
export async function createStandalone(s: DiscussionScope, i: { id?: string; title: string; audience: string[] | null; ownerModule: string | null }): Promise<{ id: string }> {
  const title = i.title.trim();
  if (!title || title.length > TITLE_MAX) throw new KolesError('bad_input', `a discussion title is 1–${TITLE_MAX} characters`);
  const audience = await checkAudience(s, i.audience, i.ownerModule === null);
  await as(s.w.tx, CORE_ROLE);
  const id = i.id ?? randomUUID();
  if ((await s.w.tx.query(`select 1 from core.entity where id = $1`, [id])).rowCount) throw new KolesError('conflict', 'this id is taken');
  const row = (
    await s.w.tx.query(`insert into core.discussion (tenant_id, id, owner_module, title, created_by) values ($1, $2, $3, $4, $5) returning *`, [s.w.tenantId, id, i.ownerModule, title, s.w.actorId])
  ).rows[0] as DiscussionRow;
  await s.w.kernel.writeCore(s.w, [discussionSnapshot(row, { audience })]);
  return { id };
}

/**
 * Title and audience of a standalone discussion. `module`: the owner module setting it (`ctx.discussion.setAudience` /
 * `update`) — the module decides who sees its discussion, what it is called and whether it is archived (ADR 0018 §2:
 * «аудиторию задаёт модуль-владелец»; M1), so the actor need not see it (a person entering a space widens the public
 * channels to themselves), and the write is derived: the module's own entity carries the setting, and the undo of the
 * module's command restores it through the module. `archived` is the module's only (a channel archived → nobody posts).
 */
async function updateStandalone(s: DiscussionScope, id: string, i: { title?: string; audience?: string[] | null; archived?: boolean; readOnly?: boolean }, module: string | null) {
  const owned = module !== null ? await loadDiscussion(s, id) : null;
  if (owned && !owned.enabled) throw notFound();
  const d = owned ?? (await seenDiscussion(s, id));
  if (d.subject_id) throw new KolesError('forbidden', 'a discussion bound to an object follows it: its audience is the object’s');
  if (module !== null) {
    if (d.owner_module !== module) throw notFound();
  } else {
    if (d.owner_module) throw new KolesError('forbidden', `this discussion is set up by its module ${d.owner_module}`);
    if (!(await mayManage({ ...s.w, role: s.role }, d))) throw new KolesError('forbidden', 'only its creator or an owner/admin changes this discussion');
  }
  const audience = i.audience === undefined ? d.audience : await checkAudience(s, i.audience, module === null);
  const title = i.title === undefined ? d.title : i.title.trim();
  if (!title || title.length > TITLE_MAX) throw new KolesError('bad_input', `a discussion title is 1–${TITLE_MAX} characters`);
  const archived = i.archived === undefined ? !!d.archived_at : i.archived;
  const readOnly = i.readOnly === undefined ? d.read_only : i.readOnly;
  const sameAudience = audience === null ? d.audience === null : d.audience !== null && audience.join() === [...d.audience].toSorted().join();
  // the module's setting unchanged: nothing to journal or stream
  if (module !== null && sameAudience && title === d.title && archived === !!d.archived_at && readOnly === d.read_only) return { id };
  let row: DiscussionRow = d;
  if (title !== d.title || archived !== !!d.archived_at || readOnly !== d.read_only) {
    await as(s.w.tx, CORE_ROLE);
    row = (
      await s.w.tx.query(`update core.discussion set title = $2, archived_at = case when $3 then coalesce(archived_at, now()) end, read_only = $4 where id = $1 returning *`, [
        id,
        title,
        archived,
        readOnly,
      ])
    ).rows[0] as DiscussionRow;
  }
  await s.w.kernel.writeCore(s.w, [discussionSnapshot(row, { audience, prevData: d.data })], { derived: module !== null });
  return { id };
}

async function archiveDiscussion(s: DiscussionScope, id: string) {
  const d = await seenDiscussion(s, id);
  if (!(await mayManage({ ...s.w, role: s.role }, d))) throw new KolesError('forbidden', `${s.role} may not archive this discussion`);
  await as(s.w.tx, CORE_ROLE);
  // A bound discussion's messages are seen through its object, not through it: it goes only when it has none left.
  if (d.subject_id && (await s.w.tx.query(`select 1 from core.message where discussion_id = $1 and deleted_at is null limit 1`, [id])).rowCount) {
    throw new KolesError('conflict', 'a discussion of an object is archived only when it has no messages');
  }
  await s.w.tx.query(`update core.discussion set archived_at = now() where id = $1`, [id]);
  await refreshDiscussion(s, id, { derived: false });
  return { id };
}

async function restoreDiscussion(s: DiscussionScope, id: string) {
  const d = await seenDiscussion(s, id, { archived: true });
  if (!(await mayManage({ ...s.w, role: s.role }, d))) throw new KolesError('forbidden', `${s.role} may not restore this discussion`);
  await as(s.w.tx, CORE_ROLE);
  await s.w.tx.query(`update core.discussion set archived_at = null where id = $1`, [id]);
  await refreshDiscussion(s, id, { derived: false });
  return { id };
}

function viewOf(d: Loaded): DiscussionView {
  return {
    id: d.id,
    subjectId: d.subject_id,
    ownerModule: d.owner_module,
    title: d.title,
    audience: d.subject_id ? null : d.audience,
    messageCount: d.message_count,
    lastMessageAt: iso(d.last_message_at),
    createdBy: d.created_by,
    archived: !!d.archived_at,
    readOnly: d.read_only,
  };
}

/* ------------------------------------------------------------------ messages */

export interface PostInput {
  id?: string;
  discussionId?: string;
  subjectId?: string;
  body: string;
  parentId?: string | null;
  mentions?: string[];
  /** Of an incoming webhook: the name it posts under (the actor is the system). */
  authorName?: string;
}

/** Post a message (a bound discussion is created by its first message). Returns its id and whom it mentions. */
export async function postMessage(s: DiscussionScope, i: PostInput): Promise<{ id: string; discussionId: string; mentions: string[] }> {
  if (!!i.discussionId === !!i.subjectId) throw new KolesError('bad_input', 'a message goes to a discussion (discussionId) or to an object (subjectId)');
  checkBody(i.body);
  let discussionId: string;
  if (i.subjectId) discussionId = (await ensureFor(s, i.subjectId)).id; // bound: follows its object, never read-only
  else {
    const d = await seenDiscussion(s, i.discussionId!);
    assertWritable(d);
    discussionId = d.id;
  }
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  if (i.parentId) {
    const p = (await tx.query(`select discussion_id, parent_id, deleted_at from core.message where id = $1`, [i.parentId])).rows[0] as Pick<MessageRow, 'discussion_id' | 'parent_id' | 'deleted_at'> | undefined;
    if (!p || p.deleted_at || p.discussion_id !== discussionId) throw notFound('message');
    if (p.parent_id) throw new KolesError('bad_input', 'a thread is one level: answer the message that started it');
  }
  const mentions = await visibleMentions(s, discussionId, i.mentions ?? []);
  const id = i.id ?? randomUUID();
  await as(tx, CORE_ROLE);
  if ((await tx.query(`select 1 from core.entity where id = $1`, [id])).rowCount) throw new KolesError('conflict', 'this id is taken');
  const row = (
    await tx.query(
      `insert into core.message (tenant_id, id, discussion_id, parent_id, author_id, body, mentions, source, author_name) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
      [s.w.tenantId, id, discussionId, i.parentId ?? null, s.w.actorId, i.body, mentions, s.source, i.authorName ?? null],
    )
  ).rows[0] as MessageRow;
  await tx.query(`update core.discussion set message_count = message_count + 1, last_message_at = greatest(last_message_at, $2) where id = $1`, [discussionId, row.created_at]);
  await writeMessage(s, id, { derived: false });
  await refreshDiscussion(s, discussionId, { derived: true });
  if (row.parent_id) await writeMessage(s, row.parent_id, { derived: true });
  s.w.events.push({ name: 'core.message.posted', payload: await eventPayload(s, row, mentions) });
  await notifyMentions(s.w, { id, authorId: row.author_id, body: row.body }, mentions); // §2 → §3: a mention is an inbox item
  return { id, discussionId, mentions };
}

export interface ImportInput {
  discussionId?: string;
  subjectId?: string;
  messages: ReadonlyArray<{
    id: string;
    parentId: string | null;
    authorId: string | null;
    authorName: string | null;
    body: string;
    mentions: string[];
    createdAt: string;
    editedAt: string | null;
    reactions: ReadonlyArray<{ emoji: string; accountIds: string[] }>;
  }>;
}

/**
 * Messages of an import (ADR 0027), oldest first: the authors and times as given, no event and no inbox item. One that is here
 * already — even deleted since — is left alone. An archived conversation takes them too: it was archived there with them.
 */
export async function importMessages(s: DiscussionScope, i: ImportInput): Promise<{ discussionId: string; imported: string[] }> {
  if (!!i.discussionId === !!i.subjectId) throw new KolesError('bad_input', 'messages go to a discussion (discussionId) or to an object (subjectId)');
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  await tx.query(`select pg_advisory_xact_lock(hashtext('core.import'), hashtext($1))`, [s.w.tenantId]);
  const have = new Set((await tx.query(`select id from core.message where id = any($1::uuid[])`, [i.messages.map((m) => m.id)])).rows.map((r) => r.id as string));
  const fresh = i.messages.filter((m) => !have.has(m.id));
  if (!fresh.length) return { discussionId: i.discussionId ?? '', imported: [] };
  const discussionId = i.subjectId ? (await ensureFor(s, i.subjectId)).id : i.discussionId!;
  if (!i.subjectId && !(await loadDiscussion(s, discussionId))) throw notFound();
  await as(tx, CORE_ROLE);
  const parents = [...new Set(fresh.flatMap((m) => (m.parentId ? [m.parentId] : [])))];
  const inBatch = new Set(fresh.filter((m) => !m.parentId).map((m) => m.id));
  const known = new Set((await tx.query(`select id from core.message where id = any($1::uuid[]) and discussion_id = $2 and parent_id is null`, [parents, discussionId])).rows.map((r) => r.id as string));
  if (parents.some((p) => !inBatch.has(p) && !known.has(p))) throw notFound('message');
  const accounts = new Set((await tx.query(`select account_id from core.membership`)).rows.map((r) => r.account_id as string));
  for (const m of fresh) {
    if (m.authorId ? !accounts.has(m.authorId) : !m.authorName) throw new KolesError('bad_input', 'an author is a member of this space or a name');
    const mentions = await visibleMentions(s, discussionId, m.mentions);
    await tx.query(
      `insert into core.message (tenant_id, id, discussion_id, parent_id, author_id, author_name, body, mentions, source, created_at, edited_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'import', $9, $10)`,
      [s.w.tenantId, m.id, discussionId, m.parentId, m.authorId ?? SYSTEM_ACTOR_ID, m.authorName, m.body, mentions, m.createdAt, m.editedAt],
    );
  }
  await tx.query(
    `update core.discussion set message_count = message_count + $2, last_message_at = greatest(last_message_at, (select max(created_at) from core.message where discussion_id = $1 and deleted_at is null)) where id = $1`,
    [discussionId, fresh.length],
  );
  // a message's snapshot is an entity, and a reaction points at that entity: so the messages first, those with reactions once more
  const snaps: EntityChange[] = [];
  for (const m of fresh) snaps.push({ ...(await messageSnapshot(s, m.id)), ownerId: m.authorId });
  await s.w.kernel.writeCore(s.w, snaps);
  await as(tx, CORE_ROLE);
  const again = new Set([...known].filter((p) => parents.includes(p)));
  for (const m of fresh) {
    for (const r of m.reactions)
      for (const [n, who] of r.accountIds.filter((a) => accounts.has(a)).entries()) {
        const at = new Date(Date.parse(m.createdAt) + n).toISOString();
        await tx.query(`insert into core.message_reaction (tenant_id, message_id, account_id, emoji, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing`, [s.w.tenantId, m.id, who, r.emoji, at]);
      }
    if (m.reactions.length) again.add(m.id);
  }
  for (const id of again) await writeMessage(s, id, { derived: true });
  await refreshDiscussion(s, discussionId, { derived: true });
  return { discussionId, imported: fresh.map((m) => m.id) };
}

/**
 * The payload of `core.message.*` events: ids, never text (module-contract rule 9). `ownerModule` — the module that set up a
 * standalone discussion (a subscriber routes by it without reading anything: the messenger counts its channels' messages
 * only); `createdAt` — when the message was written (whose reading marks it is after).
 */
async function eventPayload(s: DiscussionScope, m: MessageRow, mentions: string[]) {
  await as(s.w.tx, CORE_ROLE);
  const d = (await s.w.tx.query(`select subject_id, owner_module from core.discussion where id = $1`, [m.discussion_id])).rows[0] as { subject_id: string | null; owner_module: string | null };
  return { messageId: m.id, discussionId: m.discussion_id, subjectId: d.subject_id, ownerModule: d.owner_module, authorId: m.author_id, mentions, parentId: m.parent_id, createdAt: iso(m.created_at) };
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Edit a message — its author only (ADR 0018 §2). A new text keeps the old one as a revision and marks the message edited;
 * `mentions` omitted keeps the ones it has. Nothing new → nothing written. The event names only the people this edit newly
 * mentions (those it should reach now).
 */
async function editMessage(s: DiscussionScope, i: { id: string; body: string; mentions?: string[] }) {
  checkBody(i.body);
  const m = await seenMessage(s, i.id);
  if (m.author_id !== s.w.actorId) throw new KolesError('forbidden', 'only its author edits a message');
  assertWritable(m);
  const mentions = i.mentions === undefined ? m.mentions : await visibleMentions(s, m.discussion_id, i.mentions);
  if (i.body === m.body && sameSet(mentions, m.mentions)) return { id: i.id, changed: false };
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  let row: MessageRow;
  if (i.body !== m.body) {
    await tx.query(`insert into core.message_revision (tenant_id, message_id, rev, body) values ($1, $2, $3, $4)`, [s.w.tenantId, i.id, m.rev + 1, m.body]);
    row = (await tx.query(`update core.message set body = $2, mentions = $3, rev = rev + 1, edited_at = now() where id = $1 and deleted_at is null returning *`, [i.id, i.body, mentions])).rows[0] as MessageRow;
  } else {
    row = (await tx.query(`update core.message set mentions = $2 where id = $1 and deleted_at is null returning *`, [i.id, mentions])).rows[0] as MessageRow;
  }
  await writeMessage(s, i.id, { derived: false });
  const added = mentions.filter((x) => !m.mentions.includes(x));
  s.w.events.push({ name: 'core.message.edited', payload: await eventPayload(s, row, added) });
  await notifyMentions(s.w, { id: i.id, authorId: row.author_id, body: row.body }, added);
  return { id: i.id, changed: true };
}

/**
 * Delete a message — its author or an owner/admin. The same transaction scrubs its text from the snapshot and from every
 * earlier journal row of it (the feed), the search document and so the AI context; the body stays in core.message for
 * the undo window only (the purge job erases it). Attached files leave with it.
 */
async function deleteMessage(s: DiscussionScope, id: string) {
  const m = await seenMessage(s, id);
  if (!s.w.system && m.author_id !== s.w.actorId && !(s.role && MANAGERS.includes(s.role))) throw new KolesError('forbidden', 'only its author or an owner/admin deletes a message');
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  await tx.query(`update core.message set deleted_at = now() where id = $1`, [id]);
  await tx.query(
    `update core.discussion d set message_count = greatest(message_count - 1, 0),
       last_message_at = (select max(created_at) from core.message where discussion_id = d.id and deleted_at is null) where id = $1`,
    [m.discussion_id],
  );
  const gone = await messageSnapshot(s, id);
  await s.w.kernel.writeCore(s.w, [gone]);
  await as(tx, CORE_ROLE);
  await tx.query(`update core.sync_log set title = $2, data = $3 where entity_id = $1 and kind = 'entity'`, [id, gone.title, gone.data]);
  await refreshDiscussion(s, m.discussion_id, { derived: true });
  if (m.parent_id) await writeMessage(s, m.parent_id, { derived: true });
  s.w.events.push({ name: 'core.message.deleted', payload: await eventPayload(s, m, m.mentions) });
  return { id };
}

/** Bring a deleted message back within the undo window (before the purge erased it) — who may delete it may restore it. */
async function restoreMessage(s: DiscussionScope, id: string) {
  const m = await seenMessage(s, id, true);
  if (!s.w.system && m.author_id !== s.w.actorId && !(s.role && MANAGERS.includes(s.role))) throw new KolesError('forbidden', 'only its author or an owner/admin restores a message');
  if (m.purged_at || Date.now() - new Date(m.deleted_at!).getTime() > s.w.kernel.undoWindowMs) throw notFound('message');
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  await tx.query(`update core.message set deleted_at = null where id = $1`, [id]);
  await tx.query(`update core.discussion set message_count = message_count + 1, last_message_at = greatest(last_message_at, $2) where id = $1`, [m.discussion_id, m.created_at]);
  await writeMessage(s, id, { derived: false });
  await refreshDiscussion(s, m.discussion_id, { derived: true });
  if (m.parent_id) await writeMessage(s, m.parent_id, { derived: true });
  s.w.events.push({ name: 'core.message.restored', payload: await eventPayload(s, m, m.mentions) });
  return { id };
}

/** Add (`on`) or remove the actor's reaction; the same state again is a no-op. Anyone who sees the message may react. */
async function react(s: DiscussionScope, i: { id: string; emoji: string }, on: boolean) {
  assertWritable(await seenMessage(s, i.id));
  const { tx } = s.w;
  await as(tx, CORE_ROLE);
  let changed: boolean;
  if (on) {
    const kinds = (await tx.query(`select distinct emoji from core.message_reaction where message_id = $1`, [i.id])).rows.map((r) => r.emoji as string);
    if (!kinds.includes(i.emoji) && kinds.length >= EMOJI_KINDS_MAX) throw new KolesError('conflict', `a message takes at most ${EMOJI_KINDS_MAX} different reactions`);
    changed = !!(await tx.query(`insert into core.message_reaction (tenant_id, message_id, account_id, emoji) values ($1, $2, $3, $4) on conflict do nothing`, [s.w.tenantId, i.id, s.w.actorId, i.emoji])).rowCount;
  } else {
    changed = !!(await tx.query(`delete from core.message_reaction where message_id = $1 and account_id = $2 and emoji = $3`, [i.id, s.w.actorId, i.emoji])).rowCount;
  }
  // The summary is derived data: a reaction is not a change an undo of the batch reverts (ADR 0018 §2 undoes edits and deletes).
  if (changed) await writeMessage(s, i.id, { derived: true });
  return { id: i.id, emoji: i.emoji, reacted: on, changed };
}

function messageView(e: { id: string; data: Record<string, unknown> }): MessageView {
  const d = e.data;
  return {
    id: e.id,
    discussionId: d.discussionId as string,
    parentId: (d.parentId as string | null) ?? null,
    authorId: d.authorId as string,
    body: d.body as string,
    mentions: (d.mentions as string[]) ?? [],
    reactions: (d.reactions as Record<string, string[]>) ?? {},
    replyCount: Number(d.replyCount ?? 0),
    createdAt: d.createdAt as string,
    editedAt: (d.editedAt as string | null) ?? null,
  };
}

const cursorOf = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString('base64url');
function parseCursor(c: string) {
  const [at, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (!at || !id || !uuidRe.test(id) || Number.isNaN(Date.parse(at))) throw new KolesError('bad_input', 'bad page cursor');
  return { at, id };
}

/** Messages of a discussion the actor sees, newest first (a thread with `parentId`), 50 by default, 200 at most. */
async function listMessages(s: DiscussionScope, id: string, q: { before?: string; limit?: number; parentId?: string } = {}) {
  await seenDiscussion(s, id);
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 200);
  const cur = q.before ? parseCursor(q.before) : null;
  await as(s.w.tx, CORE_ROLE);
  const rows = (
    await s.w.tx.query(
      `select e.id, e.data, to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from core.message m join core.entity e on e.id = m.id
       where m.discussion_id = $1 and m.deleted_at is null and ($2::uuid is null or m.parent_id = $2)
         and ($3::timestamptz is null or (m.created_at, m.id) < ($3::timestamptz, $4::uuid))
       order by m.created_at desc, m.id desc limit $5`,
      [id, q.parentId ?? null, cur?.at ?? null, cur?.id ?? null, limit + 1],
    )
  ).rows as Array<{ id: string; data: Record<string, unknown>; at: string }>;
  const slice = rows.slice(0, limit);
  const last = slice.at(-1);
  return { messages: slice.map(messageView), next: rows.length > limit && last ? cursorOf(last.at, last.id) : null };
}

/* ------------------------------------------------------------------ the module API (`ctx.discussion`) */

const moduleBody = z.string().max(BODY_MAX);
/** A module passes plain values, not a parsed command input: ids and audiences are checked here. */
function idOf(v: string, what: string) {
  if (!uuidRe.test(v)) throw new KolesError('bad_input', `${what} is an id`);
  return v;
}
function audienceOf(a: string[] | null) {
  if (a !== null && (!Array.isArray(a) || a.some((x) => !uuidRe.test(x)))) throw new KolesError('bad_input', 'an audience is null or account ids');
  return a;
}

/**
 * `ctx.discussion` of a module's command: the same operations in its transaction, under the core role for their span and
 * back to the module's role after (`back`). The module never reaches the discussion tables itself (ADR 0018 §2).
 */
export function discussionApi(s: DiscussionScope, module: string, back: () => Promise<void>): DiscussionApi {
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } finally {
      await back().catch(() => {}); // an aborted transaction reports its own error
    }
  };
  return {
    ensureFor: (subjectId) => run(() => ensureFor(s, idOf(subjectId, 'subjectId'))),
    create: (d) => run(() => createStandalone(s, { id: d.id, title: d.title, audience: audienceOf(d.audience), ownerModule: module })),
    setAudience: (discussionId, audience) => run(async () => void (await updateStandalone(s, idOf(discussionId, 'discussionId'), { audience: audienceOf(audience) }, module))),
    update: (discussionId, u) =>
      run(async () => {
        if (u.readOnly !== undefined && typeof u.readOnly !== 'boolean') throw new KolesError('bad_input', 'readOnly is a boolean');
        const set = { ...(u.title !== undefined ? { title: u.title } : {}), ...(u.archived !== undefined ? { archived: u.archived } : {}), ...(u.readOnly !== undefined ? { readOnly: u.readOnly } : {}) };
        await updateStandalone(s, idOf(discussionId, 'discussionId'), set, module);
      }),
    post: (discussionId, m) =>
      run(async () => {
        const body = moduleBody.safeParse(m.body);
        if (!body.success) throw new KolesError('bad_input', `a message is at most ${BODY_MAX} characters`);
        const r = await postMessage(s, { id: m.id, discussionId: idOf(discussionId, 'discussionId'), body: body.data, parentId: m.parentId ?? null, mentions: m.mentions ?? [] });
        return { id: r.id, mentions: r.mentions };
      }),
    get: (discussionId) =>
      run(async () => {
        const d = uuidRe.test(discussionId) ? await loadDiscussion(s, discussionId) : null;
        return d && d.enabled && (s.w.system || d.vis) ? viewOf(d) : null;
      }),
    messages: (discussionId, q) => run(() => listMessages(s, idOf(discussionId, 'discussionId'), q)),
  };
}

/* ------------------------------------------------------------------ commands */

const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const audienceIn = z.array(z.uuid()).max(500).nullable();
const emoji = z.string().min(1).max(32).regex(/^\S+$/, 'one emoji, no spaces');
const body = z.string().max(BODY_MAX, `a message is at most ${BODY_MAX} characters`);
const mentions = z.array(z.uuid()).max(MENTIONS_MAX);

/** The core's scope of a core command: its graph writer (the kernel hands every core handler one), role and source. */
function scopeOf(ctx: CoreCommandContext): DiscussionScope {
  const w = (ctx as CoreCommandContext & { graph?: GraphWriter }).graph;
  if (!w) throw new Error('discussion commands run on the kernel bus only');
  return { w, role: ctx.role, source: ctx.source };
}

/** Audit of a message command: the body as `{length, sha256}` (ADR 0018 §2). */
const auditBody = <T extends { body?: string }>(i: T) => (i.body === undefined ? i : { ...i, body: digest(i.body) });

export const DISCUSSION_COMMANDS: Record<string, CoreCommandDef> = {
  'core.discussion.create': def({
    description:
      'Start a discussion: of an object (subjectId — its one discussion, seen by whoever sees the object; an existing one is returned) or a standalone one with a title and an audience (null = the whole space; you are always in it).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.union([
      z.object({ id: z.uuid().optional(), subjectId: z.uuid() }).strict(),
      z.object({ id: z.uuid().optional(), title: z.string().min(1).max(TITLE_MAX), audience: audienceIn.default(null) }).strict(),
    ]),
    handler: async (ctx, i) => {
      const s = scopeOf(ctx);
      if ('subjectId' in i) return ensureFor(s, i.subjectId, i.id);
      if (ctx.role === 'guest') throw new KolesError('forbidden', 'a guest may not start a discussion of their own');
      return createStandalone(s, { id: i.id, title: i.title, audience: i.audience, ownerModule: null });
    },
  }),
  'core.discussion.update': def({
    description:
      'Rename a standalone discussion, change its audience or make it read-only (readOnly: read as before, no new message, edit or reaction) — its creator or an owner/admin. A discussion of an object follows the object; one of a module is set up by that module.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid(), title: z.string().min(1).max(TITLE_MAX).optional(), audience: audienceIn.optional(), readOnly: z.boolean().optional() }),
    handler: async (ctx, i) => updateStandalone(scopeOf(ctx), i.id, { title: i.title, audience: i.audience, readOnly: i.readOnly }, null),
  }),
  'core.discussion.archive': def({
    description: 'Archive a discussion: it leaves every client with its messages; core.discussion.restore brings it back. A discussion of an object is archived only when it has no messages.',
    scope: 'space',
    roles: ALL,
    effect: 'destructive',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => archiveDiscussion(scopeOf(ctx), i.id),
  }),
  'core.discussion.restore': def({
    description: 'Bring an archived discussion back (the inverse of core.discussion.archive; the undo of a created discussion archives it).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => restoreDiscussion(scopeOf(ctx), i.id),
  }),
  'core.message.post': def({
    description:
      'Post a message to a discussion (discussionId) or to an object (subjectId: its discussion, created by the first message). parentId answers a message (one level). mentions: account ids — only those who see the discussion are mentioned.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid().optional(), discussionId: z.uuid().optional(), subjectId: z.uuid().optional(), body, parentId: z.uuid().nullish(), mentions: mentions.optional() }),
    audit: auditBody,
    handler: async (ctx, i) => postMessage(scopeOf(ctx), i),
  }),
  'core.message.edit': def({
    description: 'Change the text of your message; the old text is kept as a revision and the message is marked edited. mentions omitted = unchanged.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid(), body, mentions: mentions.optional() }),
    audit: auditBody,
    handler: async (ctx, i) => editMessage(scopeOf(ctx), i),
  }),
  'core.message.delete': def({
    description: 'Delete a message (its author or an owner/admin): its text leaves the feed, search and AI context at once; core.message.restore brings it back within the undo window.',
    scope: 'space',
    roles: ALL,
    effect: 'destructive',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => deleteMessage(scopeOf(ctx), i.id),
  }),
  'core.message.restore': def({
    description: 'Restore a deleted message within the undo window (30 minutes by default).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => restoreMessage(scopeOf(ctx), i.id),
  }),
  'core.message.react': def({
    description: 'Add your reaction (an emoji) to a message; at most 20 different emoji per message.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid(), emoji }),
    handler: async (ctx, i) => react(scopeOf(ctx), i, true),
  }),
  'core.message.unreact': def({
    description: 'Remove your reaction from a message.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid(), emoji }),
    handler: async (ctx, i) => react(scopeOf(ctx), i, false),
  }),
};

/* ------------------------------------------------------------------ revisions (GET /v1/messages/:id/revisions) */

/** Earlier texts of a message, newest first — for whoever sees the message (D42). A deleted message has none to show. */
export async function revisions(k: Kernel, tenantId: string, actorId: string, id: string, modules?: readonly string[]): Promise<{ revisions: Array<{ rev: number; body: string; editedAt: string }> }> {
  if (!uuidRe.test(id)) throw notFound('message');
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw notFound('message');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const ok = (await tx.query(`select 1 from core.entity e where e.id = $1 and e.type = $4 and e.deleted_at is null and ${modulesSql('$3', 'e.')} and ${visibleSql('$2', 'e.audience')}`, [id, actorId, enabled, MESSAGE_TYPE])).rowCount;
    if (!ok) throw notFound('message');
    const rows = (await tx.query(`select rev, body, edited_at from core.message_revision where message_id = $1 order by rev desc`, [id])).rows as Array<{ rev: number; body: string; edited_at: Date }>;
    return { revisions: rows.map((r) => ({ rev: r.rev, body: r.body, editedAt: iso(r.edited_at)! })) };
  }, modules);
}

/* ------------------------------------------------------------------ the purge job (internal, core) */

/** A snapshot of a message without its text (what the purge leaves in the command transactions). */
const scrub = (d: Record<string, unknown>) => ({ ...d, body: '', mentions: [] });

/**
 * Erase what the undo window kept of deleted messages (ADR 0018 §2): their body and mentions, their revisions, and their
 * snapshots in the command transactions (the undo's copy). Runs per space as the system actor, core role; a message the
 * window still covers is left for a later tick. Returns how many messages were erased.
 */

export async function purgeDeletedMessages(k: Kernel, tenantId: string, now = new Date()): Promise<{ purged: number }> {
  const cutoff = new Date(now.getTime() - k.undoWindowMs).toISOString();
  return k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const ids = (
      await tx.query(`update core.message set body = '', mentions = '{}', purged_at = now() where deleted_at is not null and purged_at is null and deleted_at <= $1 returning id`, [cutoff])
    ).rows.map((r) => r.id as string);
    if (!ids.length) return { purged: 0 };
    await tx.query(`delete from core.message_revision where message_id = any($1::uuid[])`, [ids]);
    const txs = (await tx.query(`select id, changes from core.command_tx where exists (select 1 from jsonb_array_elements(changes) c where c->>'id' = any($1::text[]))`, [ids])).rows as Array<{
      id: string;
      changes: Array<{ id: string; title: string; prev: { title: string; data: Record<string, unknown> } | null }>;
    }>;
    const gone = new Set(ids);
    for (const t of txs) {
      const changes = t.changes.map((c) => {
        if (!gone.has(c.id)) return c;
        return { ...c, title: DELETED_TITLE, prev: c.prev ? { ...c.prev, title: DELETED_TITLE, data: scrub(c.prev.data) } : null };
      });
      await tx.query(`update core.command_tx set changes = $2 where id = $1`, [t.id, JSON.stringify(changes)]);
    }
    return { purged: ids.length };
  });
}

/** Spaces with deleted messages still holding their text (system role: a narrow column grant of 0019_discussion_security). */
export async function spacesToPurge(k: Kernel): Promise<string[]> {
  return k.db.systemTx(async (tx) => (await tx.query(`select distinct tenant_id from core.message where deleted_at is not null and purged_at is null`)).rows.map((r) => r.tenant_id as string));
}
