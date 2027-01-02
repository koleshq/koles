/**
 * Core schema — the single source of the core tables' DDL (principle 12, ADR 0016 §5).
 * `pnpm migrations gen core <name>` diffs this file against the last snapshot into the next up-migration;
 * `pnpm migrations check` fails the build when the two drift. The kernel may keep writing through raw
 * `tx.query` — this file is the DDL source, not a required query API.
 *
 * Not described here (drizzle does not model them): RLS policies, grants, roles, functions, triggers and
 * extensions — they live in hand-written core migrations (0002_core_security).
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, customType, foreignKey, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';

export const core = pgSchema('core');

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

/**
 * The license key of the installation (ADR 0025): one row or none, the whole server's, so no tenant_id. Read and written by
 * the core role only.
 */
export const license = core.table(
  'license',
  {
    id: boolean().primaryKey().default(true),
    key: text().notNull(),
    /** The administrator who entered it; the system actor — a renewal (KOLES_LICENSE_REFRESH=1). */
    setBy: uuid('set_by').notNull(),
    setAt: at('set_at').notNull().defaultNow(),
  },
  (t) => [check('license_one_row', sql`${t.id}`)],
);

// Identity: accounts are global (ADR 0012) — with the license the only tables without tenant_id; read by the core role only.
// Better Auth (ADR 0004: sign-in primitives only) reads and writes these four tables through its drizzle adapter:
// its `user` model is core.account, its `account` model (a sign-in method) is core.auth_identity. Property keys
// below are Better Auth field names; column names are ours.
export const account = core.table(
  'account',
  {
    id: uuid().primaryKey().$defaultFn(() => randomUUID()),
    email: text().notNull(),
    name: text().notNull(),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text(),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    /** `person`, or the one `system` actor of the installation that runs module jobs (ADR 0017 §1, row from 0013_system_actor). */
    kind: text().notNull().default('person'),
    /** IANA time zone (canonical, set by the client from the browser); null = UTC (ADR 0017 §2). */
    timeZone: text('time_zone'),
  },
  (t) => [
    // One account = one address (ADR 0012 §1), whatever the case it was typed in.
    uniqueIndex('account_email_lower_key').on(sql`lower(${t.email})`),
    check('account_kind_check', sql`${t.kind} in ('person', 'system')`),
    // At most one system actor per installation.
    uniqueIndex('account_one_system').on(t.kind).where(sql`kind = 'system'`),
    // The members marker of an audience (ADR 0019 §1, AUDIENCE_MEMBERS in system.ts) is never an account.
    check('account_not_reserved', sql`${t.id} <> '00000000-0000-4000-8000-000000000002'`),
  ],
);

