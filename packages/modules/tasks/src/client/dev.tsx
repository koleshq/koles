/**
 * Development mode in the client (ADR 0015, lane L5d-1; prototype tasks/DevProps.tsx, tasks/devUi.tsx): the small pieces a
 * task of a development project shows — type glyph, story points (“5 → 8” when the subtasks override the own estimate), the
 * cycle with its rollover counter (↻2), the epic — in the full view (`DevProps`), a List row and a Board card
 * (`DevChips`); the pickers of type (T), points (N) and cycle (C); an epic's progress with “close the epic” (never closed by
 * itself, grill E5). Outside development projects none of this renders.
 */
import type { ReactNode } from 'react';
import { cycleName, cycleState, daysInStatus, epicOf, isEpic, typeOf, type ActivityLike } from '../domain/cycles.ts';
import { shortDay } from '../domain/screens.ts';
import { descendantsOf } from '../domain/tree.ts';
import { POINTS, TASK_TYPES, type TaskType } from '../shared.ts';
import { useList } from './list.tsx';
import { isClosed, type Cycle, type PickerKind, type Task, type TasksData } from './model.ts';
import { cx, Icon, PickList, type PickItem } from './ui.tsx';

export const TYPE_LABEL: Record<TaskType, string> = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', spike: 'Spike' };
export const TYPE_COLOR: Record<TaskType, string> = { epic: '#8a63d2', story: '#2f9e6b', task: '#3b82c4', bug: '#d9443c', spike: '#b07a1f' };
/** One glyph per type, drawn in the white of the badge. */
const TYPE_PATH: Record<TaskType, ReactNode> = {
  epic: <path d="M9 2.5L4.5 9H8l-1 4.5L11.5 7H8z" fill="currentColor" stroke="none" />,
  story: <path d="M4 3.5h8v9L8 10l-4 2.5z" />,
  task: <path d="M4.5 8.5l2.5 2.5 4.5-5.5" />,
  bug: (
    <>
      <ellipse cx="8" cy="9" rx="3" ry="3.8" />
      <path d="M8 5.2v7.6M5 7H3.5M11 7h1.5M5 10.5H3.5M11 10.5h1.5M6.5 4.5L5.5 3M9.5 4.5l1-1.5" />
    </>
  ),
  spike: <path d="M6 3h4M7 3v3.5L4 12a1 1 0 0 0 .9 1.5h6.2A1 1 0 0 0 12 12L9 6.5V3" />,
};

export function TypeIcon({ type, size = 14 }: { type: TaskType; size?: number }) {
  return (
    <span title={TYPE_LABEL[type]} aria-label={TYPE_LABEL[type]} data-type={type} className="inline-flex shrink-0 items-center justify-center rounded-[3px] text-white" style={{ width: size, height: size, background: TYPE_COLOR[type] }}>
      <svg width={Math.round(size * 0.72)} height={Math.round(size * 0.72)} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {TYPE_PATH[type]}
      </svg>
    </span>
  );
}

/** A cycle glyph: a ring with a gap (the rhythm), not a calendar. */
export function CycleGlyph({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={cx('shrink-0', className)} aria-hidden>
      <path d="M13.5 8A5.5 5.5 0 1 1 8 2.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M8 .8 10.6 2.5 8 4.2Z" fill="currentColor" />
    </svg>
  );
}

/** Points: own estimate, or the sum below it — “5 → 8” when the subtasks override the estimate (P2). Dashed = not estimated. */
export function PointsChip({ task, data, big }: { task: Task; data: TasksData; big?: boolean }) {
  const shown = data.points.shown(task);
  const over = data.points.overridden(task);
  const title = shown === undefined ? 'Not estimated' : over ? `Estimated ${task.estimate}, the subtasks add up to ${shown}` : isEpic(task) ? `${shown} points in this epic` : `${shown} point${shown === 1 ? '' : 's'}`;
  return (
    <span
      title={title}
      data-testid="task-points"
      data-points={shown ?? ''}
      className={cx(
        'inline-flex shrink-0 items-center justify-center gap-0.5 rounded-full px-1.5 font-semibold whitespace-nowrap tabular-nums',
        big ? 'h-5 text-[11.5px]' : 'h-[17px] min-w-[19px] text-[10.5px]',
        shown === undefined ? 'border border-dashed border-zinc-300 text-zinc-400' : 'bg-zinc-100 text-zinc-600',
      )}
    >
      {over ? (
        <>
          <span className="font-normal text-zinc-400 line-through">{task.estimate}</span> → {shown}
        </>
      ) : (
        (shown ?? '–')
      )}
    </span>
  );
}

