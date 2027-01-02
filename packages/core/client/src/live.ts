/**
 * The socket's second use (ADR 0030): messages about one object that are not snapshots — the edits of a text people write together.
 * `socket.ts` opens and closes it; whoever wrote the text (`collab.ts`, loaded with an editor) talks through it. No Yjs here: the
 * shell loads this.
 */
export interface LiveMessage {
  type: string;
  id: string;
  [field: string]: unknown;
}

export interface LiveListener {
  /** The socket is open, now or again: what was said before may be lost. */
  up(): void;
  down(): void;
  message(m: LiveMessage): void;
}

export class LiveChannel {
  private wire: ((m: LiveMessage) => void) | null = null;
  private readonly listeners = new Map<string, Set<LiveListener>>();

  get up() {
    return this.wire !== null;
  }

  /** What is said about the object `id`. Calls `up` at once when the socket is open. */
  listen(id: string, l: LiveListener): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(l);
    if (this.wire) l.up();
    return () => {
      set.delete(l);
      if (!set.size && this.listeners.get(id) === set) this.listeners.delete(id);
    };
  }

  /** False: there is no socket, and nothing was sent. */
  send(m: LiveMessage): boolean {
    this.wire?.(m);
    return this.wire !== null;
  }

  /* ------------------------------------------------------------ for the socket */

  attach(wire: (m: LiveMessage) => void) {
    this.wire = wire;
    for (const l of this.all()) l.up();
  }

  detach() {
    if (!this.wire) return;
    this.wire = null;
    for (const l of this.all()) l.down();
  }

  deliver(m: LiveMessage) {
    for (const l of this.listeners.get(m.id) ?? []) l.message(m);
  }

  private all() {
    return [...this.listeners.values()].flatMap((s) => [...s]);
  }
}
