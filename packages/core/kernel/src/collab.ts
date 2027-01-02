/**
 * Collaborative texts (ADR 0030): a text several people write at once, kept as a Yjs document next to its object.
 *
 * A type that has one declares `collab` in its manifest. The core stores the edits, merges them, checks who may read and
 * write, and sends them round (`collab-hub.ts`); what the document looks like inside is the module's. An edit is a row of
 * `core.collab_update`, numbered per document. Two things happen to the rows later:
 *
 *   settling     the module's `collab.settle` command puts the text into the object's own fields, for search, MCP and lists
 *   compaction   the edits that have settled are merged into `core.collab_doc.snapshot` and their rows go
 *
 * Only what has settled is merged: an edit made through the API starts from the text its author read, which is the settled one.
 */
import * as Y from 'yjs';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { KolesError, modulesSql, visibleSql, type Kernel } from './kernel.ts';
import type { CollabApi, CollabText } from './manifest.ts';
import { editActionOf } from './files.ts';
import { holdsAction, typeDef } from './fields.ts';
import { SYSTEM_ACTOR_ID } from './system.ts';

export const COLLAB_LIMITS = {
  /** One edit. A pasted book is refused; the editor says so and keeps it. */
  updateBytes: 512 * 1024,
  /** A document with its edits not merged yet. */
  docBytes: 8 * 1024 * 1024,
};
/** So many settled edits, or so many bytes of them, are worth merging. */
const COMPACT_AFTER = { rows: 100, bytes: 1024 * 1024 };
/** The sweep leaves a document alone this long: the process its author is connected to settles it sooner. */
const SWEEP_AFTER_MS = 30_000;

/** An update that changes nothing. */
const NOTHING = new Uint8Array([0, 0]);
const isNothing = (u: Uint8Array) => u.length === 2 && u[0] === 0 && u[1] === 0;

export interface CollabWho {
  tenantId: string;
  actorId: string;
}

interface Stored {
  snapshot: Uint8Array | null;
  snapshotSeq: number;
  settledSeq: number;
  seq: number;
  bytes: number;
  editedBy: string | null;
  editedAt: string;
  /** The edits after the snapshot, in order. */
  updates: Array<{ seq: number; data: Uint8Array }>;
}

const merged = (parts: readonly Uint8Array[]): Uint8Array => (parts.length === 0 ? NOTHING : parts.length === 1 ? parts[0]! : Y.mergeUpdates(parts as Uint8Array[]));
const upTo = (d: Stored, seq: number) => merged([...(d.snapshot ? [d.snapshot] : []), ...d.updates.filter((u) => u.seq <= seq).map((u) => u.data)]);

/** One statement, so a compaction running at the same moment is seen whole or not at all. Core role afterwards. */
async function load(tx: Tx, id: string, opts: { lock?: boolean } = {}): Promise<Stored | null> {
  await as(tx, CORE_ROLE);
  if (opts.lock) await tx.query(`select 1 from core.collab_doc where entity_id = $1 for update`, [id]);
  const r = (
    await tx.query(
      `select d.snapshot, d.snapshot_seq, d.settled_seq, d.seq, d.bytes, d.edited_by, d.edited_at, u.seqs, u.data
       from core.collab_doc d
       left join lateral (select array_agg(x.seq order by x.seq) as seqs, array_agg(x.data order by x.seq) as data from core.collab_update x where x.entity_id = d.entity_id and x.seq > d.snapshot_seq) u on true
       where d.entity_id = $1`,
      [id],
    )
  ).rows[0] as
    | { snapshot: Uint8Array | null; snapshot_seq: string; settled_seq: string; seq: string; bytes: number; edited_by: string | null; edited_at: Date; seqs: string[] | null; data: Uint8Array[] | null }
    | undefined;
  if (!r) return null;
  return {
    snapshot: r.snapshot,
    snapshotSeq: Number(r.snapshot_seq),
    settledSeq: Number(r.settled_seq),
    seq: Number(r.seq),
    bytes: r.bytes,
    editedBy: r.edited_by,
    editedAt: new Date(r.edited_at).toISOString(),
    updates: (r.seqs ?? []).map((seq, i) => ({ seq: Number(seq), data: r.data![i]! })),
  };
}