/** A way to sign in to an account (Google, email code); linked only through a verified email (ADR 0012 §2). */
export const authIdentity = core.table(
  'auth_identity',
  {
    id: uuid().primaryKey().$defaultFn(() => randomUUID()),
    /** The provider's id of the person (Better Auth `accountId`). */
    accountId: text('provider_account_id').notNull(),
    providerId: text('provider_id').notNull(),
    /** Better Auth `userId` → our account. */
    userId: uuid('account_id')
      .notNull()
      .references(() => account.id, { name: 'auth_identity_account_id_fkey', onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: at('access_token_expires_at'),
    refreshTokenExpiresAt: at('refresh_token_expires_at'),
    scope: text(),
    /** Present only because Better Auth's schema check requires it; no passwords in Koles (ADR 0012 §2). */
    password: text(),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('auth_identity_provider_key').on(t.providerId, t.accountId),
    index('auth_identity_account').on(t.userId),
    check('auth_identity_no_password', sql`${t.password} is null`),
  ],
);

/** A signed-in device session: 30 days, sliding (ADR 0012, 0016 §8). */
export const session = core.table(
  'session',
  {
    id: uuid().primaryKey().$defaultFn(() => randomUUID()),
    token: text().notNull().unique('session_token_key'),
    userId: uuid('account_id')
      .notNull()
      .references(() => account.id, { name: 'session_account_id_fkey', onDelete: 'cascade' }),
    expiresAt: at('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    /** When the person last proved the address (code or Google) — sessions are only created by a sign-in. Team spaces ask again after 7 days (ADR 0012). */
    verifiedAt: at('verified_at').notNull().defaultNow(),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [index('session_account').on(t.userId)],
);

/** Short-lived secrets of the sign-in flow (the 6-digit email code, OAuth state). */
export const verification = core.table(
  'verification',
  {
    id: uuid().primaryKey().$defaultFn(() => randomUUID()),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: at('expires_at').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [index('verification_identifier').on(t.identifier)],
);

export const tenant = core.table(
  'tenant',
  {
    id: uuid().primaryKey(),
    name: text().notNull(),
    /** The space in the URL: `/acme/…`, personal `p-alex` → `/p/alex/…` (ADR 0012 §6). Lowercase, url-safe. */
    slug: text().notNull().unique('tenant_slug_key'),
    kind: text().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    /**
     * Data epoch of the space: a new value whenever the space's data is recreated, so a client drops a cache that
     * belongs to another life of the data instead of syncing on from its cursor. Part of the epoch the sync API reports.
     */
    dataEpoch: uuid('data_epoch').notNull().defaultRandom(),
  },
  (t) => [check('tenant_kind_check', sql`${t.kind} in ('personal', 'team')`), check('tenant_slug_check', sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`)],
);

export const membership = core.table(
  'membership',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'membership_tenant_id_fkey' }),
    accountId: uuid('account_id').notNull().references(() => account.id, { name: 'membership_account_id_fkey' }),
    role: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.accountId] }), check('membership_role_check', sql`${t.role} in ('owner', 'admin', 'member', 'guest')`)],
);

/** An invitation to a team space by email (ADR 0012, 0016 §8). Only the token's hash is stored. */
export const invite = core.table(
  'invite',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'invite_tenant_id_fkey' }),
    email: text().notNull(),
    role: text().notNull(),
    tokenHash: text('token_hash').notNull().unique('invite_token_hash_key'),
    invitedBy: uuid('invited_by').notNull().references(() => account.id, { name: 'invite_invited_by_fkey' }),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    acceptedAt: at('accepted_at'),
    acceptedBy: uuid('accepted_by').references(() => account.id, { name: 'invite_accepted_by_fkey' }),
    revokedAt: at('revoked_at'),
  },
  (t) => [
    check('invite_role_check', sql`${t.role} in ('admin', 'member', 'guest')`),
    index('invite_pending_email').on(sql`lower(${t.email})`).where(sql`accepted_at is null and revoked_at is null`),
  ],
);

/**
 * A mail domain bound to a team space (ADR 0012 §4, the light mode of S1): people with a verified address on it find the
 * space when they sign in and join it by its policy — `off`, `request` (ask to join, an admin approves; the default) or
 * `auto` (join instantly). One domain may be bound to several spaces (two teams of one company). RLS and grants: the
 * hand-written 0026_join_security.
 */
export const tenantDomain = core.table(
  'tenant_domain',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'tenant_domain_tenant_id_fkey' }),
    /** Lowercase, without `@`: `acme.com`. */
    domain: text().notNull(),
    policy: text().notNull().default('request'),
    addedBy: uuid('added_by').notNull().references(() => account.id, { name: 'tenant_domain_added_by_fkey' }),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.domain] }),
    index('tenant_domain_domain').on(t.domain),
    check('tenant_domain_policy_check', sql`${t.policy} in ('off', 'request', 'auto')`),
    check('tenant_domain_domain_check', sql`${t.domain} ~ '^[a-z0-9-]+(\\.[a-z0-9-]+)+$'`),
  ],
);

/**
 * A request to join a team space by its bound domain (ADR 0012 §4): one row per account × space — asking again while it
 * waits (or after a decline) adds nothing. Also the graph entity `core.join_request` its admins see and act on.
 */
export const joinRequest = core.table(
  'join_request',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'join_request_tenant_id_fkey' }),
    accountId: uuid('account_id').notNull().references(() => account.id, { name: 'join_request_account_id_fkey' }),
    /** The address and the bound domain it came through, as they were when asked. */
    email: text().notNull(),
    domain: text().notNull(),
    status: text().notNull().default('pending'),
    createdAt: at('created_at').notNull().defaultNow(),
    decidedAt: at('decided_at'),
    decidedBy: uuid('decided_by').references(() => account.id, { name: 'join_request_decided_by_fkey' }),
  },
  (t) => [
    uniqueIndex('join_request_account_key').on(t.tenantId, t.accountId),
    index('join_request_account').on(t.accountId),
    check('join_request_status_check', sql`${t.status} in ('pending', 'approved', 'declined')`),
  ],
);

// Module registry: installation level (DDL) and tenant level (flag + onEnable seed), ADR 0004.
export const moduleInstall = core.table('module_install', {
  module: text().primaryKey(),
  version: text().notNull(),
  installedAt: at('installed_at').notNull().defaultNow(),
});

export const moduleMigration = core.table(
  'module_migration',
  {
    module: text().notNull(),
    id: text().notNull(),
    appliedAt: at('applied_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.module, t.id] })],
);

export const tenantModule = core.table(
  'tenant_module',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'tenant_module_tenant_id_fkey' }),
    module: text().notNull(),
    enabled: boolean().notNull(),
    changedAt: at('changed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.module] })],
);

// Shared graph: every object of every module, with the client snapshot the sync layer streams.
export const entity = core.table(
  'entity',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'entity_tenant_id_fkey' }),
    type: text().notNull(),
    module: text().notNull(),
    title: text().notNull(),
    state: text().notNull(),
    audience: uuid().array(),
    data: jsonb().notNull(),
    version: integer().notNull().default(1),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
    /** Text of the fields the module declares `searchable` (manifest), collected by the kernel on every write (ADR 0016 §2). */
    searchText: text('search_text').notNull().default(''),
    /** Full-text index document: title (weight A) + search_text (weight B), `simple` config over core.search_norm (0006). */
    searchVector: tsvector('search_vector')
      .notNull()
      .generatedAlwaysAs(sql`setweight(to_tsvector('simple'::regconfig, core.search_norm(title)), 'A') || setweight(to_tsvector('simple'::regconfig, core.search_norm(search_text)), 'B')`),
    /** Owner of the object (ADR 0018 §1): the person answerable for it — not the author, not the assignee. Null = nobody (the system actor's objects). */
    ownerId: uuid('owner_id').references((): AnyPgColumn => account.id, { name: 'entity_owner_id_fkey' }),
    /**
     * Root of visibility (ADR 0018 §1, D22): when set, whoever sees the root sees this entity, and `audience` is null.
     * Always the root itself — the kernel unrolls a reference to an entity that has its own `acl_ref` (no chains).
     */
    aclRef: uuid('acl_ref').references((): AnyPgColumn => entity.id, { name: 'entity_acl_ref_fkey' }),
    /** Audiences of the field classes `personal` / `restricted` given by the module (ADR 0018 §5); the logic is K6's. */
    classAudience: jsonb('class_audience'),
    /** At which version each field last changed, `*` for the ones not listed (versions.ts): what an `expectedVersion` is checked against. */
    fieldVersions: jsonb('field_versions').notNull().default({}),
  },
  (t) => [
    index('entity_tenant_type').on(t.tenantId, t.type).where(sql`deleted_at is null`),
    // Pages (ADR 0018 §1): newest first by (created_at, id) — by type, by root of visibility, by owner.
    index('entity_page_type').on(t.tenantId, t.type, t.createdAt, t.id).where(sql`deleted_at is null`),
    index('entity_page_acl').on(t.tenantId, t.aclRef, t.createdAt, t.id).where(sql`acl_ref is not null`),
    index('entity_owner').on(t.tenantId, t.ownerId, t.createdAt, t.id).where(sql`owner_id is not null`),
    index('entity_search').using('gin', t.searchVector),
    // Typos and partial words the FTS does not match (pg_trgm folds case itself).
    index('entity_title_trgm').using('gin', t.title.op('gin_trgm_ops')),
    check('entity_state_check', sql`${t.state} in ('open', 'closed', 'archived')`),
  ],
);

// Sync journal: ordered per tenant by a counter bumped inside the writing transaction,
// so a client cursor can never skip a row that commits later.
export const tenantSync = core.table('tenant_sync', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenant.id, { name: 'tenant_sync_tenant_id_fkey' }),
  seq: bigint({ mode: 'number' }).notNull().default(0),
});

export const syncLog = core.table(
  'sync_log',
  {
    tenantId: uuid('tenant_id').notNull(),
    seq: bigint({ mode: 'number' }).notNull(),
    entityId: uuid('entity_id').notNull(),
    type: text().notNull(),
    module: text().notNull(),
    op: text().notNull(),
    audience: uuid().array(),
    prevAudience: uuid('prev_audience').array(),
    title: text().notNull(),
    state: text().notNull(),
    data: jsonb().notNull(),
    version: integer().notNull(),
    at: at('at').notNull().defaultNow(),
    /**
     * `entity` — `entity_id` is a core.entity; `relation` — a core.relation (ADR 0018 §1): `type` is the relation type, `data`
     * its ends; `member` — a membership of the space changed (ADR 0019 §1): `entity_id` is the account, `data` its role now and
     * before — the stream gives that person what the members marker opens or closes to them, read live.
     */
    kind: text().notNull().default('entity'),
    /** The entity's root of visibility after / before this write: the stream decides who sees a child through its root, on read. */
    aclRef: uuid('acl_ref'),
    prevAclRef: uuid('prev_acl_ref'),
    /** The entity was deleted before this write (a restore): whoever sees it now regains it, with its children and relations. */
    prevDeleted: boolean('prev_deleted').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.seq] }),
    check('sync_log_op_check', sql`${t.op} in ('upsert', 'delete')`),
    check('sync_log_kind_check', sql`${t.kind} in ('entity', 'relation', 'member')`),
  ],
);

// Relations (ADR 0018 §1): a typed directed edge between two entities of the graph, of any modules. A relation type is
// declared by a module (`relations` in its manifest, full name `<module>.<name>`) or by the core (`core.related`).
// Written only by the core commands core.relation.link / unlink (or `ctx.relate` / `ctx.unrelate` inside a module's
// command); visible only to whoever sees both ends. RLS, the policy and the grants are in the hand-written 0017_graph_security.
export const relation = core.table(
  'relation',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'relation_tenant_id_fkey' }),
    id: uuid().primaryKey(),
    type: text().notNull(),
    fromId: uuid('from_id').notNull().references(() => entity.id, { name: 'relation_from_id_fkey' }),
    toId: uuid('to_id').notNull().references(() => entity.id, { name: 'relation_to_id_fkey' }),
    meta: jsonb(),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Unlinked (soft): the row stays for the audit trail and for undo. */
    deletedAt: at('deleted_at'),
  },
  (t) => [
    // One live relation per type and pair of ends.
    uniqueIndex('relation_live_key').on(t.tenantId, t.type, t.fromId, t.toId).where(sql`deleted_at is null`),
    index('relation_from').on(t.tenantId, t.fromId).where(sql`deleted_at is null`),
    index('relation_to').on(t.tenantId, t.toId).where(sql`deleted_at is null`),
    check('relation_type_check', sql`${t.type} ~ '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_.]*$'`),
    check('relation_not_self', sql`${t.fromId} <> ${t.toId}`),
  ],
);

// Discussions and messages (ADR 0009, ADR 0018 §2): the conversation of the graph. A discussion is bound to an object
// (`subject_id`, at most one per object, seen through it) or standalone (its audience set by its owner module, or by a
// person for a core-owned one). Both are also entities of the graph (`core.discussion`, eager; `core.message`, lazy, seen
// through the discussion's root) — their snapshots are what clients sync, search and the AI read. Written only by the
// core commands core.discussion.* / core.message.* and `ctx.discussion`. RLS, policies and grants: 0019_discussion_security.
export const discussion = core.table(
  'discussion',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'discussion_tenant_id_fkey' }),
    id: uuid().primaryKey(),
    /** The object the discussion is bound to; null = standalone. */
    subjectId: uuid('subject_id').references(() => entity.id, { name: 'discussion_subject_id_fkey' }),
    /** The module that sets up a standalone discussion (its audience, its channel settings); null = bound or core-owned. */
    ownerModule: text('owner_module'),
    title: text().notNull(),
    messageCount: integer('message_count').notNull().default(0),
    lastMessageAt: at('last_message_at'),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Archived (soft): hidden with its messages; core.discussion.restore brings it back. */
    archivedAt: at('archived_at'),
    /** Read-only (ADR 0019 §2): read as before, but no new message, edit or reaction — an archived channel. */
    readOnly: boolean('read_only').notNull().default(false),
  },
  (t) => [
    // One discussion per object — archived ones included, so a new first message brings the old one back.
    uniqueIndex('discussion_subject_key').on(t.tenantId, t.subjectId),
    check('discussion_bound_or_owned', sql`${t.subjectId} is null or ${t.ownerModule} is null`),
    check('discussion_title_check', sql`length(${t.title}) between 1 and 200`),
  ],
);

// Partition-ready (ADR 0018 §2, D23): tenant_id and created_at lead the primary key and every index, and no foreign key
// points at a message row (reactions and revisions reference the message's graph entity), so a later migration can turn
// this table into one partitioned by tenant and time without changing a query.
export const message = core.table(
  'message',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'message_tenant_id_fkey' }),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Also the id of its `core.message` entity. */
    id: uuid().notNull(),
    discussionId: uuid('discussion_id').notNull().references(() => discussion.id, { name: 'message_discussion_id_fkey' }),
    /** The message this one answers (a thread is one level: a reply to a reply is refused). */
    parentId: uuid('parent_id'),
    authorId: uuid('author_id').notNull().references(() => account.id, { name: 'message_author_id_fkey' }),
    /** RichText markup, ≤ 10 000 characters. Kept after a delete only for the undo window, then erased (`purged_at`). */
    body: text().notNull(),
    /** People the message mentions — only those who saw the discussion when it was written. */
    mentions: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    source: text().notNull(),
    /** Who it is from when that is not an account: an incoming webhook, a person of an import who has none (ADR 0027). Then `author_id` is the system actor. */
    authorName: text('author_name'),
    /** Number of revisions (edits) so far. */
    rev: integer().notNull().default(0),
    editedAt: at('edited_at'),
    deletedAt: at('deleted_at'),
    /** The body and the revisions of a deleted message were erased after the undo window (the purge job). */
    purgedAt: at('purged_at'),
  },
  (t) => [
    primaryKey({ name: 'message_pkey', columns: [t.tenantId, t.createdAt, t.id] }),
    index('message_id').on(t.tenantId, t.id),
    index('message_discussion').on(t.tenantId, t.discussionId, t.createdAt, t.id),
    index('message_thread').on(t.tenantId, t.parentId, t.createdAt, t.id).where(sql`parent_id is not null`),
    index('message_purge').on(t.tenantId, t.deletedAt).where(sql`deleted_at is not null and purged_at is null`),
    check('message_body_check', sql`length(${t.body}) <= 10000`),
    check('message_source_check', sql`${t.source} in ('ui', 'api', 'ai', 'event', 'system', 'undo', 'webhook', 'import')`),
    check('message_author_name_check', sql`${t.authorName} is null or length(${t.authorName}) between 1 and 80`),
  ],
);

/** A reaction of one person to one message; the summary `{emoji: accountIds}` is denormalised into the message snapshot. */
export const messageReaction = core.table(
  'message_reaction',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'message_reaction_tenant_id_fkey' }),
    messageId: uuid('message_id').notNull().references(() => entity.id, { name: 'message_reaction_message_id_fkey' }),
    accountId: uuid('account_id').notNull().references(() => account.id, { name: 'message_reaction_account_id_fkey' }),
    emoji: text().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'message_reaction_pkey', columns: [t.tenantId, t.messageId, t.accountId, t.emoji] }), check('message_reaction_emoji_check', sql`length(${t.emoji}) between 1 and 32`)],
);

/** The text a message had before an edit (`rev` 1, 2, …); read by the message's viewers, erased with a deleted message. */
export const messageRevision = core.table(
  'message_revision',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'message_revision_tenant_id_fkey' }),
    messageId: uuid('message_id').notNull().references(() => entity.id, { name: 'message_revision_message_id_fkey' }),
    rev: integer().notNull(),
    body: text().notNull(),
    /** When this text was replaced. */
    editedAt: at('edited_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'message_revision_pkey', columns: [t.tenantId, t.messageId, t.rev] })],
);

// Inbox (ADR 0018 §3): "this needs you" — one row per recipient, also the eager graph entity `core.inbox_item` (same id,
// audience = [recipient]) that clients sync. The row keeps what the core's queries need: the dedup of repeats, the wake of
// items put off till later, the archive of handled ones, and the subject / its root of visibility — an item follows them
// (a subject the recipient no longer sees hides the item). RLS and grants: the hand-written 0023_inbox_security.
export const inboxItem = core.table(
  'inbox_item',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'inbox_item_tenant_id_fkey' }),
    id: uuid().primaryKey(),
    recipientId: uuid('recipient_id').notNull().references(() => account.id, { name: 'inbox_item_recipient_id_fkey' }),
    /** `<module>.<kind>`: core.mention, messenger.dm, tasks.reminder… */
    kind: text().notNull(),
    /** The module that produced it — its group in the inbox. */
    group: text('group').notNull(),
    /** The producer's section inside its group (the `inboxSections` slot of its client). */
    section: text().notNull(),
    /** What it is about: an entity of the graph. */
    subjectId: uuid('subject_id').notNull(),
    /** The subject's root of visibility when the item was written (its `acl_ref`, or the subject itself). */
    rootId: uuid('root_id').notNull(),
    /** Who caused it; null — the system (a job). */
    actorId: uuid('actor_id'),
    dedupKey: text('dedup_key'),
    /** How many times it asked (repeats of one dedup key while open / later). */
    count: integer().notNull().default(1),
    state: text().notNull().default('open'),
    laterUntil: at('later_until'),
    createdAt: at('created_at').notNull().defaultNow(),
    /** The last time it asked for attention (created, repeated, woken). */
    updatedAt: at('updated_at').notNull().defaultNow(),
    /** When it last changed state — a handled item is archived 30 days after. */
    stateAt: at('state_at').notNull().defaultNow(),
    /** Archived (soft, by the wake job): out of the bootstrap for good. */
    archivedAt: at('archived_at'),
    /**
     * The module that closed it for the recipient (`ctx.inbox.resolve`, ADR 0020): `done` — shown in Done as resolved,
     * `withdrawn` — gone. null — the recipient's own state (a recipient's action clears it).
     */
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    // the dedup key is the producer's own namespace (ADR 0020 §1): two modules' equal keys are two items
    uniqueIndex('inbox_item_dedup').on(t.tenantId, t.recipientId, t.group, t.dedupKey).where(sql`dedup_key is not null and state in ('open', 'later') and archived_at is null`),
    index('inbox_item_subject').on(t.tenantId, t.subjectId),
    // a person's waiting items — what a producer may resolve (`ctx.inbox.open`, ADR 0020), read on every message
    index('inbox_item_waiting').on(t.tenantId, t.recipientId).where(sql`state in ('open', 'later') and archived_at is null`),
    index('inbox_item_root').on(t.tenantId, t.rootId),
    index('inbox_item_wake').on(t.tenantId, t.laterUntil).where(sql`state = 'later'`),
    index('inbox_item_archive').on(t.tenantId, t.stateAt).where(sql`state in ('done', 'not_for_me') and archived_at is null`),
    check('inbox_item_state_check', sql`${t.state} in ('open', 'later', 'done', 'not_for_me', 'withdrawn')`),
    check('inbox_item_withdrawn_check', sql`${t.state} <> 'withdrawn' or (${t.archivedAt} is not null and ${t.resolvedBy} is not null)`),
    check('inbox_item_later_check', sql`(${t.state} = 'later') = (${t.laterUntil} is not null)`),
    check('inbox_item_count_check', sql`${t.count} >= 1`),
  ],
);

// Idempotency + audit: every executed command, whoever called it (UI / API / AI / event).
export const commandLog = core.table(
  'command_log',
  {
    tenantId: uuid('tenant_id').notNull(),
    key: text().notNull(),
    command: text().notNull(),
    result: jsonb(),
    seq: bigint({ mode: 'number' }),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

export const auditLog = core.table(
  'audit_log',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    command: text().notNull(),
    actorId: uuid('actor_id').notNull(),
    source: text().notNull(),
    input: jsonb().notNull(),
    at: at('at').notNull().defaultNow(),
    /** The command transaction (core.command_tx) this command ran in — set for batches (an applied AI plan, an undo). */
    txId: uuid('tx_id'),
    /** Attribution beyond the source (ADR 0016 §4): for `source=ai` — `{runId, provider, model}`; for `source=undo` — `{undoOf}`. */
    meta: jsonb(),
  },
  // Reads of `restricted` fields (`core.field.read`, ADR 0018 §5): the repeat of one read by one session within 15 minutes
  // writes no new row — found through this index.
  // The audit of reads (ADR 0021): one object's reads newest first, and the space's log newest first.
  (t) => [
    index('audit_log_field_read').on(t.tenantId, t.actorId, t.at).where(sql`command = 'core.field.read'`),
    index('audit_log_field_read_entity').on(t.tenantId, sql`(${t.input}->>'entityId')`, t.id).where(sql`command = 'core.field.read'`),
    index('audit_log_field_read_id').on(t.tenantId, t.id).where(sql`command = 'core.field.read'`),
  ],
);

// Groups of a module (ADR 0018 §6): named sets of members of the space a module gives extra actions (`crm.managers`). The group
// is the full name `<module>.<name>` from the module's `permissions.groups`; members are set by owners and admins through
// core.group.add / remove. The membership row goes with the person's membership of the space (cascade); a guest is never
// added, and the rights of a group whose module is disabled do not act (the rows stay). RLS and grants — 0034_fields_security.
export const groupMember = core.table(
  'group_member',
  {
    tenantId: uuid('tenant_id').notNull(),
    groupId: text('group_id').notNull(),
    accountId: uuid('account_id').notNull(),
    addedBy: uuid('added_by').notNull(),
    addedAt: at('added_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'group_member_pkey', columns: [t.tenantId, t.groupId, t.accountId] }),
    index('group_member_account').on(t.tenantId, t.accountId),
    foreignKey({ name: 'group_member_membership_fkey', columns: [t.tenantId, t.accountId], foreignColumns: [membership.tenantId, membership.accountId] }).onDelete('cascade'),
    check('group_member_group_check', sql`${t.groupId} ~ '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$'`),
  ],
);

// The class of a field as an admin of the space set it (ADR 0014 §2, ADR 0018 §5) — over the module's declaration, both
// ways. Reads take the new class at once; the internal job `core.field.reclass` then re-journals the type's entities (the
// value leaves or reaches the clients live) and re-indexes their search text: `applied_at` null or older than `changed_at`
// — the job has work here. Setting the declared class back keeps the row (it then changes nothing). RLS — 0034.
export const fieldClassOverride = core.table(
  'field_class_override',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'field_class_override_tenant_id_fkey' }),
    type: text().notNull(),
    field: text().notNull(),
    class: text().notNull(),
    changedBy: uuid('changed_by').notNull(),
    changedAt: at('changed_at').notNull().defaultNow(),
    appliedAt: at('applied_at'),
  },
  (t) => [
    primaryKey({ name: 'field_class_override_pkey', columns: [t.tenantId, t.type, t.field] }),
    index('field_class_override_pending').on(t.changedAt).where(sql`applied_at is null or applied_at < changed_at`),
    check('field_class_override_class_check', sql`${t.class} in ('public', 'personal', 'restricted')`),
    check('field_class_override_field_check', sql`${t.field} ~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$'`),
  ],
);

// Command transactions (ADR 0016 §4): a batch of commands applied in one transaction (an AI plan, a bulk action) and
// the entity snapshots it replaced, so it can be undone as one operation. The plan itself is never stored — only what
// applying it changed. RLS, the policy and the grants are in the hand-written 0011_undo_security.
export const commandTx = core.table(
  'command_tx',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'command_tx_tenant_id_fkey' }),
    actorId: uuid('actor_id').notNull(),
    source: text().notNull(),
    meta: jsonb(),
    /** `[{id, type, module, prev: snapshot | null, version}]` — the entity before the batch (null = created by it) and its version after. */
    changes: jsonb().notNull().default(sql`'[]'::jsonb`),
    createdAt: at('created_at').notNull().defaultNow(),
    undoneAt: at('undone_at'),
    /** The command transaction that undid this one. */
    undoneBy: uuid('undone_by'),
  },
  (t) => [index('command_tx_actor').on(t.tenantId, t.actorId, t.createdAt)],
);

export const outbox = core.table(
  'outbox',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    name: text().notNull(),
    actorId: uuid('actor_id').notNull(),
    payload: jsonb().notNull(),
    at: at('at').notNull().defaultNow(),
    dispatchedAt: at('dispatched_at'),
  },
  (t) => [index('outbox_pending').on(t.at).where(sql`dispatched_at is null`)],
);

// Files (ADR 0016 §1): the metadata of a file attached to an entity; the bytes live in the BlobStore under storage_key.
// The file is also an entity of the graph (type core.file, same id) — its snapshot is what clients sync and search.
// RLS, the policy and the grants are in the hand-written 0009_files_security.
export const file = core.table(
  'file',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'file_tenant_id_fkey' }),
    /** The entity the file is attached to; a file without a parent does not exist in S0. */
    parentId: uuid('parent_id').notNull().references(() => entity.id, { name: 'file_parent_id_fkey' }),
    name: text().notNull(),
    mime: text().notNull(),
    size: bigint({ mode: 'number' }).notNull(),
    sha256: text().notNull(),
    ownerId: uuid('owner_id').notNull().references(() => account.id, { name: 'file_owner_id_fkey' }),
    storageKey: text('storage_key').notNull().unique('file_storage_key_key'),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Soft delete (core.file.delete); restorable for 30 days, not counted in the quota. */
    deletedAt: at('deleted_at'),
    /** Audio/video (ADR 0018 §4): the transcript — the transcriber's text or its author's correction (core.file.setTranscript). */
    transcript: text(),
    /** Who wrote the transcript: the transcriber's name (`fake`) or `manual`. */
    transcriptBy: text('transcript_by'),
    transcriptAt: at('transcript_at'),
    /**
     * An uploaded recording waits for its transcript (M4, D40): set with the file in one transaction, cleared by the first
     * transcript written — the job's or its author's (a person's text is never overwritten). The durable half of the job
     * `core.file.transcribe`: a queued run lost to a restart is picked up again by the sweep.
     */
    transcribePending: boolean('transcribe_pending').notNull().default(false),
    /** A recording's length as its recorder measured it (the upload's `durationMs`), for its transcript; null — unknown. */
    durationMs: integer('duration_ms'),
  },
  (t) => [
    index('file_parent').on(t.tenantId, t.parentId).where(sql`deleted_at is null`),
    index('file_transcribe_pending').on(t.createdAt).where(sql`transcribe_pending`),
    check('file_size_check', sql`${t.size} >= 0`),
    check('file_sha256_check', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('file_name_check', sql`length(${t.name}) between 1 and 255`),
  ],
);

