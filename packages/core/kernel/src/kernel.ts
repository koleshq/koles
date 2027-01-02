/**
 * The kernel: module registry + command bus + query bus + outbox + sync journal.
 *
 * One write path (ADR 0003): validate → permissions (declared, checked here) → one transaction in which
 * the module writes its own schema under its own role and the core writes the graph (core.entity),
 * the sync journal (realtime), the outbox (events), audit and idempotency under the core role.
 *
 * Where a module lives is invisible to its callers (ADR 0007): a command of a remote module is forwarded
 * over HTTP to the process hosting it, and the full checks run there.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { as, CORE_ROLE, Db, ident, moduleRole, type Tx } from './db.ts';
import { actionsOf, searchTextOf, syncedData, type CommandContext, type DomainEvent, type EntityChange, type EntityRow, type MemberInfo, type ModuleManifest, type NotifyInput, type RelationTypeDef, type Role, type Source } from './manifest.ts';
import { exportManifest, type ManifestJson } from './export.ts';
import { scopeOf, type Grant } from './grant.ts';
import { DevMailer, type Mailer } from './mailer.ts';
import { CORE_COMMANDS, type CoreCommandContext, type CoreCommandDef } from './spaces.ts';
import { CORE_ENTITIES, FILE_COMMANDS, FILE_TYPE, fileLimits, purgeFiles, refreshAttachments, spacesWithExpiredFiles, sweepUploads, type FileLimits } from './files.ts';
import { TOKEN_COMMANDS } from './tokens.ts';
import { License, LICENSE_COMMANDS, type LicenseOptions } from './license-store.ts';
import { UNUSED_DAYS } from './oauth/clients.ts';
import { OAUTH_COMMANDS, purgeOAuth } from './oauth/grants.ts';
import { purgeCalls } from './mcp/audit.ts';
import { WEBHOOK_COMMANDS, type SendJob, type Webhooks } from './webhooks/outgoing.ts';
import { INCOMING_COMMANDS } from './webhooks/incoming.ts';
import { IMPORT_COMMANDS } from './import/commands.ts';
import { checkJobs } from './jobs.ts';
import { CORE_RELATIONS, GRAPH_COMMANDS, link, unlink, type GraphWriter } from './graph.ts';
import { DISCUSSION_COMMANDS, discussionApi, purgeDeletedMessages, spacesToPurge } from './discussion.ts';
import { collabApi, settleSweep, spacesToSettle } from './collab.ts';
import { pickTranscriber, spacesToTranscribe, transcribeSweep, type Transcriber, type TranscribeJob } from './ai/transcribe.ts';
import type { Push, PushJob } from './push/push.ts';
import { derivedSql, INBOX_COMMANDS, inboxFollowing, notify, openItems, resolveItems, spacesToWake, wakeInbox } from './inbox.ts';
import { AUDIENCE_MEMBERS, SYSTEM_ACTOR_ID } from './system.ts';
import {
  checkClassAudience,
  checkEventPayload,
  checkFieldWrite,
  checkFields,
  eventPayloadIn,
  fieldClassesIn,
  FIELD_COMMANDS,
  fieldLens,
  groupsOf,
  holdsAction,
  reclass,
  redactQueryResult,
  searchTextIn,
  spacesToReclass,
  syncData,
  type FieldClasses,
  type FieldLens,
} from './fields.ts';
import type { BlobStore } from './blob/index.ts';
import { changedFields, conflictingFields, fieldVersionsAfter, TxVersions, type Before, type Expectation, type FieldVersions } from './versions.ts';
import { INVITE_RATE, RateLimit, type InviteRate } from './rate-limit.ts';

const digest = (v: string) => createHash('sha256').update(v).digest();

export type KolesErrorCode =
  | 'bad_input'
  | 'unauthenticated'
  | 'reauth_required'
  | 'forbidden'
  | 'not_a_member'
  | 'not_found'
  | 'module_disabled'
  | 'license_required'
  | 'unknown_command'
  | 'conflict'
  | 'version_conflict'
  | 'last_owner'
  | 'invite_email_mismatch'
  | 'invite_invalid'
  | 'file_too_large'
  | 'quota_exceeded'
  | 'ai_disabled'
  | 'rate_limited'
  | 'body_too_large'
  | 'length_required'
  | 'mail_failed'
  | 'unavailable';

export class KolesError extends Error {
  readonly code: KolesErrorCode;
  readonly details?: unknown;
  constructor(code: KolesErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** What a `version_conflict` tells (docs/concurrent-edits.md): enough to show both texts, or to try again. */
export interface VersionConflict {
  id: string;
  type: string;
  expectedVersion: number;
  currentVersion: number;
  /** The fields that were changed since `expectedVersion` and stand in the way. Empty: not known which. */
  fields: string[];
  /** Their values now, as the caller may read them. */
  current: Record<string, unknown>;
}

/** A field that is not there — or is closed, which must sound the same. It repeats the caller's own word and nothing else. */
export class UnknownField extends KolesError {
  constructor(message: string) {
    super('bad_input', message);
  }
}

export interface ExecuteRequest {
  tenantId: string;
  actorId: string;
  source: Source;
  command: string;
  input: unknown;
  /** Idempotency key; a retry with the same key returns the stored result without re-running. */
  key?: string;
  /** The call comes through a token: what it may do and which modules it reaches (ADR 0023). */
  grant?: Grant;
  /** Attribution written to the audit. */
  meta?: Record<string, unknown>;
  /**
   * The version of the object the change was made from: refused with `version_conflict` when a field it changes was changed
   * since (docs/concurrent-edits.md). Without it the last write wins.
   */
  expectedVersion?: number;
}

export interface ExecuteResult {
  result: unknown;
  /** The version of the object the command changed, for the next `expectedVersion`; absent when it changed none and in a replay. */
  version?: number;
  /** Sync journal position after this command (null if it changed no entity). The client drops its optimistic layer at this cursor. */
  seq: number | null;
  replayed?: boolean;
  ms: number;
}

/** One tick of a job (`Kernel.runJob`): what ran in which space, and where it failed — a failure never stops the others. */
export interface JobRun {
  job: string;
  tick: string;
  ran: Array<{ tenantId: string; result: unknown; replayed: boolean }>;
  failed: Array<{ tenantId: string; error: { code: string; message: string } }>;
}

/** One command of a batch. */
export interface BatchStep {
  command: string;
  input: unknown;
  /** As in `ExecuteRequest`. What earlier steps of the same batch changed is not a conflict. */
  expectedVersion?: number;
}

export interface BatchRequest {
  tenantId: string;
  actorId: string;
  source: Source;
  steps: BatchStep[];
  /** The command transaction id (an AI plan passes its runId); a second apply of the same id is refused. */
  txId?: string;
  /**
   * A client retry (`POST /v1/batch` with the client's txId, ADR 0017 §4): the same txId from the same actor returns the
   * stored result (`replayed: true`) instead of running the steps again. Off for an AI plan: its second apply is a 409.
   */
  replay?: boolean;
  /** Attribution written to the audit of every step, e.g. `{runId, provider, model}` for an AI plan. */
  meta?: Record<string, unknown>;
  /** As in `ExecuteRequest`: every step is checked against it. */
  grant?: Grant;
  /** What the caller asked for under this `txId`: a retry with another one is a `conflict`, not the stored result. */
  fingerprint?: string;
  /** Run every step, report `changes`, keep nothing: no letter, no event, no undo entry. */
  dry?: boolean;
}

export interface BatchResult {
  txId: string;
  /** Each step's result, in order. */
  results: unknown[];
  /** The versions of the objects the steps changed, by id: for the next `expectedVersion`. */
  versions?: Record<string, number>;
  seq: number | null;
  ms: number;
  /** The batch had already been applied (a retry of the same txId): nothing ran, this is the stored result. */
  replayed?: boolean;
  /** Of a `dry` batch: what it would have changed. */
  changes?: TxChange[];
}

/** Carries the outcome of a dry batch out of the transaction it rolls back. */
class DryRun extends Error {
  readonly outcome: Pick<BatchResult, 'results' | 'changes'>;
  constructor(outcome: Pick<BatchResult, 'results' | 'changes'>) {
    super('dry run');
    this.outcome = outcome;
  }
}

/** What a command transaction changed about one entity (core.command_tx.changes). */
export interface TxChange {
  id: string;
  type: string;
  module: string;
  /** The title after the batch — what the person who ran it saw. */
  title: string;
  /** The entity version after the batch's last change of it: a different version at undo time means someone changed it since. */
  version: number;
  /** The snapshot before the batch; null = the batch created the entity. */
  prev: { title: string; state: string; audience: string[] | null; data: Record<string, unknown>; deleted: boolean; version: number } | null;
  /**
   * A relation (ADR 0018 §1) rather than an entity: `id` is the relation's; undo unlinks what the batch linked and links back
   * what it unlinked. `inverse` — a change of the space that is not an entity (a group's member, a field's class, ADR 0018
   * §5–6): undo runs `inverse` through the bus; a refusal (someone changed it since) is reported as a conflict.
   */
  kind?: 'relation' | 'inverse';
  relation?: { type: string; fromId: string; toId: string; meta: Record<string, unknown> | null };
  inverse?: { command: string; input: Record<string, unknown> };
  /** Of a dry batch: the entity ends up deleted. */
  deleted?: boolean;
}

export interface UndoEntry {
  id: string;
  type: string;
  title: string;
}

export interface UndoResult {
  txId: string;
  /** The command transaction of the undo itself. */
  undoTxId: string;
  undone: UndoEntry[];
  /** Entities left as they are, with why: changed by someone after the batch, or no inverse command. */
  conflicts: Array<UndoEntry & { reason: string }>;
  seq: number | null;
  ms: number;
}

/** A batch is a unit of undo, not a bulk import: past this, split it. An AI plan is capped lower (ADR 0016 §4: 20). */
export const MAX_BATCH_STEPS = 100;
/** How long a command transaction can be undone by default (ADR 0016 §4: at least 30 minutes). */
export const UNDO_WINDOW_MS = 30 * 60_000;

type Target =
  | { kind: 'core'; def: CoreCommandDef }
  | { kind: 'local'; module: string; manifest: ModuleManifest; def: ModuleManifest['commands'][string] }
  | { kind: 'remote'; module: string; remote: RemoteModule };

/** What `Kernel.allow` established about the actor before a command's input is looked at. */
interface Allowed {
  role: Role | null;
  /** A module's command: the space's field classes and the actor's groups. */
  lens: FieldLens | null;
  can: (action: string) => boolean;
}

/** Who runs a paid module's commands without asking for the license. A person's request is `ui`, `api` or `ai`. */
const FREE_SOURCES: ReadonlySet<Source> = new Set(['system', 'event', 'undo']);
/** What the server runs on its own account: a guard is for everything else. */
const OWN_SOURCES: ReadonlySet<Source> = new Set(['system', 'event', 'undo', 'import']);

/** Every id in an input, however deep. */
function idsIn(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === 'string') {
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)) out.add(v.toLowerCase());
  } else if (v && typeof v === 'object') for (const x of Object.values(v)) idsIn(x, out);
  return out;
}

interface RunAcc {
  versions: TxVersions;
  events: Array<{ name: string; payload: unknown }>;
  after: Array<() => Promise<void>>;
  /**
   * The system actor on an internal entry point (a job tick, a subscriber of an event it caused): role, action and
   * object-visibility checks are skipped; RLS, the module switch and input validation are not (ADR 0017 §1).
   */
  system?: boolean;
  /** Present in a command transaction: collects what the steps change, for undo. */
  journal?: TxChange[];
  txId?: string;
  meta?: unknown;
  /** Entities a derived write of this transaction touched, with their version before it (an undo's own counters are not a conflict). */
  touched?: Map<string, number>;
  /** An undo: each entity's data before the undone batch — a field set back to it passes the write check (D61). */
  restores?: Map<string, Record<string, unknown>>;
}

const beforeOf = (row: { version: number; field_versions: FieldVersions } | undefined): Before => ({ version: row?.version ?? 0, fields: row?.field_versions ?? {} });

