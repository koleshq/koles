/**
 * The feed of a discussion (ADR 0018 §1–2, the prototype's chat feed): the top-level messages oldest → newest, read in
 * pages of 50 (`usePage` over `GET /v1/entities/page`), older pages loading as the reader scrolls up — the message at the
 * top stays where it was (no jump); consecutive messages of one author grouped, day dividers, and “N new messages ↓” when
 * someone writes while the reader is scrolled up (at the bottom the feed follows; my own message always scrolls to it).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '../icons.tsx';
import { useEntities, usePage, useMe, useStore, type PageView } from '../react.tsx';
import { FILE_TYPE } from '../attachments.tsx';
import type { ClientRelation } from '../store.ts';
import { MessageRow, type FileEntity, type RowActions } from './message-row.tsx';
import { belongs, chronological, continuesGroup, dayLabel, feedQuery, sameDay, type DiscussionRef, type MessageData, type MessageEntity } from './model.ts';

const NONE: readonly never[] = [];
/** How close to the top (px) the reader gets before the next older page loads. */
const LOAD_AHEAD_PX = 200;
const AT_BOTTOM_PX = 40;
/**
 * The read rule of a discussion (the messenger's `READ_DWELL_MS`, T1/D31): the reader stays at the bottom of the feed this
 * long with the tab visible — then it is seen (`FeedProps.onSeen`), and again after each new message while they stay.
 */
export const SEEN_DWELL_MS = 4000;

function useVersion() {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getVersion);
}

/**
 * Per-id lists (files of a message, relations of a message) that keep their identity while their content is the same —
 * so memoized rows re-render only when their own lists change.
 */
function useStableLists<T extends { id: string }>(build: () => Map<string, T[]>, sig: (x: T) => string, deps: unknown[]): (id: string) => readonly T[] {
  const cache = useRef(new Map<string, { key: string; list: T[] }>());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuilt when the caller's deps change
  const by = useMemo(build, deps);
  return useCallback(
    (id: string) => {
      const list = by.get(id);
      if (!list) return NONE;
      const key = list.map(sig).join('|');
      const c = cache.current.get(id);
      if (c && c.key === key) return c.list;
      cache.current.set(id, { key, list });
      return list;
    },
    [by, sig],
  );
}

const fileSig = (f: FileEntity) => `${f.id}:${f.version}`;
const relSig = (r: ClientRelation) => r.id;

/** Files by the message they are attached to (`core.file` with `parentId`), oldest first. */
export function useFilesIndex(): (messageId: string) => readonly FileEntity[] {
  const store = useStore();
  const files = useEntities(FILE_TYPE); // re-built only when a file changes
  return useStableLists<FileEntity>(
    () => {
      const by = new Map<string, FileEntity[]>();
      for (const e of files) {
        const f = e as FileEntity;
        const list = by.get(f.data.parentId);
        if (list) list.push(f);
        else by.set(f.data.parentId, [f]);
      }
      for (const list of by.values()) list.sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
      return by;
    },
    fileSig,
    [store, files],
  );
}

/** Relations by entity (either end). */
export function useRelationIndex(): (id: string) => readonly ClientRelation[] {
  const store = useStore();
  const v = useSyncExternalStore(store.subscribe, store.relationsVersion);
  return useStableLists<ClientRelation>(() => new Map(store.relationIndex()), relSig, [store, v]);
}

/** The feed's slice: every message of the root in pages, and the top-level ones of this discussion, oldest first. */
export function useFeed(target: DiscussionRef, root: string): { top: MessageEntity[]; page: PageView<MessageData> } {
  // The slice holds no "hole": the stream's older messages wait for their page in the store, not here.
  const page = usePage<MessageData>(feedQuery(root));
  const { discussionId, subjectId } = target;
  const top = useMemo(
    () => chronological(page.items.filter((e) => belongs({ discussionId, subjectId }, e) && !e.data.parentId)),
    [page.items, discussionId, subjectId],
  );
  return { top, page };
}

export interface FeedProps {
  top: readonly MessageEntity[];
  page: PageView<MessageData>;
  editingId: string | null;
  flash: { id: string; n: number } | null;
  actions: RowActions;
  /** Shown when the discussion has no message yet. */
  empty?: string;
  /** The reader has read to the end (`SEEN_DWELL_MS` at the bottom, the tab visible): the newest message's createdAt. */
  onSeen?: (newestAt: string) => void;
}

/** Whether the wait for “seen” runs: someone listens, there is a newest message not told yet, the reader is at the bottom, the tab is visible. */
export const armsSeen = (s: { wants: boolean; newestAt: string | null; atBottom: boolean; visible: boolean; told: string | null }) =>
  s.wants && !!s.newestAt && s.atBottom && s.visible && s.told !== s.newestAt;