/* ------------------------------------------------------------------ rights */

/** The object behind a text and whether this person may write in it; `not_found` covers everything they may not see. Core role afterwards. */
async function place(k: Kernel, tx: Tx, who: CollabWho, id: string): Promise<{ write: boolean }> {
  const role = await k.roleOf(tx, who.actorId);
  if (!role) throw new KolesError('not_a_member', 'not a member of this space');
  const enabled = await k.enabledModules(tx);
  await as(tx, CORE_ROLE);
  const e = (await tx.query(`select type, module from core.entity where id = $1 and deleted_at is null and ${visibleSql('$2')}`, [id, who.actorId])).rows[0] as { type: string; module: string } | undefined;
  if (!e || !enabled.has(e.module) || !typeDef(k, e.type)?.collab) throw new KolesError('not_found', 'document not found');
  const edit = editActionOf(k, e.module, e.type);
  const write = !!edit && k.licensed(e.module) && (await holdsAction(k, tx, e.module, edit.roles, role, who.actorId, edit.action));
  await as(tx, CORE_ROLE);
  return { write };
}

/** Which of these people may read the object now, by the same rule as every other read. Core role afterwards. */
async function readers(k: Kernel, tx: Tx, id: string, accounts: readonly string[]): Promise<Set<string>> {
  const enabled = [...(await k.enabledModules(tx))];
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `select m.account_id as id from core.entity e join core.membership m on m.account_id = any($2::uuid[])
       where e.id = $1 and e.deleted_at is null and ${modulesSql('$3', 'e.')} and ${visibleSql('m.account_id', 'e.audience')}`,
      [id, accounts, enabled],
    )
  ).rows as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/* ------------------------------------------------------------------ reading and writing */

export interface Opened {
  /** What the client does not have, by its state vector; without one — everything. */
  update: Uint8Array;
  /** What the server has: the client sends the rest. */
  stateVector: Uint8Array;
  seq: number;
  write: boolean;
}

export async function openCollab(k: Kernel, who: CollabWho, id: string, stateVector?: Uint8Array): Promise<Opened> {
  const { write, doc } = await k.db.tx(who.tenantId, who.actorId, async (tx) => ({ ...(await place(k, tx, who, id)), doc: await load(tx, id) }));
  const all = doc ? upTo(doc, doc.seq) : NOTHING;
  let update = all;
  if (stateVector) {
    try {
      update = Y.diffUpdate(all, stateVector);
    } catch {
      throw new KolesError('bad_input', 'not a state vector');
    }
  }
  return { update, stateVector: Y.encodeStateVectorFromUpdate(all), seq: doc?.seq ?? 0, write };
}

/** An edit from a person's editor. Its number; 0 — it changes nothing. */
export async function pushCollab(k: Kernel, who: CollabWho, id: string, update: Uint8Array): Promise<number> {
  checkUpdate(update);
  return k.db.tx(who.tenantId, who.actorId, async (tx) => {
    if (!(await place(k, tx, who, id)).write) throw new KolesError('forbidden', 'you may read this document but not change it');
    return append(tx, who, id, update);
  });
}

/** Bytes that are not an edit would stop every client that reads them, for good: they never reach the table. */
function checkUpdate(update: Uint8Array, max = COLLAB_LIMITS.updateBytes) {
  if (update.length > max) throw new KolesError('body_too_large', `one edit is at most ${max / 1024} KB`);
  try {
    Y.decodeUpdate(update);
  } catch {
    throw new KolesError('bad_input', 'not an edit of a document');
  }
}