// API tokens (ADR 0023): one token = one person in one space. Only the SHA-256 of the token is kept. A person who leaves the
// space loses their tokens with the membership; coming back does not bring them back. RLS and the grants are in the
// hand-written 0037_api_token_security.
export const apiToken = core.table(
  'api_token',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    accountId: uuid('account_id').notNull(),
    name: text().notNull(),
    tokenHash: text('token_hash').notNull().unique('api_token_hash_key'),
    /** The last characters of the token, for telling one from another. */
    hint: text().notNull(),
    scopes: text().array().notNull(),
    /** Null: every module its person reaches. */
    modules: text().array(),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    lastUsedAt: at('last_used_at'),
    revokedAt: at('revoked_at'),
    revokedBy: uuid('revoked_by'),
  },
  (t) => [
    foreignKey({ name: 'api_token_membership_fkey', columns: [t.tenantId, t.accountId], foreignColumns: [membership.tenantId, membership.accountId] }).onDelete('cascade'),
    index('api_token_account').on(t.tenantId, t.accountId),
    check('api_token_scopes_check', sql`${t.scopes} <@ array['read', 'write', 'delete', 'admin'] and 'read' = any(${t.scopes})`),
    check('api_token_expiry_check', sql`${t.expiresAt} <= ${t.createdAt} + interval '366 days'`),
  ],
);

