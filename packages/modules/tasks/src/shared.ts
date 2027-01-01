/**
 * Shared between server and client: command inputs (zod) and the entity snapshot shapes.
 * The same schema validates on the server, types the client, and becomes the AI tool / OpenAPI schema.
 *
 * Task snapshot (`core.entity.data` of `tasks.task`) — plan §1. The core's undo writes an entity back from this
 * snapshot through `tasks.task.revert`, whose input keys are exactly the snapshot keys (`TASK_SNAPSHOT_KEYS`).
 */
import { z } from 'zod';
import type { ClosedStats, RolledOut } from './domain/cycles.ts';
import { isRank } from './domain/rank.ts';
import { parseRRule } from './domain/recurrence.ts';

export const TASK = 'tasks.task';
export const PROJECT = 'tasks.project';
export const LABEL = 'tasks.label';
export const REMINDER = 'tasks.reminder';
export const TEMPLATE = 'tasks.template';
export const VIEW = 'tasks.view';
/** A kept plan of a Gantt (L5c): the dates of the tasks of a project or a saved view when it was taken. */
export const BASELINE = 'tasks.baseline';
/** A rhythm of cycles of development projects (ADR 0015 §2): projects share it to share Cycle N. */
export const CADENCE = 'tasks.cadence';
/** One cycle of a cadence — an object of the graph (ADR 0015 §2, grill C4). */
export const CYCLE = 'tasks.cycle';
/** Trash keeps a task this many days; the job `purge-trash` deletes it for good afterwards. */
export const TRASH_DAYS = 30;

export const CATEGORIES = ['todo', 'doing', 'done', 'cancelled'] as const;
export type StatusCategory = (typeof CATEGORIES)[number];
export const PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const TASK_TYPES = ['epic', 'story', 'task', 'bug', 'spike'] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export const POINTS = [1, 2, 3, 5, 8, 13] as const;
export const DEP_TYPES = ['blocks', 'relates', 'duplicate'] as const;
export type DepType = (typeof DEP_TYPES)[number];
export const TASK_SOURCES = ['ui', 'api', 'ai', 'template', 'recurrence', 'import', 'event'] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];
export const PRESETS = ['simple', 'team', 'development'] as const;
export type Preset = (typeof PRESETS)[number];
/* saved views and filters (grill V1–V6, plan §3 FilterBar) */
export const LAYOUTS = ['list', 'board', 'calendar', 'gantt', 'cycle'] as const;
export type Layout = (typeof LAYOUTS)[number];
export const GROUP_BY = ['none', 'status', 'assignee', 'priority', 'project', 'label', 'when', 'deadline', 'cycle', 'type'] as const;
export type GroupBy = (typeof GROUP_BY)[number];
export const SORT_BY = ['manual', 'priority', 'deadline', 'when', 'created', 'title'] as const;
export type SortBy = (typeof SORT_BY)[number];
export const DATE_FILTERS = ['overdue', 'today', 'week', 'none', 'set'] as const;
export type DateFilter = (typeof DATE_FILTERS)[number];
/** Built-in scopes; any other scope is a project id. */
export const SCOPES = ['today', 'upcoming', 'mine', 'all'] as const;
export const LANE_FIELDS = ['assignee', 'project', 'epic', 'type', 'priority'] as const;

export interface StatusDef {
  id: string;
  name: string;
  category: StatusCategory;
  wipLimit: number | null;
}

export interface TaskDep {
  type: DepType;
  taskId: string;
}