async function append(tx: Tx, who: CollabWho, id: string, update: Uint8Array): Promise<number> {
  if (isNothing(update)) return 0;
  await as(tx, CORE_ROLE);
  const r = (
    await tx.query(
      `insert into core.collab_doc as d (entity_id, tenant_id, seq, bytes, edited_by) values ($1, $2, 1, $3, $4)
       on conflict (entity_id) do update set seq = d.seq + 1, bytes = d.bytes + excluded.bytes, edited_by = excluded.edited_by, edited_at = now()
       returning seq, bytes`,
      [id, who.tenantId, update.length, who.actorId],
    )
  ).rows[0] as { seq: string; bytes: number };
  if (r.bytes > COLLAB_LIMITS.docBytes) throw new KolesError('quota_exceeded', `a document is at most ${COLLAB_LIMITS.docBytes / 1024 / 1024} MB`);
  await tx.query(`insert into core.collab_update (tenant_id, entity_id, seq, data, account_id) values ($1, $2, $3, $4, $5)`, [who.tenantId, id, r.seq, Buffer.from(update), who.actorId]);
  await tx.query(`select pg_notify('koles_collab', $1)`, [`${who.tenantId}:${id}`]);
  return Number(r.seq);
}

/** The edits after `since` as one, for those of `accounts` who may read them; null — there are none. */
export async function collabSince(k: Kernel, tenantId: string, id: string, since: number, accounts: readonly string[]): Promise<{ readers: Set<string>; update: Uint8Array | null; seq: number }> {
  return k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    const may = await readers(k, tx, id, accounts);
    const head = (await tx.query(`select seq, snapshot_seq from core.collab_doc where entity_id = $1`, [id])).rows[0] as { seq: string; snapshot_seq: string } | undefined;
    if (!head || Number(head.seq) <= since || !may.size) return { readers: may, update: null, seq: Math.max(since, Number(head?.seq ?? 0)) };
    const doc = (await load(tx, id))!;
    // Some of the edits after `since` may be in the snapshot already: then all of it goes, and what a client has is ignored there.
    const parts = doc.snapshotSeq > since ? [doc.snapshot!, ...doc.updates.map((u) => u.data)] : doc.updates.filter((u) => u.seq > since).map((u) => u.data);
    return { readers: may, update: parts.length ? merged(parts) : null, seq: doc.seq };
  });
}

/* ------------------------------------------------------------------ for modules */

/** `ctx.collab` of a module's command: in its transaction, for its own types. `back` gives the module its role again. */
export function collabApi(k: Kernel, tx: Tx, who: CollabWho, module: string, back: () => Promise<void>): CollabApi {
  const on = async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    try {
      await as(tx, CORE_ROLE);
      const e = (await tx.query(`select type, module from core.entity where id = $1`, [id])).rows[0] as { type: string; module: string } | undefined;
      // no object yet — the command is creating it
      if (e && (e.module !== module || !typeDef(k, e.type)?.collab)) throw new Error(`${module} may not touch the text of ${e.type} ${id}`);
      return await fn();
    } finally {
      await back().catch(() => {}); // an aborted transaction reports its own error
    }
  };
  return {
    read: (id, opts) =>
      on(id, async (): Promise<CollabText> => {
        const d = await load(tx, id, opts);
        if (!d) return { state: NOTHING, settled: NOTHING, seq: 0, editedBy: null, editedAt: null };
        return { state: upTo(d, d.seq), settled: upTo(d, d.settledSeq), seq: d.seq, editedBy: d.editedBy, editedAt: d.editedAt };
      }),
    append: (id, update) =>
      on(id, async () => {
        // a module may put back a whole document at once; what it takes from people has limits of its own
        checkUpdate(update, COLLAB_LIMITS.docBytes);
        return append(tx, who, id, update);
      }),
    settle: (id, seq) => on(id, async () => void (await tx.query(`update core.collab_doc set settled_seq = greatest(settled_seq, least(seq, $2)) where entity_id = $1`, [id, seq]))),
  };
}

/* ------------------------------------------------------------------ settling and compaction */