export function RolloverChip({ n }: { n: number }) {
  if (!n) return null;
  return (
    <span title={`Rolled over ${n} time${n === 1 ? '' : 's'} — the cycle ended with it open`} data-testid="task-rollovers" data-rollovers={n} className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-medium text-amber-600 tabular-nums">
      <Icon.repeat size={11} />
      {n}
    </span>
  );
}

/** The cycle of a task, compact: “Cycle 14” (accent while it runs) and ↻N. */
export function CycleChip({ task, data }: { task: Task; data: TasksData }) {
  const c = task.cycleId ? data.cycleById.get(task.cycleId) : undefined;
  if (!c && !task.rolloverCount) return null;
  const state = c ? cycleState(c, data.today) : undefined;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] whitespace-nowrap" data-testid="task-cycle-chip">
      {c && (
        <span title={`${cycleName(c)} · ${shortDay(c.startOn, data.today)} – ${shortDay(c.endOn, data.today)}`} className={cx('inline-flex items-center gap-0.5', state === 'current' ? 'text-copper-600' : 'text-zinc-400')}>
          <CycleGlyph size={10} /> Cycle {c.number}
        </span>
      )}
      <RolloverChip n={task.rolloverCount} />
    </span>
  );
}

export function EpicPill({ epic, onOpen }: { epic: Task; onOpen?: () => void }) {
  return (
    <span
      role={onOpen ? 'link' : undefined}
      title={`Epic ${epic.key} ${epic.title}`}
      data-testid="task-epic-pill"
      onClick={
        onOpen &&
        ((e) => {
          e.stopPropagation();
          onOpen();
        })
      }
      onPointerDown={onOpen && ((e) => e.stopPropagation())}
      className={cx('inline-flex max-w-32 shrink-0 items-center truncate rounded bg-violet-100 px-1 text-[10.5px] font-medium text-violet-700', onOpen && 'cursor-pointer hover:underline')}
    >
      {epic.title}
    </span>
  );
}

/**
 * The development chips of a List row / Board card: type glyph (before the title — `lead`), and after it points, cycle with
 * ↻, and the epic (when the tree does not already show it). Nothing outside a development project.
 */
export function DevChips({ task, data, part, showEpic, onOpenEpic }: { task: Task; data: TasksData; part: 'lead' | 'tail'; showEpic?: boolean; onOpenEpic?: (t: Task) => void }) {
  if (!data.isDev(task.projectId)) return null;
  if (part === 'lead') return <TypeIcon type={typeOf(task)} size={13} />;
  const epic = showEpic && !isEpic(task) ? epicOf(data.byId, task) : undefined;
  return (
    <>
      {epic && <EpicPill epic={epic} onOpen={onOpenEpic && (() => onOpenEpic(epic))} />}
      {!isEpic(task) && <CycleChip task={task} data={data} />}
      {(data.points.shown(task) !== undefined || !isEpic(task)) && <PointsChip task={task} data={data} />}
    </>
  );
}

/* ------------------------------------------------------------------ the full view */

const row = (label: string, icon: ReactNode, body: ReactNode, test: string) => (
  <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-2 py-1" data-prop={test}>
    <span className="inline-flex items-center gap-1.5 pt-1 text-[12px] text-zinc-500">
      {icon} {label}
    </span>
    <div className="min-w-0 text-[13px]">{body}</div>
  </div>
);

