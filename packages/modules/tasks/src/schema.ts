/**
 * tasks — Drizzle schema, the single source of the module's DDL (principle 12, ADR 0016 §5).
 * `pnpm migrations gen tasks <name>` turns a change here into the next up-migration; tenant_id, FORCE RLS and
 * grants are not declared here — the core runner applies them to every table of mod_tasks (ADR 0008).
 *
 * Task model v1 (ADR 0013, 0015;  §1). Every table carries tenant_id. Tables whose
 * commands come in later lanes (cadence, cycle) exist already. 0002 (L5a-2): reminder.deleted_at, one next occurrence
 * per occurrence, the Trash index. 0005 (T1): messages linked to a task as context, the day of each person's deadline digest,
 * the source `event` (a task another module asked for, D35).
 */
import { sql } from 'drizzle-orm';
import { boolean, check, date, index, integer, jsonb, pgSchema, primaryKey, smallint, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { DepType, Priority, StatusCategory, TaskSource, TaskType } from './shared.ts';

const s = pgSchema('mod_tasks');
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });
const day = (name: string) => date(name, { mode: 'string' });
const tenant = () => uuid('tenant_id').notNull();

/** A rhythm of cycles (ADR 0015 §2). Commands — L5d. */
export const cadence = s.table(
  'cadence',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    weeks: smallint().notNull().default(2),
    startDay: smallint('start_day').notNull().default(1),
    cooldownWeeks: smallint('cooldown_weeks').notNull().default(0),
    ahead: smallint().notNull().default(2),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('cadence_weeks_check', sql`${t.weeks} between 1 and 4`),
    check('cadence_start_day_check', sql`${t.startDay} between 0 and 6`),
    check('cadence_cooldown_check', sql`${t.cooldownWeeks} between 0 and 1`),
    check('cadence_ahead_check', sql`${t.ahead} between 1 and 4`),
  ],
);

/** One cycle — an object of the graph (ADR 0015 §2); `closed_stats` is frozen when it closes (D18). Commands — L5d. */
export const cycle = s.table(
  'cycle',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    cadenceId: uuid('cadence_id')
      .notNull()
      .references(() => cadence.id, { onDelete: 'cascade', name: 'cycle_cadence_id_fkey' }),
    number: integer().notNull(),
    startOn: day('start_on').notNull(),
    endOn: day('end_on').notNull(),
    closeAt: at('close_at').notNull(),
    name: text(),
    goal: text(),
    closedAt: at('closed_at'),
    rolledOut: jsonb('rolled_out'),
    capacity: jsonb(),
    closedStats: jsonb('closed_stats'),
  },
  (t) => [uniqueIndex('cycle_cadence_number').on(t.cadenceId, t.number), check('cycle_dates_check', sql`${t.endOn} > ${t.startOn}`)],
);

export const project = s.table(
  'project',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    key: text().notNull(),
    name: text().notNull(),
    /** hue 0–359 */
    color: integer().notNull().default(220),
    isPrivate: boolean('is_private').notNull().default(false),
    /** development mode (ADR 0015 §1): type, estimate, cycles */
    development: boolean().notNull().default(false),
    cadenceId: uuid('cadence_id').references(() => cadence.id, { onDelete: 'set null', name: 'project_cadence_id_fkey' }),
    /** the N of the next KEY-N, taken under the row lock (`update … returning`) */
    nextNumber: integer('next_number').notNull().default(1),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    archivedAt: at('archived_at'),
    deletedAt: at('deleted_at'),
  },
  (t) => [
    uniqueIndex('project_tenant_key').on(t.tenantId, t.key),
    check('project_key_check', sql`${t.key} ~ '^[A-Z][A-Z0-9]{1,5}$'`),
    check('project_color_check', sql`${t.color} between 0 and 359`),
    check('project_next_number_check', sql`${t.nextNumber} > 0`),
  ],
);

/** Members of a private project (D13). A public project has none: the whole space sees it. */
export const projectMember = s.table(
  'project_member',
  {
    tenantId: tenant(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id, { onDelete: 'cascade', name: 'project_member_project_id_fkey' }),
    personId: uuid('person_id').notNull(),
  },
  (t) => [primaryKey({ name: 'project_member_pkey', columns: [t.projectId, t.personId] })],
);

