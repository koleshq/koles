/**
 * The Cycle view of a development project (L5d-2; ADR 0015, grill V2/V3/B1–B4; prototype tasks/CycleView.tsx): the board
 * of one cycle — ← Cycle N → (the running one by default), its dates and workdays left, the goal (edited in place →
 * `tasks.cycle.update`), progress in points and the burnup; quick filters (people, only mine, type, epic, stuck, not
 * estimated); the shared board grid (`Board` with its swimlanes, WIP in red without a block, the capacity of people on
 * their lanes, days-in-column dots); the load of each person against their capacity; and the **Backlog** — open work of the
 * project outside every cycle: drag a card from it onto the board to plan it (the column's status + the cycle, one step),
 * or a card of the board onto it to take it out of the cycle.
 */
import { useState, type ReactNode } from 'react';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { burnup, cycleName, cycleState, epicOf, focusCycle, isEpic, STALE_DAYS, sumPoints, typeOf } from '../../domain/cycles.ts';
import { TASK_TYPES, type TaskType } from '../../shared.ts';
import { Board } from '../board/board.tsx';
import { CycleGlyph, PointsChip, TYPE_LABEL, TypeIcon } from '../dev.tsx';
import { type CardDrag, type DropZone } from '../layout-opts.ts';
import { useList } from '../list.tsx';
import { isClosed, type Cycle, type Project, type Task } from '../model.ts';
import type { LayoutViewProps } from '../project.tsx';
import { Avatar, cx, Icon } from '../ui.tsx';
import { Burnup, capacityIn, CapacityBar, cycleFocus, cycleWhen, stateLabel, useDaysInStatus } from './parts.tsx';

export function CycleView(props: LayoutViewProps) {
  const { data } = useList();
  const focus = cycleFocus.use();
  const { project } = props;
  if (!project || !data.isDev(project.id))
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-zinc-500" data-testid="cycle-empty">
        The Cycle view belongs to one development project.
      </div>
    );
  const list = data.cyclesOfProject(project.id);
  const cycle = list.find((c) => c.id === focus[project.id]) ?? focusCycle(list, data.today) ?? list.at(-1);
  if (!cycle)
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-[13px] text-zinc-500" data-testid="cycle-empty">
        No cycles yet — they appear as soon as the rhythm starts.
      </div>
    );
  return <CycleBoard key={cycle.id} {...props} project={project} cycle={cycle} list={list} />;
}

type Quick = { people: string[]; mine: boolean; types: TaskType[]; epic: string | null; stuck: boolean; noEst: boolean };
const chip = (key: string, on: boolean, toggle: () => void, label: ReactNode) => (
  <button type="button" key={key} data-quick={key} aria-pressed={on} onClick={toggle} className={cx('inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[12px] whitespace-nowrap', on ? 'border-copper-200 bg-copper-50 font-medium text-copper-700' : 'border-zinc-200 text-zinc-500 hover:text-zinc-900')}>
    {label}
  </button>
);
const NO_QUICK: Quick = { people: [], mine: false, types: [], epic: null, stuck: false, noEst: false };

