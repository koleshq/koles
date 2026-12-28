/**
 * A project (`p/KEY/<layout>`) or a saved view (`v/<id>`) as a list (prototype views/TasksView.tsx:74-333): header with
 * the project / view menu and the layout tabs, the filter bar (filters, Group, Sort, Save view, “Modified · Update
 * view” — the state is in the address, `domain/view-state.ts`), the quick add with the screen's defaults, and the list —
 * a subtask tree when nothing filters it, flat with parent crumbs otherwise — with “Show completed (N)”.
 *
 * Layouts: List here; Board (`board/board.tsx`) and Calendar (`calendar/calendar.tsx`) — L5b-3; Gantt
 * (`gantt/gantt.tsx`) — L5c; Cycle (`cycle/cycle-view.tsx`, development projects) — L5d-2, its board drawn with its own
 * options (`cycleBoard` of a saved view). `LAYOUT_VIEWS` is where a lane plugs its view in. A development project's List
 * grouped by cycle is its backlog planning (grill V5): drag between the cycle groups, “Plan next cycle” for the selection. How a board / calendar is drawn (`BoardOpts`) is kept per project on this device, and in a saved view
 * (`board`) — a change makes the view “Modified” like a changed filter (`layout-opts.ts`). A saved view opened in
 * another layout carries it in the address (`l=`).
 */
import { useState, type ComponentType, type ReactNode } from 'react';
import { useMe } from '@koles/client';
import { quickDefaults, type QuickDefaults } from '../domain/defaults.ts';
import { groupTasks, inScope, isOpen, matchesQuery, queryIsEmpty, sortTasks, type Group } from '../domain/query.ts';
import { readState, searchString, writeState, type ListState } from '../domain/view-state.ts';
import type { BoardOpts, GroupBy, Layout, SortBy, TaskQuery } from '../shared.ts';
import { BoardView } from './board/board.tsx';
import { CycleView } from './cycle/cycle-view.tsx';
import { cycleFocus, focusedCycle } from './cycle/parts.tsx';
import { CalendarView } from './calendar/calendar.tsx';
import { FilterBar } from './filters.tsx';
import { GanttView } from './gantt/gantt.tsx';
import type { GanttCycle } from './gantt/prefs.ts';
import { cycleState } from '../domain/cycles.ts';
import { useLayoutOpts } from './layout-opts.ts';
import { TaskSections, useList } from './list.tsx';
import { OPEN_COUNT_HINT, projectDialogRequest, type Project, type SavedView, type Task, type TasksData } from './model.ts';
import { ProjectMenu } from './project-dialog.tsx';
import { QuickAdd } from './quick-add.tsx';
import { ScreenHeader } from './screens.tsx';
import { cx, Floating, Icon, ProjectDot } from './ui.tsx';

/** What a layout view gets: the filtered tasks of the scope and how the person asked to see them. */
export interface LayoutViewProps {
  tasks: Task[];
  project: Project | undefined;
  query: TaskQuery;
  groupBy: GroupBy;
  sortBy: SortBy;
  /** what a new task gets here (the quick add of a column / a day adds its status / date to it) */
  defaults: QuickDefaults;
  /** how the view is drawn (density, colour, collapsed columns, calendar mode) and its setter */
  opts: BoardOpts;
  setOpts: (patch: Partial<BoardOpts>) => void;
  /** what the view shows, as one key: `project:<id>` or `view:<id>` (the Gantt's kept plan belongs to it) */
  scopeKey: string;
}

/**
 * The Gantt of a development project (or of a view whose tasks share one rhythm) with its cycles as bands on the axis
 * (ADR 0015, grill C7 — cycles and When / Deadline are independent; L5d feeds `GanttView cycles`).
 */
