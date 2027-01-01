/**
 * Module contract — the single declaration a module ships (architecture/module-contract.md).
 * Types, validation, permissions, API (OpenAPI), AI tools and realtime are all derived from it.
 * The core reads manifests through the registry and never imports a module by name.
 */
import type { z } from 'zod';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/** Roles in a space (ADR 0012, 0016 §8). `admin` has the owner's rights unless a module declares otherwise. */
export type Role = 'owner' | 'admin' | 'member' | 'guest';
export const ROLES: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
/** Who caused a command: a person in the UI or API, the AI (an applied plan), a domain event, the system, or an undo. */
export type Source = 'ui' | 'api' | 'ai' | 'event' | 'system' | 'undo' | 'webhook' | 'import';
/** What a command does to the space (ADR 0023): decides which scope a token needs for it. */
export type Effect = 'write' | 'destructive' | 'admin';

/** What a client needs to render an entity; stored as the entity snapshot and streamed by the sync layer. */
export interface EntityChange {
  id: string;
  type: string; // '<module>.<entity>'
  title: string;
  state: 'open' | 'closed' | 'archived';
  /**
   * null = every member of the tenant may see it (guests too); otherwise the exact person ids — and, with the members marker
   * `AUDIENCE_MEMBERS` among them, every member whose role is not `guest` now (ADR 0019 §1).
   */
  audience: string[] | null;
  data: Record<string, unknown>;
  deleted?: boolean;
  /**
   * Owner of the object (ADR 0018 §1): the person answerable for it. Omitted on create → the command's actor (the system
   * actor never becomes an owner: null); omitted on a later write → unchanged; `null` → nobody.
   */
  ownerId?: string | null;
  /**
   * Root of visibility (ADR 0018 §1): whoever sees that entity (of this tenant) sees this one; `audience` must then be
   * null (else `bad_input`). A root that has its own `aclRef` is unrolled to its root. Omitted on a later write → unchanged.
   */
  aclRef?: string | null;
  /**
   * Audiences of the field classes `personal` / `restricted` of this object (ADR 0018 §5) — the module's rule in terms of
   * relations (the person, their manager, a group like `crm.managers`); omitted on a later write → unchanged; absent → nobody reads
   * the fields of that class (except through an admin's override to `public`).
   */
  classAudience?: ClassAudience | null;
}

/** Who reads the fields of a class of one object (ADR 0018 §5): accounts and module groups (`<module>.<name>`). */
export interface ClassAudience {
  personal?: { accounts: string[]; groups: string[] };
  restricted?: { accounts: string[]; groups: string[] };
}

/**
 * A relation type a module declares (ADR 0018 §1), full name `<module>.<name>`. `from` / `to` — the entity type of that end
 * (`<module>.<type>`) or `'*'` (any); `cardinality: 'one'` — at most one live relation of this type from one entity.
 */
export interface RelationTypeDef {
  from: string;
  to: string;
  cardinality: 'one' | 'many';
  title?: string;
}