/** Type, points, cycle (↻, days in status), epic — or, for an epic, its progress. A row of `Props` in the full view. */
export function DevProps({ task, activity }: { task: Task; activity: ReadonlyArray<ActivityLike> | null }) {
  const ctx = useList();
  const { data, actions } = ctx;
  if (!data.isDev(task.projectId)) return null;
  const pick = (kind: PickerKind) => (e: { currentTarget: HTMLElement }) => ctx.openPicker(kind, [task.id], e.currentTarget);
  const btn = (kind: PickerKind, body: ReactNode, hint: string) => (
    <button type="button" onClick={pick(kind)} data-testid={`prop-${kind}`} title={`Change (${hint})`} className="-mx-1 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-zinc-100">
      {body}
    </button>
  );
  const type = typeOf(task);
  const cycle = task.cycleId ? data.cycleById.get(task.cycleId) : undefined;
  const epic = epicOf(data.byId, task);
  const parent = task.parentId ? data.byId.get(task.parentId) : undefined;
  const days = task.category === 'doing' && activity ? daysInStatus(task.createdAt, activity, data.today, data.dayOf) : 0;
  const over = data.points.overridden(task);
  return (
    <div data-testid="dev-props">
      {row('Type', <Icon.tag size={12} />, btn('type', <><TypeIcon type={type} size={14} /> {TYPE_LABEL[type]}</>, 'T'), 'type')}
      {isEpic(task) ? (
        <EpicProgress task={task} data={data} onClose={() => actions.toggleDone([task.id])} />
      ) : (
        <>
          {row(
            'Points',
            <Icon.hash size={12} />,
            btn(
              'estimate',
              <>
                <PointsChip task={task} data={data} big />
                <span className="text-[12px] text-zinc-500">{over ? `own ${task.estimate} · subtasks ${data.points.shown(task)}` : data.points.shown(task) === undefined ? 'Not estimated' : task.estimate === null ? 'from the subtasks' : ''}</span>
              </>,
              'N',
            ),
            'estimate',
          )}
          {row(
            'Cycle',
            <CycleGlyph size={12} />,
            <>
              {btn(
                'cycle',
                cycle ? (
                  <>
                    <span className={cx(cycleState(cycle, data.today) === 'current' ? 'text-copper-600' : 'text-zinc-700')} data-testid="task-cycle">
                      {cycleName(cycle)}
                    </span>
                    <span className="text-[11.5px] text-zinc-400">
                      {shortDay(cycle.startOn, data.today)} – {shortDay(cycle.endOn, data.today)}
                    </span>
                  </>
                ) : (
                  <span className="inline-flex items-center gap-1 text-zinc-400" data-testid="task-cycle">
                    <Icon.archive size={12} /> Backlog
                  </span>
                ),
                'C',
              )}
              {(task.rolloverCount > 0 || days >= 2) && (
                <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-zinc-400">
                  {task.rolloverCount > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <RolloverChip n={task.rolloverCount} /> rolled over {task.rolloverCount}×
                    </span>
                  )}
                  {days >= 2 && (
                    <span className={cx(days >= 5 && 'text-amber-600')} data-testid="days-in-status">
                      {days} days in this status
                    </span>
                  )}
                </div>
              )}
            </>,
            'cycle',
          )}
          {(!parent || isEpic(parent)) &&
            row(
              'Epic',
              <Icon.stack size={12} />,
              epic ? (
                // the epic above it — a link to the epic's page; the pencil moves the task to another epic (or none)
                <span className="flex min-w-0 items-center gap-1">
                  <button type="button" onClick={() => ctx.openTask(epic)} className="-mx-1 inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:underline" data-testid="task-epic" title={`Open ${epic.key}`}>
                    <TypeIcon type="epic" size={13} /> <span className="truncate">{epic.title}</span>
                  </button>
                  {btn('epic', <span className="text-[11.5px] text-zinc-400">change</span>, 'another epic, or none')}
                </span>
              ) : (
                btn(
                  'epic',
                  <span className="text-zinc-400" data-testid="task-epic">
                    No epic
                  </span>,
                  'the epic of this task',
                )
              ),
              'epic',
            )}
        </>
      )}
    </div>
  );
}

