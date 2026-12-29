/**
 * A channel or a DM on screen (prototype `ChannelView`, mod-messenger-ux «Каналы и режимы»): the header — the name, its
 * topic line, members, the mode switch with a preview of what changes (threads ↔ chat, no message lost), archive — and the
 * body by mode: a `chat` feed (`feed.tsx`) or the list of topics of a `threads` channel (`threads.tsx`). A public channel
 * the person has not joined is readable with “Join” in place of the composer; an archived one is read-only. The header
 * counts the decisions that hold in the channel and opens its log (M2). M3: the catch-up bar over the unread (both modes,
 * `catchup.tsx`) and “Ask AI” — the pane's ⌘J panel (`ai-panel.tsx`). M4: a 1:1 DM's header shows the other person's
 * status (“Out until Oct 3”) and their local time.
 */
import { useState, type ReactNode } from 'react';
import { Icon, useMe, useModulePath } from '@koles/client';
import { useCommand } from './command.ts';
import { MODE_PREVIEW, MODE_TEXT, channelName, decisionsPath, useArrangement, type Channel } from './model.ts';
import { DmPresence } from './status.tsx';
import { useDecisions } from './decisions.tsx';
import { useArrange } from './sidebar.tsx';
import { ChatFeed } from './feed.tsx';
import { ThreadsList } from './threads.tsx';
import { MembersPanel } from './members.tsx';
import { CatchupBar } from './catchup.tsx';
import { useAiPanel } from './ai-panel.tsx';

export function ChannelScreen({ channel, focus }: { channel: Channel; focus?: string }) {
  const [members, setMembers] = useState(false);
  const threads = channel.kind === 'channel' && channel.mode === 'threads';
  const footer = useFooter(channel);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="messenger-channel" data-channel={channel.id} data-mode={channel.kind === 'dm' ? 'chat' : channel.mode}>
      <ChannelHeader channel={channel} membersOpen={members} onMembers={() => setMembers((o) => !o)} />
      <CatchupBar channel={channel} />
      <div className="relative flex min-h-0 flex-1">
        {threads ? <ThreadsList key={`${channel.id}:threads`} channel={channel} footer={footer} /> : <ChatFeed key={`${channel.id}:chat`} channel={channel} focus={focus} footer={footer} header={<Beginning channel={channel} />} />}
        {members && <MembersPanel channel={channel} onClose={() => setMembers(false)} />}
      </div>
    </div>
  );
}

/** What stands in place of the composer: nothing (the composer), “Join”, or the archive notice. */
function useFooter(channel: Channel): ReactNode | undefined {
  const me = useMe();
  const command = useCommand();
  const can = (c: string) => me.commands.some((x) => x.name === c);
  if (channel.archived) {
    const mayRestore = channel.createdBy === me.account.id || me.role === 'owner' || me.role === 'admin';
    return (
      <div className="flex items-center gap-3 border-t border-zinc-200 bg-zinc-50 px-4 py-3 text-[13px] text-zinc-600" data-testid="messenger-archived">
        <span className="flex-1">This channel is archived: its history stays here to read, and nobody can write, edit or react in it until it is restored.</span>
        {mayRestore && (
          <button type="button" className="rounded-md border border-zinc-300 bg-white px-2.5 py-1 font-medium hover:bg-zinc-100" onClick={() => command('messenger.channel.restore', { id: channel.id }, `Restored #${channel.name}`)} data-testid="messenger-restore">
            Restore
          </button>
        )}
      </div>
    );
  }
  if (!channel.mine && channel.kind === 'channel') {
    return (
      <div className="flex items-center gap-3 border-t border-zinc-200 bg-zinc-50 px-4 py-3 text-[13px] text-zinc-600" data-testid="messenger-preview">
        <span className="flex-1">You are reading #{channel.name} without being in it.</span>
        {can('messenger.channel.join') && (
          <button type="button" className="rounded-md bg-primary px-3 py-1 font-medium text-on-primary hover:bg-primary-hover" onClick={() => command('messenger.channel.join', { id: channel.id }, `Joined #${channel.name}`)} data-testid="messenger-join">
            Join #{channel.name}
          </button>
        )}
      </div>
    );
  }
  return undefined;
}

function Beginning({ channel }: { channel: Channel }) {
  const me = useMe();
  const who = channel.createdBy === me.account.id ? 'You' : (me.members.find((m) => m.id === channel.createdBy)?.name ?? 'Someone');
  return (
    <div className="px-4 pt-6 pb-3" data-testid="messenger-beginning">
      <div className="text-[16px] font-semibold">{channel.kind === 'dm' ? `This is the beginning of your conversation with ${channelName(channel, me)}` : `This is the very beginning of #${channel.name}`}</div>
      {channel.kind === 'channel' && (
        <p className="mt-1 text-[13px] text-zinc-500">
          {who} created this channel. It is in {channel.mode} mode{channel.mode === 'threads' ? ': every post starts a topic' : ': a flat feed'}.
        </p>
      )}
    </div>
  );
}

