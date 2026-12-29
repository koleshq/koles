/**
 * The feed of a `chat` channel or a DM (mod-messenger-ux «Каналы и режимы», prototype `ChannelView#ChatFeed`) — built from
 * the core's discussion UI (`@koles/client`: `MessageRow`, `Composer`, `Thread`, pages of `core.message`, D24): the
 * top-level messages in pages of 50, older ones as the reader scrolls up (the top message stays put), day dividers, **“New”**
 * before the first message someone else wrote after the person's mark, and the read rule — at the end of the feed for 4 s
 * with the tab visible → `messenger.read.mark`. A thread opens on the right and counts as read when opened. Under a message
 * (M2): the cards of the objects made from it and the AI's extract chip. M4: the composer records voice messages (the
 * composer's tool, main and thread), a voice file plays with its transcript, a forward shows its original, the author's
 * status marks the avatar, and a quote leads to its original — here, or in its own channel (`go/<id>`, `?m=`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  Composer,
  DayDivider,
  MessageRow,
  Thread,
  continuesGroup,
  dayLabel,
  draftKeyOf,
  excerpt,
  mentionable,
  mentionsIn,
  sameDay,
  useEntity,
  useFeed,
  useFilesIndex,
  useMe,
  usePeople,
  useRelationIndex,
  useStore,
  useToasts,
  useModulePath,
  useUndoToast,
  type ComposerHandle,
  type ComposerTool,
  type MessageEntity,
  type RowActions,
  type RowDecor,
} from '@koles/client';
import { READ_DWELL_MS, firstUnreadIndex, useForwards, useStatusBook, type Channel, type StatusBook } from './model.ts';
import { ExtractChip } from './extract.tsx';
import { SourceCards } from './cards.tsx';
import { VoicePlayer, isVoice } from './voice-player.tsx';
import { VoiceRecorder } from './voice-recorder.tsx';
import { MessageLead } from './forward.tsx';
import { StatusBadge, StatusMark, useViewerZone } from './status.tsx';

/** The composer's tools on the messenger's screens (M4): the voice recorder. */
export const COMPOSER_TOOLS: readonly ComposerTool[] = [VoiceRecorder];

/** How the messenger draws parts of a row (M4): a voice file plays, a forward shows its original, a status marks the author. */
function decorOf(readOnly: boolean, book: StatusBook, zone: string | undefined, forwards: ReturnType<typeof useForwards>): RowDecor {
  return {
    file: (f) => (isVoice(f) ? <VoicePlayer file={f} readOnly={readOnly} /> : null),
    avatar: (id) => <StatusMark s={book.map.get(id)} at={book.at} zone={zone} />,
    author: (id) => <StatusBadge s={book.map.get(id)} at={book.at} zone={zone} />,
    before: (m, files) => <MessageLead m={m} files={files} fwd={forwards.get(m.id)} />,
  };
}

const LOAD_AHEAD_PX = 200;
const AT_END_PX = 24;

/**
 * The row actions of a discussion (the same as the core's `<Discussion>`): react, thread, quote, edit, delete with Undo.
 * `readOnly` — an archived channel (ADR 0019 §2): rows are read, threads open; no reaction, reply, quote or edit.
 */
