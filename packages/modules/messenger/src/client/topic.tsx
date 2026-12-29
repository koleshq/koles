/**
 * A topic of a `threads` channel, full width in its tab with a way back (mod-messenger-ux «Тема открывается в центре на
 * всю ширину, с кнопкой назад»; prototype `TopicView`): its first message, the replies (pages by `parent`), “New” before
 * the replies the person has not read, a composer that replies in the topic, and the title — a person gives or changes it
 * here, or accepts the AI's suggestion (`topic-title.tsx`, M2). Under a message: the objects made from it and the extract
 * chip. Leaving the topic (or 4 s at its end) reads it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Icon,
  Composer,
  DayDivider,
  MessageRow,
  chronological,
  continuesGroup,
  dayLabel,
  draftKeyOf,
  sameDay,
  threadQuery,
  useEntity,
  useFeed,
  useFilesIndex,
  useMe,
  useModulePath,
  usePage,
  useRelationIndex,
  useStore,
  type ComposerHandle,
  type MessageData,
  type MessageEntity,
} from '@koles/client';
import { channelPath, topicPath, type Channel } from './model.ts';
import { COMPOSER_TOOLS, FIND_PAGES, NewDivider, useAudience, useFocusMessage, useReadDwell, useRowActions } from './feed.tsx';
import { useTopicTitles } from './threads.tsx';
import { HeaderTitle } from './topic-title.tsx';
import { ExtractChip } from './extract.tsx';
import { SourceCards } from './cards.tsx';

export function TopicScreen({ channel, rootId, focus }: { channel: Channel; rootId: string; focus?: string }) {
  const store = useStore();
  const me = useMe();
  const path = useModulePath();
  const target = useMemo(() => ({ discussionId: channel.discussionId }), [channel.discussionId]);
  const feed = useFeed(target, channel.discussionId);
  const root: MessageEntity | undefined = useEntity<MessageData>(rootId);
  const titles = useTopicTitles(channel.discussionId);
  const audience = useAudience(channel.discussionId);
  const replies = usePage<MessageData>(threadQuery(rootId));
  const list = useMemo(() => chronological(replies.items.filter((m) => m.data.parentId === rootId)), [replies.items, rootId]);
  const filesOf = useFilesIndex();
  const relationsOf = useRelationIndex();
  const composer = useRef<ComposerHandle>(null);
  const shown = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    shown.current = new Set([rootId, ...list.map((m) => m.id)]);
  }, [rootId, list]);
  const { actions, editingId, setEditingId, flash } = useRowActions({ openThread: () => undefined, composer: () => composer.current, audience, readOnly: channel.archived, present: (id) => shown.current.has(id) });

  // a topic opened by its address: read the channel back until its first message is there
  const tries = useRef(0);
  const { done, loading, loadMore } = feed.page;
  useEffect(() => {
    if (!root && !done && !loading && tries.current < FIND_PAGES) {
      tries.current++;
      void loadMore().catch(() => undefined);
    }
  }, [root, done, loading, loadMore]);

  // “New”: the replies the person has not read when the topic opened (the last `n` by others)
  const [unreadAtOpen] = useState(() => channel.read?.topics[rootId]?.n ?? 0);
  const all = useMemo(() => (root ? [root, ...list] : list), [root, list]);
  // a message opened by its address: the page that has it is read (the topic's first message — the channel's pages, a reply
  // — the thread's), then it is scrolled to and flashed
  useFocusMessage(focus, all.some((m) => m.id === focus), focus === rootId ? feed.page : replies, actions.jump);
  const firstNew = useMemo(() => {
    if (!unreadAtOpen) return -1;
    let n = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.data.authorId !== me.account.id) n++;
      if (n === unreadAtOpen) return i;
    }
    return -1;
  }, [all, unreadAtOpen, me.account.id]);

  const unread = (channel.read?.topics[rootId]?.n ?? 0) > 0;
  const readTopic = useCallback(() => store.run('messenger.read.topic', { channelId: channel.id, messageId: rootId }), [store, channel.id, rootId]);
  const scroller = useRef<HTMLDivElement>(null);
  const checkDwell = useReadDwell(scroller, unread, readTopic);
  // leaving the topic reads it (prototype `markTopicRead` on unmount)
  const leave = useRef({ unread, readTopic });
  useLayoutEffect(() => {
    leave.current = { unread, readTopic };
  });
  useEffect(() => () => void (leave.current.unread && leave.current.readTopic()), []);

  const started = useRef(false);
  const count = all.length;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !count) return;
    if (!started.current) {
      started.current = true;
      const divider = el.querySelector<HTMLElement>('[data-testid="messenger-new-divider"]');
      el.scrollTop = divider ? Math.max(0, divider.offsetTop - 120) : el.scrollHeight;
    } else if (el.scrollHeight - el.scrollTop - el.clientHeight < 200) el.scrollTop = el.scrollHeight;
    checkDwell();
  }, [count, checkDwell]);

  const editLast = () => {
    const mine = list.findLast((m) => m.data.authorId === me.account.id && !m.data.deleted);
    if (!mine) return false;
    setEditingId(mine.id);
    return true;
  };

  const back = () => path.navigate(channelPath(channel.id));
  // a row's “Edit” of the AI title opens the editor once; the address forgets it
  const [editTitle] = useState(() => path.search.title === 'edit');
  useEffect(() => {
    if (path.search.title === 'edit') path.navigate(topicPath(channel.id, rootId, focus), { replace: true });
  }, [path, channel.id, rootId, focus]);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="messenger-topic" data-topic={rootId}>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 px-2.5">
        <button type="button" onClick={back} aria-label="Back to the channel" title="Back" className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="messenger-topic-back">
          <Icon name="arrowLeft" size={16} />
        </button>
        <button type="button" onClick={back} className="shrink-0 text-[12.5px] text-zinc-500 hover:text-zinc-900 hover:underline">
          #{channel.name}
        </button>
        <span className="text-zinc-300">/</span>
        {root ? <HeaderTitle channel={channel} root={root} topic={titles.get(root.id)} startEditing={editTitle} /> : <span className="text-[13px] text-zinc-400">Loading the topic…</span>}
      </div>
      <div ref={scroller} onScroll={checkDwell} className="min-h-0 flex-1 overflow-y-auto pt-2 pb-2" data-testid="feed">
        <div className="mx-auto max-w-[860px]">
          {!root && done && (
            <div className="px-4 py-10 text-center text-[13px] text-zinc-400" data-testid="messenger-topic-missing">
              This topic is not available.
            </div>
          )}
          {!root && !done && !loading && (
            <div className="px-4 py-10 text-center text-[13px]">
              <button type="button" onClick={() => void loadMore().catch(() => undefined)} className="text-copper-700 hover:underline">
                Look further back for this topic
              </button>
            </div>
          )}
          {all.map((m, i) => {
            const prev = all[i - 1];
            const newDay = !prev || !sameDay(prev.data.createdAt, m.data.createdAt);
            return (
              <div key={m.id} data-focused={focus === m.id || undefined}>
                {newDay && <DayDivider label={dayLabel(m.data.createdAt)} />}
                {i === firstNew && <NewDivider />}
                <MessageRow
                  m={m}
                  inThread
                  showHeader={i === 0 || newDay || i === firstNew || !continuesGroup(prev?.data, m.data)}
                  editing={editingId === m.id}
                  pending={store.isPending(m.id)}
                  files={filesOf(m.id)}
                  relations={relationsOf(m.id)}
                  flash={flash?.id === m.id ? flash.n : 0}
                  actions={actions}
                />
                <SourceCards messageId={m.id} body={m.data.body} relations={relationsOf(m.id)} />
                <ExtractChip m={m} relations={relationsOf(m.id)} readOnly={channel.archived} files={filesOf(m.id)} />
                {i === 0 && (
                  <div className="my-1 flex items-center gap-2 px-4 pl-[58px] text-[11.5px] text-zinc-400" data-testid="messenger-topic-count">
                    {list.length === 1 ? '1 reply' : `${list.length} replies`}
                    <span className="h-px flex-1 bg-zinc-200" />
                  </div>
                )}
              </div>
            );
          })}
          {!replies.done && root && (
            <div className="px-4 py-1 text-center text-[11.5px]">
              <button type="button" disabled={replies.loading} onClick={() => void replies.loadMore().catch(() => undefined)} className="text-copper-700 hover:underline disabled:text-zinc-400">
                {replies.loading ? 'Loading…' : 'Show earlier replies'}
              </button>
            </div>
          )}
        </div>
      </div>
      {root && !channel.archived && channel.mine && (
        <div className="mx-auto w-full max-w-[860px]">
          <Composer ref={composer} target={target} parentId={rootId} draftKey={draftKeyOf(channel.discussionId, rootId)} placeholder="Reply…" audience={audience} onEditLast={editLast} onEscape={back} testId="topic-composer" tools={COMPOSER_TOOLS} />
        </div>
      )}
    </div>
  );
}
