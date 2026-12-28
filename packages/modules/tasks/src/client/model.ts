/**
 * The client's read model of tasks: typed snapshots from the local store, the maps every screen needs (tree, blockers,
 * files), "today" in the person's time zone, and small module-level signals (selection, open pickers) that the shell's
 * palette can reach too. Nothing here writes — writes go through `actions.ts` (commands of the model, `runBatch`).
 */
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { browserTimeZone, FILE_TYPE, markHidden, useEntities, useMe, type ClientEntity, type FileData } from '@koles/client';
import { snap } from './snapshot.ts';
import { dayIn } from '../domain/dates.ts';
import { cycleByToken, cyclesOf, pointsIndex, type PointsIndex } from '../domain/cycles.ts';
import { blockedIds, type QueryCtx } from '../domain/query.ts';
import type { RowDrag } from './list.tsx';
import { compareRank } from '../domain/rank.ts';
import { CADENCE, CYCLE, LABEL, LOOSE_STATUSES, PROJECT, REMINDER, TASK, TEMPLATE, VIEW, type CadenceData, type CycleData, type LabelData, type ProjectData, type ReminderData, type StatusCategory, type StatusDef, type TaskData, type TemplateData, type ViewData } from '../shared.ts';

export type Task = TaskData & { id: string };
export type Project = ProjectData & { id: string };
export type Label = LabelData & { id: string };
export type Reminder = ReminderData & { id: string };
export type Template = TemplateData & { id: string };
export type SavedView = ViewData & { id: string };
export type Cadence = CadenceData & { id: string };
export type Cycle = CycleData & { id: string };
export interface Person {
  id: string;
  name: string;
  email: string;
}

const flat = new WeakMap<ClientEntity, unknown>();
/**
 * The entity as a plain typed object (cached per entity object: the store makes a new one on every change) — complete:
 * a key the server withheld (K6, a field made non-public) takes its neutral value, and `hiddenKeys(obj)` names it.
 */
export function flatten(e: ClientEntity): unknown {
  let v = flat.get(e);
  if (!v) {
    const full = snap(e);
    v = markHidden({ ...full.data, id: e.id }, full.data);
    flat.set(e, v);
  }
  return v;
}

/** The workflow of a task's project; tasks without a project have the fixed To do / Done / Cancelled (by category). */
export function workflowOf(project: Project | undefined): StatusDef[] {
  // a project whose workflow is withheld (K6) or empty reads as the fixed one
  return project?.statuses?.length ? project.statuses : LOOSE_STATUSES.map((s) => ({ id: `loose-${s.category}`, name: s.name, category: s.category, wipLimit: null }));
}
/** A checkbox workflow: nothing in progress between To do and Done. */
export const isSimple = (wf: ReadonlyArray<StatusDef>) => !wf.some((s) => s.category === 'doing');
export const isClosed = (c: StatusCategory) => c === 'done' || c === 'cancelled';

export interface TasksData {
  me: string;
  today: string;
  timeZone: string;
  /** the calendar day of an instant for this person */
  dayOf: (iso: string) => string;
  tasks: Task[];
  byId: Map<string, Task>;
  /** children in manual order */
  children: Map<string, Task[]>;
  /** live projects in navigation order (archived ones are in `archived`) */
  projects: Project[];
  archived: Project[];
  projectById: Map<string, Project>;
  projectByKey: Map<string, Project>;
  labels: Label[];
  labelById: Map<string, Label>;
  /** my reminders */
  reminders: Reminder[];
  templates: Template[];
  views: SavedView[];
  /** open tasks with an open blocker → the blockers */
  blockers: Map<string, Task[]>;
  files: Map<string, number>;
  people: Person[];
  personName: (id: string | null | undefined) => string;
  qctx: QueryCtx;
  /** Open tasks of a project, subtasks included — the one number the navigation and the project's header show. */
  openCount: (projectId: string) => number;
  /* development mode (ADR 0015, L5d) */
  cadenceById: Map<string, Cadence>;
  cycleById: Map<string, Cycle>;
  /** the cycles of a development project's rhythm, by number (none outside development) */
  cyclesOfProject: (projectId: string | null | undefined) => Cycle[];
  /** `current` (the running one — in a cooldown, the next) / `next` of a development project */
  cycleOf: (projectId: string | null | undefined, token: 'current' | 'next') => Cycle | undefined;
  /** whether a project is in development mode */
  isDev: (projectId: string | null | undefined) => boolean;
  /** story points: own estimate or the sum of the subtasks (“5 → 8”), over every task of the space */
  points: PointsIndex;
}

