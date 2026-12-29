/**
 * T1 — a task's conversation and context (plan § 1.3, § T1; prototype views/TaskView.tsx:83-145 the tabs,
 * 396-417 the Overview's latest messages, 921-970 Linked context; views/CyclePage.tsx the cycle's discussion):
 *
 *   ObjectDiscussion  the Discussion tab of a task (and the “Retro & discussion” tab of a cycle): the core's
 *                     `<Discussion subjectId>` — the very discussion a channel in `object` mode opens (ADR 0009): its
 *                     audience is the object's, @mentions reach the inbox of those who see it (K4).
 *   RecentMessages    the Overview's last three messages of it, with “Open discussion”.
 *   LinkedContext     messages linked as context: a message dragged from a feed (D39) and dropped on the task, the list,
 *                     “Open source” — the message in its conversation, scrolled to and lit (`?m=`, M1) — and unlink with
 *                     Undo; one the reader may not read shows as “A message in a private channel”, nothing of it (M2).
 *   useMessageDrop    the drop target of a dragged message (`MESSAGE_DRAG_TYPE`), and whether one is being dragged now.
 *   useMessage        a message by id: from the store, else read by id in the reader's rights; `hidden` when refused.
 *
 * The messages and discussions are the core's objects; nothing of the messenger is imported.
 */
import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import {
  Avatar,
  Discussion,
  DISCUSSION_TYPE,
  excerpt,
  MESSAGE_DRAG_TYPE,
  rootOf,
  useAiEnabled,
  useEntities,
  useEntity,
  useFeed,
  usePeople,
  useSlots,
  useStore,
  type ClientEntity,
  type DiscussionData,
  type DiscussionEntity,
  type MessageData,
} from '@koles/client';
import { cx, Icon } from './ui.tsx';

/* ------------------------------------------------------------------ the discussion of an object */

/** The discussion bound to an object (a task, a cycle), once its first message made it. */
export function useDiscussionOf(subjectId: string): DiscussionEntity | undefined {
  const all = useEntities<DiscussionData>(DISCUSSION_TYPE);
  return useMemo(() => all.find((d) => d.data.subjectId === subjectId), [all, subjectId]);
}

/** The tab: the object's discussion, with a line on who reads it. */
export function ObjectDiscussion({ subjectId, what, placeholder }: { subjectId: string; what: string; placeholder: string }) {
  const ai = useAiEnabled();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="object-discussion" data-subject={subjectId}>
      <Discussion
        subjectId={subjectId}
        placeholder={placeholder}
        className="flex-1"
        header={
          <div className="mx-4 mt-2 mb-1 flex items-start gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-[12px] text-zinc-500" data-testid="object-discussion-hint">
            <Icon.chat size={13} className="mt-0.5 shrink-0" />
            <span>
              The {what}’s own discussion: everyone who sees the {what} reads it, @mentions reach their inbox, and it stays with the {what} in search{ai && ' and AI'}.
            </span>
          </div>
        }
      />
    </div>
  );
}

/** The two tabs of an object's page: Overview and its discussion (with the count of its messages). */
export function ObjectTabs({ subjectId, tab, label, onTab }: { subjectId: string; tab: 'overview' | 'discussion'; label: string; onTab: (t: 'overview' | 'discussion') => void }) {
  const disc = useDiscussionOf(subjectId);
  const count = disc?.data.messageCount ?? 0;
  const one = (key: 'overview' | 'discussion', text: string, icon: ReactNode, badge?: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === key}
      onClick={() => onTab(key)}
      data-testid={`tab-${key}`}
      className={cx('relative inline-flex h-8 items-center gap-1.5 px-0.5 text-[12.5px] font-medium', tab === key ? 'text-zinc-900 after:absolute after:inset-x-0 after:-bottom-px after:h-[2px] after:bg-copper-500' : 'text-zinc-500 hover:text-zinc-900')}
    >
      {icon}
      {text}
      {badge ? (
        <span className="text-[11px] font-normal text-zinc-400 tabular-nums" data-testid={`tab-${key}-count`}>
          {badge}
        </span>
      ) : null}
    </button>
  );
  return (
    <div className="mt-1 -mb-2 flex gap-4" role="tablist">
      {one('overview', 'Overview', <Icon.info size={13} />)}
      {one('discussion', label, <Icon.chat size={13} />, count)}
    </div>
  );
}

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

