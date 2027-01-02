/**
 * Field sensitivity classes and groups of modules (ADR 0014, ADR 0018 §5–6) — the one point where a field is cut.
 *
 *   classes     every field of an entity type is `public` (default), `personal` or `restricted` — declared by the module
 *               (`entities.<type>.fields`), overridden by an admin of the space (core.field_class_override, both ways,
 *               `core.field.setClass`). `searchable ⊆ public`, else the server does not start (`checkFields`).
 *   audiences   who reads the fields of a class of one object — the module's rule in terms of relations (0014 §2), passed as
 *               `ctx.entity({ classAudience: { personal, restricted } })`, each `{ accounts, groups }`; stored in
 *               core.entity.class_audience. An absent audience admits nobody.
 *   personal    streamed, but cut on every read for whoever is outside its audience — the key is absent, never empty:
 *               bootstrap, the stream, pages, one entity by id, a module's query result, `ctx.getEntity`, AI context, export.
 *   restricted  never streamed: kept in core.entity.data, never written to core.sync_log (and cut from any older row on
 *               read); read only through `readRestricted` (`GET /v1/entities/:id/restricted`), every read an audit row
 *               `core.field.read { entityId, fields, channel }` — one per session and read in 15 minutes. Never read for
 *               an AI context, personal or shared (D63): a person asks for it through the UI/API, not through the model.
 *   writing     «не видишь — не меняешь» (D61): a person's write that changes a non-public field they do not read is refused
 *               (`forbidden`, by the field's name) — the whole command, the whole batch; the same audiences as the read, taken
 *               before the write. Not checked: a new object, the system actor; an undo may set a field back (`checkFieldWrite`).
 *   events      a module's event payload carries public fields only: `emit` refuses a top-level key that is a non-public
 *               field of the module's types; a field an admin made non-public is dropped from the payload on its way out.
 *   groups      `permissions.groups: { [name]: action[] }` → `<module>.<name>`; members set by owners and admins
 *               (`core.group.add / remove`, audited, undoable); a group's actions add to the role's in `ctx.can` and in the
 *               bus; a group is an audience of a class. A guest is never in a group; a disabled module's groups do not act.
 *   reclass     the internal job `core.field.reclass`: after an admin changes a class, re-journals the type's live entities
 *               (the stream then gives every reader the value or takes it away — a tightened field is cleaned from the
 *               clients live) and re-indexes their search text; ≤ 60 s for 10 000 entities.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { inModules, KolesError, modulesSql, visibleSql, type Kernel, type TxChange } from './kernel.ts';
import { actionsOf, searchTextOf, type ClassAudience, type EntityTypeDef, type Role } from './manifest.ts';
import type { ManifestJson } from './export.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import type { ClientEntity } from './sync.ts';
import { SYSTEM_ACTOR_ID } from './system.ts';

export type FieldClass = 'public' | 'personal' | 'restricted';
export const FIELD_CLASSES: readonly FieldClass[] = ['public', 'personal', 'restricted'];
/** Through what a `restricted` field was read (ADR 0014 §4, ADR 0018 §5). */
export type ReadChannel = 'ui' | 'api' | 'ai' | 'export';
/** A repeat of the same read by the same session within this window writes no new audit row (0014: "batched per session"). */
export const READ_AUDIT_WINDOW_MS = 15 * 60_000;

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const GROUP_RE = /^[a-z][a-z0-9_]*$/;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------------ declaration */

/** The actions a module knows: its commands', its roles' and its types' edit actions. */
function knownActions(m: Pick<ManifestJson, 'commands' | 'permissions' | 'entities'>): Set<string> {
  const out = new Set<string>();
  for (const c of Object.values(m.commands)) if (c.action) out.add(c.action);
  for (const list of Object.values(m.permissions.roles)) for (const a of list ?? []) out.add(a);
  for (const d of Object.values(m.entities)) if (d.edit) out.add(d.edit);
  return out;
}

/**
 * Registration check of a manifest (the server does not start on a failure): field classes are known, `searchable ⊆ public`,
 * groups are snake_case and grant only actions of this module, a type's `readAudit` is an action of the module (ADR 0021).
 */
export function checkFields(m: Pick<ManifestJson, 'name' | 'entities' | 'permissions' | 'commands'> & Partial<Pick<ManifestJson, 'queries'>>): void {
  for (const [t, d] of Object.entries(m.entities)) {
    for (const [f, c] of Object.entries(d.fields ?? {})) {
      if (!FIELD_RE.test(f)) throw new Error(`${m.name}.${t}: field name ${f} is not a snapshot key`);
      if (!FIELD_CLASSES.includes(c)) throw new Error(`${m.name}.${t}: field ${f} has the class ${c}; one of ${FIELD_CLASSES.join(', ')}`);
    }
    for (const f of d.searchable ?? []) {
      const c = d.fields?.[f] ?? 'public';
      if (c !== 'public') throw new Error(`${m.name}.${t}: searchable field ${f} is ${c} — only public fields are searchable (ADR 0018 §5)`);
    }
  }
  const known = knownActions(m);
  for (const [t, d] of Object.entries(m.entities))
    if (d.readAudit !== undefined && !known.has(d.readAudit)) throw new Error(`${m.name}.${t}: readAudit ${d.readAudit} is not an action of the module (ADR 0021)`);
  for (const [t, d] of Object.entries(m.entities)) if (d.action !== undefined && !known.has(d.action)) throw new Error(`${m.name}.${t}: action ${d.action} is not an action of the module (ADR 0023)`);
  for (const [q, d] of Object.entries(m.queries ?? {})) if (d.action !== undefined && d.action !== '*' && !known.has(d.action)) throw new Error(`${q}: action ${d.action} is not an action of the module (ADR 0023)`);
  for (const [g, actions] of Object.entries(m.permissions.groups ?? {})) {
    if (!GROUP_RE.test(g)) throw new Error(`${m.name}: group ${g} — the name is snake_case, without the module prefix`);
    for (const a of actions) if (!known.has(a)) throw new Error(`${m.name}: group ${g} grants ${a}, which is not an action of the module`);
  }
}