const idOf = (v: unknown) => (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string' ? (v as { id: string }).id : undefined);

/** The object a command is about: `id` of its input, else its declared target; with the result — the one it made, too. */
function targetIds(target: Exclude<Target, { kind: 'remote' }>, input: unknown, result?: unknown): string[] {
  const declared = target.kind === 'local' ? target.def.target?.(input) : undefined;
  return [idOf(input), declared, idOf(result)].filter((x): x is string => !!x);
}

function stepError(e: unknown, i: number, command: string): KolesError {
  if (e instanceof KolesError) return new KolesError(e.code, `step ${i + 1} (${command}): ${e.message}`, { step: i, details: e.details });
  const db = pgCode(e) !== undefined;
  if (db) console.error(`[batch] step ${i + 1} (${command})`, e);
  // the database's own words name tables, and what is in other spaces
  const err = new KolesError('conflict', `step ${i + 1} (${command}) failed${db ? '' : `: ${(e as Error).message}`}`, { step: i });
  err.cause = e;
  return err;
}

const DEADLOCK = '40P01';
const RETRIES = 3;

/** The error Postgres gave, however deep: the query builder and the batch step each wrap it once. */
function pgError(e: unknown): (Error & { code: string; constraint?: string }) | undefined {
  for (let x = e, n = 0; x instanceof Error && n < 10; x = x.cause, n++) if (!(x instanceof KolesError) && typeof (x as { code?: unknown }).code === 'string') return x as Error & { code: string };
  return undefined;
}
const pgCode = (e: unknown) => pgError(e)?.code;

/**
 * An id (or another unique value) somebody has already. Of another space's the database says it by the row-level security of the row
 * it may not show (42501, and only an upsert that met such a row names the USING expression: a row written for a wrong space is our
 * own mistake and stays an error), of one's own by the key (23505). Both are told in the same words, without the database's: those
 * are for the log.
 */
function takenAlready(e: unknown): KolesError | null {
  const db = pgError(e);
  if (!db || !(db.code === '23505' || (db.code === '42501' && /row-level security policy \(USING expression\)/.test(db.message)))) return null;
  // a step of a batch is in the log already
  if (!(e instanceof KolesError)) console.error('[kernel] taken already:', e);
  // the keys are named by Postgres itself: <table>_pkey
  const id = db.code === '42501' || !db.constraint || db.constraint.endsWith('_pkey');
  const err = new KolesError('conflict', id ? 'this id is taken already: try again with a new one' : 'there is one like this already', e instanceof KolesError ? e.details : undefined);
  err.cause = e;
  return err;
}

/** The same request came twice and the first one has just ended: run again, this one finds its result and answers with that. */
const sameKey = (e: unknown) => pgError(e)?.constraint === 'command_log_pkey';

/**
 * Two commands may wait for each other: a bulk edit holds the space's sync counter and wants a task that someone's single
 * edit holds, and that one waits for the counter. Postgres rolls one of them back whole; nobody has to hear of it — it runs
 * again, a moment later so that the other one is through. `attempt` keeps nothing of a failed run. `also` — another
 * failure worth a new run.
 */
async function pastDeadlocks<T>(attempt: () => Promise<T>, also: (e: unknown) => boolean = () => false): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (e) {
      const deadlock = pgCode(e) === DEADLOCK;
      if (!deadlock && !also(e)) throw takenAlready(e) ?? e;
      if (i === RETRIES) throw deadlock ? new KolesError('conflict', 'these objects are being changed by others right now: try again') : e;
      await new Promise((r) => setTimeout(r, Math.random() * 50 * 2 ** i));
    }
  }
}

export interface RemoteModule {
  url: string;
  manifest: ManifestJson;
}

type Descriptor = { name: string; local: ModuleManifest; remote?: undefined; json: ManifestJson } | { name: string; local?: undefined; remote: RemoteModule; json: ManifestJson };

export interface KernelOptions {
  db: Db;
  modules: ModuleManifest[];
  remotes?: RemoteModule[];
  /** Shared by the processes of one installation; absent — this one has no `/internal/*` endpoints. */
  internalSecret?: string | null;
  /** Called after a commit that wrote outbox events (wakes the in-process dispatcher). */
  onOutbox?: () => void;
  /** Letters (sign-in codes, invites). Default: the dev mailbox (console + memory). */
  mailer?: Mailer;
  /** Where the web app is served — links in letters point here. */
  publicUrl?: string;
  /** Where file bytes live (ADR 0016 §1). Without it the file endpoints answer 409 `conflict`. */
  blobs?: BlobStore;
  /** Per-file limit and per-tenant quota; default 100 MiB / 1 GiB (ADR 0016 §1). */
  files?: Partial<FileLimits>;
  /** How long a command transaction (an applied AI plan) can be undone; default 30 minutes (ADR 0016 §4). */
  undoWindowMs?: number;
  /** Invites per hour; default `INVITE_RATE`. */
  inviteRate?: InviteRate;
  /** Transcription of uploaded recordings (ADR 0018 §4, M4); default `pickTranscriber()` — none unless the environment asks for one; null — none. */
  transcriber?: Transcriber | null;
  /** The license key of Self-Hosted Pro (ADR 0025). Without one, and in Community, nothing asks for it. */
  license?: LicenseOptions;
  /** KOLES_ADMIN_EMAIL: the administrator of the server, who enters the license key. */
  adminEmail?: string | null;
  /** `pro` — a build with paid modules: the app then shows the license. Default `community`. */
  edition?: Edition;
  /** Paid features of this build that are not modules (sign-in through a company's provider). */
  features?: readonly string[];
  /** A public demo (ADR 0029): looks at every command a person runs, before anything of it happens, and throws to refuse. */
  guard?: CommandGuard;
  /** And at the ids it names. */
  ids?: IdGuard;
  /** And at everything the commands of a space write into its journal: one short command may copy a thousand objects. */
  meter?: WriteMeter;
}

/** An undo comes as the command `core.undo`; what it runs to take things back does not come again. */
export type CommandGuard = (req: Pick<ExecuteRequest, 'tenantId' | 'actorId' | 'source' | 'command' | 'input'>) => void;

/** Asked in the command's transaction, right after the guard; throws to refuse an id in its input. The id of a batch comes before its steps: `{ txId }`. */
export type IdGuard = (req: Pick<ExecuteRequest, 'tenantId' | 'input'>, tx: Tx) => Promise<void>;

/** `own` — the server does it on its own account. For the others a throw takes the whole command back. */
export type WriteMeter = (write: { tenantId: string; own: boolean; rows: number; bytes: number }) => void;

export type Edition = 'community' | 'pro';

/** What a core command handler gets from the kernel: the core context plus graph registration (core.file). */
export interface KernelCommandContext extends CoreCommandContext {
  /** Register/refresh a core-owned entity (`core.<type>`) in core.entity + the sync journal, same transaction. */
  entity(change: EntityChange): void;
  /** Relation writes of this command (graph.ts `link` / `unlink`): its transaction, undo journal and events. */
  graph: GraphWriter;
}

// Built on first use: spaces.ts and files.ts import this module, so their tables may not exist yet while it evaluates.
let coreCommands: Record<string, CoreCommandDef> | undefined;
const allCoreCommands = () => (coreCommands ??= { ...CORE_COMMANDS, ...FILE_COMMANDS, ...GRAPH_COMMANDS, ...DISCUSSION_COMMANDS, ...INBOX_COMMANDS, ...FIELD_COMMANDS, ...TOKEN_COMMANDS, ...OAUTH_COMMANDS, ...WEBHOOK_COMMANDS, ...INCOMING_COMMANDS, ...IMPORT_COMMANDS, ...LICENSE_COMMANDS });

/**
 * Internal jobs of the core (ADR 0017 §1 mechanism, ADR 0018 §2–3): run in every space that needs them as the system actor,
 * not through the bus. `message-purge` erases what the undo window kept of deleted messages; `inbox.wake` (`core.inbox.wake`)
 * brings `later` inbox items back when their time comes and archives handled ones after 30 days; `field.reclass` re-journals
 * the entities of a type whose field class an admin changed (ADR 0018 §5).
 */
export const CORE_JOBS: Record<string, { schedule: string }> = {
  'message-purge': { schedule: '*/5 * * * *' },
  'inbox.wake': { schedule: '* * * * *' },
  // M4 (D40): recordings whose queued transcription was lost (a restart between the commit and the queue) — the sweep
  'file.transcribe': { schedule: '* * * * *' },
  // K6 (ADR 0018 §5): an admin changed a field's class — the stream and the search index follow; also kicked at once
  'field.reclass': { schedule: '* * * * *' },
  // files past their restore window: the bytes and the row go for good, with uploads a crash left unfinished
  'file.purge': { schedule: '37 * * * *' },
  // ADR 0023: the journal of calls made with tokens keeps 30 days; ADR 0024: what is over of OAuth goes with it
  'api.purge': { schedule: '17 3 * * *' },
  // ADR 0027: deliveries of webhooks a restart left without a queue, and the end of their log
  'webhook.sweep': { schedule: '* * * * *' },
  // ADR 0030: collaborative texts whose process stopped before their last edits reached the object's fields
  'collab.settle': { schedule: '* * * * *' },
};

export class Kernel {
  readonly db: Db;
  private readonly modules = new Map<string, Descriptor>();
  private readonly commandOwner = new Map<string, string>();
  private readonly queryOwner = new Map<string, string>();
  private readonly secret: string | null;
  private readonly invitesOf: { person: RateLimit; space: RateLimit };
  onOutbox?: () => void;
  readonly mailer: Mailer;
  readonly publicUrl: string;
  readonly blobs: BlobStore | null;
  readonly fileLimits: FileLimits;
  /** Undo window of command transactions (mutable for tests). */
  undoWindowMs: number;
  /** Who transcribes uploaded recordings (the job `core.file.transcribe`, ADR 0018 §4; mutable for tests). */
  transcriber: Transcriber | null;
  /**
   * Put a recording's transcription into the queue (`core.file.transcribe`) — set by the process's `EventBus`; called after
   * the upload commits. Without it (a process with no queue) the sweep takes the file.
   */
  onTranscribe?: (job: TranscribeJob) => void;
  /** Pushes to people's browsers (ADR 0026); null — off. */
  push: Push | null = null;
  /** Put pushes about new inbox items into the queue — set by the process's `EventBus`. */
  onPush?: (job: PushJob) => void;
  /** Webhooks, outgoing and incoming (ADR 0027); null — off. */
  webhooks: Webhooks | null = null;
  /** Put a delivery into the queue — set by the process's `EventBus`; without it the sweep takes it. */
  onWebhook?: (job: SendJob) => void;
  /** The license of this server (ADR 0025); asked only for paid modules. */
  readonly license: License;
  readonly adminEmail: string | null;
  private readonly guard?: CommandGuard;
  private readonly ids?: IdGuard;
  private readonly meter?: WriteMeter;
  readonly edition: Edition;
  /** Paid features this build has: those of its modules and `KernelOptions.features`. */
  readonly builtFeatures: ReadonlySet<string>;
  /** Inbox notifications of this process (ADR 0018 §3): items created, repeats folded into one, recipients skipped (not seeing the subject). */
  readonly inboxMetrics = { created: 0, repeated: 0, skipped: 0, resolved: 0 };

  constructor(opts: KernelOptions) {
    this.db = opts.db;
    this.secret = opts.internalSecret || null;
    if (opts.remotes?.length && !this.secret) throw new Error('modules in another process need an internal secret (KOLES_INTERNAL_SECRET)');
    this.onOutbox = opts.onOutbox;
    this.mailer = opts.mailer ?? new DevMailer();
    this.publicUrl = (opts.publicUrl ?? 'http://localhost:5210').replace(/\/$/, '');
    this.blobs = opts.blobs ?? null;
    this.fileLimits = fileLimits(opts.files);
    const rate = opts.inviteRate ?? INVITE_RATE;
    this.invitesOf = { person: new RateLimit(rate.perPerson, 3_600_000), space: new RateLimit(rate.perSpace, 3_600_000) };
    this.undoWindowMs = opts.undoWindowMs ?? UNDO_WINDOW_MS;
    this.transcriber = opts.transcriber === undefined ? pickTranscriber() : opts.transcriber;
    for (const m of opts.modules) {
      checkJobs(m); // a bad job declaration stops the server here, naming the module and the job
      const json = exportManifest(m);
      checkFields(json); // so does a searchable field that is not public, or a group granting a foreign action (ADR 0018 §5–6)
      this.add({ name: m.name, local: m, json });
    }
    for (const r of opts.remotes ?? []) {
      checkFields(r.manifest);
      this.add({ name: r.manifest.name, remote: r, json: r.manifest });
    }
    this.license = new License(opts.db, opts.license);
    this.adminEmail = opts.adminEmail?.trim().toLowerCase() || null;
    this.guard = opts.guard;
    this.ids = opts.ids;
    this.meter = opts.meter;
    this.edition = opts.edition ?? 'community';
    this.builtFeatures = new Set([...(opts.features ?? []), ...this.manifests().flatMap((m) => (m.license ? [m.license.feature] : []))]);
  }

