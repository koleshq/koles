/**
 * After my own message reached the server (M3, D52): `@ai` in it is handed to the server, which answers for the channel
 * and posts the answer (`ai-panel.tsx#askAi`). The inbox side of my messages — what they answer, whom they name — is the
 * server's own since ADR 0020 (`subscribers.ts`: a message sent through the API or another device counts the same); the
 * `@ai` call stays the client's by D52 (the answer is asked for in the caller's session, `POST /v1/ai/ask { post: true }`).
 *
 *   my messages   `watchMine` follows the person's own `core.message.post` / `edit` of a channel from the queue of the sync
 *                 store (whichever composer sent it: the feed, a topic, a thread) until the server has it, then hands it
 *                 on — once per message and change.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useMe, useStore, type ClientEntity, type Me, type MessageData, type SyncStore } from '@koles/client';
import { CHANNEL, type ChannelData } from '../shared.ts';
import { dataOf } from './snapshot.ts';

/** One of my messages as the queue had it. */
export interface MineSent {
  kind: 'post' | 'edit';
  id: string;
  body: string;
}

/** The person's own messages in the queue now (a batch's steps too). */
export function pendingMine(pending: SyncStore['pending']): Array<MineSent & { key: string }> {
  const out: Array<MineSent & { key: string }> = [];
  for (const p of pending) {
    const steps = p.kind === 'batch' ? ((p.input as { steps?: Array<{ command: string; input: unknown }> }).steps ?? []) : [{ command: p.command, input: p.input }];
    for (const st of steps) {
      const i = st.input as { id?: string; body?: string } | null;
      if (!i?.id || typeof i.body !== 'string') continue;
      if (st.command === 'core.message.post') out.push({ key: `post:${i.id}`, kind: 'post', id: i.id, body: i.body });
      if (st.command === 'core.message.edit') out.push({ key: `edit:${i.id}:${p.key}`, kind: 'edit', id: i.id, body: i.body });
    }
  }
  return out;
}

export type MineHandler = (store: SyncStore, me: Me, sent: MineSent, m: ClientEntity & { data: MessageData }) => void | Promise<void>;

/** How long a message that left the queue is waited for (the stream bringing it) before it is let go — a refused one never comes. */
const WAIT_MS = 60_000;

/**
 * Follow my messages from the queue until the server has them (out of the queue, the stream brought the message — its text,
 * for an edit), then run the handlers once. A refused one leaves the queue and never arrives: dropped after `WAIT_MS`.
 */
export function watchMine(store: SyncStore, meOf: () => Me, handlers: readonly MineHandler[]): () => void {
  const waiting = new Map<string, MineSent & { since: number }>();
  const done = new Set<string>();
  let scheduled = false;
  const check = () => {
    scheduled = false;
    const now = Date.now();
    const queued = new Set<string>();
    for (const s of pendingMine(store.pending)) {
      queued.add(s.key);
      if (!waiting.has(s.key) && !done.has(s.key)) waiting.set(s.key, { ...s, since: now });
    }
    const me = meOf();
    for (const [key, s] of waiting) {
      if (queued.has(key)) {
        s.since = now; // the wait counts from when it left the queue (an offline queue may hold it long)
        continue;
      }
      const m = store.visible().get(s.id) as (ClientEntity & { data: MessageData }) | undefined;
      const arrived = !!m && m.type === 'core.message' && m.data.authorId === me.account.id && !m.data.deleted && (s.kind === 'post' || m.data.body === s.body);
      if (arrived) {
        waiting.delete(key);
        done.add(key);
        for (const h of handlers) void Promise.resolve(h(store, me, s, m)).catch((e: unknown) => console.warn('messenger: after sending', e));
      } else if (now - s.since > WAIT_MS) waiting.delete(key);
    }
  };
  // a store listener must not write into the store it is told about: look after the current change
  const later = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(check);
  };
  const off = store.subscribe(later);
  const timer = setInterval(later, 2000); // the stream may bring the message without a queue change
  later();
  return () => {
    off();
    clearInterval(timer);
  };
}

/** The messenger channel a discussion belongs to (null — not a channel's). */
export function channelOfDiscussion(store: SyncStore, discussionId: string): (ChannelData & { id: string }) | null {
  for (const e of store.entitiesOf(CHANNEL)) {
    const d = dataOf<ChannelData>(e);
    if (d.discussionId === discussionId) return { ...d, id: e.id };
  }
  return null;
}

/** Mounted by the module's background: the handlers run for this person's messages while the space is open. */
export function useMineWatcher(handlers: readonly MineHandler[]) {
  const store = useStore();
  const me = useMe();
  const live = useRef(me);
  useLayoutEffect(() => {
    live.current = me;
  });
  useEffect(() => watchMine(store, () => live.current, handlers), [store, handlers]);
}
