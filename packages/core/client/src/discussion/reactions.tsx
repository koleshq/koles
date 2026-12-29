/**
 * Reactions of a message (ADR 0018 §2): chips “emoji · count” (mine highlighted, names on hover), a click adds or takes
 * back my reaction (`core.message.react` / `unreact`, optimistic); the quick picker offers the prototype's set.
 */
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons.tsx';
import { QUICK_REACTIONS } from './model.ts';

/** The chips under a message; `onToggle(emoji, on)`. */
export function Reactions({
  reactions,
  selfId,
  name,
  onToggle,
  onAdd,
  readOnly,
}: {
  reactions: Record<string, string[]>;
  selfId: string;
  name: (id: string) => string;
  onToggle: (emoji: string, on: boolean) => void;
  onAdd: (emoji: string) => void;
  /** A read-only discussion (ADR 0019 §2): the reactions are shown, not toggled. */
  readOnly?: boolean;
}) {
  const list = Object.entries(reactions).filter(([, who]) => who.length > 0);
  if (!list.length) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="reactions">
      {list.map(([emoji, who]) => {
        const mine = who.includes(selfId);
        return (
          <button
            key={emoji}
            type="button"
            data-testid="reaction"
            data-emoji={emoji}
            aria-pressed={mine}
            disabled={readOnly}
            onClick={() => onToggle(emoji, !mine)}
            title={who.map(name).join(', ')}
            className={`inline-flex h-[22px] items-center gap-1 rounded-full border px-1.5 text-[12px] ${mine ? 'border-copper-300 bg-copper-50 text-copper-800' : 'border-zinc-200 text-zinc-600 hover:border-zinc-300'}`}
          >
            <span>{emoji}</span>
            <span className="tabular-nums" data-testid="reaction-count">
              {who.length}
            </span>
          </button>
        );
      })}
      {!readOnly && <ReactionPicker onPick={onAdd} compact />}
    </div>
  );
}

/** “Add a reaction”: a small popover of the quick set; Esc or a click outside closes it. */
export function ReactionPicker({ onPick, compact, onOpenChange }: { onPick: (emoji: string) => void; compact?: boolean; onOpenChange?: (open: boolean) => void }) {
  const [open, setOpenState] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const setOpen = (v: boolean) => {
    setOpenState(v);
    onOpenChange?.(v);
  };
  useEffect(() => {
    if (!open) return undefined;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) {
        setOpenState(false);
        onOpenChange?.(false);
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open, onOpenChange]);
  return (
    <span className="relative inline-flex" ref={ref}>
      <button
        type="button"
        title="Add a reaction"
        aria-label="Add a reaction"
        data-testid="react-open"
        onClick={() => setOpen(!open)}
        className={compact ? 'inline-flex h-[22px] items-center rounded-full border border-zinc-200 px-1.5 text-[12px] text-zinc-400 hover:text-zinc-700' : 'flex size-7 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'}
      >
        {compact ? <Icon name="plus" size={12} /> : <Icon name="react" size={16} />}
      </button>
      {open && (
        <span className={`absolute z-30 flex gap-0.5 rounded-lg border border-zinc-200 bg-white p-1 shadow-lg ${compact ? 'bottom-full left-0 mb-1' : 'top-full right-0 mt-1'}`} data-testid="reaction-picker">
          {QUICK_REACTIONS.map((e) => (
            <button
              key={e}
              type="button"
              data-testid="reaction-option"
              data-emoji={e}
              className="flex size-8 items-center justify-center rounded-md text-[17px] hover:bg-zinc-100"
              onClick={() => {
                setOpen(false);
                onPick(e);
              }}
            >
              {e}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
