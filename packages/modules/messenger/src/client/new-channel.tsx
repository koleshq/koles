/**
 * Starting a conversation: the New channel dialog (name, what it is about, public / private, threads / chat, people), the
 * New message dialog (a DM with one person or a group) and Browse channels (the public ones to join; archived ones to
 * restore). Every creation is undoable from its toast; the new conversation opens in the pane at once (predicted).
 */
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Icon, useMe, useModulePath } from '@koles/client';
import { normalizeName } from '../shared.ts';
import { MODE_TEXT, channelPath, useChannels } from './model.ts';
import { useCommand } from './command.ts';

export function Dialog({ title, onClose, children, testId }: { title: string; onClose: () => void; children: ReactNode; testId: string }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className="w-[460px] max-w-[92vw] rounded-xl border border-zinc-200 bg-white p-4 shadow-xl" onKeyDown={(e) => e.key === 'Escape' && onClose()} data-testid={testId}>
        <div className="mb-3 flex items-center">
          <h2 className="flex-1 text-[15px] font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded px-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800">
            <Icon name="x" size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function PeoplePicker({ picked, onChange, testId }: { picked: string[]; onChange: (ids: string[]) => void; testId: string }) {
  const me = useMe();
  const [q, setQ] = useState('');
  const others = me.members.filter((m) => m.id !== me.account.id && (m.name || m.email).toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find people" aria-label="Find people" className="mb-1.5 w-full rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-copper-400" data-testid={`${testId}-search`} />
      <ul className="max-h-48 overflow-y-auto rounded-md border border-zinc-100" data-testid={testId}>
        {others.map((m) => (
          <li key={m.id}>
            <label className="flex h-8 cursor-pointer items-center gap-2 px-2.5 text-[13px] hover:bg-zinc-50">
              <input type="checkbox" checked={picked.includes(m.id)} onChange={(e) => onChange(e.target.checked ? [...picked, m.id] : picked.filter((x) => x !== m.id))} data-testid="messenger-person" data-email={m.email} />
              <span className="flex-1 truncate">{m.name || m.email}</span>
              {m.role === 'guest' && <span className="rounded bg-amber-100 px-1 text-[10.5px] text-amber-800">guest</span>}
            </label>
          </li>
        ))}
        {!others.length && <li className="px-2.5 py-2 text-[12.5px] text-zinc-400">Nobody matches.</li>}
      </ul>
    </div>
  );
}

export function NewChannelDialog({ onClose }: { onClose: () => void }) {
  const command = useCommand();
  const path = useModulePath();
  const { all } = useChannels();
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [isPrivate, setPrivate] = useState(false);
  const [mode, setMode] = useState<'threads' | 'chat'>('threads');
  const [people, setPeople] = useState<string[]>([]);
  const slug = normalizeName(name);
  const taken = !!slug && all.some((c) => c.kind === 'channel' && c.name === slug);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!slug || taken) return;
    const id = crypto.randomUUID();
    command('messenger.channel.create', { id, discussionId: crypto.randomUUID(), name: slug, topic, isPrivate, mode, memberIds: people }, `Created #${slug}`);
    onClose();
    path.navigate(channelPath(id));
  };
  return (
    <Dialog title="New channel" onClose={onClose} testId="messenger-new-channel-dialog">
      <form onSubmit={submit} className="flex flex-col gap-3 text-[13px]">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Name</span>
          <span className="flex items-center rounded-md border border-zinc-200 px-2.5 focus-within:border-copper-400">
            <span className="text-zinc-400">#</span>
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="e.g. launch" className="min-w-0 flex-1 px-1 py-1.5 outline-none" data-testid="messenger-new-channel-name" />
          </span>
          {taken && <span className="text-[12px] text-red-600">#{slug} exists already.</span>}
          {slug && slug !== name.trim() && !taken && <span className="text-[12px] text-zinc-400">It will be #{slug}.</span>}
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">
            What is it about <span className="font-normal text-zinc-400">(optional)</span>
          </span>
          <input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={250} className="rounded-md border border-zinc-200 px-2.5 py-1.5 outline-none focus:border-copper-400" data-testid="messenger-new-channel-topic" />
        </label>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 font-medium">Who sees it</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name="visibility" checked={!isPrivate} onChange={() => setPrivate(false)} data-testid="messenger-new-channel-public" /> Public — everyone in the space but guests
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="visibility" checked={isPrivate} onChange={() => setPrivate(true)} data-testid="messenger-new-channel-private" /> Private — only the people in it
          </label>
        </fieldset>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 font-medium">Mode</legend>
          {(['threads', 'chat'] as const).map((m) => (
            <label key={m} className="flex items-start gap-2">
              <input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} className="mt-1" data-testid={`messenger-new-channel-${m}`} />
              <span>
                <span className="font-medium">{MODE_TEXT[m].title}</span> <span className="text-zinc-500">— {MODE_TEXT[m].desc}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-col gap-1">
          <span className="font-medium">
            People <span className="font-normal text-zinc-400">{isPrivate ? '(they will see it)' : '(optional — anyone can join)'}</span>
          </span>
          <PeoplePicker picked={people} onChange={setPeople} testId="messenger-new-channel-people" />
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 hover:bg-zinc-100">
            Cancel
          </button>
          <button type="submit" disabled={!slug || taken} className="rounded-md bg-primary px-3 py-1.5 font-medium text-on-primary hover:bg-primary-hover disabled:opacity-40" data-testid="messenger-new-channel-create">
            Create
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function NewDmDialog({ onClose }: { onClose: () => void }) {
  const command = useCommand();
  const path = useModulePath();
  const me = useMe();
  const { all } = useChannels();
  const [people, setPeople] = useState<string[]>([]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!people.length) return;
    const set = [...new Set([me.account.id, ...people])].toSorted().join();
    const existing = all.find((c) => c.kind === 'dm' && c.memberIds.join() === set);
    if (existing) {
      onClose();
      path.navigate(channelPath(existing.id));
      return;
    }
    const id = crypto.randomUUID();
    command('messenger.dm.open', { id, discussionId: crypto.randomUUID(), memberIds: people }, people.length > 1 ? 'Started a group message' : 'Started a direct message');
    onClose();
    path.navigate(channelPath(id));
  };
  return (
    <Dialog title="New message" onClose={onClose} testId="messenger-new-dm-dialog">
      <form onSubmit={submit} className="flex flex-col gap-3 text-[13px]">
        <PeoplePicker picked={people} onChange={setPeople} testId="messenger-new-dm-people" />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 hover:bg-zinc-100">
            Cancel
          </button>
          <button type="submit" disabled={!people.length} className="rounded-md bg-primary px-3 py-1.5 font-medium text-on-primary hover:bg-primary-hover disabled:opacity-40" data-testid="messenger-new-dm-open">
            {people.length > 1 ? 'Start a group' : 'Open'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Public channels to join (and the ones I am in), archived ones below — restore where allowed. */
export function BrowseScreen() {
  const me = useMe();
  const command = useCommand();
  const path = useModulePath();
  const { all } = useChannels();
  const channels = useMemo(() => all.filter((c) => c.kind === 'channel').toSorted((a, b) => (a.name ?? '').localeCompare(b.name ?? '')), [all]);
  const live = channels.filter((c) => !c.archived);
  const archived = channels.filter((c) => c.archived);
  const canJoin = me.commands.some((c) => c.name === 'messenger.channel.join');
  const mayRestore = (createdBy: string) => createdBy === me.account.id || me.role === 'owner' || me.role === 'admin';
  const row = (c: (typeof channels)[number], action: ReactNode) => (
    <li key={c.id} className="flex items-center gap-3 border-b border-zinc-100 px-4 py-2.5" data-testid="messenger-browse-row" data-name={c.name}>
      <Icon name={c.isPrivate ? 'lock' : 'hash'} size={14} label={c.isPrivate ? 'Private' : undefined} className="text-zinc-400" />
      <a
        href={path.href(channelPath(c.id))}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          path.navigate(channelPath(c.id));
        }}
        className="min-w-0 flex-1"
      >
        <span className="block truncate text-[13.5px] font-medium">{c.name}</span>
        <span className="block truncate text-[12px] text-zinc-500">
          {c.memberIds.length} {c.memberIds.length === 1 ? 'member' : 'members'} · {MODE_TEXT[c.mode].title}
          {c.topic ? ` · ${c.topic}` : ''}
        </span>
      </a>
      {action}
    </li>
  );
  return (
    <div className="h-full overflow-y-auto" data-testid="messenger-browse">
      <div className="mx-auto max-w-[760px] py-6">
        <h1 className="px-4 pb-3 text-[18px] font-semibold">Channels</h1>
        <ul className="border-t border-zinc-100">
          {live.map((c) =>
            row(
              c,
              c.mine ? (
                <span className="text-[12px] text-zinc-400">Joined</span>
              ) : canJoin ? (
                <button type="button" onClick={() => command('messenger.channel.join', { id: c.id }, `Joined #${c.name}`)} className="rounded-md border border-zinc-200 px-2.5 py-1 text-[12.5px] font-medium hover:bg-zinc-100" data-testid="messenger-browse-join">
                  Join
                </button>
              ) : null,
            ),
          )}
          {!live.length && <li className="px-4 py-6 text-[13px] text-zinc-400">No channels you can see yet.</li>}
        </ul>
        {archived.length > 0 && (
          <>
            <h2 className="px-4 pt-6 pb-2 text-[13px] font-semibold text-zinc-500">Archived</h2>
            <ul className="border-t border-zinc-100" data-testid="messenger-browse-archived">
              {archived.map((c) =>
                row(
                  c,
                  mayRestore(c.createdBy) ? (
                    <button type="button" onClick={() => command('messenger.channel.restore', { id: c.id }, `Restored #${c.name}`)} className="rounded-md border border-zinc-200 px-2.5 py-1 text-[12.5px] font-medium hover:bg-zinc-100" data-testid="messenger-browse-restore">
                      Restore
                    </button>
                  ) : null,
                ),
              )}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