function ChannelHeader({ channel, membersOpen, onMembers }: { channel: Channel; membersOpen: boolean; onMembers: () => void }) {
  const me = useMe();
  const command = useCommand();
  const path = useModulePath();
  const [menu, setMenu] = useState(false);
  const other = channel.kind === 'dm' && channel.memberIds.length === 2 ? channel.memberIds.find((x) => x !== me.account.id) : undefined;
  const manage = me.role === 'owner' || me.role === 'admin' || (me.role !== 'guest' && channel.mine);
  const mayArchive = channel.createdBy === me.account.id || me.role === 'owner' || me.role === 'admin';
  return (
    // on a phone (< 768 px, MB2) the stack's header already names the conversation: the row keeps only its controls
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 px-4 max-md:gap-1 max-md:px-2" data-testid="messenger-header">
      <Icon name={channel.kind === 'dm' ? 'at' : channel.isPrivate ? 'lock' : 'hash'} size={16} label={channel.kind === 'channel' && channel.isPrivate ? 'Private' : undefined} className="text-zinc-400 max-md:hidden" />
      <span className="truncate text-[14px] font-semibold max-md:hidden" data-testid="messenger-channel-name">
        {channel.kind === 'dm' ? channelName(channel, me) : channel.name}
      </span>
      {other && <DmPresence accountId={other} />}
      {channel.topic && <span className="min-w-0 truncate text-[12px] text-zinc-500 max-md:hidden" data-testid="messenger-channel-topic">{channel.topic}</span>}
      <span className="flex-1" />
      <AskAiButton />
      <DecisionsButton channel={channel} />
      {channel.mine && <StarButton channel={channel} />}
      {channel.kind === 'channel' && manage && !channel.archived && <ModeSwitcher channel={channel} />}
      <button
        type="button"
        onClick={onMembers}
        aria-expanded={membersOpen}
        className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] ${membersOpen ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
        data-testid="messenger-members-open"
        title="Members"
      >
        <Icon name="users" size={15} /> <span className="tabular-nums">{channel.memberIds.length}</span>
      </button>
      {channel.kind === 'channel' && (
        <span className="relative">
          <button type="button" onClick={() => setMenu((o) => !o)} aria-expanded={menu} aria-label="Channel actions" className="flex h-7 items-center rounded-md px-2 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="messenger-channel-menu">
            <Icon name="more" size={16} />
          </button>
          {menu && (
            <div role="menu" className="absolute top-8 right-0 z-20 w-52 rounded-md border border-zinc-200 bg-white p-1 text-[13px] shadow-lg" onKeyDown={(e) => e.key === 'Escape' && setMenu(false)}>
              {channel.mine && (
                <MenuItem
                  testId="messenger-leave"
                  onClick={() => {
                    setMenu(false);
                    command('messenger.channel.leave', { id: channel.id }, `Left #${channel.name}`);
                    if (channel.isPrivate) path.navigate('');
                  }}
                >
                  Leave #{channel.name}
                </MenuItem>
              )}
              {mayArchive && !channel.archived && (
                <MenuItem
                  testId="messenger-archive"
                  onClick={() => {
                    setMenu(false);
                    command('messenger.channel.archive', { id: channel.id }, `Archived #${channel.name}`);
                  }}
                >
                  Archive channel
                </MenuItem>
              )}
              {mayArchive && channel.archived && (
                <MenuItem
                  testId="messenger-menu-restore"
                  onClick={() => {
                    setMenu(false);
                    command('messenger.channel.restore', { id: channel.id }, `Restored #${channel.name}`);
                  }}
                >
                  Restore channel
                </MenuItem>
              )}
              {!channel.mine && !mayArchive && <div className="px-2 py-1.5 text-zinc-400">Nothing to do here</div>}
            </div>
          )}
        </span>
      )}
    </div>
  );
}

