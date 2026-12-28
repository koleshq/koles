/**
 * Realtime as a core property (ADR 0004, owner requirement 2026-09-27): every committed change of every
 * entity reaches every connected client that may see it — no module code involved.
 *
 * Each process holding WebSockets LISTENs on `koles_sync` (a tenant's journal moved) and `koles_tenant`
 * (the tenant's module set changed). Notifications come from any process writing to the same database, so
 * a module hosted elsewhere still updates these clients.
 */
import pg from 'pg';
import type { Kernel } from './kernel.ts';
import { changes } from './sync.ts';

export interface Socket {
  send(data: string): void;
  close(): void;
}

class Conn {
  private pumping = false;
  private again = false;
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
        if (r.cursor !== this.cursor) {
          this.cursor = r.cursor;
          this.ws.send(JSON.stringify({ type: 'changes', cursor: r.cursor, changes: r.changes }));
        }
        if (!r.more) break;
      }
    })()
      .catch((e) => console.error('[realtime] pump', e))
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

  readonly k: Kernel;
  private readonly url: string;
  constructor(k: Kernel, url: string) {
    this.k = k;
    this.url = url;
  }

  async start() {
    this.listener = new pg.Client({ connectionString: this.url });
    await this.listener.connect();
    this.listener.on('notification', (n) => {
      const set = this.conns.get(n.payload ?? '');
      if (!set) return;
      if (n.channel === 'koles_sync') for (const c of set) c.pump();
      if (n.channel === 'koles_tenant') for (const c of set) c.ws.send(JSON.stringify({ type: 'resync' }));
    });
    await this.listener.query('listen koles_sync');
    await this.listener.query('listen koles_tenant');
  }

  /** Client said hello with its cursor: replay everything it missed, then stream. */
  attach(tenantId: string, actorId: string, cursor: number, ws: Socket) {
    const c = new Conn(this, tenantId, actorId, cursor, ws);
    let set = this.conns.get(tenantId);
    if (!set) this.conns.set(tenantId, (set = new Set()));
    set.add(c);
    c.pump();
    return () => set.delete(c);
  }

  get connections() {
    return [...this.conns.values()].reduce((n, s) => n + s.size, 0);
  }

  async stop() {
    await this.listener?.end();
  }
}
