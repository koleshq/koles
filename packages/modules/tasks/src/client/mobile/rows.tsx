/**
 * The parts of the phone's task screens (MB2, prototype `mobile/MobileTasks.tsx` — behaviour, not code): a task
 * row that swipes — **left = done** (a closed one: reopen), **right = move** (the sheet: Tomorrow / Next week / Someday /
 * a typed day) — the same directions as the phone's Inbox (grill P2, principle 5); each action ends in the undo toast and is
 * also a tap (the status box, the sheet from the row's “Move”). A tap on the row opens the task on the stack. The bottom
 * sheets: quick add (the module's own parser, `QuickAdd`) and the move sheet (`domain/mobile.ts`).
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { SwipeRow, useKeyboardInset, useModulePath } from '@koles/client';
import { parseDateInput, shortDay } from '../../domain/screens.ts';
import { moveLabel, moveOptions, movePatch } from '../../domain/mobile.ts';
import type { QuickDefaults } from '../../domain/defaults.ts';
import { useActions, type Actions } from '../actions.ts';
import { ListCtx, type ListCtxValue } from '../list.tsx';
import { isClosed, useTasksData, type Task, type TasksData } from '../model.ts';
import { QuickAdd } from '../quick-add.tsx';
import { CatIcon, cx, DeadlineChip, Icon, ProjectDot, RepeatChip, WhenChip } from '../ui.tsx';

/* ------------------------------------------------------------------ the screens' shared state */

interface MobileCtxValue {
  data: TasksData;
  actions: Actions;
  open: (t: Task) => void;
  /** Open the move sheet for a task. */
  move: (t: Task) => void;
}
const MobileCtx = createContext<MobileCtxValue | null>(null);
export function useMobile(): MobileCtxValue {
  const c = useContext(MobileCtx);
  if (!c) throw new Error('MobileTasks context missing');
  return c;
}

const noop = () => undefined;
const NONE: ReadonlySet<string> = new Set();

/**
 * The data, the commands and the move sheet of a phone's task screen; also the list context the module's quick add reads
 * (no selection, no drag, no pickers on a phone).
 */
export function MobileTasksProvider({ children }: { children: ReactNode }) {
  const path = useModulePath();
  const data = useTasksData();
  const actions = useActions(data);
  const [moving, setMoving] = useState<string | null>(null);
  const value = useMemo<MobileCtxValue>(() => ({ data, actions, open: (t) => path.navigate(`t/${t.key || t.id}`), move: (t) => setMoving(t.id) }), [data, actions, path]);
  const list = useMemo<ListCtxValue>(
    () => ({
      data,
      actions,
      selected: NONE,
      cursor: null,
      setCursor: noop,
      toggleSelect: noop,
      renaming: null,
      setRenaming: noop,
      openPicker: noop,
      openTask: value.open,
      dragging: false,
      draggingId: null,
      openCycle: (id) => path.navigate(`cycle/${id}`),
    }),
    [data, actions, value.open, path],
  );
  const task = moving ? data.byId.get(moving) : undefined;
  return (
    <MobileCtx.Provider value={value}>
      <ListCtx.Provider value={list}>
        {children}
        {task && <MoveSheet task={task} onClose={() => setMoving(null)} />}
      </ListCtx.Provider>
    </MobileCtx.Provider>
  );
}

/* ------------------------------------------------------------------ a row */