  /* ---------------------------------------------------------------- graph (ADR 0018 §1) */

  private relationTypes?: Map<string, { module: string; def: RelationTypeDef }>;
  private lazy?: string[];

  /** A relation type by its full name (`<module>.<name>`, or the core's `core.related`) and the module that declares it. */
  relationType(name: string): { module: string; def: RelationTypeDef } | undefined {
    if (!this.relationTypes) {
      const all = new Map<string, { module: string; def: RelationTypeDef }>();
      for (const [n, d] of Object.entries(CORE_RELATIONS)) all.set(`core.${n}`, { module: 'core', def: d });
      for (const m of this.modules.values()) for (const [n, d] of Object.entries(m.json.relations ?? {})) all.set(`${m.name}.${n}`, { module: m.name, def: d });
      this.relationTypes = all;
    }
    return this.relationTypes.get(name);
  }

  /** Entity types declared `sync: 'lazy'` (ADR 0018 §1): never in the bootstrap, read in pages. */
  lazyTypes(): string[] {
    this.lazy ??= [
      ...Object.entries(CORE_ENTITIES).flatMap(([t, d]) => (d.sync === 'lazy' ? [`core.${t}`] : [])),
      ...[...this.modules.values()].flatMap((m) => Object.entries(m.json.entities).flatMap(([t, d]) => (d.sync === 'lazy' ? [`${m.name}.${t}`] : []))),
    ];
    return this.lazy;
  }

  /** Counts one letter with an invite; 0 when it may go, otherwise the seconds until the next one may. */
  takeInvite(accountId: string, tenantId: string): number {
    return this.invitesOf.person.take(accountId) || this.invitesOf.space.take(tenantId);
  }

  private add(d: Descriptor) {
    if (this.modules.has(d.name)) throw new Error(`module ${d.name} registered twice`);
    this.modules.set(d.name, d);
    for (const c of Object.keys(d.json.commands)) this.commandOwner.set(c, d.name);
    for (const q of Object.keys(d.json.queries)) this.queryOwner.set(q, d.name);
  }

  /* ---------------------------------------------------------------- registry */

  get moduleNames() {
    return [...this.modules.keys()];
  }
  get localModules() {
    return [...this.modules.values()].flatMap((d) => (d.local ? [d.local] : []));
  }
  /** Some module or the core has a command or a query of this name. */
  knows(name: string): boolean {
    return this.commandOwner.has(name) || this.queryOwner.has(name) || !!this.coreCommand(name);
  }
  manifests(): ManifestJson[] {
    return [...this.modules.values()].map((d) => d.json);
  }
  manifestJson(name: string) {
    return this.modules.get(name)?.json;
  }
  /** Modules subscribed to an event, with where they live. */
  subscribersOf(event: string) {
    return [...this.modules.values()].filter((d) => d.json.subscribes.includes(event)).map((d) => d.name);
  }

