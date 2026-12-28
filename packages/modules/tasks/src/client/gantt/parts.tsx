/**
 * Rows of the Gantt (L5c; prototype tasks/Gantt.tsx barFor / baseFor / labelFor / datesText): a task row — its name
 * with its dates under it, and on the track its bar (When → Deadline), a milestone diamond or a summary bracket, the
 * kept plan under it and how far it slipped; a band per project; “Without dates” with the rows that plan a task by a
 * click (or a drag across days) on the timeline. Rows are memoised: while one bar is dragged only its row redraws.
 */
import { memo, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { spanCols, slipOf, workdays, type Axis, type DragWhat, type GanttRow, type Span } from '../../domain/gantt.ts';
import { fmtDay } from '../calendar/state.ts';
import { isClosed, workflowOf, type Project, type Task } from '../model.ts';
import { Avatar, cx, hueOf, Icon, StatusDefIcon } from '../ui.tsx';
import type { ColourBy } from './prefs.ts';

export type TaskRowData = Extract<GanttRow<Task>, { kind: 'task' }>;

/* ------------------------------------------------------------------ colours */

export interface Colour {
  key: string;
  name: string;
  h: number;
  s: number;
  l: number;
  /** Dark text on the bar: the fill is too light for white. */
  darkInk?: boolean;
}
export const hsl = (c: Colour, dl = 0) => `hsl(${c.h} ${c.s}% ${Math.min(c.l + dl, 80)}%)`;
const fillOf = (c: Colour): CSSProperties => ({ background: `linear-gradient(135deg, ${hsl(c, 10)}, ${hsl(c)})`, color: c.darkInk || c.l > 64 ? '#18181b' : '#fff' });

export function colourOf(t: Task, by: ColourBy, projects: ReadonlyMap<string, Project>, personName: (id: string) => string): Colour {
  if (by === 'project') {
    const p = t.projectId ? projects.get(t.projectId) : undefined;
    return p ? { key: `p:${p.id}`, name: p.name, h: p.color, s: 60, l: 55 } : { key: 'p:', name: 'No project', h: 240, s: 5, l: 62 };
  }
  if (by === 'assignee') {
    if (!t.assigneeId) return { key: 'a:', name: 'Unassigned', h: 240, s: 5, l: 62 };
    return { key: `a:${t.assigneeId}`, name: personName(t.assigneeId), h: hueOf(t.assigneeId), s: 55, l: 52 };
  }
  const wf = workflowOf(t.projectId ? projects.get(t.projectId) : undefined);
  const def = wf.find((s) => s.id === t.statusId) ?? wf.find((s) => s.category === t.category);
  const name = def?.name ?? t.category;
  const second = t.category === 'doing' && !!def && wf.filter((s) => s.category === 'doing').indexOf(def) > 0;
  // one legend entry per kind of status: “Todo” in a team workflow and “To do” in a simple one are the same colour
  const base = { key: `s:${['todo', 'doing', 'done', 'cancelled'].indexOf(t.category)}:${second ? 2 : 1}`, name };
  if (t.category === 'done') return { ...base, h: 153, s: 54, l: 40 };
  if (t.category === 'cancelled') return { ...base, h: 240, s: 5, l: 70 };
  if (t.category === 'doing') return second ? { ...base, h: 45, s: 80, l: 50, darkInk: true } : { ...base, h: 24, s: 66, l: 42 };
  return { ...base, h: 240, s: 5, l: 52 };
}

export const fmtSpan = (s: Span) => (s.from === s.to ? fmtDay(s.from) : `${fmtDay(s.from)} – ${fmtDay(s.to)}`);

/* ------------------------------------------------------------------ the row of a task */

/** Stable callbacks of the view (they read its latest state through a ref). */
export interface RowApi {
  barDown: (e: ReactPointerEvent<HTMLElement>, id: string, what: DragWhat) => void;
  barMove: (e: ReactPointerEvent<HTMLElement>) => void;
  barUp: (e: ReactPointerEvent<HTMLElement>) => void;
  barCancel: () => void;
  click: (e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, id: string) => void;
  open: (id: string) => void;
  fold: (id: string) => void;
  planDown: (e: ReactPointerEvent<HTMLElement>, id: string) => void;
  planMove: (e: ReactPointerEvent<HTMLElement>, id: string) => void;
  planUp: (e: ReactPointerEvent<HTMLElement>, id: string) => void;
  planLeave: (id: string) => void;
}

interface RowProps {
  row: TaskRowData;
  api: RowApi;
  axis: Axis;
  px: number;
  today: string;
  colourBy: ColourBy;
  projects: ReadonlyMap<string, Project>;
  personName: (id: string) => string;
  solo: boolean;
  showDates: boolean;
  crit: boolean;
  cursor: boolean;
  selected: boolean;
  folded: boolean;
  /** where the bar is while it is dragged (null = where it is) */
  preview: Span | null;
  /** the drag moved past its threshold: show the dates tip */
  moving: boolean;
  /** the kept plan of this task, when drawn */
  was: readonly [string | null, string | null] | undefined;
}

/**
 * Rows are rebuilt on every change of the data, but a row draws again only when what it shows changed: its task (the
 * store keeps one object per unchanged entity), its span and place in the tree, its project and assignee's name, and
 * the view's state for it — so a drop redraws the moved rows, not three hundred.
 */
function sameRow(a: RowProps, b: RowProps): boolean {
  const ta = a.row.task;
  const tb = b.row.task;
  if (ta !== tb || a.row.depth !== b.row.depth || a.row.summary !== b.row.summary || a.row.hasKids !== b.row.hasKids) return false;
  if (a.row.span.from !== b.row.span.from || a.row.span.to !== b.row.span.to) return false;
  if (a.api !== b.api || a.axis !== b.axis || a.px !== b.px || a.today !== b.today || a.colourBy !== b.colourBy || a.solo !== b.solo || a.showDates !== b.showDates) return false;
  if (a.crit !== b.crit || a.cursor !== b.cursor || a.selected !== b.selected || a.folded !== b.folded || a.moving !== b.moving || a.was !== b.was) return false;
  if (a.preview?.from !== b.preview?.from || a.preview?.to !== b.preview?.to) return false;
  const pid = tb.projectId;
  if (pid && a.projects.get(pid) !== b.projects.get(pid)) return false;
  return !tb.assigneeId || a.personName(tb.assigneeId) === b.personName(tb.assigneeId);
}

export const TaskRowG = memo(function TaskRowG({ row, api, axis, px, today, colourBy, projects, personName, solo, showDates, crit, cursor, selected, folded, preview, moving, was }: RowProps) {
  const t = row.task;
  const closed = isClosed(t.category);
  const xAt = (i: number) => Math.round(i * px);
  const p = preview ?? row.span;
  const [i0, i1] = spanCols(axis, p);
  const cols = i1 - i0 + 1;
  const tip = moving ? (
    <span className="g-tip" data-testid="gantt-tip">
      {fmtSpan(p)}
      {!t.milestone && ` · ${cols}d`}
    </span>
  ) : null;
  const slip = was && !row.summary ? slipOf(t, was) : 0;

  let bar: ReactNode;
  if (row.summary) {
    bar = (
      <div
        className="g-summary"
        data-bar-id={t.id}
        data-testid="gantt-summary"
        style={{ left: xAt(i0) + 1, width: Math.max(6, xAt(i1 + 1) - xAt(i0) - 3) }}
        title={`${t.title} · ${fmtSpan(p)} (from subtasks)`}
        onClick={(e) => api.click(e, t.id)}
        onDoubleClick={() => api.open(t.id)}
      />
    );
  } else if (t.milestone) {
    bar = (
      <div
        className={cx('g-diamond', closed && 'done', crit && 'critical', cursor && 'cursor', preview && 'dragging')}
        data-bar-id={t.id}
        data-testid="gantt-milestone"
        data-title={t.title}
        data-from={p.from}
        data-critical={crit || undefined}
        style={{ left: xAt(i0) + px / 2 - 8 }}
        title={`${t.title} · ${fmtDay(p.from)}`}
        onPointerDown={(e) => api.barDown(e, t.id, 'move')}
        onPointerMove={api.barMove}
        onPointerUp={api.barUp}
        onPointerCancel={api.barCancel}
        onDoubleClick={() => api.open(t.id)}
      >
        {tip}
      </div>
    );
  } else {
    const c = colourOf(t, colourBy, projects, personName);
    const w = Math.max(6, xAt(i1 + 1) - xAt(i0) - 3);
    const late = !closed && !!t.dueOn && t.dueOn < today;
    bar = (
      <div
        className={cx('g-bar', closed && 'done', late && 'late', crit && 'critical', cursor && 'cursor', preview && 'dragging')}
        data-bar-id={t.id}
        data-testid="gantt-bar"
        data-title={t.title}
        data-from={p.from}
        data-to={p.to}
        data-critical={crit || undefined}
        style={{ left: xAt(i0) + 1, width: w, ...fillOf(c) }}
        title={`${t.key} ${t.title} · ${fmtSpan(p)}${late ? ' · overdue' : ''}`}
        onPointerDown={(e) => api.barDown(e, t.id, 'move')}
        onPointerMove={api.barMove}
        onPointerUp={api.barUp}
        onPointerCancel={api.barCancel}
        onDoubleClick={() => api.open(t.id)}
      >
        <span className="g-grip from" data-testid="gantt-grip-from" onPointerDown={(e) => api.barDown(e, t.id, 'from')} />
        <span className="g-bar-text">{w >= 30 ? `${cols}d` : ''}</span>
        {!solo && t.assigneeId && colourBy !== 'assignee' && w >= 64 && (
          <span className="g-bar-avatar">
            <Avatar id={t.assigneeId} name={personName(t.assigneeId)} size={16} />
          </span>
        )}
        <span className="g-grip to" data-testid="gantt-grip-to" onPointerDown={(e) => api.barDown(e, t.id, 'to')} />
        {tip}
      </div>
    );
  }

  // the kept plan under the bar, and the slip at its end
  let base: ReactNode = null;
  if (was && !t.milestone && !row.summary) {
    const b = { from: (was[0] ?? was[1])!, to: (was[1] ?? was[0])! };
    if (b.from > b.to) [b.from, b.to] = [b.to, b.from];
    if (b.to >= axis.days[0]! && b.from <= axis.days.at(-1)!) {
      const [b0, b1] = spanCols(axis, b);
      base = (
        <div
          className={cx('g-base', slip > 0 && 'slipped')}
          data-testid="gantt-base"
          data-base-id={t.id}
          style={{ left: xAt(b0) + 1, width: Math.max(4, xAt(b1 + 1) - xAt(b0) - 3) }}
          title={`Planned ${fmtSpan(b)}${slip > 0 ? ` · ${slip} day${slip === 1 ? '' : 's'} later now` : slip < 0 ? ` · ${-slip} day${slip === -1 ? '' : 's'} earlier now` : ''}`}
        />
      );
    }
  }
  const slipTag = slip ? (
    <span className={cx('g-slip-tag', slip < 0 && 'early')} data-testid="gantt-slip" data-slip-id={t.id} style={{ left: t.milestone ? xAt(i0) + px / 2 + 13 : xAt(i1 + 1) + 4 }}>
      {slip > 0 ? `+${slip}d` : `−${-slip}d`}
    </span>
  ) : null;

  const span = row.span;
  const days = workdays(span, axis.weekends);
  return (
    <div className={cx('g-row g-task', crit && 'crit', row.summary && 'summary', cursor && 'cursor', selected && 'selected')} data-gantt-row={t.id} data-testid="gantt-row" data-title={t.title}>
      <Label task={t} project={t.projectId ? projects.get(t.projectId) : undefined} depth={row.depth} api={api} hasKids={row.hasKids} folded={folded} cls={cx(closed && 'done', row.summary && 'summary')}>
        {showDates && (
          <>
            {fmtSpan(span)}
            {row.summary ? ' · from subtasks' : !t.milestone && days > 1 ? ` · ${days} ${axis.weekends ? 'days' : 'workdays'}` : ''}
            {!row.summary && !t.milestone && t.dueOn && !t.startOn && <Icon.flag size={9} className="ml-1 inline text-red-500" />}
            {slip !== 0 && <span className={cx('g-slip', slip < 0 && 'early')}>{slip > 0 ? `+${slip}d` : `−${-slip}d`}</span>}
          </>
        )}
      </Label>
      <div className="g-track">
        {base}
        {bar}
        {slipTag}
      </div>
    </div>
  );
}, sameRow);

function Label({ task, project, depth, api, hasKids, folded, cls, children }: { task: Task; project: Project | undefined; depth: number; api: RowApi; hasKids?: boolean; folded?: boolean; cls?: string; children: ReactNode }) {
  return (
    <div
      className={cx('g-label', cls)}
      style={{ paddingLeft: 8 + depth * 16 }}
      data-task-row={task.id}
      data-gantt-label={task.id}
      onClick={(e) => api.click(e, task.id)}
      onDoubleClick={() => api.open(task.id)}
    >
      <span className="g-title-line">
        {hasKids ? (
          <button
            type="button"
            className="g-fold"
            aria-label={folded ? 'Show subtasks' : 'Hide subtasks'}
            data-testid="gantt-fold"
            onClick={(e) => (e.stopPropagation(), api.fold(task.id))}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Icon.chevron size={11} open={!folded} />
          </button>
        ) : (
          <span className="g-fold-pad" />
        )}
        <StatusIcon task={task} project={project} />
        {task.milestone && <span className="g-ms" aria-label="Milestone" />}
        {task.key && <span className="g-key">{task.key}</span>}
        <span className="g-title">{task.title}</span>
      </span>
      <span className="g-dates">{children}</span>
    </div>
  );
}

function StatusIcon({ task, project }: { task: Task; project: Project | undefined }) {
  const wf = workflowOf(project);
  const def = wf.find((s) => s.id === task.statusId) ?? { id: task.statusId, category: task.category };
  return <StatusDefIcon def={def} wf={wf} size={13} />;
}

/* ------------------------------------------------------------------ a row of “Without dates” */

export const UndatedRowG = memo(function UndatedRowG({ task, project, api, px, ghost, label, cursor, selected }: { task: Task; project: Project | undefined; api: RowApi; px: number; ghost: [number, number] | null; label: string; cursor: boolean; selected: boolean }) {
  const xAt = (i: number) => Math.round(i * px);
  return (
    <div className={cx('g-row g-task g-undated', cursor && 'cursor', selected && 'selected')} data-gantt-row={task.id} data-testid="gantt-undated" data-title={task.title}>
      <Label task={task} project={project} depth={0} api={api} cls={isClosed(task.category) ? 'done' : undefined}>
        No dates yet
      </Label>
      <div
        className="g-track g-plan"
        data-testid="gantt-plan-track"
        onPointerDown={(e) => api.planDown(e, task.id)}
        onPointerMove={(e) => api.planMove(e, task.id)}
        onPointerUp={(e) => api.planUp(e, task.id)}
        onPointerLeave={() => api.planLeave(task.id)}
      >
        {ghost && (
          <div className="g-ghost" data-testid="gantt-ghost" style={{ left: xAt(ghost[0]) + 1, width: Math.max(6, xAt(ghost[1] + 1) - xAt(ghost[0]) - 3) }}>
            <span className="g-tip">{label}</span>
          </div>
        )}
      </div>
    </div>
  );
});
