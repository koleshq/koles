/**
 * The graph (ADR 0018 §1): relations between entities, visibility through a root (`acl_ref`), lazy entity types and pages.
 *
 *   relations   core.relation — a typed directed edge between two entities of any modules. Types are declared by modules
 *               (`relations` in the manifest, `<module>.<name>`) and by the core (`core.related`). Written only through the
 *               bus: the core commands core.relation.link / unlink, or `ctx.relate` / `ctx.unrelate` inside a module's
 *               command — audit, idempotency, undo (unlink ↔ link) and the events core.relation.linked / unlinked.
 *               A relation is visible only to whoever sees BOTH ends: in the bootstrap (both ends in it), in the stream
 *               (`link` / `unlink` records of the tenant's journal) and with the page of a lazy end.
 *   acl_ref     an entity whose `acl_ref` is set is seen by whoever sees its root. Widening the root's audience rewrites no
 *               child: the stream tells a new viewer `acl.widened {rootId}` (with the eager children and their relations,
 *               read live) and the client pages the lazy ones; narrowing tells `acl.narrowed {rootId}`.
 *   pages       `GET /v1/entities/page` — the history of lazy types (and any other slice) newest first by (created_at, id),
 *               50 by default, 200 at most; `GET /v1/entities?owner=` — the objects a person owns.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { inModules, KolesError, UnknownField, modulesSql, visible, visibleSql, type Kernel, type TxChange } from './kernel.ts';
import { type RelationTypeDef, type Role, type Source } from './manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import type { ClientEntity } from './sync.ts';
import { editActionOf } from './files.ts';
import { mayChangeCoreEntity } from './discussion.ts';
import { fieldLens, holdsAction, redactEntities } from './fields.ts';
import type { Expectation, TxVersions } from './versions.ts';

/** The core's own relation types (ADR 0018 §1): `core.related` — "related", set by a person. */
export const CORE_RELATIONS: Record<string, RelationTypeDef> = { related: { from: '*', to: '*', cardinality: 'many', title: 'Related' } };

/** A relation as clients receive it (bootstrap, stream, pages). */
export interface ClientRelation {
  id: string;
  type: string;
  fromId: string;
  toId: string;
  meta: Record<string, unknown> | null;
  createdBy: string;
  createdAt: string;
}

/** Page size of `GET /v1/entities/page` (ADR 0018 §1): 50 by default, never more than 200. */
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

/**
 * What a command's relation writes need from the kernel: its transaction, who acts, and where the undo journal, the
 * events and the journal position go. The kernel builds one per command (`runIn`).
 */
export interface GraphWriter {
  tx: Tx;
  kernel: Kernel;
  tenantId: string;
  actorId: string;
  source: Source;
  /** The system actor on an internal entry point: ends need to exist, not to be visible (ADR 0017 §1). */
  system: boolean;
  journal?: TxChange[];
  events: Array<{ name: string; payload: unknown }>;
  /** The last sync journal position this command's relation writes (and core entity writes, `Kernel.writeCore`) took. */
  lastSeq: number | null;
  /** Entities a derived write touched in this transaction, with their version before it (see `Kernel.undo`). */
  touched?: Map<string, number>;
  /** The entity versions of this transaction, and what the command's caller expected of its object (versions.ts). */
  versions?: TxVersions;
  expect?: Expectation;
}

interface EndRow {
  id: string;
  type: string;
  module: string;
  deleted_at: string | null;
  vis: boolean;
}

interface RelationRow {
  id: string;
  type: string;
  from_id: string;
  to_id: string;
  meta: Record<string, unknown> | null;
  created_by: string;
  created_at: string | Date;
  deleted_at: string | Date | null;
}

const iso = (v: string | Date) => new Date(v).toISOString();

export function clientRelation(r: RelationRow): ClientRelation {
  return { id: r.id, type: r.type, fromId: r.from_id, toId: r.to_id, meta: r.meta ?? null, createdBy: r.created_by, createdAt: iso(r.created_at) };
}

/** The module of a relation type: the part before the first dot (`core.related` → `core`). */
export const relationModule = (type: string) => type.slice(0, type.indexOf('.'));

/** `split_part(type)` of core.relation in the enabled modules (or the core's own): a disabled module's relations are hidden. */
const relationEnabledSql = (enabled: string, alias = 'r.') => `(split_part(${alias}type, '.', 1) = 'core' or split_part(${alias}type, '.', 1) = any(${enabled}))`;