export interface EntityTypeDef {
  title: string;
  /** Snapshot fields (strings, string arrays) that go into core.entity.search_text, weight B; the title is weight A. */
  searchable?: readonly string[];
  /**
   * The permission action that edits an object of this type; attaching or removing a file requires it (ADR 0016 §1).
   * Default: the action of the module's `<module>.<type>.update` command. None of the two → files cannot be attached.
   */
  edit?: string;
  /**
   * The commands the core's undo of a command transaction runs for this type (ADR 0016 §4) — through the ordinary bus,
   * with the caller's rights. Defaults by convention: `<module>.<type>.update` (its input keys are filled from the earlier
   * snapshot), `<module>.<type>.delete` and `<module>.<type>.restore` (input `{id}`). A missing command makes that kind
   * of change not undoable: the undo reports it instead of guessing.
   */
  undo?: { update?: string; delete?: string; restore?: string };
  /**
   * `eager` (default) — in the bootstrap; `lazy` (ADR 0018 §1) — never in the bootstrap: its live changes reach connected
   * clients through the stream, its history is read in pages (`GET /v1/entities/page`, `SyncStore.loadPage`).
   */
  sync?: 'eager' | 'lazy';
  /**
   * Sensitivity classes of the snapshot fields (ADR 0014, ADR 0018 §5); a field left out is `public`. `personal` — cut on
   * every read for whoever is outside the object's personal audience (the key is absent); `restricted` — never streamed,
   * read only by the audited `GET /v1/entities/:id/restricted`. A `searchable` field must be public (else the server does
   * not start). An admin of the space may change a class both ways (`core.field.setClass`).
   */
  fields?: Record<string, 'public' | 'personal' | 'restricted'>;
  /**
   * Who reads the audit of reads of this type's restricted fields besides the space's owners and admins (ADR 0021): an
   * action of the module (a role's or a group's — e.g. the group `crm.managers`). Not the subject of the object by
   * being its subject. None — owners and admins only.
   */
  readAudit?: string;
  /** The action a person needs to learn that this type exists through MCP (ADR 0023); absent — everyone who sees the module. */
  action?: string;
  /**
   * An object of this type has a text several people write at once (ADR 0030); who may edit the object may write in it. `settle` —
   * the system command of this module, input `{id}`, that puts the text into the object's own fields: the core runs it
   * after people stop writing, and every few seconds while they do not.
   */
  collab?: { settle: string };
  /**
   * Snapshot fields too heavy to send to everyone with every change (a long text): they are searched and read by id, by a
   * query and through MCP, but are in neither the bootstrap nor the stream.
   */
  serverOnly?: readonly string[];
}

/** The snapshot as the sync layer sends it: without the type's `serverOnly` fields. */
export function syncedData(def: EntityTypeDef | undefined, data: Record<string, unknown>): Record<string, unknown> {
  return def?.serverOnly?.length ? Object.fromEntries(Object.entries(data).filter(([f]) => !def.serverOnly!.includes(f))) : data;
}

/** The text search indexes besides the title: the declared snapshot fields, in order, capped. */
export function searchTextOf(def: EntityTypeDef | undefined, e: Pick<EntityChange, 'title' | 'data'>): string {
  const parts: string[] = [];
  for (const f of def?.searchable ?? []) {
    const v = e.data[f];
    for (const x of Array.isArray(v) ? v : [v]) {
      if (typeof x === 'string' && x.trim() && !(f === 'title' && x === e.title)) parts.push(x);
      else if (typeof x === 'number') parts.push(String(x));
    }
  }
  return parts.join('\n').slice(0, SEARCH_TEXT_MAX);
}
/** tsvector has a 1 MB limit; long bodies are indexed by their beginning. */
export const SEARCH_TEXT_MAX = 100_000;

export interface DomainEvent<T = unknown> {
  id: string;
  name: string; // '<module>.<entity>.<verb>'
  tenantId: string;
  actorId: string;
  payload: T;
  at: string;
}