/** What the project counters mean (their tooltip). */
export const OPEN_COUNT_HINT = 'Open tasks in the project, subtasks included';

/** The person's calendar day, re-read every minute (a list open over midnight moves on). */
export function useToday(timeZone: string): string {
  const [today, setToday] = useState(() => dayIn(timeZone));
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- the zone changed: re-read the day now
    setToday(dayIn(timeZone));
    const t = setInterval(() => setToday(dayIn(timeZone)), 60_000);
    return () => clearInterval(t);
  }, [timeZone]);
  return today;
}

export function useTasksData(): TasksData {
  const me = useMe();
  const timeZone = me.account.timeZone ?? browserTimeZone() ?? 'UTC';
  const today = useToday(timeZone);
  const taskE = useEntities(TASK);
  const projectE = useEntities(PROJECT);
  const labelE = useEntities(LABEL);
  const reminderE = useEntities(REMINDER);
  const templateE = useEntities(TEMPLATE);
  const viewE = useEntities(VIEW);
  const cadenceE = useEntities(CADENCE);
  const cycleE = useEntities(CYCLE);
  const fileE = useEntities<FileData>(FILE_TYPE);
  const members = me.members;
  const myId = me.account.id;

  return useMemo(
    () => sharedTasksData({ taskE, projectE, labelE, reminderE, templateE, viewE, cadenceE, cycleE, fileE, members, myId, today, timeZone }),
    [taskE, projectE, labelE, reminderE, templateE, viewE, cadenceE, cycleE, fileE, members, myId, today, timeZone],
  );
}

/** What `useTasksData` reads from the store and the account. */
export interface TasksInput {
  taskE: ClientEntity[];
  projectE: ClientEntity[];
  labelE: ClientEntity[];
  reminderE: ClientEntity[];
  templateE: ClientEntity[];
  viewE: ClientEntity[];
  cadenceE: ClientEntity[];
  cycleE: ClientEntity[];
  fileE: Array<ClientEntity & { data: FileData }>;
  members: ReadonlyArray<{ id: string; name: string; email: string }>;
  myId: string;
  today: string;
  timeZone: string;
}

/**
 * One read model for every screen and sidebar that asks at the same moment: the store hands out the same arrays
 * until a type changes, so the second caller of a change takes the first one's build instead of redoing it.
 */
let lastBuild: { input: TasksInput; data: TasksData } | null = null;
function sharedTasksData(input: TasksInput): TasksData {
  const prev = lastBuild?.input;
  if (prev && (Object.keys(input) as Array<keyof TasksInput>).every((k) => prev[k] === input[k])) return lastBuild!.data;
  const data = buildTasksData(input);
  lastBuild = { input, data };
  return data;
}

/** Projects in navigation order: General first, then by creation. */
const order = (a: Project, b: Project) => (a.key === 'GEN' ? -1 : b.key === 'GEN' ? 1 : a.createdAt.localeCompare(b.createdAt));