/** `onSeen` after `SEEN_DWELL_MS` at the bottom with the tab visible — once per newest message; leaving the bottom or hiding the tab restarts the wait. */
function useSeenDwell(newestAt: string | null, atBottom: boolean, bottomRef: { current: boolean }, onSeen: ((at: string) => void) | undefined) {
  const told = useRef<string | null>(null);
  const cb = useRef(onSeen);
  useLayoutEffect(() => {
    cb.current = onSeen;
  });
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  const wants = !!onSeen;
  useEffect(() => {
    if (!newestAt || !armsSeen({ wants, newestAt, atBottom, visible, told: told.current })) return undefined;
    const id = window.setTimeout(() => {
      if (!bottomRef.current || document.visibilityState !== 'visible') return;
      told.current = newestAt;
      cb.current?.(newestAt);
    }, SEEN_DWELL_MS);
    return () => window.clearTimeout(id);
  }, [wants, newestAt, atBottom, visible, bottomRef]);
}

export function Feed({ top, page, editingId, flash, actions, empty = 'No messages yet.', onSeen }: FeedProps) {
  const me = useMe();
  const store = useStore();
  useVersion(); // pending marks
  const filesOf = useFilesIndex();
  const relationsOf = useRelationIndex();
  const scroller = useRef<HTMLDivElement>(null);
  /** The message that must not move while an older page is prepended, and its distance from the viewport's top. */
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const started = useRef(false);
  const newest = useRef<string | null>(null);
  const bottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  /** The newest message the reader has seen at the bottom (createdAt): later ones from others are “new”. */
  const [seenUpTo, setSeenUpTo] = useState<string | null>(null);
  const { done, loading, loadMore, error } = page;

  const loadOlder = useCallback(() => {
    const el = scroller.current;
    if (!el || done || loading) return;
    const first = el.querySelector<HTMLElement>('[data-msg]');
    anchor.current = first ? { id: first.dataset.msg!, offset: first.offsetTop - el.scrollTop } : null;
    loadMore().catch(() => undefined);
  }, [done, loading, loadMore]);

  const newestAt = top.at(-1)?.data.createdAt ?? null;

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
      el.scrollTop = el.scrollHeight;
    } else if (last && last.id !== newest.current) {
      newest.current = last.id;
      // at the bottom the feed follows; my own message always brings me down to it
      if (bottomRef.current || last.data.authorId === me.account.id) el.scrollTop = el.scrollHeight;
    }
    // a first page that does not fill the viewport: read further back at once
    if (el.scrollHeight <= el.clientHeight && !done && !loading && !error) loadOlder();
  }, [top, loading, done, error, me.account.id, loadOlder]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_PX;
    bottomRef.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    if ((bottom || seenUpTo === null) && newestAt !== seenUpTo) setSeenUpTo(newestAt);
    if (el.scrollTop < LOAD_AHEAD_PX && started.current) loadOlder();
  };

  useSeenDwell(newestAt, atBottom, bottomRef, onSeen);

  const fresh = atBottom || seenUpTo === null ? 0 : top.filter((m) => m.data.createdAt > seenUpTo && m.data.authorId !== me.account.id).length;
  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight });
  };

  const rows = useMemo(
    () =>
      top.map((m, i) => {
        const prev = top[i - 1];
        const newDay = !prev || !sameDay(prev.data.createdAt, m.data.createdAt);
        return { m, newDay, showHeader: newDay || !continuesGroup(prev?.data, m.data) };
      }),
    [top],
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={onScroll} data-testid="feed" className="min-h-0 flex-1 overflow-y-auto pt-2 pb-2 [overflow-anchor:none]">
        <div className="px-4 py-2 text-center text-[11.5px] text-zinc-400" data-testid="feed-top">
          {error ? (
            <button type="button" onClick={loadOlder} className="text-red-600 hover:underline">
              Couldn’t load earlier messages — retry
            </button>
          ) : loading ? (
            'Loading earlier messages…'
          ) : done ? (
            top.length ? (
              'This is the beginning of the discussion.'
            ) : null
          ) : (
            <button type="button" onClick={loadOlder} className="hover:underline">
              Load earlier messages
            </button>
          )}
        </div>
        {done && !top.length && (
          <div className="px-4 py-10 text-center text-[13px] text-zinc-400" data-testid="feed-empty">
            {empty}
          </div>
        )}
        {rows.map(({ m, newDay, showHeader }) => (
          <div key={m.id}>
            {newDay && <DayDivider label={dayLabel(m.data.createdAt)} />}
            <MessageRow
              m={m}
              showHeader={showHeader}
              editing={editingId === m.id}
              pending={store.isPending(m.id)}
              files={filesOf(m.id)}
              relations={relationsOf(m.id)}
              flash={flash?.id === m.id ? flash.n : 0}
              actions={actions}
            />
          </div>
        ))}
      </div>
      {fresh > 0 && (
        <button
          type="button"
          onClick={toBottom}
          data-testid="feed-new"
          className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-on-accent shadow-md hover:bg-accent-hover"
        >
          <Icon name="arrowDown" size={13} /> {fresh} new {fresh === 1 ? 'message' : 'messages'}
        </button>
      )}
    </div>
  );
}

export function DayDivider({ label }: { label: string }) {
  return (
    <div className="relative my-2 flex items-center px-4" data-testid="day-divider">
      <div className="h-px flex-1 bg-zinc-200" />
      <span className="mx-2 rounded-full border border-zinc-200 bg-white px-2 py-px text-[11px] font-medium text-zinc-500">{label}</span>
      <div className="h-px flex-1 bg-zinc-200" />
    </div>
  );
}