export interface CommandContext {
  tenantId: string;
  actorId: string;
  source: Source;
  /**
   * The actor's role in this space (ADR 0017): for rules over the data inside one command — "a member purges only what
   * they created". `null` = the system actor running a job (it has no role and passes every `can`).
   */
  role: Role | null;
  /**
   * Whether the actor holds a permission action declared in this module's manifest: its role's (`permissions.roles`) or any
   * of its groups' (`permissions.groups`, ADR 0018 §6).
   */
  can(action: string): boolean;
  /**
   * The IANA time zone of a member of this space (ADR 0017 §2) — for "today" of a particular person on the server
   * (jobs). `'UTC'` when the person has not set one or is not a member here. Modules never read core.account.
   */
  timeZoneOf(accountId: string): Promise<string>;
  /** Drizzle bound to the command's transaction, running under the module's own DB role. */
  db: NodePgDatabase;
  /** Register/refresh an entity in core.entity + sync log (same transaction). Mandatory for every owned object. */
  entity(change: EntityChange): void;
  /**
   * Publish a domain event through the outbox (same transaction, at-least-once delivery). The payload carries public fields
   * only: a top-level key that is a non-public field of this module's types throws (ADR 0018 §5).
   */
  emit(name: string, payload: unknown): void;
  /**
   * Read-only view of the shared graph (core.entity) — the only cross-module read that is not a query API call. Its `data`
   * is cut for the actor like any read (ADR 0018 §5): no restricted field, personal ones inside their audience only.
   */
  getEntity(id: string): Promise<EntityRow | null>;
  /**
   * Link two entities of the graph (ADR 0018 §1) in this command's transaction, after its entities are written — so a
   * relation may point at an entity the same command creates. The type is one of this module's (`<module>.<name>`) or
   * `core.related`. Both ends must exist in this space and be visible to the actor. An identical live relation is kept
   * as it is. Returns the new relation's id.
   */
  relate(r: { type: string; fromId: string; toId: string; meta?: Record<string, unknown> | null }): string;
  /** Unlink (soft) a relation of this module's types or `core.related`, by id or by its type and ends; a missing one is a no-op. */
  unrelate(r: { id: string } | { type: string; fromId: string; toId: string }): void;
  /**
   * The core's discussions (ADR 0009, ADR 0018 §2), in this command's transaction and the actor's rights. The module never
   * writes the discussion tables itself; the UI of a discussion is `@koles/client`'s.
   */
  discussion: DiscussionApi;
  /**
   * Inbox items (ADR 0018 §3) — the only way a module tells people "this needs you". Written after this command's entities
   * and relations (the subject may be one this command creates), in its transaction. `kind` is `<this module>.<kind>`, the
   * group is this module, `section` one of the sections its client declares (`inboxSections`). A recipient who does not see
   * `subjectId` gets nothing (the subject must exist and be seen by the actor); a repeat of `dedupKey` while the item is
   * open / later counts up and refreshes it. `preview` is public text only (ADR 0014 / 0018 §5).
   */
  notify(n: NotifyInput): void;
  /**
   * The producer's side of its inbox items after they were sent (ADR 0020 §1): which of them are still waiting, and closing
   * them on the server — the person answered, another approver decided, the request was taken back. In this command's
   * transaction; the recipient sees the change live.
   */
  inbox: InboxApi;
  /**
   * The directory of this space's members (ADR 0020 §2): id, name, role, time zone and this module's groups (D64) — for
   * rules that address people by name or pick them by role or group. Read once per command (cached); never the email,
   * never another space's people, never another module's groups.
   */
  members(): Promise<MemberInfo[]>;
  /** One member of this space from the directory; null — not a member here. */
  member(accountId: string): Promise<MemberInfo | null>;
  /**
   * Whether the license lets this module write now (ADR 0025); a module without `license` — always. The bus asks it for a
   * person's command. The system's own commands run in any state, so a job that destroys (a retention rule) asks here first.
   */
  licensed(): boolean;
  /** The collaborative texts of this module's objects (`EntityTypeDef.collab`, ADR 0030), in this command's transaction. */
  collab: CollabApi;
  /** The version its caller made the change from, if they named one; the bus compares it (docs/concurrent-edits.md). */
  expectedVersion?: number;
}

/** A collaborative text as its module reads it: Yjs documents, encoded as updates. */
export interface CollabText {
  state: Uint8Array;
  /** As it was when the module last put it into the object's fields: what whoever reads those has seen. */
  settled: Uint8Array;
  /** The last edit in `state`. */
  seq: number;
  editedBy: string | null;
  editedAt: string | null;
}

/** `ctx.collab` (ADR 0030). The object may be one this command creates. */
export interface CollabApi {
  /** `lock` — nobody writes in it until this command ends: for a change that depends on what the text says now. */
  read(id: string, opts?: { lock?: boolean }): Promise<CollabText>;
  /** Adds an edit by the command's actor; people who have the text open see it at once. Returns its number. */
  append(id: string, update: Uint8Array): Promise<number>;
  /** The object's fields written by this command say what the text says at edit `seq`. */
  settle(id: string, seq: number): Promise<void>;
}

/** A member of the current space as a module reads it (`ctx.members()`, ADR 0020 §2). */
export interface MemberInfo {
  id: string;
  name: string;
  role: Role;
  /** IANA time zone; `'UTC'` when unset. */
  timeZone: string;
  /**
   * The groups of the CALLING module the member is in (full names, `crm.managers`), never another module's (D64, addendum to ADR
   * 0020 §2): who the module's role is — an approver "managers" is a group. A guest is in none; a group acts only while its module
   * is enabled.
   */
  groups: string[];
}