  /** The modules switched on in this space — of those the transaction may see (`Db.tx`'s `modules`: a token's reach, ADR 0023). */
  async enabledModules(tx: Tx): Promise<Set<string>> {
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select module from core.tenant_module
         where enabled and (current_setting('app.modules', true) = '*' or module = any(string_to_array(current_setting('app.modules', true), ',')))`,
      )
    ).rows;
    return new Set(rows.map((r) => r.module as string).filter((m) => this.modules.has(m)));
  }

  /** Whether a new space of this kind gets the module switched on (`ModuleManifest.spaces`, D37). */
  switchesOnIn(module: string, kind: 'personal' | 'team'): boolean {
    const spaces = this.modules.get(module)?.json.spaces;
    return !spaces || spaces.includes(kind);
  }

  /* ---------------------------------------------------------------- license (ADR 0025) */

  /** Before a transaction that decides about paid modules: the license as it is now. Costs nothing when none is among them. */
  async licenseFor(modules: Iterable<string>): Promise<void> {
    for (const m of modules) if (this.modules.get(m)?.json.license) return this.license.fresh();
  }

  /** Whether the license lets this module write and be switched on for the first time; a module that is not paid for — always. */
  licensed(module: string): boolean {
    const feature = this.modules.get(module)?.json.license?.feature;
    return feature === undefined || this.license.canWrite(feature);
  }

  /** Whether the license lets a person run this command. Reading, erasing and exporting never depend on it. */
  writable(module: string, command: string): boolean {
    return this.licensed(module) || this.modules.get(module)?.json.commands[command]?.unlicensed === true;
  }

  /** Tenant-level enable: a flag + the module's onEnable seed through its own commands. No DDL (ADR 0004). */
  async setEnabled(tenantId: string, actorId: string, module: string, enabled: boolean) {
    if (!this.modules.has(module)) throw new KolesError('not_found', `module ${module} is not installed`);
    if (enabled) await this.licenseFor([module]);
    const firstTime = await this.db.tx(tenantId, actorId, async (tx) => {
      await as(tx, CORE_ROLE);
      const prev = (await tx.query(`select enabled from core.tenant_module where module = $1`, [module])).rows[0];
      // Off is free in any state, and so is back on: the space may have data there, and reading, exporting and erasing it
      // never depend on the license (ADR 0025 §3); the bus keeps the module read-only. Only the first time asks for one, and
      // switching off what was never on leaves no trace that would pass for it.
      if (!prev && !this.licensed(module)) {
        if (!enabled) return false;
        throw new KolesError('license_required', `${this.modules.get(module)!.json.title} needs a license: ask your server admin.`);
      }
      await tx.query(
        `insert into core.tenant_module (tenant_id, module, enabled) values ($1, $2, $3)
         on conflict (tenant_id, module) do update set enabled = excluded.enabled, changed_at = now()`,
        [tenantId, module, enabled],
      );
      await tx.query(`select pg_notify('koles_tenant', $1)`, [tenantId]);
      return enabled && !prev;
    });
    if (firstTime) await this.seedModule(tenantId, actorId, module);
  }

  /** A module's onEnable seed through its own commands, idempotent by command key. */
  private async seedModule(tenantId: string, actorId: string, module: string) {
    const local = this.modules.get(module)?.local;
    if (!local?.onEnable) return;
    await local.onEnable((command, input) =>
      this.execute({ tenantId, actorId, source: 'system', command, input, key: `enable:${module}:${command}:${JSON.stringify(input)}` }).then((r) => r.result),
    );
  }

  /**
   * Dev only (`POST /v1/dev/reset-space`, KOLES_DEV=1): the space's data starts a new life, as after the
   * database was recreated. Every entity, module row, file row, journal and log of the tenant goes, the journal counter
   * restarts from 0, `core.tenant.data_epoch` changes, and the enabled modules seed again through onEnable. Accounts,
   * membership, invites and module switches stay; command transactions stay too (the core role cannot delete them — an
   * undo of one reports its objects as conflicts). Connected clients get `resync`; a client with a cache of the old life
   * sees the new epoch and bootstraps from scratch.
   */
  async resetSpaceData(tenantId: string, actorId: string): Promise<{ modules: string[] }> {
    const modules = await this.db.tx(tenantId, actorId, async (tx) => {
      const enabled = [...(await this.enabledModules(tx))];
      for (const m of this.localModules) {
        const schema = moduleRole(m.name);
        await as(tx, schema);
        const tables = (await tx.query(`select tablename from pg_tables where schemaname = $1`, [schema])).rows.map((r) => ident(r.tablename as string));
        // Foreign keys between a module's tables: delete in passes; a table still referenced waits for the next pass.
        let left = tables;
        for (let pass = 0; left.length && pass <= tables.length; pass++) {
          const next: string[] = [];
          for (const t of left) {
            await tx.query('savepoint reset_table');
            try {
              await tx.query(`delete from ${schema}.${t}`);
              await tx.query('release savepoint reset_table');
            } catch {
              await tx.query('rollback to savepoint reset_table');
              next.push(t);
            }
          }
          left = next;
        }
        if (left.length) throw new KolesError('conflict', `could not clear ${schema}: ${left.join(', ')}`);
      }
      await as(tx, CORE_ROLE);
      // Order matters (no retry pass here, unlike the module loop above): message_reaction/message_revision and
      // discussion.subject_id reference entity.id, message.discussion_id references discussion.id — so reactions and
      // revisions go first, then messages, then discussions, and only then entity.
      for (const t of ['webhook_delivery', 'webhook', 'incoming_hook', 'import_map', 'collab_doc', 'file', 'relation', 'inbox_item', 'join_request', 'message_reaction', 'message_revision', 'message', 'discussion', 'entity', 'sync_log', 'command_log', 'audit_log', 'outbox', 'tenant_sync'])
        await tx.query(`delete from core.${t}`);
      await tx.query(`update core.tenant set data_epoch = gen_random_uuid() where id = $1`, [tenantId]);
      return enabled;
    });
    for (const m of modules) await this.seedModule(tenantId, actorId, m);
    await this.db.tx(tenantId, actorId, (tx) => tx.query(`select pg_notify('koles_tenant', $1)`, [tenantId]));
    return { modules };
  }

  /* ---------------------------------------------------------------- commands */

  /** Core commands (spaces, invites, membership, files) — same bus, same checks, audit and idempotency as module commands. */
  coreCommand(name: string): CoreCommandDef | undefined {
    const all = allCoreCommands();
    return Object.hasOwn(all, name) && this.offers(name) ? all[name] : undefined;
  }

  coreCommands(): Array<[string, CoreCommandDef]> {
    return Object.entries(allCoreCommands()).filter(([name]) => this.offers(name));
  }

  /** A Community build has no license to enter: its API says nothing about one (ADR 0025). */
  private offers(coreCommand: string): boolean {
    return this.edition === 'pro' || !Object.hasOwn(LICENSE_COMMANDS, coreCommand);
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    return this.run(req, {});
  }

  /** The single-command entry points: `execute` (everyone) and the system actor's internal ones (jobs, its events). */
  private async run(req: ExecuteRequest, how: { system?: boolean; meta?: unknown }): Promise<ExecuteResult> {
    const t0 = performance.now();
    const target = this.resolve(req.command);
    if (target.kind !== 'core') await this.licenseFor([target.module]);
    if (target.kind === 'remote') {
      // the host checks everything again; a host older than grants would not check this one
      if (req.grant) await this.db.tx(req.tenantId, req.actorId, (tx) => this.allow(tx, target, req, false), req.grant.modules);
      return this.forward(target.remote, req, t0);
    }
    const system = how.system === true && req.actorId === SYSTEM_ACTOR_ID;
    const input = await this.parseFor(target, req, system);
    const key = req.key ?? randomUUID();
    const { acc, out } = await pastDeadlocks(async () => {
      const fresh: RunAcc = { versions: new TxVersions(), events: [], after: [], system, meta: how.meta ?? req.meta, touched: new Map() };
      return { acc: fresh, out: await this.db.tx(req.tenantId, req.actorId, (tx) => this.runIn(tx, target, req, input, key, fresh), req.grant?.modules) };
    }, sameKey);
    await this.afterCommit(acc, !!out.replayed);
    const version = targetIds(target, input, out.result).map((id) => acc.versions.now.get(id)).find((v) => v !== undefined);
    return { ...out, ...(version !== undefined && { version }), ms: performance.now() - t0 };
  }

  /** A module's system command on the core's own account, outside a job (ADR 0030: a collaborative text settles). */
  runAsSystem(req: Pick<ExecuteRequest, 'tenantId' | 'command' | 'input'>, meta: Record<string, unknown>): Promise<ExecuteResult> {
    return this.run({ ...req, actorId: SYSTEM_ACTOR_ID, source: 'system' }, { system: true, meta });
  }

  /**
   * One tick of a module job (ADR 0017 §1): in every space where the module is enabled (or only `tenantId`), separately,
   * the job's system command runs through the ordinary bus as the system actor (`source: 'system'`, audit meta
   * `{job, tick}`), keyed `job:<module>.<name>:<tenant>:<tick>` — a second delivery of the same tick is a replay from
   * core.command_log. A failure in one space is logged and the others still run. Called by the pg-boss worker with the
   * tick of the delivered job; tests call it directly (no tick → now, with a fresh key: never a replay).
   */
  async runJob(module: string, name: string, opts: { tenantId?: string; tick?: string } = {}): Promise<JobRun> {
    const m = this.modules.get(module)?.local;
    const job = m?.jobs && Object.hasOwn(m.jobs, name) ? m.jobs[name]! : undefined;
    if (!job) throw new KolesError('not_found', `no job ${module}.${name} in this process`);
    const tick = opts.tick ?? new Date().toISOString();
    const label = `${module}.${name}`;
    const tenants = await this.db.systemTx(async (tx) => {
      const rows = (await tx.query(`select tenant_id from core.tenant_module where module = $1 and enabled order by tenant_id`, [module])).rows;
      return rows.map((r) => r.tenant_id as string).filter((t) => !opts.tenantId || t === opts.tenantId);
    });
    const out: JobRun = { job: label, tick, ran: [], failed: [] };
    const fresh = opts.tick ? '' : `:${randomUUID()}`;
    for (const tenantId of tenants) {
      try {
        const r = await this.run(
          { tenantId, actorId: SYSTEM_ACTOR_ID, source: 'system', command: job.command, input: job.input ?? {}, key: `job:${label}:${tenantId}:${tick}${fresh}` },
          { system: true, meta: { job: label, tick } },
        );
        out.ran.push({ tenantId, result: r.result, replayed: !!r.replayed });
      } catch (e) {
        const error = e instanceof KolesError ? { code: e.code, message: e.message } : { code: 'internal', message: (e as Error).message };
        console.error(`[job] ${label} tick ${tick} failed in tenant ${tenantId}: ${error.code} ${error.message}`);
        out.failed.push({ tenantId, error });
      }
    }
    return out;
  }

  /**
   * A command transaction (ADR 0016 §4): the steps run through the ordinary bus — validation, role, module switch,
   * object visibility, audit — but in ONE database transaction: a failing step rolls back every step before it. What the
   * batch changed in the graph is journalled in core.command_tx (each entity's snapshot before the batch), so `undo`
   * reverts it as one operation. Steps of a remote module cannot join (S0: no distributed transaction).
   */
  async executeBatch(req: BatchRequest): Promise<BatchResult> {
    const t0 = performance.now();
    if (!req.steps.length) throw new KolesError('bad_input', 'a batch needs at least one step');
    if (req.steps.length > MAX_BATCH_STEPS) throw new KolesError('bad_input', `a batch has at most ${MAX_BATCH_STEPS} steps`);
    const who = { tenantId: req.tenantId, actorId: req.actorId, source: req.source, grant: req.grant };
    const prepared: Array<{ target: Exclude<Target, { kind: 'remote' }>; input: unknown; command: string }> = [];
    await this.licenseFor(req.steps.flatMap((st) => this.commandOwner.get(st.command) ?? []));
    for (const [i, st] of req.steps.entries()) {
      try {
        const target = this.resolve(st.command);
        if (target.kind === 'remote') throw new KolesError('conflict', `${st.command} runs in another process and cannot join a batch`);
        if (target.kind === 'core' && target.def.scope !== 'space') throw new KolesError('unknown_command', `${st.command} has its own endpoint`);
        prepared.push({ target, input: await this.parseFor(target, { ...who, command: st.command, input: st.input }, false), command: st.command });
      } catch (e) {
        throw stepError(e, i, st.command);
      }
    }
    const meta = req.fingerprint ? { ...req.meta, fingerprint: req.fingerprint } : (req.meta ?? null);
    const txId = req.txId ?? randomUUID();
    const versionsOf = (results: unknown[], now: ReadonlyMap<string, number>) =>
      Object.fromEntries(prepared.flatMap((st, i) => targetIds(st.target, st.input, results[i])).flatMap((id) => (now.has(id) ? [[id, now.get(id)!] as const] : [])));
    const work = async (tx: Tx, acc: RunAcc): Promise<{ results: unknown[]; seq: number | null; versions: Record<string, number>; replayed?: boolean }> => {
      if (req.txId && !OWN_SOURCES.has(req.source)) await this.ids?.({ tenantId: req.tenantId, input: { txId: req.txId } }, tx);
      await as(tx, CORE_ROLE);
      const fresh = await tx.query(`insert into core.command_tx (id, tenant_id, actor_id, source, meta) values ($1, $2, $3, $4, $5) on conflict (id) do nothing returning id`, [
        txId,
        req.tenantId,
        req.actorId,
        req.source,
        JSON.stringify(meta),
      ]);
      if (!fresh.rowCount) {
        const prior = req.replay ? await this.priorBatch(tx, txId, req) : null;
        if (!prior) throw new KolesError('conflict', 'this batch has already been applied');
        return { results: prior.results, seq: prior.seq, versions: versionsOf(prior.results, prior.versions), replayed: true };
      }
      const results: unknown[] = [];
      let seq: number | null = null;
      for (const [i, st] of prepared.entries()) {
        try {
          const r = await this.runIn(tx, st.target, { ...who, command: st.command, input: st.input, expectedVersion: req.steps[i]!.expectedVersion }, st.input, `${txId}:${i}`, acc);
          results.push(r.result);
          if (r.seq !== null) seq = r.seq;
        } catch (e) {
          throw stepError(e, i, st.command);
        }
      }
      await as(tx, CORE_ROLE);
      if (req.dry) {
        const gone = new Set((await tx.query(`select id from core.entity where id = any($1::uuid[]) and deleted_at is not null`, [acc.journal!.map((c) => c.id)])).rows.map((r) => r.id as string));
        throw new DryRun({ results, changes: acc.journal!.map((c) => (gone.has(c.id) ? { ...c, deleted: true } : c)) });
      }
      await tx.query(`update core.command_tx set changes = $2 where id = $1`, [txId, JSON.stringify(acc.journal)]);
      return { results, seq, versions: versionsOf(results, acc.versions.now) };
    };
    let acc: RunAcc;
    let out: Awaited<ReturnType<typeof work>>;
    try {
      ({ acc, out } = await pastDeadlocks(async () => {
        const fresh: RunAcc = { versions: new TxVersions(), events: [], after: [], journal: [], txId, meta: req.meta ?? null, touched: new Map() };
        return { acc: fresh, out: await this.db.tx(req.tenantId, req.actorId, (tx) => work(tx, fresh), req.grant?.modules) };
      }));
    } catch (e) {
      if (e instanceof DryRun) return { txId, ...e.outcome, seq: null, ms: performance.now() - t0 };
      throw e;
    }
    await this.afterCommit(acc, !!out.replayed);
    return { txId, ...out, ms: performance.now() - t0 };
  }

  /** The stored result of an applied batch of this actor (its steps' command_log rows `${txId}:${i}`), or null. */
  private async priorBatch(tx: Tx, txId: string, req: BatchRequest): Promise<{ results: unknown[]; seq: number | null; versions: Map<string, number> } | null> {
    const row = (await tx.query(`select actor_id, meta, changes from core.command_tx where id = $1`, [txId])).rows[0] as { actor_id: string; meta: { tokenId?: string; fingerprint?: string } | null; changes: TxChange[] | null } | undefined;
    // another space's, another person's or another token's transaction: never replayed to them
    if (!row || row.actor_id !== req.actorId || (req.grant && row.meta?.tokenId !== req.grant.tokenId)) return null;
    if (req.fingerprint && row.meta?.fingerprint !== req.fingerprint) throw new KolesError('conflict', 'this transaction id was used for other commands');
    const rows = (await tx.query(`select key, result, seq from core.command_log where key like $1 || ':%'`, [txId])).rows as Array<{ key: string; result: unknown; seq: string | number | null }>;
    const byStep = rows.map((r) => ({ i: Number(r.key.slice(txId.length + 1)), result: r.result, seq: r.seq === null ? null : Number(r.seq) })).toSorted((a, b) => a.i - b.i);
    const seqs = byStep.flatMap((r) => (r.seq === null ? [] : [r.seq]));
    return { results: byStep.map((r) => r.result), seq: seqs.length ? Math.max(...seqs) : null, versions: new Map((row.changes ?? []).filter((c) => !c.kind).map((c) => [c.id, c.version])) };
  }

  /**
   * Undo a command transaction as one operation (ADR 0016 §4): for every entity it changed, the inverse command runs
   * through the ordinary bus with the caller's rights (`source=undo`) — created → deleted, changed → back to the earlier
   * snapshot, deleted → restored — all in one transaction. An entity someone changed after the batch is left alone and
   * reported as a conflict: an undo never silently drops another person's edit. Only the person who ran the batch may
   * undo it, within `undoWindowMs`. A token (`grant`) undoes only what it did itself; the inverse commands then need no
   * scope of their own — a token that may create may take its creation back.
   */
  async undo(req: { tenantId: string; actorId: string; txId: string; grant?: Grant; meta?: Record<string, unknown> }): Promise<UndoResult> {
    const t0 = performance.now();
    this.guard?.({ tenantId: req.tenantId, actorId: req.actorId, source: 'undo', command: 'core.undo', input: { txId: req.txId } });
    const undoTxId = randomUUID();
    const work = async (tx: Tx, acc: RunAcc) => {
      await as(tx, CORE_ROLE);
      const row = (await tx.query(`select actor_id, created_at, undone_at, changes, meta from core.command_tx where id = $1 for update`, [req.txId])).rows[0] as
        | { actor_id: string; created_at: Date; undone_at: Date | null; changes: TxChange[]; meta: { tokenId?: string } | null }
        | undefined;
      if (!row || row.actor_id !== req.actorId || (req.grant && row.meta?.tokenId !== req.grant.tokenId)) throw new KolesError('not_found', 'nothing to undo');
      acc.restores = new Map(row.changes.flatMap((c) => (!c.kind && c.prev ? [[c.id, c.prev.data] as const] : [])));
      if (row.undone_at) throw new KolesError('conflict', 'already undone');
      if (Date.now() - new Date(row.created_at).getTime() > this.undoWindowMs) throw new KolesError('conflict', 'the undo window has passed');
      if (!(await this.roleOf(tx, req.actorId))) throw new KolesError('forbidden', 'not a member of this space');
      await tx.query(`insert into core.command_tx (id, tenant_id, actor_id, source, meta) values ($1, $2, $3, 'undo', $4)`, [undoTxId, req.tenantId, req.actorId, JSON.stringify(acc.meta)]);
      const undone: UndoEntry[] = [];
      const conflicts: Array<UndoEntry & { reason: string }> = [];
      let seq: number | null = null;
      let i = 0;
      for (const ch of row.changes.toReversed()) {
        await as(tx, CORE_ROLE);
        if (ch.kind === 'relation' || ch.kind === 'inverse') {
          const r = ch.kind === 'relation' ? await this.undoRelation(tx, req, ch, `${undoTxId}:${i}`, acc) : await this.undoInverse(tx, req, ch, `${undoTxId}:${i}`, acc);
          if (r === null) continue;
          i++;
          if ('reason' in r) conflicts.push({ id: ch.id, type: ch.type, title: ch.title, reason: r.reason });
          else {
            if (r.seq !== null) seq = r.seq;
            undone.push({ id: ch.id, type: ch.type, title: ch.title });
          }
          continue;
        }
        const cur = (await tx.query(`select version, deleted_at from core.entity where id = $1`, [ch.id])).rows[0] as { version: number; deleted_at: string | null } | undefined;
        const entry: UndoEntry = { id: ch.id, type: ch.type, title: ch.title };
        // A derived write of this very undo (a discussion's counters after its message went) is not someone else's change.
        if (!cur || (acc.touched!.get(ch.id) ?? cur.version) !== ch.version) {
          conflicts.push({ ...entry, reason: 'changed after it was applied' });
          continue;
        }
        const inv = this.inverse(ch, cur.deleted_at !== null);
        if (inv === null) continue; // already in its earlier state
        if ('reason' in inv) {
          conflicts.push({ ...entry, reason: inv.reason });
          continue;
        }
        const target = this.resolve(inv.command);
        if (target.kind === 'remote') {
          conflicts.push({ ...entry, reason: 'its module runs in another process' });
          continue;
        }
        const input = this.parse(target, inv.command, inv.input);
        // The version was read without a lock: someone may be changing the entity right now. Then the undo runs again, and
        // finds it changed.
        const r = await this.runIn(tx, target, { tenantId: req.tenantId, actorId: req.actorId, source: 'undo', command: inv.command, input, expectedVersion: ch.version }, input, `${undoTxId}:${i++}`, acc);
        if (r.seq !== null) seq = r.seq;
        undone.push(entry);
      }
      await as(tx, CORE_ROLE);
      await tx.query(`update core.command_tx set undone_at = now(), undone_by = $2 where id = $1`, [req.txId, undoTxId]);
      await tx.query(`update core.command_tx set changes = $2 where id = $1`, [undoTxId, JSON.stringify(acc.journal)]);
      return { undone, conflicts, seq };
    };
    const { acc, out } = await pastDeadlocks(async () => {
      const fresh: RunAcc = { versions: new TxVersions(), events: [], after: [], journal: [], txId: undoTxId, meta: { ...req.meta, undoOf: req.txId }, touched: new Map() };
      return { acc: fresh, out: await this.db.tx(req.tenantId, req.actorId, (tx) => work(tx, fresh), req.grant?.modules) };
    }, (e) => e instanceof KolesError && e.code === 'version_conflict');
    await this.afterCommit(acc, false);
    return { txId: req.txId, undoTxId, ...out, ms: performance.now() - t0 };
  }

  /**
   * Undo of one journalled relation (ADR 0018 §1): linked by the batch and still live → `core.relation.unlink`; unlinked by
   * it and not live again → `core.relation.link` of the same ends — through the bus with the caller's rights. A refusal
   * (an end gone or hidden, the right lost) rolls back to a savepoint and is reported as a conflict. null = nothing to do.
   */
  private async undoRelation(tx: Tx, req: { tenantId: string; actorId: string }, ch: TxChange, key: string, acc: RunAcc): Promise<{ seq: number | null } | { reason: string } | null> {
    const cur = (await tx.query(`select deleted_at from core.relation where id = $1`, [ch.id])).rows[0] as { deleted_at: string | null } | undefined;
    const liveNow = !!cur && cur.deleted_at === null;
    const rel = ch.relation!;
    let inv: { command: string; input: Record<string, unknown> };
    if (ch.prev === null) {
      if (!liveNow) return null;
      inv = { command: 'core.relation.unlink', input: { id: ch.id } };
    } else {
      if (liveNow) return null;
      const again = (await tx.query(`select 1 from core.relation where type = $1 and from_id = $2 and to_id = $3 and deleted_at is null`, [rel.type, rel.fromId, rel.toId])).rowCount;
      if (again) return null;
      inv = { command: 'core.relation.link', input: { type: rel.type, fromId: rel.fromId, toId: rel.toId, meta: rel.meta } };
    }
    const target = this.resolve(inv.command) as Extract<Target, { kind: 'core' }>;
    const input = this.parse(target, inv.command, inv.input);
    await tx.query('savepoint undo_relation');
    try {
      const r = await this.runIn(tx, target, { tenantId: req.tenantId, actorId: req.actorId, source: 'undo', command: inv.command, input }, input, key, acc);
      await tx.query('release savepoint undo_relation');
      return { seq: r.seq };
    } catch (e) {
      if (!(e instanceof KolesError)) throw e;
      await tx.query('rollback to savepoint undo_relation');
      return { reason: e.code === 'not_found' ? 'an end of the relation is gone' : e.message };
    }
  }

  /**
   * Undo of a journalled change of the space that is not an entity (a group's member, a field's class): its inverse core
   * command through the bus with the caller's rights; a refusal rolls back to a savepoint and is reported as a conflict.
   */
  private async undoInverse(tx: Tx, req: { tenantId: string; actorId: string }, ch: TxChange, key: string, acc: RunAcc): Promise<{ seq: number | null } | { reason: string }> {
    const inv = ch.inverse!;
    const target = this.resolve(inv.command);
    if (target.kind !== 'core') return { reason: 'cannot be changed back automatically' };
    await tx.query('savepoint undo_inverse');
    try {
      const input = this.parse(target, inv.command, inv.input);
      const r = await this.runIn(tx, target, { tenantId: req.tenantId, actorId: req.actorId, source: 'undo', command: inv.command, input }, input, key, acc);
      await tx.query('release savepoint undo_inverse');
      return { seq: r.seq };
    } catch (e) {
      if (!(e instanceof KolesError)) throw e;
      await tx.query('rollback to savepoint undo_inverse');
      return { reason: e.code === 'conflict' ? 'changed after it was applied' : e.message };
    }
  }

  /** The command that brings one journalled entity back to its snapshot before the batch; null = nothing to do. */
  private inverse(ch: TxChange, deletedNow: boolean): { command: string; input: Record<string, unknown> } | { reason: string } | null {
    const module = ch.module;
    const local = ch.type.slice(module.length + 1);
    const def = module === 'core' ? CORE_ENTITIES[local] : this.modules.get(module)?.json.entities[local];
    const names = { update: `${ch.type}.update`, delete: `${ch.type}.delete`, restore: `${ch.type}.restore`, ...def?.undo };
    const exists = (c: string) => this.commandOwner.has(c) || !!this.coreCommand(c);
    const wasThere = ch.prev !== null && !ch.prev.deleted;
    if (!wasThere) {
      if (deletedNow) return null;
      return exists(names.delete) ? { command: names.delete, input: { id: ch.id } } : { reason: 'cannot be deleted automatically' };
    }
    const prev = ch.prev!;
    const back = (command: string) => {
      const input: Record<string, unknown> = { id: ch.id };
      for (const key of this.inputKeys(command)) {
        if (key === 'id') continue;
        if (Object.hasOwn(prev.data, key)) input[key] = prev.data[key];
        else if (key === 'title') input[key] = prev.title;
      }
      return { command, input };
    };
    if (deletedNow) {
      if (!exists(names.restore)) return { reason: 'cannot be restored automatically' };
      // One command that is both the update and the restore takes the earlier snapshot for both (an inbox item withdrawn
      // by its producer comes back in its earlier state, ADR 0020 §1); a separate restore command takes the id alone.
      return names.restore === names.update ? back(names.restore) : { command: names.restore, input: { id: ch.id } };
    }
    if (!exists(names.update)) return { reason: 'cannot be changed back automatically' };
    return back(names.update);
  }

  /** Top-level input fields of a command (its zod object for local and core commands, its JSON Schema for remote ones). */
  private inputKeys(command: string): string[] {
    const core = this.coreCommand(command);
    const owner = this.commandOwner.get(command);
    const local = owner ? this.modules.get(owner)?.local?.commands[command] : undefined;
    const zod = core?.input ?? local?.input;
    if (zod instanceof z.ZodObject) return Object.keys(zod.shape);
    const json = owner ? (this.modules.get(owner)?.json.commands[command]?.input as { properties?: Record<string, unknown> } | undefined) : undefined;
    return Object.keys(json?.properties ?? {});
  }

  /** Where a command runs: a core command, a local module command, or a remote module. */
  private resolve(command: string): Target {
    const core = this.coreCommand(command);
    if (core) return { kind: 'core', def: core };
    const moduleName = this.commandOwner.get(command);
    if (!moduleName) throw new KolesError('unknown_command', `unknown command ${command}`);
    const d = this.modules.get(moduleName)!;
    if (d.remote) return { kind: 'remote', module: moduleName, remote: d.remote };
    return { kind: 'local', module: moduleName, manifest: d.local, def: d.local.commands[command]! };
  }

  private parse(target: Exclude<Target, { kind: 'remote' }>, command: string, raw: unknown): unknown {
    const parsed = target.def.input.safeParse(raw);
    if (!parsed.success) throw new KolesError('bad_input', `invalid input for ${command}`, z.treeifyError(parsed.error));
    return parsed.data;
  }

  /**
   * The input, parsed. A refusal of it describes the command's schema, so it goes only to a caller who may run the command
   * (ADR 0023): anyone else gets the refusal of the command itself.
   */
  private async parseFor(target: Exclude<Target, { kind: 'remote' }>, req: ExecuteRequest, system: boolean): Promise<unknown> {
    try {
      return this.parse(target, req.command, req.input);
    } catch (e) {
      await this.db.tx(req.tenantId, req.actorId, (tx) => this.allow(tx, target, req, system), req.grant?.modules);
      throw e;
    }
  }

  /**
   * Whether the actor may run this command at all: role, module switch, action, source and — through a token — scope. Knows
   * nothing of the input. The rights are read now, in the caller's transaction. Core role afterwards.
   */
  private async allow(tx: Tx, target: Target, req: ExecuteRequest, system: boolean): Promise<Allowed> {
    if (!OWN_SOURCES.has(req.source)) {
      this.guard?.(req);
      await this.ids?.(req, tx);
    }
    const role = await this.roleOf(tx, req.actorId);
    const scoped = (effect: CoreCommandDef['effect']) => {
      if (req.grant && !req.grant.scopes.includes(scopeOf(effect))) throw new KolesError('forbidden', `this token may not ${req.command}`);
    };
    if (target.kind === 'core') {
      const { roles, effect, token } = target.def;
      if (req.grant && token === false) throw new KolesError('forbidden', `a token may not ${req.command}`);
      if (roles !== 'any') {
        if (!role) throw new KolesError('not_a_member', 'not a member of this space');
        if (!roles.includes(role)) throw new KolesError('forbidden', `${role} may not ${req.command}`);
      }
      scoped(effect);
      return { role, lens: null, can: () => false };
    }
    const module = target.module;
    const m = this.modules.get(module)!.json;
    const def = m.commands[req.command]!;
    if (def.system && !system) throw new KolesError('forbidden', `${req.command} is run only by the system`);
    if (!system && !role) throw new KolesError('forbidden', 'not a member of this space');
    if (!(await this.enabledModules(tx)).has(module)) throw new KolesError('module_disabled', `module ${module} is not enabled`);
    // A paid module without a license is read-only (ADR 0025). What the system does on its own goes on: no event is lost, a
    // job that destroys asks `license.canWrite` itself, and what was done under a license can be undone.
    if (!FREE_SOURCES.has(req.source) && !this.writable(module, req.command)) throw new KolesError('license_required', 'Read-only: ask your server admin.');
    // The space's field classes and the actor's groups, read once before the module runs (ADR 0018 §5–6): `ctx.getEntity`
    // cuts with them and never switches roles under the module's code (a module may read the graph concurrently).
    const lens = await fieldLens(this, tx, system ? [] : [req.actorId]);
    // The role's actions or any of the actor's groups' in this module; a guest's groups do not act (fieldLens drops them).
    const mine = lens.groupsOf(req.actorId);
    const byGroups = Object.entries(m.permissions.groups ?? {}).flatMap(([g, actions]) => (mine.has(`${module}.${g}`) ? actions : []));
    const can = (action: string) => system || (!!role && (actionsOf(m.permissions.roles, role).includes(action) || byGroups.includes(action)));
    if (!def.system && !can(def.action)) throw new KolesError('forbidden', `${role} may not ${def.action}`);
    if (def.sources && !def.sources.includes(req.source)) throw new KolesError('forbidden', `${req.command} is run only by ${def.sources.join(', ')}`);
    scoped(def.effect);
    return { role, lens, can };
  }

  /**
   * A token's call names only objects its modules reach (ADR 0023): whatever a handler does with an id, an object of any
   * other module is as absent as one of another space. An id nobody has yet (a client's own for a new object) passes.
   */
  private async reach(tx: Tx, input: unknown): Promise<void> {
    const ids = [...idsIn(input)];
    if (!ids.length) return;
    const enabled = await this.enabledModules(tx);
    const rows = (await tx.query(`select module, data->>'parentModule' as "parentModule" from core.entity where id = any($1::uuid[])`, [ids])).rows as Array<{ module: string; parentModule: string | null }>;
    if (rows.some((r) => !inModules(enabled, r.module, r))) throw new KolesError('not_found', 'object not found');
  }

  /** Validate a command's or a query's input without running it (an AI plan is checked before it is shown). Remote ones pass. */
  validate(command: string, input: unknown): { ok: true } | { ok: false; error: KolesError } {
    try {
      const query = this.modules.get(this.queryOwner.get(command) ?? '');
      if (query) {
        const parsed = query.local?.queries?.[command]?.input.safeParse(input);
        if (parsed && !parsed.success) throw new KolesError('bad_input', `invalid input for ${command}`, z.treeifyError(parsed.error));
        return { ok: true };
      }
      const target = this.resolve(command);
      if (target.kind !== 'remote') this.parse(target, command, input);
      return { ok: true };
    } catch (e) {
      if (e instanceof KolesError) return { ok: false, error: e };
      throw e;
    }
  }

  private async afterCommit(acc: RunAcc, replayed: boolean) {
    if (replayed) return;
    for (const fn of acc.after) await fn();
    if (acc.events.length) this.onOutbox?.();
  }

  /** One command inside a caller's transaction: the single write path every entry point (execute, batch, undo) shares. */
  private async runIn(tx: Tx, target: Exclude<Target, { kind: 'remote' }>, req: ExecuteRequest, input: unknown, key: string, acc: RunAcc): Promise<Omit<ExecuteResult, 'ms'>> {
    await as(tx, CORE_ROLE);
    const cached = (await tx.query(`select result, seq, command from core.command_log where key = $1`, [key])).rows[0];
    // A key stands for one command: another one under it is a mistake or an attempt to pass for it, never a retry.
    if (cached && cached.command !== req.command) throw new KolesError('conflict', 'this idempotency key was used for another command');
    if (cached) return { result: cached.result, seq: cached.seq === null ? null : Number(cached.seq), replayed: true };
    const system = target.kind === 'local' && acc.system === true;
    const { role, lens, can } = await this.allow(tx, target, req, system);
    if (req.grant) await this.reach(tx, input);
    let result: unknown;
    let seq: number | null;
    let audited: unknown = input;
    let expect: Expectation | undefined;
    if (req.expectedVersion !== undefined) {
      const id = targetIds(target, input)[0];
      if (!id) throw new KolesError('bad_input', `expectedVersion: ${req.command} names no object by its id`);
      expect = { id, version: req.expectedVersion, met: false };
    }
    const graph: GraphWriter = { tx, kernel: this, tenantId: req.tenantId, actorId: req.actorId, source: req.source, system, journal: acc.journal, events: [], lastSeq: null, touched: acc.touched, versions: acc.versions, expect };
    if (target.kind === 'core') {
      const def = target.def;
      const entities: EntityChange[] = [];
      const ctx: KernelCommandContext = {
        tx,
        kernel: this,
        tenantId: req.tenantId,
        actorId: req.actorId,
        source: req.source,
        role,
        after: (fn) => acc.after.push(fn),
        entity: (e) => {
          if (!e.type.startsWith('core.')) throw new Error(`a core command may only register core entity types, got ${e.type}`);
          entities.push(e);
        },
        graph,
      };
      result = (await def.handler(ctx, input)) ?? null;
      await as(tx, CORE_ROLE);
      seq = maxSeq(await this.writeEntities(tx, req.tenantId, req.source, 'core', entities, acc.journal, req.actorId, { versions: acc.versions, expect }), graph.lastSeq);
      if (def.audit) audited = def.audit(input);
    } else {
      const { module: moduleName, manifest, def } = target;
      // D65: the module says what of the input the audit keeps (an anonymous answer — only what identifies the act)
      if (def.audit) audited = def.audit(input);
      const targetId = def.target?.(input);
      if (targetId) {
        // The system actor needs the target to exist in this space; a person needs to see it as well.
        const t = (await tx.query(`select ${visibleSql('$2')} as vis from core.entity where id = $1 and deleted_at is null`, [targetId, req.actorId])).rows[0] as { vis: boolean } | undefined;
        if (!t || (!system && !t.vis)) throw new KolesError('not_found', 'object not found');
      }
      const entities: EntityChange[] = [];
      const events: Array<{ name: string; payload: unknown }> = [];
      // Relation writes wait for the command's entities: a relation may point at an entity this command creates.
      const relations: Array<{ op: 'link'; id: string; type: string; fromId: string; toId: string; meta?: Record<string, unknown> | null } | { op: 'unlink'; sel: { id: string } | { type: string; fromId: string; toId: string } }> = [];
      // Notifications wait for the command's entities and relations: an item may be about an object this command creates.
      const notices: NotifyInput[] = [];
      const ownType = (type: string) => {
        if (type !== 'core.related' && !(type.startsWith(`${moduleName}.`) && Object.hasOwn(manifest.relations ?? {}, type.slice(moduleName.length + 1)))) {
          throw new Error(`${moduleName} may only write its own relation types or core.related, got ${type}`);
        }
      };
      const enabled = await this.enabledModules(tx);
      await as(tx, moduleRole(moduleName));
      const ctx: CommandContext = {
        tenantId: req.tenantId,
        actorId: req.actorId,
        source: req.source,
        role: system ? null : role,
        can,
        timeZoneOf: (accountId) => timeZoneOf(tx, accountId),
        db: drizzle({ client: tx }),
        entity: (e) => {
          if (!e.type.startsWith(`${moduleName}.`)) throw new Error(`${moduleName} may only register its own entity types, got ${e.type}`);
          entities.push(e);
        },
        emit: (name, payload) => {
          const schema = manifest.events?.publishes[name];
          if (!schema) throw new Error(`${moduleName} does not declare event ${name}`);
          const parsed = schema.parse(payload);
          checkEventPayload(manifest, name, parsed); // public fields only (ADR 0018 §5)
          events.push({ name, payload: parsed });
        },
        getEntity: async (id) => {
          const row = (await tx.query(`select *, ${visibleSql('$2')} as koles_visible from core.entity where id = $1 and deleted_at is null`, [id, req.actorId])).rows[0] as
            | (EntityRow & { koles_visible?: boolean; class_audience?: unknown; field_versions?: unknown })
            | undefined;
          if (!row || !(system || row.koles_visible) || !inModules(enabled, row.module, row.data)) return null;
          delete row.koles_visible;
          // Cut like any read (ADR 0018 §5): the system actor is in no audience — its module reads its own tables instead.
          row.data = lens!.view(row.type, row.data, row.class_audience, req.actorId);
          delete row.class_audience;
          delete row.field_versions; // it names every field, also the ones just cut
          return row;
        },
        discussion: discussionApi({ w: graph, role: system ? null : role, source: req.source }, moduleName, () => as(tx, moduleRole(moduleName))),
        relate: (r) => {
          ownType(r.type);
          const id = randomUUID();
          relations.push({ op: 'link', id, ...r });
          return id;
        },
        unrelate: (r) => {
          if (!('id' in r)) ownType(r.type);
          relations.push({ op: 'unlink', sel: r });
        },
        notify: (n) => void notices.push(n),
        // ADR 0020 §1: in the command's transaction, at once (the core role for the write, the module's back after it)
        inbox: {
          resolve: async (r) => {
            try {
              return await resolveItems(graph, moduleName, r, req.source);
            } finally {
              await as(tx, moduleRole(moduleName));
            }
          },
          open: async (f) => {
            try {
              return await openItems(graph, moduleName, f);
            } finally {
              await as(tx, moduleRole(moduleName));
            }
          },
        },
        ...directoryOf(this, tx, moduleName),
        licensed: () => this.licensed(moduleName),
        collab: collabApi(this, tx, req, moduleName, () => as(tx, moduleRole(moduleName))),
        expectedVersion: req.expectedVersion,
      };
      result = (await def.handler(ctx, input)) ?? null;
      await as(tx, CORE_ROLE);
      // D61: a person changes only the fields they read; the system actor is not checked.
      const writer = system ? undefined : { lens: lens!, actorId: req.actorId, restores: acc.restores };
      seq = await this.writeEntities(tx, req.tenantId, req.source, moduleName, entities, acc.journal, req.actorId, { classes: lens!.classes, writer, versions: acc.versions, expect });
      for (const r of relations) {
        if (r.op === 'link') await link(graph, r);
        else {
          if ('id' in r.sel) {
            // By id: the relation must be of this module's types (or core.related) — a module never unlinks another's.
            const t = (await tx.query(`select type from core.relation where id = $1`, [r.sel.id])).rows[0] as { type: string } | undefined;
            if (!t) continue;
            ownType(t.type);
          }
          await unlink(graph, r.sel);
        }
      }
      for (const n of notices) await notify(graph, moduleName, n);
      seq = maxSeq(seq, graph.lastSeq);
      // A field an admin made non-public leaves the payload on its way out (the declared ones were refused by `emit`).
      for (const e of events) e.payload = eventPayloadIn(lens!.classes, manifest, e.payload);
      for (const e of events) {
        await tx.query(`insert into core.outbox (id, tenant_id, name, actor_id, payload) values ($1, $2, $3, $4, $5)`, [randomUUID(), req.tenantId, e.name, req.actorId, e.payload]);
      }
      if (events.length) await tx.query(`select pg_notify('koles_outbox', '')`);
      acc.events.push(...events);
    }
    await as(tx, CORE_ROLE);
    if (expect && !expect.met) await this.checkUntouched(tx, expect, acc.versions, req.actorId);
    // The core's own events of this command (core.relation.linked / unlinked), same outbox, same transaction.
    for (const e of graph.events) {
      await tx.query(`insert into core.outbox (id, tenant_id, name, actor_id, payload) values ($1, $2, $3, $4, $5)`, [randomUUID(), req.tenantId, e.name, req.actorId, e.payload]);
    }
    if (graph.events.length) await tx.query(`select pg_notify('koles_outbox', '')`);
    acc.events.push(...graph.events);
    await tx.query(`insert into core.audit_log (tenant_id, command, actor_id, source, input, tx_id, meta) values ($1, $2, $3, $4, $5, $6, $7)`, [
      req.tenantId,
      req.command,
      req.actorId,
      req.source,
      JSON.stringify(audited),
      acc.txId ?? null,
      acc.meta == null ? null : JSON.stringify(acc.meta),
    ]);
    await tx.query(`insert into core.command_log (tenant_id, key, command, result, seq) values ($1, $2, $3, $4, $5)`, [req.tenantId, key, req.command, JSON.stringify(result), seq]);
    if (seq !== null) await tx.query(`select pg_notify('koles_sync', $1)`, [req.tenantId]);
    return { result, seq, replayed: false };
  }

  /**
   * Graph registration + sync journal, same transaction as the module write. Realtime is a core property: no module code involved.
   * When an entity's audience or deletion changes, the files attached to it follow in the same transaction (a file is read
   * with its parent's rights, ADR 0016 §1) — their snapshots are re-journalled, so clients drop or regain them live.
   */
  private async writeEntities(
    tx: Tx,
    tenantId: string,
    source: Source,
    module: string,
    entities: EntityChange[],
    journal?: TxChange[],
    actorId?: string,
    opts: {
      derived?: boolean;
      touched?: Map<string, number>;
      classes?: FieldClasses;
      /** A person's write of a module's entities: a changed field they may not read is refused (D61, `checkFieldWrite`). */
      writer?: { lens: FieldLens; actorId: string; restores?: Map<string, Record<string, unknown>> };
      versions?: TxVersions;
      /** Checked against every write of its object but a derived one. */
      expect?: Expectation;
    } = {},
  ): Promise<number | null> {
    if (!entities.length) return null;
    this.metered({ tenantId, source }, entities);
    const types = module === 'core' ? CORE_ENTITIES : (this.modules.get(module)?.local?.entities ?? {});
    // Field classes of this space (ADR 0018 §5): restricted fields never reach the journal, non-public ones never the index.
    const classes = module === 'core' ? null : (opts.classes ?? (await this.fieldClasses(tx, [...new Set(entities.map((e) => e.type))])));
    const moved: string[] = [];
    const last = Number(
      (
        await tx.query(
          `insert into core.tenant_sync (tenant_id, seq) values ($1, $2)
           on conflict (tenant_id) do update set seq = core.tenant_sync.seq + excluded.seq returning seq`,
          [tenantId, entities.length],
        )
      ).rows[0].seq,
    );
    let seq = last - entities.length;
    for (const e of entities) {
      seq += 1;
      const prev = (await tx.query(`select title, state, audience, data, version, module, deleted_at, owner_id, acl_ref, class_audience, field_versions from core.entity where id = $1`, [e.id])).rows[0];
      if (prev && prev.module !== module) throw new KolesError('conflict', `entity ${e.id} belongs to ${prev.module}`);
      if (opts.writer) checkFieldWrite(opts.writer.lens, opts.writer.actorId, e.type, prev, e.data, opts.writer.restores?.get(e.id));
      const g = await this.graphFields(tx, e, prev, actorId);
      // Files follow their parent — a module's entity or a core message (ADR 0018 §2: attachments are files of the message).
      if (e.type !== FILE_TYPE && prev && (!sameAudience(prev.audience, e.audience) || (prev.deleted_at !== null) !== !!e.deleted || prev.acl_ref !== g.aclRef)) {
        moved.push(e.id);
        // ADR 0030: whoever has its text open and may not read it any more is shown out now, not at the next edit
        if (types[e.type.slice(module.length + 1)]?.collab) await tx.query(`select pg_notify('koles_collab', $1)`, [`${tenantId}:${e.id}`]);
      }
      const version = (prev?.version ?? 0) + 1;
      const changed = prev ? changedFields(prev, e) : [];
      if (opts.versions) {
        const { before, now } = opts.versions;
        // made by an earlier step of this very transaction: nobody else has seen it, whatever version the caller supposed
        const own = before.get(e.id)?.version === 0;
        if (!before.has(e.id)) before.set(e.id, beforeOf(prev));
        now.set(e.id, version);
        if (opts.expect?.id === e.id && !opts.derived) opts.expect.met = true;
        if (opts.expect?.id === e.id && !opts.derived && !own) {
          const lost = conflictingFields(before.get(e.id)!, opts.expect.version, changed, !!e.deleted !== !!prev?.deleted_at);
          if (lost) throw await this.versionConflict(tx, opts.expect, before.get(e.id)!, lost, actorId);
        }
      }
      if (journal) {
        // A command transaction keeps the snapshot before its first change of the entity and the version after its last.
        // A derived write (a discussion's counters, a reactions summary) keeps an entry current but never opens one.
        const seen = journal.find((j) => j.id === e.id);
        if (seen) Object.assign(seen, { version, title: e.title });
        else if (!opts.derived)
          journal.push({
            id: e.id,
            type: e.type,
            module,
            title: e.title,
            version,
            prev: prev ? { title: prev.title, state: prev.state, audience: prev.audience, data: prev.data, deleted: prev.deleted_at !== null, version: prev.version } : null,
          });
      }
      if (opts.derived && prev && opts.touched && !opts.touched.has(e.id)) opts.touched.set(e.id, prev.version);
      await tx.query(
        `insert into core.entity (id, tenant_id, type, module, title, state, audience, data, version, deleted_at, search_text, owner_id, acl_ref, class_audience, field_versions)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, case when $10 then now() end, $11, $12, $13, $14, $15)
         on conflict (id) do update set title = excluded.title, state = excluded.state, audience = excluded.audience,
           data = excluded.data, version = excluded.version, updated_at = now(), deleted_at = excluded.deleted_at, search_text = excluded.search_text,
           owner_id = excluded.owner_id, acl_ref = excluded.acl_ref, class_audience = excluded.class_audience, field_versions = excluded.field_versions`,
        // The search document is the core's: collected from the snapshot by the manifest's `searchable`, never by module code.
        [e.id, tenantId, e.type, module, e.title, e.state, g.audience, e.data, version, !!e.deleted, classes ? searchTextIn(classes, e.type, e) : searchTextOf(types[e.type.slice(module.length + 1)], e), g.ownerId, g.aclRef, g.classAudience, fieldVersionsAfter(prev ?? null, changed, version)],
      );
      await tx.query(
        `insert into core.sync_log (tenant_id, seq, entity_id, type, module, op, audience, prev_audience, title, state, data, version, acl_ref, prev_acl_ref, prev_deleted)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          tenantId,
          seq,
          e.id,
          e.type,
          module,
          e.deleted ? 'delete' : 'upsert',
          g.audience,
          prev ? prev.audience : g.audience,
          e.title,
          e.state,
          syncedData(types[e.type.slice(module.length + 1)], classes ? syncData(classes, e.type, e.data) : e.data),
          version,
          g.aclRef,
          prev ? prev.acl_ref : g.aclRef,
          prev ? prev.deleted_at !== null : false,
        ],
      );
    }
    // Files follow their parent; inbox items follow their subject and its root (ADR 0018 §3: re-read for their recipient).
    const follow = moved.length ? [...(await refreshAttachments(tx, moved)), ...(await inboxFollowing(tx, moved))] : [];
    return follow.length ? ((await this.writeEntities(tx, tenantId, source, 'core', follow, undefined, undefined, { versions: opts.versions })) ?? last) : last;
  }

  /** Counts journal records before they are written (`KernelOptions.meter`). */
  metered(w: { tenantId: string; source: Source }, records: Array<{ title?: string; data?: unknown }>): void {
    if (!this.meter) return;
    let bytes = 0;
    for (const r of records) bytes += Buffer.byteLength(r.title ?? '') + Buffer.byteLength(JSON.stringify(r.data ?? null));
    this.meter({ tenantId: w.tenantId, own: w.source !== 'undo' && OWN_SOURCES.has(w.source), rows: records.length, bytes });
  }

  /** A command that did not write the object its caller named a version of (a link to it, a reminder about it): the object must still be at it. */
  private async checkUntouched(tx: Tx, expect: Expectation, versions: TxVersions, actorId: string): Promise<void> {
    if (versions.before.get(expect.id)?.version === 0) return; // made by this transaction
    const before = versions.before.get(expect.id) ?? beforeOf((await tx.query(`select version, field_versions from core.entity where id = $1`, [expect.id])).rows[0]);
    const lost = conflictingFields(before, expect.version, [], true);
    if (lost) throw await this.versionConflict(tx, expect, before, lost, actorId);
  }

  /** The refusal, with the values now as this person may read them: an object they no longer see is told as absent. */
  private async versionConflict(tx: Tx, expect: Expectation, before: Before, fields: string[], actorId: string | undefined): Promise<KolesError> {
    const row = (await tx.query(`select type, title, data, class_audience, ${visibleSql('$2')} as vis from core.entity where id = $1`, [expect.id, actorId ?? SYSTEM_ACTOR_ID])).rows[0] as
      | { type: string; title: string; data: Record<string, unknown>; class_audience: unknown; vis: boolean }
      | undefined;
    if (!row || (!row.vis && actorId !== SYSTEM_ACTOR_ID)) return new KolesError('not_found', 'object not found');
    const lens = await fieldLens(this, tx, actorId ? [actorId] : []);
    const seen = lens.view(row.type, row.data, row.class_audience, actorId ?? SYSTEM_ACTOR_ID);
    const closed = new Set([...lens.classes.of(row.type)].map(([f]) => f).filter((f) => !Object.hasOwn(seen, f)));
    const open = fields.filter((f) => !closed.has(f));
    const values: Record<string, unknown> = { title: row.title, ...seen };
    const details: VersionConflict = {
      id: expect.id,
      type: row.type,
      expectedVersion: expect.version,
      currentVersion: before.version,
      fields: open,
      current: Object.fromEntries(open.map((f) => [f, values[f] ?? null])),
    };
    return new KolesError('version_conflict', `changed by someone else since version ${expect.version} (now ${before.version})${open.length ? `: ${open.join(', ')}` : ''}`, details);
  }

  /** These inbox items ask for attention: once their transaction commits, their recipients' browsers are told. */
  pushAfter(tx: Tx, tenantId: string, items: Array<{ id: string; recipient: string }>) {
    if (items.length && this.push) this.db.afterCommit(tx, () => items.forEach((i) => this.onPush?.({ tenantId, recipient: i.recipient, items: [i.id] })));
  }

  /**
   * A core-owned entity write of a core handler or `ctx.discussion` (discussion.ts), at once, in the command's transaction:
   * journalled for undo unless `derived` (counters and summaries that follow another change), its sync position kept on
   * the writer. Not for modules — they write through `ctx.entity`.
   */
  async writeCore(w: GraphWriter, entities: EntityChange[], opts: { derived?: boolean } = {}): Promise<void> {
    for (const e of entities) if (!e.type.startsWith('core.')) throw new Error(`writeCore writes core entity types only, got ${e.type}`);
    await as(w.tx, CORE_ROLE);
    const seq = await this.writeEntities(w.tx, w.tenantId, w.source, 'core', entities, w.journal, w.actorId, { derived: opts.derived, touched: w.touched, versions: w.versions, expect: w.expect });
    w.lastSeq = maxSeq(w.lastSeq, seq);
  }

  /**
   * One tick of an internal job of the core (`CORE_JOBS`): every space that has work for it, separately, as the system
   * actor; a failure in one space is logged and the others still run. Called by the pg-boss worker; tests call it directly.
   */
  async runCoreJob(name: string, opts: { tenantId?: string; now?: Date } = {}): Promise<JobRun> {
    if (!Object.hasOwn(CORE_JOBS, name)) throw new KolesError('not_found', `no core job ${name}`);
    const now = opts.now ?? new Date();
    // of the installation rather than of a space
    if (name === 'api.purge') {
      const result = { ...(await purgeCalls(this, now)), oauth: (await purgeOAuth(this, now, UNUSED_DAYS)).purged };
      return { job: 'core.api.purge', tick: now.toISOString(), ran: [{ tenantId: SYSTEM_ACTOR_ID, result, replayed: false }], failed: [] };
    }
    if (name === 'webhook.sweep') {
      const due = (await this.webhooks?.due()) ?? [];
      for (const job of due) this.onWebhook?.(job);
      const result = { queued: due.length, purged: (await this.webhooks?.purge(now))?.purged ?? 0 };
      return { job: 'core.webhook.sweep', tick: now.toISOString(), ran: [{ tenantId: SYSTEM_ACTOR_ID, result, replayed: false }], failed: [] };
    }
    const out: JobRun = { job: `core.${name}`, tick: now.toISOString(), ran: [], failed: [] };
    const job =
      name === 'inbox.wake'
        ? { spaces: () => spacesToWake(this, now), run: (t: string) => wakeInbox(this, t, now) }
        : name === 'file.transcribe'
          ? { spaces: async () => (this.transcriber ? spacesToTranscribe(this, now) : []), run: (t: string) => transcribeSweep(this, this.transcriber!, t, now) }
          : name === 'field.reclass'
            ? { spaces: () => spacesToReclass(this), run: (t: string) => reclass(this, t) }
            : name === 'collab.settle'
              ? { spaces: () => spacesToSettle(this, now), run: (t: string) => settleSweep(this, t, now) }
              : name === 'file.purge'
                ? { spaces: () => sweepUploads(this, now).then(() => spacesWithExpiredFiles(this, now)), run: (t: string) => purgeFiles(this, t, now) }
                : { spaces: () => spacesToPurge(this), run: (t: string) => purgeDeletedMessages(this, t, now) };
    const tenants = (await job.spaces()).filter((t) => !opts.tenantId || t === opts.tenantId).toSorted();
    for (const tenantId of tenants) {
      try {
        out.ran.push({ tenantId, result: await job.run(tenantId), replayed: false });
      } catch (e) {
        const error = e instanceof KolesError ? { code: e.code, message: e.message } : { code: 'internal', message: (e as Error).message };
        console.error(`[job] core.${name} failed in tenant ${tenantId}: ${error.code} ${error.message}`);
        out.failed.push({ tenantId, error });
      }
    }
    return out;
  }

  /**
   * Owner, root of visibility and class audiences of one write (ADR 0018 §1, §5). Omitted → unchanged (a new entity: the
   * actor owns it unless it is the system actor; no root). A root is unrolled to its own root and must be in this tenant;
   * with a root the entity's own audience must be null; an entity others take as their root takes no root itself (no
   * chains). A file follows its parent: attached to a child, it is read through the child's root.
   */
  private async graphFields(
    tx: Tx,
    e: EntityChange,
    prev: { owner_id: string | null; acl_ref: string | null; class_audience: unknown } | undefined,
    actorId: string | undefined,
  ): Promise<{ ownerId: string | null; aclRef: string | null; audience: string[] | null; classAudience: unknown }> {
    const ownerId = e.ownerId !== undefined ? e.ownerId : prev ? prev.owner_id : actorId && actorId !== SYSTEM_ACTOR_ID ? actorId : null;
    let aclRef = e.aclRef !== undefined ? e.aclRef : prev ? prev.acl_ref : null;
    let audience = e.audience;
    if (e.type === FILE_TYPE && e.aclRef === undefined && typeof e.data.parentId === 'string') {
      const p = (await tx.query(`select acl_ref from core.entity where id = $1`, [e.data.parentId])).rows[0] as { acl_ref: string | null } | undefined;
      aclRef = p?.acl_ref ?? null;
      if (aclRef) audience = null;
    }
    if (aclRef) {
      if (audience !== null) throw new KolesError('bad_input', `${e.type} ${e.id}: an entity seen through a root (aclRef) has no audience of its own`);
      if (aclRef === e.id) throw new KolesError('bad_input', `${e.type} ${e.id} cannot be its own root`);
      if (aclRef !== prev?.acl_ref) {
        const root = (await tx.query(`select id, acl_ref from core.entity where id = $1`, [aclRef])).rows[0] as { id: string; acl_ref: string | null } | undefined;
        if (!root) throw new KolesError('bad_input', `${e.type} ${e.id}: its root ${aclRef} is not an entity of this space`);
        aclRef = root.acl_ref ?? root.id;
        if (aclRef === e.id) throw new KolesError('bad_input', `${e.type} ${e.id} cannot be its own root`);
        if (prev && (await tx.query(`select 1 from core.entity where acl_ref = $1 limit 1`, [e.id])).rowCount) {
          throw new KolesError('bad_input', `${e.type} ${e.id} is the root of other entities and cannot take a root itself`);
        }
      }
    }
    if (e.classAudience !== undefined) checkClassAudience(e.type, e.id, e.classAudience);
    if (e.ownerId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(e.ownerId)) throw new KolesError('bad_input', `${e.type} ${e.id}: ownerId is an account id`);
    const classAudience = e.classAudience !== undefined ? e.classAudience : prev ? prev.class_audience : null;
    return { ownerId, aclRef, audience, classAudience: classAudience == null ? null : JSON.stringify(classAudience) };
  }

  /** The runs of `core.field.reclass` this process started after a class change (`kickReclass`); tests await it. */
  reclassing: Promise<unknown> = Promise.resolve();

  /**
   * Start `core.field.reclass` for one space now, without waiting for it (ADR 0018 §5: the class takes effect without a
   * restart; the minute cron is the backstop). Runs one after another in this process; a failure is logged.
   */
  kickReclass(tenantId: string): void {
    this.reclassing = this.reclassing
      .then(() => this.runCoreJob('field.reclass', { tenantId }))
      .catch((e: unknown) => console.error(`[job] core.field.reclass kick failed in tenant ${tenantId}:`, e));
  }

  /** The effective field classes of the transaction's space (ADR 0018 §5); core role afterwards. */
  fieldClasses(tx: Tx, types?: string[]): Promise<FieldClasses> {
    return fieldClassesIn(this, tx, types);
  }

  /** The actor's role in the transaction's tenant; null = not a member. */
  async roleOf(tx: Tx, actorId: string): Promise<Role | null> {
    await as(tx, CORE_ROLE);
    const row = (await tx.query(`select role from core.membership where account_id = $1`, [actorId])).rows[0];
    return (row?.role as Role) ?? null;
  }

  /** Network transport: same request, other process. Identity travels with it; the host re-runs every check. */
  private async forward(r: RemoteModule, req: ExecuteRequest, t0: number): Promise<ExecuteResult> {
    const res = await fetch(`${r.url}/internal/commands/${encodeURIComponent(req.command)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-koles-internal': this.secret! },
      body: JSON.stringify({ ...req, key: req.key ?? randomUUID() }),
    });
    const body = (await res.json()) as ExecuteResult & { error?: { code: KolesError['code']; message: string; details?: unknown } };
    if (!res.ok) throw new KolesError(body.error?.code ?? 'conflict', body.error?.message ?? `remote ${res.status}`, body.error?.details);
    if (body.seq !== null) this.onOutbox?.();
    return { ...body, ms: performance.now() - t0 };
  }

  get internalEnabled() {
    return this.secret !== null;
  }

  checkInternal(secret: string | undefined) {
    if (!secret || !this.secret) return false;
    return timingSafeEqual(digest(secret), digest(this.secret));
  }

  /* ---------------------------------------------------------------- queries */

  async query(req: Omit<ExecuteRequest, 'key' | 'source'>): Promise<unknown> {
    const moduleName = this.queryOwner.get(req.command);
    if (!moduleName) throw new KolesError('unknown_command', `unknown query ${req.command}`);
    const d = this.modules.get(moduleName)!;
    if (d.remote) {
      if (req.grant) await this.db.tx(req.tenantId, req.actorId, (tx) => this.allowQuery(tx, d.json, req), req.grant.modules);
      const res = await fetch(`${d.remote.url}/internal/queries/${encodeURIComponent(req.command)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-koles-internal': this.secret! },
        body: JSON.stringify(req),
      });
      const body = (await res.json()) as { result: unknown; error?: { code: KolesError['code']; message: string } };
      if (!res.ok) throw new KolesError(body.error?.code ?? 'conflict', body.error?.message ?? `remote ${res.status}`);
      return body.result;
    }
    const def = d.local.queries![req.command]!;
    return this.db.tx(req.tenantId, req.actorId, async (tx) => {
      const role = await this.allowQuery(tx, d.json, req);
      // After the rights: a refusal of the input describes the query's schema.
      const parsed = def.input.safeParse(req.input);
      if (!parsed.success) throw new KolesError('bad_input', `invalid input for ${req.command}`, z.treeifyError(parsed.error));
      await as(tx, moduleRole(moduleName));
      const member = role !== 'guest'; // the members marker of an audience (ADR 0019 §1)
      const result = await def.handler(
        { tenantId: req.tenantId, actorId: req.actorId, db: drizzle({ client: tx }), canSee: (a) => visible(a, req.actorId, member), timeZoneOf: (id) => timeZoneOf(tx, id), ...directoryOf(this, tx, moduleName) },
        parsed.data,
      );
      // The query API gives objects with the fields the caller may not read cut (ADR 0014 §3, ADR 0018 §5).
      return redactQueryResult(this, tx, moduleName, req.actorId, result);
    }, req.grant?.modules);
  }

  /** Whether the actor may ask this query: a member, the module on, the query's action held (`QueryDef.action`), a token's scope. */
  private async allowQuery(tx: Tx, m: ManifestJson, req: Omit<ExecuteRequest, 'key' | 'source'>): Promise<Role> {
    const role = await this.roleOf(tx, req.actorId);
    if (!role) throw new KolesError('forbidden', 'not a member of this space');
    if (!(await this.enabledModules(tx)).has(m.name)) throw new KolesError('module_disabled', `module ${m.name} is not enabled`);
    const { action } = m.queries[req.command]!;
    if (action !== undefined && action !== '*' && !(await holdsAction(this, tx, m.name, m.permissions.roles, role, req.actorId, action))) throw new KolesError('forbidden', `${role} may not ${action}`);
    if (req.grant && (action === undefined || !req.grant.scopes.includes('read'))) throw new KolesError('forbidden', `this token may not ${req.command}`);
    return role;
  }

  /* ---------------------------------------------------------------- events */

  /**
   * Run a delivered event through the local subscriber: each resulting command gets a key derived from the event → idempotent.
   * The commands run as the event's actor; an event the system actor caused (a job) keeps its internal entry point.
   */
  async consume(module: string, event: DomainEvent) {
    const d = this.modules.get(module);
    const sub = d?.local?.subscribes?.[event.name];
    if (!sub) return 0;
    const cmds = await sub(event);
    let i = 0;
    for (const c of cmds) {
      if (this.commandOwner.get(c.command) !== module) throw new Error(`${module} subscriber may only run its own commands, got ${c.command}`);
      await this.run({ tenantId: event.tenantId, actorId: event.actorId, source: 'event', command: c.command, input: c.input, key: `evt:${event.id}:${module}:${i++}` }, { system: event.actorId === SYSTEM_ACTOR_ID });
    }
    return cmds.length;
  }
}

