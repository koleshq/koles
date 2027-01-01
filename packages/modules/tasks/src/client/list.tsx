/**
 * Task rows, grouped sections and the subtask tree — shared by every list-shaped screen (prototype tasks/TaskList.tsx).
 * A row: select box, fold, status (a checkbox in a checkbox workflow, else a status menu), key, title (with the parent
 * as a crumb in flat lists), Blocked by, n/m subtasks, repeat, reminder, labels, project, files, priority, When,
 * Deadline, assignee; in a development project also the type glyph, the epic (flat lists), the cycle with ↻ and the points
 * (`DevChips`, L5d). Rows are draggable (dnd-kit): within a list = a new manual rank; onto a day = When.
 */
import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { useSortable, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Attachments, NOT_SAVED, useMe, useTextEdit } from '@koles/client';
import type { Group } from '../domain/query.ts';
import type { GroupBy } from '../shared.ts';
import { say, type Actions } from './actions.ts';
import type { DropZone } from './layout-opts.ts';
import { isClosed, isSimple, signal, useScreen, workflowOf, type Label, type PickerKind, type Project, type Task, type TasksData } from './model.ts';
import { Avatar, cx, DeadlineChip, Icon, LabelPill, PriorityBadge, ProjectDot, RepeatChip, StatusDefIcon, WhenChip } from './ui.tsx';
import { DevChips } from './dev.tsx';
import { sumPoints } from '../domain/cycles.ts';

export interface ListCtxValue {
  data: TasksData;
  actions: Actions;
  selected: ReadonlySet<string>;
  cursor: string | null;
  setCursor: (id: string | null) => void;
  toggleSelect: (id: string, range?: boolean) => void;
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  openPicker: (kind: PickerKind, ids: string[], anchor: HTMLElement | null) => void;
  openTask: (t: Task) => void;
  /** the person is dragging a row */
  dragging: boolean;
  /** the task being dragged (a board cell shows whether its lane can take it — L5d-2) */
  draggingId: string | null;
  /** open a cycle's page (`cycle/<id>`, L5d-2) */
  openCycle: (id: string) => void;
}
export const ListCtx = createContext<ListCtxValue | null>(null);
export function useList(): ListCtxValue {
  const c = useContext(ListCtx);
  if (!c) throw new Error('ListCtx missing');
  return c;
}

/** Folded / unfolded subtasks — kept for the session, so a live update never folds a tree back. */
const expandedIds = signal<ReadonlySet<string>>(new Set());
/** Rows whose attachments panel is open. */
const filesOpen = signal<ReadonlySet<string>>(new Set());
const toggleIn = (s: typeof expandedIds, id: string) =>
  s.set((prev) => {
    const n = new Set(prev);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });


/** What a sortable row tells the drag handler: its list (the siblings in display order) and, on Upcoming, its day. */
export interface RowDrag {
  kind: 'row';
  listId: string;
  items: Array<{ id: string; rank: string }>;
  reorder: boolean;
  day?: string;
  /** said when a row is dropped into another list of the same screen (a drop there changes nothing) */
  crossHint?: string;
  /** the task of the dragged / hovered row (its sortable id may be unique per group: a task in several label groups) */
  taskId?: string;
  /** grouped by cycle (L5d-2): the cycle of the row's group — a drop into another group plans the task there (null = backlog) */
  cycleId?: string | null;
}

export function RowStatus({ task }: { task: Task }) {
  const list = useList();
  return <StatusButton task={task} project={task.projectId ? list.data.projectById.get(task.projectId) : undefined} list={list} />;
}

/**
 * The status control of a row, without reading the list's context: a row's content passes its project and its live handle
 * (a context read would redraw it on every change of the list — React propagates a changed outer value past a nested
 * provider of the same context).
 */