export function useRowActions(opts: {
  openThread: (id: string) => void;
  composer: () => ComposerHandle | null;
  audience?: readonly string[] | null;
  readOnly?: boolean;
  /** Whether a message is on this screen (a quote's original to flash here); not — it opens where it is (`go/<id>`). */
  present?: (id: string) => boolean;
}) {
  const store = useStore();
  const path = useModulePath();
  const undoToast = useUndoToast();
  const toasts = useToasts();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const people = usePeople();
  const me = useMe();
  const live = useRef(opts);
  const where = useRef(path);
  useLayoutEffect(() => {
    live.current = opts;
    where.current = path;
  });
  const candidates = useMemo(() => mentionable(people.list, opts.audience, me.account.id), [people.list, opts.audience, me.account.id]);
  // M4: what the rows draw besides the core's (stable while it stays the same — the rows are memoized)
  const book = useStatusBook();
  const zone = useViewerZone();
  const forwards = useForwards();
  const decor = useMemo(() => decorOf(!!opts.readOnly, book, zone, forwards), [opts.readOnly, book, zone, forwards]);
  const actions = useMemo<RowActions>(
    () => ({
      react: (id, emoji, on) => void store.run(on ? 'core.message.react' : 'core.message.unreact', { id, emoji }),
      openThread: (id) => {
        setEditingId(null);
        live.current.openThread(id);
      },
      quote: (m) => live.current.composer()?.quote({ id: m.id, authorId: m.data.authorId, authorName: m.data.authorName, body: m.data.body }),
      startEdit: (id) => setEditingId(id),
      cancelEdit: () => {
        setEditingId(null);
        live.current.composer()?.focus();
      },
      saveEdit: (id, body) => {
        store.run('core.message.edit', { id, body, mentions: mentionsIn(body, candidates) });
        setEditingId(null);
        live.current.composer()?.focus();
      },
      remove: (m) => {
        const h = store.runBatch([{ command: 'core.message.delete', input: { id: m.id } }]);
        const what = excerpt(m.data.body, 40);
        if (undoToast) undoToast.show(h.txId, what ? `Deleted “${what}”` : 'Deleted a message', h);
        else h.catch((e: unknown) => toasts?.show({ id: `delete:${m.id}`, text: `Not deleted: ${(e as Error).message}` }));
        setEditingId((x) => (x === m.id ? null : x));
      },
      jump: (id) => {
        if (live.current.present?.(id) ?? true) setFlash((f) => ({ id, n: (f?.n ?? 0) + 1 }));
        else where.current.navigate(`go/${id}`);
      },
      readOnly: !!opts.readOnly,
      decor,
    }),
    [store, undoToast, toasts, candidates, opts.readOnly, decor],
  );
  return { actions, editingId, setEditingId, flash };
}

/**
 * The read rule (prototype `READ_DWELL_MS`): the reader is at the end of the feed and stays there 4 s with the tab visible —
 * then `onRead`. Leaving the end or hiding the tab before that keeps everything unread.
 */
export function useReadDwell(scroller: RefObject<HTMLDivElement | null>, unread: boolean, onRead: () => void) {
  const timer = useRef<number | undefined>(undefined);
  const run = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    run.current = () => {
      const el = scroller.current;
      const atEnd = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < AT_END_PX;
      if (atEnd && unread && document.visibilityState === 'visible') {
        timer.current ??= window.setTimeout(() => {
          timer.current = undefined;
          onRead();
        }, READ_DWELL_MS);
      } else if (timer.current !== undefined) {
        window.clearTimeout(timer.current);
        timer.current = undefined;
      }
    };
  });
  const check = useCallback(() => run.current(), []);
  useEffect(() => {
    const id = window.setTimeout(check, 50);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener('visibilitychange', check);
      window.clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [check]);
  // something new arrived while the reader sits at the end: the dwell starts again
  useEffect(() => check(), [unread, check]);
  return check;
}

/** Pages read back (50 messages each) to find a message opened by its address before giving up. */
export const FIND_PAGES = 40;

/**
 * A message opened by its address (`?m=<id>` — a search hit, an inbox item) that is not on screen yet: older pages are read
 * until it is (at most `FIND_PAGES`), then it is scrolled to and flashed once (`jump`).
 */