/**
 * A member's IANA time zone (ADR 0017 §2) through core.time_zone_of (0013_system_actor): a SECURITY DEFINER function, so
 * the module's role reads one field of a member of the current space and nothing else of core.account; 'UTC' when unset.
 */
/**
 * `ctx.members()` / `ctx.member(id)` (ADR 0020 §2): the directory of the current space through core.member_directory
 * (0030_member_directory) — id, name, role, time zone; never the email — under the module's role. D64: plus the groups of
 * THIS module each member is in, read by the core (`groupsOf`, its own role: a module's role still never reads
 * core.group_member) and filtered to `<module>.` — never another module's. Read once per command or query (cached); each
 * call gets its own copies; the module's role is back when it returns.
 */
function directoryOf(k: Kernel, tx: Tx, module: string): { members(): Promise<MemberInfo[]>; member(accountId: string): Promise<MemberInfo | null> } {
  let cached: Promise<MemberInfo[]> | undefined;
  const load = async (): Promise<MemberInfo[]> => {
    const rows = (await tx.query(`select id, name, role, time_zone as "timeZone" from core.member_directory()`)).rows as Array<Omit<MemberInfo, 'groups'>>;
    const groups = await groupsOf(k, tx, rows.map((r) => r.id));
    await as(tx, moduleRole(module));
    const own = `${module}.`;
    return rows.map((r) => ({ ...r, groups: [...(groups.get(r.id) ?? [])].filter((g) => g.startsWith(own)).toSorted() }));
  };
  const all = () => (cached ??= load());
  return {
    members: async () => (await all()).map((m) => ({ ...m, groups: [...m.groups] })),
    member: async (accountId) => {
      const m = (await all()).find((x) => x.id === accountId);
      return m ? { ...m, groups: [...m.groups] } : null;
    },
  };
}

