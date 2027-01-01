/**
 * tasks — server-side data access shared by the commands: row loaders, workflows, keys, activity, and the publisher
 * that turns rows into graph snapshots (`ctx.entity`). Every write still happens inside a command handler (ADR 0003);
 * nothing here runs outside one.
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { KolesError, type CommandContext, type EntityChange } from '@koles/core';
import { activity, baseline, cadence, cycle, dependency, label, project, projectMember, reminder, status, task, taskKeyAlias, taskLabel, taskMessage, taskView, taskWatcher, template, tenantCounter } from './schema.ts';
import {
  BASELINE,
  CADENCE,
  CYCLE,
  LABEL,
  PROJECT,
  REMINDER,
  TASK,
  TEMPLATE,
  VIEW,
  type BaselineData,
  type BoardOpts,
  type LinkedMessage,
  type CadenceData,
  type CycleData,
  type LabelData,
  type ProjectData,
  type ReminderData,
  type StatusCategory,
  type TaskData,
  type TaskDep,
  type TaskQuery,
  type TemplateData,
  type TemplateSubtask,
  type ViewData,
} from './shared.ts';
import type { ClosedStats, CycleLike, RolledOut } from './domain/cycles.ts';
import { dayIn } from './domain/dates.ts';
import { formatKey, LOOSE_KEY } from './domain/keys.ts';
import { rankAfter } from './domain/rank.ts';
import { projectAudience, taskAudience, type VisibleProject, type VisibleTask } from './domain/visibility.ts';
import { isOpenCategory } from './domain/workflow.ts';

export type TaskRow = typeof task.$inferSelect;
export type ProjectRow = typeof project.$inferSelect;
export type StatusRow = typeof status.$inferSelect;
export type LabelRow = typeof label.$inferSelect;
export type CadenceRow = typeof cadence.$inferSelect;
export type CycleRow = typeof cycle.$inferSelect;
type Db = NodePgDatabase;

/* ---------------------------------------------------------------- errors */

export const badInput = (m: string) => new KolesError('bad_input', m);
export const notFound = (what = 'task') => new KolesError('not_found', `${what} not found`);
export const conflict = (m: string) => new KolesError('conflict', m);
export const forbidden = (m: string) => new KolesError('forbidden', m);

export const nowIso = () => new Date().toISOString();

/** "Today" of the actor: the day the client sent, else the calendar day in their time zone (ADR 0017 §2; the system — UTC). */
export async function todayOf(ctx: CommandContext, given?: string): Promise<string> {
  return given ?? dayIn(await ctx.timeZoneOf(ctx.actorId));
}

/* ---------------------------------------------------------------- raw SQL helpers */

export async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return (await db.execute(q)).rows as T[];
}
/** A uuid[] bind parameter (drizzle would otherwise spread an array into a list). */
export const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;

/* ---------------------------------------------------------------- loaders */

/**
 * `lock` — for a command that writes back what it derives from the row (dates, a checklist line, a status): the row as the
 * last commit left it, held until this command commits. Without it, two people changing different things of one task at
 * the same moment read the same row, and the second writes the first one's change away.
 */
export async function taskRow(ctx: CommandContext, id: string, opts: { deleted?: boolean; lock?: boolean } = {}): Promise<TaskRow> {
  const q = ctx.db.select().from(task).where(eq(task.id, id));
  const [r] = await (opts.lock ? q.for('no key update') : q);
  if (!r || (!opts.deleted && r.deletedAt)) throw notFound();
  return r;
}

export async function projectRow(ctx: CommandContext, id: string, opts: { deleted?: boolean } = {}): Promise<ProjectRow> {
  const [r] = await ctx.db.select().from(project).where(eq(project.id, id));
  if (!r || (!opts.deleted && r.deletedAt)) throw notFound('project');
  return r;
}

export async function membersOf(db: Db, projectId: string): Promise<string[]> {
  return (await db.select({ p: projectMember.personId }).from(projectMember).where(eq(projectMember.projectId, projectId))).map((r) => r.p).toSorted();
}

/** Deeper than any tree the hierarchy rules allow (domain/tree.ts): the recursive reads stop here even over a broken tree. */
const TREE_READ_DEPTH = 16;