function GanttWithCycles(props: LayoutViewProps) {
  const { data, openCycle } = useList();
  const projectIds = props.project ? [props.project.id] : [...new Set(props.tasks.map((t) => t.projectId).filter((x): x is string => data.isDev(x)))];
  const cadences = new Set(projectIds.map((id) => data.projectById.get(id)?.cadenceId).filter(Boolean));
  const cycles: GanttCycle[] =
    cadences.size === 1
      ? data.cyclesOfProject(projectIds.find((id) => data.projectById.get(id)?.cadenceId)).map((c) => ({ id: c.id, number: c.number, name: c.name ? `Cycle ${c.number} · ${c.name}` : `Cycle ${c.number}`, start: c.startOn, end: c.endOn, goal: c.goal, current: cycleState(c, data.today) === 'current', onOpen: () => openCycle(c.id) }))
      : [];
  return <GanttView {...props} cycles={cycles} />;
}

/** Views of the other layouts, filled in by their lanes (L5b-3 board/calendar, L5c gantt, L5d cycle). */
export const LAYOUT_VIEWS: Partial<Record<Layout, ComponentType<LayoutViewProps>>> = { board: BoardView, calendar: CalendarView, gantt: GanttWithCycles, cycle: CycleView };
const LANE: Record<Exclude<Layout, 'list'>, string> = { board: 'L5b-3', calendar: 'L5b-3', gantt: 'L5c', cycle: 'L5d' };

export function layoutsOf(project: Project | undefined): Layout[] {
  return project?.development ? ['list', 'board', 'cycle', 'calendar', 'gantt'] : ['list', 'board', 'calendar', 'gantt'];
}

/** What a project shows without changes; a saved view — what it saved. */
export function baseState(project: Project | undefined, view: SavedView | undefined): ListState {
  if (view) return { query: view.query ?? {}, groupBy: view.groupBy, sortBy: view.sortBy, layout: view.layout };
  return { query: {}, groupBy: project ? 'status' : 'project', sortBy: 'manual' };
}

