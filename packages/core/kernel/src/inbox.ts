/**
 * Inbox and notifications (ADR 0018 §3, subsystem 9 of the core) — "this needs you", one item per recipient.
 *
 *   item        core.inbox_item (table + EAGER entity `core.inbox_item`, audience = [recipient], owner = the recipient): it
 *               rides the ordinary sync and is seen by nobody else. Its snapshot carries what the inbox row shows — who
 *               (`actorId`), where (`context`), what (`title`, `preview`), the state — and what to open (`openId`).
 *   derived     an item is not wider than its source: one whose subject the recipient no longer sees (a deleted message, a
 *               task made private) is hidden on read — bootstrap, pages, search (`derivedSql`) and the stream (`Sight`) — and
 *               the kernel re-journals the items of a subject or root whose audience or deletion changed, so a connected
 *               recipient loses (or gets back) the item live.
 *   notify      `ctx.notify({ recipients, kind, section, subjectId, title, preview?, dedupKey? })` — the only way a module
 *               creates items (the core itself: a mention, `notifyMentions`). A recipient who does not see the subject is
 *               skipped (`Kernel.inboxMetrics.skipped`); a repeat of `(recipient, dedupKey)` while the item is open / later
 *               bumps `count` and refreshes its text instead of adding a second item. Written as derived data: an undo of
 *               the producing batch does not take the item back (its subject leaving does).
 *   actions     core.inbox.done / later { until | preset } / not_for_me / restore — the recipient's, each undoable (the
 *               inverse is `restore` to the snapshot's earlier state). `not_for_me` also writes a quality signal for the
 *               producer: an audit row `core.inbox.signal` with the item's kind and group (`inboxSignals` counts them).
 *   wake        the core job `inbox.wake` (`core.inbox.wake`, every minute): `later` items whose time came → `open`; handled
 *               (`done` / `not_for_me`) items older than 30 days → archived (the entity is deleted: out of the bootstrap).
 *               "Tomorrow 9:00" is 9:00 in the recipient's time zone (`core.account.time_zone`, ADR 0017 §2).
 *   resolve     `ctx.inbox.resolve({ ids | dedupKey | kind + subjectId, recipients?, as })` (ADR 0020 §1) — the producer closes
 *               its own waiting items on the server: `done` (to Done, marked `resolvedBy`), `withdrawn` (gone: archived at
 *               once). Only the module's own items, plus the actor's core items about the module's objects as `done`;
 *               journalled like a recipient's action, so the undo of that command transaction brings them back
 *               (`core.inbox.restore` from the undo, which may act on an item a module resolved). `ctx.inbox.open` lists
 *               what the module may resolve.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { KolesError, visibleSql, type Kernel, type KernelCommandContext } from './kernel.ts';
import type { EntityChange, InboxRef, NotifyInput, ResolveInput, Role } from './manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import type { GraphWriter } from './graph.ts';
import { SYSTEM_ACTOR_ID } from './system.ts';

export const INBOX_TYPE = 'core.inbox_item';
export const INBOX_STATES = ['open', 'later', 'done', 'not_for_me'] as const;
export type InboxState = (typeof INBOX_STATES)[number];
/** A state only a producer sets (ADR 0020 §1): the item no longer stands and is gone — archived at once. */
export type ItemState = InboxState | 'withdrawn';
/** ADR 0018 §3: handled items are archived 30 days after they were handled. */
export const ARCHIVE_AFTER_MS = 30 * 86_400_000;
/** The "remind me later" presets, computed in the recipient's time zone. */
export const LATER_PRESETS = ['in3h', 'tomorrow9', 'monday9'] as const;
export type LaterPreset = (typeof LATER_PRESETS)[number];
export const INBOX_TITLE_MAX = 200;
export const INBOX_PREVIEW_MAX = 280;
export const RECIPIENTS_MAX = 500;
/** How far ahead an item may be put off. */
const LATER_MAX_MS = 366 * 86_400_000;
const MESSAGE_TYPE = 'core.message';
const DISCUSSION_TYPE = 'core.discussion';

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (v: Date | string | null | undefined) => (v == null ? null : new Date(v).toISOString());