/** Every group the installed modules declare: `<module>.<name>` → its module and actions. */
export function declaredGroups(k: Kernel): Map<string, { module: string; name: string; actions: readonly string[] }> {
  const out = new Map<string, { module: string; name: string; actions: readonly string[] }>();
  for (const m of k.manifests()) for (const [g, actions] of Object.entries(m.permissions.groups ?? {})) out.set(`${m.name}.${g}`, { module: m.name, name: g, actions });
  return out;
}

/** The declaration of a module's entity type (`<module>.<type>`), if the module is installed. */
export function typeDef(k: Kernel, type: string): EntityTypeDef | undefined {
  const i = type.indexOf('.');
  if (i < 1) return undefined;
  const m = k.manifestJson(type.slice(0, i));
  return m && Object.hasOwn(m.entities, type.slice(i + 1)) ? m.entities[type.slice(i + 1)] : undefined;
}

/* ------------------------------------------------------------------ classes in a space */

/** The effective classes of the current space: the modules' declarations under the admins' overrides. */
export class FieldClasses {
  private readonly cache = new Map<string, ReadonlyMap<string, FieldClass>>();
  private readonly k: Kernel;
  private readonly overrides: ReadonlyMap<string, ReadonlyMap<string, FieldClass>>;
  constructor(k: Kernel, overrides: ReadonlyMap<string, ReadonlyMap<string, FieldClass>>) {
    this.k = k;
    this.overrides = overrides;
  }

  /** The non-public fields of a type and their classes (core types have none). */
  of(type: string): ReadonlyMap<string, FieldClass> {
    let m = this.cache.get(type);
    if (!m) {
      const all = new Map<string, FieldClass>(Object.entries(typeDef(this.k, type)?.fields ?? {}));
      for (const [f, c] of this.overrides.get(type) ?? []) all.set(f, c);
      m = new Map([...all].filter(([, c]) => c !== 'public'));
      this.cache.set(type, m);
    }
    return m;
  }

  classOf(type: string, field: string): FieldClass {
    return this.of(type).get(field) ?? 'public';
  }

  /** The type has a field that is not public here. */
  hides(type: string): boolean {
    return this.of(type).size > 0;
  }

  restricted(type: string): string[] {
    return [...this.of(type)].flatMap(([f, c]) => (c === 'restricted' ? [f] : []));
  }

  /** The declaration with `searchable` narrowed to what is public here (an admin may have made a searchable field personal). */
  searchDef(type: string): EntityTypeDef | undefined {
    const d = typeDef(this.k, type);
    if (!d?.searchable?.length) return d;
    return { ...d, searchable: d.searchable.filter((f) => this.classOf(type, f) === 'public') };
  }
}

/** The classes of the transaction's space (core role; `types` — only these types' overrides). */
export async function fieldClassesIn(k: Kernel, tx: Tx, types?: string[]): Promise<FieldClasses> {
  await as(tx, CORE_ROLE);
  const rows = (
    types
      ? await tx.query(`select type, field, class from core.field_class_override where type = any($1::text[])`, [types])
      : await tx.query(`select type, field, class from core.field_class_override`)
  ).rows as Array<{ type: string; field: string; class: FieldClass }>;
  const map = new Map<string, Map<string, FieldClass>>();
  for (const r of rows) {
    const m = map.get(r.type) ?? new Map<string, FieldClass>();
    m.set(r.field, r.class);
    map.set(r.type, m);
  }
  return new FieldClasses(k, map);
}

/** A snapshot as it goes into core.sync_log: without its `restricted` fields (they are never streamed). */
export function syncData(classes: FieldClasses, type: string, data: Record<string, unknown>): Record<string, unknown> {
  const cut = classes.restricted(type).filter((f) => Object.hasOwn(data, f));
  if (!cut.length) return data;
  const out = { ...data };
  for (const f of cut) delete out[f];
  return out;
}

/** The search text of a write: the searchable fields that are public in this space. */
export function searchTextIn(classes: FieldClasses, type: string, e: { title: string; data: Record<string, unknown> }): string {
  return searchTextOf(classes.searchDef(type), e);
}

/* ------------------------------------------------------------------ groups */

/**
 * The groups each of `accounts` is in, in the transaction's space (core role): only members whose role is not `guest`, only
 * groups declared by a module enabled here — a guest's or a disabled module's group does not act.
 */
export async function groupsOf(k: Kernel, tx: Tx, accounts: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>(accounts.map((a) => [a, new Set<string>()]));
  const declared = declaredGroups(k);
  if (!declared.size || !accounts.length) return out;
  const enabled = await k.enabledModules(tx);
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `select g.account_id, g.group_id from core.group_member g join core.membership m on m.tenant_id = g.tenant_id and m.account_id = g.account_id
       where g.account_id = any($1::uuid[]) and m.role <> 'guest'`,
      [accounts.filter((a) => uuidRe.test(a))],
    )
  ).rows as Array<{ account_id: string; group_id: string }>;
  for (const r of rows) {
    const g = declared.get(r.group_id);
    if (g && enabled.has(g.module)) out.get(r.account_id)?.add(r.group_id);
  }
  return out;
}

/** The actions `actorId`'s groups add in `module` (not for a guest or a non-member). Core role. */
export async function groupActions(k: Kernel, tx: Tx, module: string, actorId: string, role: Role | null): Promise<string[]> {
  if (!role || role === 'guest') return [];
  const mine = [...declaredGroups(k)].filter(([, g]) => g.module === module);
  if (!mine.length) return [];
  await as(tx, CORE_ROLE);
  const rows = (await tx.query(`select group_id from core.group_member where account_id = $1 and group_id = any($2::text[])`, [actorId, mine.map(([n]) => n)])).rows as Array<{ group_id: string }>;
  const held = new Set(rows.map((r) => r.group_id));
  return [...new Set(mine.flatMap(([n, g]) => (held.has(n) ? g.actions : [])))];
}

