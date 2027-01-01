/**
 * A text people write together, on this side (ADR 0030): its Yjs document, and what keeps it the same as everyone else's over
 * the socket the app already has. Imported as `@koles/client/collab` by a module with an editor, so that Yjs is loaded with it.
 *
 * Nothing typed is thrown away: an edit is `unsent` until the server has stored it, a lost connection sends what the server
 * lacks when it is back, and a text whose screen was left stays until it is stored (`collabOf`).
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, modifyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { LiveChannel, LiveMessage } from './live.ts';
import { personHue } from './person-colour.ts';
import { useMe, useStore } from './react.tsx';

/** Typing is sent in pieces of this length… */
const SEND_MS = 100;
/** …a caret's moves more seldom. */
const CARET_MS = 200;
const RETRY_MS = { first: 1_000, last: 30_000 };
/** A screen that closes and opens again at once (a tab moved to another pane) finds its text as it was. */
const LINGER_MS = 2_000;

/** What comes from the server is not sent back to it. */
const REMOTE = Symbol('remote');

const toBase64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s: unknown) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));

export interface CollabState {
  /**
   * `connecting` — not read yet; `live`; `offline` — what is typed waits for the connection; `closed` — the object is gone, or not
   * for this person any more.
   */
  status: 'connecting' | 'live' | 'offline' | 'closed';
  /** It was read at least once: there is a text to show. */
  ready: boolean;
  /** May this person write? */
  write: boolean;
  /** Something typed here is not stored by the server yet. */
  unsent: boolean;
  /** Why the server does not take it: `body_too_large`, `quota_exceeded`, `forbidden`… The text stays here. */
  error: { code: string; message: string } | null;
}