/** The next position of the tenant's sync journal (the same counter entity writes bump). */
async function nextSeq(tx: Tx, tenantId: string): Promise<number> {
  const r = await tx.query(
    `insert into core.tenant_sync (tenant_id, seq) values ($1, 1)
     on conflict (tenant_id) do update set seq = core.tenant_sync.seq + 1 returning seq`,
    [tenantId],
  );
  return Number(r.rows[0].seq);
}

async function journalRelation(w: GraphWriter, r: RelationRow, op: 'upsert' | 'delete') {
  w.kernel.metered(w, [{ data: r }]);
  const seq = await nextSeq(w.tx, w.tenantId);
  await w.tx.query(
    `insert into core.sync_log (tenant_id, seq, entity_id, type, module, op, audience, prev_audience, title, state, data, version, kind)
     values ($1, $2, $3, $4, $5, $6, null, null, '', 'open', $7, 1, 'relation')`,
    [w.tenantId, seq, r.id, r.type, relationModule(r.type), op, JSON.stringify(clientRelation(r))],
  );
  w.lastSeq = seq;
  await w.tx.query(`select pg_notify('koles_sync', $1)`, [w.tenantId]);
}

/**
 * A membership of the space changed (ADR 0019 §1): one journal record of kind `member` — the account, its role now and
 * before (null: not a member). No entity row is rewritten: the stream gives that person, read live, what the members
 * marker of an audience opens or closes to them; to any other reader the record is empty.
 */
export async function journalMember(w: { tx: Tx; tenantId: string; lastSeq?: number | null }, accountId: string, role: string | null, prevRole: string | null) {
  await as(w.tx, CORE_ROLE);
  const seq = await nextSeq(w.tx, w.tenantId);
  await w.tx.query(
    `insert into core.sync_log (tenant_id, seq, entity_id, type, module, op, audience, prev_audience, title, state, data, version, kind)
     values ($1, $2, $3, 'core.member', 'core', $4, $5, $5, '', 'open', $6, 1, 'member')`,
    [w.tenantId, seq, accountId, role ? 'upsert' : 'delete', [accountId], JSON.stringify({ accountId, role, prevRole })],
  );
  w.lastSeq = seq;
  await w.tx.query(`select pg_notify('koles_sync', $1)`, [w.tenantId]);
}

/**
 * The ends of a relation as the actor sees them (core role; RLS keeps them in this tenant). An entity of a disabled module
 * is hidden (module-contract rule 6) — as absent as one of another space.
 */
async function loadEnds(w: { tx: Tx; actorId: string; kernel: Kernel }, ids: string[]): Promise<Map<string, EndRow>> {
  const enabled = await w.kernel.enabledModules(w.tx);
  await as(w.tx, CORE_ROLE);
  const rows = (await w.tx.query(`select id, type, module, deleted_at, data->>'parentModule' as parent_module, ${visibleSql('$2')} as vis from core.entity where id = any($1::uuid[])`, [ids, w.actorId]))
    .rows as Array<EndRow & { parent_module: string | null }>;
  return new Map(rows.filter((r) => inModules(enabled, r.module, { parentModule: r.parent_module })).map((r) => [r.id, r]));
}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Link `fromId → toId` with a relation of `type`. Both ends must exist in this space, be live and (for a person) visible —
 * otherwise `not_found`, which does not disclose which; their entity types must match the declaration; the type's module
 * must be enabled. An identical live relation is returned as it is (`created: false`); `cardinality: 'one'` refuses a
 * second relation of the type from the same entity (`conflict`).
 */
