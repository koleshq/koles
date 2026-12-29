/**
 * The Inbox screen (ADR 0018 §3): "this needs you" across the graph, first in the navigation. Open items by group
 * (the core's — mentions — then each module's) and section (the `inboxSections` slot of the enabled modules); then Later
 * (put off, back when their time comes); a Done view of handled items to bring back. A row: who, where, what, when, a line
 * of the text; a click (Enter / O) opens its object where its module shows it (`openEntity` through the shell's slots
 * host), a standalone discussion — on the dev discussion screen (dev builds; the messenger will give it a home).
 *
 * Actions, each with an Undo toast (one command transaction, ⌘Z too): Done (E, swipe left), Later (L — In 3 hours /
 * Tomorrow 9:00 / Next Monday 9:00 on the person's clock; swipe right — tomorrow 9:00), Not for me (N), Restore (R — a
 * later or handled item back to the inbox). J / K (↓ / ↑, Home / End) walk the rows. Keys belong to the list (it takes the focus when
 * the screen opens), never to `window`. Behaviour and UX of the prototype's InboxView, not its code.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Icon,
  Avatar,
  InboxCard,
  LATER_OPTIONS,
  ageLabel,
  untilLabel,
  useInbox,
  usePeople,
  useSlots,
  useStore,
  useToasts,
  useUndoToast,
  type DiscussionData,
  type InboxEntity,
  type LaterPreset,
} from '@koles/client';
import { useShell } from './shell.tsx';
import { ownerModuleOf } from './owner.ts';

type View = 'inbox' | 'done';
/** How far a finger drags a row before it counts as a swipe (CSS px). */
const SWIPE_PX = 80;