/**
 * A status of a workflow (T4). `project_id` null = the fixed workflow of tasks without a project (one per category,
 * created on first use). `archived_at` = removed from the workflow — kept, so an undo of setWorkflow can bring it back.
 */
export const status = s.table(
  'status',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'cascade', name: 'status_project_id_fkey' }),
    name: text().notNull(),
    category: text().$type<StatusCategory>().notNull(),
    position: integer().notNull().default(0),
    wipLimit: integer('wip_limit'),
    archivedAt: at('archived_at'),
  },
  (t) => [
    index('status_project').on(t.tenantId, t.projectId),
    uniqueIndex('status_loose_category').on(t.tenantId, t.category).where(sql`project_id is null`),
    check('status_category_check', sql`${t.category} in ('todo', 'doing', 'done', 'cancelled')`),
    check('status_wip_limit_check', sql`${t.wipLimit} is null or ${t.wipLimit} > 0`),
  ],
);

/** The N of the next T-N (tasks without a project), per space. */
export const tenantCounter = s.table(
  'tenant_counter',
  {
    tenantId: uuid('tenant_id').primaryKey(),
    nextNumber: integer('next_number').notNull().default(1),
  },
  (t) => [check('tenant_counter_next_number_check', sql`${t.nextNumber} > 0`)],
);

export const label = s.table(
  'label',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    name: text().notNull(),
    color: integer().notNull().default(220),
    createdAt: at('created_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
  },
  (t) => [uniqueIndex('label_tenant_name').on(t.tenantId, sql`lower(${t.name})`), check('label_color_check', sql`${t.color} between 0 and 359`)],
);

export const template = s.table(
  'template',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    ownerId: uuid('owner_id').notNull(),
    name: text().notNull(),
    title: text().notNull(),
    description: text().notNull().default(''),
    priority: text().$type<Priority>(),
    labelIds: uuid('label_ids').array().notNull().default(sql`'{}'::uuid[]`),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'set null', name: 'template_project_id_fkey' }),
    subtasks: jsonb().notNull().default(sql`'[]'::jsonb`),
    createdAt: at('created_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
  },
  (t) => [index('template_owner').on(t.tenantId, t.ownerId), check('template_priority_check', sql`${t.priority} is null or ${t.priority} in ('urgent', 'high', 'medium', 'low')`)],
);

