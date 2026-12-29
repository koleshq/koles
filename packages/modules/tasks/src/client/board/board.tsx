/**
 * Board (L5b-3, plan §3; prototype tasks/Board.tsx) and its swimlanes (L5d-2). Columns are the statuses of the scope's
 * workflow (Cancelled — a narrow column at the end, opened on demand); a scope over several workflows (My tasks, a view
 * across projects) has the categories To do / In progress / Done. Done shows the last 14 days (“Show older”) — on a Cycle
 * board, the cycle's done work. A card is dragged (dnd-kit, the screen's DndContext): into another column = status + rank,
 * within its column = rank — one `tasks.task.update`, one batch, one Undo (⌘Z). “+” in a column → quick add with its status.
 *
 * Swimlanes (L5d-2, grill V3): up to three nested levels by assignee / project / epic / type / priority, chosen and ordered
 * in the board bar and kept with the board's options. A drop into a cell writes the column AND every field of the lane path
 * in the same step; a field the task can't take there is locked — the cell is hatched and says why while the card is over
 * it, the drop applies the rest and leaves that field (plan D16). Lanes fold, a folded lane keeps its counts per column. On
 * lanes by epic an epic is the lane's header with its progress, not a card (grill E6). WIP: “3 / 4” in a column's header,
 * red over the limit — never a block (the drop goes, the hint and the toast say so; ADR 0015 §6).
 *
 * Density (Cards / Compact / Lines), colour by field, collapsed columns, lanes — `BoardOpts` (`layout-opts.ts`: per project
 * on this device, or in the saved view). Keys: ←/→ between columns, ↑/↓ within one; the screen's keys (↵ open, Space done,
 * S / A / P / L / W / D … pickers, x / ⇧ / ⌘-click select → BulkBar) work on the cursor card.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useDndMonitor, useDraggable, useDroppable } from '@dnd-kit/core';
import { boardColumns, boardMove, columnOrder, dropPatch, inColumn, recentlyDone, wipBreach, wipOf, DONE_DAYS, type BoardColumn } from '../../domain/board.ts';
import { cycleName, isEpic, sumPoints, typeOf } from '../../domain/cycles.ts';
import { buildLanes, laneKey, laneOptions, lanePatch, type LaneCtx, type LaneField, type LaneNode, type LanePath } from '../../domain/lanes.ts';
import type { QuickDefaults } from '../../domain/defaults.ts';
import type { BoardOpts, CardColor, StatusDef } from '../../shared.ts';
import { say } from '../actions.ts';
import { useList } from '../list.tsx';
import type { CardDrag, DropZone } from '../layout-opts.ts';
import { isClosed, useScreen, workflowOf, type KeyLike, type Cycle, type Project, type Task, type TasksData } from '../model.ts';
import type { LayoutViewProps } from '../project.tsx';
import { QuickAddDialog } from '../quick-add.tsx';
import { Avatar, CatIcon, cx, DeadlineChip, hueColor, hueOf, Icon, LabelPill, PriorityBadge, ProjectDot, RepeatChip, StatusDefIcon, WhenChip } from '../ui.tsx';
import { DevChips, TYPE_COLOR } from '../dev.tsx';
import { AgingDots } from '../cycle/parts.tsx';
import { LANE_LABEL, LaneBar, laneName, LaneTitle } from './lanes.tsx';

type Density = NonNullable<BoardOpts['density']>;
const COL_W: Record<Density, number> = { cards: 272, compact: 248, lines: 244 };
const COLORS: Array<[CardColor, string]> = [
  ['none', 'None'],
  ['priority', 'Priority'],
  ['type', 'Type'],
  ['label', 'Label'],
  ['assignee', 'Assignee'],
  ['project', 'Project'],
];

/** The workflow a board shows: the project's; one shared by every task; or none (several → categories). */
function boardWorkflow(project: Project | undefined, tasks: Task[], data: TasksData) {
  if (project) return workflowOf(project);
  const ids = new Set(tasks.map((t) => t.projectId ?? ''));
  if (ids.size !== 1) return null;
  const only = [...ids][0]!;
  return only ? workflowOf(data.projectById.get(only)) : null;
}

export function BoardView({ tasks, project, defaults, opts, setOpts }: LayoutViewProps) {
  return <Board tasks={tasks} project={project} defaults={defaults} opts={opts} setOpts={setOpts} />;
}

export interface BoardProps {
  tasks: Task[];
  project: Project | undefined;
  defaults: QuickDefaults;
  opts: BoardOpts;
  setOpts: (patch: Partial<BoardOpts>) => void;
  /** a Cycle board (L5d-2): Done shows the cycle's done work, a card dropped here joins the cycle, lanes of people show capacity */
  cycle?: Cycle;
  /** days in the current status per task (Cycle board: the dots on its cards) */
  age?: ReadonlyMap<string, number>;
  /** more controls at the end of the board bar */
  barExtra?: ReactNode;
}