/**
 * Whether the actor may perform a permission action of a module (ADR 0018 §6): the role's actions or any group's. The
 * bus (`ctx.can`, a command's action) and the core's edit checks (link, attach, a bound discussion) share it.
 */
export async function holdsAction(k: Kernel, tx: Tx, module: string, roles: Partial<Record<Role, string[]>>, role: Role | null, actorId: string, action: string): Promise<boolean> {
  if (!role) return false;
  if (actionsOf(roles, role).includes(action)) return true;
  return (await groupActions(k, tx, module, actorId, role)).includes(action);
}

/* ------------------------------------------------------------------ cutting */

const audienceOf = (ca: unknown, cls: 'personal' | 'restricted'): { accounts: string[]; groups: string[] } => {
  const a = (ca as ClassAudience | null | undefined)?.[cls];
  return { accounts: Array.isArray(a?.accounts) ? a.accounts : [], groups: Array.isArray(a?.groups) ? a.groups : [] };
};

/** The readers of one read (their groups loaded) and the space's classes: cuts snapshots for them. */
export class FieldLens {
  readonly classes: FieldClasses;
  private readonly groups: ReadonlyMap<string, ReadonlySet<string>>;
  constructor(classes: FieldClasses, groups: ReadonlyMap<string, ReadonlySet<string>>) {
    this.classes = classes;
    this.groups = groups;
  }

  /** The groups of a reader that act in this space now (loaded by `fieldLens`). */
  groupsOf(reader: string): ReadonlySet<string> {
    return this.groups.get(reader) ?? new Set();
  }

  /** The reader is in the audience of the class of this object. */
  admits(ca: unknown, cls: 'personal' | 'restricted', reader: string): boolean {
    const a = audienceOf(ca, cls);
    if (a.accounts.includes(reader)) return true;
    const mine = this.groups.get(reader);
    return !!mine && a.groups.some((g) => mine.has(g));
  }

  /**
   * The snapshot as `reader` reads it anywhere but the audited restricted read: `restricted` fields never, `personal` ones
   * inside their audience. The same object when nothing is cut.
   */
  view(type: string, data: Record<string, unknown>, ca: unknown, reader: string): Record<string, unknown> {
    const hidden = this.classes.of(type);
    if (!hidden.size || !data) return data;
    let out: Record<string, unknown> | null = null;
    for (const [f, c] of hidden) {
      if (!Object.hasOwn(data, f)) continue;
      if (c === 'personal' && this.admits(ca, 'personal', reader)) continue;
      out ??= { ...data };
      delete out[f];
    }
    return out ?? data;
  }

  /**
   * The snapshot the AI context may carry for `viewers` (ADR 0018 §5, D63): `restricted` fields never — the AI does not read
   * them for a context, personal or shared; a `personal` field only when every viewer is in its audience (one viewer: the
   * caller alone; several: the intersection, ADR 0011). The same object when nothing is cut.
   */
  shared(type: string, data: Record<string, unknown>, ca: unknown, viewers: readonly string[]): Record<string, unknown> {
    const hidden = this.classes.of(type);
    if (!hidden.size || !data) return data;
    let out: Record<string, unknown> | null = null;
    for (const [f, c] of hidden) {
      if (!Object.hasOwn(data, f)) continue;
      if (c === 'personal' && viewers.every((v) => this.admits(ca, 'personal', v))) continue;
      out ??= { ...data };
      delete out[f];
    }
    return out ?? data;
  }
}

/** A lens for `readers` in the transaction's space (core role afterwards). */
export async function fieldLens(k: Kernel, tx: Tx, readers: string[]): Promise<FieldLens> {
  const classes = await fieldClassesIn(k, tx); // leaves the core role on
  const groups = await groupsOf(k, tx, readers); // so does this, when it reads anything
  return new FieldLens(classes, groups);
}

/** Class audiences of these entities (core role). */
async function audiencesOf(tx: Tx, ids: string[]): Promise<Map<string, unknown>> {
  if (!ids.length) return new Map();
  await as(tx, CORE_ROLE);
  const rows = (await tx.query(`select id, class_audience from core.entity where id = any($1::uuid[])`, [ids])).rows as Array<{ id: string; class_audience: unknown }>;
  return new Map(rows.map((r) => [r.id, r.class_audience]));
}

/**
 * Cut client entities for one reader, in place (a new `data` object where something is cut): the bootstrap, a page, one by
 * id and every upsert of the stream go through here. Class audiences are read live, for the types that hide something.
 */
export async function redactEntities(k: Kernel, tx: Tx, reader: string, entities: ClientEntity[], lens?: FieldLens): Promise<FieldLens> {
  const l = lens ?? (await fieldLens(k, tx, [reader]));
  const hiding = entities.filter((e) => l.classes.hides(e.type));
  if (!hiding.length) return l;
  const cas = await audiencesOf(tx, [...new Set(hiding.map((e) => e.id))]);
  for (const e of hiding) e.data = l.view(e.type, e.data, cas.get(e.id), reader);
  return l;
}

/* ------------------------------------------------------------------ writing (D61) */

/** A field's value as it is stored (jsonb): `undefined` for an absent key, the JSON round trip of anything else. */
const stored = (data: Record<string, unknown> | null | undefined, f: string): unknown =>
  data && Object.hasOwn(data, f) && data[f] !== undefined ? JSON.parse(JSON.stringify(data[f])) : undefined;
const sameField = (a: Record<string, unknown> | null | undefined, b: Record<string, unknown> | null | undefined, f: string) => isDeepStrictEqual(stored(a, f), stored(b, f));