export async function link(w: GraphWriter, r: { id?: string; type: string; fromId: string; toId: string; meta?: Record<string, unknown> | null }): Promise<{ id: string; created: boolean }> {
  const rt = await typeOf(w.kernel, w.tx, r.type);
  if (!uuidRe.test(r.fromId) || !uuidRe.test(r.toId)) throw new KolesError('bad_input', 'relation ends are entity ids');
  if (r.fromId === r.toId) throw new KolesError('bad_input', 'an entity cannot be related to itself');
  const ends = await loadEnds(w, [r.fromId, r.toId]);
  const from = ends.get(r.fromId);
  const to = ends.get(r.toId);
  for (const e of [from, to]) if (!e || e.deleted_at || (!w.system && !e.vis)) throw new KolesError('not_found', 'object not found');
  if (rt.def.from !== '*' && from!.type !== rt.def.from) throw new KolesError('bad_input', `${r.type} goes from ${rt.def.from}, not from ${from!.type}`);
  if (rt.def.to !== '*' && to!.type !== rt.def.to) throw new KolesError('bad_input', `${r.type} goes to ${rt.def.to}, not to ${to!.type}`);
  const live = (await w.tx.query(`select id, to_id from core.relation where type = $1 and from_id = $2 and deleted_at is null`, [r.type, r.fromId])).rows as Array<{ id: string; to_id: string }>;
  const same = live.find((x) => x.to_id === r.toId);
  if (same) return { id: same.id, created: false };
  if (rt.def.cardinality === 'one' && live.length) throw new KolesError('conflict', `${r.type} allows one relation from an entity; unlink the existing one first`);
  const id = r.id ?? randomUUID();
  const row = (
    await w.tx.query(`insert into core.relation (tenant_id, id, type, from_id, to_id, meta, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning *`, [
      w.tenantId,
      id,
      r.type,
      r.fromId,
      r.toId,
      r.meta == null ? null : JSON.stringify(r.meta),
      w.actorId,
    ])
  ).rows[0] as RelationRow;
  await journalRelation(w, row, 'upsert');
  if (w.journal && !w.journal.some((j) => j.id === id)) {
    w.journal.push({ id, type: r.type, module: rt.module, title: r.type, version: 0, prev: null, kind: 'relation', relation: { type: r.type, fromId: r.fromId, toId: r.toId, meta: r.meta ?? null } });
  }
  w.events.push({ name: 'core.relation.linked', payload: { id, type: r.type, fromId: r.fromId, toId: r.toId } });
  return { id, created: true };
}

/** A declared relation type whose module is enabled in this space (a disabled module's types are not created). */
async function typeOf(k: Kernel, tx: Tx, type: string): Promise<{ module: string; def: RelationTypeDef }> {
  const rt = k.relationType(type);
  if (!rt) throw new KolesError('bad_input', `unknown relation type ${type}`);
  if (rt.module !== 'core' && !(await k.enabledModules(tx)).has(rt.module)) throw new KolesError('module_disabled', `module ${rt.module} is not enabled`);
  return rt;
}

/** Unlink (soft) a live relation, by id or by type and ends. A missing or already unlinked one is a no-op (`false`). */
export async function unlink(w: GraphWriter, sel: { id: string } | { type: string; fromId: string; toId: string }): Promise<RelationRow | null> {
  await as(w.tx, CORE_ROLE);
  const row = (
    'id' in sel
      ? await w.tx.query(`update core.relation set deleted_at = now() where id = $1 and deleted_at is null returning *`, [sel.id])
      : await w.tx.query(`update core.relation set deleted_at = now() where type = $1 and from_id = $2 and to_id = $3 and deleted_at is null returning *`, [sel.type, sel.fromId, sel.toId])
  ).rows[0] as RelationRow | undefined;
  if (!row) return null;
  await journalRelation(w, row, 'delete');
  if (w.journal && !w.journal.some((j) => j.id === row.id)) {
    const relation = { type: row.type, fromId: row.from_id, toId: row.to_id, meta: row.meta ?? null };
    w.journal.push({
      id: row.id,
      type: row.type,
      module: relationModule(row.type),
      title: row.type,
      version: 0,
      prev: { title: row.type, state: 'open', audience: null, data: { ...relation }, deleted: false, version: 0 },
      kind: 'relation',
      relation,
    });
  }
  w.events.push({ name: 'core.relation.unlinked', payload: { id: row.id, type: row.type, fromId: row.from_id, toId: row.to_id } });
  return row;
}

/**
 * A person may link from an entity when they see both ends and their role holds the edit action of the `from` entity's
 * type in its module (`entities.<type>.edit`, else the action of `<type>.update`; ADR 0018 §1). From a core entity: the
 * right to change it — a message's author, a discussion's manager (ADR 0018 §2, `mayChangeCoreEntity`); a file takes none.
 */
