/**
 * The messenger's sidebar (W2 `ClientModule.useSidebar`, mod-messenger-ux «Навигация»): Channels (the ones I am in, by
 * name; “+” — a new channel; Browse channels) and Direct messages (by the last message; “+” — a new message). A row with
 * something new is bold with its count, live (the read states stream in). Pins and mute — D31, out of scope.
 * Objects (D31): the discussions of other modules' objects that are mine — I wrote there, was mentioned, follow the
 * object — with their unread counts (`objects.tsx`); a row opens the discussion in its module's own view (a task's tab) or
 * here (`o/<id>`); none — no section.
 * M4: a message dragged onto a channel or DM row is forwarded there (D39, `SidebarRow.accept`); a DM's row carries the other
 * person's status mark.
 */
import { useMemo } from 'react';
import { Icon, useMe, useModulePath, useStore, type SidebarSection } from '@koles/client';
import { NO_ARRANGEMENT, channelName, channelPath, moveBefore, objectPath, route, sidebarOrder, useArrangement, useChannels, useStatuses, type Arrangement, type Channel } from './model.ts';
import { dialogRequest } from './requests.ts';
import { forwardDrop, useForward, type ForwardTo } from './forward.tsx';
import { handoffTicket, useHandoffTicket, useObjects, whyHint, type ObjectConversation } from './objects.tsx';
import { AWAY_EMOJI, type StatusData } from '../shared.ts';

const PLUS = <Icon name="plus" size={14} />;

export function messengerSidebar(
  list: readonly Channel[],
  at: ReturnType<typeof route>,
  people: Parameters<typeof channelName>[1],
  canCreate: { channel: boolean; dm: boolean },
  arrangement: Arrangement = NO_ARRANGEMENT,
  arrange?: (next: Partial<Arrangement>) => void,
  /** M4: a message dropped on a channel or DM is forwarded there (D39). */
  forward?: (sourceId: string, to: ForwardTo) => unknown,
  /** M4: a 1:1 DM's row carries the other person's status mark (🌴 away, else their emoji). */
  statuses?: ReadonlyMap<string, StatusData>,
  /** D31: the discussions of objects that are mine (`objects.tsx#objectsOf`). */
  objects: readonly ObjectConversation[] = [],
  /** D31: the hand-over ticket of a row whose module shows the discussion itself (`objects.tsx#useHandoffTicket`). */
  ticket = handoffTicket(),
): SidebarSection[] {
  const { starred, channels, dms } = sidebarOrder(list, arrangement);
  const openId = at.kind === 'channel' || at.kind === 'topic' ? at.id : null;
  const row = (c: Channel) => ({
    id: c.id,
    label: c.kind === 'channel' ? (c.name ?? '') : channelName(c, people),
    sub: channelPath(c.id),
    icon: <Icon name={c.kind === 'dm' ? 'at' : c.isPrivate ? 'lock' : 'hash'} size={14} label={c.kind === 'channel' && c.isPrivate ? 'Private' : undefined} />,
    active: openId === c.id,
    count: c.unread,
    countHint: c.unread ? `${c.unread} unread` : undefined,
    unread: c.unread > 0,
    testId: c.kind === 'channel' ? `messenger-nav-channel-${c.name}` : `messenger-nav-dm-${c.id}`,
    ...(forward ? { accept: forwardDrop(c, forward) } : {}),
    ...(c.kind === 'dm' ? { extra: dmMark(c, people.account.id, statuses) } : {}),
  });
  const known = new Set(list.map((c) => c.id));
  const starredIds = starred.map((c) => c.id);
  // a drop or ⌥↑/⌥↓ (the shell's sidebar, `SidebarSection.drop`): into Starred — starred there; into Channels — unstarred
  // and ordered; into DMs — unstarred (their order is the last message's)
  const toStarred = (id: string, before: string | null) => known.has(id) && arrange?.({ starred: moveBefore(starredIds, id, before) });
  const toChannels = (id: string, before: string | null) => {
    const c = list.find((x) => x.id === id);
    if (c?.kind !== 'channel' || !arrange) return;
    arrange({ starred: starredIds.filter((x) => x !== id), channelOrder: moveBefore(channels.map((x) => x.id), id, before === 'browse' ? null : before) });
  };
  const toDms = (id: string) => {
    if (list.find((x) => x.id === id)?.kind === 'dm' && starredIds.includes(id)) arrange?.({ starred: starredIds.filter((x) => x !== id) });
  };
  return [
    ...(starred.length ? [{ id: 'starred', title: 'Starred', rows: starred.map(row), drop: toStarred }] : []),
    {
      id: 'channels',
      title: 'Channels',
      rows: [...channels.map(row), { id: 'browse', label: 'Browse channels', sub: 'browse', icon: <Icon name="plus" size={14} />, active: at.kind === 'browse', testId: 'messenger-nav-browse' }],
      drop: toChannels,
      ...(canCreate.channel ? { action: { label: 'New channel', icon: PLUS, run: () => dialogRequest.open('channel'), testId: 'messenger-new-channel' } } : {}),
    },
    {
      id: 'dms',
      title: 'Direct messages',
      rows: dms.map(row),
      drop: toDms,
      ...(canCreate.dm ? { action: { label: 'New message', icon: PLUS, run: () => dialogRequest.open('dm'), testId: 'messenger-new-dm' } } : {}),
    },
    ...(objects.length
      ? [
          {
            id: 'objects',
            title: 'Objects',
            rows: objects.map((o) => ({
              id: `o:${o.discussionId}`,
              label: o.label,
              sub: o.handoff ? `${objectPath(o.discussionId)}?open=${ticket}` : objectPath(o.discussionId),
              icon: <Icon name={o.icon} size={14} />,
              active: at.kind === 'object' && at.id === o.discussionId,
              count: o.unread,
              countHint: o.unread ? `${o.unread} unread · ${whyHint(o.why)}` : whyHint(o.why),
              unread: o.unread > 0,
              testId: `messenger-nav-object-${o.subjectId}`,
            })),
          },
        ]
      : []),
    // M2: the decision log of everything the person sees (ADR 0010)
    { id: 'decisions', rows: [{ id: 'decisions', label: 'Decisions', sub: 'decisions', icon: <Icon name="decision" size={14} />, active: at.kind === 'decisions', testId: 'messenger-nav-decisions' }] },
  ];
}