function CycleBoard({ tasks, project, cycle, list, defaults, opts, setOpts }: LayoutViewProps & { project: Project; cycle: Cycle; list: Cycle[] }) {
  const ctx = useList();
  const { data, actions } = ctx;
  const [q, setQ] = useState<Quick>(NO_QUICK);
  const [backlogOpen, setBacklogOpen] = useState(true);
  const inCycle = tasks.filter((t) => t.cycleId === cycle.id && !isEpic(t));
  const age = useDaysInStatus(inCycle, data);
  // the header counts the whole cycle of the project, whatever the filters
  const everything = data.tasks.filter((t) => t.cycleId === cycle.id && t.projectId === project.id && !isEpic(t));
  const total = sumPoints(data.points, everything);
  const done = sumPoints(data.points, everything.filter((t) => t.category === 'done'));
  const doing = sumPoints(data.points, everything.filter((t) => t.category === 'doing'));
  const noEst = everything.filter((t) => !isClosed(t.category) && data.points.shown(t) === undefined && !(data.children.get(t.id)?.length ?? 0)).length;
  const points = burnup(cycle, data.tasks, data.today, { idx: data.points, projectId: project.id, dayOf: data.dayOf });
  const i = list.findIndex((c) => c.id === cycle.id);
  const prev = list[i - 1];
  const next = list[i + 1];
  const st = cycleState(cycle, data.today);
  const go = (c: Cycle | undefined) => c && cycleFocus.set((f) => ({ ...f, [project.id]: c.id }));
  const people = [...new Set(everything.map((t) => t.assigneeId).filter((x): x is string => !!x))].toSorted((a, b) => (a === data.me ? -1 : b === data.me ? 1 : data.personName(a).localeCompare(data.personName(b))));
  const types = TASK_TYPES.filter((ty) => ty !== 'epic' && inCycle.some((t) => typeOf(t) === ty));
  const epics = data.tasks.filter((t) => t.projectId === project.id && isEpic(t));
  const shown = inCycle.filter(
    (t) =>
      (!q.people.length || q.people.includes(t.assigneeId ?? '')) &&
      (!q.mine || t.assigneeId === data.me) &&
      (!q.types.length || q.types.includes(typeOf(t))) &&
      (q.epic === null || (epicOf(data.byId, t)?.id ?? '') === q.epic) &&
      (!q.stuck || (t.category === 'doing' && (age.get(t.id) ?? 0) >= STALE_DAYS)) &&
      (!q.noEst || (!isClosed(t.category) && data.points.shown(t) === undefined)),
  );
  const backlog = tasks.filter((t) => t.projectId === project.id && !t.cycleId && !isEpic(t) && (t.category === 'todo' || t.category === 'doing'));
  const shared = data.projects.filter((p) => p.id !== project.id && p.development && p.cadenceId === project.cadenceId);
  const flip = <K extends 'people' | 'types'>(k: K, v: Quick[K][number]) => setQ((x) => ({ ...x, [k]: (x[k] as string[]).includes(v) ? (x[k] as string[]).filter((y) => y !== v) : [...(x[k] as string[]), v] }));

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cycle-view" data-cycle={cycle.number} data-cycle-id={cycle.id}>
      <div className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-zinc-100 px-4 py-2.5" data-testid="cycle-header">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <button type="button" disabled={!prev} onClick={() => go(prev)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30" aria-label="Previous cycle" data-testid="cycle-prev">
              <Icon.chevron size={14} className="rotate-180" />
            </button>
            <CycleGlyph size={15} className={st === 'current' ? 'text-copper-600' : 'text-zinc-400'} />
            <span className="text-[14px] font-semibold" data-testid="cycle-name">
              {cycleName(cycle)}
            </span>
            {st !== 'current' && <span className="rounded bg-zinc-100 px-1.5 text-[10.5px] font-medium text-zinc-500 uppercase">{stateLabel(cycle, data.today)}</span>}
            <button type="button" disabled={!next} onClick={() => go(next)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30" aria-label="Next cycle" data-testid="cycle-next">
              <Icon.chevron size={14} />
            </button>
            <span className="ml-1 text-[12px] text-zinc-500" data-testid="cycle-when">
              {cycleWhen(cycle, data.today)}
            </span>
          </div>
          <label className="mt-0.5 flex items-center gap-1.5 text-[12px] text-zinc-500">
            <Icon.flag size={11} className="shrink-0" />
            <input
              key={`${cycle.id}:${cycle.goal ?? ''}`}
              defaultValue={cycle.goal ?? ''}
              placeholder="Add a goal for this cycle"
              aria-label="Goal of the cycle"
              data-testid="cycle-goal"
              disabled={!!cycle.closedAt}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') e.currentTarget.blur();
                if (e.key === 'Escape') {
                  e.currentTarget.value = cycle.goal ?? '';
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const v = e.currentTarget.value.trim();
                if (v !== (cycle.goal ?? '')) actions.updateCycle(cycle.id, { goal: v || null });
              }}
              className="min-w-[280px] flex-1 rounded bg-transparent px-0.5 text-zinc-900 outline-none placeholder:text-zinc-400 focus:bg-zinc-50"
            />
          </label>
        </div>
        <div className="min-w-[220px] flex-1" data-testid="cycle-progress" data-total={total} data-done={done}>
          <div className="flex h-2 overflow-hidden rounded-full bg-zinc-100">
            <span className="bg-emerald-500" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
            <span className="bg-copper-300" style={{ width: `${total ? (doing / total) * 100 : 0}%` }} />
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-zinc-500 tabular-nums">
            <span>
              <b className="text-zinc-900">{done}</b> done
            </span>
            <span>
              <b className="text-zinc-900">{doing}</b> in flight
            </span>
            <span>
              <b className="text-zinc-900">{total - done - doing}</b> not started
            </span>
            <span className="text-zinc-400" data-testid="cycle-total">
              of {total} pts
            </span>
            {noEst > 0 && (
              <button type="button" onClick={() => setQ((x) => ({ ...x, noEst: !x.noEst }))} className="text-amber-600 hover:underline">
                {noEst} not estimated
              </button>
            )}
          </div>
        </div>
        {st !== 'upcoming' && <Burnup cycle={cycle} points={points} labels today={data.today} />}
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setBacklogOpen(!backlogOpen)} aria-pressed={backlogOpen} data-testid="toggle-backlog" className={cx('inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[12px]', backlogOpen ? 'border-copper-200 bg-copper-50 text-copper-700' : 'border-zinc-200 text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900')}>
            <Icon.stack size={12} /> Backlog · {backlog.length}
          </button>
          <button type="button" onClick={() => ctx.openCycle(cycle.id)} data-testid="open-cycle-page" className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200 px-2.5 text-[12px] text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900">
            <Icon.link size={11} /> Cycle page
          </button>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-1.5" data-testid="quick-filters">
        {people.length > 1 && (
          <div className="mr-1 flex -space-x-1">
            {people.map((p) => (
              <button type="button" key={p} onClick={() => flip('people', p)} data-quick-person={p} aria-pressed={q.people.includes(p)} title={data.personName(p)} className={cx('rounded-full ring-2', q.people.includes(p) ? 'z-10 ring-copper-500' : 'ring-white hover:z-10')}>
                <Avatar id={p} name={data.personName(p)} size={22} />
              </button>
            ))}
          </div>
        )}
        {chip('mine', q.mine, () => setQ((x) => ({ ...x, mine: !x.mine })), <><Icon.user size={11} /> Only mine</>)}
        {types.map((ty) => chip(`type-${ty}`, q.types.includes(ty), () => flip('types', ty), <><TypeIcon type={ty} size={11} /> {TYPE_LABEL[ty]}</>))}
        {epics.length > 0 && (
          <select data-testid="quick-epic" aria-label="Only the work of an epic" value={q.epic ?? '*'} onChange={(e) => setQ((x) => ({ ...x, epic: e.target.value === '*' ? null : e.target.value }))} className={cx('h-6 rounded-full border px-2 text-[12px]', q.epic !== null ? 'border-copper-200 bg-copper-50 text-copper-700' : 'border-zinc-200 bg-white text-zinc-500')}>
            <option value="*">Any epic</option>
            {epics.map((e) => (
              <option key={e.id} value={e.id}>
                {e.title}
              </option>
            ))}
            <option value="">No epic</option>
          </select>
        )}
        {chip('stuck', q.stuck, () => setQ((x) => ({ ...x, stuck: !x.stuck })), <><Icon.clock size={11} /> Stuck {STALE_DAYS}d+</>)}
        {chip('noest', q.noEst, () => setQ((x) => ({ ...x, noEst: !x.noEst })), <>Not estimated</>)}
        {people.length > 0 && (
          <div className="ml-3 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="capacity">
            {people.map((p) => (
              <span key={p} className="inline-flex items-center gap-1 text-[11.5px] text-zinc-500" data-capacity-person={data.personName(p)}>
                <Avatar id={p} name={data.personName(p)} size={16} />
                {data.personName(p).split(' ')[0]}
                <CapacityBar c={capacityIn(cycle, p, data)} width={48} />
              </span>
            ))}
          </div>
        )}
        {shared.length > 0 && <span className="ml-auto text-[11px] text-zinc-400">Same cycles as {shared.map((p) => p.name).join(', ')}</span>}
      </div>
      <div className="flex min-h-0 flex-1">
        <Board tasks={shown} project={project} defaults={{ ...defaults, ...(!cycle.closedAt && { cycleId: cycle.id }) }} opts={opts} setOpts={setOpts} cycle={cycle} age={age} />
        {backlogOpen && <Backlog tasks={backlog} cycle={cycle} />}
      </div>
    </div>
  );
}