/** Live ids of the subtree under `id` (not including it), parents before children. `deleted`: include trashed ones. */
export async function descendantIds(db: Db, id: string, opts: { deleted?: boolean; deletedAt?: string } = {}): Promise<string[]> {
  const filter = opts.deletedAt !== undefined ? sql`and t.deleted_at = ${opts.deletedAt}` : opts.deleted ? sql`` : sql`and t.deleted_at is null`;
  const all = await rows<{ id: string; depth: number }>(
    db,
    sql`with recursive d(id, depth) as (
          select t.id, 1 from mod_tasks.task t where t.parent_id = ${id} ${filter}
          union all
          select t.id, d.depth + 1 from mod_tasks.task t join d on t.parent_id = d.id where d.depth < ${TREE_READ_DEPTH} ${filter})
        select id, depth from d order by depth`,
  );
  return [...new Set(all.map((x) => x.id))];
}

/**
 * Tasks in tree order (parents before children; the given order kept within a level). The Publisher journals in this
 * order when a command republishes many tasks at once: the undo reverts in reverse — children before their parent — and a
 * task's revert republishes its subtree, so a child reverted after its parent would read as "changed after it was
 * applied". Rank order is not enough: a subtask shares rank `a0` with its parent and the tie falls either way.
 */
export async function treeOrder(db: Db, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const depth = await rows<{ id: string; depth: number }>(
    db,
    sql`with recursive up(id, anc, depth) as (
          select id, parent_id, 1 from mod_tasks.task where id = any(${uuids(ids)})
          union all select up.id, t.parent_id, up.depth + 1 from mod_tasks.task t join up on t.id = up.anc where up.depth < ${TREE_READ_DEPTH})
        select id, count(anc)::int as depth from up group by id`,
  );
  const d = new Map(depth.map((r) => [r.id, r.depth]));
  return ids.toSorted((a, b) => (d.get(a) ?? 0) - (d.get(b) ?? 0));
}

/** The tree node fields the hierarchy rules need, for every live task in the trees that contain `ids`. */
export async function treesOf(db: Db, ids: readonly string[]) {
  return rows<{ id: string; parentId: string | null; type: TaskData['type'] }>(
    db,
    sql`with recursive up(id, parent_id) as (
          select id, parent_id from mod_tasks.task where id = any(${uuids(ids)})
          union select t.id, t.parent_id from mod_tasks.task t join up on t.id = up.parent_id),
        down(id) as (
          select id from up where parent_id is null
          union select t.id from mod_tasks.task t join down on t.parent_id = down.id where t.deleted_at is null)
        select t.id, t.parent_id as "parentId", t.type from mod_tasks.task t where t.id in (select id from down)`,
  );
}

/* ---------------------------------------------------------------- workflows */

/** The fixed workflow of tasks without a project, created on first use (one status per category). */
async function looseWorkflow(ctx: CommandContext): Promise<StatusRow[]> {
  const read = () => ctx.db.select().from(status).where(isNull(status.projectId)).orderBy(asc(status.position));
  const have = await read();
  if (have.length) return have;
  const rowsIn = (
    [
      ['To do', 'todo'],
      ['Done', 'done'],
      ['Cancelled', 'cancelled'],
    ] as const
  ).map(([name, category], position) => ({ id: randomUUID(), tenantId: ctx.tenantId, projectId: null, name, category, position }));
  await ctx.db.insert(status).values(rowsIn).onConflictDoNothing();
  return read();
}

/** The active statuses of a workflow in board order (`archived`: removed ones too). */
export async function workflowOf(ctx: CommandContext, projectId: string | null, opts: { archived?: boolean } = {}): Promise<StatusRow[]> {
  if (!projectId) return looseWorkflow(ctx);
  return ctx.db
    .select()
    .from(status)
    .where(and(eq(status.projectId, projectId), opts.archived ? undefined : isNull(status.archivedAt)))
    .orderBy(asc(status.position));
}

export async function statusRow(ctx: CommandContext, id: string): Promise<StatusRow> {
  const [s] = await ctx.db.select().from(status).where(eq(status.id, id));
  if (!s) throw notFound('status');
  return s;
}

/* ---------------------------------------------------------------- keys and ranks */

/** The next KEY-N of a project (under the project row's lock) or T-N of the space. */
export async function allocateKey(ctx: CommandContext, p: Pick<ProjectRow, 'id' | 'key'> | null): Promise<string> {
  if (p) {
    const [r] = await rows<{ n: number }>(ctx.db, sql`update mod_tasks.project set next_number = next_number + 1 where id = ${p.id} returning next_number - 1 as n`);
    return formatKey(p.key, r!.n);
  }
  const [r] = await rows<{ n: number }>(
    ctx.db,
    sql`insert into mod_tasks.tenant_counter (tenant_id, next_number) values (${ctx.tenantId}, 2)
        on conflict (tenant_id) do update set next_number = ${tenantCounter.nextNumber} + 1 returning next_number - 1 as n`,
  );
  return formatKey(LOOSE_KEY, r!.n);
}