async function assertMayLink(ctx: CoreCommandContext, fromId: string, toId: string) {
  const ends = await loadEnds({ tx: ctx.tx, actorId: ctx.actorId, kernel: ctx.kernel }, [fromId, toId]);
  for (const id of [fromId, toId]) {
    const e = ends.get(id);
    if (!e || e.deleted_at || !e.vis) throw new KolesError('not_found', 'object not found');
  }
  const from = ends.get(fromId)!;
  if (!ctx.role) throw new KolesError('not_a_member', 'not a member of this space');
  if (from.module === 'core') {
    if (!(await mayChangeCoreEntity(ctx, from))) throw new KolesError('forbidden', `${ctx.role} may not change this ${from.type}`);
    return;
  }
  const edit = editActionOf(ctx.kernel, from.module, from.type);
  // the role's action or a group's (ADR 0018 §6)
  if (!edit || !(await holdsAction(ctx.kernel, ctx.tx, from.module, edit.roles, ctx.role, ctx.actorId, edit.action))) throw new KolesError('forbidden', `${ctx.role} may not change this ${from.type}`);
}

/** The relation writer the kernel hands every core handler (`KernelCommandContext.graph`). */
function writerOf(ctx: CoreCommandContext): GraphWriter {
  const w = (ctx as CoreCommandContext & { graph?: GraphWriter }).graph;
  if (!w) throw new Error('relation commands run on the kernel bus only');
  return w;
}

const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const relationType = z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/, 'a relation type is <module>.<name>');

export const GRAPH_COMMANDS: Record<string, CoreCommandDef> = {
  'core.relation.link': def({
    description: 'Relate two entities with a relation type (ADR 0018 §1). Needs the right to change the `from` entity and to see both ends.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ type: relationType, fromId: z.uuid(), toId: z.uuid(), meta: z.record(z.string(), z.unknown()).nullish() }),
    handler: async (ctx, i) => {
      await typeOf(ctx.kernel, ctx.tx, i.type);
      await assertMayLink(ctx, i.fromId, i.toId);
      return link(writerOf(ctx), i);
    },
  }),
  'core.relation.unlink': def({
    description: 'Remove a relation (ADR 0018 §1); undo links it again. Needs the right to change its `from` entity.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      const r = (await ctx.tx.query(`select from_id, to_id from core.relation where id = $1 and deleted_at is null`, [i.id])).rows[0] as { from_id: string; to_id: string } | undefined;
      if (!r) throw new KolesError('not_found', 'relation not found');
      await assertMayLink(ctx, r.from_id, r.to_id);
      const row = await unlink(writerOf(ctx), { id: i.id });
      return { id: i.id, unlinked: !!row };
    },
  }),
};

/* ------------------------------------------------------------------ reading */

interface SightRow {
  id: string;
  module: string;
  audience: string[] | null;
  acl_ref: string | null;
  deleted_at: string | null;
  parent_module: string | null;
}

/**
 * Who sees what, NOW, for one reader of the stream: entities are loaded on demand (with their roots), then asked. The
 * stream's rows are history; the visibility of a child through its root and of a relation through its ends is decided
 * on read (ADR 0018 §1), so a widened root never rewrites its children.
 */
export class Sight {
  private readonly rows = new Map<string, SightRow | null>();
  /** The reader is a member of the space whose role is not `guest` — now (the members marker, ADR 0019 §1); read on first load. */
  private memberNow: boolean | null = null;
  private readonly tx: Tx;
  private readonly actorId: string;
  private readonly enabled: ReadonlySet<string>;
  constructor(tx: Tx, actorId: string, enabled: ReadonlySet<string>) {
    this.tx = tx;
    this.actorId = actorId;
    this.enabled = enabled;
  }

  async load(ids: Iterable<string | null | undefined>) {
    if (this.memberNow === null) {
      await as(this.tx, CORE_ROLE);
      const r = (await this.tx.query(`select role from core.membership where account_id = $1`, [this.actorId])).rows[0] as { role: string } | undefined;
      this.memberNow = !!r && r.role !== 'guest';
    }
    const want = [...new Set([...ids].filter((x): x is string => !!x && !this.rows.has(x)))];
    if (!want.length) return;
    await as(this.tx, CORE_ROLE);
    const got = (await this.tx.query(`select id, module, audience, acl_ref, deleted_at, data->>'parentModule' as parent_module from core.entity where id = any($1::uuid[])`, [want])).rows as SightRow[];
    for (const id of want) this.rows.set(id, null);
    for (const r of got) this.rows.set(r.id, r);
    await this.load(got.map((r) => r.acl_ref)); // their roots (one level: the kernel stores roots only)
  }