/** What a space allows its tokens; no row — the defaults. */
export const apiPolicy = core.table('api_policy', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenant.id, { name: 'api_policy_tenant_id_fkey' }),
  enabled: boolean().notNull().default(true),
  maxDays: integer('max_days').notNull().default(90),
  maxScopes: text('max_scopes').array().notNull().default(sql`array['read', 'write', 'delete', 'admin']`),
  changedBy: uuid('changed_by'),
  changedAt: at('changed_at').notNull().defaultNow(),
});

/** Every call made with a token, reads and refusals included: what was called and how it ended — never the input or the result. */
export const apiCall = core.table(
  'api_call',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    tokenId: uuid('token_id').notNull(),
    accountId: uuid('account_id').notNull(),
    tool: text().notNull(),
    /** Commands and queries. */
    names: text().array().notNull(),
    /** `ok` or the real reason of a refusal, which the caller is not told. */
    outcome: text().notNull(),
    ms: integer().notNull(),
    chars: integer().notNull(),
    txId: uuid('tx_id'),
    /** What the client calls itself. */
    client: text(),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [index('api_call_tenant').on(t.tenantId, t.id), index('api_call_at').on(t.at)],
);

/* ------------------------------------------------------------------ OAuth 2.1 for MCP (ADR 0024) */

