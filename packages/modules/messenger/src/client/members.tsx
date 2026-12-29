/**
 * The members of a channel (right panel of the channel screen): who is in it (a guest marked), add a person of the space,
 * remove one, leave — every change with an Undo toast. A DM lists its people only (a new set of people is a new DM).
 */
import { useMemo, useState } from 'react';
import { Icon, Avatar, useMe, useModulePath } from '@koles/client';
import type { Channel } from './model.ts';
import { useCommand } from './command.ts';

export function MembersPanel({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const me = useMe();
  const command = useCommand();
  const path = useModulePath();
  const [adding, setAdding] = useState('');
  const byId = useMemo(() => new Map(me.members.map((m) => [m.id, m])), [me.members]);
  const manage = channel.kind === 'channel' && !channel.archived && (me.role === 'owner' || me.role === 'admin' || (me.role !== 'guest' && channel.mine));
  const candidates = me.members.filter((m) => !channel.memberIds.includes(m.id));
  const label = channel.kind === 'dm' ? 'this conversation' : `#${channel.name}`;
  return (
    <aside className="flex w-[300px] shrink-0 flex-col border-l border-zinc-200 bg-white max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full max-md:border-l-0" data-testid="messenger-members" aria-label="Members">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 px-3">
        <span className="text-[13px] font-semibold">Members</span>
        <span className="text-[12px] text-zinc-400 tabular-nums">{channel.memberIds.length}</span>
        <span className="flex-1" />
        <button type="button" onClick={onClose} aria-label="Close members" className="rounded px-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" data-testid="messenger-members-close">
          <Icon name="x" size={16} />
        </button>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto py-1">
        {channel.memberIds.map((id) => {
          const m = byId.get(id);
          const name = m?.name || m?.email || 'Former member';
          const self = id === me.account.id;
          return (
            <li key={id} className="group flex h-9 items-center gap-2 px-3 text-[13px]" data-testid="messenger-member" data-account={id}>
              <Avatar id={id} name={name} size={22} />
              <span className="min-w-0 flex-1 truncate">
                {name}
                {self && <span className="text-zinc-400"> (you)</span>}
                {m?.role === 'guest' && <span className="ml-1.5 rounded bg-amber-100 px-1 text-[10.5px] text-amber-800">guest</span>}
              </span>
              {manage && !self && (
                <button
                  type="button"
                  onClick={() => command('messenger.member.remove', { id: channel.id, accountId: id }, `Removed ${name} from ${label}`)}
                  className="hidden rounded px-1.5 text-[12px] text-zinc-500 group-hover:block hover:bg-zinc-100 hover:text-red-600 focus-visible:block"
                  data-testid="messenger-member-remove"
                >
                  Remove
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {manage && candidates.length > 0 && (
        <form
          className="flex gap-2 border-t border-zinc-200 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const person = byId.get(adding);
            if (!person) return;
            command('messenger.member.add', { id: channel.id, accountId: adding }, `Added ${person.name || person.email} to ${label}`);
            setAdding('');
          }}
        >
          <select value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="Person to add" className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[13px]" data-testid="messenger-member-pick">
            <option value="">Add a person…</option>
            {candidates.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name || m.email}
                {m.role === 'guest' ? ' (guest)' : ''}
              </option>
            ))}
          </select>
          <button type="submit" disabled={!adding} className="rounded-md bg-primary px-2.5 py-1 text-[12.5px] font-medium text-on-primary disabled:opacity-40" data-testid="messenger-member-add">
            Add
          </button>
        </form>
      )}
      {channel.mine && (channel.kind === 'channel' || channel.memberIds.length > 2) && (
        <div className="border-t border-zinc-200 p-3">
          <button
            type="button"
            onClick={() => {
              command('messenger.channel.leave', { id: channel.id }, `Left ${label}`);
              if (channel.isPrivate) path.navigate('');
            }}
            className="w-full rounded-md border border-zinc-200 px-2.5 py-1 text-[12.5px] text-zinc-700 hover:bg-zinc-100"
            data-testid="messenger-members-leave"
          >
            Leave {label}
          </button>
        </div>
      )}
    </aside>
  );
}