/** A rank after the last live sibling (same project and parent). */
export async function rankAtEnd(ctx: CommandContext, projectId: string | null, parentId: string | null): Promise<string> {
  const [r] = await rows<{ rank: string | null }>(
    ctx.db,
    sql`select max(rank collate "C") as rank from mod_tasks.task
        where project_id is not distinct from ${projectId}::uuid and parent_id is not distinct from ${parentId}::uuid and deleted_at is null`,
  );
  return rankAfter(r?.rank ?? null);
}

/* ---------------------------------------------------------------- relations */

export async function setWatchers(ctx: CommandContext, taskId: string, people: readonly string[]) {
  await ctx.db.delete(taskWatcher).where(eq(taskWatcher.taskId, taskId));
  const uniq = [...new Set(people)];
  if (uniq.length) await ctx.db.insert(taskWatcher).values(uniq.map((personId) => ({ tenantId: ctx.tenantId, taskId, personId })));
}

export async function addWatchers(ctx: CommandContext, taskId: string, people: ReadonlyArray<string | null | undefined>) {
  const uniq = [...new Set(people.filter((x): x is string => !!x))];
  if (uniq.length) await ctx.db.insert(taskWatcher).values(uniq.map((personId) => ({ tenantId: ctx.tenantId, taskId, personId }))).onConflictDoNothing();
}

/** As many labels as one request may set. */
const LABELS_MAX = 50;

/** The labels of a task after `add` and `remove`. */
export async function labelsWith(ctx: CommandContext, taskId: string, add: readonly string[], remove: readonly string[]): Promise<string[]> {
  const have = (await ctx.db.select({ id: taskLabel.labelId }).from(taskLabel).where(eq(taskLabel.taskId, taskId))).map((r) => r.id);
  const next = [...new Set([...have, ...add])].filter((x) => !remove.includes(x));
  if (next.length > LABELS_MAX && next.length > have.length) throw badInput(`a task has at most ${LABELS_MAX} labels`);
  return next;
}

/** Replace a task's labels; returns what changed (the activity names it). */
export async function setLabels(ctx: CommandContext, taskId: string, labelIds: readonly string[]): Promise<{ added: string[]; removed: string[] }> {
  const before = (await ctx.db.select({ id: taskLabel.labelId }).from(taskLabel).where(eq(taskLabel.taskId, taskId))).map((r) => r.id);
  await ctx.db.delete(taskLabel).where(eq(taskLabel.taskId, taskId));
  const uniq = [...new Set(labelIds)];
  if (uniq.length) await ctx.db.insert(taskLabel).values(uniq.map((labelId) => ({ tenantId: ctx.tenantId, taskId, labelId })));
  return { added: uniq.filter((x) => !before.includes(x)), removed: before.filter((x) => !uniq.includes(x)) };
}

/** Label ids must name live labels of the space. */
export async function liveLabels(ctx: CommandContext, ids: readonly string[]) {
  if (!ids.length) return;
  const found = await ctx.db
    .select({ id: label.id })
    .from(label)
    .where(and(inArray(label.id, [...ids]), isNull(label.deletedAt)));
  if (found.length !== new Set(ids).size) throw badInput('unknown label');
}

export async function setAliases(ctx: CommandContext, taskId: string, keys: readonly string[]) {
  await ctx.db.delete(taskKeyAlias).where(eq(taskKeyAlias.taskId, taskId));
  const uniq = [...new Set(keys)];
  if (uniq.length) await ctx.db.insert(taskKeyAlias).values(uniq.map((key) => ({ tenantId: ctx.tenantId, taskId, key })));
}

export async function setDeps(ctx: CommandContext, taskId: string, deps: readonly TaskDep[]) {
  await ctx.db.delete(dependency).where(eq(dependency.fromTask, taskId));
  const uniq = [...new Map(deps.map((d) => [`${d.type}:${d.taskId}`, d])).values()];
  if (uniq.length) await ctx.db.insert(dependency).values(uniq.map((d) => ({ tenantId: ctx.tenantId, fromTask: taskId, toTask: d.taskId, type: d.type })));
}