/**
 * «Не видишь — не меняешь» (D61, ADR 0014, ADR 0018 §5): a person may change a field above `public` only when they read it —
 * `personal` inside its class audience, `restricted` only when named in its audience (an account or a group given the
 * class, e.g. `crm.managers`). The audience is the one the object had BEFORE the write: a write cannot admit its own writer.
 * A key compared equal (same value, or absent on both sides) is no change: a form that sends back what it read — or leaves
 * a hidden key out — passes; one that sends a neutral value in place of a hidden one is refused, the value is not lost.
 *
 * Not checked: a new object (nothing hidden to overwrite; whether one may create it is the command's action), the system
 * actor (the caller passes no writer: jobs and a module's system commands are trusted, ADR 0017 §1), core types (no
 * classes). `restore` — the undo of a command transaction: a key set back to its value in the snapshot before the batch
 * (the journal's `prev`) passes, even if the class became stricter since or the undoer left its audience — the batch is
 * the undoer's own and nobody changed the object after it (else undo reports a conflict before it gets here).
 */
export function checkFieldWrite(
  lens: FieldLens,
  writer: string,
  type: string,
  prev: { data: Record<string, unknown> | null; class_audience: unknown } | undefined,
  data: Record<string, unknown>,
  restore?: Record<string, unknown>,
): void {
  if (!prev) return;
  for (const [f, c] of lens.classes.of(type)) {
    if (sameField(prev.data, data, f)) continue;
    if (lens.admits(prev.class_audience, c === 'restricted' ? 'restricted' : 'personal', writer)) continue;
    if (restore && sameField(restore, data, f)) continue;
    throw new KolesError('forbidden', `field ${type}.${f} is not yours to change`);
  }
}

/**
 * A module query's result for its caller (0014 §3: the query API gives the object with its fields cut): every plain object
 * in it whose `id` is an entity of this module — and its `data`, if it has one — loses the keys that are fields the caller
 * may not read. Fields are matched by name; a module that renames a field in its query result owns that.
 */
export async function redactQueryResult(k: Kernel, tx: Tx, module: string, reader: string, result: unknown): Promise<unknown> {
  const found = new Map<string, Array<Record<string, unknown>>>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 8 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    if (typeof o.id === 'string' && uuidRe.test(o.id)) found.set(o.id, [...(found.get(o.id) ?? []), o]);
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(result, 0);
  if (!found.size) return result;
  const lens = await fieldLens(k, tx, [reader]);
  await as(tx, CORE_ROLE);
  const rows = (await tx.query(`select id, type, class_audience from core.entity where id = any($1::uuid[]) and module = $2`, [[...found.keys()], module])).rows as Array<{
    id: string;
    type: string;
    class_audience: unknown;
  }>;
  for (const r of rows) {
    if (!lens.classes.hides(r.type)) continue;
    for (const o of found.get(r.id) ?? []) {
      for (const target of [o, o.data]) {
        if (!target || typeof target !== 'object' || Array.isArray(target)) continue;
        const t = target as Record<string, unknown>;
        const kept = lens.view(r.type, t, r.class_audience, reader);
        for (const f of Object.keys(t)) if (!Object.hasOwn(kept, f)) delete t[f];
      }
    }
  }
  return result;
}

/** `emit` (ADR 0018 §5): a payload key that is a declared non-public field of the module's types is a module bug — thrown. */
export function checkEventPayload(m: Pick<ManifestJson, 'name' | 'entities'>, event: string, payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  for (const [t, d] of Object.entries(m.entities)) {
    for (const [f, c] of Object.entries(d.fields ?? {})) {
      if (c !== 'public' && Object.hasOwn(payload, f)) throw new Error(`${m.name} event ${event}: ${f} is a ${c} field of ${m.name}.${t} — an event carries public fields only (ADR 0018 §5)`);
    }
  }
}

/** On the way to the outbox: drop the top-level keys an admin made non-public on any type of the module. */
export function eventPayloadIn(classes: FieldClasses, m: Pick<ManifestJson, 'name' | 'entities'>, payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  let out: Record<string, unknown> | null = null;
  for (const t of Object.keys(m.entities)) {
    for (const f of classes.of(`${m.name}.${t}`).keys()) {
      if (!Object.hasOwn(payload, f)) continue;
      out ??= { ...(payload as Record<string, unknown>) };
      delete out[f];
    }
  }
  return out ?? payload;
}

/* ------------------------------------------------------------------ the audited read */

/**
 * Audit rows `core.field.read` for reads of `restricted` fields — and, with the channel `ai`, of the non-public fields that
 * went into a model's context (D63: those are `personal` only); a repeat by the same session within 15 minutes is skipped.
 */
export async function auditReads(tx: Tx, tenantId: string, actorId: string, reads: Array<{ entityId: string; fields: string[] }>, channel: ReadChannel, sid: string | null): Promise<number> {
  await as(tx, CORE_ROLE);
  let written = 0;
  for (const r of reads) {
    if (!r.fields.length) continue;
    const fields = [...new Set(r.fields)].toSorted();
    const input = { entityId: r.entityId, fields, channel };
    const seen = (
      await tx.query(
        `select 1 from core.audit_log where tenant_id = $1 and actor_id = $2 and command = 'core.field.read' and at > now() - make_interval(secs => $6)
           and input->>'entityId' = $3 and input->>'channel' = $4 and input->'fields' = $5::jsonb and meta->>'sid' is not distinct from $7 limit 1`,
        [tenantId, actorId, r.entityId, channel, JSON.stringify(fields), READ_AUDIT_WINDOW_MS / 1000, sid],
      )
    ).rowCount;
    if (seen) continue;
    await tx.query(`insert into core.audit_log (tenant_id, command, actor_id, source, input, meta) values ($1, 'core.field.read', $2, $3, $4, $5)`, [
      tenantId,
      actorId,
      channel,
      JSON.stringify(input),
      JSON.stringify({ sid }),
    ]);
    written++;
  }
  return written;
}

