/**
 * Files (ADR 0016 §1, core subsystem 10). A file is an entity of the graph — type `core.file`, title = its name — attached
 * to exactly one parent entity; its metadata lives in core.file, its bytes in the `BlobStore` under `t/<tenant>/<file>`.
 *
 *   upload    POST /v1/files?parent=&name=  body streamed → BlobStore `tmp/<uuid>` (size + SHA-256 counted, the per-file
 *             limit cut off mid-stream) → command `core.file.create`: may the caller edit the parent, tenant quota, row +
 *             entity + audit in one transaction, blob moved to its final key. Any refusal deletes the blob.
 *   download  GET /v1/files/:id — only with the parent's read rights (the audience predicate of bootstrap and search);
 *             another tenant's file and a file whose parent the caller cannot read both answer 404.
 *   delete    `core.file.delete` (soft, deleted_at) / `core.file.restore` within 30 days. The core job
 *             `file.purge` then removes the bytes and the row. Until then deleted files may take up to one more quota.
 *
 * Rights: a file is read with its parent's audience (the kernel copies it onto the file entity and re-journals the file
 * whenever the parent's audience or deletion changes), and changed with the parent's edit right — the action of the
 * parent module's `<type>.update` command, or `EntityTypeDef.edit`, checked like the bus checks that command.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { inModules, KolesError, modulesSql, visibleSql, type Kernel, type KernelCommandContext } from './kernel.ts';
import type { Grant } from './grant.ts';
import { type EntityChange, type EntityTypeDef, type Role } from './manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import { BlobError, type BlobBody } from './blob/index.ts';
import { holdsAction } from './fields.ts';
import { SYSTEM_ACTOR_ID } from './system.ts';

export const FILE_TYPE = 'core.file';
export const MiB = 1024 * 1024;
export const GiB = 1024 * MiB;
/** ADR 0016 §1 defaults; an installation overrides them (KOLES_FILE_MAX_BYTES, KOLES_FILE_QUOTA_BYTES). */
export const FILE_DEFAULTS = { maxBytes: 100 * MiB, quotaBytes: 1 * GiB } as const;
/** A deleted file can be restored this long; afterwards it is gone for the client (the bytes go with `file.purge`). */
export const RESTORE_DAYS = 30;

export interface FileLimits {
  /** One file, bytes. */
  maxBytes: number;
  /** Every live (not deleted) file of a tenant together, bytes. */
  quotaBytes: number;
}

export function fileLimits(over: Partial<FileLimits> = {}): FileLimits {
  return { maxBytes: over.maxBytes ?? FILE_DEFAULTS.maxBytes, quotaBytes: over.quotaBytes ?? FILE_DEFAULTS.quotaBytes };
}

export function fileLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<FileLimits> {
  const n = (name: string) => {
    const v = env[name];
    if (v === undefined || v === '') return undefined;
    const x = Number(v);
    if (!Number.isSafeInteger(x) || x <= 0) throw new Error(`${name} must be a positive integer (bytes), got ${v}`);
    return x;
  };
  return { maxBytes: n('KOLES_FILE_MAX_BYTES'), quotaBytes: n('KOLES_FILE_QUOTA_BYTES') };
}

/**
 * Entity types the core itself owns — the search document (the title is always indexed), lazy sync and the inverse
 * commands of undo. `core.discussion` / `core.message`: ADR 0018 §2 (discussion.ts); a created discussion is undone by
 * archiving it, a created message by deleting it, an edit by editing the earlier text back, a delete by restoring.
 */