export interface TaskData {
  title: string;
  key: string;
  /** Old keys (after a move to another project); indexed for search like the key, so an old link's key still finds it. */
  aliases: string[];
  description: string;
  projectId: string | null;
  parentId: string | null;
  statusId: string;
  category: StatusCategory;
  priority: Priority | null;
  assigneeId: string | null;
  createdBy: string;
  watcherIds: string[];
  labelIds: string[];
  /** outgoing links of this task: it blocks / relates to / duplicates `taskId` */
  deps: TaskDep[];
  startOn: string | null;
  startTime: string | null;
  dueOn: string | null;
  recurrence: string | null;
  recurFromCompletion: boolean;
  repeatOf: string | null;
  occurrence: number | null;
  milestone: boolean;
  rank: string;
  completedAt: string | null;
  createdAt: string;
  source: TaskSource;
  fromTemplate: string | null;
  /**
   * The message the task was created from (M2): it links to it (`core.related {kind: 'source'}`, its card under the message), and the task
   * shows where it came from — to a reader who cannot see the message, as “a message in a private channel” without its text
   * or author ([[mod-messenger]] «Размещение ≠ доступ»).
   */
  sourceMessageId: string | null;
  /**
   * Messages linked to the task as context (T1, prototype “Linked context”), oldest first: each also a relation of the graph
   * (`core.related {kind: 'source'}` task → message). Ids only — a reader who may not read a message sees that it is there.
   */
  linked: LinkedMessage[];
  type: TaskType | null;
  estimate: number | null;
  cycleId: string | null;
  cycleAt: string | null;
  rolloverCount: number;
}

/** A message linked to a task as context: which, by whom, when (ISO). */
export interface LinkedMessage {
  messageId: string;
  addedBy: string;
  at: string;
}

export interface ProjectData {
  key: string;
  name: string;
  color: number;
  isPrivate: boolean;
  /** members of a private project; [] for a public one */
  memberIds: string[];
  archived: boolean;
  development: boolean;
  cadenceId: string | null;
  /** the workflow in board order (archived statuses are not listed) */
  statuses: StatusDef[];
  createdBy: string;
  createdAt: string;
}

export interface LabelData {
  name: string;
  color: number;
}

/** `tasks.reminder` — "Remind me" of one person (R6); audience = that person only. */
export interface ReminderData {
  taskId: string;
  personId: string;
  /** ISO instant */
  remindAt: string;
  /** set by the job `remind` when it went off; the client shows a toast / browser notification */
  firedAt: string | null;
}

/** A subtask of a template (flat: the root's direct children). */
export interface TemplateSubtask {
  title: string;
  description: string;
  priority: Priority | null;
}

/** `tasks.template` — keys = input of `tasks.template.update` (the undo writes them back). */
export interface TemplateData {
  name: string;
  title: string;
  description: string;
  priority: Priority | null;
  labelIds: string[];
  projectId: string | null;
  subtasks: TemplateSubtask[];
  ownerId: string;
  createdAt: string;
}

/** `tasks.view` — keys = input of `tasks.view.update`. Never widens rights (ADR 0013 §3). */
export interface ViewData {
  name: string;
  scope: string;
  layout: Layout;
  query: TaskQuery;
  groupBy: GroupBy;
  sortBy: SortBy;
  board: BoardOpts | null;
  cycleBoard: BoardOpts | null;
  sharedProjectId: string | null;
  ownerId: string;
  createdAt: string;
}

/**
 * `tasks.baseline` (L5c, “Keep the plan”): one live per scope — `project:<id>` or `view:<id>`. `dates` — task id →
 * [When, Deadline] as they were; the Gantt draws them under the bars and the slip (+Nd) against them. Never updated in
 * place: taking a new one replaces the old (the undo brings the old back).
 */
export interface BaselineData {
  scope: string;
  takenAt: string;
  takenBy: string;
  dates: Record<string, [string | null, string | null]>;
}
/** A baseline's scope: a project or a saved view. */
export const BASELINE_SCOPE = /^(project|view):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `tasks.cadence` — keys = input of `tasks.cadence.revert` (the undo writes them back). Seen by the people of its projects. */
export interface CadenceData {
  /** 1–4 weeks */
  weeks: number;
  /** the weekday a cycle starts on: 0 = Sunday … 6 = Saturday */
  startDay: number;
  /** 0–1 week between cycles */
  cooldownWeeks: number;
  /** upcoming cycles kept ahead of the running one, 1–4 */
  ahead: number;
  createdAt: string;
}