/** A session's id for the audit, never its token: the first 16 hex digits of its hash. */
export const sessionIdOf = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 16);

export interface RestrictedRead {
  tenantId: string;
  actorId: string;
  id: string;
  /** Which restricted fields; absent — every restricted field of the type. */
  fields?: string[];
  channel: ReadChannel;
  /** The reading session (`sessionIdOf`); null — outside a session (AI, a job). */
  sid?: string | null;
}

/**
 * `GET /v1/entities/:id/restricted?fields=` (ADR 0018 §5): the `restricted` fields of one entity to someone who sees the
 * entity and is in the audience of the class — each read an audit row with its channel. An entity the caller cannot read
 * → `not_found`; outside the audience → `forbidden`; a field that is not restricted here → `bad_input`. A field the
 * snapshot does not hold is absent from the answer.
 */
export async function readRestricted(k: Kernel, req: RestrictedRead): Promise<{ id: string; type: string; fields: Record<string, unknown> }> {
  if (!uuidRe.test(req.id)) throw new KolesError('bad_input', 'an entity id');
  for (const f of req.fields ?? []) if (!FIELD_RE.test(f)) throw new KolesError('bad_input', `bad field name ${f}`);
  return k.db.tx(req.tenantId, req.actorId, async (tx) => {
    if (!(await k.roleOf(tx, req.actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const e = (
      await tx.query(`select e.type, e.data, e.class_audience from core.entity e where e.id = $1 and e.deleted_at is null and ${modulesSql('$2', 'e.')} and ${visibleSql('$3', 'e.audience')}`, [
        req.id,
        enabled,
        req.actorId,
      ])
    ).rows[0] as { type: string; data: Record<string, unknown>; class_audience: unknown } | undefined;
    if (!e) throw new KolesError('not_found', 'object not found');
    const lens = await fieldLens(k, tx, [req.actorId]);
    const restricted = lens.classes.restricted(e.type);
    const want = req.fields?.length ? [...new Set(req.fields)] : restricted;
    const not = want.filter((f) => !restricted.includes(f));
    if (not.length) throw new KolesError('bad_input', `not restricted fields of ${e.type}: ${not.join(', ')}`);
    if (!lens.admits(e.class_audience, 'restricted', req.actorId)) throw new KolesError('forbidden', 'you may not read these fields');
    const fields = Object.fromEntries(want.filter((f) => Object.hasOwn(e.data, f)).map((f) => [f, e.data[f]]));
    await auditReads(tx, req.tenantId, req.actorId, [{ entityId: req.id, fields: want }], req.channel, req.sid ?? null);
    return { id: req.id, type: e.type, fields };
  });
}

/* ------------------------------------------------------------------ the audit of reads (ADR 0021) */

/** One audited read of restricted fields: who, which fields of which object, when, through what — never a value. */
export interface FieldReadRow {
  /** The audit row (a cursor: `before`). */
  id: string;
  entityId: string;
  type: string;
  actorId: string;
  fields: string[];
  channel: ReadChannel;
  at: string;
}

export interface FieldReadsQuery {
  tenantId: string;
  actorId: string;
  /** One object — and the objects seen through it (`acl_ref`, ADR 0018 §1: a person's records); none — the whole space. */
  entityId?: string;
  /** Only these types (the space-wide log). */
  types?: string[];
  /** Only reads that named this field. */
  field?: string;
  /** Rows older than this one (the previous page's `next`). */
  before?: string;
  limit?: number | string;
}

export const READS_PAGE = 50;
export const READS_MAX = 200;

/**
 * The audit of reads of restricted fields (ADR 0021), newest first: who read which fields of an object, when, through what.
 * Read by the space's owners and admins, and by whoever holds the action the owning module declares for the type
 * (`entities.<t>.readAudit`, a role's or a group's) — not by the subject of the object as such, a manager or a guest. One
 * object (with the objects seen through it, of the types the caller may audit) or the whole space (the types the caller may
 * audit). Only objects the caller sees, of enabled modules. The read itself is not audited: it carries no field values.
 */
export async function fieldReads(k: Kernel, q: FieldReadsQuery): Promise<{ rows: FieldReadRow[]; next: string | null }> {
  if (q.entityId !== undefined && !uuidRe.test(q.entityId)) throw new KolesError('bad_input', 'an entity id');
  if (q.field !== undefined && !FIELD_RE.test(q.field)) throw new KolesError('bad_input', `bad field name ${q.field}`);
  if (q.before !== undefined && !/^[1-9][0-9]{0,18}$/.test(q.before)) throw new KolesError('bad_input', 'before is the id of an audit row');
  const limit = q.limit === undefined || q.limit === '' ? READS_PAGE : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new KolesError('bad_input', `limit is an integer from 1 to ${READS_MAX}`);
  return k.db.tx(q.tenantId, q.actorId, async (tx) => {
    const role = await k.roleOf(tx, q.actorId);
    if (!role) throw new KolesError('forbidden', 'not a member of this space');
    if (role === 'guest') throw new KolesError('forbidden', 'guests do not read the audit');
    const enabled = [...(await k.enabledModules(tx))];
    const admin = role === 'owner' || role === 'admin';
    // the types whose audit the caller reads by an action: per enabled module, the role's actions and the groups' (once)
    const held = new Map<string, Set<string>>();
    const may = async (type: string) => {
      if (admin) return true;
      const d = typeDef(k, type);
      const module = type.slice(0, type.indexOf('.'));
      if (!d?.readAudit || !enabled.includes(module)) return false;
      let acts = held.get(module);
      if (!acts) {
        const m = k.manifestJson(module)!;
        acts = new Set([...actionsOf(m.permissions.roles, role), ...(await groupActions(k, tx, module, q.actorId, role))]);
        held.set(module, acts);
      }
      return acts.has(d.readAudit);
    };
    await as(tx, CORE_ROLE);
    let ids: string[] | null = null;
    let types: string[] | null = q.types?.length ? [...q.types] : null;
    if (types?.some((t) => !/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(t))) throw new KolesError('bad_input', 'types are <module>.<type>');
    if (q.entityId) {
      const e = (await tx.query(`select e.type from core.entity e where e.id = $1 and ${modulesSql('$2', 'e.')} and ${visibleSql('$3', 'e.audience')}`, [q.entityId, enabled, q.actorId])).rows[0] as
        | { type: string }
        | undefined;
      if (!e) throw new KolesError('not_found', 'object not found');
      if (!(await may(e.type))) throw new KolesError('forbidden', 'you may not read the audit of this object');
      // the object and the objects seen through it (a person's records), of the types the caller may audit
      const kids = (await tx.query(`select id, type from core.entity where acl_ref = $1`, [q.entityId])).rows as Array<{ id: string; type: string }>;
      ids = [q.entityId];
      for (const c of kids) if ((!types || types.includes(c.type)) && (await may(c.type))) ids.push(c.id);
      if (types && !types.includes(e.type)) ids.shift();
      types = null;
    } else if (!admin) {
      const all = k.manifests().filter((m) => enabled.includes(m.name)).flatMap((m) => Object.keys(m.entities).map((t) => `${m.name}.${t}`));
      const open: string[] = [];
      for (const t of all) if (await may(t)) open.push(t);
      types = types ? types.filter((t) => open.includes(t)) : open;
      if (!types.length) throw new KolesError('forbidden', 'you may not read the audit of this space');
    }
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select a.id, a.actor_id, a.input, a.at, e.id as entity_id, e.type
           from core.audit_log a join core.entity e on e.id::text = a.input->>'entityId'
          where a.command = 'core.field.read'
            and ($1::text[] is null or a.input->>'entityId' = any($1))
            and ($2::text[] is null or e.type = any($2))
            and ($3::text is null or a.input->'fields' ? $3)
            and ($4::bigint is null or a.id < $4)
            and ${modulesSql('$5', 'e.')} and ${visibleSql('$6', 'e.audience')}
          order by a.id desc limit $7`,
        [ids, types, q.field ?? null, q.before ?? null, enabled, q.actorId, Math.min(limit, READS_MAX) + 1],
      )
    ).rows as Array<{ id: string | number; actor_id: string; input: { fields?: string[]; channel?: ReadChannel }; at: Date | string; entity_id: string; type: string }>;
    const max = Math.min(limit, READS_MAX);
    const page = rows.slice(0, max).map((r) => ({
      id: String(r.id),
      entityId: r.entity_id,
      type: r.type,
      actorId: r.actor_id,
      fields: r.input.fields ?? [],
      channel: r.input.channel ?? 'api',
      at: new Date(r.at).toISOString(),
    }));
    return { rows: page, next: rows.length > max ? page.at(-1)!.id : null };
  });
}

/**
 * Export of the space's data (subsystem 19 of [[core]], S2) goes through this point, not a check of its own (ADR 0018 §5):
 * every live entity the caller reads (lazy types too), cut as the stream cuts it; with `restricted`, the restricted fields
 * the caller is in the audience of are added — each an audit row with the channel `export`.
 */
export async function exportEntities(k: Kernel, tenantId: string, actorId: string, opts: { types?: string[]; restricted?: boolean; sid?: string | null } = {}): Promise<ClientEntity[]> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select id, type, module, title, state, data, version, acl_ref, class_audience from core.entity
         where deleted_at is null and ${modulesSql('$1')} and ${visibleSql('$2')} and ($3::text[] is null or type = any($3))
         order by created_at, id`,
        [enabled, actorId, opts.types?.length ? opts.types : null],
      )
    ).rows as Array<ClientEntity & { acl_ref: string | null; class_audience: unknown }>;
    const lens = await fieldLens(k, tx, [actorId]);
    const reads: Array<{ entityId: string; fields: string[] }> = [];
    const out = rows.map(({ acl_ref, class_audience, ...e }) => {
      const data = lens.view(e.type, e.data, class_audience, actorId);
      const extra: Record<string, unknown> = {};
      if (opts.restricted && lens.admits(class_audience, 'restricted', actorId)) {
        for (const f of lens.classes.restricted(e.type)) if (Object.hasOwn(e.data, f)) extra[f] = e.data[f];
        if (Object.keys(extra).length) reads.push({ entityId: e.id, fields: Object.keys(extra) });
      }
      const c: ClientEntity = { ...e, data: Object.keys(extra).length ? { ...data, ...extra } : data };
      if (acl_ref) c.aclRef = acl_ref;
      return c;
    });
    if (reads.length) await auditReads(tx, tenantId, actorId, reads, 'export', opts.sid ?? null);
    return out;
  });
}

/* ------------------------------------------------------------------ core commands */

const MANAGERS: readonly Role[] = ['owner', 'admin'];
const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;

/** One journal record of kind `member` for a group change of one person (the stream re-reads for them what the group opens). */
async function journalGroup(ctx: CoreCommandContext & { graph?: { lastSeq: number | null } }, accountId: string, group: string, member: boolean) {
  const { tx, tenantId } = ctx;
  await as(tx, CORE_ROLE);
  const seq = Number(
    (await tx.query(`insert into core.tenant_sync (tenant_id, seq) values ($1, 1) on conflict (tenant_id) do update set seq = core.tenant_sync.seq + 1 returning seq`, [tenantId])).rows[0].seq,
  );
  await tx.query(
    `insert into core.sync_log (tenant_id, seq, entity_id, type, module, op, audience, prev_audience, title, state, data, version, kind)
     values ($1, $2, $3, 'core.group', 'core', $4, $5, $5, '', 'open', $6, 1, 'member')`,
    [tenantId, seq, accountId, member ? 'upsert' : 'delete', [accountId], JSON.stringify({ accountId, group, member })],
  );
  if (ctx.graph) ctx.graph.lastSeq = Math.max(ctx.graph.lastSeq ?? 0, seq);
  await tx.query(`select pg_notify('koles_tenant', $1)`, [tenantId]);
}

type KernelCtx = CoreCommandContext & { graph?: { journal?: TxChange[]; lastSeq: number | null } };

/** An undo entry that runs a core command back (group membership, a field class): journalled only inside a command transaction. */
function journalInverse(ctx: KernelCtx, e: { id: string; type: string; title: string; command: string; input: Record<string, unknown> }) {
  ctx.graph?.journal?.push({ id: e.id, type: e.type, module: 'core', title: e.title, version: 0, prev: null, kind: 'inverse', inverse: { command: e.command, input: e.input } });
}

async function setGroup(ctx: KernelCtx, input: { group: string; accountId: string }, member: boolean) {
  const { tx, kernel: k } = ctx;
  const g = declaredGroups(k).get(input.group);
  if (!g) throw new KolesError('not_found', `no group ${input.group}`);
  await as(tx, CORE_ROLE);
  const m = (await tx.query(`select role from core.membership where account_id = $1`, [input.accountId])).rows[0] as { role: Role } | undefined;
  if (!m) throw new KolesError('not_found', 'not a member of this space');
  const has = !!(await tx.query(`select 1 from core.group_member where group_id = $1 and account_id = $2`, [input.group, input.accountId])).rowCount;
  if (member && m.role === 'guest') throw new KolesError('bad_input', 'a guest cannot be in a group');
  const name = ((await tx.query(`select name from core.account where id = $1`, [input.accountId])).rows[0] as { name: string } | undefined)?.name ?? '';
  if (has === member) return { group: input.group, accountId: input.accountId, member, changed: false };
  if (member) await tx.query(`insert into core.group_member (tenant_id, group_id, account_id, added_by) values ($1, $2, $3, $4)`, [ctx.tenantId, input.group, input.accountId, ctx.actorId]);
  else await tx.query(`delete from core.group_member where group_id = $1 and account_id = $2`, [input.group, input.accountId]);
  await journalGroup(ctx, input.accountId, input.group, member);
  journalInverse(ctx, {
    id: input.accountId,
    type: 'core.group',
    title: `${input.group}: ${name}`,
    command: member ? 'core.group.remove' : 'core.group.add',
    input: { group: input.group, accountId: input.accountId },
  });
  return { group: input.group, accountId: input.accountId, member, changed: true };
}

const FieldName = z.string().regex(FIELD_RE, 'a snapshot field name');

export const FIELD_COMMANDS: Record<string, CoreCommandDef> = {
  'core.group.add': def({
    description: 'Add a member of the space to a group of a module (e.g. crm.managers): the group’s actions and the fields its classes open (owners and admins; never a guest).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ group: z.string().min(3).max(130), accountId: z.uuid() }),
    handler: (ctx, input) => setGroup(ctx as KernelCtx, input, true),
  }),
  'core.group.remove': def({
    description: 'Take a member out of a group of a module (owners and admins).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ group: z.string().min(3).max(130), accountId: z.uuid() }),
    handler: (ctx, input) => setGroup(ctx as KernelCtx, input, false),
  }),
  'core.field.setClass': def({
    description:
      'Set the sensitivity class of a field of an entity type in this space — public, personal or restricted — over the module’s declaration, both ways (owners and admins). Reads cut the field by the new class at once; clients get it or lose it within a minute.',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    token: false, // D63: a token would open to its agent what the space closed
    input: z.object({
      type: z.string().regex(/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/),
      field: FieldName,
      class: z.enum(['public', 'personal', 'restricted']),
      /** Undo: the class the field must still have (someone changed it since → `conflict`). */
      expect: z.enum(['public', 'personal', 'restricted']).optional(),
    }),
    handler: async (c, input) => {
      const ctx = c as KernelCtx;
      const { tx, kernel: k } = ctx;
      const d = typeDef(k, input.type);
      if (!d || input.type.startsWith('core.')) throw new KolesError('not_found', `no entity type ${input.type}`);
      // whoever sees the object reads and writes its live text (ADR 0030): a class would hide only the copy in the field
      if (d.collab && d.serverOnly?.includes(input.field) && input.class !== 'public') throw new KolesError('bad_input', 'this is a text people write together: everyone who sees the object reads it, and a class cannot close it');
      const cur = (await fieldClassesIn(k, tx, [input.type])).classOf(input.type, input.field);
      if (input.expect && input.expect !== cur) throw new KolesError('conflict', 'the class was changed after it was applied');
      if (cur === input.class) return { type: input.type, field: input.field, class: cur, changed: false };
      await as(tx, CORE_ROLE);
      await tx.query(
        `insert into core.field_class_override (tenant_id, type, field, class, changed_by) values ($1, $2, $3, $4, $5)
         on conflict (tenant_id, type, field) do update set class = excluded.class, changed_by = excluded.changed_by, changed_at = clock_timestamp()`,
        [ctx.tenantId, input.type, input.field, input.class, ctx.actorId],
      );
      await tx.query(`select pg_notify('koles_tenant', $1)`, [ctx.tenantId]);
      journalInverse(ctx, {
        id: randomUUID(),
        type: 'core.field',
        title: `${input.type}.${input.field}: ${input.class}`,
        command: 'core.field.setClass',
        input: { type: input.type, field: input.field, class: cur, expect: input.class },
      });
      // The job brings the stream and the search index in line; reads cut by the new class already.
      ctx.after(async () => k.kickReclass(ctx.tenantId));
      return { type: input.type, field: input.field, class: input.class, prev: cur, changed: true };
    },
  }),
};

/* ------------------------------------------------------------------ the job */

/** Spaces where an admin changed a class the job has not applied yet (system role: across tenants, no field names). */
export async function spacesToReclass(k: Kernel): Promise<string[]> {
  return k.db.systemTx(async (tx) => {
    const rows = (await tx.query(`select distinct tenant_id from core.field_class_override where applied_at is null or applied_at < changed_at`)).rows as Array<{ tenant_id: string }>;
    return rows.map((r) => r.tenant_id);
  });
}

/** Rows re-indexed per statement. */
const REINDEX_CHUNK = 2000;

/**
 * `core.field.reclass` in one space: for every type whose class an admin changed since the last run, every live entity of
 * the type is journalled again as it is now — without its restricted fields — so each reader's stream gives the value
 * (loosened) or takes it away (tightened: the client replaces the snapshot, the key is gone); the search text of the type
 * is rebuilt when a changed field is searchable. The version stays: nothing was edited. Two runs never take the same rows.
 */
export async function reclass(k: Kernel, tenantId: string): Promise<{ types: string[]; entities: number; reindexed: number }> {
  return k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const pending = (
      await tx.query(`select type, field, changed_at::text as changed_at from core.field_class_override where applied_at is null or applied_at < changed_at for update skip locked`)
    ).rows as Array<{ type: string; field: string; changed_at: string }>; // as text: a JS Date would lose the microseconds
    if (!pending.length) return { types: [], entities: 0, reindexed: 0 };
    const types = [...new Set(pending.map((p) => p.type))];
    const classes = await fieldClassesIn(k, tx, types);
    await as(tx, CORE_ROLE);
    let entities = 0;
    let reindexed = 0;
    for (const type of types) {
      if (!typeDef(k, type)) continue;
      const n = Number((await tx.query(`select count(*)::int as n from core.entity where type = $1 and deleted_at is null`, [type])).rows[0].n);
      if (n) {
        const last = Number(
          (await tx.query(`insert into core.tenant_sync (tenant_id, seq) values ($1, $2) on conflict (tenant_id) do update set seq = core.tenant_sync.seq + excluded.seq returning seq`, [tenantId, n])).rows[0]
            .seq,
        );
        await tx.query(
          `insert into core.sync_log (tenant_id, seq, entity_id, type, module, op, audience, prev_audience, title, state, data, version, acl_ref, prev_acl_ref, prev_deleted)
           select tenant_id, $3::bigint + row_number() over (order by id), id, type, module, 'upsert', audience, audience, title, state, data - $4::text[], version, acl_ref, acl_ref, false
           from core.entity where type = $1 and deleted_at is null and tenant_id = $2`,
          [type, tenantId, last - n, classes.restricted(type)],
        );
        entities += n;
      }
      const searchable = typeDef(k, type)?.searchable ?? [];
      if (pending.some((p) => p.type === type && searchable.includes(p.field))) {
        const rows = (await tx.query(`select id, title, data, search_text from core.entity where type = $1`, [type])).rows as Array<{ id: string; title: string; data: Record<string, unknown>; search_text: string }>;
        const changed = rows.map((r) => ({ id: r.id, text: searchTextIn(classes, type, r) })).filter((r, i) => r.text !== rows[i]!.search_text);
        for (let i = 0; i < changed.length; i += REINDEX_CHUNK) {
          const part = changed.slice(i, i + REINDEX_CHUNK);
          await tx.query(`update core.entity e set search_text = v.t from unnest($1::uuid[], $2::text[]) v(id, t) where e.id = v.id`, [part.map((r) => r.id), part.map((r) => r.text)]);
        }
        reindexed += changed.length;
      }
    }
    for (const p of pending) await tx.query(`update core.field_class_override set applied_at = clock_timestamp() where type = $1 and field = $2 and changed_at = $3::timestamptz`, [p.type, p.field, p.changed_at]);
    if (entities) await tx.query(`select pg_notify('koles_sync', $1)`, [tenantId]);
    return { types, entities, reindexed };
  });
}