export const CORE_ENTITIES: Record<string, EntityTypeDef> = {
  // ADR 0018 §4: the transcript of an audio file is a field of the file, found by search; its undo sets the earlier one back.
  file: { title: 'File', searchable: ['transcript'], undo: { update: 'core.file.setTranscript' } },
  discussion: { title: 'Discussion', undo: { update: 'core.discussion.update', delete: 'core.discussion.archive', restore: 'core.discussion.restore' } },
  message: { title: 'Message', searchable: ['body'], sync: 'lazy', undo: { update: 'core.message.edit', delete: 'core.message.delete', restore: 'core.message.restore' } },
  // ADR 0018 §3: eager, one recipient; its undo is `restore` to the earlier state (keys `state`, `laterUntil` of the snapshot).
  inbox_item: { title: 'Inbox item', searchable: ['context'], undo: { update: 'core.inbox.restore', restore: 'core.inbox.restore' } },
  // ADR 0012 §4 (S1): a request to join by a bound domain, seen by the space's owners and admins; the undo of an approve
  // or a decline reopens it (and takes the approved member back out).
  join_request: { title: 'Join request', undo: { update: 'core.join.reopen', restore: 'core.join.reopen' } },
};
/** The core entity a file may be attached to besides a module's entity: a message (ADR 0018 §2), by its author. */
const MESSAGE_TYPE = 'core.message';

/** The `core.file` snapshot clients sync (ADR 0016 §1). */
export interface FileData {
  parentId: string;
  parentType: string;
  /** The parent's module: the file is shown only while that module is enabled. */
  parentModule: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  ownerId: string;
  createdAt: string;
  /** Audio/video: the transcript (ADR 0018 §4) — the fake transcriber's placeholder or the author's own text. */
  transcript?: string;
  /** Who wrote it: the transcriber (`fake`) or `manual`. */
  transcriptBy?: string;
  transcriptAt?: string;
}

interface FileRow {
  id: string;
  parent_id: string;
  name: string;
  mime: string;
  size: string | number;
  sha256: string;
  owner_id: string;
  storage_key: string;
  created_at: string | Date;
  deleted_at: string | Date | null;
  transcript?: string | null;
  transcript_by?: string | null;
  transcript_at?: string | Date | null;
  transcribe_pending?: boolean;
}

interface ParentRow {
  id: string;
  type: string;
  module: string;
  audience: string[] | null;
  deleted_at: string | Date | null;
  data?: Record<string, unknown> | null;
}

/** The module whose switch hides the file: its parent's, or — for a message — the module of the message's discussion. */
const moduleOfParent = (p: ParentRow) => (p.module !== 'core' ? p.module : typeof p.data?.parentModule === 'string' ? p.data.parentModule : 'core');

const iso = (v: string | Date) => new Date(v).toISOString();

function snapshot(f: FileRow, parent: ParentRow): EntityChange {
  const data: FileData = {
    parentId: parent.id,
    parentType: parent.type,
    parentModule: moduleOfParent(parent),
    name: f.name,
    mime: f.mime,
    size: Number(f.size),
    sha256: f.sha256,
    ownerId: f.owner_id,
    createdAt: iso(f.created_at),
    ...(f.transcript != null && { transcript: f.transcript, transcriptBy: f.transcript_by ?? 'manual', ...(f.transcript_at && { transcriptAt: iso(f.transcript_at) }) }),
  };
  // Hidden with its parent: deleted file, or parent in the trash — the entity leaves every client and search.
  return { id: f.id, type: FILE_TYPE, title: f.name, state: 'open', audience: parent.audience, data: { ...data }, deleted: !!f.deleted_at || !!parent.deleted_at };
}

/** Files of these parents whose read rights must follow a change of the parent (kernel.writeEntities). Core role, the command's transaction. */
export async function refreshAttachments(tx: Tx, parentIds: string[]): Promise<EntityChange[]> {
  const rows = (
    await tx.query(
      `select f.*, p.type as p_type, p.module as p_module, p.audience as p_audience, p.deleted_at as p_deleted_at, p.data as p_data
       from core.file f join core.entity p on p.id = f.parent_id
       where f.parent_id = any($1) and f.deleted_at is null`,
      [parentIds],
    )
  ).rows as Array<FileRow & { p_type: string; p_module: string; p_audience: string[] | null; p_deleted_at: string | null; p_data: Record<string, unknown> }>;
  return rows.map((r) => snapshot(r, { id: r.parent_id, type: r.p_type, module: r.p_module, audience: r.p_audience, deleted_at: r.p_deleted_at, data: r.p_data }));
}

/* ------------------------------------------------------------------ rights */