/** Which inbox items `ctx.inbox.resolve` closes: by id, by the producer's dedup key, or by kind and subject. */
export type InboxSelector = { ids: string[] } | { dedupKey: string } | { kind: string; subjectId: string };

/** `ctx.inbox.resolve` (ADR 0020 §1). */
export type ResolveInput = InboxSelector & {
  /** Only these recipients' items; absent — every recipient's. */
  recipients?: string[];
  /** `done` — the matter is settled (the item goes to Done, marked resolved); `withdrawn` — it no longer stands (the item is gone). */
  as: 'done' | 'withdrawn';
};

/** A waiting item as its producer reads it (`ctx.inbox.open`): no text — the producer wrote it. */
export interface InboxRef {
  id: string;
  kind: string;
  recipientId: string;
  subjectId: string;
  /** What opening it opens (a message's discussion object, the discussion, or the subject). */
  openId: string;
  state: 'open' | 'later';
  dedupKey: string | null;
  createdAt: string;
}

/** `ctx.inbox` (ADR 0020 §1): only the items this module may resolve — its own, and the actor's core items about its objects. */
export interface InboxApi {
  /**
   * Close waiting (`open` / `later`) items. A module resolves its own items (produced by it) for any recipient; a core
   * item about the module's object (a mention in its discussion) only for the command's actor and only as `done` — what
   * the actor could do with `core.inbox.done`. An item of another producer selected by id or kind → `forbidden`; a dedup
   * key selects among the module's own items only. Journalled: the undo of this command's transaction brings the items
   * back. Returns the ids closed.
   */
  resolve(r: ResolveInput): Promise<{ ids: string[] }>;
  /** Waiting items this module may resolve, filtered (at most 500, newest first). */
  open(filter?: { recipients?: string[]; kinds?: string[]; subjectIds?: string[] }): Promise<InboxRef[]>;
}

/** A notification (`ctx.notify`, ADR 0018 §3). */
export interface NotifyInput {
  /** Account ids; at most 500. */
  recipients: string[];
  /** `<module>.<kind>`, e.g. `tasks.reminder`. */
  kind: string;
  /** The module's section of the inbox (its `inboxSections` slot), e.g. `reminders`. */
  section: string;
  /** What it is about: an entity of the graph. Opening the item opens it (a message → its discussion's object). */
  subjectId: string;
  /** What happened, ≤ 200 characters: "mentioned you", "Reminder: Fix login". */
  title: string;
  /** A line of the text in question (public fields only), cut to 280 characters. */
  preview?: string | null;
  /** Repeats with the same key fold into one open item (`count`). */
  dedupKey?: string | null;
}

/** A discussion as a module reads it (`ctx.discussion.get`). */
export interface DiscussionView {
  id: string;
  /** The object it is bound to; null = standalone. */
  subjectId: string | null;
  /** The module that set up a standalone discussion; null = bound or core-owned. */
  ownerModule: string | null;
  title: string;
  /** A standalone discussion's audience (null = the whole space); a bound one is seen through its object (null here). */
  audience: string[] | null;
  messageCount: number;
  lastMessageAt: string | null;
  createdBy: string;
  archived: boolean;
  /** Read-only (ADR 0019 §2): read as before, no new message, edit or reaction. */
  readOnly: boolean;
}

/** A message as a module reads it (`ctx.discussion.messages`). */
export interface MessageView {
  id: string;
  discussionId: string;
  parentId: string | null;
  authorId: string;
  body: string;
  mentions: string[];
  /** `{emoji: accountIds}`. */
  reactions: Record<string, string[]>;
  replyCount: number;
  createdAt: string;
  editedAt: string | null;
}

