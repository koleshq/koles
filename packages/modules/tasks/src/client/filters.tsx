/**
 * The filter bar of a project or a saved view (grill V5–V6, prototype tasks/FilterBar.tsx): text, status category,
 * assignee (Me / Unassigned / people), priority, label, project, When / Deadline, Blocked; in development projects also type,
 * cycle (current / next / backlog / a cycle) and points, and Group by cycle / type (L5d); Group and Sort. The state is
 * the address (`domain/view-state.ts`), so Back, a link and a reload keep it.
 *
 * Save view → `tasks.view.create` (scope, layout, query, groupBy, sortBy; “Share with <project>” → `sharedProjectId`,
 * needs `view.share` — not a guest). An open view whose state differs from what it saved shows “Modified · Update view”
 * (`tasks.view.update`) and “Save as new”. A board / calendar adds how it is drawn (`drawn` — density, colour, collapsed
 * columns, calendar mode) and the view's layout: a change of either is “Modified” too, and Update / Save writes it.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useMe, usePane, usePaneFocused } from '@koles/client';
import { CATEGORY_LABEL, PRIORITY_LABEL, queryIsEmpty } from '../domain/query.ts';
import { sameState, type ListState } from '../domain/view-state.ts';
import { CATEGORIES, PRIORITIES, TASK_TYPES, type BoardOpts, type DateFilter, type GroupBy, type Layout, type SortBy, type StatusCategory, type TaskQuery, type TaskType } from '../shared.ts';
import { cycleName } from '../domain/cycles.ts';
import { CycleGlyph, TYPE_LABEL, TypeIcon } from './dev.tsx';
import { useList } from './list.tsx';
import { saveViewRequest, type Project, type SavedView } from './model.ts';
import { Avatar, CatIcon, cx, Floating, hueColor, Icon, PickList, PriorityIcon, ProjectDot, type PickItem } from './ui.tsx';

const DATE_OPTS: Array<[DateFilter, string]> = [
  ['overdue', 'Overdue'],
  ['today', 'Today or earlier'],
  ['week', 'Next 7 days'],
  ['set', 'Has a date'],
  ['none', 'No date'],
];
export const GROUP_LABEL: Record<GroupBy, string> = { none: 'None', status: 'Status', assignee: 'Assignee', priority: 'Priority', project: 'Project', label: 'Label', when: 'When', deadline: 'Deadline', cycle: 'Cycle', type: 'Type' };
export const SORT_LABEL: Record<SortBy, string> = { manual: 'Manual', priority: 'Priority', deadline: 'Deadline', when: 'When', created: 'Newest', title: 'Title' };
const GROUPS: GroupBy[] = ['none', 'status', 'assignee', 'priority', 'project', 'label', 'when', 'deadline', 'cycle', 'type'];
const CYCLE_TOKENS: Record<string, string> = { current: 'Current cycle', next: 'Next cycle', none: 'Backlog' };
const SORTS: SortBy[] = ['manual', 'priority', 'deadline', 'when', 'created', 'title'];

const noop = () => undefined;
const summary = (arr: string[] | undefined, name: (x: string) => string) => (arr?.length ? (arr.length === 1 ? name(arr[0]!) : `${arr.length}`) : undefined);
const dateLabel = (f?: DateFilter) => DATE_OPTS.find(([k]) => k === f)?.[1];
const toggle = <T extends string>(arr: T[] | undefined, v: T) => (arr?.includes(v) ? arr.filter((x) => x !== v) : [...(arr ?? []), v]);

export function FilterBar({
  state,
  base,
  onChange,
  scope,
  scopeProject,
  view,
  layout,
  onSaved,
  drawn,
}: {
  state: ListState;
  /** what the project / the saved view shows without changes */
  base: ListState;
  onChange: (next: ListState) => void;
  /** the scope a new view gets: the project id, or the open view's scope */
  scope: string;
  scopeProject: Project | undefined;
  view: SavedView | undefined;
  layout: Layout;
  /** a view was created: open it */
  onSaved: (id: string) => void;
  /** how a board / calendar is drawn here, whether it differs from the saved view, and how to drop the difference */
  drawn?: { opts: BoardOpts; modified: boolean; reset: () => void; /** the Cycle board keeps its own options (`cycleBoard`) */ field?: 'board' | 'cycleBoard' };
}) {
  const { data, actions } = useList();
  const me = useMe();
  const [open, setOpen] = useState<{ key: string; el: HTMLElement } | null>(null);
  const [saving, setSaving] = useState<HTMLElement | null>(null);
  const [text, setText] = useState(state.query.text ?? '');
  const q = state.query;
  const solo = data.people.length <= 1;
  const setQ = (p: Partial<TaskQuery>) => onChange({ ...state, query: { ...q, ...p } });
  const modified = !!view && (!sameState(state, base) || !!drawn?.modified);
  const board = drawn && Object.keys(drawn.opts).length ? drawn.opts : null;
  const canUpdate = !!view && (view.ownerId === data.me || (!!view.sharedProjectId && me.role !== 'guest'));
  // development filters and groups: in a development project, or a view over several projects when one of them is
  const dev = scopeProject ? scopeProject.development : data.projects.some((p) => p.development);
  const cycleLabel = (x: string) => CYCLE_TOKENS[x] ?? cycleName(data.cycleById.get(x));

  // the text field is typed into; the address follows after a short pause (and Back / Forward refill the field)
  // eslint-disable-next-line react/set-state-in-effect -- the address changed under the field
  useEffect(() => setText(q.text ?? ''), [q.text]);
  useEffect(() => {
    if (text === (q.text ?? '')) return undefined;
    const t = setTimeout(() => setQ({ text: text || undefined }), 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react/exhaustive-deps -- only the typed text
  }, [text]);
  // the palette's “Save view”
  // (the focused pane's bar only, when the list is open in two panes — ADR 0018 §7)
  const req = saveViewRequest.use();
  const pane = usePane();
  const focused = usePaneFocused();
  useEffect(() => {
    if (!req || !focused) return;
    const mine = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].find((el) => !pane || pane.contains(el)) ?? null;
    // eslint-disable-next-line react/set-state-in-effect -- an outside request (the palette) opens the popover
    setSaving(mine('[data-testid=save-view]') ?? mine('[data-testid=view-save-new]'));
    // eslint-disable-next-line react/exhaustive-deps -- only a new request
  }, [req]);

  const chip = (key: string, label: string, active: boolean, value?: string) => (
    <button
      type="button"
      key={key}
      data-filter={key}
      aria-pressed={active}
      onClick={(e) => setOpen(open?.key === key ? null : { key, el: e.currentTarget })}
      className={cx('inline-flex h-6 items-center gap-0.5 rounded-full border px-2 whitespace-nowrap', active ? 'border-copper-200 bg-copper-50 text-copper-700' : 'border-zinc-200 text-zinc-500 hover:text-zinc-900')}
    >
      <span>
        {label}
        {value && ':'}
      </span>
      {value && <span className="max-w-32 truncate font-medium">{value}</span>}
      <Icon.caret size={10} className="ml-0.5" />
    </button>
  );
  const personName = (id: string) => (id === 'none' ? 'Unassigned' : id === 'me' || id === data.me ? 'Me' : data.personName(id).split(/\s+/)[0]!);

  let pop: ReactNode = null;
  if (open) {
    let items: PickItem[] = [];
    let onPick: (k: string) => void = noop;
    let multi = true;
    switch (open.key) {
      case 'status':
        items = CATEGORIES.map((c) => ({ key: c, label: CATEGORY_LABEL[c], icon: <CatIcon cat={c} size={13} />, checked: !!q.cats?.includes(c) }));
        onPick = (k) => setQ({ cats: toggle(q.cats, k as StatusCategory) });
        break;
      case 'assignee':
        items = [
          { key: 'me', label: 'Me', icon: <Avatar id={data.me} name={data.personName(data.me)} size={16} />, checked: !!q.assignees?.includes('me') },
          { key: 'none', label: 'Unassigned', icon: <Avatar id={null} name="" size={16} />, checked: !!q.assignees?.includes('none') },
          ...data.people.filter((p) => p.id !== data.me).map((p) => ({ key: p.id, label: p.name, icon: <Avatar id={p.id} name={p.name} size={16} />, checked: !!q.assignees?.includes(p.id) })),
        ];
        onPick = (k) => setQ({ assignees: toggle(q.assignees, k) });
        break;
      case 'priority':
        items = [...PRIORITIES, 'none' as const].map((p) => ({ key: p, label: PRIORITY_LABEL[p], icon: <PriorityIcon p={p === 'none' ? null : p} />, checked: !!q.priorities?.includes(p) }));
        onPick = (k) => setQ({ priorities: toggle(q.priorities, k as (typeof PRIORITIES)[number] | 'none') });
        break;
      case 'label':
        items = data.labels.map((l) => ({ key: l.id, label: l.name, icon: <span className="size-2 rounded-full" style={{ background: hueColor(l.color) }} />, checked: !!q.labels?.includes(l.id) }));
        onPick = (k) => setQ({ labels: toggle(q.labels, k) });
        break;
      case 'project':
        items = [{ key: 'none', label: 'No project', icon: <Icon.lock size={11} />, checked: !!q.projects?.includes('none') }, ...data.projects.map((p) => ({ key: p.id, label: p.name, icon: <ProjectDot p={p} />, checked: !!q.projects?.includes(p.id) }))];
        onPick = (k) => setQ({ projects: toggle(q.projects, k) });
        break;
      case 'when':
      case 'deadline': {
        const cur = open.key === 'when' ? q.when : q.deadline;
        items = DATE_OPTS.map(([k, l]) => ({ key: k, label: l, checked: cur === k }));
        multi = false;
        onPick = (k) => {
          const val = cur === k ? undefined : (k as DateFilter);
          setQ(open.key === 'when' ? { when: val } : { deadline: val });
          setOpen(null);
        };
        break;
      }
      case 'type':
        items = TASK_TYPES.map((t) => ({ key: t, label: TYPE_LABEL[t], icon: <TypeIcon type={t} size={13} />, checked: !!q.types?.includes(t) }));
        onPick = (k) => setQ({ types: toggle(q.types, k as TaskType) });
        break;
      case 'cycle': {
        const cycles = scopeProject ? data.cyclesOfProject(scopeProject.id).filter((c) => !c.closedAt) : [];
        items = [
          ...Object.entries(CYCLE_TOKENS).map(([k, l]) => ({ key: k, label: l, icon: k === 'none' ? <Icon.archive size={12} /> : <CycleGlyph size={12} />, checked: !!q.cycles?.includes(k as 'current') })),
          ...cycles.map((c) => ({ key: c.id, label: cycleName(c), icon: <CycleGlyph size={12} className="text-zinc-400" />, checked: !!q.cycles?.includes(c.id) })),
        ];
        onPick = (k) => setQ({ cycles: toggle(q.cycles, k) });
        break;
      }
      case 'points':
        items = [
          ['set', 'Estimated'],
          ['none', 'Not estimated'],
        ].map(([k, l]) => ({ key: k!, label: l!, checked: q.estimate === k }));
        multi = false;
        onPick = (k) => {
          setQ({ estimate: q.estimate === k ? undefined : (k as 'set' | 'none') });
          setOpen(null);
        };
        break;
      case 'group':
        items = GROUPS.filter((g) => !(solo && g === 'assignee') && !(scopeProject && g === 'project') && (dev || (g !== 'cycle' && g !== 'type'))).map((g) => ({ key: g, label: g === 'none' ? 'No grouping' : GROUP_LABEL[g], checked: state.groupBy === g }));
        multi = false;
        onPick = (k) => (onChange({ ...state, groupBy: k as GroupBy }), setOpen(null));
        break;
      case 'sort':
        items = SORTS.map((s) => ({ key: s, label: s === 'created' ? 'Newest first' : SORT_LABEL[s], checked: state.sortBy === s }));
        multi = false;
        onPick = (k) => (onChange({ ...state, sortBy: k as SortBy }), setOpen(null));
        break;
    }
    pop = (
      <Floating anchor={open.el} onClose={() => setOpen(null)} width={240} testId={`filter-${open.key}`}>
        <PickList items={items} onPick={onPick} multi={multi} placeholder="Filter…" />
      </Floating>
    );
  }

  const empty = queryIsEmpty(q);
  const saveButton = (label: string, testId: string) => (
    <button type="button" data-testid={testId} onClick={(e) => setSaving(saving ? null : e.currentTarget)} className="inline-flex h-6 items-center gap-1 rounded-full border border-zinc-200 px-2 whitespace-nowrap text-zinc-500 hover:text-zinc-900">
      <Icon.bookmark size={11} /> {label}
    </button>
  );

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-zinc-100 px-4 py-1.5 text-[12px]" data-testid="filter-bar">
      <label className="inline-flex h-6 items-center gap-1 rounded-full border border-zinc-200 px-2 text-zinc-500 focus-within:border-copper-300">
        <Icon.search size={11} />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && text) {
              e.stopPropagation();
              setText('');
            }
          }}
          placeholder="Filter…"
          data-filter="text"
          data-testid="list-filter"
          aria-label="Filter tasks"
          className="w-16 bg-transparent text-zinc-900 outline-none placeholder:text-zinc-400 focus:w-32"
        />
      </label>
      {chip('status', 'Status', !!q.cats?.length, summary(q.cats, (x) => CATEGORY_LABEL[x as StatusCategory]))}
      {!solo && chip('assignee', 'Assignee', !!q.assignees?.length, summary(q.assignees, personName))}
      {chip('priority', 'Priority', !!q.priorities?.length, summary(q.priorities, (x) => PRIORITY_LABEL[x as keyof typeof PRIORITY_LABEL]))}
      {data.labels.length > 0 && chip('label', 'Label', !!q.labels?.length, summary(q.labels, (x) => data.labelById.get(x)?.name ?? '?'))}
      {!scopeProject && chip('project', 'Project', !!q.projects?.length, summary(q.projects, (x) => (x === 'none' ? 'None' : (data.projectById.get(x)?.name ?? '?'))))}
      {dev && chip('type', 'Type', !!q.types?.length, summary(q.types, (x) => TYPE_LABEL[x as TaskType]))}
      {dev && chip('cycle', 'Cycle', !!q.cycles?.length, summary(q.cycles, cycleLabel))}
      {dev && chip('points', 'Points', !!q.estimate, q.estimate === 'set' ? 'Estimated' : q.estimate === 'none' ? 'Not estimated' : undefined)}
      {chip('when', 'When', !!q.when, dateLabel(q.when))}
      {chip('deadline', 'Deadline', !!q.deadline, dateLabel(q.deadline))}
      <button
        type="button"
        data-filter="blocked"
        aria-pressed={!!q.blocked}
        onClick={() => setQ({ blocked: q.blocked ? undefined : true })}
        className={cx('inline-flex h-6 items-center gap-1 rounded-full border px-2', q.blocked ? 'border-copper-200 bg-copper-50 text-copper-700' : 'border-zinc-200 text-zinc-500 hover:text-zinc-900')}
      >
        <Icon.ban size={11} /> Blocked
      </button>
      {!empty && (
        <button type="button" onClick={() => onChange({ ...state, query: {} })} data-filter="clear" className="inline-flex h-6 items-center gap-0.5 rounded-full px-1.5 text-zinc-500 hover:text-zinc-900">
          <Icon.x size={10} /> Clear
        </button>
      )}
      <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
      {layout === 'list' && chip('group', 'Group', state.groupBy !== base.groupBy, state.groupBy === 'none' ? undefined : GROUP_LABEL[state.groupBy])}
      {layout === 'list' && chip('sort', 'Sort', state.sortBy !== base.sortBy, state.sortBy === 'manual' ? undefined : SORT_LABEL[state.sortBy])}
      {modified && (
        <span className="inline-flex h-6 items-center gap-1 rounded-full border border-amber-200 bg-amber-50 pr-0.5 pl-2 whitespace-nowrap text-amber-800" data-testid="view-modified">
          Modified
          {canUpdate && (
            <button type="button" data-testid="view-update" onClick={() => {
                actions.updateView(view.id, { query: state.query, groupBy: state.groupBy, sortBy: state.sortBy, layout, ...(drawn && { [drawn.field ?? 'board']: board }) });
                drawn?.reset();
              }} className="rounded-full bg-white px-1.5 font-medium text-amber-900 hover:bg-amber-100">
              · Update view
            </button>
          )}
          <button type="button" data-testid="view-reset" onClick={() => (onChange(base), drawn?.reset())} className="rounded-full px-1.5 text-amber-700 hover:bg-amber-100" title="Back to the saved view">
            Reset
          </button>
        </span>
      )}
      {!view ? saveButton('Save view', 'save-view') : modified ? saveButton('Save as new', 'view-save-new') : null}
      </span>
      {pop}
      {saving && (
        <SaveView
          anchor={saving}
          onClose={() => setSaving(null)}
          shareWith={scopeProject && !solo && me.role !== 'guest' ? scopeProject : undefined}
          suggested={view ? `${view.name} (copy)` : ''}
          onSave={(name, share) => {
            const id = crypto.randomUUID();
            actions.createView({ id, name, scope, layout, query: state.query, groupBy: state.groupBy, sortBy: state.sortBy, ...(drawn?.field === 'cycleBoard' ? { board: null, cycleBoard: board } : { board }), sharedProjectId: share && scopeProject ? scopeProject.id : null });
            setSaving(null);
            onSaved(id);
          }}
        />
      )}
    </div>
  );
}

