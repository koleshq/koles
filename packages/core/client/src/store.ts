/**
 * Client sync store (ADR 0004, Q2): server truth + local copy of the working set + optimistic commands.
 *
 *   visible = base (confirmed by the server, persisted in IndexedDB) ⊕ pending commands' predictions
 *
 * A command is applied locally at once (the module's predictor), sent with an idempotency key, and its
 * prediction is dropped when the sync stream reaches the command's seq — so there is no flicker between
 * "optimistic" and "confirmed". A rejected command simply disappears from `pending`, which rolls it back.
 * Network failures keep the command queued and it is resent (same key) when the connection returns.
 *
 * A batch (`runBatch`, ADR 0017 §4) is ONE queue item of several commands: all predictions at once, one
 * `POST /v1/batch` with the client's txId (a resend replays, never runs twice), one rollback, one `undo`.
 * The cache carries the space's data epoch: a cache of another life of the data is dropped, not synced on.
 *
 * A step may name the version its text was made from (`expectedVersion`, docs/concurrent-edits.md). When the server refuses
 * such a step, whatever the reason, the person's text is not rolled back into nothing: it is kept (`keptEdit`) until they
 * choose — text-edit.tsx shows both. Kept texts are written to the device at once, each on its own, not with the cache.
 */
import { openDB, type IDBPDatabase, type IDBPObjectStore } from 'idb';
import { DISCUSSION_PREDICTORS } from './discussion/predictors.ts';
import { LiveChannel } from './live.ts';
import { newId } from './ids.ts';
import { INBOX_PREDICTORS } from './inbox-model.ts';

/**
 * The members marker of an audience (ADR 0019 §1; `AUDIENCE_MEMBERS` of `@koles/core`, the same id): in an `audience` list it
 * stands for every member of the space who is not a guest. The server applies it; the client needs it only to know who is
 * in an audience it shows (mention candidates, “who sees this”).
 */
export const AUDIENCE_MEMBERS = '00000000-0000-4000-8000-000000000002';

export interface ClientEntity {
  id: string;
  type: string;
  module: string;
  title: string;
  state: string;
  data: Record<string, unknown>;
  version: number;
  /** Root of visibility (ADR 0018 §1), when set: the entity leaves the cache when the root is narrowed. */
  aclRef?: string;
}

/** One audited read of restricted fields (ADR 0021): who, which fields of which object, when, through what — never a value. */
export interface FieldRead {
  id: string;
  entityId: string;
  type: string;
  actorId: string;
  fields: string[];
  channel: 'ui' | 'api' | 'ai' | 'export';
  at: string;
}

/** A relation between two entities (ADR 0018 §1); the server sends only those whose both ends the person sees. */
export interface ClientRelation {
  id: string;
  type: string;
  fromId: string;
  toId: string;
  meta: Record<string, unknown> | null;
  createdBy: string;
  createdAt: string;
}

/**
 * One record of the stream: an entity upsert / delete; a relation `link` / `unlink`; `acl` — a root of visibility was
 * `widened` (page its children again) or `narrowed` (drop every entity held with that root).
 */
export type Change =
  | { seq: number; op: 'upsert'; entity: ClientEntity }
  | { seq: number; op: 'delete'; id: string; type: string }
  | { seq: number; op: 'link'; relation: ClientRelation }
  | { seq: number; op: 'unlink'; id: string; type: string }
  | { seq: number; op: 'acl'; change: 'widened' | 'narrowed'; rootId: string };

/**
 * A slice of entities read in pages (ADR 0018 §1) — the history of a lazy type, a root's children, a thread
 * (`data.parentId`). At least one field.
 */
export interface PageQuery {
  type?: string;
  aclRef?: string;
  parent?: string;
}

/** What the store holds of one page query: the ids in the server's order (newest first) and where the next page starts. */
export interface PageState {
  /** Loaded pages, newest first. */
  ids: string[];
  /**
   * Entities of the slice that arrived through the stream after the first page and are newer than its top, newest first.
   * An older one the stream brings (a catch-up after a reload, an edit of an old row) is not "new": the slice holds it only
   * when its page loads.
   */
  head: string[];
  /** The cursor of the next (older) page; null — everything is loaded. */
  next: string | null;
  /** At least the first page came. */
  loaded: boolean;
  error?: string;
}

/** The identity of a page query (field order does not matter). */
export const pageKey = (q: PageQuery) => JSON.stringify([q.type ?? null, q.aclRef ?? null, q.parent ?? null]);
const matches = (q: PageQuery, e: ClientEntity) => (!q.type || e.type === q.type) && (!q.aclRef || e.aclRef === q.aclRef) && (!q.parent || e.data.parentId === q.parent);

/**
 * An entity's place in the server's page order (`GET /v1/entities/page`: newest first by (created_at, id)). The store sees
 * created_at as `data.createdAt` — the core's lazy types (messages, files) carry it; without it the place is unknown.
 */
type OrderKey = { at: string; id: string };
const orderKey = (e: ClientEntity | undefined): OrderKey | null => {
  const at = e?.data.createdAt;
  const t = typeof at === 'string' ? Date.parse(at) : Number.NaN;
  return e && !Number.isNaN(t) ? { at: new Date(t).toISOString(), id: e.id } : null;
};
/** `a` comes before `b` in a page (newer): later created_at, then the larger id — the server's `order by created_at desc, id desc`. */
const newer = (a: OrderKey, b: OrderKey) => a.at > b.at || (a.at === b.at && a.id > b.id);

/** Structural equality of two snapshots (JSON values): a re-run prediction that draws the same entity is no change. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}
const sameEntity = (a: ClientEntity, b: ClientEntity) => a.version === b.version && a.type === b.type && same(a, b);
export type Patch = { op: 'upsert'; entity: ClientEntity } | { op: 'delete'; id: string };

export interface PredictContext {
  get(id: string): ClientEntity | undefined;
  actorId: string;
  now: string;
}
export type Predictor = (input: any, ctx: PredictContext) => Patch[];

/** One command of a batch. */
export interface BatchStep {
  command: string;
  input: unknown;
  /** The version of the object (`input.id`) the change was made from: `SyncStore.versionOf`. */
  expectedVersion?: number;
}

/** What a 409 `version_conflict` says (`VersionConflict` of `@koles/core`). */
interface VersionConflict {
  id: string;
  currentVersion: number;
  fields: string[];
  current: Record<string, unknown>;
}

/** A text a person wrote that is not on the server — someone changed it meanwhile, or it was refused — waiting here for their choice. */
export interface KeptEdit {
  id: string;
  field: string;
  text: string;
  at: number;
  /** The title of the object, to name it when it is gone. */
  of?: string;
  /** The text on the server when it refused this one; the sync stream may bring it only a moment later. */
  theirs?: { text: string; version: number };
  /** The server's word, when it refused the text for another reason than someone's newer one. */
  refused?: string;
  /** The version a refused text was made from. Saved again with it, the text does not go over what someone wrote since. */
  version?: number;
  /** The open editor this is a copy of, in case the page goes away: not a second text beside the one in it. */
  by?: string;
}