  /** The reader passes the members marker now (loaded by `load`). */
  get member(): boolean {
    return this.memberNow ?? false;
  }

  /** An audience lets the reader in: null, listed, or the members marker while the reader is not a guest. */
  admits(audience: string[] | null): boolean {
    return visible(audience, this.actorId, this.member);
  }

  /** The root is live and its own audience lets the reader in. */
  root(id: string): boolean {
    const r = this.rows.get(id);
    return !!r && !r.deleted_at && this.admits(r.audience);
  }

  /** Visibility by a (historical) audience or, for a child, by its root now. */
  through(aclRef: string | null, audience: string[] | null): boolean {
    return aclRef ? this.root(aclRef) : this.admits(audience);
  }

  /** A live entity of an enabled module the reader sees now. */
  sees(id: string): boolean {
    const r = this.rows.get(id);
    if (!r || r.deleted_at || !inModules(this.enabled, r.module, { parentModule: r.parent_module })) return false;
    return this.through(r.acl_ref, r.audience);
  }

  /** A relation is visible when its type's module is enabled and the reader sees both ends. */
  seesRelation(r: { type: string; fromId: string; toId: string }): boolean {
    const m = relationModule(r.type);
    return (m === 'core' || this.enabled.has(m)) && this.sees(r.fromId) && this.sees(r.toId);
  }
}

/** Live relations touching `ids` (either end), core role. */
export async function relationsTouching(tx: Tx, ids: string[]): Promise<ClientRelation[]> {
  if (!ids.length) return [];
  await as(tx, CORE_ROLE);
  const rows = (await tx.query(`select * from core.relation where deleted_at is null and (from_id = any($1::uuid[]) or to_id = any($1::uuid[]))`, [ids])).rows as RelationRow[];
  return rows.map(clientRelation);
}

/** The entity filter bootstrap and pages share: live, of an enabled module, visible to the actor (roots included). */
const readableSql = (alias: string, enabled: string, actor: string) => `${alias}deleted_at is null and ${modulesSql(enabled, alias)} and ${visibleSql(actor, `${alias}audience`)}`;

/**
 * Bootstrap's relations: live, of an enabled type, both ends in the bootstrap (readable and not of a lazy type). The live
 * relations are taken first (a materialized CTE) and their ends read by id: joined the other way round, the planner crossed
 * every readable entity with every other one before it met the relations — 2 s for 17 relations among 900 entities.
 */
export async function bootstrapRelations(tx: Tx, enabled: string[], actorId: string, lazy: string[]): Promise<ClientRelation[]> {
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `with r as materialized (select * from core.relation r where r.deleted_at is null and ${relationEnabledSql('$1')})
       select r.* from r
       join core.entity f on f.id = r.from_id and ${readableSql('f.', '$1', '$2')} and not (f.type = any($3::text[]))
       join core.entity t on t.id = r.to_id and ${readableSql('t.', '$1', '$2')} and not (t.type = any($3::text[]))`,
      [enabled, actorId, lazy],
    )
  ).rows as RelationRow[];
  return rows.map(clientRelation);
}

/** A page query (ADR 0018 §1). At least one of `type`, `aclRef`, `parent`, `owner`. */
export interface PageQuery {
  type?: string;
  /** Children of this root of visibility (an id that has a root itself is taken as that root). */
  aclRef?: string;
  /** Entities whose snapshot `data.parentId` is this id (a thread's replies). */
  parent?: string;
  /** Entities this person owns (`GET /v1/entities?owner=`). */
  owner?: string;
  /** The `next` cursor of the previous page. */
  before?: string;
  limit?: number | string;
  /** The rest is what a token's reads add (ADR 0023). Exactly these entities. */
  ids?: string[];
  /** Entities of these types only; an empty list is no type at all. */
  types?: readonly string[];
  /** Entities that belong to this one: seen through it, its children, the messages of its discussion, what is about it. */
  within?: string;
  where?: Where;
  /** The only modules to read. */
  modules?: readonly string[];
}