/** Write back a task's linked messages (the undo of a link / an unlink): exactly these rows. */
export async function setLinked(ctx: CommandContext, taskId: string, linked: readonly LinkedMessage[]) {
  await ctx.db.delete(taskMessage).where(eq(taskMessage.taskId, taskId));
  const uniq = [...new Map(linked.map((l) => [l.messageId, l])).values()];
  if (uniq.length) await ctx.db.insert(taskMessage).values(uniq.map((l) => ({ tenantId: ctx.tenantId, taskId, messageId: l.messageId, addedBy: l.addedBy, addedAt: new Date(l.at).toISOString() })));
}

/* ---------------------------------------------------------------- activity */

export type Via = 'user' | 'ai' | 'recurrence' | 'template' | 'cycle' | 'system';

export const viaOf = (ctx: CommandContext, override?: Via): Via => override ?? (ctx.source === 'ai' ? 'ai' : ctx.source === 'system' || ctx.source === 'event' ? 'system' : 'user');

export async function logActivity(ctx: CommandContext, taskId: string, kind: string, payload: Record<string, unknown> = {}, via?: Via) {
  await ctx.db.insert(activity).values({ id: randomUUID(), tenantId: ctx.tenantId, taskId, actorId: ctx.actorId, via: viaOf(ctx, via), kind, payload });
}

/* ---------------------------------------------------------------- snapshots */

function group<T>(xs: T[], k: (x: T) => string) {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(k(x), [...(m.get(k(x)) ?? []), x]);
  return m;
}

const sortDeps = (d: TaskDep[]) => d.toSorted((a, b) => (a.type + a.taskId).localeCompare(b.type + b.taskId));

/** Graph snapshots of tasks, built from the module's rows (plus the ancestors and projects the audience needs). */
export async function taskSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  const list = [...new Set(ids)];
  const taskRows = await db.select().from(task).where(inArray(task.id, list));
  const chain = await rows<VisibleTask>(
    db,
    sql`with recursive up as (
          select id, parent_id, project_id, created_by, assignee_id from mod_tasks.task where id = any(${uuids(list)})
          union select t.id, t.parent_id, t.project_id, t.created_by, t.assignee_id from mod_tasks.task t join up on t.id = up.parent_id)
        select id, parent_id as "parentId", project_id as "projectId", created_by as "createdBy", assignee_id as "assigneeId" from up`,
  );
  const vis = new Map(chain.map((t) => [t.id, t]));
  const projectIds = [...new Set(chain.map((t) => t.projectId).filter((x): x is string => !!x))];
  const projects = new Map<string, VisibleProject>();
  if (projectIds.length) {
    const ps = await db.select({ id: project.id, isPrivate: project.isPrivate }).from(project).where(inArray(project.id, projectIds));
    const ms = await db.select().from(projectMember).where(inArray(projectMember.projectId, projectIds));
    for (const p of ps) projects.set(p.id, { isPrivate: p.isPrivate, memberIds: ms.filter((m) => m.projectId === p.id).map((m) => m.personId) });
  }
  const statusIds = [...new Set(taskRows.map((t) => t.statusId))];
  const cats = new Map((await db.select({ id: status.id, category: status.category }).from(status).where(inArray(status.id, statusIds))).map((s) => [s.id, s.category]));
  const aliases = group(await db.select().from(taskKeyAlias).where(inArray(taskKeyAlias.taskId, list)), (a) => a.taskId);
  const watchers = group(await db.select().from(taskWatcher).where(inArray(taskWatcher.taskId, list)), (w) => w.taskId);
  const labels = group(await db.select().from(taskLabel).where(inArray(taskLabel.taskId, list)), (l) => l.taskId);
  const deps = group(await db.select().from(dependency).where(inArray(dependency.fromTask, list)), (d) => d.fromTask);
  const linked = group(await db.select().from(taskMessage).where(inArray(taskMessage.taskId, list)), (l) => l.taskId);

  for (const r of taskRows) {
    const category: StatusCategory = cats.get(r.statusId) ?? 'todo';
    const oldKeys = (aliases.get(r.id) ?? []).map((a) => a.key).toSorted();
    const data: TaskData = {
      title: r.title,
      key: r.key,
      aliases: oldKeys,
      description: r.description,
      projectId: r.projectId,
      parentId: r.parentId,
      statusId: r.statusId,
      category,
      priority: r.priority,
      assigneeId: r.assigneeId,
      createdBy: r.createdBy,
      watcherIds: (watchers.get(r.id) ?? []).map((w) => w.personId).toSorted(),
      labelIds: (labels.get(r.id) ?? []).map((l) => l.labelId).toSorted(),
      deps: sortDeps((deps.get(r.id) ?? []).map((d) => ({ type: d.type, taskId: d.toTask }))),
      startOn: r.startOn,
      startTime: r.startTime,
      dueOn: r.dueOn,
      recurrence: r.recurrence,
      recurFromCompletion: r.recurFromCompletion,
      repeatOf: r.repeatOf,
      occurrence: r.occurrence,
      milestone: r.milestone,
      rank: r.rank,
      completedAt: r.completedAt,
      createdAt: r.createdAt,
      source: r.source,
      fromTemplate: r.fromTemplate,
      sourceMessageId: r.sourceMessageId,
      linked: (linked.get(r.id) ?? [])
        .map((l) => ({ messageId: l.messageId, addedBy: l.addedBy, at: new Date(l.addedAt).toISOString() }))
        .toSorted((a, b) => a.at.localeCompare(b.at) || a.messageId.localeCompare(b.messageId)),
      type: r.type,
      estimate: r.estimate,
      cycleId: r.cycleId,
      cycleAt: r.cycleAt,
      rolloverCount: r.rolloverCount,
    };
    const audience = taskAudience(vis.get(r.id) ?? r, (id) => vis.get(id), (id) => projects.get(id));
    // the owner of a task (ADR 0018 §1: who answers for it) is its assignee, else who made it (`GET /v1/entities?owner=`)
    out.set(r.id, { id: r.id, type: TASK, title: r.title, state: isOpenCategory(category) ? 'open' : 'closed', audience, data: { ...data }, deleted: !!r.deletedAt, ownerId: r.assigneeId ?? r.createdBy });
  }
  return out;
}