async function timeZoneOf(tx: Tx, accountId: string): Promise<string> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) return 'UTC'; // a bad id must not abort the transaction
  return (await tx.query(`select core.time_zone_of($1::uuid) as tz`, [accountId])).rows[0].tz as string;
}

/**
 * The read rule of the graph: `audience` null = every member of the tenant, otherwise the listed people — and, when it holds
 * the members marker (ADR 0019 §1), every member whose role is not `guest` (`member`: the actor is one, now).
 */
export function visible(audience: string[] | null | undefined, actorId: string, member = false) {
  return audience == null || audience.includes(actorId) || (member && audience.includes(AUDIENCE_MEMBERS));
}

/**
 * The actor is a member of the current space whose role is not `guest` (ADR 0019 §1), as SQL — `core.member_not_guest`
 * (0028_members_audience_security: a module's role runs this rule too, and never reads core.membership). Wrapped in a
 * scalar subquery: with a bind placeholder for the actor it does not correlate with the row, so Postgres calls it once per
 * query (an InitPlan); with a column (`m.account_id`) — once per row.
 */
export function memberSql(actor: string): string {
  return `(select core.member_not_guest(${actor}))`;
}

/** `visible()` of one audience column as SQL: null, listed, or the members marker for a member. */
export function audienceSql(actor: string, audience: string): string {
  return `(${audience} is null or ${actor} = any(${audience}) or ('${AUDIENCE_MEMBERS}'::uuid = any(${audience}) and ${memberSql(actor)}))`;
}