/** `ctx.discussion` (ADR 0018 §2, module-contract S1). Everything is checked in the actor's rights (the system actor: existence). */
export interface DiscussionApi {
  /** The object's discussion — existing, or a new one bound to it (seen by whoever sees the object). The object must exist already. */
  ensureFor(subjectId: string): Promise<{ id: string; created: boolean }>;
  /**
   * A standalone discussion of this module; `audience` null = the whole space, otherwise exactly these members (with the
   * members marker `AUDIENCE_MEMBERS`: and every member who is not a guest, ADR 0019 §1).
   */
  create(d: { id?: string; title: string; audience: string[] | null }): Promise<{ id: string }>;
  /**
   * The audience of this module's standalone discussion. Its messages follow without being rewritten. The module decides it:
   * the actor need not see the discussion, and the write is derived — it opens no undo entry of its own, so the module's
   * entity that carries the setting restores it on undo (its inverse command calls `setAudience` again). Unchanged — no write.
   */
  setAudience(id: string, audience: string[] | null): Promise<void>;
  /**
   * The title of this module's standalone discussion, whether it is archived (an archived discussion takes no message and
   * leaves every client with its messages until it comes back) and whether it is read-only (ADR 0019 §2: read as before, no
   * new message, edit or reaction — an archived channel). Same rules as `setAudience`: the module's decision, a derived
   * write, restored by the module's own undo (M1: a channel renamed, archived, restored).
   */
  update(id: string, u: { title?: string; archived?: boolean; readOnly?: boolean }): Promise<void>;
  /** A message from the command's actor; `mentions` are kept only for people who see the discussion. */
  post(discussionId: string, m: { id?: string; body: string; parentId?: string | null; mentions?: string[] }): Promise<{ id: string; mentions: string[] }>;
  /** The discussion if the actor sees it, else null. */
  get(id: string): Promise<DiscussionView | null>;
  /** Its live messages newest first (a thread with `parentId`); 50 by default, 200 at most; `next` — the older page's cursor. */
  messages(id: string, q?: { before?: string; limit?: number; parentId?: string }): Promise<{ messages: MessageView[]; next: string | null }>;
}

export interface EntityRow {
  id: string;
  type: string;
  module: string;
  title: string;
  state: string;
  audience: string[] | null;
  data: Record<string, unknown>;
  version: number;
  deleted_at: string | null;
  owner_id: string | null;
  acl_ref: string | null;
}

export interface CommandDef<I extends z.ZodType = z.ZodType, O = unknown> {
  input: I;
  description: string;
  /** Permission action declared in `permissions`; checked by the bus, never by the handler. Required unless `system`. */
  action?: string;
  /** What it does (ADR 0023). Absent — `destructive`: a token needs the scope `delete` for it. */
  effect?: Effect;
  /**
   * Who may cause it, checked by the bus: `['undo']` — only an undo, `['event']` — only a subscriber of this module. Absent —
   * any source. A command closed to `api` is in no catalogue.
   */
  sources?: readonly Source[];
  /** Inputs that work, for whoever learns the command from its description (MCP, ADR 0023). */
  examples?: readonly unknown[];
  /**
   * A system command (ADR 0017 §1): run only by the system actor — from a job of this module or a subscriber of an event
   * the system actor caused. Any other caller (HTTP, batch, AI, a person's subscriber) gets 403; it is not an AI tool,
   * not in the palette (`/v1/me`) and not in the public OpenAPI. `action` is not checked for it.
   */
  system?: boolean;
  /** Object-level check: the entity the actor must be able to see before the command runs. */
  target?: (input: z.infer<I>) => string | undefined;
  /** Exposed as an AI tool (default true). */
  ai?: boolean;
  /**
   * What `core.audit_log` keeps of the input (D65, as `audit` of a core command): by default the whole input; a command
   * whose input must never sit next to its actor (an anonymous answer) keeps only what identifies the act.
   */
  audit?: (input: z.infer<I>) => unknown;
  /**
   * In a paid module (`ModuleManifest.license`): runs without a license too. For erasing a person's data and for exports —
   * a license that ended must not hold them.
   */
  unlicensed?: true;
  handler: (ctx: CommandContext, input: z.infer<I>) => Promise<O>;
}

