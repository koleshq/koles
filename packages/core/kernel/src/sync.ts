/**
 * Read side of the sync layer: bootstrap snapshot + ordered changes since a cursor, filtered by what the
 * actor may see and by the modules enabled for the tenant. Generic over every entity of every module.
 *
 * Epoch: a cursor only means something within one life of the space's data. The epoch the client keeps next
 * to its cache is `<core.tenant.data_epoch>.<installation>`: the tenant part changes when the space's data is recreated
 * (a new tenant row, the dev reset), the installation part — cluster id, timeline and database oid — when the database
 * is recreated, restored from a dump (new oid / new cluster) or recovered to a point in time (new timeline). A client
 * with another epoch, or with a cursor ahead of the server's (a restore rolled the journal back), drops its cache and
 * bootstraps (`needsReset`).
 */
import { as, CORE_ROLE, type Tx } from './db.ts';
import type { Kernel } from './kernel.ts';
import { inModules, modulesSql, visibleSql } from './kernel.ts';
import { AUDIENCE_MEMBERS } from './system.ts';
import { syncedData } from './manifest.ts';
import { bootstrapRelations, clientRelation, relationsTouching, Sight, type ClientRelation } from './graph.ts';
import { INBOX_TYPE } from './inbox.ts';
import { groupFlip, redactEntities, typeDef } from './fields.ts';

export interface ClientEntity {
  id: string;
  type: string;
  module: string;
  title: string;
  state: string;
  data: Record<string, unknown>;
  version: number;
  /** Root of visibility (ADR 0018 §1), present only when set: the client drops the entity when the root is narrowed. */
  aclRef?: string;
}

/**
 * One record of the stream. Besides entity upserts and deletes (ADR 0004): `link` / `unlink` of a relation, visible only
 * with both ends (ADR 0018 §1), and `acl` — the reader gained (`widened`) or lost (`narrowed`) a root of visibility: the
 * client pages its lazy children again, or drops every entity it holds with that root. A client drops the relations of
 * an entity it deletes. A change of the reader's own membership across `guest` (ADR 0019 §1) arrives as the same records —
 * upserts, deletes and `acl` markers of what the members marker opens or closes — with no record kind of its own.
 */
export type Change =
  | { seq: number; op: 'upsert'; entity: ClientEntity }
  | { seq: number; op: 'delete'; id: string; type: string }
  | { seq: number; op: 'link'; relation: ClientRelation }
  | { seq: number; op: 'unlink'; id: string; type: string }
  | { seq: number; op: 'acl'; change: 'widened' | 'narrowed'; rootId: string };

export type { ClientRelation };

/** Where the space's journal stands: its epoch and cursor (read in the caller's transaction, core role). */
export interface SyncHead {
  epoch: string;
  cursor: number;
}

let installation: { value: string; at: number } | null = null;
/** One read of the identity at a time: concurrent callers after the TTL share it instead of each taking a client. */
let installationRead: Promise<string> | null = null;
const INSTALLATION_TTL_MS = 30_000;

/**
 * The database's identity: cluster (system identifier), timeline (a point-in-time recovery starts a new one) and the
 * database oid (drop/create or a restore from a dump gives a new one). Cached briefly; '' when the server cannot read it
 * (a managed database that hides pg_control) — the tenant epoch and the cursor check still work then.
 */
async function installationOf(k: Kernel): Promise<string> {
  if (installation && Date.now() - installation.at < INSTALLATION_TTL_MS) return installation.value;
  installationRead ??= readInstallation(k).finally(() => {
    installationRead = null;
  });
  return installationRead;
}

/** Tests: forget the cached identity, so the next head reads it again (the path that once deadlocked the pool). */
export function forgetInstallation() {
  installation = null;
}

async function readInstallation(k: Kernel): Promise<string> {
  const value = await k.db.pool
    .query(
      `select (select system_identifier from pg_control_system())::text || '.' || (select timeline_id from pg_control_checkpoint())::text
              || '.' || (select oid from pg_database where datname = current_database())::text as v`,
    )
    .then((r) => String(r.rows[0]?.v ?? ''))
    .catch(() => '');
  installation = { value, at: Date.now() };
  return value;
}