export async function projectSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  const ps = await db.select().from(project).where(inArray(project.id, [...ids]));
  const ms = await db.select().from(projectMember).where(inArray(projectMember.projectId, [...ids]));
  const ss = await db
    .select()
    .from(status)
    .where(and(inArray(status.projectId, [...ids]), isNull(status.archivedAt)))
    .orderBy(asc(status.position));
  for (const p of ps) {
    const memberIds = ms.filter((m) => m.projectId === p.id).map((m) => m.personId).toSorted();
    const data: ProjectData = {
      key: p.key,
      name: p.name,
      color: p.color,
      isPrivate: p.isPrivate,
      memberIds,
      archived: !!p.archivedAt,
      development: p.development,
      cadenceId: p.cadenceId,
      statuses: ss.filter((s) => s.projectId === p.id).map((s) => ({ id: s.id, name: s.name, category: s.category, wipLimit: s.wipLimit })),
      createdBy: p.createdBy,
      createdAt: p.createdAt,
    };
    out.set(p.id, { id: p.id, type: PROJECT, title: p.name, state: p.archivedAt ? 'archived' : 'open', audience: projectAudience({ isPrivate: p.isPrivate, memberIds }), data: { ...data }, deleted: !!p.deletedAt });
  }
  return out;
}

export async function labelSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const l of await db.select().from(label).where(inArray(label.id, [...ids]))) {
    const data: LabelData = { name: l.name, color: l.color };
    out.set(l.id, { id: l.id, type: LABEL, title: l.name, state: 'open', audience: null, data: { ...data }, deleted: !!l.deletedAt });
  }
  return out;
}

/** Who sees what is shared with a project: its audience (null = the space), plus `owner` when the project is private. */
async function sharedAudience(db: Db, projectId: string | null, owner: string): Promise<string[] | null> {
  if (!projectId) return [owner];
  const [p] = await db.select({ isPrivate: project.isPrivate }).from(project).where(eq(project.id, projectId));
  if (!p) return [owner];
  const a = projectAudience({ isPrivate: p.isPrivate, memberIds: await membersOf(db, projectId) });
  return a === null ? null : [...new Set([...a, owner])].toSorted();
}

/** Reminders: only the person they are for sees them (in sync, search and the toast). */
export async function reminderSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const r of await db.select().from(reminder).where(inArray(reminder.id, [...ids]))) {
    const data: ReminderData = { taskId: r.taskId, personId: r.personId, remindAt: new Date(r.remindAt).toISOString(), firedAt: r.firedAt ? new Date(r.firedAt).toISOString() : null };
    out.set(r.id, { id: r.id, type: REMINDER, title: 'Reminder', state: r.firedAt ? 'closed' : 'open', audience: [r.personId], data: { ...data }, deleted: !!r.deletedAt });
  }
  return out;
}