function StatusButton({ task, project, list }: { task: Task; project: Project | undefined; list: ListCtxValue }) {
  const wf = workflowOf(project);
  const simple = isSimple(wf);
  const st = wf.find((s) => s.id === task.statusId) ?? wf.find((s) => s.category === task.category) ?? { id: task.statusId, name: task.category, category: task.category, wipLimit: null };
  return (
    <button
      type="button"
      data-testid="row-status"
      role={simple ? 'checkbox' : undefined}
      aria-checked={simple ? task.category === 'done' : undefined}
      aria-label={simple ? (isClosed(task.category) ? `Reopen ${task.key}` : `Mark ${task.key} done`) : `Status: ${st.name}`}
      title={simple ? (isClosed(task.category) ? 'Reopen (Space)' : 'Mark done (Space)') : `${st.name} — change (S)`}
      onClick={(e) => {
        e.stopPropagation();
        if (simple) list.actions.toggleDone([task.id]);
        else list.openPicker('status', [task.id], e.currentTarget);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="flex size-6 shrink-0 items-center justify-center rounded hover:bg-zinc-200/60"
    >
      <StatusDefIcon def={st} wf={wf} size={15} />
    </button>
  );
}

function RenameInput({ task, onDone }: { task: Task; onDone: () => void }) {
  const { actions } = useList();
  const edit = useTextEdit({ id: task.id, field: 'title', now: task.title, tidy: (x) => x.trim() || task.title, save: (x, version) => actions.rename(task.id, x, version) });
  const open = useRef(edit.open);
  useEffect(() => open.current(), []);
  const done = useRef(false);
  const save = (enter = false) => {
    if (done.current) return;
    done.current = true;
    const refused = edit.conflict?.refused;
    if (enter && refused) edit.keepMine(); // no button in a row to save it again
    // no room in a row for two titles side by side: the task's page shows them
    else if (edit.commit() === 'conflict') say(refused ? `Not saved: ${refused}. Your text is kept.` : NOT_SAVED);
    onDone();
  };
  return (
    <input
      autoFocus
      value={edit.text ?? task.title}
      data-testid="row-rename"
      aria-label="Task title"
      onChange={(e) => edit.change(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={() => save()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') save(true);
        if (e.key === 'Escape') {
          done.current = true;
          edit.cancel();
          onDone();
        }
      }}
      className="h-7 min-w-0 flex-1 rounded border border-copper-300 bg-white px-1.5 text-[13px] outline-none"
    />
  );
}

export interface TaskRowProps {
  task: Task;
  depth?: number;
  crumb?: boolean;
  showProject?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  extra?: ReactNode;
  drag?: RowDrag;
  readOnly?: boolean;
  /** the sortable id when a task can show twice on a screen (grouped by label) */
  sortId?: string;
}

/**
 * What a row draws, derived from the screen's state for this one task — the row's content re-renders only when one of
 * these changes (a new task in a list of 200 draws one row, not 200). `dev` is the whole read model for a row of a
 * development project (its chips read cycles, epics and point roll-ups), null elsewhere.
 */
interface RowView {
  task: Task;
  project: Project | undefined;
  parent: Task | undefined;
  kidsDone: number;
  kidsCount: number;
  blockers: string;
  reminder: boolean;
  files: number;
  open: boolean;
  sel: boolean;
  anySelected: boolean;
  isCursor: boolean;
  renaming: boolean;
  labels: readonly Label[];
  assignee: string;
  today: string;
  people: boolean;
  dev: TasksData | null;
  depth: number;
  crumb: boolean;
  showProject: boolean;
  expandable: boolean;
  expanded: boolean;
  readOnly: boolean;
  extra: ReactNode;
}

const sameView = (a: RowView, b: RowView) =>
  (Object.keys(a) as Array<keyof RowView>).every((k) => (k === 'labels' ? a.labels.length === b.labels.length && a.labels.every((l, i) => l === b.labels[i]) : Object.is(a[k], b[k])));

/**
 * The screen's list state for the handlers of a row's content: the same object for the row's life (so the content under it
 * re-renders only when its `RowView` changes), reading the latest committed state (a handler never acts on a stale
 * selection). What the content DRAWS comes from its `RowView`, never from here.
 */
function useLiveList(ctx: ListCtxValue, onToggleExpand: (() => void) | undefined): LiveRow {
  const [live] = useState(() => new LiveRow(ctx, onToggleExpand));
  useLayoutEffect(() => live.commit(ctx, onToggleExpand));
  return live;
}

/** A row's handle on the committed list state (see `useLiveList`). */
class LiveRow {
  readonly list: ListCtxValue;
  constructor(
    private ctx: ListCtxValue,
    private onToggle: (() => void) | undefined,
  ) {
    this.list = new Proxy({} as ListCtxValue, { get: (_, k) => this.ctx[k as keyof ListCtxValue] });
  }
  commit(ctx: ListCtxValue, onToggle: (() => void) | undefined) {
    this.ctx = ctx;
    this.onToggle = onToggle;
  }
  toggle = () => this.onToggle?.();
}

export function TaskRow({ task, depth = 0, crumb, showProject, expandable, expanded, onToggleExpand, extra, drag, readOnly, sortId }: TaskRowProps) {
  const ctx = useList();
  const { list: live, toggle } = useLiveList(ctx, onToggleExpand);
  const { data } = ctx;
  const sortable = useSortable({ id: sortId ?? task.id, data: drag ? { ...drag, taskId: task.id } : undefined, disabled: !drag || readOnly });
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const kids = data.children.get(task.id) ?? [];
  const open = filesOpen.use().has(task.id);
  const sel = ctx.selected.has(task.id);
  const isCursor = ctx.cursor === task.id;
  const renaming = ctx.renaming === task.id;
  const view: RowView = {
    task,
    project,
    parent: crumb && task.parentId ? data.byId.get(task.parentId) : undefined,
    kidsDone: kids.filter((k) => k.category === 'done').length,
    kidsCount: kids.length,
    blockers: (data.blockers.get(task.id) ?? []).map((b) => b.key).join(' '),
    reminder: data.reminders.some((r) => r.taskId === task.id && !r.firedAt),
    files: data.files.get(task.id) ?? 0,
    open,
    sel,
    anySelected: ctx.selected.size > 0,
    isCursor,
    renaming,
    labels: task.labelIds.map((id) => data.labelById.get(id)).filter((l) => !!l),
    assignee: task.assigneeId ? data.personName(task.assigneeId) : '',
    today: data.today,
    people: data.people.length > 1,
    dev: data.isDev(task.projectId) ? data : null,
    depth,
    crumb: !!crumb,
    showProject: !!showProject,
    expandable: !!expandable,
    expanded: !!expanded,
    readOnly: !!readOnly,
    extra,
  };
  const rowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (isCursor) rowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [isCursor]);
  // the drag data of every rendered row of this screen — ⌥↑ / ⌥↓ move the cursor row within the list a drag would
  const { rowDrags } = useScreen();
  useEffect(() => {
    if (!drag) return undefined;
    rowDrags.set(task.id, drag);
    return () => {
      if (rowDrags.get(task.id) === drag) rowDrags.delete(task.id);
    };
  }, [task.id, drag, rowDrags]);

  return (
    <>
      <div
        ref={(n) => {
          rowRef.current = n;
          sortable.setNodeRef(n);
        }}
        {...(readOnly ? {} : sortable.listeners)}
        {...sortable.attributes}
        role="row"
        tabIndex={-1}
        data-testid="task-row"
        data-task-row={task.id}
        data-key={task.key}
        data-title={task.title}
        data-category={task.category}
        data-status={(project ? workflowOf(project).find((s) => s.id === task.statusId)?.name : undefined) ?? task.category}
        data-cursor={isCursor || undefined}
        aria-selected={sel || undefined}
        onClick={(e) => {
          if (renaming || readOnly) return;
          if (e.shiftKey) {
            e.preventDefault();
            live.toggleSelect(task.id, true);
            return;
          }
          if (e.metaKey || e.ctrlKey) {
            live.toggleSelect(task.id);
            return;
          }
          live.setCursor(task.id);
        }}
        onDoubleClick={() => !readOnly && live.setRenaming(task.id)}
        style={{ paddingLeft: 10 + depth * 22, transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition }}
        className={cx(
          'group relative flex h-[var(--row-h,2.25rem)] cursor-default items-center gap-2 border-b border-zinc-100 pr-3 text-[13px] outline-none select-none',
          sel ? 'bg-copper-50' : isCursor ? 'bg-zinc-100/80' : 'hover:bg-zinc-50',
          sortable.isDragging && 'z-10 bg-white opacity-80 shadow-md ring-1 ring-copper-200',
        )}
      >
        <ListCtx.Provider value={live}>
          <RowContent v={view} live={live} toggle={toggle} />
        </ListCtx.Provider>
      </div>
      {open && (
        <div className="border-b border-zinc-100 bg-zinc-50/70 px-3 py-2" style={{ paddingLeft: 48 + depth * 22 }} data-testid="task-attachments">
          <Attachments entityId={task.id} />
        </div>
      )}
    </>
  );
}

/** The inside of a row: redrawn only when its `RowView` changes (the list around it may change on every keystroke). */
const RowContent = memo(function RowContent({ v, live, toggle }: { v: RowView; live: ListCtxValue; toggle: () => void }) {
  const { task, project, parent, labels, sel, renaming, readOnly } = v;
  const hasFiles = !useMe().demo; // a public demo takes none (ADR 0029)
  const closed = isClosed(task.category);
  return (
    <>
      {v.isCursor && <span className="absolute inset-y-0 left-0 w-[2px] bg-copper-500" />}
      {!readOnly && (
        <span
          role="checkbox"
          aria-checked={sel}
          aria-label={`Select ${task.key}`}
          data-testid="row-select"
          onClick={(e) => {
            e.stopPropagation();
            live.toggleSelect(task.id, e.shiftKey);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className={cx('flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border', sel ? 'border-accent bg-accent text-on-accent' : 'border-zinc-300 opacity-0 group-hover:opacity-100', v.anySelected && 'opacity-100')}
        >
          {sel && <Icon.check size={10} />}
        </span>
      )}
      <span className="flex w-4 shrink-0 justify-center">
        {v.expandable && (
          <button
            type="button"
            data-testid="row-expand"
            aria-expanded={v.expanded}
            aria-label={v.expanded ? 'Collapse subtasks' : 'Expand subtasks'}
            onClick={(e) => {
              e.stopPropagation();
              toggle();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className="rounded text-zinc-400 hover:text-zinc-900"
          >
            <Icon.chevron open={v.expanded} size={12} />
          </button>
        )}
      </span>
      <StatusButton task={task} project={project} list={live} />
      <a
        href={`#${task.key}`}
        data-testid="row-key"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          live.openTask(task);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        className="w-[58px] shrink-0 truncate font-mono text-[11px] text-zinc-400 hover:text-copper-600 hover:underline"
        title={`Open ${task.key} (↵)`}
      >
        {task.key || '…'}
      </a>
      {v.dev && <DevChips task={task} data={v.dev} part="lead" />}
      {renaming ? (
        <RenameInput task={task} onDone={() => live.setRenaming(null)} />
      ) : (
        <span className={cx('min-w-0 flex-1 truncate', closed && 'text-zinc-400 line-through decoration-1', task.category === 'cancelled' && 'text-zinc-300')} data-testid="row-title">
          {parent && (
            <span className="mr-1 text-zinc-400" data-testid="row-crumb">
              {parent.title} <Icon.chevron size={10} />
            </span>
          )}
          {task.milestone && <span className="mr-1.5 inline-block size-2 rotate-45 rounded-[2px] bg-red-500 align-middle" title="Milestone" />}
          {task.title}
        </span>
      )}
      {v.blockers && (
        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-50 px-1 text-[11px] text-red-600" title={`Blocked by ${v.blockers.split(' ').join(', ')}`} data-testid="blocked-by">
          <Icon.ban size={10} /> {v.blockers.split(' ')[0]}
          {v.blockers.split(' ').length > 1 && ` +${v.blockers.split(' ').length - 1}`}
        </span>
      )}
      {v.kidsCount > 0 && (
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11.5px] text-zinc-400 tabular-nums" title={`${v.kidsDone} of ${v.kidsCount} subtasks done`} data-testid="subtask-count">
          <Icon.tree size={11} /> {v.kidsDone}/{v.kidsCount}
        </span>
      )}
      {v.dev && <DevChips task={task} data={v.dev} part="tail" showEpic={v.crumb} onOpenEpic={(t) => live.openTask(t)} />}
      <RepeatChip task={task} />
      {v.reminder && (
        <span className="inline-flex text-copper-400" title="You have a reminder on it" data-testid="row-reminder">
          <Icon.bell size={12} />
        </span>
      )}
      {labels.length > 0 && (
        <span className="hidden shrink-0 gap-1 lg:flex">
          {labels.slice(0, 2).map((l) => (
            <LabelPill key={l.id} label={l} />
          ))}
          {labels.length > 2 && <span className="text-[11px] text-zinc-400">+{labels.length - 2}</span>}
        </span>
      )}
      {v.showProject && (
        <span className="hidden w-24 shrink-0 items-center gap-1.5 truncate text-[11.5px] text-zinc-400 md:inline-flex" data-testid="row-project">
          <ProjectDot p={project} size={8} />
          <span className="truncate">{project?.name ?? 'No project'}</span>
        </span>
      )}
      {v.extra}
      {hasFiles && (
        <button
          type="button"
          data-testid="task-attachments-toggle"
          aria-expanded={v.open}
          aria-label="attachments"
          title="Attachments"
          onClick={(e) => {
            e.stopPropagation();
            toggleIn(filesOpen, task.id);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className={cx('shrink-0 rounded px-1 text-[11.5px] tabular-nums', v.open ? 'bg-copper-100 text-copper-700' : v.files ? 'text-zinc-500 hover:bg-zinc-100' : 'text-zinc-300 opacity-0 group-hover:opacity-100 hover:bg-zinc-100')}
        >
          <Icon.paperclip size={12} />
          {v.files ? ` ${v.files}` : ''}
        </button>
      )}
      <PriorityBadge p={task.priority} />
      <WhenChip task={task} today={v.today} className="w-[76px] shrink-0 justify-end text-[11.5px]" />
      <DeadlineChip task={task} today={v.today} className="shrink-0 text-[11.5px]" />
      {v.people && <Avatar id={task.assigneeId} name={v.assignee} size={20} />}
    </>
  );
}, (a, b) => a.live === b.live && a.toggle === b.toggle && sameView(a.v, b.v));

/** A task with its subtask tree (T1), foldable; the children are one sortable list of their own. */
function TreeRow({ task, depth, showProject, visible, listId, drag }: { task: Task; depth: number; showProject?: boolean; visible?: (t: Task) => boolean; listId: string; drag: RowDrag }) {
  const { data } = useList();
  const all = data.children.get(task.id) ?? [];
  const kids = visible ? all.filter(visible) : all;
  const open = expandedIds.use().has(task.id);
  const sub = `${listId}/${task.id}`;
  return (
    <>
      <TaskRow task={task} depth={depth} showProject={showProject} expandable={kids.length > 0} expanded={open} onToggleExpand={() => toggleIn(expandedIds, task.id)} drag={drag} />
      {open && <SortableRows listId={sub} tasks={kids} render={(k, d) => <TreeRow key={k.id} task={k} depth={depth + 1} visible={visible} listId={sub} drag={d} />} />}
    </>
  );
}

/** The drag data of a list: its items in display order. */
export function rowDrag(listId: string, tasks: Task[], reorder: boolean, day?: string): [Array<{ id: string; rank: string }>, RowDrag] {
  const items = tasks.map((t) => ({ id: t.id, rank: t.rank }));
  return [items, { kind: 'row', listId, items, reorder, day }];
}

export function SortableRows({ listId, tasks, render }: { listId: string; tasks: Task[]; render: (t: Task, drag: RowDrag) => ReactNode }) {
  const [, drag] = rowDrag(listId, tasks, true);
  return (
    <SortableContext id={listId} items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
      {tasks.map((t) => render(t, drag))}
    </SortableContext>
  );
}

export function GroupHeader({ label, count, right, tone, testId, category, hue }: { label: string; count: number; right?: ReactNode; tone?: 'danger'; testId?: string; category?: Task['category']; hue?: number }) {
  return (
    <div className={cx('sticky top-0 z-[1] flex h-8 items-center gap-2 border-b border-zinc-100 bg-zinc-50/95 px-4 text-[12px] font-medium backdrop-blur', tone === 'danger' ? 'text-red-600' : 'text-zinc-500')} data-testid={testId ?? 'group-header'}>
      {hue !== undefined && <span className="size-2 rounded-sm" style={{ background: `hsl(${hue} 60% 55%)` }} />}
      {category && <span className={cx('size-2 rounded-full', category === 'done' ? 'bg-emerald-500' : category === 'doing' ? 'bg-copper-400' : category === 'cancelled' ? 'bg-zinc-300' : 'border border-zinc-400')} />}
      {label} <span className={cx('tabular-nums', tone === 'danger' ? 'text-red-400' : 'text-zinc-400')}>{count}</span>
      <span className="flex-1" />
      {right}
    </div>
  );
}

/**
 * Grouped sections. `tree`: top-level tasks with their subtasks folded under them (a project without a filter);
 * otherwise every matching task is its own row and a subtask shows its parent as a crumb.
 */
/** Why a drop into another group does nothing (the grouping field is changed with its key, not by dragging). */
const CROSS_HINT: Partial<Record<GroupBy, string>> = {
  label: 'A task can carry several labels, so dragging doesn’t move it between label groups — press L to change its labels.',
  status: 'Dragging reorders within a group — press S to change the status (or drag the card on the Board).',
  assignee: 'Dragging reorders within a group — press A to change the assignee.',
  priority: 'Dragging reorders within a group — press P to change the priority.',
  project: 'Dragging reorders within a group — press M to move a task to another project.',
  when: 'Dragging reorders within a group — press W to plan it for another day.',
  deadline: 'Dragging reorders within a group — press D to change the deadline.',
};

/** The header of a cycle group (grouped by cycle): a drop target — a row dropped on it (or on the empty group) is planned there. */
function CycleGroupHeader({ group, right }: { group: Group<Task>; right?: ReactNode }) {
  const { data, actions, selected, dragging, draggingId } = useList();
  const zone: DropZone = {
    kind: 'drop',
    prio: 1,
    onDrop: (id) => {
      const ids = selected.has(id) && selected.size > 1 ? [...selected] : [id];
      const c = group.cycleId ? data.cycleById.get(group.cycleId) : null;
      if (ids.every((x) => (data.byId.get(x)?.cycleId ?? null) === (group.cycleId ?? null))) return;
      actions.setCycle(ids, c ? { id: c.id, number: c.number } : null);
    },
  };
  const { setNodeRef, isOver } = useDroppable({ id: `cycle-group:${group.key}`, data: zone });
  const draggedIn = !!draggingId && (data.byId.get(draggingId)?.cycleId ?? null) === (group.cycleId ?? null);
  return (
    <div ref={setNodeRef} data-testid="cycle-group-header" data-cycle-group={group.cycleId ?? 'backlog'} className={cx(isOver && dragging && !draggedIn && 'ring-1 ring-copper-300 ring-inset')}>
      <GroupHeader label={group.label} count={group.tasks.length} right={right} />
      {!group.tasks.length && <div className={cx('px-4 py-2 text-[12px]', isOver && dragging ? 'bg-copper-50 text-copper-600' : 'text-zinc-400')}>{dragging ? 'Drop here to plan it' : group.cycleId ? 'Nothing planned yet — drag tasks here' : 'The backlog is empty'}</div>}
    </div>
  );
}

export function TaskSections({ groups, tree, showProject, empty, visible, reorder, listId, groupBy }: { groups: Group<Task>[]; tree?: boolean; showProject?: boolean; empty?: ReactNode; visible?: (t: Task) => boolean; reorder: boolean; listId: string; groupBy?: GroupBy }) {
  const { data } = useList();
  // grouped by cycle, the running / next cycle and the backlog stay as drop targets even when empty (L5d-2)
  const planTarget = (g: Group<Task>) => groupBy === 'cycle' && g.cycleId !== undefined;
  if (!groups.some((g) => g.tasks.length)) return <>{empty}</>;
  // grouped by cycle (development): the points of each group — only the lowest estimated level counts (“5 → 8” adds 8)
  const points = (g: Group<Task>) =>
    groupBy === 'cycle' && g.tasks.some((t) => data.isDev(t.projectId)) ? (
      <span className="text-[11.5px] font-normal text-zinc-400 tabular-nums" data-testid="group-points">
        {sumPoints(data.points, g.tasks)} pts
      </span>
    ) : undefined;
  // grouped by label a task shows in each of its labels' groups: its rows need their own sortable ids
  const twice = groupBy === 'label';
  const sid = (g: Group<Task>, t: Task) => (twice ? `${g.key}::${t.id}` : t.id);
  return (
    <div role="grid" data-testid="task-list">
      {groups.map((g) =>
        g.tasks.length || planTarget(g) ? (
          <section key={g.key} data-group={g.key} data-group-cycle={planTarget(g) ? (g.cycleId ?? 'backlog') : undefined}>
            {g.label && (planTarget(g) ? <CycleGroupHeader group={g} right={points(g)} /> : <GroupHeader label={g.label} count={g.tasks.length} category={g.category} hue={g.color} right={points(g)} />)}
            <SortableContext id={`${listId}:${g.key}`} items={g.tasks.map((t) => sid(g, t))} strategy={verticalListSortingStrategy}>
              {g.tasks.map((t) => {
                const drag: RowDrag = { kind: 'row', listId: `${listId}:${g.key}`, items: g.tasks.map((x) => ({ id: x.id, rank: x.rank })), reorder, crossHint: groupBy ? CROSS_HINT[groupBy] : undefined, ...(groupBy === 'cycle' && g.cycleId !== undefined && { cycleId: g.cycleId }) };
                return tree ? <TreeRow key={t.id} task={t} depth={0} showProject={showProject} visible={visible} drag={drag} listId={`${listId}:${g.key}`} /> : <TaskRow key={sid(g, t)} sortId={twice ? sid(g, t) : undefined} task={t} crumb showProject={showProject} drag={drag} />;
              })}
            </SortableContext>
          </section>
        ) : null,
      )}
    </div>
  );
}
