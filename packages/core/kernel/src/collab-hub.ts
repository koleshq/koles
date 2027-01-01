/**
 * Collaborative texts over the WebSocket (ADR 0030): who has which document open in this process, and what reaches them.
 *
 *   client → server   doc.open {id, sv?, client}   doc.push {id, n, update}   doc.aware {id, update}   doc.close {id}
 *   server → client   doc.state {id, update, sv, write}   doc.ack {id, n}   doc.update {id, update}   doc.aware {id, from, update}
 *                     doc.who {id} — somebody came: say where you are   doc.gone {id, client} — somebody left
 *                     doc.refused {id, n?, code, message}   doc.closed {id} — it is gone, or closed to this person
 *
 * Bytes travel as base64. An edit is written first and then announced (`NOTIFY koles_collab`), to this process too: each one
 * reads what is new once per document, asks who of its people may read it now, and sends it to them. Where people are in the
 * text (`koles_aware`) is never written.
 */
import { randomUUID } from 'node:crypto';
import { KolesError, type Kernel } from './kernel.ts';
import { collabSince, openCollab, pushCollab, settleCollab } from './collab.ts';

/** A document settles after this long without an edit, and while people keep writing at least this often. */
const SETTLE_MS = { idle: 2_000, most: 10_000 };
/** Carets of one person are sent at most this often: the last place counts. */
const AWARE_MS = 80;
/** `NOTIFY` takes 8000 bytes. */
const AWARE_BYTES = 4_096;
/** Whoever may not read a document any more sees no carets in it after this long, even if nobody writes. */
const READERS_MS = 5_000;
const OPEN_MAX = 20;
/** Messages of one socket that wait for their turn: past it, the client does not wait for answers and is not ours. */
const QUEUE_MAX = 200;
const RETRY_MS = { first: 500, last: 15_000 };

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const bytes = (v: unknown): Uint8Array | undefined => (typeof v === 'string' ? new Uint8Array(Buffer.from(v, 'base64')) : undefined);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A connected socket of one person in one space. */
export interface CollabPeer {
  tenantId: string;
  accountId: string;
  send(data: string): void;
  /** It breaks the protocol. */
  close(reason: string): void;
  /** Before its edits are taken: throws when the session behind the socket is over. */
  check(): Promise<void>;
}

export interface CollabMessage {
  type?: unknown;
  id?: unknown;
  n?: unknown;
  update?: unknown;
  sv?: unknown;
  client?: unknown;
}

/** One person's open document on one socket. */
interface Seat {
  key: string;
  peer: CollabPeer;
  client: number;
  /** The document was opened: before that its person is not told where others are. */
  ready: boolean;
  aware?: { latest: string; timer: NodeJS.Timeout };
}

interface Aware {
  t: string;
  d: string;
  /** The seat it comes from: not told itself. */
  s: string;
  /** The account, by the server. */
  a: string;
  u?: string;
  who?: true;
  gone?: number;
}

class Room {
  readonly seats = new Set<Seat>();
  /** The last edit everyone here was sent; null — the first of them is still opening it. */
  cursor: number | null = null;
  readers = { at: 0, who: new Set<string>() };
  private pumping: Promise<void> | null = null;
  private again = false;
  private failures = 0;
  readonly hub: CollabHub;
  readonly tenantId: string;
  readonly id: string;
  constructor(hub: CollabHub, tenantId: string, id: string) {
    this.hub = hub;
    this.tenantId = tenantId;
    this.id = id;
  }

  /** Sends what is new to those who may read it now; the others leave. */
  pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return this.pumping;
    }
    this.pumping = this.run().finally(() => (this.pumping = null));
    return this.pumping;
  }

  private async run() {
    try {
      do {
        this.again = false;
        if (this.cursor === null || !this.seats.size) return;
        const r = await collabSince(this.hub.k, this.tenantId, this.id, this.cursor, [...new Set([...this.seats].map((s) => s.peer.accountId))]);
        this.failures = 0;
        this.cursor = r.seq;
        this.readers = { at: Date.now(), who: r.readers };
        const said = r.update && JSON.stringify({ type: 'doc.update', id: this.id, update: b64(r.update) });
        for (const s of this.seats) {
          if (!r.readers.has(s.peer.accountId)) this.hub.evict(this, s);
          else if (said) s.peer.send(said);
        }
      } while (this.again as boolean);
    } catch (e) {
      if (!this.failures) console.error('[collab] pump', e);
      // what is new stays in the table: read again, or it would come only with the next edit
      const wait = Math.min(RETRY_MS.first * 2 ** this.failures++, RETRY_MS.last);
      setTimeout(() => void this.pump(), wait * (0.5 + Math.random() / 2)).unref();
    }
  }
}