/**
 * The applications that may ask for access: registered by themselves (`dcr`, RFC 7591) or described by the document at
 * their own address (`cimd`, the address is the id; the row is its cache). Of the installation, not of a space; no secrets — every client is public.
 */
export const oauthClient = core.table(
  'oauth_client',
  {
    id: text().primaryKey(),
    kind: text().notNull(),
    name: text().notNull(),
    uri: text(),
    redirectUris: text('redirect_uris').array().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    /** `cimd`: read the document again after this. */
    staleAt: at('stale_at'),
  },
  (t) => [check('oauth_client_kind_check', sql`${t.kind} in ('dcr', 'cimd')`), index('oauth_client_created').on(t.createdAt)],
);

/** What a person allowed an application: one person, one space, one resource. The `tokenId` of every call made through it. */
export const oauthGrant = core.table(
  'oauth_grant',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    accountId: uuid('account_id').notNull(),
    clientId: text('client_id').notNull(),
    /** As the person saw it when they agreed. */
    clientName: text('client_name').notNull(),
    scopes: text().array().notNull(),
    /** RFC 8707: the only address its tokens open. */
    resource: text().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    /** The code was exchanged; null — the application never came for its tokens. */
    activatedAt: at('activated_at'),
    lastUsedAt: at('last_used_at'),
    revokedAt: at('revoked_at'),
    revokedBy: uuid('revoked_by'),
  },
  (t) => [
    foreignKey({ name: 'oauth_grant_membership_fkey', columns: [t.tenantId, t.accountId], foreignColumns: [membership.tenantId, membership.accountId] }).onDelete('cascade'),
    index('oauth_grant_account').on(t.tenantId, t.accountId),
    index('oauth_grant_client').on(t.clientId),
    check('oauth_grant_scopes_check', sql`${t.scopes} <@ array['read', 'write', 'delete', 'admin'] and 'read' = any(${t.scopes})`),
    check('oauth_grant_expiry_check', sql`${t.expiresAt} <= ${t.createdAt} + interval '366 days'`),
  ],
);

