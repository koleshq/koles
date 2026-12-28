/**
 * Small shared pieces of the tasks UI (prototype tasks/ui.tsx): status / priority / date / label chips, the avatar, and
 * the floating popover + keyboard-first pick list every picker is built from. Dense and calm (zinc, like the shell).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { personColours, personHue, useShortcut } from '@koles/client';
import { deadlineTone, relativeDay, shortDay } from '../domain/screens.ts';
import { describeRecurrence, parseRRule } from '../domain/recurrence.ts';
import type { Priority, StatusCategory, StatusDef } from '../shared.ts';
import type { Label, Project, Task } from './model.ts';

export const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');

/* ------------------------------------------------------------------ icons (inline SVG, 1.6 stroke) */

type IconProps = { size?: number; className?: string };
const svg = (size: number, className: string | undefined, children: ReactNode, fill = 'none') => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill={fill} stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className={cx('shrink-0', className)} aria-hidden>
    {children}
  </svg>
);

export const Icon = {
  calendar: ({ size = 12, className }: IconProps) => svg(size, className, <><rect x="2.5" y="3.5" width="11" height="10" rx="1.5" /><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3" /></>),
  flag: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M3.5 14V2.5h8l-1.5 3 1.5 3h-8" />),
  repeat: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M2.5 7V6a2 2 0 0 1 2-2h8.5l-2-2M13.5 9v1a2 2 0 0 1-2 2H3l2 2" />),
  ban: ({ size = 11, className }: IconProps) => svg(size, className, <><circle cx="8" cy="8" r="5.5" /><path d="M4.2 11.8l7.6-7.6" /></>),
  tree: ({ size = 11, className }: IconProps) => svg(size, className, <path d="M3 2.5v9a1.5 1.5 0 0 0 1.5 1.5H8M3 6.5h5M10 6.5h3.5M10 13h3.5" />),
  chevron: ({ size = 12, className, open }: IconProps & { open?: boolean }) => svg(size, cx('transition-transform', open && 'rotate-90', className), <path d="M6 4l4 4-4 4" />),
  check: ({ size = 11, className }: IconProps) => svg(size, className, <path d="M3.5 8.5l3 3 6-7" />),
  plus: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M8 3v10M3 8h10" />),
  bell: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M4 11V7a4 4 0 0 1 8 0v4l1 1.5H3zM6.5 14h3" />),
  lock: ({ size = 11, className }: IconProps) => svg(size, className, <><rect x="3.5" y="7" width="9" height="6.5" rx="1" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></>),
  search: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></>),
  x: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M4 4l8 8M12 4l-8 8" />),
  sun: ({ size = 14, className }: IconProps) => svg(size, className, <><circle cx="8" cy="8" r="3" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></>),
  upcoming: ({ size = 14, className }: IconProps) => svg(size, className, <><rect x="2.5" y="3.5" width="11" height="10" rx="1.5" /><path d="M2.5 6.5h11M5 9h2M9 9h2M5 11.5h2" /></>),
  user: ({ size = 14, className }: IconProps) => svg(size, className, <><circle cx="8" cy="5.5" r="2.5" /><path d="M3 14c.5-2.8 2.6-4.5 5-4.5s4.5 1.7 5 4.5" /></>),
  trash: ({ size = 14, className }: IconProps) => svg(size, className, <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" />),
  stack: ({ size = 14, className }: IconProps) => svg(size, className, <><rect x="3" y="5" width="10" height="8.5" rx="1" /><path d="M5 3h6M4.5 5V4M11.5 5V4" /></>),
  bookmark: ({ size = 14, className }: IconProps) => svg(size, className, <path d="M4.5 2.5h7v11L8 11l-3.5 2.5z" />),
  paperclip: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M10.5 5L6 9.5a1.4 1.4 0 0 0 2 2l5-5a2.8 2.8 0 0 0-4-4l-5 5a4.2 4.2 0 0 0 6 6L14 9.5" />),
  sparkles: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M7 2.5l1.2 3.3 3.3 1.2-3.3 1.2L7 11.5 5.8 8.2 2.5 7l3.3-1.2zM12 10l.6 1.4 1.4.6-1.4.6L12 14l-.6-1.4L10 12l1.4-.6z" />),
  folder: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />),
  tag: ({ size = 12, className }: IconProps) => svg(size, className, <><path d="M2.5 8.5V3.5a1 1 0 0 1 1-1h5l5 5-6 6z" /><circle cx="5.5" cy="5.5" r="1" /></>),
  clock: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3l2 1.5" /></>),
  hash: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M6 2.5l-1.5 11M11.5 2.5L10 13.5M3 6h10.5M2.5 10H13" />),
  more: ({ size = 14, className }: IconProps) => svg(size, className, <><circle cx="3.5" cy="8" r="0.9" fill="currentColor" /><circle cx="8" cy="8" r="0.9" fill="currentColor" /><circle cx="12.5" cy="8" r="0.9" fill="currentColor" /></>),
  copy: ({ size = 12, className }: IconProps) => svg(size, className, <><rect x="5.5" y="5.5" width="8" height="8" rx="1.2" /><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></>),
  link: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M7 9a2.5 2.5 0 0 0 3.5 0l2.3-2.3a2.5 2.5 0 0 0-3.5-3.5L8.5 4M9 7a2.5 2.5 0 0 0-3.5 0L3.2 9.3a2.5 2.5 0 0 0 3.5 3.5l.8-.8" />),
  merge: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="9" r="1.5" /><path d="M4.5 5v6M4.5 5c0 3 3 4 5.5 4" /></>),
  diamond: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M8 2l6 6-6 6-6-6z" />),
  skip: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M3.5 3.5l6 4.5-6 4.5zM12.5 3.5v9" />),
  users: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="6" cy="5.5" r="2.2" /><path d="M2 13.5c.4-2.4 2-3.8 4-3.8s3.6 1.4 4 3.8M10.5 3.5a2.2 2.2 0 0 1 0 4.2M12 9.9c1 .5 1.8 1.8 2 3.6" /></>),
  up: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M8 13V3M4 7l4-4 4 4" />),
  down: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M8 3v10M4 9l4 4 4-4" />),
  grip: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="6" cy="4" r="0.8" fill="currentColor" /><circle cx="10" cy="4" r="0.8" fill="currentColor" /><circle cx="6" cy="8" r="0.8" fill="currentColor" /><circle cx="10" cy="8" r="0.8" fill="currentColor" /><circle cx="6" cy="12" r="0.8" fill="currentColor" /><circle cx="10" cy="12" r="0.8" fill="currentColor" /></>),
  archive: ({ size = 12, className }: IconProps) => svg(size, className, <><rect x="2.5" y="3" width="11" height="3" rx="0.8" /><path d="M3.5 6v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 8.5h3" /></>),
  gear: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="8" cy="8" r="2" /><path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2" /></>),
  caret: ({ size = 10, className }: IconProps) => svg(size, className, <path d="M4 6l4 4 4-4" />),
  history: ({ size = 12, className }: IconProps) => svg(size, className, <><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.7" /><path d="M2.5 2.5v3.2h3.2M8 5v3l2 1.2" /></>),
  restore: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M3 8a5 5 0 1 0 1.5-3.5L3 6M3 3v3h3" />),
  bellOff: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M4 11V7a4 4 0 0 1 6.5-3.1M12 7v4l1 1.5H6M6.5 14h3M2.5 2.5l11 11" />),
  arrowOut: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M5.5 10.5l5-5M6.5 5.5h4v4" />),
  chat: ({ size = 12, className }: IconProps) => svg(size, className, <path d="M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H7l-3 2.5V11a1.5 1.5 0 0 1-1.5-1.5z" />),
  info: ({ size = 12, className }: IconProps) => svg(size, className, <><circle cx="8" cy="8" r="5.5" /><path d="M8 7.5v3.5M8 5v.5" /></>),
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
        <svg width={size / 2} height={size / 2} viewBox="0 0 8 8" aria-hidden>
          <path d="M1 4h6" stroke="currentColor" strokeWidth="1.2" />
        </svg>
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