/** The action that edits an entity of `type` in the module's manifest: `EntityTypeDef.edit`, else the `<type>.update` command's action. */
export function editActionOf(k: Kernel, module: string, type: string): { action: string; roles: Partial<Record<Role, string[]>> } | null {
  const m = k.manifestJson(module);
  if (!m) return null;
  const name = type.slice(module.length + 1);
  const action = m.entities[name]?.edit ?? m.commands[`${type}.update`]?.action;
  return action ? { action, roles: m.permissions.roles } : null;
}

/**
 * The parent the caller attaches to (or removes from): it must exist in this tenant, be readable by the caller (else
 * `not_found` — existence is not disclosed), belong to an enabled module, and the caller's role must hold its edit action.
 * A message (ADR 0018 §2) is edited by its author only — so only they attach to it or remove its files.
 */
async function editableParent(ctx: CoreCommandContext, parentId: string): Promise<ParentRow> {
  const { tx, kernel: k, actorId } = ctx;
  await as(tx, CORE_ROLE);
  // Read rule in SQL (`visibleSql`): a parent seen through a root of visibility (ADR 0018 §1) is checked through its root.
  const p = (await tx.query(`select id, type, module, audience, deleted_at, data, ${visibleSql('$2')} as vis from core.entity where id = $1`, [parentId, actorId])).rows[0] as (ParentRow & { vis: boolean }) | undefined;
  const enabled = await k.enabledModules(tx);
  if (!p || p.deleted_at || !p.vis || (p.module === 'core' && p.type !== MESSAGE_TYPE) || !inModules(enabled, p.module, p.data)) {
    throw new KolesError('not_found', 'object not found');
  }
  if (!ctx.role) throw new KolesError('not_a_member', 'not a member of this space');
  if (p.type === MESSAGE_TYPE) {
    if (p.data?.authorId !== actorId) throw new KolesError('forbidden', 'only its author changes a message');
    await as(tx, CORE_ROLE);
    return p;
  }
  const edit = editActionOf(k, p.module, p.type);
  // the role's action or a group's (ADR 0018 §6)
  if (!edit || !(await holdsAction(k, tx, p.module, edit.roles, ctx.role, actorId, edit.action))) throw new KolesError('forbidden', `${ctx.role} may not change this ${p.type}`);
  await as(tx, CORE_ROLE);
  return p;
}

/** Live bytes of the tenant (deleted files are not counted, ADR 0016 §1). */
async function usedBytes(tx: Tx): Promise<number> {
  return Number((await tx.query(`select coalesce(sum(size), 0) as used from core.file where deleted_at is null`)).rows[0].used);
}

/** Serialises quota decisions of one tenant (two uploads must not both fit into the same remaining space). */
async function lockQuota(tx: Tx, tenantId: string) {
  await tx.query(`select pg_advisory_xact_lock(hashtext('core.file.quota'), hashtext($1))`, [tenantId]);
}

/** Bytes of deleted files still kept for a restore. They are outside the quota, but not without end: at most one more quota. */
async function keptBytes(tx: Tx): Promise<number> {
  return Number((await tx.query(`select coalesce(sum(size), 0) as kept from core.file where deleted_at is not null`)).rows[0].kept);
}

/** Uploading and deleting in a circle must not fill the disk: live and deleted files together stay within two quotas. */
async function checkSpace(tx: Tx, limits: FileLimits, size: number) {
  const used = await usedBytes(tx);
  checkQuota(limits, used, size);
  const kept = await keptBytes(tx);
  if (used + kept + size > 2 * limits.quotaBytes) {
    throw new KolesError('quota_exceeded', `deleted files are kept for ${RESTORE_DAYS} days and take ${kept} bytes: no room for ${size} more until they expire`, { usedBytes: used, keptBytes: kept, quotaBytes: limits.quotaBytes, size });
  }
}

function checkQuota(limits: FileLimits, used: number, size: number) {
  if (used + size > limits.quotaBytes) {
    throw new KolesError('quota_exceeded', `not enough space: ${used} of ${limits.quotaBytes} bytes used, the file needs ${size}`, { usedBytes: used, quotaBytes: limits.quotaBytes, size });
  }
}