export function InboxScreen() {
  const inbox = useInbox();
  const store = useStore();
  const undo = useUndoToast();
  const toasts = useToasts();
  const slots = useSlots();
  const nav = useNavigate();
  const { base } = useShell();
  const [view, setView] = useState<View>('inbox');
  const [sel, setSel] = useState<string | null>(null);
  const [laterFor, setLaterFor] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // What J / K walk: the open rows in screen order, then the later ones — or the handled ones in the Done view.
  const rows = useMemo(() => (view === 'inbox' ? [...inbox.order, ...inbox.later] : inbox.handled), [view, inbox]);
  const selected = rows.find((r) => r.id === sel) ?? rows[0] ?? null;
  const prevRows = useRef<InboxEntity[]>([]);

  useEffect(() => listRef.current?.focus({ preventScroll: true }), [view]);
  useEffect(() => {
    // The selected row left (done elsewhere, woken, archived): the one now at its place takes the selection.
    if (sel && !rows.some((r) => r.id === sel)) {
      const at = prevRows.current.findIndex((r) => r.id === sel);
      // eslint-disable-next-line react/set-state-in-effect -- follows the store: the row left without the person acting here
      setSel(rows[Math.min(Math.max(at, 0), rows.length - 1)]?.id ?? null);
    }
    prevRows.current = rows;
  }, [rows, sel]);
  useEffect(() => {
    if (selected) document.querySelector(`[data-inbox-id="${selected.id}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const act = useCallback(
    (item: InboxEntity, command: string, input: Record<string, unknown>, label: string) => {
      const i = rows.indexOf(item);
      const next = rows[i + 1] ?? rows[i - 1];
      if (next && item.id === selected?.id) setSel(next.id);
      setLaterFor(null);
      const h = store.runBatch([{ command, input: { id: item.id, ...input } }]);
      if (undo) undo.show(h.txId, label, h);
      listRef.current?.focus({ preventScroll: true });
    },
    [rows, selected, store, undo],
  );
  const done = (i: InboxEntity) => act(i, 'core.inbox.done', {}, 'Marked as done');
  const notForMe = (i: InboxEntity) => act(i, 'core.inbox.not_for_me', {}, 'Not for me — noted');
  const restore = (i: InboxEntity) => act(i, 'core.inbox.restore', {}, 'Back in the inbox');
  const later = (i: InboxEntity, preset: LaterPreset) => act(i, 'core.inbox.later', { preset }, `Reminder set · ${LATER_OPTIONS.find((o) => o.preset === preset)!.label}`);

  const open = useCallback(
    (i: InboxEntity) => {
      const target = i.data.openId;
      const e = store.visible().get(target);
      // a module's object — or the core discussion a module set up (a channel, M1): its module opens it; a mention there
      // opens at the message itself (read by id when its page is not loaded — the module scrolls to it)
      if (e && ownerModuleOf(e)) return slots.open(e.module === 'core' && i.data.subjectType === 'core.message' ? i.data.subjectId : target);
      // a join request (ADR 0012 §4) is decided in Space settings; "approved" opens them too — the space you are in now
      if (i.data.subjectType === 'core.join_request') return void nav({ href: `${base}/settings` });
      if (e?.type === 'core.discussion' && !(e.data as unknown as DiscussionData).subjectId) {
        if (import.meta.env.DEV) return void nav({ href: `${base}/dev/discussion/${target}` });
      }
      toasts?.show({ id: 'inbox-open', text: 'This opens with its module — not in this space yet', testId: 'inbox-open-missing' });
    },
    [store, slots, nav, base, toasts],
  );

  const onKey = (e: ReactKeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (laterFor) {
      const n = Number(key);
      const item = rows.find((r) => r.id === laterFor);
      if (item && n >= 1 && n <= LATER_OPTIONS.length) later(item, LATER_OPTIONS[n - 1]!.preset);
      else if (key === 'Escape' || key === 'l') setLaterFor(null);
      else return;
      e.preventDefault();
      return;
    }
    const at = selected ? rows.indexOf(selected) : -1;
    const go = (d: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, at + d))];
      if (r) setSel(r.id);
    };
    if (key === 'j' || key === 'ArrowDown') go(1);
    else if (key === 'k' || key === 'ArrowUp') go(-1);
    else if (key === 'Home') go(-rows.length);
    else if (key === 'End') go(rows.length);
    else if (!selected) return;
    else if (key === 'Enter' || key === 'o') open(selected);
    else if (key === 'e') {
      if (selected.data.state !== 'done') done(selected);
    } else if (key === 'l') {
      if (selected.data.state === 'open' || selected.data.state === 'later') setLaterFor(selected.id);
    } else if (key === 'n') {
      if (selected.data.state !== 'not_for_me') notForMe(selected);
    } else if (key === 'r') {
      if (selected.data.state !== 'open') restore(selected);
    } else return;
    e.preventDefault();
  };

  const rowOf = (i: InboxEntity) => (
    <InboxRow
      key={i.id}
      item={i}
      selected={selected?.id === i.id}
      laterOpen={laterFor === i.id}
      onSelect={() => setSel(i.id)}
      onOpen={() => open(i)}
      onDone={() => done(i)}
      onLater={(p) => later(i, p)}
      onLaterMenu={(on) => setLaterFor(on ? i.id : null)}
      onNotForMe={() => notForMe(i)}
      onRestore={() => restore(i)}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="inbox">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 bg-white px-4">
        <span className="text-[15px] font-semibold">Inbox</span>
        <span className="hidden text-[12.5px] text-zinc-500 sm:inline">· Needs you</span>
        {inbox.open > 0 && (
          <span className="rounded-full bg-copper-50 px-1.5 text-[11px] font-semibold text-copper-700 tabular-nums" data-testid="inbox-count">
            {inbox.open}
          </span>
        )}
        <span className="flex-1" />
        <div className="flex rounded-md border border-zinc-200 p-0.5 text-[12.5px]" role="tablist">
          {(['inbox', 'done'] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              data-testid={`inbox-view-${v}`}
              onClick={() => setView(v)}
              className={`rounded px-2 py-0.5 ${view === v ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-800'}`}
            >
              {v === 'inbox' ? 'Inbox' : `Done${inbox.handled.length ? ` · ${inbox.handled.length}` : ''}`}
            </button>
          ))}
        </div>
      </header>
      <div ref={listRef} tabIndex={0} onKeyDown={onKey} className="min-h-0 flex-1 overflow-y-auto outline-none" data-testid="inbox-list" aria-label="Inbox items">
        <div className="mx-auto max-w-[860px] pb-10">
          {view === 'inbox' ? (
            <>
              {inbox.groups.length === 0 ? <Empty /> : null}
              {inbox.groups.map((g) => (
                <section key={g.group} data-testid="inbox-group" data-group={g.group}>
                  {inbox.groups.length > 1 && <div className="px-4 pt-5 text-[12px] font-semibold text-zinc-700">{g.title}</div>}
                  {g.sections.map((s) => (
                    <div key={s.id} data-testid="inbox-section" data-section={s.id}>
                      <SectionTitle title={s.title} count={s.items.length} />
                      {s.items.map(rowOf)}
                    </div>
                  ))}
                </section>
              ))}
              {inbox.later.length > 0 && (
                <section data-testid="inbox-later">
                  <SectionTitle title="Later" count={inbox.later.length} />
                  {inbox.later.map(rowOf)}
                </section>
              )}
            </>
          ) : inbox.handled.length === 0 ? (
            <p className="px-8 py-16 text-center text-[13px] text-zinc-500" data-testid="inbox-done-empty">
              Nothing handled in the last 30 days.
            </p>
          ) : (
            <section data-testid="inbox-handled">
              <SectionTitle title="Done and not for me" count={inbox.handled.length} />
              {inbox.handled.map(rowOf)}
            </section>
          )}
        </div>
      </div>
      <footer className="hidden shrink-0 border-t border-zinc-100 px-4 py-1.5 text-[11px] text-zinc-400 md:block">
        <Key>J</Key>/<Key>K</Key> move · <Key>Enter</Key> open · <Key>E</Key> done · <Key>L</Key> later · <Key>N</Key> not for me · <Key>R</Key> restore · <Key>⌘Z</Key> undo
      </footer>
    </div>
  );
}