/** Templates: the owner's, or shared with the people of their project. */
export async function templateSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const t of await db.select().from(template).where(inArray(template.id, [...ids]))) {
    const data: TemplateData = {
      name: t.name,
      title: t.title,
      description: t.description,
      priority: t.priority,
      labelIds: [...t.labelIds].toSorted(),
      projectId: t.projectId,
      subtasks: t.subtasks as TemplateSubtask[],
      ownerId: t.ownerId,
      createdAt: t.createdAt,
    };
    out.set(t.id, { id: t.id, type: TEMPLATE, title: t.name, state: 'open', audience: await sharedAudience(db, t.projectId, t.ownerId), data: { ...data }, deleted: !!t.deletedAt });
  }
  return out;
}

/** Saved views: the owner's, or shared with a project (ADR 0013 §3 — a view never widens rights, it is only a query). */
export async function viewSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const v of await db.select().from(taskView).where(inArray(taskView.id, [...ids]))) {
    const data: ViewData = {
      name: v.name,
      scope: v.scope,
      layout: v.layout as ViewData['layout'],
      query: v.query as TaskQuery,
      groupBy: v.groupBy as ViewData['groupBy'],
      sortBy: v.sortBy as ViewData['sortBy'],
      board: (v.board as BoardOpts | null) ?? null,
      cycleBoard: (v.cycleBoard as BoardOpts | null) ?? null,
      sharedProjectId: v.sharedProjectId,
      ownerId: v.ownerId,
      createdAt: v.createdAt,
    };
    out.set(v.id, { id: v.id, type: VIEW, title: v.name, state: 'open', audience: await sharedAudience(db, v.sharedProjectId, v.ownerId), data: { ...data }, deleted: !!v.deletedAt });
  }
  return out;
}

/**
 * Who sees a baseline: the people of its project (`project:<id>`), or of its saved view (`view:<id>` — the owner, or the
 * project it is shared with). A scope that is gone → the one who took it.
 */
export async function baselineAudience(db: Db, scope: string, takenBy: string): Promise<string[] | null> {
  const [kind, id] = scope.split(':') as [string, string];
  if (kind === 'project') {
    const [p] = await db.select({ isPrivate: project.isPrivate }).from(project).where(eq(project.id, id));
    return p ? projectAudience({ isPrivate: p.isPrivate, memberIds: await membersOf(db, id) }) : [takenBy];
  }
  const [v] = await db.select({ ownerId: taskView.ownerId, sharedProjectId: taskView.sharedProjectId }).from(taskView).where(eq(taskView.id, id));
  return v ? sharedAudience(db, v.sharedProjectId, v.ownerId) : [takenBy];
}

/** Baselines (L5c): seen by whoever sees their project / saved view. */
export async function baselineSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const b of await db.select().from(baseline).where(inArray(baseline.id, [...ids]))) {
    const data: BaselineData = { scope: b.scope, takenAt: new Date(b.takenAt).toISOString(), takenBy: b.takenBy, dates: b.dates as BaselineData['dates'] };
    out.set(b.id, { id: b.id, type: BASELINE, title: 'Kept plan (Gantt baseline)', state: 'open', audience: await baselineAudience(db, b.scope, b.takenBy), data: { ...data }, deleted: !!b.deletedAt });
  }
  return out;
}

/** Live baselines of a scope (`project:<id>` / `view:<id>`). */
export async function baselineIdsOf(db: Db, scope: string): Promise<string[]> {
  return (await db.select({ id: baseline.id }).from(baseline).where(and(eq(baseline.scope, scope), isNull(baseline.deletedAt)))).map((r) => r.id);
}

/* ---------------------------------------------------------------- cadences and cycles (L5d, ADR 0015 §2) */

const iso = (x: string | null) => (x ? new Date(x).toISOString() : null);

/** A cycle row as the domain (`domain/cycles.ts`) reads it: instants as ISO strings. */
export const cycleLike = (c: CycleRow): CycleLike => ({
  id: c.id,
  cadenceId: c.cadenceId,
  number: c.number,
  startOn: c.startOn,
  endOn: c.endOn,
  closeAt: iso(c.closeAt)!,
  name: c.name,
  goal: c.goal,
  closedAt: iso(c.closedAt),
  rolledOut: (c.rolledOut as RolledOut[] | null) ?? null,
  capacity: (c.capacity as Record<string, number> | null) ?? null,
  closedStats: (c.closedStats as ClosedStats | null) ?? null,
});