function tooLarge(limits: FileLimits): never {
  throw new KolesError('file_too_large', `the file is larger than the ${limits.maxBytes}-byte limit`, { maxBytes: limits.maxBytes });
}

/** The kernel passes `KernelCommandContext` to every core handler; file commands need its `entity()`. */
function withEntity(ctx: CoreCommandContext): KernelCommandContext {
  if (!('entity' in ctx)) throw new Error('file commands run on the kernel bus only');
  return ctx as KernelCommandContext;
}

async function loadFile(tx: Tx, id: string, deleted: boolean) {
  return (await tx.query(`select * from core.file where id = $1 and deleted_at is ${deleted ? 'not ' : ''}null`, [id])).rows[0] as FileRow | undefined;
}

/* ------------------------------------------------------------------ commands */

export const storageKeyOf = (tenantId: string, fileId: string) => `t/${tenantId}/${fileId}`;
const TEMP_KEY = /^tmp\/[0-9a-f-]{36}$/;
const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];

/** Commands only their endpoints may run: the input carries facts the server computed (temp key, size, hash; a token's hash). */
export const ENDPOINT_ONLY = new Set(['core.file.create', 'core.token.create', 'core.token.revoke', 'core.apiPolicy.set', 'core.oauth.grant', 'core.oauth.revoke',
  'core.webhook.create', 'core.webhook.update', 'core.webhook.rotate', 'core.webhook.delete', 'core.webhook.ping', 'core.webhook.redeliver',
  'core.hook.create', 'core.hook.rotate', 'core.hook.revoke', 'core.hook.post',
  'core.import.people', 'core.import.messages', 'core.import.file', 'core.import.map']);

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;

/** A transcript is at most this long (ADR 0018 §4 does not fix it; a 100 MiB voice note is hours — this is ~an hour of speech). */
export const TRANSCRIPT_MAX = 20_000;
const MEDIA = /^(audio|video)\//;
/** Audio a person recorded or attached — what an upload gets transcribed for (a video is transcribed only on request). */
export const TRANSCRIBED_ON_UPLOAD = /^audio\//;

/**
 * SQL: the transcripts of a message's recordings (its live `core.file` children), oldest first — what a voice message says
 * (M4). A file is read with its parent's rights, so a query that already reads the message in the caller's rights reads
 * these in the same rights. `m` — the alias of `core.message`.
 */
export const transcriptsSql = (m: string) =>
  `(select string_agg(f.transcript, E'\n\n' order by f.created_at, f.id) from core.file f where f.parent_id = ${m}.id and f.deleted_at is null and f.transcript is not null)`;

/** A message's text as the AI reads it (M4): its body, then what its recordings say. */
export const messageText = (body: string, transcripts: string | null | undefined) => [body.trim(), transcripts?.trim() ?? ''].filter(Boolean).join('\n\n');
/** Sources whose `transcriptBy` is taken as given: the transcriber's run (`ai`) and the undo that brings an earlier one back. */
const MACHINE: ReadonlySet<string> = new Set(['ai', 'undo', 'system']);

