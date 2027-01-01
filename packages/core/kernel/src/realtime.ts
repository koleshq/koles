/**
 * Realtime as a core property (ADR 0004, owner requirement 2026-09-27): every committed change of every
 * entity reaches every connected client that may see it — no module code involved.
 *
 * Each process holding WebSockets LISTENs on `koles_sync` (a tenant's journal moved) and `koles_tenant`
 * (the tenant's module set changed), and for collaborative texts (`collab-hub.ts`). Notifications come from any process writing to the same database, so
 * a module hosted elsewhere still updates these clients.
 *
 * A notification sent while the LISTEN connection is down is lost. So a hub that lost its connection makes a new one, and
 * then every socket reads the journal from its cursor and is told `resync`: nothing is missed, only late. A `resync` costs a
 * full snapshot, so then the sockets are told one after another, not all at once.
 */
import pg from 'pg';
import type { Kernel } from './kernel.ts';
import { CollabHub } from './collab-hub.ts';
import { changes } from './sync.ts';

export interface Socket {
  send(data: string): void;
  close(): void;
}

/** How long after a lost connection the hub tries again: doubled each time, up to the last. */
const RETRY_MS = { first: 100, last: 5_000 };
/** A journal read that failed is tried again after this long: doubled each time, up to the last. */
const REREAD_MS = { first: 1_000, last: 15_000 };
/** After a lost connection the sockets are told `resync` over this long. */
const SPREAD_MS = 5_000;
/** An idle connection may die without a word (a failover, a firewall that forgot it): it is asked this often, and must answer in time. */
const HEARTBEAT_MS = 30_000;
const ANSWER_MS = 10_000;

class Conn {
  private pumping = false;
  private again = false;
  private failures = 0;
  /** The socket is closed: a failed read is not tried again. */
  detached = false;
  readonly hub: RealtimeHub;
  readonly tenantId: string;
  readonly actorId: string;
  cursor: number;
  readonly ws: Socket;
  constructor(hub: RealtimeHub, tenantId: string, actorId: string, cursor: number, ws: Socket) {
    this.hub = hub;
    this.tenantId = tenantId;
    this.actorId = actorId;
    this.cursor = cursor;
    this.ws = ws;
  }

  pump() {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    (async () => {
      for (;;) {
        const r = await changes(this.hub.k, this.tenantId, this.actorId, this.cursor);
        this.failures = 0;
        if (r.cursor !== this.cursor) {
          this.cursor = r.cursor;
          this.ws.send(JSON.stringify({ type: 'changes', cursor: r.cursor, changes: r.changes }));
        }
        if (!r.more) break;
      }
    })()
      .catch((e) => {
        if (!this.failures) console.error('[realtime] pump', e); // the first of a row: an outage is not a log line a second for each socket
        // The change stays in the journal: read again, or this person would see it only with the next one.
        const wait = Math.min(REREAD_MS.first * 2 ** this.failures++, REREAD_MS.last);
        setTimeout(() => this.detached || this.pump(), wait * (0.5 + Math.random() / 2)).unref();
      })
      .finally(() => {
        this.pumping = false;
        if (this.again) {
          this.again = false;
          this.pump();
        }
      });
  }
}

export class RealtimeHub {
  private readonly conns = new Map<string, Set<Conn>>();
  private listener?: pg.Client;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;

  readonly k: Kernel;
  private readonly url: string;
  private readonly wait: { retry: number; spread: number };
  /** Texts people write together (ADR 0030). */
  readonly collab: CollabHub;
  /** `wait` — other pauses than the usual ones, for tests. */
  constructor(k: Kernel, url: string, wait: { retry?: number; spread?: number; settle?: { idle: number; most: number } } = {}) {
    this.k = k;
    this.collab = new CollabHub(k, wait.settle);
    this.url = url;
    this.wait = { retry: RETRY_MS.first, spread: SPREAD_MS, ...wait };
  }

  /** The first connection must succeed; a later one that is lost is made again until `stop`. */
  async start() {
    this.stopped = false;
    await this.listen();
    this.heartbeat = setInterval(() => {
      const c = this.listener;
      c?.query('select 1').catch((e: Error) => this.lost(c, e)); // no answer in time
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private async listen() {
    const c = new pg.Client({ connectionString: this.url, keepAlive: true, connectionTimeoutMillis: ANSWER_MS, query_timeout: ANSWER_MS });
    let state: 'connecting' | 'up' | 'gone' = 'connecting';
    const gone = (e?: Error) => {
      const was = state;
      state = 'gone';
      if (was === 'up') this.lost(c, e);
    };
    c.on('error', gone); // without a listener this event stops the process
    c.on('end', () => gone());
    c.on('notification', (n) => {
      this.collab.notified(n.channel, n.payload ?? '');
      const set = this.conns.get(n.payload ?? '');
      if (!set) return;
      if (n.channel === 'koles_sync') for (const x of set) x.pump();
      if (n.channel === 'koles_tenant') for (const x of set) x.ws.send(JSON.stringify({ type: 'resync' }));
    });
    try {
      await c.connect();
      await c.query('listen koles_sync');
      await c.query('listen koles_tenant');
      await c.query('listen koles_collab');
      await c.query('listen koles_aware');
      if ((state as string) === 'gone') throw new Error('the connection was lost');
    } catch (e) {
      state = 'gone';
      void c.end().catch(() => {});
      throw e;
    }
    state = 'up';
    this.listener = c;
  }

  /** The connection in use is gone; the first word of it counts. */
  private lost(c: pg.Client, e?: Error) {
    if (this.listener !== c) return;
    this.listener = undefined;
    void c.end().catch(() => {});
    if (this.stopped) return;
    console.error(`[realtime] the LISTEN connection was lost${e ? `: ${e.message}` : ''}; reconnecting`);
    this.reconnect(this.wait.retry);
  }

  private reconnect(wait: number) {
    this.retry = setTimeout(() => {
      void this.listen().then(
        () => {
          this.retry = undefined;
          if (this.stopped) {
            void this.stop();
            return;
          }
          console.log('[realtime] listening again');
          this.collab.catchUp();
          for (const set of this.conns.values())
            for (const x of set) {
              x.pump();
              setTimeout(() => x.detached || x.ws.send(JSON.stringify({ type: 'resync' })), Math.random() * this.wait.spread).unref();
            }
        },
        () => {
          if (this.stopped) this.retry = undefined;
          else this.reconnect(Math.min(wait * 2, RETRY_MS.last));
        },
      );
    }, wait);
  }

  /** Client said hello with its cursor: replay everything it missed, then stream. */
  attach(tenantId: string, actorId: string, cursor: number, ws: Socket) {
    const c = new Conn(this, tenantId, actorId, cursor, ws);
    let set = this.conns.get(tenantId);
    if (!set) this.conns.set(tenantId, (set = new Set()));
    set.add(c);
    c.pump();
    return () => {
      c.detached = true;
      set.delete(c);
    };
  }

  get connections() {
    return [...this.conns.values()].reduce((n, s) => n + s.size, 0);
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.retry);
    this.retry = undefined;
    const c = this.listener;
    this.listener = undefined;
    await this.collab.stop();
    await c?.end();
  }
}