/** The read model of every tasks screen, pure (tests run it over snapshots with keys withheld, K6). */
export function buildTasksData({ taskE, projectE, labelE, reminderE, templateE, viewE, cadenceE, cycleE, fileE, members, myId, today, timeZone }: TasksInput): TasksData {
  const tasks = taskE.map((e) => flatten(e) as Task);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const children = new Map<string, Task[]>();
  for (const t of tasks) if (t.parentId && byId.has(t.parentId)) children.set(t.parentId, [...(children.get(t.parentId) ?? []), t]);
  for (const list of children.values()) list.sort((a, b) => compareRank(a.rank, b.rank) || a.key.localeCompare(b.key));
  const all = projectE.map((e) => flatten(e) as Project);
  const projects = all.filter((p) => !p.archived).toSorted(order);
  const archived = all.filter((p) => p.archived).toSorted((a, b) => a.name.localeCompare(b.name));
  const projectById = new Map(projectE.map((e) => [e.id, flatten(e) as Project]));
  const projectByKey = new Map([...projectById.values()].map((p) => [p.key, p]));
  const labels = labelE.map((e) => flatten(e) as Label).toSorted((a, b) => a.name.localeCompare(b.name));
  const labelById = new Map(labels.map((l) => [l.id, l]));
  const reminders = reminderE.map((e) => flatten(e) as Reminder).filter((r) => r.personId === myId);
  const templates = templateE.map((e) => flatten(e) as Template).toSorted((a, b) => a.name.localeCompare(b.name));
  const views = viewE.map((e) => flatten(e) as SavedView).toSorted((a, b) => a.name.localeCompare(b.name));
  const blocked = blockedIds(tasks);
  const blockers = new Map<string, Task[]>();
  for (const t of tasks) {
    if (isClosed(t.category)) continue;
    for (const d of t.deps) if (d.type === 'blocks' && blocked.has(d.taskId)) blockers.set(d.taskId, [...(blockers.get(d.taskId) ?? []), t]);
  }
  const files = new Map<string, number>();
  for (const f of fileE) files.set(f.data.parentId, (files.get(f.data.parentId) ?? 0) + 1);
  const people = members.map((m) => ({ id: m.id, name: m.name, email: m.email }));
  const names = new Map(people.map((p) => [p.id, p.name]));
  const personName = (id: string | null | undefined) => (id ? (names.get(id) ?? 'Someone') : 'No one');
  const open = new Map<string, number>();
  for (const t of tasks) if (t.projectId && (t.category === 'todo' || t.category === 'doing')) open.set(t.projectId, (open.get(t.projectId) ?? 0) + 1);
  const cadenceById = new Map(cadenceE.map((e) => [e.id, flatten(e) as Cadence]));
  const cycles = cycleE.map((e) => flatten(e) as Cycle);
  const cycleById = new Map(cycles.map((c) => [c.id, c]));
  const isDev = (id: string | null | undefined) => !!id && !!projectById.get(id)?.development;
  const cyclesOfProject = (id: string | null | undefined): Cycle[] => {
    const p = id ? projectById.get(id) : undefined;
    return p?.development && p.cadenceId ? cyclesOf(cycles, p.cadenceId) : [];
  };
  const cycleOf = (id: string | null | undefined, token: 'current' | 'next') => cycleByToken(cyclesOfProject(id), token, today);
  const qctx: QueryCtx = {
    today,
    me: myId,
    blocked,
    projects: new Map([...projectById].map(([id, p]) => [id, { name: p.name, color: p.color, development: p.development, statuses: p.statuses }])),
    labels: new Map(labels.map((l) => [l.id, { name: l.name, color: l.color }])),
    personName: (id) => names.get(id) ?? id,
    cycles: cycleById,
    cycleOf: (id, token) => cycleOf(id, token)?.id,
  };
  return {
    me: myId,
    today,
    timeZone,
    dayOf: (iso: string) => dayIn(timeZone, new Date(iso)),
    tasks,
    byId,
    children,
    projects,
    archived,
    openCount: (id: string) => open.get(id) ?? 0,
    projectById,
    projectByKey,
    labels,
    labelById,
    reminders,
    templates,
    views,
    blockers,
    files,
    people,
    personName,
    qctx,
    cadenceById,
    cycleById,
    cyclesOfProject,
    cycleOf,
    isDev,
    points: pointsIndex(tasks),
  };
}

/* ------------------------------------------------------------------ signals (module-level: the palette reaches them too) */