export class CollabSession {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  readonly id: string;
  private readonly live: LiveChannel;
  private readonly nameOf: (accountId: string) => string;
  private state: CollabState = { status: 'connecting', ready: false, write: false, unsent: false, error: null };
  private readonly watchers = new Set<() => void>();
  private readonly unlisten: () => void;
  /** Read at least once: before that there is nothing to type into. */
  private opened = false;
  /** Answered since the socket opened. */
  private answered = false;
  /** Typed and not sent. */
  private queue: Uint8Array[] = [];
  private sent = 0;
  private acked = 0;
  /** The server did not take an edit: the next one sends everything it lacks. */
  private refused = false;
  private failures = 0;
  private sending: ReturnType<typeof setTimeout> | undefined;
  private caret: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(live: LiveChannel, id: string, nameOf: (accountId: string) => string = () => 'Someone') {
    this.live = live;
    this.id = id;
    this.nameOf = nameOf;
    this.doc.on('update', this.typed);
    this.awareness.on('update', this.moved);
    this.unlisten = live.listen(id, { up: () => this.open(), down: () => this.down(), message: (m) => this.take(m) });
    if (!live.up) this.set({ status: 'offline' });
  }

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  };

  private set(next: Partial<CollabState>) {
    const s = { ...this.state, ...next };
    if (s.status === this.state.status && s.ready === this.state.ready && s.write === this.state.write && s.unsent === this.state.unsent && s.error?.code === this.state.error?.code) return;
    this.state = s;
    for (const fn of this.watchers) fn();
  }

  /* ------------------------------------------------------------ the connection */

  private open() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.answered = false;
    this.live.send({ type: 'doc.open', id: this.id, client: this.doc.clientID, ...(this.opened && { sv: toBase64(Y.encodeStateVector(this.doc)) }) });
  }

  private openLater() {
    if (this.retry) return;
    const wait = Math.min(RETRY_MS.last, RETRY_MS.first * 2 ** this.failures++) * (0.75 + Math.random() / 4);
    this.retry = setTimeout(() => this.live.up && this.open(), wait);
  }

  private down() {
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.sending);
    this.answered = false;
    this.others([...this.awareness.getStates().keys()].filter((c) => c !== this.doc.clientID));
    if (this.state.status !== 'closed') this.set({ status: 'offline' });
  }

  private take(m: LiveMessage) {
    switch (m.type) {
      case 'doc.state': {
        Y.applyUpdate(this.doc, fromBase64(m.update), REMOTE);
        this.opened = this.answered = true;
        this.refused = false;
        // What it has not stored, whatever became of the edits on their way. A document that is only read sends nothing.
        const sv = fromBase64(m.sv);
        this.queue = this.state.unsent || this.ahead(sv) ? [Y.encodeStateAsUpdate(this.doc, sv)] : [];
        this.acked = this.sent;
        this.set({ status: 'live', ready: true, write: !!m.write, unsent: this.queue.length > 0, error: this.queue.length > 0 && !m.write ? { code: 'forbidden', message: 'you may read this document but not change it' } : null });
        this.flush();
        this.sendCaret();
        return;
      }
      case 'doc.update': // it may come before the first `doc.state`: Yjs keeps it until the rest is here
        Y.applyUpdate(this.doc, fromBase64(m.update), REMOTE);
        return;
      case 'doc.ack':
        if (!this.answered || this.refused) return;
        this.acked = Math.max(this.acked, Number(m.n));
        this.failures = 0;
        if (this.queue.length) this.soon();
        this.settled();
        return;
      case 'doc.aware': {
        // whose caret it is the server says, not its sender
        const from = String(m.from);
        const user = { id: from, name: this.nameOf(from), color: caretColour(from) };
        applyAwarenessUpdate(this.awareness, modifyAwarenessUpdate(fromBase64(m.update), (s: object | null) => s && { ...s, user }), REMOTE);
        return;
      }
      case 'doc.who':
        this.sendCaret();
        return;
      case 'doc.gone':
        this.others([Number(m.client)]);
        return;
      case 'doc.closed':
        this.set({ status: 'closed', write: false });
        return;
      case 'doc.refused':
        this.refusal(String(m.code), String(m.message), m.n !== undefined);
    }
  }

  private refusal(code: string, message: string, edit: boolean) {
    if (code === 'not_found' || code === 'not_a_member') this.set({ status: 'closed', write: false, error: this.state.unsent ? { code, message } : null });
    else if (code === 'unavailable') this.openLater(); // the server's own trouble
    else if (code === 'forbidden') this.set({ write: false, error: { code, message }, ...(!edit && { status: 'closed' }) });
    else {
      // Too large: the text stays, and the next edit tries again with all of it. Not opened: too many of them are open.
      if (edit) this.refused = true;
      else this.openLater();
      this.set({ error: { code, message } });
    }
  }

  /** Does this document have insertions the state vector lacks? */
  private ahead(sv: Uint8Array) {
    const theirs = Y.decodeStateVector(sv);
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(this.doc))) if (clock > (theirs.get(client) ?? 0)) return true;
    return false;
  }

  /* ------------------------------------------------------------ edits */

  private typed = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE) return;
    this.queue.push(update);
    this.set({ unsent: true });
    if (!this.refused) this.soon();
    else if (this.answered) this.openLater();
  };

  private soon() {
    clearTimeout(this.sending);
    this.sending = setTimeout(() => this.flush(), SEND_MS);
  }

  /** Sends what was typed; one edit at a time is on its way, unless the page is being left. */
  flush(now = false) {
    if (!this.answered || this.refused || !this.state.write || !this.queue.length) return;
    if (this.acked < this.sent && !now) return; // its answer sends the rest
    clearTimeout(this.sending);
    const update = this.queue.length === 1 ? this.queue[0]! : Y.mergeUpdates(this.queue);
    this.queue = [];
    this.live.send({ type: 'doc.push', id: this.id, n: ++this.sent, update: toBase64(update) });
  }

  private settled() {
    if (!this.queue.length && this.acked >= this.sent) this.set({ unsent: false, error: null });
  }

  /* ------------------------------------------------------------ carets */

  private moved = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === REMOTE || ![...added, ...updated, ...removed].includes(this.doc.clientID)) return;
    this.caret ??= setTimeout(() => this.sendCaret(), CARET_MS);
  };

  private sendCaret() {
    clearTimeout(this.caret);
    this.caret = undefined;
    if (this.answered && this.awareness.getLocalState()) this.live.send({ type: 'doc.aware', id: this.id, update: toBase64(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])) });
  }

  private others(clients: number[]) {
    removeAwarenessStates(this.awareness, clients.filter((c) => c !== this.doc.clientID), REMOTE);
  }

  destroy() {
    for (const t of [this.sending, this.caret, this.retry]) clearTimeout(t);
    this.unlisten();
    this.live.send({ type: 'doc.close', id: this.id });
    this.awareness.destroy();
    this.doc.destroy();
  }
}