/** The Overview's latest messages of the object's discussion (prototype: the last few, “Open discussion”). */
export function RecentMessages({ subjectId, onOpen }: { subjectId: string; onOpen: () => void }) {
  const disc = useDiscussionOf(subjectId);
  return (
    <section className="mt-6" data-testid="recent-messages">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-500">
          <Icon.chat size={12} /> Discussion
        </h3>
        <button type="button" onClick={onOpen} className="text-[12px] text-copper-700 hover:underline" data-testid="open-discussion">
          Open discussion
        </button>
      </div>
      {disc && disc.data.messageCount > 0 ? <Latest subjectId={subjectId} discussion={disc} /> : <div className="mt-1 text-[12.5px] text-zinc-400">No messages yet.</div>}
    </section>
  );
}

const PREVIEW = 3;

function Latest({ subjectId, discussion }: { subjectId: string; discussion: DiscussionEntity }) {
  const subject = useEntity(subjectId);
  const people = usePeople();
  const target = useMemo(() => ({ subjectId }), [subjectId]);
  const root = rootOf(target, discussion, subject) ?? subjectId;
  const { top } = useFeed(target, root);
  const last = top.slice(-PREVIEW);
  if (!last.length) return <div className="mt-1 text-[12.5px] text-zinc-400">Loading…</div>;
  return (
    <div className="mt-1 space-y-1.5">
      {last.map((m) => (
        <div key={m.id} className="flex gap-2 rounded-md border border-zinc-200 px-2.5 py-2" data-testid="recent-message" data-msg={m.id}>
          <Avatar id={m.data.authorName ?? m.data.authorId} name={people.author(m.data)} size={20} />
          <div className="min-w-0 text-[13px]">
            <span className="font-medium">{people.author(m.data)}</span> <span className="text-[11px] text-zinc-400">{ago(m.data.createdAt)}</span>
            <div className="truncate text-zinc-600">{excerpt(m.data.body, 200) || 'A file'}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ a message by id */

export type MessageView = { state: 'loading' } | { state: 'seen'; message: MessageData } | { state: 'hidden' };

/**
 * A message the reader may or may not read: from the local store (a loaded page, the stream), else `GET /v1/entities/:id` in
 * the reader's rights; refused or gone — `hidden` (the caller says “a message in a private channel” and nothing more).
 */
export function useMessage(messageId: string): MessageView {
  const store = useStore();
  const local = useEntity<MessageData>(messageId);
  const [fetched, setFetched] = useState<MessageView>({ state: 'loading' });
  useEffect(() => {
    if (local) return undefined;
    const ac = new AbortController();
    store
      .http<{ entity: ClientEntity }>('GET', `/v1/entities/${messageId}`, undefined, { signal: ac.signal })
      .then((r) => setFetched(r.entity.type === 'core.message' && !(r.entity.data as unknown as MessageData).deleted ? { state: 'seen', message: r.entity.data as unknown as MessageData } : { state: 'hidden' }))
      .catch(() => !ac.signal.aborted && setFetched({ state: 'hidden' }));
    return () => ac.abort();
  }, [local, messageId, store]);
  return useMemo(() => (local && !local.data.deleted ? { state: 'seen', message: local.data } : local?.data.deleted ? { state: 'hidden' } : fetched), [local, fetched]);
}

/** Where a message was said: its conversation's title (a channel's name), when the reader has it. */
export function usePlaceOf(m: MessageData | undefined): string | null {
  const d = useEntity<DiscussionData>(m?.discussionId ?? null);
  return d ? d.data.title : null;
}

/* ------------------------------------------------------------------ dropping a message */

type Dropped = { id: string; authorId?: string; body?: string };
const carries = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes(MESSAGE_DRAG_TYPE);

let draggingNow = false;
const listeners = new Set<(on: boolean) => void>();
let wired = false;
function setDragging(on: boolean) {
  if (draggingNow === on) return;
  draggingNow = on;
  for (const l of listeners) l(on);
}
/** One pair of document listeners for every drop target: a message is being dragged anywhere in the window (another pane). */
function wire() {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  document.addEventListener('dragstart', (e) => setDragging(Array.from(e.dataTransfer?.types ?? []).includes(MESSAGE_DRAG_TYPE)));
  document.addEventListener('dragend', () => setDragging(false));
  document.addEventListener('drop', () => setDragging(false));
}

/**
 * A drop target of a dragged message: `over` while it is above, `dragging` while one is dragged anywhere (the target shows
 * where to drop). The payload is the core's (`MESSAGE_DRAG_TYPE`: id, author, text).
 */
export function useMessageDrop(onDrop: (m: Dropped) => void) {
  const [over, setOver] = useState(false);
  const [dragging, setDrag] = useState(draggingNow);
  useEffect(() => {
    wire();
    listeners.add(setDrag);
    return () => void listeners.delete(setDrag);
  }, []);
  const props = {
    onDragOver: (e: DragEvent) => {
      if (!carries(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (!carries(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      setDrag(false);
      try {
        const m = JSON.parse(e.dataTransfer.getData(MESSAGE_DRAG_TYPE)) as Dropped;
        if (m?.id) onDrop(m);
      } catch {
        /* not a message */
      }
    },
  };
  return { over, dragging: dragging || over, props };
}

/* ------------------------------------------------------------------ Linked context */

interface Linked {
  messageId: string;
  addedBy: string;
  at: string;
}

/** The task's linked messages; a drop anywhere on it links the message (the task's key names it in the toast). */
export function LinkedContext({ linked, onLink, onUnlink }: { linked: readonly Linked[]; onLink: (messageId: string) => void; onUnlink: (messageId: string) => void }) {
  const drop = useMessageDrop((m) => onLink(m.id));
  return (
    <section className="mt-6" data-testid="linked-context">
      <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-zinc-500">
        <Icon.link size={12} /> Linked context
        {linked.length > 0 && (
          <span className="font-normal text-zinc-400" data-testid="linked-count">
            {linked.length}
          </span>
        )}
      </h3>
      <div {...drop.props} className={cx('space-y-1.5 rounded-lg', drop.dragging && 'p-1.5 ring-1 ring-copper-200', drop.over && 'bg-copper-50/60 ring-copper-400')} data-testid="linked-drop" data-over={drop.over || undefined}>
        {linked.map((l) => (
          <LinkedRow key={l.messageId} link={l} onUnlink={() => onUnlink(l.messageId)} />
        ))}
        {(linked.length === 0 || drop.dragging) && (
          <div className={cx('rounded-md border border-dashed px-3 py-2.5 text-[12px]', drop.dragging ? 'border-copper-400 text-copper-700' : 'border-zinc-200 text-zinc-400')} data-testid="linked-empty">
            {drop.dragging ? 'Drop the message here to link it to this task' : 'Drag a message here from a conversation to keep it with the task.'}
          </div>
        )}
      </div>
    </section>
  );
}

function LinkedRow({ link, onUnlink }: { link: Linked; onUnlink: () => void }) {
  const view = useMessage(link.messageId);
  const host = useSlots();
  const people = usePeople();
  const place = usePlaceOf(view.state === 'seen' ? view.message : undefined);
  if (view.state === 'loading') return <div className="h-12 rounded-md border border-zinc-100 bg-zinc-50" data-linked={link.messageId} />;
  const by = `linked ${ago(link.at)} by ${people.name(link.addedBy)}`;
  if (view.state === 'hidden') {
    return (
      <div className="flex items-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-[12.5px] text-zinc-500" data-testid="linked-message" data-linked={link.messageId} data-private>
        <Icon.lock size={11} />
        <span data-testid="linked-private">A message in a private channel</span>
        <span className="ml-auto text-[11.5px] text-zinc-400">{by}</span>
      </div>
    );
  }
  const m = view.message;
  return (
    <div className="group flex gap-2 rounded-md border border-zinc-200 bg-white px-2.5 py-2" data-testid="linked-message" data-linked={link.messageId}>
      <Avatar id={m.authorName ?? m.authorId} name={people.author(m)} size={20} />
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="flex flex-wrap items-center gap-x-1.5">
          <span className="font-medium" data-testid="linked-author">
            {people.author(m)}
          </span>
          <span className="text-[11.5px] text-zinc-400">
            {place ? `in ${place} · ` : ''}
            {ago(m.createdAt)} · {by}
          </span>
        </div>
        <div className="line-clamp-2 text-zinc-600" data-testid="linked-text">
          {excerpt(m.body, 280)}
        </div>
        <button type="button" onClick={() => host.open(link.messageId)} className="mt-0.5 inline-flex items-center gap-0.5 text-[12px] text-copper-700 hover:underline" data-testid="linked-open">
          Open source <Icon.arrowOut size={11} />
        </button>
      </div>
      <button type="button" onClick={onUnlink} className="self-start rounded p-0.5 text-zinc-400 opacity-0 group-hover:opacity-100 hover:bg-zinc-100 hover:text-zinc-900 focus:opacity-100" aria-label="Unlink the message" data-testid="linked-unlink">
        <Icon.x size={12} />
      </button>
    </div>
  );
}