export type Scalar = string | number | boolean;
export type Condition = Scalar | null | { in: Scalar[] } | { has: Scalar } | { null: boolean } | { lt?: string | number; lte?: string | number; gt?: string | number; gte?: string | number };
/** Conditions on the snapshot's public fields (and `state`), all of them at once. */
export type Where = Record<string, Condition>;
export const WHERE_MAX = 6;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COMPARE = { lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

/** Conditions → SQL; names and values are bind parameters added to `params`. */
function whereSql(where: Where, params: unknown[]): string {
  const bind = (v: unknown, type: string) => `$${params.push(v)}::${type}`;
  return Object.entries(where)
    .map(([name, c]) => {
      const f = name === 'state' ? `to_jsonb(e.state)` : `(e.data -> ${bind(name, 'text')})`;
      const isNull = `coalesce(${f}, 'null'::jsonb) = 'null'::jsonb`;
      if (c === null) return isNull;
      if (typeof c !== 'object') return `${f} = ${bind(JSON.stringify(c), 'jsonb')}`;
      if ('null' in c) return c.null ? isNull : `not (${isNull})`;
      if ('in' in c) return `${f} = any(${bind(c.in.map((v) => JSON.stringify(v)), 'jsonb[]')})`;
      if ('has' in c) return `(jsonb_typeof(${f}) = 'array' and ${f} @> ${bind(JSON.stringify(c.has), 'jsonb')})`;
      return Object.entries(c)
        .map(([op, v]) => {
          const sign = COMPARE[op as keyof typeof COMPARE];
          // a case: the cast must not meet a value of another type, whatever order the planner takes
          return typeof v === 'number'
            ? `case when jsonb_typeof(${f}) = 'number' then (${f} #>> '{}')::numeric ${sign} ${bind(v, 'numeric')} else false end`
            : `case when jsonb_typeof(${f}) = 'string' then (${f} #>> '{}') collate "C" ${sign} ${bind(v, 'text')} else false end`;
        })
        .join(' and ');
    })
    .map((s) => ` and (${s})`)
    .join('');
}

export interface Page {
  /** Newest first by (created_at, id). */
  entities: ClientEntity[];
  /** Live relations touching these entities whose both ends the caller sees. */
  relations: ClientRelation[];
  /** The cursor of the next (older) page; null — this was the last. */
  next: string | null;
}

const cursorOf = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString('base64url');
function parseCursor(c: string): { at: string; id: string } {
  const [at, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (!at || !id || !uuidRe.test(id) || Number.isNaN(Date.parse(at))) throw new KolesError('bad_input', 'bad page cursor');
  return { at, id };
}

export function pageLimit(raw: number | string | undefined): number {
  if (raw === undefined || raw === '') return PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new KolesError('bad_input', `limit is an integer from 1 to ${PAGE_MAX}`);
  return Math.min(n, PAGE_MAX);
}

/** One page of entities the caller may read — the history of a lazy type, a root's children, a person's objects. */
export async function page(k: Kernel, tenantId: string, actorId: string, q: PageQuery): Promise<Page> {
  const limit = pageLimit(q.limit);
  for (const [name, v] of [['aclRef', q.aclRef], ['parent', q.parent], ['owner', q.owner], ['within', q.within], ...(q.ids ?? []).map((id) => ['ids', id] as const)] as const) {
    if (v !== undefined && !uuidRe.test(v)) throw new KolesError('bad_input', `${name} is an id`);
  }
  if (!q.type && !q.aclRef && !q.parent && !q.owner && !q.ids && !q.within) throw new KolesError('bad_input', 'a page needs type, aclRef, parent or owner');
  const cur = q.before ? parseCursor(q.before) : null;
  const fields = Object.keys(q.where ?? {});
  if (fields.length > WHERE_MAX) throw new KolesError('bad_input', `where takes at most ${WHERE_MAX} conditions`);
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    let root = q.aclRef ?? null;
    if (root) root = ((await tx.query(`select coalesce(acl_ref, id) as root from core.entity where id = $1`, [root])).rows[0]?.root as string | undefined) ?? root;
    const params: unknown[] = [enabled, actorId, q.type ?? null, root, q.parent ?? null, q.owner ?? null, cur?.at ?? null, cur?.id ?? null, limit + 1, q.ids ?? null, q.types ?? null, q.within ?? null];
    const scope = `${readableSql('e.', '$1', '$2')}
           and ($3::text is null or e.type = $3) and ($4::uuid is null or e.acl_ref = $4) and ($5::text is null or e.data->>'parentId' = $5)
           and ($6::uuid is null or e.owner_id = $6) and ($10::uuid[] is null or e.id = any($10)) and ($11::text[] is null or e.type = any($11))
           and ($12::uuid is null or e.acl_ref = $12 or $12::text in (e.data->>'parentId', e.data->>'discussionId', e.data->>'subjectId'))`;
    if (q.where && !(await fieldsKnown(k, tx, q, fields, scope, params))) return { entities: [], relations: [], next: null };
    const filter = q.where ? whereSql(q.where, params) : '';
    const rows = (
      await tx.query(
        `select e.id, e.type, e.module, e.title, e.state, e.data, e.version, e.acl_ref,
                to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
         from core.entity e
         where ${scope}${filter}
           and ($7::timestamptz is null or (e.created_at, e.id) < ($7::timestamptz, $8::uuid))
         order by e.created_at desc, e.id desc
         limit $9`,
        params,
      )
    ).rows as Array<ClientEntity & { acl_ref: string | null; at: string }>;
    const more = rows.length > limit;
    const slice = rows.slice(0, limit);
    const entities = slice.map(({ acl_ref, at: _at, ...e }) => (acl_ref ? { ...e, aclRef: acl_ref } : e));
    await redactEntities(k, tx, actorId, entities); // field classes (ADR 0018 §5)
    const touching = await relationsTouching(tx, entities.map((e) => e.id));
    const sight = new Sight(tx, actorId, new Set(enabled));
    await sight.load(touching.flatMap((r) => [r.fromId, r.toId]));
    const last = slice.at(-1);
    return { entities, relations: touching.filter((r) => sight.seesRelation(r)), next: more && last ? cursorOf(last.at, last.id) : null };
  }, q.modules);
}