const keptKey = (id: string, field: string) => `${id} ${field}`;
/** Where 0.6.0 had kept texts: in the cache, each under this and its key. */
const OLD_KEPT = 'kept:';
const openKv = (name: string) => openDB(name, 1, { upgrade: (db) => db.createObjectStore('kv') });

/** What a person is told when a text of theirs was kept. */
export const NOT_SAVED = 'Not saved yet: someone else changed this text. Yours is kept: open it and choose which one stays.';
const notSaved = (code: string, message: string) => (code === 'version_conflict' ? NOT_SAVED : `Not saved: ${message}. Your text is kept.`);

export interface Pending {
  /** Idempotency key; for a batch — its txId. */
  key: string;
  /** Absent in caches written before batches existed = 'command'. */
  kind?: 'command' | 'batch' | 'undo';
  /** The command; `core.batch` / `core.undo` for the other kinds. */
  command: string;
  /** The command's input; a batch: `{ steps }`; an undo: `{ txId }`. */
  input: unknown;
  at: number;
  status: 'queued' | 'sent' | 'acked';
  ackSeq?: number | null;
}

/** A batch has at most this many steps (the server's MAX_BATCH_STEPS); split bigger actions with `chunk`. */
export const MAX_BATCH_STEPS = 100;

/** `xs` in pieces of at most `size` — for a bulk action over more objects than one batch takes. */
export function chunk<T>(xs: readonly T[], size = MAX_BATCH_STEPS): T[][] {
  if (!(size >= 1)) throw new RangeError('chunk size must be at least 1');
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** What `runBatch` resolves with once the server applied the batch. */
export interface BatchDone {
  txId: string;
  results: unknown[];
  seq: number | null;
  /** A resend of a batch the server had already applied: nothing ran twice. */
  replayed?: boolean;
}

/** `runBatch` returns at once: the txId (for undo) plus the promise of the server's answer. */
export type BatchHandle = Promise<BatchDone> & { readonly txId: string };

export interface UndoEntry {
  id: string;
  type: string;
  title: string;
}

/** The result of `undo(txId)` — also of `POST /v1/undo`. */
export interface UndoResult {
  txId: string;
  /** The undo's own command transaction; null when the batch never left the device (it was just dropped). */
  undoTxId: string | null;
  undone: UndoEntry[];
  /** Objects left as they are, with why: changed by someone after the batch, or no inverse command. */
  conflicts: Array<UndoEntry & { reason: string }>;
  seq?: number | null;
}

export interface Metrics {
  lastOptimisticMs: number | null;
  lastServerMs: number | null;
  lastRoundTripMs: number | null;
  serverSamples: number[];
}

export type ConnState = 'connecting' | 'online' | 'offline';

/** Who works where: the account (its session is the cookie) in one space (its slug goes into `x-koles-space`). */
export interface Session {
  accountId: string;
  tenantId: string;
  /** Space slug, e.g. `acme` or `p-alex`. */
  space: string;
}

export const SPACE_HEADER = 'x-koles-space';
/** Which signed-in account of the device a request acts as (a tab keeps the account its space opened with). */
export const ACCOUNT_HEADER = 'x-koles-account';

/** A server refusal with its code (`unauthenticated`, `not_a_member`, `forbidden`, …). */
export class ApiError extends Error {
  /** A refused command had a text in it, and the text is kept (`SyncStore.keptEdit`): what to tell the person. */
  kept?: string;
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Local cache of one account × one space (ADR 0012 §6, grill M9). */
export const cacheName = (accountId: string, tenantId: string) => `koles:${accountId}:${tenantId}`;

/** JSON over HTTP with the session cookie; `space` adds the space header. */
export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { space?: string; account?: string; baseUrl?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
  if (opts.space) headers[SPACE_HEADER] = opts.space;
  if (opts.account) headers[ACCOUNT_HEADER] = opts.account;
  const res = await fetch(`${opts.baseUrl ?? ''}${path}`, { method, headers, credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body), signal: opts.signal });
  const j = (await res.json().catch(() => ({}))) as T & { message?: unknown; error?: { code?: string; message?: string; details?: unknown } };
  const plain = typeof j?.message === 'string' ? j.message : undefined; // the sign-in endpoints answer `{ message }`
  if (!res.ok) throw new ApiError(res.status, j.error?.code ?? `http_${res.status}`, j.error?.message ?? plain ?? `HTTP ${res.status}`, j.error?.details);
  return j;
}

type Listener = () => void;

/** How long an undo waits for the sync stream to bring its changes before it resolves anyway (offline stream). */
const UNDO_SYNC_WAIT_MS = 5000;

/** Predictions of the core's own commands (the module ones come with each client module). */
const CORE_PREDICTORS: Record<string, Predictor> = {
  'core.file.delete': (i: { id: string }) => [{ op: 'delete', id: i.id }],
  ...DISCUSSION_PREDICTORS,
  ...INBOX_PREDICTORS,
};

type Waiter = { resolve: (v: any) => void; reject: (e: unknown) => void };

const idOf = (st: BatchStep): string | undefined => (st.input as { id?: string } | null)?.id;
/** Which fields of which object a step writes: two edits of the same ones follow each other. */
const editKey = (st: BatchStep) => `${st.command} ${idOf(st)} ${Object.keys((st.input as object | null) ?? {}).toSorted().join()}`;

/** Is this the text the step sends? An editor trims what it sends. */
const carries = (st: BatchStep, e: KeptEdit) => {
  const sent = idOf(st) === e.id ? (st.input as Record<string, unknown>)[e.field] : undefined;
  return typeof sent === 'string' && sent.trim() === e.text.trim();
};
const stepsOf = (p: Pending): BatchStep[] => (p.kind === 'batch' ? (p.input as { steps: BatchStep[] }).steps : p.kind === 'undo' ? [] : [{ command: p.command, input: p.input }]);

export class SyncStore {
  private base = new Map<string, ClientEntity>();
  /** Relations the server sent (bootstrap, stream, pages), by id. */
  private relations = new Map<string, ClientRelation>();
  /** Page queries by `pageKey`: what is loaded of each slice. Cached with the rest — not guaranteed complete offline. */
  private pages = new Map<string, { query: PageQuery; state: PageState }>();
  private pageLoads = new Map<string, Promise<PageState>>();
  /** The request each slice waits for: an answer to a request that was superseded (the slice was reset) does not touch it. */
  private pageTokens = new Map<string, object>();
  /** Page queries a screen shows now (`watchPage`): they reload by themselves when their root is widened. */
  private watched = new Map<string, number>();
  /*
   * What the person sees (`visible()`: the confirmed entities with the pending predictions laid over them) is kept
   * materialised and brought up to date by what changed — not rebuilt from the whole store on every change (the
   * optimistic path of one command is O(changed entities)). `dirty` — confirmed ids changed since the last refresh
   * ('all' after a snapshot or a cache load); `overlay` — the predictions of the queue, by id (null: predicted deleted).
   */
  private vis = new Map<string, ClientEntity>();
  private byType = new Map<string, Map<string, ClientEntity>>();
  private typeLists = new Map<string, ClientEntity[]>();
  private typeVer = new Map<string, number>();
  private overlay = new Map<string, ClientEntity | null>();
  private dirty: Set<string> | 'all' = new Set();
  /** The queue as the overlay last saw it (tests and old callers push to `pending` directly). */
  private overlayOf: { list: Pending[]; length: number } = { list: [], length: 0 };
  private predictorsChanged = false;
  /** A predictor that reads the store (`visible()`) while the queue is being predicted sees the last refreshed state. */
  private predicting = false;
  private relVer = 0;
  private relationIndexCache: Map<string, ClientRelation[]> | null = null;
  /** Small values of this account × space kept next to the cache (drafts); in memory until IndexedDB is open. */
  private local = new Map<string, unknown>();
  cursor = 0;
  /** The server's data epoch this cache belongs to (null: not known yet — an old cache). */
  epoch: string | null = null;
  /** Answers awaited by `runBatch` / `undo` callers, by queue key (they do not survive a reload; the queue does). */
  private waiters = new Map<string, Waiter>();
  pending: Pending[] = [];
  conn: ConnState = 'connecting';
  /** What goes over the socket besides snapshots: texts people write together (ADR 0030). */
  readonly live = new LiveChannel();
  errors: Array<{ at: number; command: string; message: string; /** The text was not saved but is not lost either (`keptEdit`): what to tell the person. */ kept?: string }> = [];
  private kept = new Map<string, KeptEdit>();
  /**
   * Kept texts that were sent again, no longer on the screen. Each stays on the device until the server has accepted it: the
   * queue with the command gets there only with the whole cache, and when the device is full it does not.
   */
  private resent = new Map<string, KeptEdit>();
  /** Kept texts of 0.6.0 that are still in the cache (`readKept`). */
  private unmoved = new Set<string>();
  /** What the stream brings while a snapshot is on its way: a list for each snapshot asked for. */
  private tails = new Set<Array<{ cursor: number; changes: Change[] }>>();
  /**
   * The versions this tab's own changes made, by object, and by the fields they wrote (`editKey`): an edit made on top of
   * them, before their answer or the stream was here, could not name them.
   */
  private ownVersions = new Map<string, Set<number>>();
  private ownEdits = new Map<string, number>();
  metrics: Metrics = { lastOptimisticMs: null, lastServerMs: null, lastRoundTripMs: null, serverSamples: [] };
  lastRemoteChangeAt: number | null = null;
  private predictors: Record<string, Predictor> = { ...CORE_PREDICTORS };
  private listeners = new Set<Listener>();
  private version = 0;
  private idb?: IDBPDatabase;
  /**
   * Kept texts, a key for each, so that two tabs do not write over each other's. In a database of their own: in the cache's
   * a text would wait until the whole cache is written, and a page closed meanwhile would take it along.
   */
  private keptDb?: IDBPDatabase;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private flushing = false;

  constructor(
    readonly session: Session,
    private readonly baseUrl = '',
  ) {}

  /* ------------------------------------------------------------ subscription */

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getVersion = () => this.version;
  /** Bumps whenever an entity of `type` changes in `visible()` — for readers of one type (`useEntities`). */
  typeVersion = (type: string) => {
    this.refresh();
    return this.typeVer.get(type) ?? 0;
  };
  /** Bumps whenever a relation arrives or leaves. */
  relationsVersion = () => this.relVer;
  private emit() {
    this.version++;
    for (const l of this.listeners) l();
    this.scheduleSave();
  }

  registerPredictors(p: Record<string, Predictor>) {
    Object.assign(this.predictors, p);
    this.predictorsChanged = true;
    this.emit();
  }

  /* ------------------------------------------------------------ reading */

  /**
   * Every entity the person sees — the confirmed ones with the queue's predictions laid over them. The same map is kept
   * up to date in place (read it within one render; `typeVersion` / `getVersion` tell that it changed).
   */
  visible(): Map<string, ClientEntity> {
    this.refresh();
    return this.vis;
  }

  /** The visible entities of one type, in store order; the same array until an entity of the type changes. */
  entitiesOf(type: string): ClientEntity[] {
    this.refresh();
    let list = this.typeLists.get(type);
    if (!list) {
      list = [...(this.byType.get(type)?.values() ?? [])];
      this.typeLists.set(type, list);
    }
    return list;
  }

  /** The predictions of the queue, by id: re-run over the confirmed state (cheap: the queue is short). */
  private predict(): Map<string, ClientEntity | null> {
    const out = new Map<string, ClientEntity | null>();
    const get = (id: string) => (out.has(id) ? (out.get(id) ?? undefined) : this.base.get(id));
    for (const p of this.pending) {
      // the command's own moment: a prediction re-run later draws the same entity (no false change)
      const ctx: PredictContext = { get, actorId: this.session.accountId, now: new Date(p.at).toISOString() };
      for (const st of stepsOf(p)) {
        const predict = this.predictors[st.command];
        if (!predict) continue;
        try {
          for (const patch of predict(st.input, ctx)) {
            if (patch.op === 'upsert') out.set(patch.entity.id, patch.entity);
            else out.set(patch.id, null);
          }
        } catch {
          /* a prediction that no longer applies is just skipped; the server decides */
        }
      }
    }
    return out;
  }

  /**
   * Bring `vis` (and the per-type indexes) up to what changed since the last read: first the confirmed changes, then the
   * queue's predictions over them (a predictor that reads the store meanwhile sees the confirmed state brought up to date).
   */
  private refresh() {
    const queueMoved = this.overlayOf.list !== this.pending || this.overlayOf.length !== this.pending.length || this.predictorsChanged;
    const dirty = this.dirty;
    const confirmed = dirty === 'all' || dirty.size > 0;
    if (this.predicting || (!queueMoved && !confirmed)) return;
    const prevOverlay = this.overlay;
    this.dirty = new Set();
    this.overlayOf = { list: this.pending, length: this.pending.length };
    this.predictorsChanged = false;
    if (dirty === 'all') {
      const types = new Set(this.byType.keys());
      this.vis = new Map();
      this.byType = new Map();
      this.overlay = new Map();
      for (const [id, e] of this.base) this.place(id, e);
      for (const t of this.byType.keys()) types.add(t);
      for (const t of types) this.touchType(t);
    } else {
      for (const id of dirty) if (!prevOverlay.has(id)) this.show(id, this.base.get(id));
    }
    // predictions read the confirmed state: they are re-run when it or the queue changed (and there is a queue)
    if (!queueMoved && !(this.pending.length && confirmed)) return;
    this.predicting = true;
    let overlay: Map<string, ClientEntity | null>;
    try {
      overlay = this.predict();
    } finally {
      this.predicting = false;
    }
    const was = this.overlay;
    this.overlay = overlay;
    for (const id of was.keys()) if (!overlay.has(id)) this.show(id, this.base.get(id));
    for (const [id, e] of overlay) this.show(id, e ?? undefined);
  }

  /** What `id` looks like now (undefined: gone). An entity with the same content keeps its object and its place. */
  private show(id: string, next: ClientEntity | undefined) {
    const prev = this.vis.get(id);
    if (next === prev || (next && prev && sameEntity(prev, next))) return;
    if (next && prev && next.type === prev.type) {
      this.vis.set(id, next);
      this.byType.get(next.type)!.set(id, next);
      this.touchType(next.type);
      return;
    }
    if (prev) {
      this.vis.delete(id);
      this.byType.get(prev.type)?.delete(id);
      this.touchType(prev.type);
    }
    if (next) {
      this.place(id, next);
      this.touchType(next.type);
    }
  }

  private place(id: string, e: ClientEntity) {
    this.vis.set(id, e);
    let m = this.byType.get(e.type);
    if (!m) this.byType.set(e.type, (m = new Map()));
    m.set(id, e);
  }

  private touchType(type: string) {
    this.typeVer.set(type, (this.typeVer.get(type) ?? 0) + 1);
    this.typeLists.delete(type);
  }

  /** The confirmed state changed for these ids (or, without, for all of it). */
  private touch(id?: string) {
    if (id === undefined) this.dirty = 'all';
    else if (this.dirty !== 'all') this.dirty.add(id);
  }

  /** Relations changed: the index is rebuilt on the next read. */
  private touchRelations() {
    this.relVer++;
    this.relationIndexCache = null;
  }

  isPending(id: string) {
    return this.pending.some((p) => stepsOf(p).some((st) => (st.input as { id?: string } | null)?.id === id));
  }

  /**
   * A command about `id` has not been accepted by the server yet (queued or in flight): the server does not know the
   * entity in that shape — e.g. a note created a moment ago. Requests that name it outside the queue (an upload) wait.
   */
  isUnsent(id: string) {
    return this.pending.some((p) => p.status !== 'acked' && stepsOf(p).some((st) => (st.input as { id?: string } | null)?.id === id));
  }

  /* ------------------------------------------------------------ persistence */

  private dbName() {
    return cacheName(this.session.accountId, this.session.tenantId);
  }

  /** Instant start: render from IndexedDB before the network answers. Returns true if a cached copy existed. */
  async hydrate(): Promise<boolean> {
    // without the second one the app works too: a kept text is then only on the screen
    const [idb, keptDb] = await Promise.all([openKv(this.dbName()), openKv(`${this.dbName()}:kept`).catch(() => undefined)]);
    this.idb = idb;
    this.keptDb = keptDb;
    const saved = (await idb.get('kv', 'state')) as
      | { cursor: number; epoch?: string | null; entities: ClientEntity[]; pending: Pending[]; relations?: ClientRelation[]; pages?: Array<{ query: PageQuery; state: PageState }> }
      | undefined;
    await this.readKept(idb, (saved?.pending ?? []).flatMap(stepsOf));
    if (!saved) return false;
    this.cursor = saved.cursor;
    this.epoch = saved.epoch ?? null;
    this.base = new Map(saved.entities.map((e) => [e.id, e]));
    this.relations = new Map((saved.relations ?? []).map((r) => [r.id, r]));
    this.touch();
    this.touchRelations();
    this.pages = new Map((saved.pages ?? []).map((p) => [pageKey(p.query), { query: p.query, state: { ...p.state, error: undefined } }]));
    // a cache written before may hold older entities in a head: they wait for their page, as the stream's would
    for (const { state: st } of this.pages.values()) st.head = st.head.filter((id) => !this.base.has(id) || this.joinsHead(st, this.base.get(id)!));
    this.pending = saved.pending.map((p) => ({ ...p, status: p.status === 'acked' ? 'acked' : 'queued' }));
    this.emit();
    return true;
  }

  /**
   * The kept texts of this device. Those 0.6.0 had in the cache are moved, unless a later one is there; one that cannot be (the
   * device is full) is shown from where it is, and the app starts. A tab of 0.6.0 that is still open has its own copy: a text
   * let go there is asked about here once more.
   */
  private async readKept(idb: IDBPDatabase, queued: BatchStep[]) {
    const own = ((await this.keptDb?.getAll('kv').catch(() => [])) ?? []) as KeptEdit[];
    const found = new Map(own.map((e) => [keptKey(e.id, e.field), e]));
    for (const e of (await idb.getAll('kv', IDBKeyRange.bound(OLD_KEPT, `${OLD_KEPT}\uffff`))) as KeptEdit[]) {
      const key = keptKey(e.id, e.field);
      const there = found.get(key);
      const later = there !== undefined && there.at >= e.at;
      if (!later) found.set(key, e);
      if (later || (await this.writeKept((kv) => kv.put(e, key)))) await idb.delete('kv', OLD_KEPT + key).catch(() => undefined);
      else this.unmoved.add(key);
    }
    // sent again, and the command with it is still in the queue: the person has chosen already
    for (const [key, e] of found) (queued.some((st) => carries(st, e)) ? this.resent : this.kept).set(key, e);
  }

  private scheduleSave() {
    if (!this.idb) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.save();
    }, 250);
  }

  private save() {
    return this.idb?.put('kv', { cursor: this.cursor, epoch: this.epoch, entities: [...this.base.values()], pending: this.pending, relations: [...this.relations.values()], pages: [...this.pages.values()] }, 'state');
  }

  /**
   * The whole visible set from the server. A snapshot of another epoch than the cache's (the server's data was recreated
   * or restored) replaces the cache outright and forgets the confirmations of the old life; `reset` tells the caller
   * to re-open the stream from the new cursor. A snapshot is as old as its request: what the stream brought since is put
   * over it again — the server has sent it and will not send it twice.
   */
  async bootstrap(): Promise<{ reset: boolean }> {
    const [life, from] = [this.epoch, this.cursor];
    const tail: Array<{ cursor: number; changes: Change[] }> = [];
    this.tails.add(tail);
    const r = await this.http<{ epoch: string; cursor: number; entities: ClientEntity[]; relations?: ClientRelation[] }>('GET', '/v1/sync/bootstrap').finally(() => this.tails.delete(tail));
    // a journal that stands before where it was is another life too, as for the server's `reset`
    const reset = this.epoch !== null && (this.epoch !== r.epoch || (this.epoch === life && r.cursor < from));
    // a later snapshot has come before this one, with more than this one and the stream since hold
    if (!reset && this.epoch !== null && Math.max(r.cursor, ...tail.map((t) => t.cursor)) < this.cursor) return this.bootstrap();
    if (reset) this.forgetOldLife();
    // The bootstrap holds no lazy entity (ADR 0018 §1): what pages loaded is forgotten and the watched slices load again.
    this.base = new Map(r.entities.map((e) => [e.id, e]));
    this.relations = new Map((r.relations ?? []).map((x) => [x.id, x]));
    this.touch();
    this.touchRelations();
    this.pages = new Map();
    this.reloadWatched(() => true);
    this.cursor = r.cursor;
    this.epoch = r.epoch;
    for (const t of reset ? [] : tail) {
      this.absorb(t.changes.filter((c) => c.seq > r.cursor));
      this.cursor = Math.max(this.cursor, t.cursor);
    }
    this.settle();
    this.emit();
    await this.save(); // the new epoch is on disk at once: a reload never pairs it with the old entities
    return { reset };
  }

  /**
   * The server says this cache belongs to another life of its data (`reset` on hello: another epoch, or our cursor is
   * ahead of its journal). Wipe the cache of this account × space and take a full snapshot.
   */
  async resetCache() {
    this.base = new Map();
    this.relations = new Map();
    this.touch();
    this.touchRelations();
    this.pages = new Map();
    this.cursor = 0;
    this.epoch = null;
    this.forgetOldLife();
    this.emit();
    await this.save();
    await this.bootstrap();
  }

  /** Confirmed commands of the old life wait for a seq that means nothing now; unsent ones stay (the server re-checks them). */
  private forgetOldLife() {
    const old = this.pending.filter((p) => p.status === 'acked');
    this.pending = this.pending.filter((p) => p.status !== 'acked');
    for (const p of old) if (p.kind === 'undo') this.settleWaiter(p.key, 'resolve', (p as Pending & { result?: unknown }).result);
    // versions count anew; a text that waits for a choice is compared with whatever the server has now
    this.ownVersions.clear();
    this.ownEdits.clear();
    for (const { theirs: _, ...e } of this.kept.values()) this.putKept(e);
  }

  /* ------------------------------------------------------------ server → client */

  applyChanges(cursor: number, changes: Change[]) {
    for (const t of this.tails) t.push({ cursor, changes });
    this.absorb(changes);
    if (changes.length) this.lastRemoteChangeAt = Date.now();
    this.cursor = Math.max(this.cursor, cursor);
    this.settle();
    this.emit();
  }

  private absorb(changes: Change[]) {
    const reload: string[] = [];
    for (const c of changes) {
      if (c.op === 'upsert') {
        this.take(c.entity);
        for (const p of this.pages.values()) {
          const st = p.state;
          if (st.loaded && matches(p.query, c.entity) && !st.head.includes(c.entity.id) && !st.ids.includes(c.entity.id) && this.joinsHead(st, c.entity)) st.head.unshift(c.entity.id);
        }
      } else if (c.op === 'delete') {
        this.drop(c.id);
      } else if (c.op === 'link') {
        this.relations.set(c.relation.id, c.relation);
        this.touchRelations();
      } else if (c.op === 'unlink') {
        if (this.relations.delete(c.id)) this.touchRelations();
      } else if (c.op === 'acl') {
        // Narrowed: every entity held through the root goes (the eager ones also come as deletes). Widened: the lazy
        // children were never streamed to this person — the slices of that root load again.
        if (c.change === 'narrowed') for (const e of this.base.values()) if (e.aclRef === c.rootId) this.drop(e.id);
        reload.push(c.rootId);
      }
    }
    if (reload.length) this.reloadWatched((q) => !!q.aclRef && reload.includes(q.aclRef));
  }

  /**
   * Does an entity of the slice, not held in it yet, go to its head? While older pages remain, only when it is
   * newer than the top of the loaded pages in the server's page order: an older one belongs to a page not read yet and
   * comes with it (as the head it would be a duplicate row or a hole in the history). With every page loaded, it goes to
   * the head — no page is left to bring it. An entity or a top without `data.createdAt` has no known place: it goes to
   * the head, as before (a new entity must not be lost).
   */
  private joinsHead(st: PageState, e: ClientEntity): boolean {
    if (st.next === null) return true;
    const top = orderKey(this.base.get(st.ids[0] ?? ''));
    const k = orderKey(e);
    return !top || !k || newer(k, top);
  }

  /** A newer (or equal) version of an entity from the server replaces the held one. */
  private take(e: ClientEntity) {
    const cur = this.base.get(e.id);
    if (!cur || cur.version <= e.version) {
      this.base.set(e.id, e);
      this.touch(e.id);
    }
  }

  /** An entity leaves: with its relations and its place in the loaded pages. */
  private drop(id: string) {
    if (this.base.delete(id)) this.touch(id);
    const rels = this.relationIndex().get(id);
    if (rels) {
      for (const r of rels) this.relations.delete(r.id);
      this.touchRelations();
    }
    for (const p of this.pages.values()) {
      p.state.ids = p.state.ids.filter((x) => x !== id);
      p.state.head = p.state.head.filter((x) => x !== id);
    }
  }

  /* ------------------------------------------------------------ pages and relations (ADR 0018 §1) */

  /** Relations of an entity (either end), optionally of one type — only what the server sent, i.e. both ends visible. */
  relationsOf(entityId: string, type?: string): ClientRelation[] {
    const list = this.relationIndex().get(entityId) ?? [];
    return type ? list.filter((r) => r.type === type) : [...list];
  }

  /** Every relation the store holds, by each of its ends — for a screen that shows the relations of many entities at once. */
  relationIndex(): Map<string, ClientRelation[]> {
    if (this.relationIndexCache) return this.relationIndexCache;
    const out = new Map<string, ClientRelation[]>();
    for (const r of this.relations.values()) {
      for (const end of r.fromId === r.toId ? [r.fromId] : [r.fromId, r.toId]) {
        const list = out.get(end);
        if (list) list.push(r);
        else out.set(end, [r]);
      }
    }
    this.relationIndexCache = out;
    return out;
  }

  pageState(q: PageQuery): PageState | undefined {
    return this.pages.get(pageKey(q))?.state;
  }

  isPageLoading(q: PageQuery) {
    return this.pageLoads.has(pageKey(q));
  }

  /**
   * The entities of a slice as a screen shows them, newest first: the ones predicted by commands still on their way,
   * then those the stream brought after the first page, then the loaded pages. Entities are the visible ones (optimistic).
   */
  pageItems(q: PageQuery): ClientEntity[] {
    const st = this.pageState(q);
    const vis = this.visible();
    const listed = new Set([...(st?.head ?? []), ...(st?.ids ?? [])]);
    // what only the queue holds (not confirmed yet): the overlay, not the whole store
    const predicted = [...this.overlay.keys()].flatMap((id) => {
      const e = listed.has(id) || this.base.has(id) ? undefined : vis.get(id);
      return e && matches(q, e) ? [e] : [];
    });
    return [...predicted, ...[...listed].flatMap((id) => vis.get(id) ?? [])];
  }

  /**
   * Load the next (older) page of a slice — the first one when nothing is loaded — from `GET /v1/entities/page`. Its
   * entities and their relations join the store (and the cache); concurrent calls share one request. Resolves with the
   * slice's state; a failure is kept in `state.error` and rejects.
   */
  loadPage(q: PageQuery, opts: { limit?: number } = {}): Promise<PageState> {
    if (!q.type && !q.aclRef && !q.parent) throw new RangeError('a page needs type, aclRef or parent');
    const key = pageKey(q);
    const running = this.pageLoads.get(key);
    if (running) return running;
    const cur = this.pages.get(key) ?? { query: { ...q }, state: { ids: [], head: [], next: null, loaded: false } };
    if (cur.state.loaded && cur.state.next === null) return Promise.resolve(cur.state);
    const params = new URLSearchParams();
    if (q.type) params.set('type', q.type);
    if (q.aclRef) params.set('aclRef', q.aclRef);
    if (q.parent) params.set('parent', q.parent);
    if (cur.state.loaded && cur.state.next) params.set('before', cur.state.next);
    if (opts.limit) params.set('limit', String(opts.limit));
    const token = {};
    this.pageTokens.set(key, token);
    const run = this.http<{ entities: ClientEntity[]; relations: ClientRelation[]; next: string | null }>('GET', `/v1/entities/page?${params}`)
      .then(
        (r) => {
          for (const e of r.entities) this.take(e);
          for (const x of r.relations) this.relations.set(x.id, x);
          if (r.relations.length) this.touchRelations();
          if (this.pageTokens.get(key) !== token) return this.pages.get(key)?.state ?? cur.state; // reset meanwhile: the entities are news, the cursor is not
          const now = this.pages.get(key) ?? cur;
          const first = !now.state.loaded;
          const seen = new Set([...now.state.ids, ...now.state.head]);
          now.state = { ...now.state, ids: [...now.state.ids, ...r.entities.map((e) => e.id).filter((id) => !seen.has(id))], next: r.next, loaded: true, error: undefined };
          if (first) now.state.head = this.newerThanTop(q, now.state);
          this.pages.set(key, now);
          return now.state;
        },
        (e: unknown) => {
          if (this.pageTokens.get(key) === token) {
            cur.state = { ...cur.state, error: (e as Error).message };
            this.pages.set(key, cur);
          }
          throw e;
        },
      )
      .finally(() => {
        if (this.pageTokens.get(key) === token) {
          this.pageLoads.delete(key);
          this.pageTokens.delete(key);
        }
        this.emit();
      });
    this.pageLoads.set(key, run);
    this.bump();
    return run;
  }

  /**
   * The head of a slice whose first page has just come: what the stream brought while the page was on its way — held,
   * matching, newer than the page's top — newest first. Before the page the slice was not loaded, so the stream could not
   * place them; the server read the page before they were created, so it does not hold them either.
   */
  private newerThanTop(q: PageQuery, st: PageState): string[] {
    const top = orderKey(this.base.get(st.ids[0] ?? ''));
    if (!top) return st.head;
    const listed = new Set([...st.ids, ...st.head]);
    const late: Array<{ id: string; k: OrderKey }> = [];
    for (const e of this.base.values()) {
      if (listed.has(e.id) || !matches(q, e)) continue;
      const k = orderKey(e);
      if (k && newer(k, top)) late.push({ id: e.id, k });
    }
    if (!late.length) return st.head;
    return [...late.toSorted((a, b) => (newer(a.k, b.k) ? -1 : 1)).map((x) => x.id), ...st.head];
  }

  /** A screen shows this slice: its first page loads if needed, and it reloads when its root is widened. Returns the unwatch. */
  watchPage(q: PageQuery): () => void {
    const key = pageKey(q);
    this.watched.set(key, (this.watched.get(key) ?? 0) + 1);
    if (!this.pages.get(key)?.state.loaded) this.loadPage(q).catch(() => undefined);
    return () => {
      const n = (this.watched.get(key) ?? 1) - 1;
      if (n > 0) this.watched.set(key, n);
      else this.watched.delete(key);
    };
  }

  /** Forget the slices `which` selects and load the first page of the watched ones again. */
  private reloadWatched(which: (q: PageQuery) => boolean) {
    for (const [key, p] of this.pages) {
      if (!which(p.query)) continue;
      this.pages.delete(key);
      this.pageLoads.delete(key);
      this.pageTokens.delete(key);
    }
    for (const key of this.watched.keys()) {
      const [type, aclRef, parent] = JSON.parse(key) as [string | null, string | null, string | null];
      const q: PageQuery = { ...(type ? { type } : {}), ...(aclRef ? { aclRef } : {}), ...(parent ? { parent } : {}) };
      if (!which(q) || this.pages.has(key)) continue;
      this.pageLoads.delete(key);
      this.pageTokens.delete(key);
      queueMicrotask(() => void this.loadPage(q).catch(() => undefined));
    }
  }

  /** Drop predictions the confirmed state already contains; an undo resolves here — once its changes arrived. */
  private settle() {
    const done = this.pending.filter((p) => p.status === 'acked' && (p.ackSeq == null || p.ackSeq <= this.cursor));
    if (!done.length) return;
    this.pending = this.pending.filter((p) => !done.includes(p));
    for (const p of done) if (p.kind === 'undo') this.settleWaiter(p.key, 'resolve', (p as Pending & { result?: unknown }).result);
  }

  private settleWaiter(key: string, how: 'resolve' | 'reject', value: unknown) {
    const w = this.waiters.get(key);
    if (!w) return;
    this.waiters.delete(key);
    w[how](value);
  }

  /* ------------------------------------------------------------ client → server */

  run(command: string, input: unknown): string {
    const t0 = performance.now();
    const key = crypto.randomUUID();
    this.pending.push({ key, command, input, at: Date.now(), status: 'queued' });
    this.emit();
    requestAnimationFrame(() => {
      this.metrics.lastOptimisticMs = performance.now() - t0;
      this.bump();
    });
    void this.flush();
    return key;
  }

  /**
   * Several commands as one transaction (ADR 0017 §4): every step's prediction shows at once, the batch is one queue
   * item (persisted like `run`), sent as `POST /v1/batch {txId, steps}`; a refusal rolls back all of its predictions and
   * rejects with the server's error (which names the step). The txId is known at once — for `undo` and ⌘Z. More than
   * `MAX_BATCH_STEPS` steps throws here, before any prediction or request: split with `chunk`.
   */
  runBatch(steps: ReadonlyArray<BatchStep>, opts: { txId?: string } = {}): BatchHandle {
    if (!steps.length) throw new RangeError('a batch needs at least one step');
    if (steps.length > MAX_BATCH_STEPS) throw new RangeError(`a batch has at most ${MAX_BATCH_STEPS} steps (${steps.length}); split it with chunk()`);
    const txId = opts.txId ?? newId();
    if (this.pending.some((p) => p.key === txId)) throw new Error(`batch ${txId} is already queued`);
    const t0 = performance.now();
    const done = new Promise<BatchDone>((resolve, reject) => this.waiters.set(txId, { resolve, reject }));
    done.catch(() => undefined); // the refusal also reaches `errors` (the shell's toast); an unawaited batch is not an unhandled rejection
    this.pending.push({ key: txId, kind: 'batch', command: 'core.batch', input: { steps: steps.map((st) => ({ command: st.command, input: st.input, ...(st.expectedVersion && { expectedVersion: st.expectedVersion }) })) }, at: Date.now(), status: 'queued' });
    this.emit();
    requestAnimationFrame(() => {
      this.metrics.lastOptimisticMs = performance.now() - t0;
      this.bump();
    });
    void this.flush();
    return Object.assign(done, { txId });
  }

  /**
   * Undo a batch as one operation (ADR 0017 §4). Not sent yet → it just leaves the queue with its predictions, nothing
   * goes to the server. Otherwise `POST /v1/undo` joins the queue after it; the undo is not optimistic — this resolves
   * once the server answered and the sync stream brought its changes. Conflicts (changed by someone since, no inverse
   * command) are in the result for the person to see.
   */
  undo(txId: string): Promise<UndoResult> {
    const queued = this.pending.find((p) => p.key === txId && p.kind === 'batch');
    if (queued?.status === 'queued') {
      // What the batch's predictions touched — the objects that go back to how they were.
      const before = this.visible();
      const ctx: PredictContext = { get: (id) => before.get(id), actorId: this.session.accountId, now: new Date().toISOString() };
      const ids = new Set<string>();
      for (const st of stepsOf(queued)) {
        try {
          for (const patch of this.predictors[st.command]?.(st.input, ctx) ?? []) ids.add(patch.op === 'upsert' ? patch.entity.id : patch.id);
        } catch {
          /* nothing to name for a step that does not predict */
        }
      }
      const undone = [...ids].flatMap((id) => {
        const e = before.get(id) ?? this.base.get(id);
        return e ? [{ id, type: e.type, title: e.title }] : [];
      });
      this.pending = this.pending.filter((p) => p !== queued);
      for (const [key, e] of this.resentIn(queued)) {
        this.resent.delete(key);
        this.kept.set(key, e); // it waits for a choice again
      }
      this.emit();
      this.settleWaiter(txId, 'reject', new ApiError(0, 'undone', 'undone before it was sent'));
      return Promise.resolve({ txId, undoTxId: null, undone, conflicts: [] });
    }
    const key = crypto.randomUUID();
    const result = new Promise<UndoResult>((resolve, reject) => this.waiters.set(key, { resolve, reject }));
    this.pending.push({ key, kind: 'undo', command: 'core.undo', input: { txId }, at: Date.now(), status: 'queued' });
    this.emit();
    void this.flush();
    return result;
  }

  private bump() {
    this.version++;
    for (const l of this.listeners) l();
  }

  setConn(c: ConnState) {
    this.conn = c;
    this.bump();
    if (c === 'online') void this.flush();
  }

  /** Send queued commands in order. Stops at the first network failure (keeps order and the queue). */
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (;;) {
        const p = this.pending.find((x) => x.status === 'queued');
        if (!p) break;
        p.status = 'sent';
        const t0 = performance.now();
        const kind = p.kind ?? 'command';
        const [path, payload] = kind === 'batch' ? ['/v1/batch', { txId: p.key, steps: stepsOf(p).map((st) => this.afterOwn(st)) }] : kind === 'undo' ? ['/v1/undo', p.input] : [`/v1/commands/${p.command}`, { input: p.input }];
        let res: Response;
        try {
          res = await fetch(`${this.baseUrl}${path}`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json', [SPACE_HEADER]: this.session.space, [ACCOUNT_HEADER]: this.session.accountId, 'idempotency-key': p.key, 'x-koles-source': 'ui' },
            body: JSON.stringify(payload),
          });
        } catch {
          p.status = 'queued';
          if (this.conn === 'online') this.setConn('offline');
          break;
        }
        if (!this.pending.includes(p)) continue; // the cache was reset while this was in flight
        const body = (await res.json().catch(() => ({}))) as { seq?: number | null; ms?: number; error?: { code?: string; message: string; details?: unknown } } & Record<string, unknown>;
        if (!res.ok) {
          this.pending = this.pending.filter((x) => x !== p); // rollback = forget the prediction(s) — every step of a batch at once
          const refusal = new ApiError(res.status, body.error?.code ?? `http_${res.status}`, body.error?.message ?? `HTTP ${res.status}`, body.error?.details);
          if (this.keepRefused(p, refusal)) refusal.kept = notSaved(refusal.code, refusal.message);
          // whoever waits for the answer says it (the undo toast); after a reload nobody does
          if (!refusal.kept || !this.waiters.has(p.key))
            this.errors.push({ at: Date.now(), command: kind === 'command' ? p.command : kind === 'batch' ? `batch of ${stepsOf(p).length}` : 'undo', message: refusal.message, ...(refusal.kept && { kept: refusal.kept }) });
          this.settleWaiter(p.key, 'reject', refusal);
          this.emit();
          continue;
        }
        this.metrics.lastRoundTripMs = performance.now() - t0;
        this.metrics.lastServerMs = body.ms ?? null;
        if (body.ms != null) this.metrics.serverSamples = [...this.metrics.serverSamples.slice(-199), body.ms];
        p.status = 'acked';
        p.ackSeq = body.seq ?? null;
        for (const [key, e] of this.resentIn(p)) void this.letGo(key, e);
        for (const st of stepsOf(p)) {
          const id = idOf(st);
          const v = id && ((body.versions as Record<string, number> | undefined)?.[id] ?? (body.version as number | undefined));
          if (!id || !v) continue;
          this.ownVersions.set(id, (this.ownVersions.get(id) ?? new Set()).add(v));
          if (st.expectedVersion) this.ownEdits.set(editKey(st), v);
        }
        if (kind === 'batch') this.settleWaiter(p.key, 'resolve', { txId: p.key, results: body.results as unknown[], seq: body.seq ?? null, replayed: body.replayed === true || undefined });
        if (kind === 'undo') {
          (p as Pending & { result?: unknown }).result = body;
          // resolves in settle(), when the stream has brought the undo's changes; without a stream, after a grace period
          const key = p.key;
          setTimeout(() => this.settleWaiter(key, 'resolve', body), UNDO_SYNC_WAIT_MS);
        }
        this.settle();
        this.emit();
      }
    } finally {
      this.flushing = false;
    }
  }

  /* ------------------------------------------------------------ edits of a text (docs/concurrent-edits.md) */

  /** The version an edit of the field as it is shown now is made from; undefined — the server has not confirmed the object yet. */
  versionOf(id: string, field: string): number | undefined {
    // an own edit still on its way covers what the server has: the next one is made from the same version as that one
    const mine = this.pending.flatMap(stepsOf).findLast((st) => st.expectedVersion && idOf(st) === id && field in (st.input as object));
    return mine?.expectedVersion ?? (this.base.get(id)?.version || undefined);
  }

  /**
   * The step with the version it is really made from. An accepted edit of the same fields had nobody's newer text under it,
   * and versions that are all this tab's own, one after another, hide nobody's change: past both it may go.
   */
  private afterOwn(st: BatchStep): BatchStep {
    if (!st.expectedVersion) return st;
    let v = Math.max(st.expectedVersion, this.ownEdits.get(editKey(st)) ?? 0);
    const own = this.ownVersions.get(idOf(st)!);
    while (own?.has(v + 1)) v++;
    return { ...st, expectedVersion: v };
  }

  /**
   * The texts of a refused edit are kept for the person to choose, whatever the refusal: a newer text (then it is told, unless
   * the server does not know which field it is — it was restored from a backup), an object deleted meanwhile, a server that
   * failed. An edit of a text is one step that names its version (`useTextEdit`). False — no such step: an ordinary refusal.
   */
  private keepRefused(p: Pending, e: ApiError): boolean {
    const [st, ...more] = stepsOf(p);
    const id = st && idOf(st);
    if (!id || more.length || !st.expectedVersion) return false;
    const c = e.code === 'version_conflict' ? (e.details as { details?: VersionConflict } | undefined)?.details : undefined;
    const texts = Object.entries(st.input as Record<string, unknown>).flatMap(([field, text]) => (field !== 'id' && typeof text === 'string' ? [{ field, text }] : []));
    for (const { field, text } of texts) {
      const now = c?.id === id ? c.current[field] : undefined;
      this.putKept({ id, field, text, at: Date.now(), of: this.base.get(id)?.title, ...(typeof now === 'string' && { theirs: { text: now, version: c!.currentVersion } }), ...(e.code !== 'version_conflict' && { refused: e.message, version: st.expectedVersion }) });
    }
    return texts.length > 0;
  }

  /** On the device at once: the page may be closed the next moment. */
  private putKept(e: KeptEdit) {
    const key = keptKey(e.id, e.field);
    this.resent.delete(key); // this one takes its place
    this.kept.set(key, e);
    void this.writeKept((kv) => kv.put(e, key));
  }

  /**
   * `commit`: the browser finishes the write even when the page is gone the next moment. Never throws: with the database gone
   * (the person cleared the site's data) or the device full the text is still on the screen, and the queue that refused it goes
   * on. False: it is not on the device.
   */
  private async writeKept(write: (kv: IDBPObjectStore<unknown, ['kv'], 'kv', 'readwrite'>) => Promise<unknown>, db = this.keptDb): Promise<boolean> {
    try {
      const tx = db?.transaction('kv', 'readwrite');
      if (!tx) return false;
      const written = Promise.all([write(tx.store), tx.done]);
      written.catch(() => undefined); // `commit` throws when the browser has just ended the transaction
      tx.commit();
      await written;
      return true;
    } catch {
      return false;
    }
  }

  /** The texts sent again that this command carries. */
  private resentIn(p: Pending) {
    return [...this.resent].filter(([, e]) => stepsOf(p).some((st) => carries(st, e)));
  }

  /** The server has a text that was sent again: it leaves the device, unless another tab has put a later one in its place. */
  private async letGo(key: string, e: KeptEdit) {
    this.resent.delete(key);
    this.dropOld(key);
    try {
      const tx = this.keptDb?.transaction('kv', 'readwrite');
      if (!tx) return;
      await Promise.all([tx.store.get(key).then((there?: KeptEdit) => (there?.at === e.at ? tx.store.delete(key) : undefined)), tx.done]);
    } catch {
      /* it stays, and is asked about again after a reload if somebody has changed the text by then */
    }
  }

  /** From the cache's database, where this still waits for a write of the cache that is on its way. */
  private dropOld(key: string) {
    if (this.unmoved.delete(key)) void this.writeKept((kv) => kv.delete(OLD_KEPT + key), this.idb);
  }

  keptEdit(id: string, field: string): KeptEdit | undefined {
    return this.kept.get(keptKey(id, field));
  }

  keepEdit(e: Omit<KeptEdit, 'at'>) {
    this.putKept({ ...e, of: e.of ?? this.visible().get(e.id)?.title, at: Date.now() });
    this.bump();
  }

  /**
   * The person has chosen. `resent`: this text, and the command with it is queued right after this call. Then the text stays on
   * the device until the server has it (`letGo`): a page closed in between finds it there, or in the queue.
   */
  dropKept(id: string, field: string, resent = false) {
    const key = keptKey(id, field);
    const e = this.kept.get(key);
    if (!e) return;
    this.kept.delete(key);
    if (resent) {
      this.resent.set(key, e);
      // the queue at once too: with it on the device, a space opened again does not ask about a text that is on its way
      void Promise.resolve().then(() => this.save()).catch(() => undefined);
    } else {
      this.dropOld(key);
      void this.writeKept((kv) => kv.delete(key));
    }
    this.bump();
  }

  /** Kept texts whose object is gone — deleted, or closed to this person: no editor is left to show them. */
  keptOfGone(): KeptEdit[] {
    if (!this.kept.size || this.epoch === null) return []; // without an epoch the snapshot is not here yet: nothing is known to be gone
    const vis = this.visible();
    return [...this.kept.values()].filter((e) => !vis.has(e.id));
  }

  /* ------------------------------------------------------------ local values (drafts, ADR 0018 §2) */

  /**
   * A small value of this account × space kept on the device next to the sync cache — a draft of a message. It lives in
   * the same IndexedDB database, so it goes with the cache when the account signs out; without the database (tests,
   * before `hydrate`) it lives in memory.
   */
  // eslint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the shape it stored
  async getLocal<T>(key: string): Promise<T | undefined> {
    if (!this.idb) return this.local.get(key) as T | undefined;
    return (await this.idb.get('kv', `local:${key}`)) as T | undefined;
  }

  /** Keep (or, with `undefined`, forget) a local value. */
  async setLocal(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.local.delete(key);
    else this.local.set(key, value);
    if (!this.idb) return;
    if (value === undefined) await this.idb.delete('kv', `local:${key}`);
    else await this.idb.put('kv', value, `local:${key}`);
  }

  /** An absolute API URL of this store's server (links, uploads). */
  url(path: string) {
    return `${this.baseUrl}${path}`;
  }

  http<T>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
    return api<T>(method, path, body, { space: this.session.space, account: this.session.accountId, baseUrl: this.baseUrl, signal: opts.signal });
  }

  /**
   * The restricted fields of one entity (ADR 0018 §5): never in the stream or the cache — read on demand from the server,
   * each read audited there with the channel `ui`. `fields` — which ones; none — all of the type. Not cached: a screen
   * reads them when it shows them.
   */
  readRestricted(id: string, fields?: readonly string[], opts: { signal?: AbortSignal } = {}): Promise<{ id: string; type: string; fields: Record<string, unknown> }> {
    const q = fields?.length ? `?fields=${fields.map(encodeURIComponent).join(',')}` : '';
    return api(`GET`, `/v1/entities/${encodeURIComponent(id)}/restricted${q}`, undefined, {
      space: this.session.space,
      account: this.session.accountId,
      baseUrl: this.baseUrl,
      headers: { 'x-koles-source': 'ui' },
      signal: opts.signal,
    });
  }

  /**
   * The audit of reads of restricted fields (ADR 0021), newest first: of one object and the objects seen through it
   * (`entityId`), or of the space. Owners and admins, and whoever holds the type's `readAudit` action — else `forbidden`.
   * Never cached, never streamed; pass the previous page's `next` as `before`.
   */
  readAudit(q: { entityId?: string; types?: readonly string[]; field?: string; before?: string; limit?: number } = {}, opts: { signal?: AbortSignal } = {}): Promise<{ rows: FieldRead[]; next: string | null }> {
    const params = new URLSearchParams();
    if (q.types?.length && !q.entityId) params.set('types', q.types.join(','));
    if (q.field) params.set('field', q.field);
    if (q.before) params.set('before', q.before);
    if (q.limit) params.set('limit', String(q.limit));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const path = q.entityId ? `/v1/entities/${encodeURIComponent(q.entityId)}/reads${qs}` : `/v1/reads${qs}`;
    return api('GET', path, undefined, { space: this.session.space, account: this.session.accountId, baseUrl: this.baseUrl, signal: opts.signal });
  }

  /** Close the local database (before it is deleted on sign-out). */
  close() {
    clearTimeout(this.saveTimer);
    this.idb?.close();
    this.keptDb?.close();
    this.idb = this.keptDb = undefined;
  }
}