function Key({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-zinc-200 px-1 font-mono text-[10px] text-zinc-500">{children}</kbd>;
}

function SectionTitle({ title, count }: { title: string; count: number }) {
  return (
    <div className="sticky top-0 z-[1] flex items-center gap-2 bg-zinc-50/95 px-4 pt-3 pb-1.5 text-[11.5px] font-semibold tracking-wide text-zinc-500 uppercase backdrop-blur">
      {title}
      <span className="font-normal text-zinc-400 tabular-nums">{count}</span>
    </div>
  );
}

function Empty() {
  return (
    <div className="flex flex-col items-center px-8 pt-20 pb-10 text-center" data-testid="inbox-empty">
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-copper-50 text-copper-600"><Icon name="check" size={22} /></span>
      <div className="mt-4 text-[16px] font-semibold">You’re all caught up</div>
      <p className="mt-1 max-w-[340px] text-[13px] text-zinc-500">New mentions and anything that needs you land here. Nothing needs you right now.</p>
    </div>
  );
}

interface RowProps {
  item: InboxEntity;
  selected: boolean;
  laterOpen: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onDone: () => void;
  onLater: (p: LaterPreset) => void;
  onLaterMenu: (open: boolean) => void;
  onNotForMe: () => void;
  onRestore: () => void;
}

/** One item: avatar, who · where · what · when, a line of the text; hover (or the selection) shows its actions. */
function InboxRow({ item, selected, laterOpen, onSelect, onOpen, onDone, onLater, onLaterMenu, onNotForMe, onRestore }: RowProps) {
  const people = usePeople();
  const store = useStore();
  const d = item.data;
  // Someone asking to join is not a member yet: their name comes with the request itself (ADR 0012 §4).
  const asker = d.kind === 'core.join_request' ? (store.visible().get(d.subjectId)?.data as { name?: string } | undefined)?.name : undefined;
  const who = asker ?? (d.actorId ? people.name(d.actorId) : 'Koles');
  // left — Done, right — Later: the phone's directions (MB1, the tasks' MB2, the prototype) — one gesture, one meaning
  const swipe = useSwipe({ onLeft: onDone, onRight: () => onLater('tomorrow9') });
  const state = d.state;
  return (
    <div className="relative mx-2 overflow-hidden rounded-lg">
      {swipe.dx !== 0 && (
        <div className={`absolute inset-0 flex items-center gap-1.5 px-5 text-[12.5px] font-semibold text-white ${swipe.dx < 0 ? 'justify-end bg-emerald-600' : 'justify-start bg-amber-500'}`} aria-hidden>
          {swipe.dx < 0 ? (
            <>
              Done <Icon name="check" size={15} />
            </>
          ) : (
            <>
              <Icon name="alarm" size={15} /> Tomorrow 9:00
            </>
          )}
        </div>
      )}
      <div
        role="button"
        tabIndex={-1}
        data-testid="inbox-row"
        data-inbox-id={item.id}
        data-kind={d.kind}
        data-state={state}
        data-resolved={(state === 'done' && d.resolvedBy) || undefined}
        data-selected={selected || undefined}
        onClick={() => {
          if (swipe.consumed()) return;
          onSelect();
          onOpen();
        }}
        {...swipe.handlers}
        style={{ transform: swipe.dx ? `translateX(${swipe.dx}px)` : undefined, touchAction: 'pan-y' }}
        className={`group relative flex cursor-pointer gap-3 px-2.5 py-2.5 transition-colors ${selected ? 'bg-copper-50/70' : 'bg-white hover:bg-zinc-50'} ${swipe.dx ? '' : 'transition-transform'}`}
      >
        {d.actorId ? (
          <Avatar id={d.actorId} name={who} size={30} />
        ) : (
          <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-copper-100 text-copper-600"><Icon name="alarm" size={16} /></span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5 text-[12px] whitespace-nowrap">
            <span className="shrink-0 text-[13px] font-semibold text-zinc-900" data-testid="inbox-row-author">
              {who}
            </span>
            <span className="min-w-0 shrink truncate text-zinc-500" data-testid="inbox-row-context" title={d.context}>
              {(d.subjectType === 'core.message' || d.subjectType === 'core.discussion') && <Icon name="chat" size={12} className="mr-1" />}
              {d.context}
            </span>
            <span className="text-zinc-300">·</span>
            <span className="shrink-0 text-zinc-500" data-testid="inbox-row-title">
              {d.title}
              {d.count > 1 && <span className="ml-1 rounded bg-zinc-100 px-1 text-[10.5px] text-zinc-500 tabular-nums">×{d.count}</span>}
            </span>
            <span className={`ml-auto shrink-0 pl-2 text-[11.5px] text-zinc-400 tabular-nums group-hover:invisible ${selected || laterOpen ? 'invisible' : ''}`} data-testid="inbox-row-time" title={new Date(d.updatedAt).toLocaleString()}>
              {state === 'later' && d.laterUntil ? (
                <>
                  <Icon name="alarm" size={12} /> {untilLabel(d.laterUntil)}
                </>
              ) : state === 'done' ? (d.resolvedBy ? 'Resolved' : 'Done') : state === 'not_for_me' ? 'Not for me' : ageLabel(d.updatedAt)}
            </span>
          </div>
          {d.preview && (
            <div className="mt-0.5 line-clamp-2 text-[13px] text-zinc-700" data-testid="inbox-row-preview">
              {d.preview}
            </div>
          )}
          <InboxCard item={item} />
        </div>
        <div
          className={`absolute top-1.5 right-2 items-center gap-0.5 rounded-md border border-zinc-200 bg-white p-0.5 shadow-sm ${laterOpen || selected ? 'flex' : 'hidden group-hover:flex'}`}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {state !== 'done' && (
            <RowAction label="Done" keyHint="E" testId="inbox-done" onClick={onDone}>
              <Icon name="check" size={15} />
            </RowAction>
          )}
          {(state === 'open' || state === 'later') && (
            <span className="relative">
              <RowAction label="Later" keyHint="L" testId="inbox-later" onClick={() => onLaterMenu(!laterOpen)}>
                <Icon name="alarm" size={15} />
              </RowAction>
              {laterOpen && (
                <div className="absolute top-full right-0 z-10 mt-1 w-48 rounded-md border border-zinc-200 bg-white p-1 shadow-lg" role="menu" data-testid="inbox-later-menu">
                  {LATER_OPTIONS.map((o, n) => (
                    <button key={o.preset} role="menuitem" data-testid={`inbox-later-${o.preset}`} onClick={() => onLater(o.preset)} className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100">
                      {o.label}
                      <kbd className="font-mono text-[10px] text-zinc-400">{n + 1}</kbd>
                    </button>
                  ))}
                </div>
              )}
            </span>
          )}
          {state !== 'not_for_me' && state !== 'done' && (
            <RowAction label="Not for me" keyHint="N" testId="inbox-not-for-me" onClick={onNotForMe}>
              <Icon name="ban" size={15} />
            </RowAction>
          )}
          {state !== 'open' && (
            <RowAction label={state === 'later' ? 'Back to inbox' : 'Restore'} keyHint="R" testId="inbox-restore" onClick={onRestore}>
              <Icon name="undo" size={15} />
            </RowAction>
          )}
        </div>
      </div>
    </div>
  );
}

function RowAction({ children, label, keyHint, testId, onClick }: { children: ReactNode; label: string; keyHint: string; testId: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} title={`${label} (${keyHint})`} aria-label={label} data-testid={testId} className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900">
      {children}
      <span className="hidden lg:inline">{label}</span>
    </button>
  );
}

/**
 * A row that a finger swipes (touch and pen only — a mouse selects text): past `SWIPE_PX` to the right → `onRight`, to the
 * left → `onLeft`; less springs back. Vertical movement stays the list's scroll (`touch-action: pan-y` on the row).
 */
function useSwipe({ onRight, onLeft }: { onRight: () => void; onLeft: () => void }) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const moved = useRef(false);
  const end = (e: ReactPointerEvent) => {
    if (!start.current || start.current.id !== e.pointerId) return;
    const d = e.clientX - start.current.x;
    start.current = null;
    setDx(0);
    if (d > SWIPE_PX) onRight();
    else if (d < -SWIPE_PX) onLeft();
  };
  return {
    dx,
    /** The click that ends a swipe is not an open. */
    consumed: () => {
      const m = moved.current;
      moved.current = false;
      return m;
    },
    handlers: {
      onPointerDown: (e: ReactPointerEvent) => {
        moved.current = false;
        if (e.pointerType === 'mouse') return;
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
        moved.current = false;
      },
      onPointerMove: (e: ReactPointerEvent) => {
        const s = start.current;
        if (!s || s.id !== e.pointerId) return;
        const d = e.clientX - s.x;
        if (Math.abs(e.clientY - s.y) > Math.abs(d) && !moved.current) return;
        if (Math.abs(d) > 6) moved.current = true;
        setDx(Math.max(-160, Math.min(160, d)));
      },
      onPointerUp: end,
      onPointerCancel: () => {
        start.current = null;
        setDx(0);
      },
    },
  };
}