export function useFocusMessage(focus: string | undefined, present: boolean, page: { done: boolean; loading: boolean; error: string | null; loadMore: () => Promise<void> }, jump: (id: string) => void) {
  const tries = useRef(0);
  const shown = useRef<string | null>(null);
  const { done, loading, error, loadMore } = page;
  useEffect(() => {
    if (!focus || shown.current === focus) return;
    if (present) {
      shown.current = focus;
      jump(focus);
    } else if (!done && !loading && !error && tries.current < FIND_PAGES) {
      tries.current++;
      void loadMore().catch(() => undefined);
    }
  }, [focus, present, done, loading, error, loadMore, jump]);
}

/** Who sees the channel's discussion (its audience) — whom the composer offers to @-mention. */
export function useAudience(discussionId: string): readonly string[] | null | undefined {
  return useEntity<{ audience?: string[] | null }>(discussionId)?.data.audience;
}

export function NewDivider() {
  return (
    <div className="relative my-1 flex items-center px-4" data-testid="messenger-new-divider" role="separator" aria-label="New messages">
      <div className="h-px flex-1 bg-red-400" />
      <span className="ml-2 text-[11px] font-semibold tracking-wide text-red-600 uppercase">New</span>
    </div>
  );
}

export interface ChatFeedProps {
  channel: Channel;
  /** A message to bring into view and flash (`?m=`). */
  focus?: string;
  /** Drawn above the messages, inside the scroller (the beginning of the channel). */
  header?: ReactNode;
  /** No composer (an archived channel, a public one the person has not joined): what stands in its place. */
  footer?: ReactNode;
}