export const task = s.table(
  'task',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    /** human key KEY-N / T-N; changes when the task moves to another project, the old one stays an alias (ADR 0013 §4) */
    key: text().notNull(),
    projectId: uuid('project_id').references(() => project.id, { name: 'task_project_id_fkey' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => task.id, { onDelete: 'cascade', name: 'task_parent_id_fkey' }),
    title: text().notNull(),
    description: text().notNull().default(''),
    statusId: uuid('status_id')
      .notNull()
      .references(() => status.id, { name: 'task_status_id_fkey' }),
    /** null = no priority (D9) */
    priority: text().$type<Priority>(),
    assigneeId: uuid('assignee_id'),
    createdBy: uuid('created_by').notNull(),
    /** When */
    startOn: day('start_on'),
    startTime: text('start_time'),
    /** Deadline */
    dueOn: day('due_on'),
    /** RRULE subset: FREQ, INTERVAL, BYDAY, BYMONTHDAY, UNTIL, COUNT (domain/recurrence.ts) */
    recurrence: text(),
    recurFromCompletion: boolean('recur_from_completion').notNull().default(false),
    repeatOf: uuid('repeat_of').references((): AnyPgColumn => task.id, { onDelete: 'set null', name: 'task_repeat_of_fkey' }),
    occurrence: integer(),
    milestone: boolean().notNull().default(false),
    /** fractional index among siblings (domain/rank.ts) */
    rank: text().notNull(),
    completedAt: at('completed_at'),
    deletedAt: at('deleted_at'),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    source: text().$type<TaskSource>().notNull().default('ui'),
    fromTemplate: uuid('from_template').references(() => template.id, { onDelete: 'set null', name: 'task_from_template_fkey' }),
    /** The message it was created from (M2, [[mod-messenger]] «Размещение ≠ доступ»): an id of the graph, never its text. */
    sourceMessageId: uuid('source_message_id'),
    /* development projects (ADR 0015) */
    type: text().$type<TaskType>(),
    estimate: smallint(),
    cycleId: uuid('cycle_id').references(() => cycle.id, { onDelete: 'set null', name: 'task_cycle_id_fkey' }),
    cycleAt: day('cycle_at'),
    rolloverCount: integer('rollover_count').notNull().default(0),
  },
  (t) => [
    uniqueIndex('task_tenant_key').on(t.tenantId, t.key),
    index('task_tenant_project_live').on(t.tenantId, t.projectId).where(sql`deleted_at is null`),
    index('task_tenant_parent').on(t.tenantId, t.parentId),
    index('task_tenant_assignee').on(t.tenantId, t.assigneeId),
    /** one next occurrence per occurrence: completing twice (or undo + redo) never makes a second one */
    uniqueIndex('task_repeat_of').on(t.repeatOf),
    /** Trash and its purge job */
    index('task_deleted').on(t.tenantId, t.deletedAt).where(sql`deleted_at is not null`),
    index('task_cycle').on(t.cycleId),
    check('task_not_own_parent', sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
    check('task_priority_check', sql`${t.priority} is null or ${t.priority} in ('urgent', 'high', 'medium', 'low')`),
    check('task_start_time_check', sql`${t.startTime} is null or ${t.startTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check('task_source_check', sql`${t.source} in ('ui', 'api', 'ai', 'template', 'recurrence', 'import', 'event')`),
    check('task_type_check', sql`${t.type} is null or ${t.type} in ('epic', 'story', 'task', 'bug', 'spike')`),
    check('task_estimate_check', sql`${t.estimate} is null or ${t.estimate} in (1, 2, 3, 5, 8, 13)`),
    check('task_occurrence_check', sql`${t.occurrence} is null or ${t.occurrence} > 0`),
    check('task_rollover_check', sql`${t.rolloverCount} >= 0`),
  ],
);

/** Old keys of a task — links in messages never break (ADR 0013 §4). */
export const taskKeyAlias = s.table(
  'task_key_alias',
  {
    tenantId: tenant(),
    key: text().notNull(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'task_key_alias_task_id_fkey' }),
  },
  (t) => [primaryKey({ name: 'task_key_alias_pkey', columns: [t.tenantId, t.key] }), index('task_key_alias_task').on(t.taskId)],
);

export const taskLabel = s.table(
  'task_label',
  {
    tenantId: tenant(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'task_label_task_id_fkey' }),
    labelId: uuid('label_id')
      .notNull()
      .references(() => label.id, { onDelete: 'cascade', name: 'task_label_label_id_fkey' }),
  },
  (t) => [primaryKey({ name: 'task_label_pkey', columns: [t.taskId, t.labelId] }), index('task_label_label').on(t.labelId)],
);

export const taskWatcher = s.table(
  'task_watcher',
  {
    tenantId: tenant(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'task_watcher_task_id_fkey' }),
    personId: uuid('person_id').notNull(),
  },
  (t) => [primaryKey({ name: 'task_watcher_pkey', columns: [t.taskId, t.personId] })],
);

/** `from_task` blocks / relates to / is a duplicate of `to_task` (D1–D3). */
export const dependency = s.table(
  'dependency',
  {
    tenantId: tenant(),
    fromTask: uuid('from_task')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'dependency_from_task_fkey' }),
    toTask: uuid('to_task')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'dependency_to_task_fkey' }),
    type: text().$type<DepType>().notNull(),
  },
  (t) => [
    primaryKey({ name: 'dependency_pkey', columns: [t.fromTask, t.toTask, t.type] }),
    index('dependency_to').on(t.toTask),
    check('dependency_type_check', sql`${t.type} in ('blocks', 'relates', 'duplicate')`),
    check('dependency_not_self', sql`${t.fromTask} <> ${t.toTask}`),
  ],
);

/** "Remind me" — per person (R6). `fired_at` — set by the job `remind`; `deleted_at` — delete / restore (undo). */
export const reminder = s.table(
  'reminder',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'reminder_task_id_fkey' }),
    personId: uuid('person_id').notNull(),
    remindAt: at('remind_at').notNull(),
    firedAt: at('fired_at'),
    deletedAt: at('deleted_at'),
  },
  (t) => [index('reminder_due').on(t.remindAt).where(sql`fired_at is null and deleted_at is null`), index('reminder_task').on(t.taskId)],
);

/** A saved view (ADR 0013 §3): personal, or shared with a project. */
export const taskView = s.table(
  'task_view',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    ownerId: uuid('owner_id').notNull(),
    sharedProjectId: uuid('shared_project_id').references(() => project.id, { onDelete: 'set null', name: 'task_view_shared_project_id_fkey' }),
    name: text().notNull(),
    scope: text().notNull(),
    layout: text().notNull().default('list'),
    query: jsonb().notNull().default(sql`'{}'::jsonb`),
    groupBy: text('group_by').notNull().default('none'),
    sortBy: text('sort_by').notNull().default('manual'),
    board: jsonb(),
    cycleBoard: jsonb('cycle_board'),
    createdAt: at('created_at').notNull().defaultNow(),
    deletedAt: at('deleted_at'),
  },
  (t) => [index('task_view_owner').on(t.tenantId, t.ownerId), check('task_view_layout_check', sql`${t.layout} in ('list', 'board', 'calendar', 'gantt', 'cycle')`)],
);

/**
 * A kept plan of a Gantt (L5c, “Keep the plan”): the dates of a scope's tasks when it was taken — `scope` is
 * `project:<id>` or `view:<id>`, `dates` task id → [When, Deadline]. One live per scope; taking a new one soft-deletes
 * the old in the same command (the undo brings it back). Migration 0003.
 */
export const baseline = s.table(
  'baseline',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    scope: text().notNull(),
    takenAt: at('taken_at').notNull().defaultNow(),
    takenBy: uuid('taken_by').notNull(),
    dates: jsonb().notNull().default(sql`'{}'::jsonb`),
    deletedAt: at('deleted_at'),
  },
  (t) => [uniqueIndex('baseline_scope').on(t.tenantId, t.scope).where(sql`deleted_at is null`)],
);

/** History of a task until the core timeline (S1): the feed of the full view, the trace of cycle rollovers, time in status. */
export const activity = s.table(
  'activity',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'activity_task_id_fkey' }),
    at: at('at').notNull().defaultNow(),
    actorId: uuid('actor_id'),
    via: text().notNull().default('user'),
    kind: text().notNull(),
    payload: jsonb().notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [index('activity_task').on(t.taskId, t.at), check('activity_via_check', sql`${t.via} in ('user', 'ai', 'recurrence', 'template', 'cycle', 'system')`)],
);

/**
 * Messages linked to a task as context (T1, prototype “Linked context”): a message dropped on the task. The graph carries the
 * same link (`core.related {kind: 'source'}` task → message, seen by whoever sees both ends); this row is the task's own
 * list, so a reader of the task who may not read the message still learns that there is one — “a message in a private
 * channel”, without its text ([[mod-messenger]] «Размещение ≠ доступ»). Only the id of the message, never its text.
 */
export const taskMessage = s.table(
  'task_message',
  {
    tenantId: tenant(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade', name: 'task_message_task_id_fkey' }),
    messageId: uuid('message_id').notNull(),
    addedBy: uuid('added_by').notNull(),
    addedAt: at('added_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'task_message_pkey', columns: [t.taskId, t.messageId] })],
);

/**
 * The deadline digest (T1, D19): the local day on which a person's digest last ran — once a day in their time zone, whatever
 * the ticks of the job `digest` (ADR 0017 §1: idempotent over the data).
 */
export const digestDay = s.table(
  'digest_day',
  {
    tenantId: tenant(),
    personId: uuid('person_id').notNull(),
    day: day('day').notNull(),
  },
  (t) => [primaryKey({ name: 'digest_day_pkey', columns: [t.tenantId, t.personId] })],
);