export class CollabHub {
  readonly k: Kernel;
  private readonly rooms = new Map<string, Room>();
  private readonly settling = new Map<string, { timer: NodeJS.Timeout; since: number; tenantId: string; id: string }>();
  /** Settling now. */
  private readonly busy = new Set<Promise<void>>();
  private readonly settleMs: { idle: number; most: number };
  constructor(k: Kernel, settleMs: Partial<typeof SETTLE_MS> = {}) {
    this.k = k;
    this.settleMs = { ...SETTLE_MS, ...settleMs };
  }

  /* ------------------------------------------------------------ sockets */

  /** A socket that opens documents: what to call with its `doc.*` messages, and when it closes. */
  join(peer: CollabPeer): { receive(m: CollabMessage): void; leave(): void } {
    const seats = new Map<string, Seat>();
    let waiting = 0;
    let turn: Promise<void> = Promise.resolve();
    let left = false;
    /** One at a time, in order: a client never holds more than one connection of the pool. */
    const inTurn = (id: string, n: number | undefined, work: () => Promise<void>) => {
      if (waiting >= QUEUE_MAX) return peer.close('too many messages');
      waiting++;
      turn = turn
        .then(() => (left ? undefined : work()))
        .catch((e: unknown) => {
          if (!(e instanceof KolesError)) console.error('[collab]', e);
          const why = e instanceof KolesError ? { code: e.code, message: e.message } : { code: 'unavailable', message: 'try again' };
          if (!left) peer.send(JSON.stringify({ type: 'doc.refused', id, ...(n !== undefined && { n }), ...why }));
        })
        .finally(() => waiting--);
    };
    const drop = (id: string) => {
      const s = seats.get(id);
      seats.delete(id);
      const room = s && this.rooms.get(`${peer.tenantId}:${id}`);
      if (s && room) this.unseat(room, s);
    };
    return {
      receive: (m) => {
        if (typeof m.id !== 'string' || !UUID.test(m.id)) return peer.close('bad message');
        const id = m.id.toLowerCase();
        if (m.type === 'doc.open') {
          if (typeof m.client !== 'number' || !Number.isSafeInteger(m.client)) return peer.close('bad message');
          const client = m.client;
          inTurn(id, undefined, async () => {
            drop(id);
            for (const [d, s] of seats) if (!this.rooms.get(`${peer.tenantId}:${d}`)?.seats.has(s)) seats.delete(d); // shown out
            if (seats.size >= OPEN_MAX) throw new KolesError('conflict', `at most ${OPEN_MAX} documents are open at once`);
            const seat: Seat = { key: randomUUID(), peer, client, ready: false };
            seats.set(id, seat);
            await this.open(seat, id, bytes(m.sv)).catch((e: unknown) => {
              drop(id);
              throw e;
            });
          });
        } else if (m.type === 'doc.push') {
          const update = bytes(m.update);
          if (!update || typeof m.n !== 'number') return peer.close('bad message');
          const n = m.n;
          inTurn(id, n, async () => {
            await peer.check();
            const seq = await pushCollab(this.k, { tenantId: peer.tenantId, actorId: peer.accountId }, id, update);
            peer.send(JSON.stringify({ type: 'doc.ack', id, n }));
            if (seq) this.settleSoon(peer.tenantId, id);
          });
        } else if (m.type === 'doc.aware') {
          const s = seats.get(id);
          if (typeof m.update === 'string' && m.update.length <= AWARE_BYTES && s?.ready) this.aware(s, id, m.update);
        } else if (m.type === 'doc.close') inTurn(id, undefined, () => Promise.resolve(drop(id)));
      },
      leave: () => {
        left = true;
        for (const id of [...seats.keys()]) drop(id);
      },
    };
  }

