/**
 * Small shared pieces of the tasks UI (prototype tasks/ui.tsx): status / priority / date / label chips, the avatar, and
 * the floating popover + keyboard-first pick list every picker is built from. Dense and calm (zinc, like the shell).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon as Glyph, personColours, personHue, useShortcut, type IconName } from '@koles/client';
import { deadlineTone, relativeDay, shortDay } from '../domain/screens.ts';
import { describeRecurrence, parseRRule } from '../domain/recurrence.ts';
import type { Priority, StatusCategory, StatusDef } from '../shared.ts';
import type { Label, Project, Task } from './model.ts';

export const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');

/* ------------------------------------------------------------------ icons */

type IconProps = { size?: number; className?: string; label?: string };
/** The marks that show data — a status, a priority — are the module's own drawing. */
const svg = (size: number, className: string | undefined, children: ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className={cx('shrink-0', className)} aria-hidden>
    {children}
  </svg>
);

/** The module's names for the shared set (`Icon` of the core) with the sizes its rows were drawn for. */
const glyph = (name: IconName, size0: number) => ({ size = size0, className, label }: IconProps) => <Glyph name={name} size={size} className={className} label={label} />;

export const Icon = {
  calendar: glyph('calendar', 12),
  flag: glyph('flag', 12),
  repeat: glyph('repeat', 12),
  ban: glyph('ban', 11),
  tree: glyph('tree', 11),
  chevron: ({ size = 12, className, open }: IconProps & { open?: boolean }) => <Glyph name="chevronRight" size={size} className={cx('transition-transform', open && 'rotate-90', className)} />,
  check: glyph('check', 11),
  plus: glyph('plus', 12),
  bell: glyph('bell', 12),
  lock: glyph('lock', 11),
  search: glyph('search', 12),
  x: glyph('x', 12),
  sun: glyph('sun', 14),
  upcoming: glyph('calendarDays', 14),
  user: glyph('user', 14),
  trash: glyph('trash', 14),
  stack: glyph('template', 14),
  bookmark: glyph('bookmark', 14),
  paperclip: glyph('file', 12),
  sparkles: glyph('ai', 12),
  folder: glyph('folder', 12),
  tag: glyph('tag', 12),
  clock: glyph('clock', 12),
  hash: glyph('hash', 12),
  more: glyph('more', 14),
  copy: glyph('copy', 12),
  link: glyph('link', 12),
  merge: glyph('merge', 12),
  diamond: glyph('diamond', 12),
  skip: glyph('skip', 12),
  users: glyph('users', 12),
  up: glyph('arrowUp', 12),
  down: glyph('arrowDown', 12),
  grip: glyph('drag', 12),
  archive: glyph('archive', 12),
  gear: glyph('settings', 12),
  caret: glyph('chevronDown', 10),
  history: glyph('history', 12),
  restore: glyph('restore', 12),
  bellOff: glyph('bellOff', 12),
  arrowOut: glyph('arrowOut', 12),
  chat: glyph('chat', 12),
  info: glyph('info', 12),
};

/* ------------------------------------------------------------------ status */

export function CatIcon({ cat, second, size = 15 }: { cat: StatusCategory; second?: boolean; size?: number }) {
  if (cat === 'done')
    return svg(size, 'text-emerald-600', <><circle cx="8" cy="8" r="6" fill="currentColor" stroke="none" /><path d="M5.2 8.2l2 2 3.6-4.2" stroke="white" strokeWidth={1.8} /></>);
  if (cat === 'cancelled') return svg(size, 'text-zinc-400', <><circle cx="8" cy="8" r="6" /><path d="M5.5 10.5l5-5" /></>);
  if (cat === 'doing')
    return second ? svg(size, 'text-amber-500', <><circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="2.5" fill="currentColor" /></>) : svg(size, 'text-copper-500', <><circle cx="8" cy="8" r="6" strokeDasharray="2.6 2" /><path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" stroke="none" /></>);
  return svg(size, 'text-zinc-400', <circle cx="8" cy="8" r="6" />);
}

/** The icon of a workflow status: the second "doing" status (In review) gets its own glyph. */
export function StatusDefIcon({ def, wf, size }: { def: Pick<StatusDef, 'id' | 'category'>; wf: ReadonlyArray<StatusDef>; size?: number }) {
  const doing = wf.filter((s) => s.category === 'doing');
  return <CatIcon cat={def.category} second={def.category === 'doing' && doing.findIndex((s) => s.id === def.id) > 0} size={size} />;
}

/* ------------------------------------------------------------------ priority (D9: urgent…low, none) */

export const PRIORITY_NAMES: Record<Priority, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };

export function PriorityIcon({ p, size = 13 }: { p: Priority | null; size?: number }) {
  if (p === 'urgent')
    return svg(size, 'text-red-600', <><rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor" stroke="none" /><path d="M8 4.8v4M8 11.2v.1" stroke="white" strokeWidth={2} /></>);
  if (!p) return svg(size, 'text-zinc-300', <path d="M4 8h1.5M7.25 8h1.5M10.5 8H12" />);
  const n = p === 'high' ? 3 : p === 'medium' ? 2 : 1;
  const tone = p === 'high' ? 'text-orange-500' : p === 'medium' ? 'text-zinc-500' : 'text-zinc-400';
  return svg(
    size,
    tone,
    <>
      {[0, 1, 2].map((i) => (
        <rect key={i} x={3 + i * 3.6} y={11 - i * 3} width="2.4" height={3 + i * 3} rx="0.6" fill={i < n ? 'currentColor' : 'none'} stroke={i < n ? 'none' : 'currentColor'} strokeWidth={1} opacity={i < n ? 1 : 0.35} />
      ))}
    </>,
  );
}

export function PriorityBadge({ p }: { p: Priority | null }) {
  if (!p) return null;
  return (
    <span className="inline-flex shrink-0 items-center" title={`Priority: ${PRIORITY_NAMES[p]}`} aria-label={`Priority ${PRIORITY_NAMES[p]}`} data-priority={p}>
      <PriorityIcon p={p} />
    </span>
  );
}

/* ------------------------------------------------------------------ dates */

/** When — never red: a past plan just rolls into Today (T3). */
export function WhenChip({ task, today, className }: { task: Pick<Task, 'startOn' | 'startTime'>; today: string; className?: string }) {
  if (!task.startOn) return null;
  const past = task.startOn < today;
  return (
    <span className={cx('inline-flex items-center gap-1 whitespace-nowrap', past ? 'text-zinc-400' : 'text-zinc-500', className)} title={`When: ${shortDay(task.startOn, today)}${task.startTime ? ` ${task.startTime}` : ''}`} data-when={task.startOn}>
      <Icon.calendar size={11} />
      {relativeDay(task.startOn, today)}
      {task.startTime && <span className="tabular-nums">{task.startTime}</span>}
    </span>
  );
}

/** Deadline — the hard edge: red when missed, amber today / tomorrow. */
export function DeadlineChip({ task, today, className }: { task: Pick<Task, 'dueOn'>; today: string; className?: string }) {
  const tone = deadlineTone(task.dueOn, today);
  if (!tone || !task.dueOn) return null;
  return (
    <span
      className={cx('inline-flex items-center gap-1 whitespace-nowrap', tone === 'overdue' ? 'text-red-600' : tone === 'soon' ? 'text-amber-600' : 'text-zinc-500', className)}
      title={`Deadline: ${shortDay(task.dueOn, today)}${tone === 'overdue' ? ' — missed' : ''}`}
      data-deadline={task.dueOn}
      data-tone={tone}
    >
      <Icon.flag size={11} />
      {relativeDay(task.dueOn, today)}
    </span>
  );
}

export function RepeatChip({ task }: { task: Pick<Task, 'recurrence' | 'recurFromCompletion'> }) {
  const r = parseRRule(task.recurrence, task.recurFromCompletion);
  if (!r) return null;
  return (
    <span className="inline-flex shrink-0 text-zinc-400" title={describeRecurrence(r)} data-testid="repeat-chip" aria-label={`Repeats: ${describeRecurrence(r)}`}>
      <Icon.repeat size={12} />
    </span>
  );
}

export const hueColor = (hue: number, l = 55) => `hsl(${hue} 60% ${l}%)`;

export function LabelPill({ label }: { label: Label }) {
  return (
    <span className="inline-flex h-[18px] items-center gap-1 rounded-full border border-zinc-200 px-1.5 text-[11px] whitespace-nowrap text-zinc-500" data-label={label.name}>
      <span className="size-1.5 rounded-full" style={{ background: hueColor(label.color) }} />
      {label.name}
    </span>
  );
}

export function ProjectDot({ p, size = 9 }: { p: Pick<Project, 'color' | 'isPrivate'> | undefined; size?: number }) {
  if (!p) return <Icon.lock size={size + 2} className="text-zinc-400" />;
  return <span className="shrink-0 rounded-[3px]" style={{ width: size, height: size, background: hueColor(p.color) }} />;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
/** The hue of a person (a board card or a bar coloured by assignee): the same as their avatar's. */
export const hueOf = personHue;

export function Avatar({ id, name, size = 20 }: { id: string | null; name: string; size?: number }) {
  if (!id)
    return (
      <span className="inline-flex shrink-0 items-center justify-center rounded-full border border-dashed border-zinc-300 text-zinc-300" style={{ width: size, height: size }} title="No assignee" aria-label="No assignee">
        <Glyph name="minus" size={size / 2} />
      </span>
    );
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full text-[9.5px] font-semibold" style={{ ...personColours(id), width: size, height: size }} title={name} aria-label={`Assignee ${name}`} data-assignee={name}>
      {initials(name)}
    </span>
  );
}

/* ------------------------------------------------------------------ floating popover (fixed, flips at the viewport edge) */

export function Floating({ anchor, onClose, children, width = 240, testId, center }: { anchor: HTMLElement | null; onClose: () => void; children: ReactNode; width?: number; testId?: string; center?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 280;
    // measuring the popover and its anchor is what a layout effect is for
    if (center || !anchor?.isConnected) {
      // eslint-disable-next-line react/set-state-in-effect
      setPos({ left: Math.max(8, (window.innerWidth - width) / 2), top: Math.max(8, window.innerHeight * 0.18) });
      return;
    }
    const r = anchor.getBoundingClientRect();
    const up = r.bottom + h + 8 > window.innerHeight && r.top > h;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    // eslint-disable-next-line react/set-state-in-effect
    setPos({ left, top: up ? r.top - h - 4 : r.bottom + 4 });
  }, [anchor, width, center]);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose();
    };
    const id = setTimeout(() => document.addEventListener('pointerdown', onDown), 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [anchor, onClose]);
  // Esc closes it: inside the popover before anything in it sees the key (capture); with the focus elsewhere through
  // the core's registry (ADR 0018 §7 — a module does not listen to keydown on the document), the latest popover first
  useShortcut('Escape', () => (onClose(), true), { scope: 'global', inInputs: true });
  return (
    <div
      ref={ref}
      data-testid={testId}
      role="dialog"
      style={{ position: 'fixed', left: pos?.left ?? -9999, top: pos?.top ?? -9999, width, zIndex: 50 }}
      className="rounded-lg border border-zinc-200 bg-white p-1 text-[13px] text-zinc-900 shadow-lg shadow-zinc-900/10"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDownCapture={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ keyboard-first pick list */

export interface PickItem {
  key: string;
  label: string;
  icon?: ReactNode;
  /** right-aligned; a digit hint ("1", "urgent · 1") is also its shortcut */
  hint?: string;
  checked?: boolean;
  sub?: string;
  /** a section title shown above this item */
  section?: string;
}

/** Type to filter, ↑↓ to move, ↵ to pick, 1–9 to pick by number; `multi` keeps it open. */
export function PickList({
  items,
  onPick,
  placeholder = 'Search…',
  multi,
  onCreate,
  createLabel,
  empty = 'Nothing found',
  testId,
}: {
  items: PickItem[];
  onPick: (key: string) => void;
  placeholder?: string;
  multi?: boolean;
  onCreate?: (q: string) => void;
  createLabel?: (q: string) => string;
  empty?: string;
  testId?: string;
}) {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // focus in the same commit as the popover opens (a layout effect, not the next frame): a digit typed right after the
  // key that opened it (P, then 1) must land here, not on the list behind
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  const ql = q.trim().toLowerCase();
  const list = items.filter((i) => !ql || i.label.toLowerCase().includes(ql) || i.sub?.toLowerCase().includes(ql));
  const canCreate = !!onCreate && !!ql && !items.some((i) => i.label.toLowerCase() === ql);
  const total = list.length + (canCreate ? 1 : 0);
  const pick = (i: number) => {
    if (i < list.length) onPick(list[i]!.key);
    else if (canCreate && onCreate) onCreate(q.trim());
    if (multi) setQ('');
  };
  return (
    <div data-testid={testId}>
      <div className="flex items-center gap-1.5 border-b border-zinc-100 px-2 pb-1">
        <Icon.search size={12} className="text-zinc-400" />
        <input
          ref={input}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIdx(0);
          }}
          placeholder={placeholder}
          data-testid="pick-search"
          className="h-7 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-zinc-400"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setIdx((i) => Math.min(total - 1, i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setIdx((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (total) pick(Math.min(idx, total - 1));
            } else if (!q && /^[0-9]$/.test(e.key)) {
              const i = list.findIndex((it) => it.hint === e.key || it.hint?.endsWith(`· ${e.key}`));
              if (i >= 0) {
                e.preventDefault();
                pick(i);
              }
            }
          }}
        />
      </div>
      <div className="max-h-[280px] overflow-y-auto pt-1" role="listbox">
        {list.map((it, i) => (
          <div key={it.key}>
            {it.section && <div className="px-2 pt-1.5 pb-0.5 text-[10.5px] font-semibold tracking-wide text-zinc-400 uppercase">{it.section}</div>}
            <button
              type="button"
              role="option"
              aria-selected={idx === i}
              data-pick={it.key}
              onMouseEnter={() => setIdx(i)}
              onClick={() => pick(i)}
              className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]', idx === i && 'bg-zinc-100')}
            >
              {it.icon && <span className="flex w-4 justify-center text-zinc-500">{it.icon}</span>}
              <span className="min-w-0 flex-1 truncate">
                {it.label}
                {it.sub && <span className="ml-1.5 text-[11.5px] text-zinc-400">{it.sub}</span>}
              </span>
              {it.hint && <span className="text-[11px] text-zinc-400 tabular-nums">{it.hint}</span>}
              {it.checked && <Icon.check size={13} className="text-copper-600" />}
            </button>
          </div>
        ))}
        {canCreate && (
          <button type="button" data-pick="~create" onMouseEnter={() => setIdx(list.length)} onClick={() => pick(list.length)} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-copper-600', idx === list.length && 'bg-zinc-100')}>
            <Icon.plus size={13} /> {createLabel ? createLabel(q.trim()) : `Create “${q.trim()}”`}
          </button>
        )}
        {!total && <div className="px-2 py-2 text-[12.5px] text-zinc-400">{empty}</div>}
      </div>
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-zinc-200 bg-zinc-50 px-1 font-sans text-[10.5px] text-zinc-500">{children}</kbd>;
}