export async function cyclesOfCadences(db: Db, cadenceIds: readonly string[]): Promise<CycleLike[]> {
  if (!cadenceIds.length) return [];
  return (await db.select().from(cycle).where(inArray(cycle.cadenceId, [...cadenceIds])).orderBy(asc(cycle.number))).map(cycleLike);
}

/**
 * Who sees a rhythm and its cycles: the people of the projects that work in it (live ones) — the space when one of them is
 * public, else the members of the private ones; a rhythm no project uses any more — nobody.
 */
export async function cadenceAudience(db: Db, cadenceId: string): Promise<string[] | null> {
  const ps = await db
    .select({ id: project.id, isPrivate: project.isPrivate })
    .from(project)
    .where(and(eq(project.cadenceId, cadenceId), isNull(project.deletedAt)));
  if (ps.some((p) => !p.isPrivate)) return null;
  const people = new Set<string>();
  for (const p of ps) for (const m of await membersOf(db, p.id)) people.add(m);
  return [...people].toSorted();
}

export async function cadenceSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  for (const c of await db.select().from(cadence).where(inArray(cadence.id, [...ids]))) {
    const data: CadenceData = { weeks: c.weeks, startDay: c.startDay, cooldownWeeks: c.cooldownWeeks, ahead: c.ahead, createdAt: iso(c.createdAt)! };
    out.set(c.id, { id: c.id, type: CADENCE, title: `Cycles every ${c.weeks} week${c.weeks === 1 ? '' : 's'}`, state: 'open', audience: await cadenceAudience(db, c.id), data: { ...data } });
  }
  return out;
}

export async function cycleSnapshots(db: Db, ids: readonly string[]): Promise<Map<string, EntityChange>> {
  const out = new Map<string, EntityChange>();
  if (!ids.length) return out;
  const rowsIn = await db.select().from(cycle).where(inArray(cycle.id, [...ids]));
  const audiences = new Map<string, string[] | null>();
  for (const c of rowsIn) {
    if (!audiences.has(c.cadenceId)) audiences.set(c.cadenceId, await cadenceAudience(db, c.cadenceId));
    const l = cycleLike(c);
    const data: CycleData = { cadenceId: l.cadenceId, number: l.number, name: l.name ?? null, goal: l.goal ?? null, startOn: l.startOn, endOn: l.endOn, closeAt: l.closeAt, closedAt: l.closedAt ?? null, rolledOut: l.rolledOut ?? null, capacity: l.capacity ?? null, closedStats: l.closedStats ?? null };
    const title = c.name ? `Cycle ${c.number} · ${c.name}` : `Cycle ${c.number}`;
    out.set(c.id, { id: c.id, type: CYCLE, title, state: c.closedAt ? 'closed' : 'open', audience: audiences.get(c.cadenceId)!, data: { ...data } });
  }
  return out;
}

/** The cadence and every cycle of it — republished when the people who see them change (privacy, members, sharing). */
export async function cadenceFamily(db: Db, cadenceIds: ReadonlyArray<string | null | undefined>): Promise<{ cadences: string[]; cycles: string[] }> {
  const ids = [...new Set(cadenceIds.filter((x): x is string => !!x))];
  if (!ids.length) return { cadences: [], cycles: [] };
  const live = (await db.select({ id: cadence.id }).from(cadence).where(inArray(cadence.id, ids))).map((r) => r.id);
  return { cadences: live, cycles: (await cyclesOfCadences(db, live)).map((c) => c.id) };
}

/** The audience of one task as the graph has it now (module rows are the truth). */
export async function audienceOf(db: Db, taskId: string): Promise<string[] | null | undefined> {
  const s = (await taskSnapshots(db, [taskId])).get(taskId);
  return s ? s.audience : undefined;
}

/**
 * Collects what a command changed and registers the snapshots once, at the end, in first-marked order. The order is
 * the order of the core's undo journal, which undoes in reverse: mark the object the command is about first and the
 * objects it cascaded to after it, so the undo reverts the cascade before the cause.
 */
type Kind = 'task' | 'project' | 'label' | 'reminder' | 'template' | 'view' | 'baseline' | 'cadence' | 'cycle';

export class Publisher {
  private readonly order: Array<{ kind: Kind; id: string }> = [];
  private readonly seen = new Set<string>();
  private readonly raw: EntityChange[] = [];
  private readonly ctx: CommandContext;
  constructor(ctx: CommandContext) {
    this.ctx = ctx;
  }