/**
 * The head inside the caller's transaction. `db` — the installation's identity, read by the caller BEFORE it opened the
 * transaction: `installationOf` takes a client of its own from the pool, and taking a second client while holding one
 * deadlocks the process once as many requests as the pool has clients do it at the same moment (every request holds its
 * transaction and waits for a client nobody returns — M4 gate: 20 × `idle in transaction` after this very query).
 */
async function headIn(tx: Tx, db: string): Promise<SyncHead> {
  await as(tx, CORE_ROLE);
  const r = (await tx.query(`select t.data_epoch, s.seq from core.tenant t left join core.tenant_sync s on s.tenant_id = t.id where t.id = nullif(current_setting('app.tenant_id', true), '')::uuid`)).rows[0] as
    | { data_epoch: string; seq: string | number | null }
    | undefined;
  return { epoch: `${r?.data_epoch ?? ''}.${db}`, cursor: Number(r?.seq ?? 0) };
}

/** The space's epoch and cursor now. */
export async function syncHead(k: Kernel, tenantId: string, actorId: string): Promise<SyncHead> {
  const db = await installationOf(k);
  return k.db.tx(tenantId, actorId, (tx) => headIn(tx, db));
}

/** A client cache (its epoch and cursor) belongs to another life of the data: drop it and bootstrap. */
export function needsReset(head: SyncHead, client: { epoch?: string | null; cursor?: number | null }) {
  return client.epoch !== head.epoch || (client.cursor ?? 0) > head.cursor;
}

export async function bootstrap(k: Kernel, tenantId: string, actorId: string) {
  const db = await installationOf(k); // before the transaction: never a second pool client inside one (see `headIn`)
  return k.db.tx(tenantId, actorId, async (tx) => {
    const enabled = [...(await k.enabledModules(tx))];
    // Cursor first: anything committed after it is replayed by `changes`, and replays are idempotent by version.
    const { epoch, cursor } = await headIn(tx, db);
    const lazy = k.lazyTypes();
    // Lazy types stay out (ADR 0018 §1): their history is read in pages, only their live changes stream.
    const rows = (
      await tx.query(
        `select id, type, module, title, state, data, version, acl_ref from core.entity
         where deleted_at is null and ${modulesSql('$1')} and ${visibleSql('$2')} and not (type = any($3::text[]))`,
        [enabled, actorId, lazy],
      )
    ).rows as Array<ClientEntity & { acl_ref: string | null }>;
    const entities: ClientEntity[] = rows.map(({ acl_ref, ...e }) => (acl_ref ? { ...e, aclRef: acl_ref } : e));
    for (const e of entities) e.data = syncedData(typeDef(k, e.type), e.data);
    await redactEntities(k, tx, actorId, entities); // field classes (ADR 0018 §5): the key is absent, not empty
    const relations = await bootstrapRelations(tx, enabled, actorId, lazy);
    return { epoch, cursor, entities, relations, modules: enabled };
  });
}

interface LogRow {
  seq: string | number;
  kind: 'entity' | 'relation' | 'member';
  entity_id: string;
  type: string;
  module: string;
  op: 'upsert' | 'delete';
  audience: string[] | null;
  prev_audience: string[] | null;
  acl_ref: string | null;
  prev_acl_ref: string | null;
  prev_deleted: boolean;
  title: string;
  state: string;
  data: Record<string, unknown>;
  version: number;
}

const entityOf = (r: { entity_id?: string; id?: string; type: string; module: string; title: string; state: string; data: Record<string, unknown>; version: number; acl_ref: string | null }): ClientEntity => {
  const e: ClientEntity = { id: (r.entity_id ?? r.id)!, type: r.type, module: r.module, title: r.title, state: r.state, data: r.data, version: r.version };
  if (r.acl_ref) e.aclRef = r.acl_ref;
  return e;
};

/**
 * The stream since a cursor, as one reader sees it. Visibility of a plain entity is its row's audience (history); of a
 * child — its root NOW; of a relation — both ends now. When an entity becomes visible to the reader (audience widened,
 * restored) its relations follow; when it is a root, the reader is told `acl.widened` with its eager children (read live —
 * no child row was rewritten); losing it gives `acl.narrowed` and deletes of the eager children.
 */
