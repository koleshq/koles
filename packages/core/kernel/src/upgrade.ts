/**
 * The guard in front of the WebSocket upgrade. An upgrade request comes before any sign-in, and once Node hands its socket over,
 * an `error` nobody listens to — or a throw in an async listener — ends the whole process. So a stranger must not be able to cause
 * either: whatever goes wrong here costs one connection. @hono/node-ws ≥ 1.3.2 has checks of its own; this does not rely on them.
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

/** An absolute path or an http(s) URL. `//host` is refused: a URL parser reads it as another host, not as a path. */
function validTarget(target: string | undefined): boolean {
  if (!target || /^[/\\]{2}/.test(target)) return false;
  try {
    return /^https?:$/.test(new URL(target, 'http://localhost').protocol);
  } catch {
    return false;
  }
}

/** Routes the server's upgrades to `inject` (injectWebSocket of @hono/node-ws) through the guard. */
export function guardUpgrades(server: Server, inject: (server: Server) => void) {
  const inner = new EventEmitter({ captureRejections: true });
  // The library's listener is async: its rejection lands here with the listener's arguments, not in unhandledRejection.
  Object.assign(inner, {
    [EventEmitter.captureRejectionSymbol]: (err: unknown, _event: string, _req: IncomingMessage, socket: Duplex) => {
      console.error('[ws] upgrade', err);
      socket.destroy();
    },
  });
  inject(inner as unknown as Server);

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A client that leaves (ECONNRESET) is ordinary: Node destroys the socket itself, there is nothing else to do.
    socket.on('error', () => {});
    if (!validTarget(req.url)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    inner.emit('upgrade', req, socket, head);
  });
}