interface Grid {
  cols: BoardColumn[];
  template: CSSProperties;
  density: Density;
  color: CardColor;
  multi: boolean;
  width: number;
  wf: StatusDef[] | null;
  lanes: LaneField[];
  laneCtx: LaneCtx;
  cycle?: Cycle;
  age?: ReadonlyMap<string, number>;
  dev: boolean;
  collapsed: (c: BoardColumn) => boolean;
  toggle: (c: BoardColumn) => void;
  closedLanes: ReadonlySet<string>;
  toggleLane: (k: string) => void;
  /** every card of a column on the whole board (WIP counts them) */
  count: ReadonlyMap<string, number>;
  cards: ReadonlyMap<string, Task[]>;
  over: { id: string; after: boolean } | null;
  onAdd: (c: BoardColumn) => void;
  olderShown: boolean;
  onOlder: () => void;
  older: ReadonlyMap<string, number>;
}
const GridCtx = createContext<Grid | null>(null);
const useGrid = () => useContext(GridCtx)!;

export function Board({ tasks, project, defaults, opts, setOpts, cycle, age, barExtra }: BoardProps) {
  const ctx = useList();
  const { data } = ctx;
  const [olderShown, setOlderShown] = useState(false);
  const [quick, setQuick] = useState<BoardColumn | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const density: Density = opts.density ?? 'cards';
  const color: CardColor = opts.color ?? 'none';
  const collapsedSet = new Set(opts.collapsed ?? []);
  const wf = boardWorkflow(project, tasks, data);
  const multi = !wf;
  // tasks without a project have a fixed workflow shown by category (its statuses are not objects)
  const cols = useMemo(() => (wf && !wf[0]?.id.startsWith('loose-') ? boardColumns(wf) : boardColumns(null).filter((c) => !wf || wf.some((s) => s.category === c.category))), [wf]);
  const dev = project ? data.isDev(project.id) : tasks.some((t) => data.isDev(t.projectId));
  const options = laneOptions({ dev, multiProject: !project, solo: data.people.length <= 1 });
  const lanes = (opts.lanes ?? []).filter((l) => options.includes(l));
  const byEpic = lanes.includes('epic');
  // on lanes by epic, an epic is its lane's header — not a card (grill E6)
  const cards = byEpic ? tasks.filter((t) => !isEpic(t)) : tasks;
  const laneCtx: LaneCtx = useMemo(() => {
    const others = data.people.filter((p) => p.id !== data.me).toSorted((a, b) => a.name.localeCompare(b.name));
    return { byId: data.byId, isDev: data.isDev, people: [data.me, ...others.map((p) => p.id)], projects: data.projects.map((p) => p.id) };
  }, [data]);

  const byCol = useMemo(() => {
    const m = new Map<string, { cards: Task[]; older: number }>();
    for (const c of cols) {
      const all = cards.filter((t) => inColumn(c, t));
      const shown = c.category === 'done' && !olderShown && !cycle ? all.filter((t) => recentlyDone(t, data.today, data.dayOf)) : all;
      m.set(c.key, { cards: columnOrder(shown), older: all.length - shown.length });
    }
    return m;
  }, [cols, cards, olderShown, data.today, data.dayOf, cycle]);
  const shownCards = useMemo(() => cols.flatMap((c) => byCol.get(c.key)!.cards), [cols, byCol]);
  // lanes by epic first: every open epic has its lane, even without cards (a place to drop into)
  const seeds = lanes[0] === 'epic' ? tasks.filter((t) => isEpic(t) && !isClosed(t.category)).map((t) => t.id) : [];
  const tree = lanes.length ? buildLanes(laneCtx, shownCards, lanes, seeds) : [];

  // the insertion line under the pointer while a card is dragged
  useDndMonitor({
    onDragMove(e) {
      const d = e.over?.data.current as (DropZone & { card?: string }) | undefined;
      const r = e.over?.rect;
      const a = e.active.rect.current.translated;
      const next = d?.card && r && a ? { id: d.card, after: a.top + a.height / 2 > r.top + r.height / 2 } : null;
      setOver((p) => (p?.id === next?.id && p?.after === next?.after ? p : next));
    },
    onDragEnd: () => setOver(null),
    onDragCancel: () => setOver(null),
  });

  // ←/→ between columns, ↑/↓ within one (the screen's j / k walk every card in board order)
  const { selection, layoutKeys } = useScreen();
  useEffect(() => {
    const onKey = (e: KeyLike) => {
      if (e.shiftKey || e.altKey) return false;
      const dir = ({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' } as const)[e.key as 'ArrowLeft'];
      if (!dir) return false;
      // the cards of each open column in board order (with lanes: the cells of a column, lane after lane)
      const byKey = new Map<string, string[]>();
      for (const cell of root.current?.querySelectorAll<HTMLElement>('[data-cell-col]') ?? []) {
        const k = cell.dataset.cellCol!;
        byKey.set(k, [...(byKey.get(k) ?? []), ...[...cell.querySelectorAll<HTMLElement>('[data-task-row]')].map((el) => el.dataset.taskRow!)]);
      }
      const next = boardMove([...byKey.values()], selection.get().cursor, dir);
      if (next) {
        selection.set((s) => ({ ...s, cursor: next }));
        root.current?.querySelector(`[data-task-row="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      return true;
    };
    layoutKeys.set(() => onKey);
    return () => layoutKeys.set(null);
  }, [selection, layoutKeys]);

  const collapsed = (c: BoardColumn) => (c.category === 'cancelled' ? !opts.showCancelled : collapsedSet.has(c.key));
  const toggle = (c: BoardColumn) => (c.category === 'cancelled' ? setOpts({ showCancelled: !opts.showCancelled }) : setOpts({ collapsed: collapsedSet.has(c.key) ? [...collapsedSet].filter((x) => x !== c.key) : [...collapsedSet, c.key] }));
  const closedLanes = new Set(opts.closedLanes ?? []);
  const w = COL_W[density];
  const grid: Grid = {
    cols,
    template: { display: 'grid', gridTemplateColumns: cols.map((c) => (collapsed(c) ? '40px' : `${w}px`)).join(' '), columnGap: 8 },
    density,
    color,
    multi,
    width: w,
    wf,
    lanes,
    laneCtx,
    cycle,
    age,
    dev,
    collapsed,
    toggle,
    closedLanes,
    toggleLane: (k) => setOpts({ closedLanes: closedLanes.has(k) ? [...closedLanes].filter((x) => x !== k) : [...closedLanes, k] }),
    count: new Map(cols.map((c) => [c.key, byCol.get(c.key)!.cards.length])),
    cards: new Map(cols.map((c) => [c.key, byCol.get(c.key)!.cards])),
    over,
    onAdd: setQuick,
    olderShown,
    onOlder: () => setOlderShown(!olderShown),
    older: new Map(cols.map((c) => [c.key, byCol.get(c.key)!.older])),
  };

  return (
    <GridCtx.Provider value={grid}>
      <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="board" data-density={density} data-color={color} data-columns={multi ? 'categories' : 'statuses'} data-lanes={lanes.join('>')} data-cycle={cycle?.number}>
        <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-zinc-100 px-4 py-1.5 text-[12px] whitespace-nowrap" data-testid="board-bar">
          <LaneBar lanes={lanes} options={options} tree={tree} setOpts={setOpts} />
          <span className="min-w-0 flex-1 truncate text-zinc-400" title="←/→ ↑/↓ move the cursor">
            {lanes.length ? 'Drop into a cell: its column and its lanes' : 'Drag a card to another column to change its status'} · ←/→ ↑/↓ move the cursor
          </span>
          {barExtra}
          <div className="inline-flex shrink-0 rounded-md border border-zinc-200 p-0.5" role="radiogroup" aria-label="Card density" data-testid="density">
            {(
              [
                ['cards', 'Cards', 'Full cards'],
                ['compact', 'Compact', 'Two lines per card'],
                ['lines', 'Lines', 'One line per card — for boards with 100+ tasks'],
              ] as Array<[Density, string, string]>
            ).map(([v, l, tip]) => (
              <button type="button" key={v} role="radio" aria-checked={density === v} title={tip} data-density-opt={v} onClick={() => setOpts({ density: v })} className={cx('h-6 rounded px-2', density === v ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900')}>
                {l}
              </button>
            ))}
          </div>
          <label className="inline-flex shrink-0 items-center gap-1 text-zinc-500">
            Colour
            <select data-testid="card-color" value={color} onChange={(e) => setOpts({ color: e.target.value as CardColor })} className="h-7 rounded-md border border-zinc-200 bg-white px-1 text-[12px] text-zinc-900">
              {COLORS.filter(([k]) => (k !== 'project' || multi || !project) && (k !== 'assignee' || data.people.length > 1) && (k !== 'label' || data.labels.length > 0) && (k !== 'type' || dev)).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        {lanes.length === 0 ? (
          <div className="flex min-h-0 flex-1 gap-2 overflow-x-auto px-4 pt-2 pb-3" data-testid="board-scroll">
            {cols.map((c) => (
              <Column key={c.key} col={c} {...byCol.get(c.key)!} />
            ))}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto" data-testid="board-scroll">
            <div className="min-w-max px-4 pb-6">
              <div className="sticky top-0 z-20 bg-white pt-2 pb-1.5" style={grid.template} data-testid="board-heads">
                {cols.map((c) => (
                  <ColumnHead key={c.key} col={c} standalone />
                ))}
              </div>
              {tree.map((n) => (
                <Lane key={laneKey(n.path)} node={n} depth={0} />
              ))}
              {!tree.length && <Cells tasks={[]} path={[]} />}
            </div>
          </div>
        )}
        {quick && (
          <QuickAddDialog
            defaults={{ ...defaults, ...(project && { projectId: project.id }), ...(quick.statusId && { statusId: quick.statusId }) }}
            focus={project ? [project.id] : []}
            onClose={() => setQuick(null)}
          />
        )}
      </div>
    </GridCtx.Provider>
  );
}

/* ------------------------------------------------------------------ drop */

/**
 * Drop a card into a column (and a lane path): next to the card under the pointer, or at the end of the cell. ONE step:
 * status + the lane fields it can take + the cycle of a Cycle board + rank. Locked fields are left and named (D16); a WIP
 * limit going over is said, not refused.
 */
function useCellDrop(col: BoardColumn, path: LanePath, cards: Task[]) {
  const { data, actions } = useList();
  const g = useGrid();
  return (taskId: string, overId: string | null, after: boolean) => {
    const t = data.byId.get(taskId);
    if (!t) return;
    if (g.cycle?.closedAt) return say(`${cycleName(g.cycle)} is closed — plan work into a running or upcoming cycle.`);
    const lane = path.length ? lanePatch(g.laneCtx, t, path) : { patch: {}, locked: [] };
    const extra: Record<string, unknown> = { ...lane.patch };
    if (g.cycle && t.cycleId !== g.cycle.id && !isEpic(t)) extra.cycleId = g.cycle.id;
    const locked = lane.locked.map((l) => `${LANE_LABEL[l.field].toLowerCase()} not changed — ${l.reason}`).join('; ');
    const patch = dropPatch(t, col, cards, overId, after, extra);
    if (!patch) {
      if (locked) say(`${t.key}: ${locked}`);
      return;
    }
    const moved = 'statusId' in patch || 'category' in patch;
    const limit = col.statusId ? g.wf?.find((s) => s.id === col.statusId)?.wipLimit : null;
    const breach = moved ? wipBreach(g.count.get(col.key) ?? 0, limit, false) : null;
    const fields = path.filter((p) => Object.keys(LANE_PATCH_KEY).some((k) => k === p.field && LANE_PATCH_KEY[p.field] in patch)).map((p) => laneName(p.field, p.value, data));
    const into = g.cycle && 'cycleId' in patch ? `Cycle ${g.cycle.number}` : null;
    const parts = [moved && col.category !== 'done' ? col.label : null, ...fields].filter(Boolean);
    // a card planned into the cycle reads “Moved WEB-9 to Cycle 1 · In progress”; a plain move “WEB-9 → In progress”
    let label =
      moved && col.category === 'done'
        ? `Completed ${t.key}${into ? ` in ${into}` : ''}${parts.length ? ` → ${parts.join(' · ')}` : ''}`
        : into
          ? `Moved ${t.key} to ${into}${parts.length ? ` · ${parts.join(' · ')}` : ''}`
          : parts.length
            ? `${t.key} → ${parts.join(' · ')}`
            : `Moved ${t.key}`;
    if (breach) label += ` · ${col.label} is over its WIP limit (${breach} / ${limit})`;
    if (locked) label += ` · ${locked}`;
    actions.place(taskId, patch, label);
    if (locked || breach) say([locked && `${t.key}: ${locked}.`, breach && `${col.label} is over its WIP limit: ${breach} / ${limit} — the card is there, the limit is a signal, not a lock.`].filter(Boolean).join(' '));
  };
}
const LANE_PATCH_KEY: Record<LaneField, string> = { assignee: 'assigneeId', project: 'projectId', epic: 'parentId', type: 'type', priority: 'priority' };

/** While a card is dragged: which lane fields of this cell it cannot take (the cell is hatched and says why). */
function useLock(path: LanePath): string | null {
  const { data, draggingId } = useList();
  const g = useGrid();
  if (!draggingId || !path.length) return null;
  const t = data.byId.get(draggingId);
  if (!t) return null;
  const l = lanePatch(g.laneCtx, t, path).locked;
  return l.length ? l.map((x) => `${LANE_LABEL[x.field]} stays — ${x.reason}`).join('; ') : null;
}

/** While a card is dragged over a column that it would take over its WIP limit: the count after the drop. */
function useWipWarning(col: BoardColumn, isOver: boolean): string | null {
  const { data, draggingId } = useList();
  const g = useGrid();
  if (!isOver || !draggingId) return null;
  const t = data.byId.get(draggingId);
  if (!t || inColumn(col, t)) return null;
  const limit = col.statusId ? g.wf?.find((s) => s.id === col.statusId)?.wipLimit : null;
  const n = wipBreach(g.count.get(col.key) ?? 0, limit, false);
  return n ? `Over the WIP limit after this drop: ${n} / ${limit} — it still goes` : null;
}

/* ------------------------------------------------------------------ columns */

/** A column's header: status, count (with the WIP limit — “3 / 4”, red over it), points, “+”, collapse. */
function ColumnHead({ col, standalone }: { col: BoardColumn; standalone?: boolean }) {
  const g = useGrid();
  const def = g.wf?.find((s) => s.id === col.statusId);
  const icon = def && g.wf ? <StatusDefIcon def={def} wf={g.wf} size={14} /> : <CatIcon cat={col.category} size={14} />;
  const count = g.count.get(col.key) ?? 0;
  const wip = wipOf(count, def?.wipLimit);
  const canAdd = !!col.statusId || col.key === 'cat:todo';
  const older = g.older.get(col.key) ?? 0;
  const countEl = (
    <span className={cx('tabular-nums', wip?.over ? 'rounded bg-red-600 px-1 font-semibold text-white' : 'text-zinc-400')} data-testid="column-count" data-wip={wip?.limit} data-wip-over={wip?.over || undefined} title={wip ? `WIP limit ${wip.limit}${wip.over ? ` — ${count - wip.limit} over; nothing is blocked, it is a signal` : ''}` : undefined}>
      {wip ? `${count} / ${wip.limit}` : count}
    </span>
  );
  if (g.collapsed(col))
    return standalone ? (
      <button type="button" onClick={() => g.toggle(col)} title={`Show ${col.label}`} data-board-head={col.key} data-column-name={col.label} data-collapsed data-testid="column-expand" className={cx('flex h-9 items-center justify-center rounded-md border text-[11px] font-semibold tabular-nums', wip?.over ? 'border-red-200 bg-red-50 text-red-600' : 'border-zinc-200 bg-zinc-50 text-zinc-500 hover:text-zinc-900')}>
        {count}
      </button>
    ) : null;
  return (
    <header
      className={cx('group flex h-9 shrink-0 items-center gap-1.5 px-2.5 text-[12.5px] font-medium', standalone && 'rounded-md border', standalone && (wip?.over ? 'border-red-200 bg-red-50' : 'border-zinc-200 bg-zinc-50'), !standalone && wip?.over && 'rounded-t-md bg-red-50')}
      data-board-head={standalone ? col.key : undefined}
      data-column-name={standalone ? col.label : undefined}
      data-wip-over={wip?.over || undefined}
    >
      {icon}
      <span className="truncate">{col.label}</span>
      {countEl}
      <span className="flex-1" />
      {g.dev && <ColumnPoints col={col} />}
      {col.category === 'done' &&
        (g.cycle ? (
          <span className="text-[10.5px] font-normal text-zinc-400" title="Done in this cycle">
            cycle
          </span>
        ) : (
          <span className="text-[10.5px] font-normal text-zinc-400" title={`Done in the last ${DONE_DAYS} days${g.olderShown ? ' — and older' : ''}`}>
            {g.olderShown ? 'all' : `${DONE_DAYS} days`}
          </span>
        ))}
      {standalone && col.category === 'done' && !g.cycle && (older > 0 || g.olderShown) && (
        <button type="button" onClick={g.onOlder} className="rounded px-1 text-[10.5px] font-normal text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900" data-testid="done-older">
          {g.olderShown ? `Only ${DONE_DAYS} days` : `+${older} older`}
        </button>
      )}
      {canAdd && (
        <button type="button" onClick={() => g.onAdd(col)} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-900" aria-label={`Add a task to ${col.label}`} title={`Add a task to ${col.label}`} data-testid="column-add">
          <Icon.plus size={13} />
        </button>
      )}
      <button type="button" onClick={() => g.toggle(col)} title={`Collapse ${col.label}`} aria-label={`Collapse ${col.label}`} data-testid="column-collapse" className="rounded p-0.5 text-zinc-400 opacity-0 group-hover:opacity-100 hover:bg-zinc-200/70 hover:text-zinc-900 focus:opacity-100">
        <Icon.chevron size={12} className="rotate-180" />
      </button>
    </header>
  );
}

/** Story points on a column's cards (development). */
function ColumnPoints({ col }: { col: BoardColumn }) {
  const { data } = useList();
  const g = useGrid();
  const n = sumPoints(data.points, g.cards.get(col.key) ?? []);
  return n > 0 ? (
    <span className="text-[10.5px] font-normal text-zinc-400 tabular-nums" title="Story points on these cards" data-testid="column-points">
      {n} pts
    </span>
  ) : null;
}

/** A column without lanes: header + its cards, the whole height of the board. */
function Column({ col, cards }: { col: BoardColumn; cards: Task[]; older: number }) {
  const g = useGrid();
  const drop = useCellDrop(col, [], cards);
  const zone: DropZone = { kind: 'drop', prio: 1, onDrop: (id) => drop(id, null, false) };
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: `board-col:${col.key}`, data: zone });
  const { dragging } = useList();
  const wipWarn = useWipWarning(col, isOver);
  const def = g.wf?.find((s) => s.id === col.statusId);
  const icon = def && g.wf ? <StatusDefIcon def={def} wf={g.wf} size={14} /> : <CatIcon cat={col.category} size={14} />;
  const older = g.older.get(col.key) ?? 0;
  const wip = wipOf(cards.length, def?.wipLimit);
  if (g.collapsed(col))
    return (
      <div
        ref={dropRef}
        data-board-column={col.key}
        data-column-name={col.label}
        data-collapsed
        className={cx('flex w-10 shrink-0 flex-col items-center gap-2 rounded-md border py-2 text-[11.5px] text-zinc-500', isOver && dragging ? 'border-copper-300 bg-copper-50' : wip?.over ? 'border-red-200 bg-red-50' : 'border-zinc-200 bg-zinc-50')}
      >
        <button type="button" onClick={() => g.toggle(col)} title={`Show ${col.label}`} aria-label={`Show ${col.label}`} data-testid="column-expand" className="flex flex-col items-center gap-2 hover:text-zinc-900">
          {icon}
          <span className="font-semibold tabular-nums" data-testid="column-count">
            {cards.length}
          </span>
          <span className="font-medium [writing-mode:vertical-rl]">{col.label}</span>
        </button>
      </div>
    );
  return (
      <section ref={dropRef} data-board-column={col.key} data-column-name={col.label} data-cell-col={col.key} style={{ width: g.width }} className={cx('flex min-h-0 shrink-0 flex-col rounded-md transition-colors', isOver && dragging ? 'bg-copper-50/70 ring-1 ring-copper-200' : 'bg-zinc-50')}>
        <ColumnHead col={col} />
        {wipWarn && (
          <div className="mx-1.5 mb-1 rounded bg-red-50 px-1.5 py-0.5 text-[10.5px] text-red-600" data-testid="wip-warning">
            {wipWarn}
          </div>
        )}
        <div className={cx('flex min-h-[48px] flex-1 flex-col overflow-y-auto px-1.5 pb-2', g.density === 'lines' ? 'gap-1' : 'gap-1.5')} data-testid="column-cards">
          {cards.map((t) => (
            <Card key={t.id} task={t} col={col} path={[]} cards={cards} line={g.over?.id === t.id ? (g.over.after ? 'after' : 'before') : null} />
          ))}
          {!cards.length && <div className="px-1 py-3 text-center text-[11.5px] text-zinc-400">{dragging ? 'Drop here' : 'No tasks'}</div>}
          {col.category === 'done' && !g.cycle && (older > 0 || g.olderShown) && (
            <button type="button" onClick={g.onOlder} className="mt-1 rounded px-1 py-1 text-left text-[11.5px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="done-older">
              {g.olderShown ? `Only the last ${DONE_DAYS} days` : `Show older (${older})`}
            </button>
          )}
        </div>
      </section>
  );
}

/* ------------------------------------------------------------------ lanes */

function Lane({ node, depth }: { node: LaneNode<Task>; depth: number }) {
  const g = useGrid();
  const { data, openTask } = useList();
  const k = laneKey(node.path);
  const closed = g.closedLanes.has(k);
  const pts = sumPoints(data.points, node.tasks);
  const blocked = node.tasks.filter((t) => data.blockers.has(t.id)).length;
  const counts = g.cols.map((c) => node.tasks.filter((t) => inColumn(c, t)).length);
  const max = Math.max(1, ...counts);
  return (
    <div data-lane={k} data-lane-field={node.field} data-lane-value={node.value} data-lane-name={laneName(node.field, node.value, data)} data-depth={depth} className={cx(depth === 0 && 'mt-2')}>
      <div className={cx('flex h-[30px] items-center', depth === 0 ? 'rounded-md bg-zinc-100 text-[13px] font-semibold' : depth === 1 ? 'border-b border-zinc-100 text-[12.5px] font-medium' : 'text-[12px] font-medium text-zinc-600')}>
        <button type="button" onClick={() => g.toggleLane(k)} aria-expanded={!closed} data-lane-toggle={k} data-testid="lane-toggle" className="sticky left-4 flex min-w-0 items-center gap-1.5 pr-3 text-left hover:text-zinc-900" style={{ paddingLeft: 6 + depth * 18 }}>
          <Icon.chevron size={13} open={!closed} className="shrink-0 text-zinc-400" />
          <LaneTitle field={node.field} value={node.value} data={data} cycle={g.cycle} onOpen={openTask} />
          <span className="ml-1 shrink-0 text-[11px] font-normal text-zinc-400 tabular-nums" data-testid="lane-count">
            {node.tasks.length}
            {g.dev && pts > 0 && ` · ${pts} pts`}
          </span>
          {blocked > 0 && (
            <span className="ml-1 inline-flex shrink-0 items-center gap-0.5 text-[11px] font-normal text-red-600">
              <Icon.ban size={10} /> {blocked} blocked
            </span>
          )}
        </button>
      </div>
      {closed ? (
        // a folded lane still reads: its counts per column, aligned with the columns
        <div style={g.template} className="py-1" data-lane-summary={k}>
          {counts.map((n, i) => (
            <div key={g.cols[i]!.key} className="flex h-5 items-center justify-center rounded text-[10.5px] tabular-nums" style={{ background: n ? `color-mix(in srgb, var(--color-copper-500) ${Math.round(8 + (n / max) * 22)}%, transparent)` : undefined, color: n ? 'var(--color-zinc-900)' : 'var(--color-zinc-400)' }}>
              {n || '·'}
            </div>
          ))}
        </div>
      ) : node.children.length ? (
        node.children.map((c) => <Lane key={laneKey(c.path)} node={c} depth={depth + 1} />)
      ) : (
        <Cells tasks={node.tasks} path={node.path} />
      )}
    </div>
  );
}

function Cells({ tasks, path }: { tasks: Task[]; path: LanePath }) {
  const g = useGrid();
  return (
    <div style={g.template} className="py-1.5">
      {g.cols.map((c) => (
        <Cell key={c.key} col={c} path={path} cards={columnOrder(tasks.filter((t) => inColumn(c, t)))} />
      ))}
    </div>
  );
}

function Cell({ col, path, cards }: { col: BoardColumn; path: LanePath; cards: Task[] }) {
  const g = useGrid();
  const { dragging } = useList();
  const drop = useCellDrop(col, path, cards);
  const zone: DropZone = { kind: 'drop', prio: 1, onDrop: (id) => drop(id, null, false) };
  const { setNodeRef, isOver } = useDroppable({ id: `board-cell:${laneKey(path)}|${col.key}`, data: zone });
  const lock = useLock(path);
  const wipWarn = useWipWarning(col, isOver);
  if (g.collapsed(col))
    return (
      <div ref={setNodeRef} className="flex justify-center rounded-md bg-zinc-50 pt-1.5 text-[10.5px] text-zinc-400 tabular-nums" data-cell={`${laneKey(path)}|${col.key}`}>
        {cards.length || ''}
      </div>
    );
  return (
    <div
      ref={setNodeRef}
      data-cell={`${laneKey(path)}|${col.key}`}
      data-cell-col={col.key}
      data-column-name={col.label}
      data-locked={lock ?? undefined}
      title={lock ? `Dropping here leaves a field: ${lock}` : undefined}
      className={cx(
        'flex min-h-[46px] flex-col rounded-md p-1 transition-colors',
        g.density === 'lines' ? 'gap-1' : 'gap-1.5',
        isOver && dragging ? (lock ? 'ring-1 ring-amber-300' : 'bg-copper-50/70 ring-1 ring-copper-200') : 'bg-zinc-50',
        dragging && lock && '[background:repeating-linear-gradient(45deg,#fafafa_0_6px,#f0f0f2_6px_12px)]',
      )}
    >
      {cards.map((t) => (
        <Card key={t.id} task={t} col={col} path={path} cards={cards} line={g.over?.id === t.id ? (g.over.after ? 'after' : 'before') : null} />
      ))}
      {dragging && lock && (
        <div className="flex items-start justify-center gap-1 px-1 py-0.5 text-center text-[10.5px] leading-tight text-amber-700" data-testid="lane-locked">
          <Icon.lock size={10} className="mt-px shrink-0" /> {lock}
        </div>
      )}
      {wipWarn && (
        <div className="rounded bg-red-50 px-1.5 py-0.5 text-[10.5px] text-red-600" data-testid="wip-warning">
          {wipWarn}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ cards */

const PRIORITY_STRIPE = { urgent: '#dc2626', high: '#f97316', medium: '#a1a1aa', low: '#d4d4d8' } as const;

function stripe(t: Task, by: CardColor, data: TasksData): string | undefined {
  if (by === 'priority') return t.priority ? PRIORITY_STRIPE[t.priority] : undefined;
  if (by === 'type') return data.isDev(t.projectId) ? TYPE_COLOR[typeOf(t)] : undefined;
  if (by === 'label') {
    const l = t.labelIds.map((id) => data.labelById.get(id)).find(Boolean);
    return l ? hueColor(l.color) : undefined;
  }
  if (by === 'assignee') return t.assigneeId ? hueColor(hueOf(t.assigneeId), 48) : undefined;
  if (by === 'project') {
    const p = t.projectId ? data.projectById.get(t.projectId) : undefined;
    return p ? hueColor(p.color) : undefined;
  }
  return undefined;
}

function Card({ task, col, path, cards, line }: { task: Task; col: BoardColumn; path: LanePath; cards: Task[]; line: 'before' | 'after' | null }) {
  const ctx = useList();
  const { data } = ctx;
  const g = useGrid();
  const { density, color, multi } = g;
  const drop = useCellDrop(col, path, cards);
  const { setNodeRef: dragRef, listeners, attributes, isDragging } = useDraggable({ id: `card:${task.id}`, data: { kind: 'card', taskId: task.id } satisfies CardDrag });
  const zone: DropZone & { card: string } = {
    kind: 'drop',
    prio: 2,
    card: task.id,
    onDrop: (id, e) => {
      const r = e.over?.rect;
      const a = e.active.rect.current.translated;
      drop(id, task.id, !!(r && a && a.top + a.height / 2 > r.top + r.height / 2));
    },
  };
  const { setNodeRef: slotRef } = useDroppable({ id: `card-slot:${task.id}`, data: zone });
  const ref = useRef<HTMLDivElement | null>(null);
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const kids = data.children.get(task.id) ?? [];
  const kidsDone = kids.filter((k) => k.category === 'done').length;
  const blockers = data.blockers.get(task.id) ?? [];
  const files = data.files.get(task.id) ?? 0;
  const labels = task.labelIds.map((id) => data.labelById.get(id)).filter((l) => !!l);
  const closed = isClosed(task.category);
  const sel = ctx.selected.has(task.id);
  const isCursor = ctx.cursor === task.id;
  // the lane already says who / which epic: the card does not repeat it
  const solo = data.people.length <= 1 || g.lanes.includes('assignee');
  const showEpic = !g.lanes.includes('epic');
  const s = stripe(task, color, data);
  const days = g.age?.get(task.id);
  useEffect(() => {
    if (isCursor) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [isCursor]);

  const title = (
    <span className={cx('font-medium', closed && 'text-zinc-400 line-through decoration-1')} data-testid="card-title">
      {task.milestone && <span className="mr-1.5 inline-block size-2 rotate-45 rounded-[2px] bg-red-500 align-middle" title="Milestone" />}
      {task.title}
    </span>
  );
  const key = (
    <a
      href={`#${task.key}`}
      data-testid="card-key"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        ctx.openTask(task);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="shrink-0 font-mono text-[10.5px] whitespace-nowrap text-zinc-400 hover:text-copper-600 hover:underline"
      title={`Open ${task.key} (↵)`}
    >
      {task.key || '…'}
    </a>
  );
  const blocked = blockers.length > 0 && (
    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-50 px-1 text-[10.5px] text-red-600" title={`Blocked by ${blockers.map((b) => b.key).join(', ')}`} data-testid="blocked-by">
      <Icon.ban size={10} /> {density === 'cards' ? `Blocked by ${blockers.map((b) => b.key).join(', ')}` : blockers[0]!.key}
    </span>
  );
  const sub = kids.length > 0 && (
    <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums" title={`${kidsDone} of ${kids.length} subtasks done`} data-testid="subtask-count">
      <Icon.tree size={11} /> {kidsDone}/{kids.length}
    </span>
  );
  const clip = files > 0 && (
    <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums" title={`${files} attachment${files === 1 ? '' : 's'}`} data-testid="card-files">
      <Icon.paperclip size={11} /> {files}
    </span>
  );
  const avatar = !solo && <Avatar id={task.assigneeId} name={task.assigneeId ? data.personName(task.assigneeId) : ''} size={density === 'cards' ? 18 : 16} />;
  const projectTag = multi && !g.lanes.includes('project') && (
    <span className="inline-flex min-w-0 items-center gap-1 truncate" data-testid="card-project">
      <ProjectDot p={project} size={7} /> <span className="truncate">{project?.name ?? 'No project'}</span>
    </span>
  );
  const aging = <AgingDots days={days} />;

  let body: ReactNode;
  // development projects (L5d): type glyph, epic, cycle with ↻, points — compact
  const devLead = <DevChips task={task} data={data} part="lead" />;
  const devTail = <DevChips task={task} data={data} part="tail" showEpic={density === 'cards' && showEpic} onOpenEpic={ctx.openTask} />;
  if (density === 'lines')
    body = (
      <div className="flex h-7 items-center gap-1.5 pr-1.5 pl-2 text-[12.5px]">
        {devLead}
        {key}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {blocked}
        {aging}
        <DevChips task={task} data={data} part="tail" />
        <PriorityBadge p={task.priority} />
        {avatar}
      </div>
    );
  else if (density === 'compact')
    body = (
      <div className="px-2 py-1.5 pl-2.5 text-[12.5px]">
        <div className="flex items-center gap-1.5">
          {devLead}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {avatar}
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[10.5px] text-zinc-400">
          {key}
          <PriorityBadge p={task.priority} />
          {blocked}
          {projectTag}
          {devTail}
          {aging}
          <span className="flex-1" />
          <WhenChip task={task} today={data.today} />
          <DeadlineChip task={task} today={data.today} />
        </div>
      </div>
    );
  else
    body = (
      <div className="p-2 pl-2.5 text-[12.5px]">
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
          {devLead}
          {key}
          <PriorityBadge p={task.priority} />
          <RepeatChip task={task} />
          {projectTag}
          <span className="flex-1" />
          {aging}
          <Icon.grip size={12} className="opacity-0 group-hover:opacity-100" />
        </div>
        <div className="mt-1 line-clamp-2 leading-snug">{title}</div>
        {blocked && <div className="mt-1">{blocked}</div>}
        {labels.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {labels.map((l) => (
              <LabelPill key={l.id} label={l} />
            ))}
          </div>
        )}
        <div className="mt-2 flex min-h-[18px] items-center gap-2 text-[11.5px] text-zinc-500">
          <WhenChip task={task} today={data.today} />
          <DeadlineChip task={task} today={data.today} />
          {sub}
          {clip}
          <span className="flex-1" />
          {devTail}
          {avatar}
        </div>
      </div>
    );

  const style: CSSProperties = s ? { boxShadow: `inset 3px 0 0 ${s}` } : {};
  return (
    <div className="relative" data-board-card={task.id}>
      {line === 'before' && <div className="absolute -top-1 right-1 left-1 h-0.5 rounded bg-copper-500" data-insert="before" />}
      <div
        ref={(n) => {
          ref.current = n;
          dragRef(n);
          slotRef(n);
        }}
        {...listeners}
        {...attributes}
        role="button"
        tabIndex={-1}
        data-testid="board-card"
        data-task-row={task.id}
        data-key={task.key}
        data-title={task.title}
        data-category={task.category}
        data-stripe={s}
        data-cursor={isCursor || undefined}
        aria-selected={sel || undefined}
        onClick={(e) => {
          if (e.shiftKey) return ctx.toggleSelect(task.id, true);
          if (e.metaKey || e.ctrlKey) return ctx.toggleSelect(task.id);
          ctx.setCursor(task.id);
        }}
        onDoubleClick={() => ctx.openTask(task)}
        style={style}
        className={cx(
          'group relative cursor-grab overflow-hidden rounded-md border bg-white shadow-[0_1px_0_rgba(0,0,0,0.03)] outline-none select-none hover:border-zinc-300',
          isDragging && 'opacity-40',
          sel ? 'border-copper-300 bg-copper-50' : isCursor ? 'border-copper-400 ring-1 ring-copper-400' : blockers.length ? 'border-red-200' : 'border-zinc-200',
        )}
      >
        {body}
      </div>
      {line === 'after' && <div className="absolute right-1 -bottom-1 left-1 h-0.5 rounded bg-copper-500" data-insert="after" />}
    </div>
  );
}