/* ------------------------------------------------------------------ the stream: a group change */

/**
 * What a change of the reader's groups (or of their role across `guest`) changes in their copy, read live: every eager
 * entity they see whose `personal` audience names one of `groups` — as an upsert, cut by the reader's groups now. No entity
 * row was rewritten.
 */
export async function groupFlip(k: Kernel, tx: Tx, enabled: ReadonlySet<string>, actorId: string, groups: string[]): Promise<ClientEntity[]> {
  if (!groups.length) return [];
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `select id, type, module, title, state, data, version, acl_ref from core.entity
       where deleted_at is null and class_audience is not null and (class_audience->'personal'->'groups') ?| $1::text[]
         and not (type = any($2::text[])) and ${visibleSql('$3')}`,
      [groups, k.lazyTypes(), actorId],
    )
  ).rows as Array<ClientEntity & { acl_ref: string | null }>;
  return rows
    .filter((r) => inModules(enabled, r.module, r.data))
    .map(({ acl_ref, ...e }) => {
      const c: ClientEntity = { ...e };
      if (acl_ref) c.aclRef = acl_ref;
      return c;
    });
}

/** Validation of a class audience given to `ctx.entity` (ADR 0018 §5): `{ personal?, restricted? }`, each `{ accounts, groups }`. */
export function checkClassAudience(type: string, id: string, ca: unknown): void {
  if (ca == null) return;
  const bad = () => new KolesError('bad_input', `${type} ${id}: classAudience is { personal?, restricted? }, each { accounts: uuid[], groups: string[] }`);
  if (typeof ca !== 'object' || Array.isArray(ca)) throw bad();
  for (const [k, v] of Object.entries(ca)) {
    if (k !== 'personal' && k !== 'restricted') throw bad();
    if (v == null) continue;
    const a = v as { accounts?: unknown; groups?: unknown };
    if (!Array.isArray(a.accounts) || !a.accounts.every((x) => typeof x === 'string' && uuidRe.test(x))) throw bad();
    if (!Array.isArray(a.groups) || !a.groups.every((x) => typeof x === 'string' && /^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(x))) throw bad();
  }
}
