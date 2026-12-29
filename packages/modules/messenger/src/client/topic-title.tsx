/**
 * A topic's title (mod-messenger-ux «Заголовок темы необязателен — AI предлагает его»; prototype `components/TopicTitle.tsx`,
 * `store.acceptTitle`): a topic without one shows the AI's suggestion from its first message (`domain/suggest.ts` — local,
 * deterministic, nothing leaves the browser) in italics with “AI title · Accept · Edit”. Accept writes it by
 * `messenger.topic.setTitle` with the AI mark; Edit opens it for a person's change (saved unchanged — still the AI's).
 * A titled topic shows its title (an AI one with a quiet ✦). Every write has the shared Undo toast.
 */
import { useMemo, useState, type MouseEvent } from 'react';
import { Icon, useAiEnabled, useModulePath, type MessageEntity } from '@koles/client';
import { suggestTitle } from '../domain/suggest.ts';
import { topicPath, type Channel } from './model.ts';
import { useCommand } from './command.ts';

export interface TopicTitleValue {
  title: string;
  ai: boolean;
}

/** A topic's title as the list and its header show it; none and nothing to suggest — “Untitled topic”. */
export const UNTITLED = 'Untitled topic';

/** Whether the person may title a topic of this channel (a member of it, the channel not archived). */
export const mayTitle = (channel: Channel) => channel.mine && !channel.archived;

/** Empty on a server without AI: the topic is “Untitled” until somebody titles it. */
export function useSuggestedTitle(root: MessageEntity | undefined): string {
  const ai = useAiEnabled();
  const body = root?.data.body ?? '';
  return useMemo(() => (ai && body.trim() ? suggestTitle(body) : ''), [ai, body]);
}

function useSetTitle(channel: Channel, root: MessageEntity) {
  const command = useCommand();
  return (title: string, ai: boolean) =>
    command('messenger.topic.setTitle', { id: crypto.randomUUID(), channelId: channel.id, messageId: root.id, title, ai }, title ? `Titled “${title}”${ai ? ' (AI)' : ''}` : 'Title cleared');
}

/** “AI title · Accept · Edit” next to a suggested title. */
export function AiTitleChip({ onAccept, onEdit }: { onAccept: () => void; onEdit: () => void }) {
  return (
    <span className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border border-copper-200 bg-copper-50/70 pr-0.5 pl-1.5 text-[11px] text-zinc-500" data-testid="topic-ai-title">
      <Icon name="ai" size={12} className="text-copper-500" />
      AI title
      <button type="button" onClick={onAccept} className="rounded-full px-1.5 font-medium text-copper-700 hover:bg-copper-100" data-testid="topic-ai-accept">
        Accept
      </button>
      <button type="button" onClick={onEdit} className="rounded-full px-1.5 font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="topic-ai-edit">
        Edit
      </button>
    </span>
  );
}

/** Where a row's title leads: its topic (a real link — ⌘-click opens it in a new tab). */
export interface RowLink {
  href: string;
  onClick: (e: MouseEvent<HTMLAnchorElement>) => void;
}

/**
 * The title in a row of the topics list: a title, or the AI's suggestion with Accept / Edit (Edit opens the topic's editor).
 * The title is the row's link, stretched over the row (`after:inset-0`); the chip's buttons are its siblings, above it.
 */
export function RowTitle({ channel, root, topic, unread, link }: { channel: Channel; root: MessageEntity; topic: TopicTitleValue | undefined; unread: boolean; link: RowLink }) {
  const path = useModulePath();
  const suggestion = useSuggestedTitle(root);
  const set = useSetTitle(channel, root);
  const weight = unread ? 'font-semibold text-zinc-900' : 'font-medium text-zinc-800';
  const anchor = 'min-w-0 truncate outline-none after:absolute after:inset-0 focus-visible:underline';
  if (topic?.title) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <a href={link.href} onClick={link.onClick} className={anchor} data-testid="messenger-topic-link">
          <span className={`text-[13.5px] ${weight}`} data-testid="messenger-topic-title" data-ai={topic.ai || undefined}>
            {topic.title}
          </span>
        </a>
        {topic.ai && (
          <span className="shrink-0 text-[11px] text-copper-400" title="Titled by AI, accepted by a person" aria-label="AI title">
            <Icon name="ai" size={12} />
          </span>
        )}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <a href={link.href} onClick={link.onClick} className={anchor} data-testid="messenger-topic-link">
        <span className={`text-[13.5px] text-zinc-500 italic ${weight}`} data-testid="messenger-topic-title" data-suggested={suggestion ? true : undefined}>
          {suggestion || UNTITLED}
        </span>
      </a>
      {suggestion && mayTitle(channel) && (
        <span className="relative z-10">
          <AiTitleChip onAccept={() => set(suggestion, true)} onEdit={() => path.navigate(`${topicPath(channel.id, root.id)}?title=edit`)} />
        </span>
      )}
    </span>
  );
}

/**
 * The title in a topic's header: shown, or edited in place (Enter saves, Esc cancels, leaving the field saves); without one —
 * the AI's suggestion with Accept / Edit. `startEditing` — opened by a row's Edit.
 */
export function HeaderTitle({ channel, root, topic, startEditing }: { channel: Channel; root: MessageEntity; topic: TopicTitleValue | undefined; startEditing?: boolean }) {
  const suggestion = useSuggestedTitle(root);
  const set = useSetTitle(channel, root);
  const title = topic?.title ?? '';
  const can = mayTitle(channel);
  const [edit, setEdit] = useState<string | null>(() => (startEditing && can ? title || suggestion : null));
  if (edit !== null) {
    const save = () => {
      const t = edit.trim();
      if (t !== title) set(t, !!t && !title && t === suggestion);
      setEdit(null);
    };
    return (
      <input
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- the person asked to edit it
        autoFocus
        value={edit}
        maxLength={200}
        onChange={(e) => setEdit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save();
          if (e.key === 'Escape') setEdit(null);
        }}
        onBlur={save}
        onFocus={(e) => e.currentTarget.select()}
        placeholder="Give the topic a title"
        aria-label="Topic title"
        className="min-w-0 flex-1 rounded-md border border-copper-300 px-2 py-0.5 text-[14px] font-semibold outline-none"
        data-testid="messenger-topic-title-edit"
      />
    );
  }
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <button
        type="button"
        disabled={!can}
        onClick={() => setEdit(title)}
        title={can ? 'Rename the topic' : undefined}
        className="min-w-0 truncate rounded-md px-1 py-0.5 text-left text-[14px] font-semibold enabled:hover:bg-zinc-100"
        data-testid="messenger-topic-heading"
        data-ai={topic?.ai || undefined}
      >
        {title || <span className="text-zinc-500 italic">{suggestion || UNTITLED}</span>}
      </button>
      {title && topic?.ai && (
        <span className="shrink-0 text-[11px] text-copper-400" title="Titled by AI, accepted by a person" aria-label="AI title">
          <Icon name="ai" size={12} />
        </span>
      )}
      {!title && can && suggestion && <AiTitleChip onAccept={() => set(suggestion, true)} onEdit={() => setEdit(suggestion)} />}
      {!title && can && !suggestion && <span className="text-[11.5px] font-normal text-zinc-400">Add a title</span>}
    </span>
  );
}