export async function changes(k: Kernel, tenantId: string, actorId: string, since: number, limit = 1000) {
  const db = await installationOf(k); // before the transaction: never a second pool client inside one (see `headIn`)
  return k.db.tx(tenantId, actorId, async (tx) => {
    const enabled = await k.enabledModules(tx);
    const { epoch } = await headIn(tx, db);
    await as(tx, CORE_ROLE);
    const rows = (await tx.query(`select * from core.sync_log where seq > $1 order by seq limit $2`, [since, limit])).rows as LogRow[];
    const sight = new Sight(tx, actorId, enabled);
    // An inbox item is read through its subject as well (ADR 0018 §3): it is streamed only while its subject is seen.
    const subjectOf = (r: LogRow) => (r.type === INBOX_TYPE && typeof r.data.subjectId === 'string' ? r.data.subjectId : null);
    await sight.load(rows.flatMap((r) => (r.kind === 'relation' ? [r.data.fromId as string, r.data.toId as string] : [r.acl_ref, r.prev_acl_ref, subjectOf(r)])));

    // Pass 1: what each entity row means for this reader; which entities it gained or lost.
    type Seen = { now: boolean; before: boolean };
    const seen = new Map<LogRow, Seen>();
    const gained = new Set<string>();
    const lost = new Set<string>();
    for (const r of rows) {
      if (r.kind !== 'entity' || !inModules(enabled, r.module, r.data)) continue; // a file follows its parent's module
      const subject = subjectOf(r);
      const now = r.op === 'upsert' && sight.through(r.acl_ref, r.audience) && (subject === null || sight.sees(subject));
      const before = !r.prev_deleted && sight.through(r.prev_acl_ref, r.prev_audience);
      seen.set(r, { now, before });
      if (now && !before) gained.add(r.entity_id);
      if (!now && before) lost.add(r.entity_id);
    }

    // What hangs on the flipped entities, read live: children of roots (eager ones in full), relations of gained ones.
    const flipped = [...gained, ...lost];
    const lazy = k.lazyTypes();
    const children = new Map<string, Array<ClientEntity & { acl_ref: string | null }>>();
    const hasChildren = new Set<string>();
    if (flipped.length) {
      const eager = (
        await tx.query(`select id, type, module, title, state, data, version, acl_ref from core.entity where acl_ref = any($1::uuid[]) and deleted_at is null and not (type = any($2::text[]))`, [flipped, lazy])
      ).rows as Array<ClientEntity & { acl_ref: string | null }>;
      for (const c of eager) {
        if (!inModules(enabled, c.module, c.data)) continue;
        const list = children.get(c.acl_ref!) ?? [];
        list.push(c);
        children.set(c.acl_ref!, list);
      }
      const any = (await tx.query(`select r as id from unnest($1::uuid[]) r where exists (select 1 from core.entity e where e.acl_ref = r and e.deleted_at is null)`, [flipped])).rows as Array<{ id: string }>;
      for (const x of any) hasChildren.add(x.id);
    }
    await sight.load(flipped);
    const gainedAll = [...gained, ...[...gained].flatMap((id) => (children.get(id) ?? []).map((c) => c.id))];
    const touching = await relationsTouching(tx, gainedAll);
    await sight.load(touching.flatMap((r) => [r.fromId, r.toId]));
    const relationsOf = (id: string) => touching.filter((r) => (r.fromId === id || r.toId === id) && sight.seesRelation(r));

    // A membership of the reader changed from or to `guest` (ADR 0019 §1): what the members marker opens or closes, read live.
    const flips = rows.filter((r) => r.kind === 'member' && r.type !== GROUP_RECORD && r.entity_id === actorId && guestFlip(r.data));
    const flip = flips.length ? await memberFlip(tx, k, sight, enabled, actorId) : null;
    // The reader's groups changed (ADR 0018 §6), or their role crossed `guest` (a guest's groups do not act): what the
    // personal audiences naming those groups open or close, read live and cut below.
    const groupRecs = rows.filter((r) => r.kind === 'member' && r.type === GROUP_RECORD && r.entity_id === actorId);
    const flipGroups = [...new Set(groupRecs.map((r) => String(r.data.group)))];
    if (flips.length) {
      await as(tx, CORE_ROLE);
      const mine = (await tx.query(`select group_id from core.group_member where account_id = $1`, [actorId])).rows as Array<{ group_id: string }>;
      flipGroups.push(...mine.map((g) => g.group_id).filter((g) => !flipGroups.includes(g)));
    }
    const regrouped = flipGroups.length ? await groupFlip(k, tx, enabled, actorId, flipGroups) : [];
    const groupAt = groupRecs.at(-1) ?? flips.at(-1);

    // Pass 2: the records, in journal order.
    const out: Change[] = [];
    let cursor = since;
    const sent = new Set<string>(); // relations already given in this answer
    const links = (seq: number, id: string) => {
      for (const rel of relationsOf(id)) {
        if (sent.has(rel.id)) continue;
        sent.add(rel.id);
        out.push({ seq, op: 'link', relation: rel });
      }
    };
    for (const r of rows) {
      cursor = Number(r.seq);
      if (r.kind === 'member') {
        if (flip && flips.includes(r)) for (const c of flip) out.push({ ...c, seq: cursor });
        if (r === groupAt) for (const e of regrouped) out.push({ seq: cursor, op: 'upsert', entity: e });
        continue;
      }
      if (r.kind === 'relation') {
        const rel = r.data as unknown as ClientRelation;
        if (r.op === 'delete') out.push({ seq: cursor, op: 'unlink', id: r.entity_id, type: r.type }); // an id discloses nothing
        else if (sight.seesRelation(rel)) {
          sent.add(rel.id);
          out.push({ seq: cursor, op: 'link', relation: clientRelation({ id: rel.id, type: rel.type, from_id: rel.fromId, to_id: rel.toId, meta: rel.meta, created_by: rel.createdBy, created_at: rel.createdAt, deleted_at: null }) });
        }
        continue;
      }
      const v = seen.get(r);
      if (!v) continue;
      if (v.now) {
        out.push({ seq: cursor, op: 'upsert', entity: entityOf(r) });
      } else if (v.before || (r.op === 'delete' && sight.through(r.acl_ref, r.audience))) {
        // Lost visibility (made private, root narrowed) or deleted: the client must drop it.
        out.push({ seq: cursor, op: 'delete', id: r.entity_id, type: r.type });
      }
      const id = r.entity_id;
      if (v.now && !v.before && gained.has(id)) {
        links(cursor, id);
        if (hasChildren.has(id) && sight.root(id)) {
          out.push({ seq: cursor, op: 'acl', change: 'widened', rootId: id });
          for (const c of children.get(id) ?? []) {
            out.push({ seq: cursor, op: 'upsert', entity: entityOf(c) });
            links(cursor, c.id);
          }
        }
      } else if (!v.now && v.before && hasChildren.has(id)) {
        out.push({ seq: cursor, op: 'acl', change: 'narrowed', rootId: id });
        for (const c of children.get(id) ?? []) out.push({ seq: cursor, op: 'delete', id: c.id, type: c.type });
      }
    }
    // Field classes (ADR 0018 §5): every upsert is cut for this reader — the history rows hold personal fields (never
    // restricted ones: those are not journalled, and are cut from a row older than an admin's tightening here too).
    const upserts = out.flatMap((c) => (c.op === 'upsert' ? [c.entity] : []));
    for (const e of upserts) e.data = syncedData(typeDef(k, e.type), e.data); // those read live
    await redactEntities(k, tx, actorId, upserts);
    return { epoch, cursor, changes: out, more: rows.length === limit };
  });
}