export const FILE_COMMANDS: Record<string, CoreCommandDef> = {
  'core.file.create': def({
    description: 'Register an uploaded file on an entity (the upload endpoint runs it after streaming the bytes).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({
      id: z.uuid(),
      parentId: z.uuid(),
      name: z.string().min(1).max(255),
      mime: z.string().min(3).max(255),
      size: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      tempKey: z.string().regex(TEMP_KEY),
      /** A recording's length as the recorder measured it (M4) — for its transcript. */
      durationMs: z.number().int().positive().max(86_400_000).optional(),
    }),
    handler: async (raw, i) => {
      const ctx = withEntity(raw);
      const { tx, kernel: k } = ctx;
      const blobs = k.blobs;
      if (!blobs) throw new KolesError('conflict', 'file storage is not configured');
      const parent = await editableParent(ctx, i.parentId);
      if (i.size > k.fileLimits.maxBytes) tooLarge(k.fileLimits);
      await lockQuota(tx, ctx.tenantId);
      await checkSpace(tx, k.fileLimits, i.size);
      const storageKey = storageKeyOf(ctx.tenantId, i.id);
      const row = (
        await tx.query(
          `insert into core.file (id, tenant_id, parent_id, name, mime, size, sha256, owner_id, storage_key, transcribe_pending, duration_ms) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
          [i.id, ctx.tenantId, parent.id, i.name, i.mime, i.size, i.sha256, ctx.actorId, storageKey, !!k.transcriber && TRANSCRIBED_ON_UPLOAD.test(i.mime), i.durationMs ?? null],
        )
      ).rows[0] as FileRow;
      ctx.entity(snapshot(row, parent));
      // M4 (D40): a recording waits for its transcript — marked in this transaction, queued once it commits (the job
      // `core.file.transcribe`; a queue lost to a restart is the sweep's)
      if (row.transcribe_pending) {
        const job = { tenantId: ctx.tenantId, fileId: row.id };
        ctx.after(() => {
          k.onTranscribe?.(job);
          return Promise.resolve();
        });
      }
      // Last step inside the transaction: if the move fails the registration rolls back; if the commit fails after it, the endpoint deletes both keys.
      await blobs.commit(i.tempKey, storageKey);
      return { id: row.id, name: row.name, size: Number(row.size), sha256: row.sha256 };
    },
  }),

  'core.file.delete': def({
    description: 'Delete an attached file (soft: restorable for 30 days with core.file.restore).',
    scope: 'space',
    roles: ALL,
    effect: 'destructive',
    input: z.object({ id: z.uuid() }),
    handler: async (raw, i) => {
      const ctx = withEntity(raw);
      await as(ctx.tx, CORE_ROLE);
      const f = await loadFile(ctx.tx, i.id, false);
      if (!f) throw new KolesError('not_found', 'file not found');
      const parent = await editableParent(ctx, f.parent_id);
      const row = (await ctx.tx.query(`update core.file set deleted_at = now() where id = $1 returning *`, [i.id])).rows[0] as FileRow;
      ctx.entity(snapshot(row, parent));
      return { id: i.id };
    },
  }),

  'core.file.restore': def({
    description: 'Restore a deleted file within 30 days of its deletion (the quota applies again).',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({ id: z.uuid() }),
    handler: async (raw, i) => {
      const ctx = withEntity(raw);
      const { tx, kernel: k } = ctx;
      await as(tx, CORE_ROLE);
      const f = await loadFile(tx, i.id, true);
      if (!f || Date.now() - new Date(f.deleted_at!).getTime() > RESTORE_DAYS * 86_400_000) throw new KolesError('not_found', 'file not found');
      const parent = await editableParent(ctx, f.parent_id);
      await lockQuota(tx, ctx.tenantId);
      checkQuota(k.fileLimits, await usedBytes(tx), Number(f.size));
      const row = (await tx.query(`update core.file set deleted_at = null where id = $1 returning *`, [i.id])).rows[0] as FileRow;
      ctx.entity(snapshot(row, parent));
      return { id: i.id };
    },
  }),

  // ADR 0018 §4: the transcript of a recording.
  'core.file.setTranscript': def({
    description: 'Set or correct the transcript of an audio file — its author only; a person’s text is marked manual. Searchable; undoable. null clears it.',
    scope: 'space',
    roles: ALL,
    effect: 'write',
    input: z.object({
      id: z.uuid(),
      transcript: z.string().max(TRANSCRIPT_MAX, `a transcript is at most ${TRANSCRIPT_MAX} characters`).nullable().default(null),
      transcriptBy: z.string().min(1).max(40).optional(),
      /** The transcription job's write (M4): only while the file still waits for its transcript — a person's text wins. */
      ifPending: z.boolean().optional(),
    }),
    handler: async (raw, i) => {
      const ctx = withEntity(raw);
      await as(ctx.tx, CORE_ROLE);
      const f = await loadFile(ctx.tx, i.id, false);
      if (!f) throw new KolesError('not_found', 'file not found');
      const parent = await editableParent(ctx, f.parent_id);
      if (f.owner_id !== ctx.actorId) throw new KolesError('forbidden', 'only the author of a recording changes its transcript');
      if (!MEDIA.test(f.mime)) throw new KolesError('bad_input', 'only audio and video files have a transcript');
      const text = i.transcript?.trim() || null;
      const by = text === null ? null : MACHINE.has(ctx.source) ? (i.transcriptBy ?? 'manual') : 'manual';
      await as(ctx.tx, CORE_ROLE);
      // any transcript written — the job's or a person's — ends the wait; the job's only while it still waits
      const row = (
        await ctx.tx.query(
          `update core.file set transcript = $2, transcript_by = $3, transcript_at = case when $2::text is null then null else now() end, transcribe_pending = false
           where id = $1 and (not $4 or transcribe_pending) returning *`,
          [i.id, text, by, !!i.ifPending],
        )
      ).rows[0] as FileRow | undefined;
      if (!row) return { id: i.id, transcriptBy: f.transcript_by ?? null, skipped: true };
      ctx.entity(snapshot(row, parent));
      return { id: i.id, transcriptBy: by };
    },
  }),
};

/** The file of an import (ADR 0027): with its owner and time there. The importer's own command checks who runs it. */
export async function importFile(raw: CoreCommandContext, i: { id: string; parentId: string; ownerId: string | null; name: string; mime: string; size: number; sha256: string; tempKey: string; createdAt: string }) {
  const ctx = withEntity(raw);
  const { tx, kernel: k } = ctx;
  if (!k.blobs) throw new KolesError('conflict', 'file storage is not configured');
  await as(tx, CORE_ROLE);
  const parent = (await tx.query(`select id, type, module, audience, deleted_at, data from core.entity where id = $1`, [i.parentId])).rows[0] as ParentRow | undefined;
  if (!parent || parent.deleted_at) throw new KolesError('not_found', 'object not found');
  if (i.size > k.fileLimits.maxBytes) tooLarge(k.fileLimits);
  await lockQuota(tx, ctx.tenantId);
  await checkSpace(tx, k.fileLimits, i.size);
  const storageKey = storageKeyOf(ctx.tenantId, i.id);
  const row = (
    await tx.query(`insert into core.file (id, tenant_id, parent_id, name, mime, size, sha256, owner_id, storage_key, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`, [
      i.id, ctx.tenantId, parent.id, i.name, i.mime, i.size, i.sha256, i.ownerId ?? SYSTEM_ACTOR_ID, storageKey, i.createdAt,
    ])
  ).rows[0] as FileRow;
  ctx.entity({ ...snapshot(row, parent), ownerId: i.ownerId });
  await k.blobs.commit(i.tempKey, storageKey);
  return { id: row.id };
}

/* ------------------------------------------------------------------ endpoint helpers (http.ts) */

/** A display name that is safe everywhere it goes (headers, file systems of downloaders): no controls, no path separators. */
export function cleanName(name: string | undefined): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const n = (name ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f/\\]+/g, '_').trim().slice(0, 255);
  if (!n || n === '.' || n === '..') throw new KolesError('bad_input', 'the file needs a name');
  return n;
}

/** The type as the client declared it, only if it is a plain `type/subtype`; else octet-stream. Parameters are dropped. */
export function cleanMime(mime: string | undefined): string {
  const m = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(m) ? m : 'application/octet-stream';
}

export interface UploadRequest {
  parent: string | undefined;
  name: string | undefined;
  mime: string | undefined;
  /** Content-Length, when the client sent one: over the limit → refused before a byte is read. */
  length: number | null;
  body: BlobBody | null;
  source: 'ui' | 'api';
  key?: string;
  /** A recording's length as its recorder measured it (M4, the upload's `?durationMs=`). */
  durationMs?: number;
  /** An upload through a token's link (ADR 0023). */
  grant?: Grant;
  meta?: Record<string, unknown>;
}

/** The upload endpoint: pre-check (cheap refusals before streaming), stream to a temp key, then the command. */
export async function uploadFile(k: Kernel, tenantId: string, actorId: string, req: UploadRequest) {
  const blobs = k.blobs;
  if (!blobs) throw new KolesError('conflict', 'file storage is not configured');
  const parentId = z.uuid().safeParse(req.parent);
  if (!parentId.success) throw new KolesError('bad_input', 'parent must be an entity id');
  const name = cleanName(req.name);
  const mime = cleanMime(req.mime);
  const limits = k.fileLimits;
  if (req.length !== null && req.length > limits.maxBytes) tooLarge(limits);
  if (!req.body) throw new KolesError('bad_input', 'the request has no body');

  // Pre-flight with the same checks the command repeats: no 100 MB goes to storage just to learn it was forbidden.
  await k.db.tx(tenantId, actorId, async (tx) => {
    const role = await k.roleOf(tx, actorId);
    const ctx: CoreCommandContext = { tx, kernel: k, tenantId, actorId, source: req.source, role, after: () => {} };
    await editableParent(ctx, parentId.data);
    if (req.length !== null) await checkSpace(tx, limits, req.length);
  }, req.grant?.modules);

  const id = randomUUID();
  const tempKey = `tmp/${randomUUID()}`;
  let put;
  try {
    put = await blobs.put(tempKey, req.body, { contentType: mime, size: req.length ?? undefined, maxBytes: limits.maxBytes });
  } catch (e) {
    await blobs.delete(tempKey).catch(() => {});
    if (e instanceof BlobError && e.code === 'file_too_large') tooLarge(limits);
    throw e;
  }
  try {
    const r = await k.execute({
      tenantId,
      actorId,
      source: req.source,
      command: 'core.file.create',
      input: { id, parentId: parentId.data, name, mime, size: put.size, sha256: put.sha256, tempKey, ...(req.durationMs ? { durationMs: req.durationMs } : {}) },
      key: req.key,
      grant: req.grant,
      meta: req.meta,
    });
    // A retry with the same idempotency key replays the first upload's result; this copy of the bytes is not needed. When the two ran at
    // once it is at the final key already: this one moved it there before it learned of the first. The id is its own, never the first one's.
    if (r.replayed) {
      await blobs.delete(tempKey);
      await blobs.delete(storageKeyOf(tenantId, id));
    }
    return { ...(r.result as { id: string; name: string; size: number; sha256: string }), seq: r.seq, ms: r.ms };
  } catch (e) {
    await blobs.delete(tempKey).catch(() => {});
    await blobs.delete(storageKeyOf(tenantId, id)).catch(() => {});
    throw e;
  }
}

/* ------------------------------------------------------------------ the job `file.purge` */

const PURGE_BATCH = 200;
/** An upload still in `tmp/` after this long was cut off by a crash: a live one is written to all the time. */
const STALE_UPLOAD_MS = 24 * 3_600_000;
const expiredBefore = (now: Date) => new Date(now.getTime() - RESTORE_DAYS * 86_400_000).toISOString();

export async function sweepUploads(k: Kernel, now = new Date()): Promise<void> {
  await k.blobs?.sweepTemp?.(new Date(now.getTime() - STALE_UPLOAD_MS)).catch((e: unknown) => console.error('[job] core.file.purge: tmp', e));
}

export async function spacesWithExpiredFiles(k: Kernel, now = new Date()): Promise<string[]> {
  if (!k.blobs) return [];
  return k.db.systemTx(async (tx) => (await tx.query(`select distinct tenant_id from core.file where deleted_at < $1`, [expiredBefore(now)])).rows.map((r) => r.tenant_id as string));
}

/** Removes the files of one space whose restore window has passed: the bytes first, so a failure leaves the row for the next run. */
export async function purgeFiles(k: Kernel, tenantId: string, now = new Date()): Promise<{ purged: number }> {
  const blobs = k.blobs;
  if (!blobs) return { purged: 0 };
  const inSpace = <T>(fn: (tx: Tx) => Promise<T>) =>
    k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
      await as(tx, CORE_ROLE);
      return fn(tx);
    });
  let purged = 0;
  for (;;) {
    const rows = (await inSpace((tx) => tx.query(`select id, storage_key from core.file where deleted_at < $1 order by deleted_at limit $2`, [expiredBefore(now), PURGE_BATCH]))).rows as Array<{ id: string; storage_key: string }>;
    for (const f of rows) await blobs.delete(f.storage_key);
    if (rows.length) await inSpace((tx) => tx.query(`delete from core.file where id = any($1::uuid[]) and deleted_at is not null`, [rows.map((f) => f.id)]));
    purged += rows.length;
    if (rows.length < PURGE_BATCH) return { purged };
  }
}

/** The tenant a file id belongs to (system role: a link carries only the id). Null = no such file anywhere. */
export async function fileSpace(k: Kernel, id: string): Promise<{ tenantId: string; slug: string } | null> {
  if (!z.uuid().safeParse(id).success) return null;
  return k.db.systemTx(async (tx) => {
    const r = (await tx.query(`select f.tenant_id, t.slug from core.file f join core.tenant t on t.id = f.tenant_id where f.id = $1`, [id])).rows[0];
    return r ? { tenantId: r.tenant_id as string, slug: r.slug as string } : null;
  });
}

export interface OpenFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  storageKey: string;
}

/**
 * A live file the actor may read: the file and its parent pass the graph's read rule (`visibleSql`, as bootstrap and
 * search), the parent is not deleted and its module is enabled. Anything else → `not_found`, never `forbidden`.
 */
export async function readableFile(k: Kernel, tenantId: string, actorId: string, id: string, modules?: readonly string[]): Promise<OpenFile> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('not_found', 'file not found');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const r = (
      await tx.query(
        `select f.id, f.name, f.mime, f.size, f.sha256, f.storage_key
         from core.file f
         join core.entity e on e.id = f.id and e.deleted_at is null and ${visibleSql('$2', 'e.audience')}
         join core.entity p on p.id = f.parent_id and p.deleted_at is null and ${visibleSql('$2', 'p.audience')} and ${modulesSql('$3', 'p.')}
         where f.id = $1 and f.deleted_at is null`,
        [id, actorId, enabled],
      )
    ).rows[0] as Pick<FileRow, 'id' | 'name' | 'mime' | 'size' | 'sha256' | 'storage_key'> | undefined;
    if (!r) throw new KolesError('not_found', 'file not found');
    return { id: r.id, name: r.name, mime: r.mime, size: Number(r.size), sha256: r.sha256, storageKey: r.storage_key };
  }, modules);
}

/** What the space has used and may use — the client checks a file against it before sending a byte. */
export async function fileUsage(k: Kernel, tenantId: string, actorId: string) {
  const used = await k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    return usedBytes(tx);
  });
  return { usedBytes: used, quotaBytes: k.fileLimits.quotaBytes, maxBytes: k.fileLimits.maxBytes };
}

/** Shown in the browser rather than downloaded: raster images and PDF. Never HTML, SVG or anything scriptable. */
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'application/pdf']);

const asciiName = (name: string) => name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');

/**
 * Response headers of a download. `nosniff` everywhere; inline only for the INLINE types and only when not asked to
 * download; everything else is an attachment, and a sandbox CSP keeps even a mislabelled file from running script.
 */
export function downloadHeaders(f: Pick<OpenFile, 'name' | 'mime' | 'sha256'>, download: boolean): Record<string, string> {
  const inline = !download && INLINE.has(f.mime);
  const disposition = `${inline ? 'inline' : 'attachment'}; filename="${asciiName(f.name)}"; filename*=UTF-8''${encodeURIComponent(f.name)}`;
  return {
    'content-type': f.mime,
    'content-disposition': disposition,
    'x-content-type-options': 'nosniff',
    // PDF viewers refuse to render under `sandbox`; a PDF is inline only through the browser's own viewer.
    'content-security-policy': f.mime === 'application/pdf' ? "default-src 'none'; object-src 'self'" : "default-src 'none'; sandbox",
    'cache-control': 'private, no-cache',
    etag: `"${f.sha256}"`,
    'accept-ranges': 'bytes',
  };
}

/** `Range: bytes=a-b | a- | -n` (one range) → inclusive bounds; null = whole file; 'invalid' = 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null; // several ranges or another unit: serve the whole file
  let start: number;
  let end: number;
  if (!m[1]) {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}
