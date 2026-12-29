/**
 * People in a discussion: names and avatars of the space's members, and the @-autocomplete of the composer — offered only
 * for people who see the discussion (`mentionable`), picked with ↑/↓ and Enter/Tab, closed with Esc. The server keeps in
 * `mentions` only those who see it when the message is written (ADR 0018 §2).
 */
import { useMemo } from 'react';
import { useMe } from '../react.tsx';
import { personColours } from '../person-colour.ts';
import type { Person } from './model.ts';

/** Names of the space's members by id (a former member: “Former member”); `author` — who wrote a message, with or without an account. */
export function usePeople(): { byId: Map<string, Person>; name: (id: string) => string; author: (m: { authorId: string; authorName?: string | null }) => string; list: Person[] } {
  const me = useMe();
  return useMemo(() => {
    const list = me.members.map((m) => ({ id: m.id, name: m.name || m.email, role: m.role }));
    const byId = new Map(list.map((p) => [p.id, p]));
    const name = (id: string) => byId.get(id)?.name ?? 'Former member';
    return { byId, list, name, author: (m) => m.authorName ?? name(m.authorId) };
  }, [me.members]);
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?';

export function Avatar({ id, name, size = 28 }: { id: string; name: string; size?: number }) {
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold" style={{ ...personColours(id), width: size, height: size, fontSize: Math.round(size * 0.4) }}>
      {initials(name)}
    </span>
  );
}

/** The autocomplete list over the composer. `index` wraps around; a pick keeps the focus in the text (mousedown). */
export function MentionPicker({ matches, index, onPick }: { matches: readonly Person[]; index: number; onPick: (p: Person) => void }) {
  if (!matches.length) return null;
  const active = ((index % matches.length) + matches.length) % matches.length;
  return (
    <div role="listbox" aria-label="Mention someone" data-testid="mention-picker" className="absolute bottom-full left-2 z-30 mb-1 w-64 rounded-lg border border-zinc-200 bg-white p-1 shadow-lg">
      <div className="px-2 py-1 text-[11px] font-medium text-zinc-400">Mention someone who sees this</div>
      {matches.map((p, i) => (
        <button
          key={p.id}
          type="button"
          role="option"
          aria-selected={i === active}
          data-testid="mention-option"
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(p);
          }}
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] ${i === active ? 'bg-copper-50 text-copper-900' : 'hover:bg-zinc-50'}`}
        >
          <Avatar id={p.id} name={p.name} size={20} />
          <span className="truncate font-medium">{p.name}</span>
        </button>
      ))}
    </div>
  );
}