/** The journal record of a group change of one person (`kind: 'member'`, fields.ts `journalGroup`). */
const GROUP_RECORD = 'core.group';

/** A membership record (`sync_log` of kind `member`, ADR 0019 §1): role now and before; null — not a member (joined / left). */
interface MemberRecord {
  accountId?: string;
  role?: string | null;
  prevRole?: string | null;
}

/** The record may have moved the person across `guest` (a join or a removal counts: the client's cache may be from before). */
function guestFlip(data: Record<string, unknown>): boolean {
  const d = data as MemberRecord;
  if (d.role == null || d.prevRole == null) return true;
  return (d.role === 'guest') !== (d.prevRole === 'guest');
}

type Unsequenced = { op: 'upsert'; entity: ClientEntity } | { op: 'delete'; id: string; type: string } | { op: 'link'; relation: ClientRelation } | { op: 'acl'; change: 'widened' | 'narrowed'; rootId: string };

/**
 * What the members marker gives or takes from this reader NOW (ADR 0019 §1) — no entity row was rewritten by the role change.
 * The marked entities not listing the reader: a member gets them (eager ones in full, their relations, `acl.widened` with the
 * eager children of a root), a guest loses them (`acl.narrowed`, the children's deletes); the reader's inbox items about any
 * of them follow (a derived item is never wider than its subject, ADR 0018 §3). Lazy marked entities are not pushed (pages
 * read them), only taken away.
 */