/** The snapshot clients sync (`ClientEntity.data` of a `core.inbox_item`). */
export interface InboxItemData {
  recipientId: string;
  kind: string;
  group: string;
  section: string;
  subjectId: string;
  subjectType: string;
  /** What opening the item opens: the object of a message's discussion, the discussion itself, or the subject. */
  openId: string;
  /** Where it happened — the discussion's or the subject's title. */
  context: string;
  /** Who caused it; null — the system. */
  actorId: string | null;
  title: string;
  preview: string | null;
  state: InboxState;
  laterUntil: string | null;
  count: number;
  createdAt: string;
  updatedAt: string;
  stateAt: string;
  /** The module whose switch hides it (module-contract rule 6); absent — always on. */
  parentModule?: string;
  /** The producer that closed it for the recipient (`ctx.inbox.resolve`, ADR 0020); absent — the recipient's own state. */
  resolvedBy?: string;
}

interface ItemRow {
  id: string;
  recipient_id: string;
  kind: string;
  group: string;
  section: string;
  subject_id: string;
  root_id: string;
  actor_id: string | null;
  dedup_key: string | null;
  count: number;
  state: ItemState;
  later_until: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  state_at: Date | string;
  archived_at: Date | string | null;
  resolved_by: string | null;
}

/** The fields of the snapshot that come from the producer and the subject, not from the row. */
type Base = Pick<InboxItemData, 'kind' | 'group' | 'section' | 'subjectId' | 'subjectType' | 'openId' | 'context' | 'title' | 'preview' | 'parentModule'>;

function snapshotOf(r: ItemRow, base: Base): EntityChange {
  const data: InboxItemData = {
    recipientId: r.recipient_id,
    kind: base.kind,
    group: base.group,
    section: base.section,
    subjectId: base.subjectId,
    subjectType: base.subjectType,
    openId: base.openId,
    context: base.context,
    actorId: r.actor_id,
    title: base.title,
    preview: base.preview ?? null,
    state: r.state as InboxState, // a withdrawn item is deleted: nobody reads its state
    laterUntil: iso(r.later_until),
    count: r.count,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    stateAt: iso(r.state_at)!,
  };
  if (base.parentModule) data.parentModule = base.parentModule;
  if (r.resolved_by) data.resolvedBy = r.resolved_by;
  return {
    id: r.id,
    type: INBOX_TYPE,
    title: base.title,
    // The graph's coarse state: open / later ask for attention, done / not for me are closed (the item's own is in data).
    state: r.state === 'open' || r.state === 'later' ? 'open' : 'closed',
    audience: [r.recipient_id],
    ownerId: r.recipient_id,
    data: data as unknown as Record<string, unknown>,
    deleted: !!r.archived_at,
  };
}

/**
 * The read rule of a derived entity (ADR 0018 §3) as an SQL predicate over core.entity `alias`: an inbox item is readable
 * only while its subject is live and visible to `actor`; any other entity passes. `visibleSql` adds it wherever it is used
 * over core.entity's own columns (bootstrap, pages, AI context, files); search adds it to its candidates.
 */
export function derivedSql(actor: string, alias = ''): string {
  // The subject's columns are renamed, so an unqualified `type` / `data` of the outer query (bootstrap) binds to the item.
  return `(case when ${alias}type = '${INBOX_TYPE}' then exists (
      select 1 from (select id as subj_id, audience as subj_audience, acl_ref as subj_acl, deleted_at as subj_deleted from core.entity) subj
      where subj.subj_id = (${alias}data->>'subjectId')::uuid and subj.subj_deleted is null and ${visibleSql(actor, 'subj.subj_audience', 'subj.subj_acl')}) else true end)`;
}

/* ------------------------------------------------------------------ notify */