/** “Ask AI” — opens (or closes) this pane's AI panel, as ⌘J does. */
function AskAiButton() {
  const panel = useAiPanel();
  if (!panel) return null;
  return (
    <button
      type="button"
      onClick={panel.toggle}
      aria-pressed={panel.open}
      title="Ask AI about this conversation (⌘J)"
      className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] ${panel.open ? 'bg-copper-50 text-copper-700' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}`}
      data-testid="messenger-ai-open"
    >
      <Icon name="ai" size={14} className="text-copper-500" />
      Ask AI
    </button>
  );
}

/** The channel's decision log: how many decisions hold here (ADR 0010 «журнал решений канала»); opens the log. */
function DecisionsButton({ channel }: { channel: Channel }) {
  const path = useModulePath();
  const all = useDecisions();
  const mine = all.filter((d) => d.channelId === channel.id);
  const active = mine.filter((d) => d.status === 'active').length;
  return (
    <button
      type="button"
      onClick={() => path.navigate(decisionsPath({ channel: channel.id }))}
      title={mine.length ? `Decisions: ${active} active, ${mine.length - active} superseded` : 'Decisions — none recorded yet'}
      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
      data-testid="messenger-decisions-open"
    >
      <Icon name="decision" size={15} />
      <span className="tabular-nums" data-testid="messenger-decisions-count">
        {active}
      </span>
    </button>
  );
}

/** Star / unstar the conversation: it goes to (or leaves) the Starred section of my sidebar, at its end. */
function StarButton({ channel }: { channel: Channel }) {
  const { arrangement } = useArrangement();
  const arrange = useArrange();
  const on = arrangement.starred.includes(channel.id);
  return (
    <button
      type="button"
      onClick={() => arrange({ starred: on ? arrangement.starred.filter((x) => x !== channel.id) : [...arrangement.starred, channel.id] })}
      aria-pressed={on}
      aria-label={on ? 'Unstar' : 'Star'}
      title={on ? 'Remove from Starred' : 'Add to Starred'}
      className={`flex h-7 items-center rounded-md px-2 hover:bg-zinc-100 ${on ? 'text-amber-500' : 'text-zinc-400 hover:text-zinc-700'}`}
      data-testid="messenger-star"
    >
      <Icon name="star" size={16} filled={on} />
    </button>
  );
}

function MenuItem({ children, onClick, testId }: { children: ReactNode; onClick: () => void; testId: string }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className="flex w-full rounded px-2 py-1.5 text-left hover:bg-zinc-100" data-testid={testId}>
      {children}
    </button>
  );
}

/** Threads ↔ chat, with a preview of what changes in sending and notifications before it applies (prototype `ModeSwitcher`). */
function ModeSwitcher({ channel }: { channel: Channel }) {
  const command = useCommand();
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState(channel.mode);
  return (
    <span className="relative">
      <button
        type="button"
        onClick={() => {
          setPick(channel.mode);
          setOpen((o) => !o);
        }}
        aria-expanded={open}
        className="inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 px-2 text-[12.5px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
        title="Channel mode"
        data-testid="messenger-mode"
      >
        {MODE_TEXT[channel.mode].title} <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="absolute top-8 right-0 z-20 w-[340px] rounded-lg border border-zinc-200 bg-white p-2 shadow-lg" role="dialog" aria-label="Channel mode" onKeyDown={(e) => e.key === 'Escape' && setOpen(false)} data-testid="messenger-mode-popover">
          <div className="px-1 pb-1.5 text-[11.5px] font-medium text-zinc-400">Channel mode</div>
          {(['threads', 'chat'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setPick(m)}
              className={`flex w-full items-start gap-2.5 rounded-md p-2 text-left ${pick === m ? 'bg-copper-50 ring-1 ring-copper-200' : 'hover:bg-zinc-50'}`}
              data-testid={`messenger-mode-${m}`}
              aria-pressed={pick === m}
            >
              <span className="flex-1">
                <span className="flex items-center gap-1.5 text-[13px] font-medium">
                  {MODE_TEXT[m].title}
                  {channel.mode === m && <span className="text-[11px] font-normal text-zinc-400">current</span>}
                </span>
                <span className="block text-[12px] text-zinc-500">{MODE_TEXT[m].desc}</span>
              </span>
            </button>
          ))}
          {pick !== channel.mode && (
            <div className="mt-2 rounded-md border border-zinc-200 bg-zinc-50 p-2.5" data-testid="messenger-mode-preview">
              <div className="text-[12px] font-semibold">What changes</div>
              <ul className="mt-1.5 space-y-1 text-[12px] text-zinc-600">
                {MODE_PREVIEW[pick].map((line) => (
                  <li key={line}>• {line}</li>
                ))}
              </ul>
              <div className="mt-2.5 flex justify-end gap-2">
                <button type="button" onClick={() => setOpen(false)} className="rounded-md px-2.5 py-1 text-[12.5px] hover:bg-zinc-100">
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    command('messenger.channel.setMode', { id: channel.id, mode: pick }, `#${channel.name} is now in ${pick} mode`);
                    setOpen(false);
                  }}
                  className="rounded-md bg-primary px-2.5 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover"
                  data-testid="messenger-mode-apply"
                >
                  Switch to {MODE_TEXT[pick].title.toLowerCase()}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </span>
  );
}