/**
 * `tasks.cycle` — keys = input of `tasks.cycle.revert`. Days are floating: `startOn` … `endOn` (inclusive); it closes at
 * `closeAt` (00:00 UTC after its cooldown) — the job `cycles` rolls its open work into the next one then, records what
 * rolled out and freezes `closedStats` (D18). Seen by the people of the projects of its cadence.
 */
export interface CycleData {
  cadenceId: string;
  number: number;
  name: string | null;
  goal: string | null;
  startOn: string;
  endOn: string;
  closeAt: string;
  closedAt: string | null;
  rolledOut: RolledOut[] | null;
  /** person id → points: overrides the velocity for this cycle (P3) */
  capacity: Record<string, number> | null;
  closedStats: ClosedStats | null;
}

/** The workflow of tasks without a project (fixed): the client shows it by category. */
export const LOOSE_STATUSES: ReadonlyArray<Pick<StatusDef, 'name' | 'category'>> = [
  { name: 'To do', category: 'todo' },
  { name: 'Done', category: 'done' },
  { name: 'Cancelled', category: 'cancelled' },
];

/* ------------------------------------------------------------------ inputs */

const id = z.uuid();
const title = z.string().trim().min(1).max(500);
const isoDate = z.iso.date();
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const hue = z.number().int().min(0).max(359);
const projectKey = z.string().regex(/^[A-Z][A-Z0-9]{1,5}$/, 'two to six uppercase letters or digits, starting with a letter');
/** Fractional index: an integer part with its length in the head + a fraction not ending in 0 (domain/rank.ts). */
export const rankSchema = z.string().max(64).refine(isRank, 'a fractional rank (e.g. a0, a1, a0V)');
/** An RRULE subset (domain/recurrence.ts). */
const rrule = z
  .string()
  .max(200)
  .refine((s) => parseRRule(s) !== null, 'RRULE subset: FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, BYDAY (MO…SU), BYMONTHDAY, UNTIL (YYYYMMDD), COUNT');
const people = z.array(id).max(200);
/** As many people as a private project holds: a whole team that moves in is one project. */
export const PROJECT_PEOPLE_MAX = 1000;
const projectPeople = z.array(id).max(PROJECT_PEOPLE_MAX);
const statusIn = z.object({
  id: id.optional().describe('Existing status id to keep (or a new client-made id)'),
  name: z.string().trim().min(1).max(40),
  category: z.enum(CATEGORIES),
  wipLimit: z.number().int().positive().max(999).nullish(),
});