/** One line of plain text from RichText markup, ≤ 280 characters — what a preview shows. */
export function previewOf(text: string): string {
  const s = text
    .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3))
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~|\*|_|`)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > INBOX_PREVIEW_MAX ? `${s.slice(0, INBOX_PREVIEW_MAX - 1)}…` : s;
}

const notifyInput = z.object({
  recipients: z.array(z.string().regex(uuidRe, 'an account id')).max(RECIPIENTS_MAX),
  kind: z.string().regex(/^[a-z][a-z0-9_-]*\.[a-z][a-zA-Z0-9_.-]{0,62}$/, '<module>.<kind>'),
  section: z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,40}$/, 'a section id: letters, digits, - and _'),
  subjectId: z.string().regex(uuidRe, 'an entity id'),
  title: z.string().trim().min(1).max(INBOX_TITLE_MAX),
  preview: z.string().nullish(),
  dedupKey: z.string().min(1).max(200).nullish(),
});

interface SubjectRow {
  id: string;
  type: string;
  module: string;
  title: string;
  acl_ref: string | null;
  data: Record<string, unknown>;
  vis: boolean;
}

/** What an item about this subject opens and where it happened: a message → its discussion's object (or the discussion). */
async function whereOf(tx: Tx, s: SubjectRow): Promise<{ openId: string; context: string; module: string | undefined }> {
  const ownModule = s.module !== 'core' ? s.module : typeof s.data.parentModule === 'string' ? s.data.parentModule : undefined;
  if (s.type === MESSAGE_TYPE || s.type === DISCUSSION_TYPE) {
    const discussionId = s.type === MESSAGE_TYPE ? String(s.data.discussionId) : s.id;
    const d = (await tx.query(`select title, subject_id from core.discussion where id = $1`, [discussionId])).rows[0] as { title: string; subject_id: string | null } | undefined;
    if (d) return { openId: d.subject_id ?? discussionId, context: d.title, module: ownModule };
  }
  return { openId: s.id, context: s.title, module: ownModule };
}

/**
 * Items for `n.recipients` from `group` (the producing module, or `core`), in the writer's transaction. The subject must
 * exist in this space and be seen by the actor (the system actor: exist); recipients who do not see it are skipped.
 * Returns the items written and the recipients skipped.
 */
export async function notify(w: GraphWriter, group: string, raw: NotifyInput): Promise<{ ids: string[]; skipped: string[] }> {
  const parsed = notifyInput.safeParse(raw);
  if (!parsed.success) throw new KolesError('bad_input', `invalid notification: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const n = parsed.data;
  if (!n.kind.startsWith(`${group}.`)) throw new KolesError('bad_input', `${group} notifies with its own kinds (${group}.<kind>), got ${n.kind}`);
  const { tx, kernel } = w;
  await as(tx, CORE_ROLE);
  const subject = (
    await tx.query(`select id, type, module, title, acl_ref, data, ${visibleSql('$2', 'audience', 'acl_ref')} as vis from core.entity where id = $1 and deleted_at is null`, [n.subjectId, w.actorId])
  ).rows[0] as SubjectRow | undefined;
  if (!subject || (!w.system && !subject.vis)) throw new KolesError('not_found', 'the subject of the notification is not found');
  if (subject.type === INBOX_TYPE) throw new KolesError('bad_input', 'an inbox item is not the subject of another');
  const want = [...new Set(n.recipients)];
  const seeing = new Set(
    (
      (await tx.query(`select m.account_id from core.membership m, core.entity e where e.id = $1 and m.account_id = any($2::uuid[]) and ${visibleSql('m.account_id', 'e.audience', 'e.acl_ref')}`, [subject.id, want]))
        .rows as Array<{ account_id: string }>
    ).map((r) => r.account_id),
  );
  const to = want.filter((x) => seeing.has(x));
  const skipped = want.filter((x) => !seeing.has(x));
  kernel.inboxMetrics.skipped += skipped.length;
  if (!to.length) return { ids: [], skipped };

  const where = await whereOf(tx, subject);
  const base: Base = {
    kind: n.kind,
    group,
    section: n.section,
    subjectId: subject.id,
    subjectType: subject.type,
    openId: where.openId,
    context: where.context,
    title: n.title,
    preview: n.preview ? previewOf(n.preview) || null : null,
  };
  const parentModule = group !== 'core' ? group : where.module;
  if (parentModule) base.parentModule = parentModule;
  const actor = w.actorId === SYSTEM_ACTOR_ID ? null : w.actorId;
  const rootId = subject.acl_ref ?? subject.id;
  const out: EntityChange[] = [];
  const pushes: Array<{ id: string; recipient: string }> = [];
  await as(tx, CORE_ROLE);
  for (const r of to) {
    const again = n.dedupKey
      ? ((
          await tx.query(
            `update core.inbox_item set count = count + 1, actor_id = $3, updated_at = now() where recipient_id = $1 and dedup_key = $2 and "group" = $4 and state in ('open', 'later') and archived_at is null returning *`,
            [r, n.dedupKey, actor, group],
          )
        ).rows[0] as ItemRow | undefined)
      : undefined;
    if (again) {
      kernel.inboxMetrics.repeated++;
      out.push(snapshotOf(again, base));
      pushes.push({ id: again.id, recipient: r });
      continue;
    }
    const row = (
      await tx.query(
        `insert into core.inbox_item (tenant_id, id, recipient_id, kind, "group", section, subject_id, root_id, actor_id, dedup_key) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
        [w.tenantId, randomUUID(), r, n.kind, group, n.section, subject.id, rootId, actor, n.dedupKey ?? null],
      )
    ).rows[0] as ItemRow;
    kernel.inboxMetrics.created++;
    out.push(snapshotOf(row, base));
    pushes.push({ id: row.id, recipient: r });
  }
  // Derived: the producer's undo does not take a notification back — the subject leaving it does.
  await kernel.writeCore(w, out, { derived: true });
  kernel.pushAfter(tx, w.tenantId, pushes);
  return { ids: out.map((e) => e.id), skipped };
}

/** ADR 0018 §2: every mention creates an item for the mentioned (never for the author mentioning themselves). */
export async function notifyMentions(w: GraphWriter, m: { id: string; authorId: string; body: string }, mentions: readonly string[]) {
  const recipients = mentions.filter((x) => x !== m.authorId);
  if (!recipients.length) return;
  await notify(w, 'core', { recipients, kind: 'core.mention', section: 'mentions', subjectId: m.id, title: 'mentioned you', preview: m.body, dedupKey: `mention:${m.id}` });
}

/**
 * The inbox items that follow these entities (their subject or its root): when an entity's audience or deletion changes,
 * the kernel re-journals them unchanged, so the stream re-reads their visibility for their recipient.
 */
export async function inboxFollowing(tx: Tx, ids: string[]): Promise<EntityChange[]> {
  if (!ids.length) return [];
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `select e.id, e.type, e.title, e.state, e.audience, e.data from core.inbox_item i join core.entity e on e.id = i.id
       where (i.subject_id = any($1::uuid[]) or i.root_id = any($1::uuid[])) and i.archived_at is null and e.deleted_at is null`,
      [ids],
    )
  ).rows as Array<Pick<EntityChange, 'id' | 'type' | 'title' | 'state' | 'audience' | 'data'>>;
  return rows.map((r) => ({ id: r.id, type: r.type, title: r.title, state: r.state, audience: r.audience, data: r.data }));
}

/* ------------------------------------------------------------------ the producer's side: open / resolve (ADR 0020 §1) */

const ids = z.array(z.string().regex(uuidRe, 'an id')).max(RECIPIENTS_MAX);
const kindRe = /^[a-z][a-z0-9_-]*\.[a-z][a-zA-Z0-9_.-]{0,62}$/;
const resolveInput = z.intersection(
  z.union([
    z.object({ ids: ids.min(1) }).strict(),
    z.object({ dedupKey: z.string().min(1).max(200) }).strict(),
    z.object({ kind: z.string().regex(kindRe, '<module>.<kind>'), subjectId: z.string().regex(uuidRe, 'an entity id') }).strict(),
  ]),
  z.object({ recipients: ids.optional(), as: z.enum(['done', 'withdrawn']) }),
);
const openFilter = z.object({ recipients: ids.optional(), kinds: z.array(z.string().regex(kindRe)).max(50).optional(), subjectIds: ids.optional() }).strict();

type Selected = ItemRow & { data: Record<string, unknown> };

/**
 * `ctx.inbox.resolve` (ADR 0020 §1): the producer closes waiting items in the command's transaction — `done` (Done, marked
 * resolved) or `withdrawn` (gone). Journalled for undo (not derived: the undo of the command transaction reopens them),
 * written live to each recipient, audited as `core.inbox.resolve`. Another producer's item selected by id or kind →
 * `forbidden`; a dedup key is the producer's own namespace and selects among its own items only.
 */
export async function resolveItems(w: GraphWriter, module: string, raw: ResolveInput, source: string): Promise<{ ids: string[] }> {
  const parsed = resolveInput.safeParse(raw);
  if (!parsed.success) throw new KolesError('bad_input', `invalid resolve: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const r = parsed.data;
  if ('kind' in r && !r.kind.startsWith(`${module}.`) && !r.kind.startsWith('core.')) throw new KolesError('forbidden', `${module} resolves its own items, not ${r.kind}`);
  const { tx } = w;
  await as(tx, CORE_ROLE);
  const args: unknown[] = [];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const where =
    'ids' in r ? `i.id = any(${arg(r.ids)}::uuid[])` : 'dedupKey' in r ? `i.dedup_key = ${arg(r.dedupKey)} and i."group" = ${arg(module)}` : `i.kind = ${arg(r.kind)} and i.subject_id = ${arg(r.subjectId)}`;
  const rows = (
    await tx.query(
      `select i.*, e.data from core.inbox_item i join core.entity e on e.id = i.id
       where ${where} ${r.recipients ? `and i.recipient_id = any(${arg(r.recipients)}::uuid[])` : ''} and i.state in ('open', 'later') and i.archived_at is null
       order by i.created_at, i.id for update of i`,
      args,
    )
  ).rows as Selected[];
  const theirs = rows.filter((x) => !(x.group === module || (x.group === 'core' && x.data.parentModule === module && x.recipient_id === w.actorId && r.as === 'done')));
  if (theirs.length) throw new KolesError('forbidden', `${module} resolves only its own inbox items (${theirs[0]!.kind} is ${theirs[0]!.group}'s)`);
  if (!rows.length) return { ids: [] };
  const out: EntityChange[] = [];
  for (const x of rows) {
    const row = (
      await tx.query(
        `update core.inbox_item set state = $2, later_until = null, state_at = now(), resolved_by = $3, archived_at = case when $2 = 'withdrawn' then now() else archived_at end where id = $1 returning *`,
        [x.id, r.as, module],
      )
    ).rows[0] as ItemRow;
    out.push(snapshotOf(row, baseOf(x.data)));
  }
  // Not derived: the resolving command transaction's undo brings them back (core.inbox.restore, from the undo).
  await w.kernel.writeCore(w, out);
  w.kernel.inboxMetrics.resolved += out.length;
  await tx.query(`insert into core.audit_log (tenant_id, command, actor_id, source, input) values ($1, 'core.inbox.resolve', $2, $3, $4)`, [
    w.tenantId,
    w.actorId,
    source,
    JSON.stringify({ module, as: r.as, items: out.map((e) => e.id) }),
  ]);
  return { ids: out.map((e) => e.id) };
}

/** `ctx.inbox.open` (ADR 0020 §1): waiting items `module` may resolve, newest first, at most 500 — ids and facts, no text. */
export async function openItems(w: GraphWriter, module: string, raw: unknown = {}): Promise<InboxRef[]> {
  const parsed = openFilter.safeParse(raw ?? {});
  if (!parsed.success) throw new KolesError('bad_input', `invalid inbox filter: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const f = parsed.data;
  await as(w.tx, CORE_ROLE);
  const args: unknown[] = [];
  const arg = (v: unknown) => `$${args.push(v)}`;
  const rows = (
    await w.tx.query(
      `select i.id, i.kind, i.recipient_id, i.subject_id, i.state, i.dedup_key, i.created_at, e.data->>'openId' as open_id
       from core.inbox_item i join core.entity e on e.id = i.id
       where i.state in ('open', 'later') and i.archived_at is null
         -- its own; the actor's core item about the module's object (a mention in its channel)
         and (i."group" = ${arg(module)} or (i."group" = 'core' and e.data->>'parentModule' = ${arg(module)} and i.recipient_id = ${arg(w.actorId)}))
         ${f.recipients ? `and i.recipient_id = any(${arg(f.recipients)}::uuid[])` : ''}
         ${f.kinds ? `and i.kind = any(${arg(f.kinds)}::text[])` : ''}
         ${f.subjectIds ? `and i.subject_id = any(${arg(f.subjectIds)}::uuid[])` : ''}
       order by i.created_at desc, i.id limit ${RECIPIENTS_MAX}`,
      args,
    )
  ).rows as Array<{ id: string; kind: string; recipient_id: string; subject_id: string; state: 'open' | 'later'; dedup_key: string | null; created_at: Date; open_id: string }>;
  return rows.map((x) => ({ id: x.id, kind: x.kind, recipientId: x.recipient_id, subjectId: x.subject_id, openId: x.open_id, state: x.state, dedupKey: x.dedup_key, createdAt: iso(x.created_at)! }));
}

/* ------------------------------------------------------------------ time: "tomorrow 9:00" in the recipient's zone */

function partsIn(timeZone: string, at: Date) {
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
  } catch {
    return partsIn('UTC', at);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), min: Number(p.minute), s: Number(p.second), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday!) };
}

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMin(timeZone: string, at: Date): number {
  const p = partsIn(timeZone, at);
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/** The instant a wall-clock time of a calendar day has in a zone (a time skipped by DST moves forward by the gap). */
export function wallTime(timeZone: string, y: number, m: number, d: number, h: number, min = 0): Date {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const first = guess - offsetMin(timeZone, new Date(guess)) * 60_000;
  return new Date(guess - offsetMin(timeZone, new Date(first)) * 60_000);
}

/** When a "later" preset ends for a person in `timeZone`: in 3 hours; tomorrow 9:00; next Monday 9:00 (a week on, on a Monday). */
export function laterUntil(preset: LaterPreset, timeZone: string, now = new Date()): Date {
  if (preset === 'in3h') return new Date(now.getTime() + 3 * 3_600_000);
  const p = partsIn(timeZone, now);
  const ahead = preset === 'tomorrow9' ? 1 : ((8 - p.wd) % 7) || 7;
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + ahead));
  return wallTime(timeZone, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 9);
}

async function timeZoneOf(tx: Tx, accountId: string): Promise<string> {
  return (await tx.query(`select core.time_zone_of($1::uuid) as tz`, [accountId])).rows[0].tz as string;
}

/* ------------------------------------------------------------------ the recipient's commands */

function writerOf(ctx: CoreCommandContext): GraphWriter {
  const w = (ctx as KernelCommandContext).graph;
  if (!w) throw new Error('inbox commands run on the kernel bus only');
  return w;
}

/**
 * The actor's own live item — anyone else's (or an archived one) is not found. The undo of a command transaction in which
 * a module resolved items (ADR 0020 §1) acts on them for their recipients: `undo` reaches an item a producer closed, a
 * withdrawn (archived) one included — the kernel's undo only ever inverts what that transaction itself wrote.
 */
async function mine(w: GraphWriter, id: string, undo = false): Promise<ItemRow & { data: Record<string, unknown> }> {
  await as(w.tx, CORE_ROLE);
  const r = (await w.tx.query(`select i.*, e.data from core.inbox_item i join core.entity e on e.id = i.id where i.id = $1 and (i.archived_at is null or ($2 and i.state = 'withdrawn'))`, [id, undo]))
    .rows[0] as (ItemRow & { data: Record<string, unknown> }) | undefined;
  if (!r || (r.recipient_id !== w.actorId && !(undo && r.resolved_by))) throw new KolesError('not_found', 'inbox item not found');
  if (r.state === 'withdrawn' && !undo) throw new KolesError('not_found', 'inbox item not found');
  return r;
}

const baseOf = (data: Record<string, unknown>): Base => {
  const d = data as unknown as InboxItemData;
  const b: Base = { kind: d.kind, group: d.group, section: d.section, subjectId: d.subjectId, subjectType: d.subjectType, openId: d.openId, context: d.context, title: d.title, preview: d.preview ?? null };
  if (d.parentModule) b.parentModule = d.parentModule;
  return b;
};

/**
 * Move the actor's item to `state` (`later` with its time); the same state again changes nothing. The recipient's own
 * state replaces a producer's (`resolved_by` cleared); a withdrawn item comes back out of the archive (only the undo gets
 * one). An item waiting again while a newer one of the same dedup key waits would be a second one: the undo leaves it as it
 * is, a person is told `conflict`.
 */
async function move(w: GraphWriter, id: string, state: InboxState, until: Date | null = null, undo = false) {
  const cur = await mine(w, id, undo);
  const laterIso = state === 'later' ? until!.toISOString() : null;
  if (cur.state === state && iso(cur.later_until) === laterIso && !cur.resolved_by) return { item: cur, changed: false };
  await as(w.tx, CORE_ROLE);
  if ((state === 'open' || state === 'later') && cur.state !== 'open' && cur.state !== 'later' && cur.dedup_key) {
    const newer = (
      await w.tx.query(`select 1 from core.inbox_item where recipient_id = $1 and dedup_key = $2 and "group" = $4 and id <> $3 and state in ('open', 'later') and archived_at is null`,
        [cur.recipient_id, cur.dedup_key, id, cur.group],
      )
    ).rowCount;
    if (newer) {
      if (undo) return { item: cur, changed: false };
      throw new KolesError('conflict', 'a newer item about the same thing is in your inbox');
    }
  }
  const row = (
    await w.tx.query(`update core.inbox_item set state = $2, later_until = $3, state_at = now(), resolved_by = null, archived_at = case when state = 'withdrawn' then null else archived_at end where id = $1 returning *`, [
      id,
      state,
      laterIso,
    ])
  ).rows[0] as ItemRow;
  await w.kernel.writeCore(w, [snapshotOf(row, baseOf(cur.data))]);
  return { item: row, changed: true, from: cur.state };
}

/** The producer's quality signal (ADR 0018 §3): an audit row per "not for me", withdrawn by its restore. */
async function signal(ctx: CoreCommandContext, item: { id: string; kind: string; group: string }, withdrawn: boolean) {
  await as(ctx.tx, CORE_ROLE);
  await ctx.tx.query(`insert into core.audit_log (tenant_id, command, actor_id, source, input) values ($1, 'core.inbox.signal', $2, $3, $4)`, [
    ctx.tenantId,
    ctx.actorId,
    ctx.source,
    JSON.stringify({ signal: 'not_for_me', itemId: item.id, kind: item.kind, group: item.group, ...(withdrawn ? { withdrawn: true } : {}) }),
  ]);
}

const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const id = z.object({ id: z.uuid() });

export const INBOX_COMMANDS: Record<string, CoreCommandDef> = {
  'core.inbox.done': def({
    description: 'Mark your inbox item done: it leaves the inbox (undo or core.inbox.restore brings it back).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: id,
    handler: async (ctx, i) => {
      const r = await move(writerOf(ctx), i.id, 'done');
      return { id: i.id, state: 'done', changed: r.changed };
    },
  }),
  'core.inbox.later': def({
    description:
      'Put your inbox item off until a time (until, ISO) or a preset in your time zone: in3h — in 3 hours, tomorrow9 — tomorrow 9:00, monday9 — next Monday 9:00. It comes back to the inbox then.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.union([z.object({ id: z.uuid(), until: z.iso.datetime({ offset: true }) }).strict(), z.object({ id: z.uuid(), preset: z.enum(LATER_PRESETS) }).strict()]),
    handler: async (ctx, i) => {
      const w = writerOf(ctx);
      const now = new Date();
      const until = 'until' in i ? new Date(i.until) : laterUntil(i.preset, await timeZoneOf(ctx.tx, ctx.actorId), now);
      if (until.getTime() <= now.getTime()) throw new KolesError('bad_input', 'later is a time in the future');
      if (until.getTime() - now.getTime() > LATER_MAX_MS) throw new KolesError('bad_input', 'an item is put off for a year at most');
      const r = await move(w, i.id, 'later', until);
      return { id: i.id, state: 'later', laterUntil: until.toISOString(), changed: r.changed };
    },
  }),
  'core.inbox.not_for_me': def({
    description: 'This inbox item is not for you: it leaves the inbox and tells its producer (a quality signal in the audit). Undo / core.inbox.restore brings it back.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: id,
    handler: async (ctx, i) => {
      const r = await move(writerOf(ctx), i.id, 'not_for_me');
      if (r.changed) await signal(ctx, { id: i.id, kind: r.item.kind, group: r.item.group }, false);
      return { id: i.id, state: 'not_for_me', changed: r.changed };
    },
  }),
  'core.inbox.restore': def({
    description:
      'Bring your inbox item back — to the inbox by default, or to a given state (the undo of done / later / not_for_me returns it to its earlier one). A later time that has passed brings it back open.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid(), state: z.enum(INBOX_STATES).default('open'), laterUntil: z.iso.datetime({ offset: true }).nullish() }),
    handler: async (ctx, i) => {
      const w = writerOf(ctx);
      let state: InboxState = i.state;
      const until = state === 'later' && i.laterUntil ? new Date(i.laterUntil) : null;
      if (state === 'later' && (!until || until.getTime() <= Date.now())) state = 'open';
      const r = await move(w, i.id, state, until, ctx.source === 'undo');
      if (r.changed && r.from === 'not_for_me') await signal(ctx, { id: i.id, kind: r.item.kind, group: r.item.group }, true);
      if (r.changed && state === 'not_for_me') await signal(ctx, { id: i.id, kind: r.item.kind, group: r.item.group }, false);
      return { id: i.id, state, changed: r.changed };
    },
  }),
};

/* ------------------------------------------------------------------ the quality signal */

/** "Not for me" per producer (group) and kind in this space, withdrawn ones subtracted — owners and admins. */
export async function inboxSignals(k: Kernel, tenantId: string, actorId: string): Promise<{ signals: Array<{ group: string; kind: string; notForMe: number }> }> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    const role = await k.roleOf(tx, actorId);
    if (role !== 'owner' && role !== 'admin') throw new KolesError('forbidden', 'the inbox signals are for owners and admins');
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select input->>'group' as "group", input->>'kind' as kind, sum(case when input ? 'withdrawn' then -1 else 1 end)::int as n
         from core.audit_log where command = 'core.inbox.signal' and input->>'signal' = 'not_for_me' group by 1, 2 having sum(case when input ? 'withdrawn' then -1 else 1 end) > 0 order by 3 desc, 1, 2`,
      )
    ).rows as Array<{ group: string; kind: string; n: number }>;
    return { signals: rows.map((r) => ({ group: r.group, kind: r.kind, notForMe: r.n })) };
  });
}