export function MobileTaskRow({ task, showProject = true }: { task: Task; showProject?: boolean }) {
  const { data, actions, open, move } = useMobile();
  const closed = isClosed(task.category);
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const blocked = data.blockers.get(task.id) ?? [];
  const done = () => actions.toggleDone([task.id]);
  return (
    <SwipeRow
      left={{ label: closed ? 'Reopen' : 'Done', tone: 'done', icon: <Icon.check size={16} />, run: done }}
      right={{ label: 'Move', tone: 'later', icon: <Icon.clock size={16} />, run: () => move(task) }}
      attrs={{ 'data-testid': 'mobile-task-row', 'data-key': task.key, 'data-title': task.title, 'data-category': task.category }}
    >
      <div className="flex items-start gap-2 pl-2">
        <button
          type="button"
          onClick={done}
          className="mt-1.5 flex size-9 shrink-0 items-center justify-center rounded-md active:bg-hover"
          aria-label={`${task.title} — ${closed ? 'reopen' : 'complete'}`}
          data-testid="mobile-task-check"
        >
          <CatIcon cat={task.category} size={19} />
        </button>
        <button type="button" onClick={() => open(task)} className="min-w-0 flex-1 border-b border-line py-2.5 pr-4 text-left" data-testid="mobile-task-open">
          <span className={cx('block text-[15px] leading-[1.35]', closed && 'text-muted line-through')}>{task.title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-muted">
            <span className="font-mono text-[11.5px] text-faint">{task.key}</span>
            <WhenChip task={task} today={data.today} />
            <DeadlineChip task={task} today={data.today} />
            <RepeatChip task={task} />
            {blocked.length > 0 && (
              <span className="inline-flex items-center gap-0.5 text-red-600" title={`Blocked by ${blocked.map((b) => b.key).join(', ')}`}>
                <Icon.ban size={10} /> {blocked[0]!.key}
              </span>
            )}
            {showProject && (
              <span className="inline-flex items-center gap-1 text-faint">
                <ProjectDot p={project} size={7} /> {project?.name ?? 'Private'}
              </span>
            )}
          </span>
        </button>
      </div>
    </SwipeRow>
  );
}

/** A section's small caps heading with its count. */
export function Section({ label, count, tone, children, testId }: { label: string; count?: number; tone?: 'danger'; children: ReactNode; testId?: string }) {
  return (
    <section className="mt-2" data-testid={testId}>
      <div className={cx('px-4 pt-3 pb-1 text-[11.5px] font-semibold tracking-wide uppercase', tone === 'danger' ? 'text-red-600' : 'text-muted')}>
        {label}
        {count !== undefined && <span className="ml-1.5 font-normal text-faint tabular-nums">{count}</span>}
      </div>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ sheets */

export function Sheet({ title, onClose, children, testId }: { title: string; onClose: () => void; children: ReactNode; testId: string }) {
  // the on-screen keyboard covers the window's bottom: the sheet (its field) rides above it
  const keyboard = useKeyboardInset();
  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end bg-black/40" style={keyboard ? { paddingBottom: keyboard } : undefined} onPointerDown={onClose} data-testid={`${testId}-backdrop`}>
      <div
        className="max-h-[85dvh] overflow-y-auto rounded-t-xl border-t border-line bg-elevated px-4 pt-2 pb-[max(env(safe-area-inset-bottom),16px)] shadow-pop"
        onPointerDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={title}
        data-testid={testId}
      >
        <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-line-strong" aria-hidden="true" />
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11.5px] font-semibold tracking-wide text-faint uppercase">{title}</span>
          <button type="button" onClick={onClose} className="-mr-1.5 flex size-9 items-center justify-center rounded-md text-muted active:bg-hover" aria-label="Close" data-testid={`${testId}-close`}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Move a task (a swipe to the right): Tomorrow / Next week / Someday, or a day typed as in the quick add. */
function MoveSheet({ task, onClose }: { task: Task; onClose: () => void }) {
  const { data, actions } = useMobile();
  const [text, setText] = useState('');
  const typed = text.trim() ? parseDateInput(text, data.today) : null;
  const go = (day: string | null, time?: string | null) => {
    const patch = movePatch(task, day, time);
    onClose();
    if (!patch) return;
    actions.commit(moveLabel(task, day, data.today), [{ command: 'tasks.task.update', input: { id: task.id, ...patch } }]);
  };
  return (
    <Sheet title={`Move ${task.key || 'task'}`} onClose={onClose} testId="mobile-move-sheet">
      <div className="mb-1 truncate text-[14px] font-medium">{task.title}</div>
      {moveOptions(task, data.today).map((o) => (
        <button
          key={o.choice}
          type="button"
          disabled={o.disabled}
          onClick={() => go(o.day)}
          className="flex h-12 w-full items-center justify-between border-b border-line text-left text-[15px] active:bg-hover disabled:text-faint"
          data-testid="mobile-move-option"
          data-choice={o.choice}
          data-day={o.day ?? ''}
        >
          {o.label}
          <span className="text-[12px] text-faint tabular-nums">{o.disabled ? o.why : o.hint}</span>
        </button>
      ))}
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed) go(typed.day, typed.time);
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Or type: fri, oct 9, in 3 days…"
          className="h-11 min-w-0 flex-1 rounded-md border border-line bg-bg px-3 text-[15px] outline-none focus:border-accent"
          data-testid="mobile-move-input"
          aria-label="A day to move it to"
        />
        <button type="submit" disabled={!typed} className="h-11 shrink-0 rounded-md bg-primary px-4 text-[14px] font-medium text-on-primary disabled:opacity-40" data-testid="mobile-move-day">
          {typed ? `${shortDay(typed.day, data.today)}${typed.time ? ` ${typed.time}` : ''}` : 'Move'}
        </button>
      </form>
    </Sheet>
  );
}

/** ＋ on a phone: the module's quick add (its parser, chips, several lines) with the screen's defaults. */
export function QuickAddSheet({ defaults, focus, onClose }: { defaults: QuickDefaults; focus: string[]; onClose: () => void }) {
  return (
    <Sheet title="New task" onClose={onClose} testId="mobile-quick-add">
      <QuickAdd defaults={defaults} focus={focus} autoFocus variant="dialog" testId="mobile-quick-add-input" onDone={onClose} templates={false} placeholder="Dentist fri at 10am p1" />
      <p className="mt-2 text-[12px] text-faint">One line: “Dentist fri at 10am”, “Pay rent every month by the 1st p1”. Paste several lines to add them all.</p>
    </Sheet>
  );
}

/** The ＋ button over the list, above the tab bar. */
export function AddButton({ onClick, lifted }: { onClick: () => void; lifted: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="New task"
      data-testid="mobile-add-task"
      className="fixed right-4 z-30 flex size-14 items-center justify-center rounded-full bg-primary text-on-primary shadow-pop active:scale-95"
      style={{ bottom: lifted ? 'calc(76px + env(safe-area-inset-bottom))' : 'calc(16px + env(safe-area-inset-bottom))' }}
    >
      <Icon.plus size={24} />
    </button>
  );
}