async function memberFlip(tx: Tx, k: Kernel, sight: Sight, enabled: ReadonlySet<string>, actorId: string): Promise<Unsequenced[]> {
  await as(tx, CORE_ROLE);
  const lazy = k.lazyTypes();
  type Row = ClientEntity & { acl_ref: string | null };
  const marked = (
    (
      await tx.query(
        `select id, type, module, title, state, data, version, acl_ref from core.entity
         where deleted_at is null and acl_ref is null and $1::uuid = any(audience) and not ($2::uuid = any(audience))`,
        [AUDIENCE_MEMBERS, actorId],
      )
    ).rows as Row[]
  ).filter((e) => inModules(enabled, e.module, e.data));
  const ids = marked.map((e) => e.id);
  const out: Unsequenced[] = [];
  if (!ids.length) return out;
  const children = (
    (await tx.query(`select id, type, module, title, state, data, version, acl_ref from core.entity where acl_ref = any($1::uuid[]) and deleted_at is null and not (type = any($2::text[]))`, [ids, lazy]))
      .rows as Row[]
  ).filter((c) => inModules(enabled, c.module, c.data));
  const parents = new Set(((await tx.query(`select distinct acl_ref as id from core.entity where acl_ref = any($1::uuid[]) and deleted_at is null`, [ids])).rows as Array<{ id: string }>).map((r) => r.id));
  const items = (
    await tx.query(
      `select i.id, i.type, i.module, i.title, i.state, i.data, i.version, i.acl_ref from core.entity i
       where i.type = $1 and i.deleted_at is null and $2::uuid = any(i.audience)
         and exists (select 1 from core.entity subj where subj.id = (i.data->>'subjectId')::uuid and (subj.id = any($3::uuid[]) or subj.acl_ref = any($3::uuid[])))`,
      [INBOX_TYPE, actorId, ids],
    )
  ).rows as Row[];
  await sight.load([...ids, ...items.map((i) => i.data.subjectId as string)]);
  if (sight.member) {
    const given = marked.filter((e) => !lazy.includes(e.type));
    const shown = [...given.map((e) => e.id), ...children.map((c) => c.id)];
    const touching = await relationsTouching(tx, shown);
    await sight.load(touching.flatMap((r) => [r.fromId, r.toId]));
    const sent = new Set<string>();
    const links = (id: string) => {
      for (const rel of touching) {
        if ((rel.fromId !== id && rel.toId !== id) || sent.has(rel.id) || !sight.seesRelation(rel)) continue;
        sent.add(rel.id);
        out.push({ op: 'link', relation: rel });
      }
    };
    for (const e of given) {
      out.push({ op: 'upsert', entity: entityOf(e) });
      links(e.id);
      if (!parents.has(e.id)) continue;
      out.push({ op: 'acl', change: 'widened', rootId: e.id });
      for (const c of children.filter((x) => x.acl_ref === e.id)) {
        out.push({ op: 'upsert', entity: entityOf(c) });
        links(c.id);
      }
    }
    for (const i of items) if (sight.sees(i.data.subjectId as string)) out.push({ op: 'upsert', entity: entityOf(i) });
  } else {
    for (const e of marked) {
      out.push({ op: 'delete', id: e.id, type: e.type });
      if (!parents.has(e.id)) continue;
      out.push({ op: 'acl', change: 'narrowed', rootId: e.id });
      for (const c of children.filter((x) => x.acl_ref === e.id)) out.push({ op: 'delete', id: c.id, type: c.type });
    }
    for (const i of items) out.push({ op: 'delete', id: i.id, type: i.type });
  }
  return out;
}