/* ------------------------------------------------------------------ the wake job (internal, core) */

/** Spaces with items due: a `later` whose time came, or a handled item past the archive age (system role, column grants). */
export async function spacesToWake(k: Kernel, now = new Date()): Promise<string[]> {
  const old = new Date(now.getTime() - ARCHIVE_AFTER_MS).toISOString();
  return k.db.systemTx(async (tx) =>
    (
      await tx.query(
        `select distinct tenant_id from core.inbox_item where archived_at is null and ((state = 'later' and later_until <= $1) or (state in ('done', 'not_for_me') and state_at <= $2))`,
        [now.toISOString(), old],
      )
    ).rows.map((r) => r.tenant_id as string),
  );
}

/**
 * One space's tick of `inbox.wake`, as the system actor: due `later` items back to `open` (they ask again: `updated_at`),
 * handled items older than 30 days archived (their entity deleted — out of every bootstrap). Returns the counts.
 */
export async function wakeInbox(k: Kernel, tenantId: string, now = new Date()): Promise<{ woken: number; archived: number }> {
  const at = now.toISOString();
  const old = new Date(now.getTime() - ARCHIVE_AFTER_MS).toISOString();
  return k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const woken = (
      await tx.query(`update core.inbox_item set state = 'open', later_until = null, state_at = $1, updated_at = $1 where state = 'later' and later_until <= $1 and archived_at is null returning *`, [at])
    ).rows as ItemRow[];
    const archived = (await tx.query(`update core.inbox_item set archived_at = $1 where state in ('done', 'not_for_me') and archived_at is null and state_at <= $2 returning *`, [at, old])).rows as ItemRow[];
    const rows = [...woken, ...archived];
    if (!rows.length) return { woken: 0, archived: 0 };
    const data = new Map(
      ((await tx.query(`select id, data from core.entity where id = any($1::uuid[])`, [rows.map((r) => r.id)])).rows as Array<{ id: string; data: Record<string, unknown> }>).map((r) => [r.id, r.data]),
    );
    const w: GraphWriter = { tx, kernel: k, tenantId, actorId: SYSTEM_ACTOR_ID, source: 'system', system: true, events: [], lastSeq: null };
    await k.writeCore(
      w,
      rows.flatMap((r) => (data.has(r.id) ? [snapshotOf(r, baseOf(data.get(r.id)!))] : [])),
    );
    k.pushAfter(tx, tenantId, woken.map((r) => ({ id: r.id, recipient: r.recipient_id })));
    if (w.lastSeq !== null) await tx.query(`select pg_notify('koles_sync', $1)`, [tenantId]);
    return { woken: woken.length, archived: archived.length };
  });
}