/** Open work of the project outside every cycle: drag onto the board to plan it; a card of the board dropped here leaves the cycle. */
function Backlog({ tasks, cycle }: { tasks: Task[]; cycle: Cycle }) {
  const { data, actions, dragging, draggingId } = useList();
  // part of the layout (the board shrinks and scrolls beside it); columns scrolled out of the board are no targets
  // (the screen's collision checks what is shown), prio 3 stays as a guard
  const zone: DropZone = {
    kind: 'drop',
    prio: 3,
    onDrop: (id) => {
      const t = data.byId.get(id);
      if (!t || !t.cycleId) return;
      actions.setCycle([id], null);
    },
  };
  const { setNodeRef, isOver } = useDroppable({ id: `cycle-backlog:${cycle.id}`, data: zone });
  const fromBoard = !!draggingId && !!data.byId.get(draggingId)?.cycleId;
  const pts = sumPoints(data.points, tasks);
  const ordered = tasks.toSorted((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  return (
    <aside ref={setNodeRef} className={cx('flex w-[240px] shrink-0 flex-col border-l border-zinc-200 transition-colors xl:w-[272px] xl:border-zinc-100', isOver && dragging && fromBoard ? 'bg-copper-50/70' : 'bg-zinc-50/60')} data-testid="cycle-backlog">
      <div className="flex h-9 shrink-0 items-center gap-1.5 px-3 text-[12.5px] font-medium">
        <Icon.stack size={13} className="text-zinc-400" /> Backlog
        <span className="text-zinc-400 tabular-nums">{tasks.length}</span>
        <span className="flex-1" />
        {pts > 0 && <span className="text-[10.5px] font-normal text-zinc-400 tabular-nums">{pts} pts</span>}
      </div>
      <div className="px-3 pb-1 text-[11px] leading-snug text-zinc-400">{dragging && fromBoard ? 'Drop here to take it out of the cycle' : `Drag onto the board to plan it into Cycle ${cycle.number}`}</div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pb-3">
        {ordered.map((t) => (
          <BacklogCard key={t.id} task={t} />
        ))}
        {!tasks.length && <div className="px-1 py-3 text-center text-[11.5px] text-zinc-400">Nothing outside the cycles</div>}
      </div>
    </aside>
  );
}

function BacklogCard({ task }: { task: Task }) {
  const ctx = useList();
  const { data } = ctx;
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: `backlog:${task.id}`, data: { kind: 'card', taskId: task.id } satisfies CardDrag });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      role="button"
      tabIndex={-1}
      data-testid="backlog-card"
      data-task-row={task.id}
      data-title={task.title}
      data-key={task.key}
      data-cursor={ctx.cursor === task.id || undefined}
      aria-selected={ctx.selected.has(task.id) || undefined}
      onClick={(e) => {
        if (e.shiftKey) return ctx.toggleSelect(task.id, true);
        if (e.metaKey || e.ctrlKey) return ctx.toggleSelect(task.id);
        ctx.setCursor(task.id);
      }}
      onDoubleClick={() => ctx.openTask(task)}
      className={cx('flex h-8 cursor-grab items-center gap-1.5 rounded-md border bg-white px-2 text-[12.5px] select-none hover:border-zinc-300', isDragging && 'opacity-40', ctx.selected.has(task.id) ? 'border-copper-300 bg-copper-50' : ctx.cursor === task.id ? 'border-copper-400 ring-1 ring-copper-400' : 'border-zinc-200')}
    >
      <TypeIcon type={typeOf(task)} size={13} />
      <span className="shrink-0 font-mono text-[10.5px] text-zinc-400">{task.key}</span>
      <span className="min-w-0 flex-1 truncate">{task.title}</span>
      <PointsChip task={task} data={data} />
      {data.people.length > 1 && task.assigneeId && <Avatar id={task.assigneeId} name={data.personName(task.assigneeId)} size={16} />}
    </div>
  );
}