/**
 * `visible()` as an SQL predicate over core.entity — the one filter bootstrap, pages, search, AI context and files share.
 * `actor` is a bind placeholder; `audience` the audience column (`e.audience`), its root column next to it (`e.acl_ref`).
 * An entity with a root of visibility (ADR 0018 §1) is visible when its root is live and visible — read through the root
 * now, never copied onto the child. The root's columns are renamed inside the subquery, so an unqualified `acl_ref` of the
 * outer query cannot bind to the root's row. The members marker (ADR 0019 §1) is read against the actor's role now.
 *
 * `roots` — a query over many children of few roots (search: a thousand messages of three rooms) may check each root once
 * instead of once per row: it names a relation whose `root_id` column lists the roots already found visible by this same
 * predicate over the root id (`visibleSql(actor, 'null::uuid[]', '<root id>')`), and the child is visible when its root is
 * in it.
 */
export function visibleSql(actor: string, audience = 'audience', aclRef?: string, roots?: string): string {
  const root = aclRef ?? audience.replace(/audience$/, 'acl_ref');
  const viaRoot = roots
    ? `${root} in (select root_id from ${roots})`
    : `exists (select 1 from (select id as root_id, audience as root_audience, deleted_at as root_deleted from core.entity) root
      where root.root_id = ${root} and root.root_deleted is null and ${audienceSql(actor, 'root.root_audience')})`;
  const base = `(case when ${root} is null then ${audienceSql(actor, audience)}
    else ${viaRoot} end)`;
  // Over core.entity's own columns (no explicit root column given): a derived entity — an inbox item — is also only as
  // visible as its subject (ADR 0018 §3). A caller that names its columns itself (search's candidates) adds `derivedSql`.
  const own = aclRef === undefined ? /^((?:[a-z_][a-z0-9_]*\.)?)audience$/.exec(audience) : null;
  return own ? `(${base} and ${derivedSql(actor, own[1])})` : base;
}

const maxSeq = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

const sameAudience = (a: string[] | null, b: string[] | null) => (a == null || b == null ? a == b : a.length === b.length && a.every((x) => b.includes(x)));

/**
 * Whether an entity's module is enabled for the tenant. A core-owned entity (a file, a discussion, a message) belongs to the
 * module named by `data.parentModule` (the file's parent's, the discussion's object's or owner's): disabling the module hides
 * them as well. Without one (`core`, or none) it belongs to no module and is always on.
 */
export function inModules(enabled: ReadonlySet<string>, module: string, data: Record<string, unknown> | null | undefined) {
  if (enabled.has(module)) return true;
  if (module !== 'core') return false;
  // A core entity of no module (a core-owned discussion and its messages, ADR 0018 §2) is always on.
  const parent = data?.parentModule;
  return parent == null || parent === 'core' || (typeof parent === 'string' && enabled.has(parent));
}

/** `inModules()` as an SQL predicate over core.entity; `enabled` is a bind placeholder of a text[]. */
export function modulesSql(enabled: string, alias = '') {
  return `(${alias}module = any(${enabled}) or (${alias}module = 'core' and coalesce(${alias}data->>'parentModule', 'core') = any(array_append(${enabled}::text[], 'core'))))`;
}
