/**
 * A `threads` channel (mod-messenger-ux: «центр — список тем … последняя активность, непрочитанное»; prototype
 * `ChannelView#ThreadsList`): every top-level message is a topic, listed by its last activity (its newest reply, else
 * itself), with its title (a person's — `messenger.topic`; else the first line), author, replies and what is unread in it.
 * A topic opens full width in the pane's tab (`c/<id>/t/<message>`). The composer at the bottom starts a topic; a title is
 * optional — an untitled topic shows the AI's suggestion with Accept / Edit (`topic-title.tsx`, M2). A row is a container:
 * its link is the title (stretched over the row, so a click anywhere opens the topic), the AI title's buttons sit beside
 * it, never inside the link (valid markup, each control reachable by Tab).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, Avatar, Composer, draftKeyOf, excerpt, useFeed, useFilesIndex, useModulePath, usePage, usePeople, useStore, type MessageEntity } from '@koles/client';
import { TOPIC, type TopicData } from '../shared.ts';
import { lastActivity, topicPath, useForwards, useStatusBook, type Channel } from './model.ts';
import { COMPOSER_TOOLS, useAudience } from './feed.tsx';
import { isVoice } from './voice-player.tsx';
import { StatusMark, useViewerZone } from './status.tsx';

/** A topic's line in the list: its text; a voice message — its transcript; a forward — says so (its original is in rights). */
function usePreview() {
  const filesOf = useFilesIndex();
  const forwards = useForwards();
  return (m: MessageEntity) => {
    const text = excerpt(m.data.body, 140);
    if (text) return text;
    if (forwards.has(m.id)) return <><Icon name="forward" size={13} /> Forwarded message</>;
    const files = filesOf(m.id);
    const voice = files.find(isVoice);
    if (voice)
      return (
        <>
          <Icon name="mic" size={13} /> Voice message{voice.data.transcript ? `: ${excerpt(voice.data.transcript, 120)}` : ''}
        </>
      );
    return files.length ? (
      <>
        <Icon name="file" size={13} /> {files.map((f) => f.data.name).join(', ')}
      </>
    ) : (
      ''
    );
  };
}
import { RowTitle, type TopicTitleValue } from './topic-title.tsx';
import { snap } from './snapshot.ts';

/** Topics the list wants on screen before it stops reading older pages by itself. */
const WANT_TOPICS = 20;

/** Titles of a channel's topics by their first message (lazy — every page of them is read, they are small); `ai` — the AI's. */
export function useTopicTitles(discussionId: string): Map<string, TopicTitleValue> {
  const titles = usePage<TopicData>({ type: TOPIC, aclRef: discussionId });
  const { done, loading, error, loadMore } = titles;
  useEffect(() => {
    if (!done && !loading && !error) void loadMore().catch(() => undefined);
  }, [done, loading, error, loadMore, titles.items.length]);
  return useMemo(() => new Map(titles.items.map((t) => snap(t)).filter((t) => t.data.title).map((t) => [t.data.messageId, { title: t.data.title, ai: t.data.ai }])), [titles.items]);
}