/** An epic: closed points of its children over all of them; everything done → “close the epic” (never by itself, E5). */
export function EpicProgress({ task, data, onClose }: { task: Task; data: TasksData; onClose: () => void }) {
  const kids = descendantsOf(data.children, task.id).filter((t) => !isEpic(t));
  const done = kids.filter((t) => t.category === 'done');
  const total = kids.reduce((n, t) => n + data.points.counted(t), 0);
  const donePts = done.reduce((n, t) => n + data.points.counted(t), 0);
  const allClosed = kids.length > 0 && kids.every((t) => isClosed(t.category));
  const unestimated = kids.filter((t) => !isClosed(t.category) && data.points.shown(t) === undefined && !(data.children.get(t.id)?.length ?? 0)).length;
  return row(
    'Progress',
    <Icon.check size={12} />,
    <div data-testid="epic-progress">
      <div className="flex items-center gap-2">
        <span className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-100">
          <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${total ? (donePts / total) * 100 : 0}%` }} />
        </span>
        <span className="text-[12px] text-zinc-500 tabular-nums">
          {donePts} / {total} pts · {done.length}/{kids.length} items
        </span>
      </div>
      <div className="mt-0.5 text-[11.5px] text-zinc-400">
        An epic has no estimate or cycle of its own — it is the sum of its children and spans cycles.
        {unestimated ? ` ${unestimated} open item${unestimated === 1 ? ' is' : 's are'} not estimated.` : ''}
      </div>
      {allClosed && !isClosed(task.category) && (
        <button type="button" data-testid="close-epic" onClick={onClose} className="mt-1 rounded-md border border-copper-200 px-2 py-0.5 text-[12px] text-copper-600 hover:bg-copper-50">
          Everything is done — close the epic
        </button>
      )}
    </div>,
    'epic-progress',
  );
}

/* ------------------------------------------------------------------ pickers (T, N, C) */

export function TypePicker({ tasks, onPick }: { tasks: Task[]; onPick: (t: TaskType) => void }) {
  const current = tasks.length === 1 ? typeOf(tasks[0]!) : undefined;
  // an epic lives at the top of the tree (E2): not offered for a subtask
  const epicOk = tasks.every((t) => !t.parentId);
  const items: PickItem[] = TASK_TYPES.filter((t) => epicOk || t !== 'epic').map((t, i) => ({ key: t, label: TYPE_LABEL[t], icon: <TypeIcon type={t} size={13} />, checked: t === current, hint: String(i + 1) }));
  return (
    <>
      <PickList testId="type-picker" placeholder="Type…" items={items} onPick={(k) => onPick(k as TaskType)} />
      {!epicOk && <div className="px-2 pb-1 text-[11px] text-zinc-400">An epic lives at the top of the tree — a subtask can’t be one.</div>}
    </>
  );
}

export function EstimatePicker({ tasks, onPick }: { tasks: Task[]; onPick: (n: number | null) => void }) {
  if (tasks.some(isEpic)) return <div className="px-2 py-2 text-[12.5px] text-zinc-500">An epic has no estimate of its own — it is the sum of its children.</div>;
  const current = tasks.length === 1 ? tasks[0]!.estimate : undefined;
  const items: PickItem[] = [
    ...POINTS.map((p, i) => ({ key: String(p), label: `${p} point${p === 1 ? '' : 's'}`, icon: <span className="w-3 text-center text-[11px] font-semibold tabular-nums">{p}</span>, checked: p === current, hint: String(i + 1) })),
    { key: 'none', label: 'Not estimated', icon: <Icon.x size={11} />, checked: current === null, hint: '0' },
  ];
  return <PickList testId="estimate-picker" placeholder="Story points…" items={items} onPick={(k) => onPick(k === 'none' ? null : Number(k))} />;
}

/** Cycles of the tasks' rhythm (one rhythm at a time): running, upcoming, and the backlog. */
export function CyclePicker({ tasks, data, onPick }: { tasks: Task[]; data: TasksData; onPick: (cycle: Cycle | null) => void }) {
  if (tasks.some(isEpic)) return <div className="px-2 py-2 text-[12.5px] text-zinc-500">An epic spans cycles — put its stories into the cycle instead.</div>;
  const cadences = new Set(tasks.map((t) => (t.projectId ? data.projectById.get(t.projectId)?.cadenceId : undefined) ?? ''));
  if (cadences.size !== 1 || cadences.has('')) return <div className="px-2 py-2 text-[12.5px] text-zinc-500">{cadences.has('') ? 'Cycles are on in development projects only.' : 'These tasks work in different rhythms — pick one project at a time.'}</div>;
  const list = data.cyclesOfProject(tasks[0]!.projectId);
  const current = tasks.length === 1 ? tasks[0]!.cycleId : undefined;
  const running = data.cycleOf(tasks[0]!.projectId, 'current');
  const next = data.cycleOf(tasks[0]!.projectId, 'next');
  const items: PickItem[] = [
    ...list
      .filter((c) => !c.closedAt || c.id === current)
      .filter((c) => cycleState(c, data.today) !== 'past' || c.id === current)
      .map((c) => ({
        key: c.id,
        label: cycleName(c),
        sub: `${shortDay(c.startOn, data.today)} – ${shortDay(c.endOn, data.today)}`,
        hint: c.id === running?.id ? 'current' : c.id === next?.id ? 'next' : c.closedAt ? 'closed' : '',
        icon: <CycleGlyph size={12} className={c.id === running?.id ? 'text-copper-600' : 'text-zinc-400'} />,
        checked: c.id === current,
      })),
    { key: '~backlog', label: 'Backlog — no cycle', icon: <Icon.archive size={12} />, checked: current === null },
  ];
  return <PickList testId="cycle-picker" placeholder="Cycle…" items={items} onPick={(k) => onPick(k === '~backlog' ? null : (data.cycleById.get(k) ?? null))} />;
}
