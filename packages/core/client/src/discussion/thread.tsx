/**
 * A thread (ADR 0018 §2: one level — a reply answers a top-level message, never a reply): the message that started it,
 * its replies oldest first (`usePage` by `parent`, older ones on demand) and a composer that replies in it. Esc in an
 * empty composer closes the thread (the draft stays); ↑ edits my last reply.
 */
import { useLayoutEffect, useMemo, useRef, type Ref } from 'react';
import { Icon } from '../icons.tsx';
import { useMe, usePage, useStore } from '../react.tsx';
import { Composer, type ComposerHandle, type ComposerProps } from './composer.tsx';
import { draftKeyOf } from './drafts.tsx';
import { useFilesIndex, useRelationIndex } from './feed.tsx';
import { MessageRow, type RowActions } from './message-row.tsx';
import { chronological, continuesGroup, discussionKey, threadQuery, type DiscussionRef, type MessageData, type MessageEntity } from './model.ts';

export interface ThreadProps {
  target: DiscussionRef;
  root: MessageEntity;
  audience?: readonly string[] | null;
  editingId: string | null;
  flash: { id: string; n: number } | null;
  actions: RowActions;
  onClose: () => void;
  composerRef?: Ref<ComposerHandle>;
  /** The composer's tools (M4: the voice recorder), as the screen's own composer has them. */
  composerTools?: ComposerProps['tools'];
}

export function Thread({ target, root, audience, editingId, flash, actions, onClose, composerRef, composerTools }: ThreadProps) {
  const me = useMe();
  const store = useStore();
  const q = threadQuery(root.id);
  const page = usePage<MessageData>(q);
  const filesOf = useFilesIndex();
  const relationsOf = useRelationIndex();
  const replies = useMemo(() => chronological(page.items.filter((e) => !e.data.deleted && e.data.parentId === root.id)), [page.items, root.id]);
  const scroller = useRef<HTMLDivElement>(null);
  const last = useRef<string | null>(null);

  useLayoutEffect(() => {
    const newest = replies.at(-1)?.id ?? null;
    if (newest !== last.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    last.current = newest;
  }, [replies]);

  const editLast = () => {
    const mine = replies.findLast((m) => m.data.authorId === me.account.id);
    if (!mine) return false;
    actions.startEdit(mine.id);
    return true;
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="thread">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 px-3">
        <span className="text-[13px] font-semibold">Thread</span>
        <span className="text-[12px] text-zinc-400">{replies.length ? `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` : ''}</span>
        <span className="flex-1" />
        <button type="button" onClick={onClose} aria-label="Close thread" title="Close (Esc)" data-testid="thread-close" className="rounded px-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800">
          <Icon name="x" size={16} />
        </button>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto py-2">
        <MessageRow m={root} showHeader inThread editing={editingId === root.id} pending={store.isPending(root.id)} files={filesOf(root.id)} relations={relationsOf(root.id)} flash={flash?.id === root.id ? flash.n : 0} actions={actions} />
        <div className="my-1 flex items-center gap-2 px-4 text-[11px] text-zinc-400">
          <span>{replies.length ? `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` : 'No replies yet'}</span>
          <span className="h-px flex-1 bg-zinc-200" />
        </div>
        {!page.done && (
          <div className="px-4 py-1 text-center text-[11.5px]">
            <button type="button" disabled={page.loading} onClick={() => void page.loadMore().catch(() => undefined)} className="text-copper-700 hover:underline disabled:text-zinc-400">
              {page.loading ? 'Loading…' : 'Show earlier replies'}
            </button>
          </div>
        )}
        {replies.map((m, i) => (
          <MessageRow
            key={m.id}
            m={m}
            showHeader={!continuesGroup(replies[i - 1]?.data, m.data)}
            inThread
            editing={editingId === m.id}
            pending={store.isPending(m.id)}
            files={filesOf(m.id)}
            relations={relationsOf(m.id)}
            flash={flash?.id === m.id ? flash.n : 0}
            actions={actions}
          />
        ))}
      </div>
      {actions.readOnly ? (
        <div className="border-t border-zinc-200 bg-zinc-50 px-4 py-3 text-[12.5px] text-zinc-600" data-testid="thread-read-only">
          Read-only: no new replies.
        </div>
      ) : (
        <Composer
          ref={composerRef}
          target={target}
          parentId={root.id}
          draftKey={draftKeyOf(discussionKey(target), root.id)}
          placeholder="Reply in thread…"
          audience={audience}
          autoFocus
          onEditLast={editLast}
          onEscape={onClose}
          testId="thread-composer"
          tools={composerTools}
        />
      )}
    </div>
  );
}