export function ListScreen({
  project,
  view,
  layout: routeLayout,
  search,
  navigate,
  onLayout,
}: {
  project: Project | undefined;
  view: SavedView | undefined;
  layout: Layout;
  /** the address's query: the list state over its base */
  search: Record<string, string>;
  /** go to a subpath of the module (replace: the list state is not a history step per keystroke) */
  navigate: (sub: string, opts?: { replace?: boolean }) => void;
  onLayout: (l: Layout) => void;
}) {
  const { data } = useList();
  const [showDone, setShowDone] = useState(false);
  const scope = view ? view.scope : (project?.id ?? 'all');
  const scopeProject = project ?? (view ? data.projectById.get(view.scope) : undefined);
  const base = baseState(project, view);
  const state = readState(search, base);
  const here = view ? `v/${view.id}` : `p/${project!.key}/${routeLayout}`;
  const setState = (next: ListState) => navigate(`${here}${searchString(writeState(next, base))}`, { replace: true });
  const { query, groupBy, sortBy } = state;
  // a saved view's layout: what it saved, or the tab picked here (in the address)
  const layout = view ? (state.layout ?? view.layout) : routeLayout;
  const boardLo = useLayoutOpts(view ? `view:${view.id}` : `project:${project?.id ?? 'all'}`, view?.board, !!view);
  // the Cycle board has its own options (lanes by person there, by epic on the Board …) — `cycleBoard` of a saved view
  const cycleLo = useLayoutOpts(view ? `view:${view.id}:cycle` : `project:${project?.id ?? 'all'}:cycle`, view?.cycleBoard, !!view);
  const lo = layout === 'cycle' ? cycleLo : boardLo;

  const inScopeTasks = data.tasks.filter((t) => inScope(t, scope, data.qctx));
  const filtered = inScopeTasks.filter((t) => matchesQuery(t, query, data.qctx));
  const open = filtered.filter(isOpen);
  const closedCount = filtered.length - open.length;
  // a project without a filter is a tree: top-level tasks, subtasks folded under them
  const tree = !!scopeProject && queryIsEmpty(query) && (groupBy === 'status' || groupBy === 'none');
  const listTasks = (showDone ? filtered : open).filter((t) => !tree || !t.parentId || !data.byId.has(t.parentId));
  const planning = groupBy === 'cycle' && !!scopeProject && data.isDev(scopeProject.id);
  const groups = withPlanTargets(groupTasks(sortTasks(listTasks, sortBy), groupBy, data.qctx), planning ? scopeProject : undefined, data);
  const layouts = layoutsOf(scopeProject);
  const LayoutView = layout !== 'list' ? LAYOUT_VIEWS[layout] : undefined;
  cycleFocus.use(); // the Cycle board's cycle (← →) is where its quick add puts a task
  const shownCycle = layout === 'cycle' && scopeProject?.development ? focusedCycle(scopeProject, data) : undefined;
  const defaults = {
    ...(view ? quickDefaults({ kind: 'view', scope: view.scope, query }, data) : project ? quickDefaults({ kind: 'project', projectId: project.id }, data) : {}),
    ...(shownCycle && !shownCycle.closedAt && { cycleId: shownCycle.id }),
  };
  const archived = !!scopeProject?.archived;

  const title = view?.name ?? project?.name ?? 'All tasks';
  let body: ReactNode;
  if (layout === 'list') {
    body = (
      <div className="min-h-0 flex-1 overflow-y-auto pb-24" data-testid="project-list">
        {planning && <PlanBar project={scopeProject} />}
        <TaskSections
          groups={groups}
          tree={tree}
          listId={view ? `view:${view.id}` : `project:${project?.id ?? 'all'}`}
          reorder={sortBy === 'manual'}
          groupBy={groupBy}
          showProject={!scopeProject && groupBy !== 'project'}
          visible={showDone ? undefined : isOpen}
          empty={
            queryIsEmpty(query) ? (
              <div className="mx-auto max-w-[420px] p-10 text-center">
                <div className="text-[14px] font-medium">No open tasks here</div>
                <p className="mt-1 text-[12.5px] text-zinc-500">Type one line above and press Enter — “Call Ilya thu at 3pm by fri @maria p1” fills the fields as you type. Paste several lines to add them all at once.</p>
              </div>
            ) : (
              <div className="p-10 text-center text-[13px] text-zinc-500">
                No tasks match.{' '}
                <button type="button" onClick={() => setState({ ...state, query: {} })} className="text-copper-600 hover:underline">
                  Clear the filter
                </button>
              </div>
            )
          }
        />
        {closedCount > 0 && (
          <button type="button" onClick={() => setShowDone(!showDone)} data-testid="toggle-completed" className="w-full px-4 py-2 text-left text-[12.5px] text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900">
            {showDone ? 'Hide completed' : `Show completed (${closedCount})`}
          </button>
        )}
      </div>
    );
  } else if (LayoutView) {
    body = <LayoutView key={layout} tasks={filtered} project={scopeProject} query={query} groupBy={groupBy} sortBy={sortBy} defaults={defaults} opts={lo.opts} setOpts={lo.set} scopeKey={view ? `view:${view.id}` : `project:${project?.id ?? ''}`} />;
  } else {
    body = (
      <div className="flex flex-1 items-center justify-center p-10 text-center" data-testid="layout-placeholder">
        <div>
          <div className="text-[14px] font-medium capitalize">{layout}</div>
          <p className="mt-1 text-[12.5px] text-zinc-500">
            The {layout} view is coming in this batch ({LANE[layout]}). The List shows the same tasks now.
          </p>
        </div>
      </div>
    );
  }

  const count = scopeProject && !view ? data.openCount(scopeProject.id) : open.length;
  return (
    <>
      <ScreenHeader
        icon={view ? <Icon.bookmark /> : <ProjectDot p={project} size={11} />}
        title={title}
        sub={
          <>
            {scopeProject?.isPrivate && !view && <Icon.lock size={11} className="mr-1 inline text-zinc-400" />}
            <span data-testid="open-count" title={view ? 'Open tasks in this view' : OPEN_COUNT_HINT}>
              · {count} open
            </span>
            {!view && !queryIsEmpty(query) && <span data-testid="shown-count"> · {open.length} match</span>}
            {view?.sharedProjectId && <span className="ml-1 text-zinc-400">· shared with {data.projectById.get(view.sharedProjectId)?.name ?? 'a project'}</span>}
          </>
        }
        right={
          <>
            {project && <ProjectMenu project={project} onSettings={() => projectDialogRequest.set((r) => ({ id: project.id, n: (r?.n ?? 0) + 1 }))} onDuplicated={(key) => navigate(`p/${key}/list`)} />}
            {view && <ViewMenu view={view} onDeleted={() => navigate(scopeProject ? `p/${scopeProject.key}/list` : 'today')} />}
            <div className="flex rounded-md border border-zinc-200 p-0.5" role="tablist" aria-label="Layout">
              {layouts.map((k) => (
                <button type="button" key={k} role="tab" aria-selected={layout === k} data-testid={`layout-${k}`} onClick={() => (view ? setState({ ...state, layout: k }) : onLayout(k))} className={cx('h-6 rounded px-2 text-[12px] capitalize', layout === k ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900')}>
                  {k}
                </button>
              ))}
            </div>
          </>
        }
      />
      {archived && project && <ArchivedBanner project={project} />}
      <FilterBar
        state={state}
        base={base}
        onChange={setState}
        scope={scope}
        scopeProject={scopeProject}
        view={view}
        layout={layout}
        onSaved={(id) => navigate(`v/${id}`)}
        drawn={{ opts: lo.opts, modified: lo.modified, reset: lo.reset, field: layout === 'cycle' ? 'cycleBoard' : 'board' }}
      />
      {!archived && <QuickAdd defaults={defaults} focus={scopeProject ? [scopeProject.id] : []} into={scopeProject?.name} />}
      {body}
    </>
  );
}

/**
 * Grouped by cycle in a development project (the backlog, grill V5): the running and the next cycle and the backlog stay as
 * groups even when empty — each is a place to drop work into.
 */
function withPlanTargets(groups: Group<Task>[], project: Project | undefined, data: TasksData): Group<Task>[] {
  if (!project) return groups;
  const out = [...groups];
  const cur = data.cycleOf(project.id, 'current');
  const next = data.cycleOf(project.id, 'next');
  if (cur && !out.some((g) => g.cycleId === cur.id)) out.push({ key: `0-${cur.id}`, label: `Current · ${cur.name || `Cycle ${cur.number}`}`, tasks: [], cycleId: cur.id });
  if (next && !out.some((g) => g.cycleId === next.id)) out.push({ key: `1-${next.id}`, label: `Next · ${next.name || `Cycle ${next.number}`}`, tasks: [], cycleId: next.id });
  if (!out.some((g) => g.key === '8-backlog')) out.push({ key: '8-backlog', label: 'Backlog', tasks: [], cycleId: null });
  return out.toSorted((a, b) => (a.key.toLowerCase() < b.key.toLowerCase() ? -1 : a.key.toLowerCase() > b.key.toLowerCase() ? 1 : 0));
}

/** Backlog planning: the selection → the next cycle, one batch (and drag between the groups). */
function PlanBar({ project }: { project: Project }) {
  const { data, actions, selected } = useList();
  const next = data.cycleOf(project.id, 'next');
  const ids = [...selected].filter((id) => data.byId.get(id)?.projectId === project.id);
  const movable = ids.filter((id) => data.byId.get(id)?.type !== 'epic' && data.byId.get(id)?.cycleId !== next?.id);
  return (
    <div className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/60 px-4 py-1.5 text-[12px] text-zinc-500" data-testid="plan-bar">
      <Icon.stack size={12} className="text-zinc-400" />
      <span>Planning — drag rows between the cycles, or select them (x, ⇧-click) and plan them into the next cycle.</span>
      <span className="flex-1" />
      <button
        type="button"
        data-testid="plan-next-cycle"
        disabled={!next || !movable.length}
        onClick={() => next && actions.setCycle(movable, { id: next.id, number: next.number })}
        className="inline-flex h-7 items-center gap-1 rounded-md border border-copper-200 bg-white px-2.5 font-medium text-copper-600 hover:bg-copper-50 disabled:border-zinc-200 disabled:text-zinc-400 disabled:hover:bg-white"
        title={next ? `Put the selected tasks into Cycle ${next.number}` : 'No next cycle yet'}
      >
        Plan next cycle{next ? ` · Cycle ${next.number}` : ''}
        {movable.length > 0 && <span className="tabular-nums">({movable.length})</span>}
      </button>
    </div>
  );
}

function ArchivedBanner({ project }: { project: Project }) {
  const { actions } = useList();
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-amber-100 bg-amber-50 px-4 py-1.5 text-[12.5px] text-amber-800" data-testid="archived-banner">
      <Icon.archive size={12} /> {project.name} is archived — out of the navigation, its tasks keep their keys.
      <span className="flex-1" />
      <button type="button" onClick={() => actions.archiveProject(project.id, false)} className="rounded-md border border-amber-200 bg-white px-2 py-0.5 hover:bg-amber-100" data-testid="unarchive">
        Restore
      </button>
    </div>
  );
}

const item = (label: string, icon: ReactNode, run: () => void, test: string, danger?: boolean) => (
  <button type="button" data-menu={test} onClick={run} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100', danger && 'text-red-600')}>
    <span className={danger ? '' : 'text-zinc-400'}>{icon}</span> {label}
  </button>
);

/** ⋯ of a saved view: rename, share with its project / stop sharing, delete (with Undo). */
function ViewMenu({ view, onDeleted }: { view: SavedView; onDeleted: () => void }) {
  const { data, actions } = useList();
  const me = useMe();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [name, setName] = useState<string | null>(null);
  const project = data.projectById.get(view.scope);
  const own = view.ownerId === data.me;
  const may = own || (!!view.sharedProjectId && me.role !== 'guest');
  if (!may) return null;
  const close = () => (setAnchor(null), setName(null));
  return (
    <>
      <button type="button" onClick={(e) => setAnchor(anchor ? null : e.currentTarget)} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="View menu" data-testid="view-menu">
        <Icon.more size={15} />
      </button>
      {anchor && (
        <Floating anchor={anchor} onClose={close} width={240} testId="view-menu-popover">
          {name === null ? (
            <>
              {item('Rename…', <Icon.bookmark size={12} />, () => setName(view.name), 'rename')}
              {own && project && me.role !== 'guest' && data.people.length > 1 && item(view.sharedProjectId ? `Stop sharing with ${project.name}` : `Share with ${project.name}`, <Icon.users size={12} />, () => (actions.updateView(view.id, { sharedProjectId: view.sharedProjectId ? null : project.id }, view.sharedProjectId ? `“${view.name}” is only yours now` : `Shared “${view.name}” with ${project.name}`), close()), 'share')}
              <div className="my-1 h-px bg-zinc-100" />
              {item('Delete view', <Icon.trash size={12} />, () => (actions.deleteView(view.id), close(), onDeleted()), 'delete', true)}
            </>
          ) : (
            <div className="space-y-2 p-1.5">
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                data-testid="view-rename"
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && name.trim()) {
                    actions.updateView(view.id, { name: name.trim() }, `Renamed the view to “${name.trim()}”`);
                    close();
                  }
                }}
                className="h-7 w-full rounded-md border border-zinc-200 px-2 text-[13px] outline-none focus:border-copper-300"
              />
            </div>
          )}
        </Floating>
      )}
    </>
  );
}