export interface QueryContext {
  tenantId: string;
  actorId: string;
  db: NodePgDatabase;
  /** The graph's read rule for an audience (null, listed, or the members marker when the actor is not a guest — ADR 0019 §1). */
  canSee(audience: string[] | null): boolean;
  /** As `CommandContext.timeZoneOf`: a member's IANA time zone, `'UTC'` when unset or not a member. */
  timeZoneOf(accountId: string): Promise<string>;
  /** As `CommandContext.members` (ADR 0020 §2). */
  members(): Promise<MemberInfo[]>;
  /** As `CommandContext.member`. */
  member(accountId: string): Promise<MemberInfo | null>;
}

/**
 * A job of a module (ADR 0017 §1): the core runs `command` — a `system: true` command of the same module — on the cron
 * `schedule` (5 fields, minute granularity, always UTC) in every space where the module is enabled, as the system actor.
 * `input` is static and checked against the command's schema at startup. The command must be idempotent over the data
 * ("everything that is due"), not over the last tick: ticks may be delivered twice or missed while the server is down.
 */
export interface JobDef {
  schedule: string;
  command: string;
  input?: unknown;
}

export interface QueryDef<I extends z.ZodType = z.ZodType, O = unknown> {
  input: I;
  description: string;
  /**
   * The permission action the caller needs, checked by the core before the input is read; `'*'` — any member of the space.
   * Absent — any member through `/v1`, nobody through MCP (ADR 0023).
   */
  action?: string;
  examples?: readonly unknown[];
  handler: (ctx: QueryContext, input: z.infer<I>) => Promise<O>;
}

/** Event → commands of the subscribing module. The bus executes them with an idempotency key derived from the event. */
export type Subscriber = (event: DomainEvent<any>) => Array<{ command: string; input: unknown }> | Promise<Array<{ command: string; input: unknown }>>;

/**
 * What of a module an agent's ready-made views show (ADR 0024): the core draws a task card, a board and the digest without
 * knowing whose they are. Plain names of fields and commands; everything is read through the graph's own rules, so a field
 * closed in a space is not in a view either. The first enabled module that declares a section gives it.
 */
export interface AgentViews {
  /** Work with a status, kept in a container (a task of a project). */
  work?: {
    /** Local names of the entity types. An item's `state` is `open` until it is over. */
    type: string;
    container: string;
    create: string;
    update: string;
    /** Fields of the item's snapshot; the update command takes them under the same names. */
    fields: { key: string; aliases?: string; description: string; category: string; priority: string; assignee: string; start?: string; due: string; container: string; source?: string };
    /** The container's own key (`WEB`). */
    containerKey: string;
    /** Values of `category` in the order of a board, with their titles; `over` — nothing is left to do. */
    categories: ReadonlyArray<{ id: string; title: string; over?: boolean }>;
    /** Values of `priority`, the most pressing first. */
    priorities: readonly string[];
    /** Where the web app opens an item, inside the space: `/m/tasks/t/{key}`. */
    path: string;
  };
  /** What was decided: the title is its wording. */
  decision?: { type: string; fields: { key: string; at: string; status: string }; active: string };
  /** One person's unread counters, one entity per place. */
  unread?: { type: string; fields: { place: string; count: string } };
  /** Where the web app opens a message: `/m/messenger/go/{id}`. */
  messagePath?: string;
}