function SaveView({ anchor, onClose, onSave, shareWith, suggested }: { anchor: HTMLElement; onClose: () => void; onSave: (name: string, share: boolean) => void; shareWith: Project | undefined; suggested: string }) {
  const [name, setName] = useState(suggested);
  const [share, setShare] = useState(false);
  const save = () => name.trim() && onSave(name.trim(), share);
  return (
    <Floating anchor={anchor} onClose={onClose} width={280} testId="save-view-popover">
      <div className="space-y-2 p-1.5 text-[12.5px]">
        <div className="font-medium">Save these filters as a view</div>
        <input
          autoFocus
          value={name}
          data-testid="save-view-name"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') save();
          }}
          placeholder="e.g. My urgent bugs"
          className="h-7 w-full rounded-md border border-zinc-200 px-2 outline-none focus:border-copper-300"
        />
        {shareWith && (
          <label className="flex items-start gap-2 text-zinc-600">
            <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} className="mt-0.5 accent-copper-600" data-testid="save-view-share" />
            <span>
              Share with {shareWith.name}
              <span className="block text-[11px] text-zinc-400">Its people see the view; each still sees only the tasks they can access.</span>
            </span>
          </label>
        )}
        <div className="flex justify-end">
          <button type="button" onClick={save} disabled={!name.trim()} data-testid="save-view-save" className="rounded-md bg-primary px-2.5 py-1 font-medium text-on-primary disabled:opacity-50">
            Save view
          </button>
        </div>
      </div>
    </Floating>
  );
}