export interface Signal<T> {
  get(): T;
  set(v: T | ((prev: T) => T)): void;
  subscribe(l: () => void): () => void;
  use(): T;
}

export function signal<T>(initial: T): Signal<T> {
  let v = initial;
  const ls = new Set<() => void>();
  const subscribe = (l: () => void) => {
    ls.add(l);
    return () => void ls.delete(l);
  };
  const get = () => v;
  return {
    get,
    set(next) {
      const n = typeof next === 'function' ? (next as (p: T) => T)(v) : next;
      if (n === v) return;
      v = n;
      for (const l of ls) l();
    },
    subscribe,
    use: () => useSyncExternalStore(subscribe, get),
  };
}

/** Rows selected with x / ⇧ / ⌘A and the cursor row (j/k). */
export interface Selection {
  ids: ReadonlySet<string>;
  cursor: string | null;
}

/** What a key handler reads — a DOM `KeyboardEvent` from the shortcut registry, or React's. */
export type KeyLike = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey'>;

/**
 * The state of one tasks screen. The screen can be open in two panes at once (ADR 0018 §7): each keeps its own
 * selection and cursor, the keys of its layout view (board: ←/→ ↑/↓; calendar: M / W / D, ←/→, T; Gantt: ←/→ — true
 * when taken, the screen then skips its own handling) and the drag data of its rows (⌥↑ / ⌥↓).
 */
export interface ScreenState {
  selection: Signal<Selection>;
  layoutKeys: Signal<((e: KeyLike) => boolean) | null>;
  rowDrags: Map<string, RowDrag>;
}

export function newScreenState(): ScreenState {
  return { selection: signal<Selection>({ ids: new Set(), cursor: null }), layoutKeys: signal<((e: KeyLike) => boolean) | null>(null), rowDrags: new Map() };
}

export const ScreenCtx = createContext<ScreenState>(newScreenState());
/** The state of the screen (the pane) this component is drawn in. */
export function useScreen(): ScreenState {
  return useContext(ScreenCtx);
}
/** The screen of the focused pane — the one the palette acts on (null when the focused pane is not tasks). */
export const activeScreen = signal<ScreenState | null>(null);

export type PickerKind = 'status' | 'assignee' | 'priority' | 'labels' | 'when' | 'deadline' | 'project' | 'repeat' | 'parent' | 'dependency' | 'remind' | 'cycle' | 'type' | 'estimate' | 'epic';

/** A request to open a picker from outside the screen (the palette): the screen anchors it on the cursor row. */
export const pickerRequest = signal<{ kind: PickerKind; n: number } | null>(null);
/** A request to open the quick add (palette “New task”, Q). */
export const quickAddRequest = signal<{ n: number; day?: string } | null>(null);
/** Actions of the current screen the palette offers over the selection (set by the screen while mounted). */
export const screenActions = signal<{
  targets: () => string[];
  done: (ids: string[]) => void;
  trash: (ids: string[]) => void;
  duplicate: (id: string) => void;
  saveTemplate: (id: string) => void;
  /** Absent on a server without AI. */
  breakdown?: (id: string) => void;
  copyLink: (id: string) => void;
  /** the screen is a project or a saved view: its state can be saved as a view */
  canSaveView: boolean;
} | null>(null);
/** Open the project dialog: a new project, or the settings of one (palette “New project”, nav “+”, the project menu). */
export const projectDialogRequest = signal<{ /** a project id, or 'new' */ id: string; n: number } | null>(null);
/** Break a task down (palette, ⋯ menu): the full view of that task shows the draft of subtasks. */
export const breakdownRequest = signal<{ taskId: string; n: number } | null>(null);
/** New task from a template (palette): the screen applies it with its own defaults and opens the task. */
export const templateRequest = signal<{ templateId: string; n: number } | null>(null);
/** Save the current list as a view (palette “Save view”): the filter bar opens its popover. */
export const saveViewRequest = signal<number>(0);
/** The last entities the palette saw — so `openEntity` can name a task by its key. */
export const lastEntities = signal<((type: string) => ClientEntity[]) | null>(null);