/** Puts the text into the object's fields if it has changed since, and merges old edits. Does nothing for a module of another process. */
export async function settleCollab(k: Kernel, tenantId: string, id: string): Promise<boolean> {
  const due = await k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const d = (
      await tx.query(
        `select e.type, e.module, d.seq > d.settled_seq as due, (select array_agg(distinct u.account_id) from core.collab_update u where u.entity_id = d.entity_id and u.seq > d.settled_seq) as by
         from core.collab_doc d join core.entity e on e.id = d.entity_id where d.entity_id = $1 and e.deleted_at is null`,
        [id],
      )
    ).rows[0] as { type: string; module: string; due: boolean; by: string[] | null } | undefined;
    // a module switched off in the space keeps its texts as they are until it is on again
    return d?.due && (await k.enabledModules(tx)).has(d.module) ? d : null;
  });
  const command = due && k.localModules.some((m) => m.name === due.module) ? typeDef(k, due.type)?.collab?.settle : undefined;
  if (command) await k.runAsSystem({ tenantId, command, input: { id } }, { settles: id, by: due!.by });
  await compactCollab(k, tenantId, id);
  return !!command;
}

/** Merges the settled edits into the snapshot and drops their rows, when there are enough of them. Deleted text goes for good. */
export async function compactCollab(k: Kernel, tenantId: string, id: string, after: { rows: number; bytes: number } = COMPACT_AFTER): Promise<boolean> {
  return k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const old = (
      await tx.query(
        `select count(*)::int as rows, coalesce(sum(length(u.data)), 0)::int as bytes from core.collab_doc d join core.collab_update u on u.entity_id = d.entity_id and u.seq <= d.settled_seq where d.entity_id = $1`,
        [id],
      )
    ).rows[0] as { rows: number; bytes: number };
    if (!old.rows || (old.rows < after.rows && old.bytes < after.bytes)) return false;
    const d = await load(tx, id, { lock: true });
    if (!d) return false;
    const doc = new Y.Doc(); // through a document, not `mergeUpdates`: that one keeps the text people deleted
    Y.applyUpdate(doc, upTo(d, d.settledSeq));
    const snapshot = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    const left = d.updates.filter((u) => u.seq > d.settledSeq).reduce((n, u) => n + u.data.length, 0);
    await tx.query(`update core.collab_doc set snapshot = $2, snapshot_seq = settled_seq, bytes = $3 where entity_id = $1`, [id, Buffer.from(snapshot), snapshot.length + left]);
    await tx.query(`delete from core.collab_update where entity_id = $1 and seq <= $2`, [id, d.settledSeq]);
    return true;
  });
}

/** Spaces with a text nobody settled: its process stopped before it could. */
export async function spacesToSettle(k: Kernel, now: Date): Promise<string[]> {
  return k.db.systemTx(async (tx) => (await tx.query(`select distinct tenant_id as id from core.collab_doc where seq > settled_seq and edited_at < $1`, [new Date(now.getTime() - SWEEP_AFTER_MS)])).rows.map((r) => r.id as string));
}

/** One text that cannot be settled does not hold up the others. */
export async function settleSweep(k: Kernel, tenantId: string, now: Date): Promise<{ settled: number; failed: number }> {
  const ids = await k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const rows = await tx.query(
      `select d.entity_id as id from core.collab_doc d join core.entity e on e.id = d.entity_id where d.seq > d.settled_seq and d.edited_at < $1 and e.deleted_at is null order by d.edited_at limit 200`,
      [new Date(now.getTime() - SWEEP_AFTER_MS)],
    );
    return rows.rows.map((r) => r.id as string);
  });
  const out = { settled: 0, failed: 0 };
  for (const id of ids) {
    try {
      if (await settleCollab(k, tenantId, id)) out.settled++;
    } catch (e) {
      out.failed++;
      console.error(`[collab] ${id} does not settle`, e);
    }
  }
  return out;
}