export interface ModuleManifest {
  name: string; // also the DB schema suffix: mod_<name>
  version: string;
  title: string;
  /** Absolute path to the folder with NNNN_name.up.sql / NNNN_name.down.sql */
  migrations: string;
  /**
   * Entity types of this module. `searchable` — the snapshot (`EntityChange.data`) fields whose text the kernel collects
   * into the search index on every write (ADR 0016 §2); the title is always indexed. The module writes no search code.
   */
  entities: Record<string, EntityTypeDef>;
  /** Relation types of this module (ADR 0018 §1): `<name>` → its ends and cardinality; full name `<module>.<name>`. */
  relations?: Record<string, RelationTypeDef>;
  /**
   * Actions per role. A role left out has no actions, except `admin`, which then inherits `owner` (ADR 0016 §8). `groups` —
   * groups of the module (ADR 0018 §6): `<name>` → actions of this module the group adds; full name `<module>.<name>`
   * (`crm.managers`); owners and admins set who is in it (`core.group.add / remove`); a group may be an audience of a field class.
   */
  permissions: { roles: Partial<Record<Role, string[]>>; groups?: Record<string, string[]> };
  commands: Record<string, CommandDef<any, any>>;
  queries?: Record<string, QueryDef<any, any>>;
  events?: { publishes: Record<string, z.ZodType> };
  subscribes?: Record<string, Subscriber>;
  /** Scheduled work (ADR 0017 §1): name → cron + a system command of this module. Checked at startup. */
  jobs?: Record<string, JobDef>;
  /**
   * The kinds of space the module is switched on in when a space is created (D37: the messenger — team spaces only; DMs in a
   * personal space make no sense). A personal space that becomes a team gets it then. Default: both. Anyone who manages
   * the space may still switch it on or off by hand.
   */
  spaces?: ReadonlyArray<'personal' | 'team'>;
  /** Ready-made views for agents (ADR 0024). */
  agent?: AgentViews;
  /**
   * A paid module (ADR 0025): the feature of the license key that opens it. Without it people read the module and do not
   * write; it is not switched on in a new space. No module of this repository has one.
   */
  license?: { feature: string };
  /** Tenant enable hook: seed data through the module's own commands. No DDL here (ADR 0004). */
  onEnable?: (run: (command: string, input: unknown) => Promise<unknown>) => Promise<void>;
}

/** The actions a role may perform under a module's declared permissions. */
export function actionsOf(roles: Partial<Record<Role, string[]>>, role: Role): readonly string[] {
  return roles[role] ?? (role === 'admin' ? (roles.owner ?? []) : []);
}

export function defineModule<const M extends ModuleManifest>(m: M): M {
  for (const [name, c] of Object.entries(m.commands)) {
    if (!name.startsWith(`${m.name}.`)) throw new Error(`command ${name} must be prefixed with ${m.name}.`);
    if (!c.system && !c.action) throw new Error(`command ${name} needs a permission action (only a system command may have none)`);
  }
  for (const name of Object.keys(m.queries ?? {})) {
    if (!name.startsWith(`${m.name}.`)) throw new Error(`query ${name} must be prefixed with ${m.name}.`);
  }
  if (m.license && !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(m.license.feature)) throw new Error(`module ${m.name}: a license feature is a name such as audit or sso.oidc`);
  for (const [name, c] of Object.entries(m.commands)) if ((c as CommandDef).unlicensed && !m.license) throw new Error(`command ${name} is \`unlicensed\`, but ${m.name} needs no license`);
  for (const [name, e] of Object.entries(m.entities)) if (e.collab && !m.commands[e.collab.settle]?.system) throw new Error(`entity type ${m.name}.${name}: collab.settle names a system command of the module, got ${e.collab.settle}`);
  const { work, decision, unread } = m.agent ?? {};
  for (const t of [work?.type, work?.container, decision?.type, unread?.type]) if (t !== undefined && !Object.hasOwn(m.entities, t)) throw new Error(`agent view of ${m.name}: no entity type ${t}`);
  for (const c of work ? [work.create, work.update] : []) if (!Object.hasOwn(m.commands, c)) throw new Error(`agent view of ${m.name}: no command ${c}`);
  for (const [name, r] of Object.entries(m.relations ?? {})) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`relation type ${m.name}.${name}: the name is snake_case, without the module prefix`);
    for (const end of [r.from, r.to]) if (end !== '*' && !/^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$/.test(end)) throw new Error(`relation type ${m.name}.${name}: an end is '*' or '<module>.<type>', got ${end}`);
    if (r.cardinality !== 'one' && r.cardinality !== 'many') throw new Error(`relation type ${m.name}.${name}: cardinality is 'one' or 'many'`);
  }
  return m;
}

export function defineCommand<I extends z.ZodType, O>(def: CommandDef<I, O>): CommandDef<I, O> {
  return def;
}

export function defineQuery<I extends z.ZodType, O>(def: QueryDef<I, O>): QueryDef<I, O> {
  return def;
}