  private async open(seat: Seat, id: string, stateVector: Uint8Array | undefined) {
    const { tenantId, accountId } = seat.peer;
    const key = `${tenantId}:${id}`;
    let room = this.rooms.get(key);
    if (!room) this.rooms.set(key, (room = new Room(this, tenantId, id)));
    // Seated before the text is read: an edit that lands in between is sent, and one sent twice does no harm.
    room.seats.add(seat);
    const r = await openCollab(this.k, { tenantId, actorId: accountId }, id, stateVector);
    if (!room.seats.has(seat)) return; // left meanwhile, or shown out
    seat.ready = true;
    room.readers.who.add(accountId); // just asked; the next round asks again
    seat.peer.send(JSON.stringify({ type: 'doc.state', id, update: b64(r.update), sv: b64(r.stateVector), write: r.write }));
    if (room.cursor === null) {
      room.cursor = r.seq;
      void room.pump();
    }
    this.tell({ t: tenantId, d: id, s: seat.key, a: accountId, who: true });
  }

  private unseat(room: Room, s: Seat) {
    if (!room.seats.delete(s)) return;
    clearTimeout(s.aware?.timer);
    if (!room.seats.size) this.rooms.delete(`${room.tenantId}:${room.id}`);
    if (s.ready) this.tell({ t: room.tenantId, d: room.id, s: s.key, a: s.peer.accountId, gone: s.client });
  }

  /** The document is gone, or closed to this person. */
  evict(room: Room, s: Seat) {
    s.peer.send(JSON.stringify({ type: 'doc.closed', id: room.id }));
    this.unseat(room, s);
  }

  /* ------------------------------------------------------------ between processes */

  private aware(s: Seat, id: string, update: string) {
    if (s.aware) {
      s.aware.latest = update;
      return;
    }
    const a = {
      latest: update,
      timer: setTimeout(() => {
        s.aware = undefined;
        this.tell({ t: s.peer.tenantId, d: id, s: s.key, a: s.peer.accountId, u: a.latest });
      }, AWARE_MS),
    };
    s.aware = a;
  }

  /** A caret lost with the database's connection is sent again with the next move. */
  private tell(a: Aware) {
    this.k.db.pool.query(`select pg_notify('koles_aware', $1)`, [JSON.stringify(a)]).catch(() => {});
  }

  /** A notification of the hub's LISTEN connection. */
  notified(channel: string, payload: string) {
    if (channel === 'koles_collab') void this.rooms.get(payload)?.pump();
    if (channel === 'koles_tenant') for (const r of this.rooms.values()) if (r.tenantId === payload) void r.pump(); // the module, or a membership
    if (channel === 'koles_aware') {
      const a = JSON.parse(payload) as Aware;
      const room = this.rooms.get(`${a.t}:${a.d}`);
      if (room) void this.relay(room, a);
    }
  }

  private async relay(room: Room, a: Aware) {
    if (Date.now() - room.readers.at > READERS_MS) await room.pump();
    const m = a.who ? { type: 'doc.who', id: room.id } : a.gone !== undefined ? { type: 'doc.gone', id: room.id, client: a.gone } : { type: 'doc.aware', id: room.id, from: a.a, update: a.u };
    const said = JSON.stringify(m);
    for (const s of room.seats) if (s.key !== a.s && s.ready && room.readers.who.has(s.peer.accountId)) s.peer.send(said);
  }

  /** The LISTEN connection is back: what was announced without it is read now. */
  catchUp() {
    for (const r of this.rooms.values()) void r.pump();
  }

  /* ------------------------------------------------------------ settling */

  private settleSoon(tenantId: string, id: string) {
    const was = this.settling.get(id);
    clearTimeout(was?.timer);
    const since = was?.since ?? Date.now();
    const wait = Math.max(0, Math.min(this.settleMs.idle, since + this.settleMs.most - Date.now()));
    const timer = setTimeout(() => void this.settle(tenantId, id), wait);
    this.settling.set(id, { timer, since, tenantId, id });
  }

  private settle(tenantId: string, id: string): Promise<void> {
    this.settling.delete(id);
    const work = settleCollab(this.k, tenantId, id).then(
      () => undefined,
      (e: unknown) => console.error(`[collab] ${id} does not settle`, e), // the job `collab.settle` tries again
    );
    this.busy.add(work);
    return work.finally(() => this.busy.delete(work));
  }

  /** What people wrote a moment ago settles before the process ends. */
  async stop() {
    const left = [...this.settling.values()];
    for (const s of left) clearTimeout(s.timer);
    for (const s of left) await this.settle(s.tenantId, s.id);
    await Promise.all(this.busy);
  }

  /** Documents open here, counted once per socket. */
  get seats() {
    return [...this.rooms.values()].reduce((n, r) => n + r.seats.size, 0);
  }
}