export function ChatFeed({ channel, header, footer, focus }: ChatFeedProps) {
  const store = useStore();
  const me = useMe();
  const target = useMemo(() => ({ discussionId: channel.discussionId }), [channel.discussionId]);
  const { top, page } = useFeed(target, channel.discussionId);
  const audience = useAudience(channel.discussionId);
  const filesOf = useFilesIndex();
  const relationsOf = useRelationIndex();
  const main = useRef<ComposerHandle>(null);
  const side = useRef<ComposerHandle>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const openThread = useCallback(
    (id: string) => {
      setThreadId(id);
      if (channel.read?.topics[id]?.n) store.run('messenger.read.topic', { channelId: channel.id, messageId: id });
    },
    [store, channel.id, channel.read],
  );
  const shown = useRef<ReadonlySet<string>>(new Set());
  const { actions, editingId, setEditingId, flash } = useRowActions({ openThread, composer: () => (threadId ? side.current : main.current), audience, readOnly: channel.archived, present: (id) => shown.current.has(id) });
  useFocusMessage(focus, top.some((m) => m.id === focus), page, actions.jump);
  // “New”: where the person's mark was when the channel opened (stays for this visit, as in the prototype)
  const [since] = useState(() => (channel.unread > 0 ? (channel.read?.lastReadAt ?? null) : null));
  const firstNew = firstUnreadIndex(top, since, me.account.id);
  useLayoutEffect(() => {
    shown.current = new Set(top.map((m) => m.id));
  }, [top]);

  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const started = useRef(false);
  const newest = useRef<string | null>(null);
  const atEnd = useRef(true);
  const { done, loading, loadMore, error } = page;
  const markRead = useCallback(() => store.run('messenger.read.mark', { channelId: channel.id }), [store, channel.id]);
  const checkDwell = useReadDwell(scroller, channel.unread > 0, markRead);

  const loadOlder = useCallback(() => {
    const el = scroller.current;
    if (!el || done || loading) return;
    const first = el.querySelector<HTMLElement>('[data-msg]');
    anchor.current = first ? { id: first.dataset.msg!, offset: first.offsetTop - el.scrollTop } : null;
    loadMore().catch(() => undefined);
  }, [done, loading, loadMore]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (anchor.current) {
      const a = el.querySelector<HTMLElement>(`[data-msg="${anchor.current.id}"]`);
      if (a) el.scrollTop = a.offsetTop - anchor.current.offset;
      if (!loading) anchor.current = null;
    }
    const last = top.at(-1);
    if (!started.current) {
      if (!top.length) return;
      started.current = true;
      newest.current = last!.id;
      const divider = el.querySelector<HTMLElement>('[data-testid="messenger-new-divider"]');
      el.scrollTop = divider ? Math.max(0, divider.offsetTop - 80) : el.scrollHeight;
    } else if (last && last.id !== newest.current) {
      newest.current = last.id;
      if (atEnd.current || last.data.authorId === me.account.id) el.scrollTop = el.scrollHeight;
    }
    if (el.scrollHeight <= el.clientHeight && !done && !loading && !error) loadOlder();
    checkDwell();
  }, [top, loading, done, error, me.account.id, loadOlder, checkDwell]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (el.scrollTop < LOAD_AHEAD_PX && started.current) loadOlder();
    checkDwell();
  };

  const editLast = useCallback(() => {
    const mine = top.findLast((m) => m.data.authorId === me.account.id && !m.data.deleted);
    if (!mine) return false;
    setEditingId(mine.id);
    return true;
  }, [top, me.account.id, setEditingId]);

  const threadRoot = threadId ? (store.visible().get(threadId) as MessageEntity | undefined) : undefined;

  return (
    <div className="relative flex min-h-0 flex-1" data-testid="messenger-chat">
      <div className="flex min-w-0 flex-1 flex-col">
        <div ref={scroller} onScroll={onScroll} data-testid="feed" className="min-h-0 flex-1 overflow-y-auto pt-2 pb-2 [overflow-anchor:none]">
          <div className="px-4 py-2 text-center text-[11.5px] text-zinc-400" data-testid="feed-top">
            {error ? (
              <button type="button" onClick={loadOlder} className="text-red-600 hover:underline">
                Couldn’t load earlier messages — retry
              </button>
            ) : loading ? (
              'Loading earlier messages…'
            ) : done ? null : (
              <button type="button" onClick={loadOlder} className="hover:underline">
                Load earlier messages
              </button>
            )}
          </div>
          {done && header}
          {top.map((m, i) => {
            const prev = top[i - 1];
            const newDay = !prev || !sameDay(prev.data.createdAt, m.data.createdAt);
            return (
              <div key={m.id} data-focused={focus === m.id || undefined}>
                {newDay && <DayDivider label={dayLabel(m.data.createdAt)} />}
                {i === firstNew && <NewDivider />}
                <MessageRow
                  m={m}
                  showHeader={newDay || i === firstNew || !continuesGroup(prev?.data, m.data)}
                  editing={editingId === m.id}
                  pending={store.isPending(m.id)}
                  files={filesOf(m.id)}
                  relations={relationsOf(m.id)}
                  flash={flash?.id === m.id ? flash.n : 0}
                  actions={actions}
                />
                <SourceCards messageId={m.id} body={m.data.body} relations={relationsOf(m.id)} />
                <ExtractChip m={m} relations={relationsOf(m.id)} readOnly={channel.archived} files={filesOf(m.id)} />
              </div>
            );
          })}
        </div>
        {footer ?? <Composer ref={main} target={target} draftKey={draftKeyOf(channel.discussionId)} placeholder={channel.kind === 'dm' ? 'Write a message…' : `Message #${channel.name}`} audience={audience} onEditLast={editLast} tools={COMPOSER_TOOLS} />}
      </div>
      {threadRoot && (
        // on a phone (< 768 px, MB2) the thread slides over the channel instead of beside it
        <aside className="flex w-[380px] shrink-0 flex-col border-l border-zinc-200 bg-white max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full max-md:border-l-0" data-testid="messenger-thread">
          <Thread key={threadRoot.id} target={target} root={threadRoot} audience={audience} editingId={editingId} flash={flash} actions={actions} onClose={() => setThreadId(null)} composerRef={side} composerTools={channel.archived || !channel.mine ? undefined : COMPOSER_TOOLS} />
        </aside>
      )}
    </div>
  );
}