/**
 * Only public fields may be asked about: `salary > N` asked often enough reads the value without showing it. A closed field
 * and one that no object the caller sees has are refused with the same words; false — there is nothing to filter at all.
 */
async function fieldsKnown(k: Kernel, tx: Tx, q: PageQuery, names: string[], scope: string, params: unknown[]): Promise<boolean> {
  // the scope alone: its parameters are $1–$12, the unused ones ($7–$9) still need a type
  const typed = `$7::timestamptz is not distinct from $7 and $8::uuid is not distinct from $8 and $9::int is not null`;
  const any = async (more: string, extra: unknown[]) => !!(await tx.query(`select 1 from core.entity e where ${scope} and ${typed} ${more} limit 1`, [...params, ...extra])).rowCount;
  if (!(await any('', []))) return false;
  const lens = await fieldLens(k, tx, []);
  const types = q.type ? [q.type] : (q.types ?? []);
  await as(tx, CORE_ROLE);
  for (const f of names) {
    if (f === 'state') continue;
    if (!FIELD.test(f) || types.some((t) => lens.classes.classOf(t, f) !== 'public') || !(await any(`and e.data ? $13::text`, [f]))) {
      throw new UnknownField(`where: no field ${JSON.stringify(f.slice(0, 64))} to filter by`);
    }
  }
  return true;
}

/**
 * One entity the caller may read, by id — the same read rule as a page (a lazy one included): a search hit that is not in
 * the client's store yet, found by its module (M1: a message opens its channel and scrolls to it). null — none to read.
 */
export async function entityById(k: Kernel, tenantId: string, actorId: string, id: string): Promise<ClientEntity | null> {
  if (!uuidRe.test(id)) throw new KolesError('bad_input', 'an entity id');
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const r = (
      await tx.query(`select e.id, e.type, e.module, e.title, e.state, e.data, e.version, e.acl_ref from core.entity e where e.id = $3 and ${readableSql('e.', '$1', '$2')}`, [enabled, actorId, id])
    ).rows[0] as (ClientEntity & { acl_ref: string | null }) | undefined;
    if (!r) return null;
    const { acl_ref, ...e } = r;
    const out: ClientEntity = acl_ref ? { ...e, aclRef: acl_ref } : e;
    await redactEntities(k, tx, actorId, [out]); // field classes (ADR 0018 §5): the key is absent, not empty
    return out;
  });
}