/** Codes, access and refresh tokens of a grant, as SHA-256 only. `used_at` — a code or a refresh token that was exchanged: seen again, it ends the grant. */
export const oauthToken = core.table(
  'oauth_token',
  {
    hash: text().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    grantId: uuid('grant_id').notNull().references(() => oauthGrant.id, { name: 'oauth_token_grant_id_fkey', onDelete: 'cascade' }),
    kind: text().notNull(),
    expiresAt: at('expires_at').notNull(),
    usedAt: at('used_at'),
    /** Of a code: where it was sent and the PKCE challenge (S256). */
    redirectUri: text('redirect_uri'),
    challenge: text(),
  },
  (t) => [
    index('oauth_token_grant').on(t.grantId),
    index('oauth_token_expires').on(t.expiresAt),
    check('oauth_token_kind_check', sql`${t.kind} in ('code', 'access', 'refresh')`),
    check('oauth_token_code_check', sql`(${t.kind} = 'code') = (${t.redirectUri} is not null and ${t.challenge} is not null)`),
  ],
);

/* ------------------------------------------------------------------ first start without a mail server, web push (ADR 0026) */

/**
 * The link that makes the first administrator of a server without SMTP: at most one, valid for an hour, taken once. Only the
 * SHA-256 of its token is kept. Of the installation, not of a space.
 */
