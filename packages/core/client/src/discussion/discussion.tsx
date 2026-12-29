/**
 * `<Discussion>` — the conversation of the graph (ADR 0009, ADR 0018 §2, D24), one component wherever a discussion shows:
 * a standalone one (`discussionId`) or the one bound to an object (`subjectId` — the Discussion tab of a task and the
 * channel in `object` mode open the same row). The feed, the composer, a thread beside them; editing, deleting with an
 * Undo toast, quoting, reactions. Keys: Enter sends, ↑ in an empty composer edits my last message, Esc cancels an edit /
 * drops a quote / closes the thread.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useEntities, useEntity, useMe, useStore } from '../react.tsx';
import { useUndoToast } from '../undo.tsx';
import { useToasts } from '../toasts.tsx';
import { tellDiscussionSeen, useSlots } from '../slots.ts';
import { Composer, type ComposerHandle } from './composer.tsx';
import { draftKeyOf } from './drafts.tsx';
import { Feed, useFeed } from './feed.tsx';
import { usePeople } from './mentions.tsx';
import type { RowActions } from './message-row.tsx';
import { DISCUSSION_TYPE, discussionKey, excerpt, mentionable, mentionsIn, rootOf, type DiscussionData, type DiscussionEntity, type DiscussionRef, type MessageEntity } from './model.ts';
import { Thread } from './thread.tsx';

export interface DiscussionProps extends DiscussionRef {
  /** Drawn above the feed (a channel's header, a tab's title); nothing by default. */
  header?: ReactNode;
  /** The composer's placeholder (default “Write a message…”). */
  placeholder?: string;
  className?: string;
}

export function Discussion({ discussionId, subjectId, header, placeholder, className = '' }: DiscussionProps) {
  const byId = useEntity<DiscussionData>(discussionId);
  const all = useEntities<DiscussionData>(DISCUSSION_TYPE);
  const subject = useEntity(subjectId);
  const bound = useMemo(() => (subjectId ? all.find((d) => d.data.subjectId === subjectId) : undefined), [all, subjectId]);
  const discussion: DiscussionEntity | undefined = byId ?? bound;
  const target = useMemo<DiscussionRef>(() => (discussionId ? { discussionId } : { subjectId }), [discussionId, subjectId]);
  const root = rootOf(target, discussion, subject);
  if (!root || (discussionId && !discussion)) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-[13px] text-zinc-400" data-testid="discussion-missing">
        This discussion is not available.
      </div>
    );
  }
  return <DiscussionView key={root} target={target} root={root} discussion={discussion} header={header} placeholder={placeholder} className={className} />;
}

function DiscussionView({ target, root, discussion, header, placeholder, className }: { target: DiscussionRef; root: string; discussion?: DiscussionEntity; header?: ReactNode; placeholder?: string; className: string }) {
  const store = useStore();
  const me = useMe();
  const undoToast = useUndoToast();
  const toasts = useToasts();
  const people = usePeople();
  const { top, page } = useFeed(target, root);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const main = useRef<ComposerHandle>(null);
  const side = useRef<ComposerHandle>(null);
  const audience = discussion && !discussion.data.subjectId ? (discussion.data.audience ?? null) : undefined;
  const readOnly = !!discussion?.data.readOnly; // ADR 0019 §2: read as before, nothing new is written
  const candidates = useMemo(() => mentionable(people.list, audience, me.account.id), [people.list, audience, me.account.id]);

  // The rows get one stable object; what it needs of the current render is read through a ref.
  const live = useRef({ candidates, threadId, top });
  useLayoutEffect(() => {
    live.current = { candidates, threadId, top };
  });

  const actions = useMemo<RowActions>(
    () => ({
      react: (id, emoji, on) => void store.run(on ? 'core.message.react' : 'core.message.unreact', { id, emoji }),
      openThread: (id) => {
        setEditingId(null);
        setThreadId(id);
      },
      quote: (m) => {
        const into = m.data.parentId && m.data.parentId === live.current.threadId ? side.current : main.current;
        into?.quote({ id: m.id, authorId: m.data.authorId, authorName: m.data.authorName, body: m.data.body });
      },
      startEdit: (id) => setEditingId(id),
      cancelEdit: () => {
        setEditingId(null);
        (live.current.threadId ? side.current : main.current)?.focus();
      },
      saveEdit: (id, body) => {
        store.run('core.message.edit', { id, body, mentions: mentionsIn(body, live.current.candidates) });
        setEditingId(null);
        (live.current.threadId ? side.current : main.current)?.focus();
      },
      remove: (m) => {
        const h = store.runBatch([{ command: 'core.message.delete', input: { id: m.id } }]);
        const what = excerpt(m.data.body, 40);
        if (undoToast) undoToast.show(h.txId, what ? `Deleted “${what}”` : 'Deleted a message', h);
        else h.catch((e: unknown) => toasts?.show({ id: `delete:${m.id}`, text: `Not deleted: ${(e as Error).message}` }));
        setEditingId((x) => (x === m.id ? null : x));
        setThreadId((x) => (x === m.id ? null : x));
      },
      jump: (id) => setFlash((f) => ({ id, n: (f?.n ?? 0) + 1 })),
      readOnly,
      sourceCards: true, // T1: a task, a decision made from a message shows under it here as in a channel
    }),
    [store, undoToast, toasts, readOnly],
  );

  const editLast = useCallback(() => {
    const mine = live.current.top.findLast((m) => m.data.authorId === me.account.id);
    if (!mine) return false;
    setEditingId(mine.id);
    return true;
  }, [me.account.id]);

  // T1/D31: read to the end — the modules that keep a reading state of it are told (`slots.discussionSeen`)
  const { slots } = useSlots();
  const discussionId = discussion?.id;
  const subjectId = discussion?.data.subjectId ?? null;
  const onSeen = useMemo(
    () => (discussionId && slots.discussionSeen.length ? (at: string) => tellDiscussionSeen(slots, { discussionId, subjectId, lastMessageAt: at }) : undefined),
    [slots, discussionId, subjectId],
  );

  const threadRoot = threadId ? (store.visible().get(threadId) as MessageEntity | undefined) : undefined;
  const key = discussionKey(target);
  const title = discussion?.data.title;

  return (
    <div className={`relative flex h-full min-h-0 ${className}`} data-testid="discussion" data-discussion={discussion?.id ?? ''}>
      <div className="flex min-w-0 flex-1 flex-col">
        {header}
        <Feed top={top} page={page} editingId={editingId} flash={flash} actions={actions} empty="No messages yet — start the conversation." onSeen={onSeen} />
        {readOnly ? (
          <div className="border-t border-zinc-200 bg-zinc-50 px-4 py-3 text-[13px] text-zinc-600" data-testid="discussion-read-only">
            This discussion is read-only: its history stays, nobody can write in it.
          </div>
        ) : (
          <Composer ref={main} target={target} draftKey={draftKeyOf(key)} placeholder={placeholder ?? (title ? `Message ${title}` : 'Write a message…')} audience={audience} onEditLast={editLast} />
        )}
      </div>
      {threadRoot && (
        // on a phone (< 768 px, MB2) the thread slides over the discussion instead of beside it
        <aside className="flex w-[380px] shrink-0 flex-col border-l border-zinc-200 bg-white max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full max-md:border-l-0" data-testid="discussion-thread">
          <Thread key={threadRoot.id} target={target} root={threadRoot} audience={audience} editingId={editingId} flash={flash} actions={actions} onClose={() => setThreadId(null)} composerRef={side} />
        </aside>
      )}
    </div>
  );
}