const dateFilter = z.enum(DATE_FILTERS);
/** A filter over tasks (grill V5). Empty = everything in the scope. */
export const taskQuery = z.object({
  cats: z.array(z.enum(CATEGORIES)).max(4).optional().describe('Status categories'),
  assignees: z.array(z.union([id, z.literal('none'), z.literal('me')])).max(200).optional().describe('Person ids; "none" = unassigned, "me" = the viewer'),
  priorities: z.array(z.union([z.enum(PRIORITIES), z.literal('none')])).max(5).optional(),
  labels: z.array(id).max(50).optional().describe('Label ids (any of them)'),
  projects: z.array(z.union([id, z.literal('none')])).max(200).optional().describe('Project ids; "none" = without a project'),
  when: dateFilter.optional().describe('When: overdue | today | week | none | set'),
  deadline: dateFilter.optional().describe('Deadline: overdue | today | week | none | set'),
  blocked: z.boolean().optional().describe('Only tasks with an open blocker'),
  text: z.string().max(200).optional(),
  types: z.array(z.enum(TASK_TYPES)).max(5).optional().describe('Development projects: task types'),
  cycles: z.array(z.union([id, z.enum(['current', 'next', 'none'])])).max(50).optional().describe('Development projects: cycle ids, current / next, none = backlog'),
  estimate: z.enum(['none', 'set']).optional(),
});
export type TaskQuery = z.infer<typeof taskQuery>;
export const CALENDAR_MODES = ['month', 'week', 'day'] as const;
export type CalendarMode = (typeof CALENDAR_MODES)[number];
export const CARD_COLORS = ['none', 'priority', 'label', 'assignee', 'project', 'type'] as const;
export type CardColor = (typeof CARD_COLORS)[number];
/** How a board / calendar is drawn — kept in a saved view (`board` jsonb), never in the task. */
export const boardOpts = z.object({
  lanes: z.array(z.enum(LANE_FIELDS)).max(3).optional(),
  density: z.enum(['cards', 'compact', 'lines']).optional(),
  color: z.enum(CARD_COLORS).optional().describe('The stripe of a card: by priority, first label, assignee, project, or type'),
  collapsed: z.array(z.string().max(64)).max(50).optional().describe('Collapsed columns: status ids or cat:<category>'),
  closedLanes: z.array(z.string().max(200)).max(200).optional(),
  showCancelled: z.boolean().optional().describe('Board: the Cancelled column is open (it is a narrow column at the end otherwise)'),
  calendar: z.enum(CALENDAR_MODES).optional().describe('Calendar: month | week | day'),
});
export type BoardOpts = z.infer<typeof boardOpts>;
const scope = z.union([z.enum(SCOPES), id]).describe('today | upcoming | mine | all, or a project id');
const viewFields = {
  name: z.string().trim().min(1).max(80).describe('Name of the view'),
  scope,
  layout: z.enum(LAYOUTS).describe('list | board | calendar | gantt | cycle'),
  query: taskQuery,
  groupBy: z.enum(GROUP_BY),
  sortBy: z.enum(SORT_BY),
  board: boardOpts.nullable(),
  cycleBoard: boardOpts.nullable(),
  sharedProjectId: id.nullable().describe('Share with the people of this project; null = only me'),
};
const templateSubtask = z.object({
  title: title,
  description: z.string().max(100_000).default(''),
  priority: z.enum(PRIORITIES).nullable().default(null),
});
const templateFields = {
  name: z.string().trim().min(1).max(80).describe('Name of the template'),
  title: title.describe('Title of the task it makes'),
  description: z.string().max(100_000),
  priority: z.enum(PRIORITIES).nullable(),
  labelIds: z.array(id).max(50),
  projectId: id.nullable().describe('Default project; the template is shared with its people'),
  subtasks: z.array(templateSubtask).max(50).describe('Subtasks it makes (flat)'),
};

const taskFields = {
  description: z.string().max(100_000).describe('Longer text, markdown'),
  statusId: id.describe('Status of the task’s workflow'),
  priority: z.enum(PRIORITIES).nullable().describe('urgent | high | medium | low; null = no priority'),
  assigneeId: id.nullable().describe('Person id of the single responsible person'),
  startOn: isoDate.nullable().describe('When — the day it is planned for, YYYY-MM-DD'),
  startTime: time.nullable().describe('Time of day for When, HH:MM'),
  dueOn: isoDate.nullable().describe('Deadline, YYYY-MM-DD'),
  labelIds: z.array(id).max(50).describe('Label ids of the space'),
  recurrence: rrule.nullable().describe('Repeat rule, RRULE subset, e.g. FREQ=WEEKLY;BYDAY=MO'),
  recurFromCompletion: z.boolean().describe('Count the next occurrence from the day it was completed'),
  milestone: z.boolean().describe('A point in the plan (release, go/no-go)'),
  rank: rankSchema.describe('Manual position among siblings'),
  type: z.enum(TASK_TYPES).nullable().describe('Development projects only: epic | story | task | bug | spike'),
  estimate: z.literal(POINTS).nullable().describe('Development projects only: story points 1·2·3·5·8·13'),
  cycleId: id.nullable().describe('Development projects only: the cycle; null = backlog'),
};
const optional = <T extends Record<string, z.ZodType>>(o: T) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.optional()])) as { [K in keyof T]: z.ZodOptional<T[K]> };