  private mark(kind: Kind, ids: readonly string[]) {
    for (const id of ids) {
      if (this.seen.has(`${kind}:${id}`)) continue;
      this.seen.add(`${kind}:${id}`);
      this.order.push({ kind, id });
    }
    return this;
  }
  task(...ids: string[]) {
    return this.mark('task', ids);
  }
  project(...ids: string[]) {
    return this.mark('project', ids);
  }
  label(...ids: string[]) {
    return this.mark('label', ids);
  }
  reminder(...ids: string[]) {
    return this.mark('reminder', ids);
  }
  template(...ids: string[]) {
    return this.mark('template', ids);
  }
  view(...ids: string[]) {
    return this.mark('view', ids);
  }
  baseline(...ids: string[]) {
    return this.mark('baseline', ids);
  }
  cadence(...ids: string[]) {
    return this.mark('cadence', ids);
  }
  cycle(...ids: string[]) {
    return this.mark('cycle', ids);
  }
  /** A rhythm with all its cycles (after `cadenceFamily`). */
  family(f: { cadences: string[]; cycles: string[] }) {
    return this.cadence(...f.cadences).cycle(...f.cycles);
  }
  /** A snapshot that no longer has rows behind it (a purged task). */
  gone(change: EntityChange) {
    this.raw.push(change);
    return this;
  }

  async flush() {
    const ids = (k: string) => this.order.filter((o) => o.kind === k).map((o) => o.id);
    // A snapshot is the whole task, also what this command did not touch (its followers, labels, links): read under the
    // rows' lock, or it would put back what someone else changed a moment ago.
    const mine = ids('task');
    if (mine.length) await this.ctx.db.execute(sql`select 1 from mod_tasks.task where id = any(${uuids(mine)}) order by id for no key update`);
    const snaps: Record<Kind, Map<string, EntityChange>> = {
      task: await taskSnapshots(this.ctx.db, mine),
      project: await projectSnapshots(this.ctx.db, ids('project')),
      label: await labelSnapshots(this.ctx.db, ids('label')),
      reminder: await reminderSnapshots(this.ctx.db, ids('reminder')),
      template: await templateSnapshots(this.ctx.db, ids('template')),
      view: await viewSnapshots(this.ctx.db, ids('view')),
      baseline: await baselineSnapshots(this.ctx.db, ids('baseline')),
      cadence: await cadenceSnapshots(this.ctx.db, ids('cadence')),
      cycle: await cycleSnapshots(this.ctx.db, ids('cycle')),
    };
    await this.planned([...snaps.task.values(), ...this.raw.filter((c) => c.type === 'tasks.task')]);
    for (const o of this.order) {
      const s = snaps[o.kind].get(o.id);
      if (s) this.ctx.entity(s);
    }
    for (const c of this.raw) this.ctx.entity(c);
  }

  /**
   * `tasks.task.planned` (D67): whose a task is, when it is due, whether it is open — for another module's projection of
   * a person's work (what was done since a date, what is overdue). Public fields only, never the
   * title; emitted when one of them changed against the graph (one read for the whole flush), for tasks someone is on.
   */
  private async planned(next: readonly EntityChange[]) {
    // an import brings the past: nobody's plan has changed (ADR 0027)
    if (!next.length || this.ctx.source === 'import') return;
    const ids = next.map((e) => e.id);
    const before = (
      await this.ctx.db.execute(sql`select id, data->>'assigneeId' as "assigneeId", data->>'dueOn' as "dueOn", state, deleted_at is not null as deleted from core.entity where id = any(${`{${ids.join(',')}}`}::uuid[])`)
    ).rows as Array<{ id: string; assigneeId: string | null; dueOn: string | null; state: string; deleted: boolean }>;
    const prev = new Map(before.map((r) => [r.id, r]));
    for (const e of next) {
      const d = e.data as { assigneeId?: string | null; dueOn?: string | null; completedAt?: string | null };
      const now = { assigneeId: d.assigneeId ?? null, dueOn: d.dueOn ?? null, open: e.state === 'open', deleted: !!e.deleted };
      const was = prev.get(e.id);
      if (!now.assigneeId && !was?.assigneeId) continue;
      if (was && was.assigneeId === now.assigneeId && was.dueOn === now.dueOn && (was.state === 'open') === now.open && was.deleted === now.deleted) continue;
      this.ctx.emit('tasks.task.planned', { taskId: e.id, ...now, closedAt: now.open ? null : (d.completedAt ?? new Date().toISOString()) });
    }
  }
}