const relative = (iso: string, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

export function ThreadsList({ channel, footer }: { channel: Channel; footer?: ReactNode }) {
  const store = useStore();
  const people = usePeople();
  const path = useModulePath();
  const target = useMemo(() => ({ discussionId: channel.discussionId }), [channel.discussionId]);
  const { top, page } = useFeed(target, channel.discussionId);
  const titles = useTopicTitles(channel.discussionId);
  const audience = useAudience(channel.discussionId);
  const preview = usePreview();
  const book = useStatusBook();
  const zone = useViewerZone();
  const [title, setTitle] = useState('');
  const titleRef = useRef(title);
  useLayoutEffect(() => {
    titleRef.current = title;
  });
  const topics = useMemo(() => top.filter((m) => !m.data.deleted).toSorted((a, b) => lastActivity(b).localeCompare(lastActivity(a))), [top]);
  const { done, loading, error, loadMore } = page;
  // read older pages until the list has enough topics (replies share the pages)
  useEffect(() => {
    if (topics.length < WANT_TOPICS && !done && !loading && !error) void loadMore().catch(() => undefined);
  }, [topics.length, done, loading, error, loadMore]);

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="messenger-threads">
      <div className="min-h-0 flex-1 overflow-y-auto">
        {topics.length === 0 && done ? (
          <div className="flex h-full flex-col items-center justify-center px-8 py-12 text-center" data-testid="messenger-threads-empty">
            <div className="text-[16px] font-semibold">This is the very beginning of #{channel.name}</div>
            <p className="mt-1 max-w-[380px] text-[13px] text-zinc-500">It is in threads mode: every post starts a topic. Start the first one below.</p>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between px-4 pt-3 pb-1 text-[11.5px] font-medium text-zinc-400">
              <span>Topics · {topics.length}</span>
            </div>
            {topics.map((root) => {
              const unread = channel.read?.topics[root.id]?.n ?? 0;
              const sub = topicPath(channel.id, root.id);
              const replies = root.data.replyCount ?? 0;
              return (
                <div
                  key={root.id}
                  className={`relative flex gap-3 border-b border-zinc-100 px-4 py-2.5 focus-within:bg-zinc-50 hover:bg-zinc-50 ${store.isPending(root.id) ? 'opacity-60' : ''}`}
                  data-testid="messenger-topic-row"
                  data-topic={root.id}
                  data-unread={unread || undefined}
                >
                  <span className="mt-1.5 w-1.5 shrink-0">{unread > 0 && <span className="block h-1.5 w-1.5 rounded-full bg-copper-600" />}</span>
                  <span className="min-w-0 flex-1">
                    <RowTitle
                      channel={channel}
                      root={root}
                      topic={titles.get(root.id)}
                      unread={unread > 0}
                      link={{
                        href: path.href(sub),
                        onClick: (e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                          e.preventDefault();
                          path.navigate(sub);
                        },
                      }}
                    />
                    <span className="mt-0.5 block truncate text-[12.5px] text-zinc-500">
                      <span className="font-medium text-zinc-700">{people.author(root.data).split(' ')[0]}:</span> {preview(root)}
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <span className={`text-[11.5px] tabular-nums ${unread ? 'font-semibold text-zinc-900' : 'text-zinc-400'}`}>{relative(lastActivity(root))}</span>
                    <span className="flex items-center gap-2">
                      <span className="relative inline-flex">
                        <Avatar id={root.data.authorName ?? root.data.authorId} name={people.author(root.data)} size={16} />
                        <StatusMark s={book.map.get(root.data.authorId)} at={book.at} zone={zone} size={10} />
                      </span>
                      <span className="text-[11.5px] text-zinc-500 tabular-nums" data-testid="messenger-topic-replies">
                        {replies === 1 ? '1 reply' : `${replies} replies`}
                      </span>
                      {unread > 0 && (
                        <span className="rounded-full bg-accent px-1.5 text-[10.5px] leading-4 font-semibold text-on-accent" data-testid="messenger-topic-unread">
                          {unread}
                        </span>
                      )}
                    </span>
                  </span>
                </div>
              );
            })}
            {!done && (
              <div className="px-4 py-3 text-center text-[12px]">
                <button type="button" disabled={loading} onClick={() => void loadMore().catch(() => undefined)} className="text-copper-700 hover:underline disabled:text-zinc-400" data-testid="messenger-topics-more">
                  {loading ? 'Loading…' : 'Load older topics'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
      {footer ?? (
        <div className="border-t border-zinc-100">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            placeholder="Title (optional)"
            aria-label="Topic title (optional)"
            className="mx-4 mt-2 w-[calc(100%-2rem)] rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-[13px] font-medium outline-none focus:border-copper-400"
            data-testid="messenger-topic-title-input"
          />
          <Composer
            target={target}
            draftKey={draftKeyOf(channel.discussionId)}
            placeholder="Start a new topic — the title is optional"
            audience={audience}
            tools={COMPOSER_TOOLS}
            onSent={(id) => {
              const t = titleRef.current.trim();
              if (t) store.run('messenger.topic.setTitle', { id: crypto.randomUUID(), channelId: channel.id, messageId: id, title: t });
              setTitle('');
            }}
          />
        </div>
      )}
    </div>
  );
}