export const inputs = {
  projectCreate: z.object({
    id: id.optional(),
    name: z.string().trim().min(1).max(80).describe('Project name'),
    key: projectKey.optional().describe('Short uppercase key for task keys, e.g. ONB; derived from the name when omitted'),
    color: hue.optional().describe('Hue 0–359'),
    isPrivate: z.boolean().optional().describe('Only its members see the project and its tasks'),
    memberIds: projectPeople.optional().describe('Members of a private project (the creator is always one)'),
    preset: z.enum(PRESETS).optional().describe('Workflow: simple (To do/Done), team (Backlog…In review…Done) or development'),
    firstCycleOn: isoDate.optional().describe('Development: the day the first cycle starts (a team already mid-cycle); default — this week’s start day'),
  }),
  projectUpdate: z.object({
    id,
    name: z.string().trim().min(1).max(80).optional(),
    color: hue.optional(),
    isPrivate: z.boolean().optional(),
    memberIds: projectPeople.optional(),
    archived: z.boolean().optional(),
    development: z.boolean().optional().describe('Development mode (ADR 0015): task type, story points, cycles; turning it on makes a rhythm of two-week cycles'),
    firstCycleOn: isoDate.optional().describe('Development: the day the first cycle starts when the project gets its rhythm now; default — this week’s start day'),
  }),
  projectShareCadence: z.object({
    projectId: id.describe('A development project'),
    withProjectId: id.nullable().describe('Another development project whose cycles to share (same Cycle N); null = a rhythm of its own again'),
  }),
  cadenceUpdate: z
    .object({
      projectId: id.optional().describe('A development project whose rhythm to change (every project sharing it changes too)'),
      cadenceId: id.optional().describe('Or the rhythm itself'),
      weeks: z.number().int().optional().describe('Length of a cycle, 1–4 weeks (clamped)'),
      startDay: z.number().int().optional().describe('Weekday a cycle starts on: 0 = Sunday … 6 = Saturday (clamped)'),
      cooldownWeeks: z.number().int().optional().describe('Weeks between cycles, 0–1 (clamped)'),
      ahead: z.number().int().optional().describe('Upcoming cycles planned ahead, 1–4 (clamped)'),
    })
    .refine((i) => !!i.projectId !== !!i.cadenceId, 'projectId or cadenceId'),
  cycleUpdate: z.object({
    id,
    name: z.string().trim().max(80).nullable().optional().describe('Name of the cycle; null = just "Cycle N"'),
    goal: z.string().trim().max(500).nullable().optional().describe('What the cycle is for'),
    capacity: z.record(id, z.number().int().min(0).max(999)).nullable().optional().describe('Person id → points they can take in this cycle (overrides the velocity); null = velocity for everyone'),
  }),
  cadenceRevert: z.object({
    id,
    weeks: z.number().int().optional(),
    startDay: z.number().int().optional(),
    cooldownWeeks: z.number().int().optional(),
    ahead: z.number().int().optional(),
    createdAt: z.string().optional(),
  }),
  cycleRevert: z.object({
    id,
    cadenceId: id.optional(),
    number: z.number().int().optional(),
    name: z.string().nullable().optional(),
    goal: z.string().nullable().optional(),
    startOn: isoDate.optional(),
    endOn: isoDate.optional(),
    closeAt: z.string().optional(),
    closedAt: z.string().nullable().optional(),
    rolledOut: z.array(z.object({ id, points: z.number() })).nullable().optional(),
    capacity: z.record(z.string(), z.number()).nullable().optional(),
    closedStats: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  projectSetWorkflow: z.object({
    id,
    statuses: z.array(statusIn).min(2).max(20).describe('The whole workflow in board order: at least one todo and one done status'),
    remap: z.record(z.string(), id).optional().describe('Removed status id → the status its tasks move to; default: the first of the same category'),
  }),
  projectDuplicate: z.object({ id, newId: id.optional() }),
  projectRevert: z.object({
    id,
    key: projectKey.optional(),
    name: z.string().trim().min(1).max(80).optional(),
    color: hue.optional(),
    isPrivate: z.boolean().optional(),
    memberIds: projectPeople.optional(),
    archived: z.boolean().optional(),
    development: z.boolean().optional(),
    cadenceId: id.nullable().optional(),
    statuses: z
      .array(statusIn.extend({ id }))
      .min(1)
      .max(20)
      .optional(),
  }),
  taskCreate: z.object({
    id: id.optional().describe('Client-generated id for optimistic UI; omit to let the server create one'),
    title: title.describe('What needs to be done'),
    projectId: id.nullish().describe('Project id; no project = private task, visible to its creator and assignee only'),
    parentId: id.nullish().describe('Parent task id — makes this a subtask (it lives in the parent’s project)'),
    ...optional(taskFields),
    newLabels: z.array(z.string().trim().min(1).max(40)).max(20).optional().describe('Label names to attach, created when missing'),
    source: z.enum(['ui', 'template', 'recurrence', 'import']).optional(),
    fromTemplate: id.optional(),
    sourceMessageId: id.optional().describe('The message this task is created from: the task links to it and its card shows under it'),
  }),
  taskUpdate: z.object({
    id,
    title: title.optional(),
    projectId: id.nullish().describe('Move a top-level task (with its subtasks) to another project; null = no project (private)'),
    parentId: id.nullish().describe('New parent in the same project; null = top level'),
    category: z.enum(CATEGORIES).optional().describe('Move to the first status of this category (alternative to statusId)'),
    watcherIds: people.optional(),
    ...optional(taskFields),
    addLabelIds: taskFields.labelIds.optional().describe('Labels to add; the others stay (labelIds replaces them all)'),
    removeLabelIds: taskFields.labelIds.optional().describe('Labels to take off; the others stay'),
  }),
  taskCheck: z.object({
    id,
    text: z.string().max(20_000).describe('The checklist item: the text after `- [ ] `, exactly'),
    line: z.number().int().min(0).default(0).describe('Its line in the description, from 0: which one, when several have this text'),
    done: z.boolean().describe('true = tick, false = untick'),
  }),
  taskComplete: z.object({
    id,
    done: z.boolean().describe('true = mark done, false = reopen'),
    today: isoDate.optional().describe('The person’s calendar day, YYYY-MM-DD'),
  }),
  byId: z.object({ id }),
  taskDuplicate: z.object({ id, newId: id.optional() }),
  taskMarkDuplicate: z.object({ id, of: id.describe('The task this one duplicates') }),
  taskFollow: z.object({ id, on: z.boolean().describe('true = follow, false = stop following') }),
  dependency: z.object({ from: id.describe('The task that blocks / relates / duplicates'), to: id, type: z.enum(DEP_TYPES) }),
  labelCreate: z.object({ id: id.optional(), name: z.string().trim().min(1).max(40), color: hue.optional() }),
  labelUpdate: z.object({ id, name: z.string().trim().min(1).max(40).optional(), color: hue.optional() }),
  activity: z.object({ taskId: id }),
  taskSkip: z.object({
    id,
    today: isoDate.optional().describe('The person’s calendar day, YYYY-MM-DD'),
  }),
  reminderCreate: z.object({
    id: id.optional(),
    taskId: id.describe('The task to be reminded of'),
    remindAt: z.iso.datetime({ offset: true }).describe('When, an ISO instant with a zone, e.g. 2026-10-01T09:00:00+03:00'),
  }),
  templateCreate: z.object({
    id: id.optional(),
    fromTaskId: id.describe('The task (with its subtasks) to save as a template'),
    name: templateFields.name,
  }),
  templateUpdate: z.object({ id, ...optional(templateFields) }),
  templateApply: z.object({
    id,
    newId: id.optional().describe('Client-generated id of the task it makes'),
    overrides: z
      .object({
        projectId: id.nullable().optional().describe('Project of the new task; null = none (private); omitted = the template’s'),
        title: title.optional().describe('Title instead of the template’s'),
        startOn: isoDate.nullable().optional().describe('When, YYYY-MM-DD'),
        dueOn: isoDate.nullable().optional().describe('Deadline, YYYY-MM-DD'),
      })
      .optional(),
  }),
  viewCreate: z.object({
    id: id.optional(),
    ...viewFields,
    layout: viewFields.layout.default('list'),
    query: taskQuery.default({}),
    groupBy: viewFields.groupBy.default('none'),
    sortBy: viewFields.sortBy.default('manual'),
    board: boardOpts.nullish(),
    cycleBoard: boardOpts.nullish(),
    sharedProjectId: id.nullish().describe('Share with the people of this project; omit = only me'),
  }),
  viewUpdate: z.object({ id, ...optional(viewFields) }),
  baselineTake: z.object({
    id: id.optional(),
    scope: z.string().regex(BASELINE_SCOPE, 'project:<id> or view:<id>').describe('Whose plan: project:<project id> or view:<saved view id>'),
    taskIds: z.array(id).max(2000).describe('Tasks of the scope whose dates are kept (the server reads their dates; tasks without dates are skipped)'),
  }),
  /** no input: the Trash query and the system commands of jobs */
  none: z.object({}),
  taskMessage: z.object({ taskId: id.describe('The task'), messageId: id.describe('A message of a conversation you can read') }),
};

/** Keys of the task snapshot = input keys of `tasks.task.revert` (the core's undo fills them from the earlier snapshot). */
export const TASK_SNAPSHOT_KEYS = [
  'title',
  'key',
  'aliases',
  'description',
  'projectId',
  'parentId',
  'statusId',
  'category',
  'priority',
  'assigneeId',
  'createdBy',
  'watcherIds',
  'labelIds',
  'deps',
  'startOn',
  'startTime',
  'dueOn',
  'recurrence',
  'recurFromCompletion',
  'repeatOf',
  'occurrence',
  'milestone',
  'rank',
  'completedAt',
  'createdAt',
  'source',
  'fromTemplate',
  'type',
  'estimate',
  'cycleId',
  'cycleAt',
  'rolloverCount',
  'linked',
] as const satisfies ReadonlyArray<keyof TaskData>;

/** `tasks.task.revert`: the whole snapshot, written back verbatim (undo only). */
export const taskRevert = z.object({
  id,
  title: z.string().optional(),
  key: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  description: z.string().optional(),
  projectId: id.nullable().optional(),
  parentId: id.nullable().optional(),
  statusId: id.optional(),
  category: z.enum(CATEGORIES).optional(),
  priority: z.enum(PRIORITIES).nullable().optional(),
  assigneeId: id.nullable().optional(),
  createdBy: id.optional(),
  watcherIds: z.array(id).optional(),
  labelIds: z.array(id).optional(),
  deps: z.array(z.object({ type: z.enum(DEP_TYPES), taskId: id })).optional(),
  startOn: isoDate.nullable().optional(),
  startTime: z.string().nullable().optional(),
  dueOn: isoDate.nullable().optional(),
  recurrence: z.string().nullable().optional(),
  recurFromCompletion: z.boolean().optional(),
  repeatOf: id.nullable().optional(),
  occurrence: z.number().int().nullable().optional(),
  milestone: z.boolean().optional(),
  rank: z.string().optional(),
  completedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  source: z.enum(TASK_SOURCES).optional(),
  fromTemplate: id.nullable().optional(),
  type: z.enum(TASK_TYPES).nullable().optional(),
  estimate: z.number().int().nullable().optional(),
  cycleId: id.nullable().optional(),
  cycleAt: isoDate.nullable().optional(),
  rolloverCount: z.number().int().optional(),
  linked: z.array(z.object({ messageId: id, addedBy: id, at: z.string() })).optional(),
});

export const isOpenCategory = (c: StatusCategory) => c === 'todo' || c === 'doing';

/**
 * The module's inbox items (ADR 0018 §3, D28): one section “Tasks” of the group `tasks` (the client's `inboxSections`).
 * reminder — a reminder of mine went off; unblocked — the last open blocker of a task of mine closed (withdrawn when it
 * reopens); digest — my deadlines of tomorrow, once a day in my time zone.
 */
export const INBOX_SECTION = 'tasks';
export const INBOX_KINDS = { reminder: 'tasks.reminder', unblocked: 'tasks.unblocked', digest: 'tasks.digest' } as const;
