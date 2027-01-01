/**
 * Realtime link: hello(cursor, epoch) → server replays what was missed, then streams. Reconnects with backoff: a socket the
 * server opens only to close it (its database is away) is a failed attempt too.
 * A cache of another life of the server's data (another epoch, or a cursor ahead of its journal) gets `reset` instead:
 * the store wipes this account × space and bootstraps, then says hello again.
 */
import type { LiveMessage } from './live.ts';
import type { Change, SyncStore } from './store.ts';

/** An open socket that lasted this long, or streamed something, works: the next loss of it starts the backoff anew. */
const STEADY_MS = 5_000;

export function connect(store: SyncStore, opts: { url?: string; onResync?: () => void; onRefused?: () => void; onReset?: () => void } = {}) {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let ping: ReturnType<typeof setInterval> | undefined;
  let steady: ReturnType<typeof setTimeout> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;

  const open = () => {
    const base = opts.url ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
    store.setConn('connecting');
    ws = new WebSocket(`${base}/v1/ws?space=${encodeURIComponent(store.session.space)}&account=${encodeURIComponent(store.session.accountId)}`); // the session cookie rides along
    ws.addEventListener('open', () => {
      steady = setTimeout(() => (attempt = 0), STEADY_MS);
      ws!.send(JSON.stringify({ type: 'hello', cursor: store.cursor, epoch: store.epoch }));
      store.setConn('online');
      const sock = ws!;
      store.live.attach((m) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(m)));
      ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping' })), 25_000);
    });
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data)) as { type: string; cursor?: number; changes?: Change[] };
      if (msg.type === 'changes') {
        attempt = 0;
        store.applyChanges(msg.cursor!, msg.changes!);
      }
      if (msg.type === 'reset') {
        const sock = ws;
        void store.resetCache().then(
          () => {
            if (sock === ws && sock?.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'hello', cursor: store.cursor, epoch: store.epoch }));
            opts.onReset?.();
          },
          () => sock?.close(), // could not bootstrap: reconnect, and the server will say reset again
        );
      }
      if (msg.type === 'resync') opts.onResync?.();
      if (msg.type.startsWith('doc.')) store.live.deliver(msg as unknown as LiveMessage);
    });
    ws.addEventListener('close', (e) => {
      clearInterval(ping);
      clearTimeout(steady);
      store.live.detach();
      if (closed) return;
      // 4001 no session (or the 7-day re-check) / 4003 no longer a member: retrying cannot help, the app decides what to show.
      if (e.code === 4001 || e.code === 4003) {
        store.setConn('offline');
        opts.onRefused?.();
        return;
      }
      store.setConn('offline');
      retry();
    });
  };
  // not all clients at the same moment when a server comes back
  const retry = () => {
    clearTimeout(next);
    next = setTimeout(open, Math.min(10_000, 300 * 2 ** attempt++) * (0.75 + Math.random() / 4));
  };
  open();

  return {
    close() {
      closed = true;
      clearTimeout(next);
      ws?.close();
    },
    /** After `onRefused`, when it turned out that this person may be here: connect again. */
    again() {
      if (!closed && ws?.readyState !== WebSocket.OPEN && ws?.readyState !== WebSocket.CONNECTING) retry();
    },
    /** Test hook: drop the socket as a network blip would. */
    drop() {
      ws?.close();
    },
  };
}
