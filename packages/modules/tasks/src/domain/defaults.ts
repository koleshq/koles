/**
 * What a new task gets from the screen it is added on (grill C6, prototype tasks/defaults.ts): the project in a project,
 * today + me in Today, the day + me on an Upcoming day, me in the personal scopes, the fields a saved view filters on
 * (one project, one assignee, one priority, labels, When / Deadline "today"). The quick add shows these as quiet chips
 * and the parsed line always wins over them (`createInput`).
 */
import type { QuickAddFields, QuickAddResult } from './quickadd.ts';
import type { Priority, TaskQuery } from '../shared.ts';

export interface QuickDefaults {
  projectId?: string | null;
  assigneeId?: string | null;
  startOn?: string;
  dueOn?: string;
  priority?: Priority;
  labelIds?: string[];
  parentId?: string;
  /** a board column (L5b-3): its status — only while the task stays in the default project */
  statusId?: string;
  /** a calendar time slot (L5b-3): the time of the default When — only while the line sets no When of its own */
  startTime?: string;
  /** the Cycle board (L5d-2): its cycle — only while the task stays in the default project and the line says no `~cycle` */
  cycleId?: string;
}

export type DefaultsScreen =
  | { kind: 'today' }
  | { kind: 'upcoming'; day?: string }
  | { kind: 'mine' }
  | { kind: 'project'; projectId: string }
  | { kind: 'view'; scope: string; query: TaskQuery }
  | { kind: 'task'; projectId: string | null }
  | { kind: 'other' };

const one = <T>(xs: ReadonlyArray<T> | undefined): T | undefined => (xs?.length === 1 ? xs[0] : undefined);

export function quickDefaults(screen: DefaultsScreen, ctx: { today: string; me: string }): QuickDefaults {
  switch (screen.kind) {
    case 'today':
      return { assigneeId: ctx.me, startOn: ctx.today, projectId: null };
    case 'upcoming':
      return { assigneeId: ctx.me, projectId: null, ...(screen.day && { startOn: screen.day }) };
    case 'mine':
      return { assigneeId: ctx.me, projectId: null };
    case 'project':
      return { projectId: screen.projectId };
    case 'task':
      return screen.projectId ? { projectId: screen.projectId } : {};
    case 'view': {
      const base = screen.scope === 'today' || screen.scope === 'upcoming' || screen.scope === 'mine' ? quickDefaults({ kind: screen.scope }, ctx) : screen.scope === 'all' ? {} : { projectId: screen.scope };
      const q = screen.query;
      const out: QuickDefaults = { ...base };
      const project = one(q.projects);
      if (project) out.projectId = project === 'none' ? null : project;
      const who = one(q.assignees);
      if (who) out.assigneeId = who === 'none' ? null : who === 'me' ? ctx.me : who;
      const prio = one(q.priorities);
      if (prio && prio !== 'none') out.priority = prio;
      if (q.labels?.length) out.labelIds = [...q.labels];
      if (q.when === 'today') out.startOn = ctx.today;
      if (q.deadline === 'today') out.dueOn = ctx.today;
      return out;
    }
    default:
      return {};
  }
}

/**
 * The input of `tasks.task.create` from a parsed line and the screen's defaults. The line wins field by field; a
 * default When is not added when the line set a Deadline or a repeat (it would plan a task the person only bounded).
 */
export function createInput(
  parsed: Pick<QuickAddResult, 'title' | 'fields'>,
  d: QuickDefaults,
  opts: {
    development?: boolean;
    /** `~now` / `~next` in the development project the task lands in (L5d): the cycle id, or undefined when there is none */
    cycleOf?: (token: 'current' | 'next') => string | undefined;
  } = {},
): Record<string, unknown> & { title: string } {
  const f: QuickAddFields = parsed.fields;
  const input: Record<string, unknown> & { title: string } = { title: parsed.title };
  const projectId = f.projectId ?? d.projectId;
  if (d.parentId) input.parentId = d.parentId;
  else if (projectId !== undefined) input.projectId = projectId;
  const assigneeId = f.assigneeId ?? d.assigneeId;
  if (assigneeId !== undefined) input.assigneeId = assigneeId;
  const startOn = f.startOn ?? (f.dueOn || f.recurrence ? undefined : d.startOn);
  if (startOn) input.startOn = startOn;
  if (f.startTime) input.startTime = f.startTime;
  else if (d.startTime && startOn && !f.startOn && startOn === d.startOn) input.startTime = d.startTime;
  if (d.statusId && !d.parentId && (f.projectId === undefined || f.projectId === d.projectId)) input.statusId = d.statusId;
  const dueOn = f.dueOn ?? d.dueOn;
  if (dueOn) input.dueOn = dueOn;
  const priority = f.priority ?? d.priority;
  if (priority) input.priority = priority;
  const labelIds = [...new Set([...(d.labelIds ?? []), ...(f.labelIds ?? [])])];
  if (labelIds.length) input.labelIds = labelIds;
  if (f.newLabels?.length) input.newLabels = f.newLabels;
  if (f.recurrence) {
    input.recurrence = f.recurrence;
    if (f.recurFromCompletion) input.recurFromCompletion = true;
  }
  if (opts.development && f.estimate !== undefined) input.estimate = f.estimate;
  if (opts.development && d.cycleId && !d.parentId && f.cycle === undefined && (f.projectId === undefined || f.projectId === d.projectId)) input.cycleId = d.cycleId;
  if (opts.development && f.cycle === 'backlog') input.cycleId = null;
  if (opts.development && (f.cycle === 'now' || f.cycle === 'next')) {
    const id = opts.cycleOf?.(f.cycle === 'now' ? 'current' : 'next');
    if (id) input.cycleId = id;
  }
  return input;
}