export const bootstrapToken = core.table(
  'bootstrap_token',
  {
    id: boolean().primaryKey().default(true),
    tokenHash: text('token_hash').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    claimedAt: at('claimed_at'),
  },
  (t) => [check('bootstrap_token_one_row', sql`${t.id}`)],
);

/** The key pair this server signs its pushes with (VAPID, RFC 8292), made on first need; KOLES_VAPID_* win over it. */
export const pushVapid = core.table(
  'push_vapid',
  {
    id: boolean().primaryKey().default(true),
    /** base64url: the uncompressed P-256 point, and the private scalar. */
    publicKey: text('public_key').notNull(),
    privateKey: text('private_key').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [check('push_vapid_one_row', sql`${t.id}`)],
);

/**
 * A browser that a person lets this server push to. It belongs to their sign-in on that device: signing out ends it, so a
 * shared computer shows nothing of the person who left. Global like the sign-in tables, read by the core role only.
 */
export const pushSubscriptions = core.table(
  'push_subscriptions',
  {
    id: uuid().primaryKey(),
    accountId: uuid('account_id').notNull().references(() => account.id, { name: 'push_subscriptions_account_id_fkey', onDelete: 'cascade' }),
    sessionId: uuid('session_id').notNull().references(() => session.id, { name: 'push_subscriptions_session_id_fkey', onDelete: 'cascade' }),
    endpoint: text().notNull(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    userAgent: text('user_agent'),
    createdAt: at('created_at').notNull().defaultNow(),
    /** The last push its push service accepted. */
    lastUsedAt: at('last_used_at'),
  },
  (t) => [
    uniqueIndex('push_subscriptions_account_endpoint').on(t.accountId, t.endpoint),
    index('push_subscriptions_session').on(t.sessionId),
    check('push_subscriptions_https', sql`${t.endpoint} like 'https://%' and length(${t.endpoint}) <= 2048`),
  ],
);

// Webhooks and import (ADR 0027). RLS, the policies and the grants are in the hand-written 0045_webhooks_import_security.
/**
 * An address of another service the space's events are sent to. `webhook_https` keeps its first name; http is for a private network
 * (KOLES_WEBHOOKS_ALLOW_PRIVATE=1), which only the server can tell: it checks every address when it is entered and before each request.
 */
export const webhook = core.table(
  'webhook',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'webhook_tenant_id_fkey' }),
    name: text().notNull(),
    url: text().notNull(),
    /** Signs every request (HMAC-SHA256), so it is kept as it is; shown to a person once. */
    secret: text().notNull(),
    /** Names of events, or `*` for all of them. */
    events: text().array().notNull(),
    enabled: boolean().notNull().default(true),
    /** Why the server switched it off; null: a person did, or it is on. */
    disabledReason: text('disabled_reason'),
    /** Deliveries in a row that were given up on. */
    failures: integer().notNull().default(0),
    /** Events not sent because the space was over its hourly limit. */
    dropped: integer().notNull().default(0),
    createdBy: uuid('created_by').notNull().references(() => account.id, { name: 'webhook_created_by_fkey' }),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [index('webhook_tenant').on(t.tenantId), check('webhook_https', sql`${t.url} ~ '^https?://' and length(${t.url}) <= 2048`), check('webhook_events_check', sql`cardinality(${t.events}) between 1 and 100`)],
);