/** The other person's status on a 1:1 DM's row. */
function dmMark(c: Channel, me: string, statuses: ReadonlyMap<string, StatusData> | undefined) {
  const other = c.memberIds.length === 2 ? c.memberIds.find((x) => x !== me) : undefined;
  const s = other ? statuses?.get(other) : undefined;
  const mark = s?.away ? AWAY_EMOJI : s?.emoji;
  if (!s || !mark) return undefined;
  return (
    <span className="shrink-0 text-[12px]" title={s.away ? 'Out of office' : s.text} data-testid="sidebar-status" data-away={s.away || undefined}>
      {mark}
    </span>
  );
}

/** Set my arrangement of the sidebar (starred, channel order) — one command; its undo sets the earlier one back. */
export function useArrange() {
  const store = useStore();
  const { id } = useArrangement();
  return useMemo(() => (next: Partial<Arrangement>) => void store.run('messenger.sidebar.arrange', { id: id ?? crypto.randomUUID(), ...next }), [store, id]);
}

export function useMessengerSidebar(): SidebarSection[] {
  const me = useMe();
  const { all } = useChannels();
  const { arrangement } = useArrangement();
  const arrange = useArrange();
  const forward = useForward();
  const statuses = useStatuses();
  const objects = useObjects();
  const ticket = useHandoffTicket();
  const path = useModulePath();
  const at = useMemo(() => route(path.segments), [path.segments]);
  const canCreate = useMemo(
    () => ({ channel: me.commands.some((c) => c.name === 'messenger.channel.create'), dm: me.commands.some((c) => c.name === 'messenger.dm.open') }),
    [me.commands],
  );
  return useMemo(() => messengerSidebar(all, at, me, canCreate, arrangement, arrange, forward, statuses, objects, ticket), [all, at, me, canCreate, arrangement, arrange, forward, statuses, objects, ticket]);
}