/** A caret's colour: the person's hue, dark enough for the white name on it in both themes. */
export const caretColour = (accountId: string) => `hsl(${personHue(accountId)} 60% 38%)`;

/* ------------------------------------------------------------ for screens */

interface Held {
  session: CollabSession;
  uses: number;
  end?: ReturnType<typeof setTimeout>;
}
const held = new WeakMap<LiveChannel, Map<string, Held>>();
const unsent = new Set<CollabSession>();

const beforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
/** The browser asks before it closes a page with something not stored. */
function guard(s: CollabSession) {
  const on = s.getState().unsent;
  if (on === unsent.has(s)) return;
  const was = unsent.size;
  if (on) unsent.add(s);
  else unsent.delete(s);
  if (typeof window === 'undefined' || !!was === !!unsent.size) return;
  if (unsent.size) window.addEventListener('beforeunload', beforeUnload);
  else window.removeEventListener('beforeunload', beforeUnload);
}

/** The session of a text, one for all the screens that show it. `release` ends it — once what was typed is stored. */
export function collabOf(live: LiveChannel, id: string, nameOf?: (accountId: string) => string): { session: CollabSession; release(): void } {
  let all = held.get(live);
  if (!all) held.set(live, (all = new Map()));
  let h = all.get(id);
  if (!h || h.session.getState().status === 'closed') {
    const session = new CollabSession(live, id, nameOf);
    session.subscribe(() => guard(session));
    h = { session, uses: 0 };
    all.set(id, h);
  }
  const mine = h;
  const sessions = all;
  mine.uses++;
  if (!mine.session.awareness.getLocalState()) mine.session.awareness.setLocalState({});
  clearTimeout(mine.end);
  let released = false;
  const end = () => {
    if (mine.uses) return;
    const { unsent: left, status } = mine.session.getState();
    if (left && status !== 'closed') {
      mine.end = setTimeout(end, LINGER_MS); // offline, perhaps for hours
      return;
    }
    unsent.delete(mine.session);
    if (!unsent.size && typeof window !== 'undefined') window.removeEventListener('beforeunload', beforeUnload);
    mine.session.destroy();
    if (sessions.get(id) === mine) sessions.delete(id);
  };
  return {
    session: mine.session,
    release: () => {
      if (released) return;
      released = true;
      mine.uses--;
      mine.session.flush(true);
      if (mine.uses) return;
      mine.session.awareness.setLocalState(null);
      clearTimeout(mine.end);
      mine.end = setTimeout(end, LINGER_MS);
    },
  };
}

const never = () => () => {};
const nothing = () => null;

/** The text of the object `id` while the screen is open; null — not yet. */
export function useCollab(id: string): { session: CollabSession; state: CollabState } | null {
  const store = useStore();
  const me = useMe();
  const members = useRef(me.members);
  useEffect(() => void (members.current = me.members), [me.members]);
  const [session, setSession] = useState<CollabSession | null>(null);
  useEffect(() => {
    const h = collabOf(store.live, id, (who) => members.current.find((m) => m.id === who)?.name ?? 'Someone');
    setSession(h.session);
    return () => {
      setSession(null);
      h.release();
    };
  }, [store, id]);
  const state = useSyncExternalStore(session?.subscribe ?? never, session?.getState ?? nothing);
  return session && state ? { session, state } : null;
}