/** One event for one webhook: the log a person reads, and the queue's state. The body is never kept, only its redacted preview. */
export const webhookDelivery = core.table(
  'webhook_delivery',
  {
    /** Also the `webhook-id` header: the same for every attempt. */
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    webhookId: uuid('webhook_id').notNull().references(() => webhook.id, { name: 'webhook_delivery_webhook_id_fkey', onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull(),
    event: text().notNull(),
    actorId: uuid('actor_id').notNull(),
    /** The event's payload: ids and public fields. The object itself is read when the request is made. */
    payload: jsonb().notNull(),
    eventAt: at('event_at').notNull(),
    state: text().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
    lastAttemptAt: at('last_attempt_at'),
    /** The receiver's last HTTP status; null: no answer. */
    status: integer(),
    error: text(),
    durationMs: integer('duration_ms'),
    preview: jsonb(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('webhook_delivery_event').on(t.webhookId, t.eventId),
    index('webhook_delivery_log').on(t.tenantId, t.webhookId, t.createdAt, t.id),
    index('webhook_delivery_recent').on(t.tenantId, t.createdAt),
    index('webhook_delivery_due').on(t.nextAttemptAt).where(sql`state = 'pending'`),
    index('webhook_delivery_age').on(t.createdAt),
    check('webhook_delivery_state_check', sql`${t.state} in ('pending', 'delivered', 'failed', 'skipped')`),
  ],
);

/** An address of ours another service posts messages to (the payload of Slack's incoming webhooks). */
export const incomingHook = core.table(
  'incoming_hook',
  {
    id: uuid().primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'incoming_hook_tenant_id_fkey' }),
    /** Shown as the author of its messages. */
    name: text().notNull(),
    discussionId: uuid('discussion_id').notNull(),
    tokenHash: text('token_hash').notNull().unique('incoming_hook_hash_key'),
    hint: text().notNull(),
    createdBy: uuid('created_by').notNull().references(() => account.id, { name: 'incoming_hook_created_by_fkey' }),
    createdAt: at('created_at').notNull().defaultNow(),
    lastUsedAt: at('last_used_at'),
    revokedAt: at('revoked_at'),
  },
  (t) => [index('incoming_hook_tenant').on(t.tenantId)],
);

/** What an import made of an object of another product: the same export again finds it here and makes nothing twice. */
export const importMap = core.table(
  'import_map',
  {
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'import_map_tenant_id_fkey' }),
    /** The product and its workspace: `slack:T024BE7LD`. */
    source: text().notNull(),
    /** Its kind and id there: `channel:C024BE91L`. */
    externalId: text('external_id').notNull(),
    /** The entity here, or the account of a person. */
    entityId: uuid('entity_id').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'import_map_pkey', columns: [t.tenantId, t.source, t.externalId] })],
);

/**
 * The collaborative text of an object (ADR 0030): a Yjs document as its snapshot and the edits after it. `entityId` has no
 * foreign key: a command writes the text before the bus writes the object, in one transaction.
 */
export const collabDoc = core.table(
  'collab_doc',
  {
    entityId: uuid('entity_id').primaryKey(),
    tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { name: 'collab_doc_tenant_id_fkey' }),
    /** Every edit up to `snapshotSeq`, merged; null — none was merged yet. */
    snapshot: bytea(),
    snapshotSeq: bigint('snapshot_seq', { mode: 'number' }).notNull().default(0),
    /** The last edit. Counted per document: people writing in different ones do not wait for each other. */
    seq: bigint({ mode: 'number' }).notNull().default(0),
    /** The last edit the module has put into the object's own fields. Never behind `snapshotSeq`. */
    settledSeq: bigint('settled_seq', { mode: 'number' }).notNull().default(0),
    /** Of the snapshot and the edits after it. */
    bytes: integer().notNull().default(0),
    editedBy: uuid('edited_by'),
    editedAt: at('edited_at').notNull().defaultNow(),
  },
  (t) => [index('collab_doc_unsettled').on(t.tenantId, t.editedAt).where(sql`seq > settled_seq`), check('collab_doc_order_check', sql`${t.snapshotSeq} <= ${t.settledSeq} and ${t.settledSeq} <= ${t.seq}`)],
);

/** One edit of a collaborative text, as its author's client sent it. */
export const collabUpdate = core.table(
  'collab_update',
  {
    tenantId: uuid('tenant_id').notNull(),
    entityId: uuid('entity_id').notNull().references(() => collabDoc.entityId, { name: 'collab_update_entity_id_fkey', onDelete: 'cascade' }),
    seq: bigint({ mode: 'number' }).notNull(),
    data: bytea().notNull(),
    accountId: uuid('account_id').notNull(),
    at: at('at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'collab_update_pkey', columns: [t.entityId, t.seq] })],
);
