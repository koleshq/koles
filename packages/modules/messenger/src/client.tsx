/**
 * messenger — browser side (loaded lazily, only when the module is enabled): the screen and its routes (`client/app.tsx`),
 * the sidebar — Channels, Direct messages and Objects (D31: other modules' object discussions that are mine) with their
 * unread counts (`useSidebar`, W2), the rail's badge (everything
 * unread in the conversations I am in), the palette, `openEntity` (a channel, its discussion or a message → `go/<id>`), the
 * profile's section (status, “Message”), the optimistic predictors and the background that feeds them. Plan
 *  § M1; who sees a public channel — the core's members marker (ADR 0019).
 * M2 (ADR 0010, ADR 0018 §7): the slots — `messageActions` “Record decision”, `cards` of a decision, `linkify` of `D-3`;
 * the decision log (`decisions`), the decision form (drawn by the background over any screen).
 * M3 (ADR 0018 §3–4, D52): the inbox sections Questions and Threads (`inboxSections`); the ⌘J AI panel of the pane around
 * the screen; the answer of `@ai` under its message (`cards` of `core.message`: badge, shared notice, citations); the
 * background follows the person's own messages and hands `@ai` to the server. What a message answers and whom it names by
 * name is the server's (ADR 0020, `subscribers.ts`).
 * M4: `messageActions` “Forward…” (the dialog is drawn by the background), the composer's voice recorder and the voice
 * player (the messenger's screens, `client/feed.tsx`), the status line — profile, DMs, avatars (`client/status.tsx`).
 * MB1 (ADR 0018 §7, D47): the `mobile` slot — the Chats tab of the phone with the rail's badge. MB2: the tab is Moving /
 * Quiet with a deterministic gist per row (`client/mobile/`); a row opens the conversation on the phone's stack, a topic
 * or a thread opens over the channel.
 */
import { defineClientModule, type MessageActionsSlot, type SyncStore } from '@koles/client';
import { CHANNEL, type ChannelData } from './shared.ts';
import { MessengerApp } from './client/app.tsx';
import { MessengerBackground } from './client/background.tsx';
import { route, totalUnread, useChannels } from './client/model.ts';
import { MobileChats } from './client/mobile/chats.tsx';
import { openEntity, palette } from './client/palette.ts';
import { PersonMessenger } from './client/person.tsx';
import { predictors } from './client/predictors.ts';
import { useMessengerSidebar } from './client/sidebar.tsx';
import { discussionSeen, objectLabel } from './client/objects.tsx';
import { decisionActions, decisionKeys } from './client/decisions.tsx';
import { DecisionCard } from './client/cards.tsx';
import { DECISION } from './shared.ts';
import { AiAnswerCard, AiPanelHost, askAi } from './client/ai-panel.tsx';
import { inboxSections } from './client/inbox-section.tsx';
import { useMineWatcher } from './client/after-send.ts';
import { forwardActions } from './client/forward.tsx';
import { dataOf } from './client/snapshot.ts';

/** The message menu's items of the messenger: Record decision (M2), Forward… (M4). */
const messageActions: MessageActionsSlot = (m, ctx) => [...decisionActions(m, ctx), ...forwardActions(m, ctx)];

/** The screen inside its pane's AI panel (⌘J). */
function MessengerView() {
  return (
    <AiPanelHost>
      <MessengerApp />
    </AiPanelHost>
  );
}

/**
 * What happens after my own message reached the server: `@ai` is answered (D52). What it answers and whom it names is the
 * server's (`subscribers.ts`, ADR 0020).
 */
const AFTER_SENDING = [askAi];

function Background() {
  useMineWatcher(AFTER_SENDING);
  return <MessengerBackground />;
}

function useUnreadBadge(): number {
  return totalUnread(useChannels().all);
}

const CHAT_ICON = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

/** A tab's title: `#general` (a topic of it too), a DM, Channels. */
function tabTitle(segments: readonly string[], store: SyncStore) {
  const r = route(segments);
  if (r.kind === 'browse') return { title: 'Channels', icon: '#' };
  if (r.kind === 'decisions') return { title: 'Decisions', icon: '⚖' };
  if (r.kind === 'object') {
    const d = store.visible().get(r.id)?.data as { subjectId?: string | null } | undefined;
    const subject = d?.subjectId ? store.visible().get(d.subjectId) : undefined;
    return subject ? { title: objectLabel(subject), icon: '💬' } : null;
  }
  if (r.kind !== 'channel' && r.kind !== 'topic') return null;
  const e = store.visible().get(r.id);
  if (e?.type !== CHANNEL) return null;
  const d = dataOf<ChannelData>(e);
  return d.kind === 'dm' ? { title: 'Direct message', icon: '@' } : { title: `#${d.name}`, icon: d.isPrivate ? '🔒' : '#' };
}

export default defineClientModule({
  name: 'messenger',
  title: 'Messages',
  icon: '💬',
  View: MessengerView,
  predictors,
  palette,
  openEntity,
  background: Background,
  useSidebar: useMessengerSidebar,
  useBadge: useUnreadBadge,
  tabTitle,
  slots: {
    personSections: [PersonMessenger],
    messageActions,
    // `core.message`: the question an AI answer points at (`core.related {kind: 'ai_answer'}`) — drawn as the answer's sources
    cards: { [DECISION]: DecisionCard, 'core.message': AiAnswerCard },
    linkify: [decisionKeys],
    inboxSections,
    // D31: an object's discussion read to its end anywhere (a task's tab) — read in Objects too
    discussionSeen,
    // MB1/MB2: the phone's Chats tab (second, D47) — Moving / Quiet with the gist; a conversation opens on the stack with the
    // module's screen
    mobile: { tab: { title: 'Chats', icon: CHAT_ICON, View: MobileChats, order: 10, useBadge: useUnreadBadge } },
  },
});
