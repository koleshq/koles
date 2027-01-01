/**
 * tasks.task.* and tasks.dependency.* — the write side of the task model v1 (ADR 0013, 0015; plan §2).
 * Prototype sources: store/store.ts:979-1316 (create, status, project move, trash, deps, duplicates, follow),
 * store.ts:1600-1621 (parent). Side effects all happen in the command's transaction; the snapshots are registered
 * once at the end by the Publisher.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { z } from 'zod';
import { cycle, dependency, label, reminder, task, taskKeyAlias, taskMessage, taskWatcher } from '../schema.ts';
import { inputs, TASK, TRASH_DAYS, taskRevert, type StatusCategory, type TaskData } from '../shared.ts';
import { aliasFor, keyPrefix } from '../domain/keys.ts';
import { dependencyError, type Edge } from '../domain/deps.ts';
import { whenError } from '../domain/dates.ts';
import { firstFit, nextOccurrence, parseRRule } from '../domain/recurrence.ts';
import { childrenMap, placementError, typeChangeError, type TreeNode } from '../domain/tree.ts';
import { completedAtFor, completionTarget, defaultStatus, firstOf, isOpenCategory, mapStatus } from '../domain/workflow.ts';
import { canSee } from '../domain/visibility.ts';
import { descriptionBlocks, setCheckLine } from '../domain/checklist.ts';
import {
  addWatchers,
  allocateKey,
  audienceOf,
  badInput,
  conflict,
  descendantIds,
  forbidden,
  labelsWith,
  liveLabels,
  logActivity,
  membersOf,
  notFound,
  nowIso,
  projectRow,
  Publisher,
  rankAtEnd,
  reminderSnapshots,
  rows,
  setAliases,
  setDeps,
  setLinked,
  setLabels,
  setWatchers,
  statusRow,
  taskRow,
  taskSnapshots,
  todayOf,
  treeOrder,
  treesOf,
  workflowOf,
  type ProjectRow,
  type StatusRow,
  type TaskRow,
} from '../repo.ts';
import { ensureLabels } from './labels.ts';
import { cycleRow, cycleToStart, openCycleError } from './cycles.ts';
import { cycleLabel } from '../domain/cycles.ts';
import { noticeBlockers } from './inbox.ts';

type Ctx = CommandContext;

const DEV_ONLY = 'type, estimate and cycle live only in a development project';

/* ---------------------------------------------------------------- helpers */

/** A project a task may be placed in: live, not archived, visible to the actor. */
async function usableProject(ctx: Ctx, id: string): Promise<ProjectRow> {
  const p = await projectRow(ctx, id);
  if (!(await ctx.getEntity(id))) throw notFound('project');
  if (p.archivedAt) throw badInput('the project is archived');
  return p;
}

/** In a private project the assignee must be a member (otherwise the assignment would be invisible to them). */
async function checkAssignee(ctx: Ctx, p: ProjectRow | null, assigneeId: string | null | undefined) {
  if (!p?.isPrivate || !assigneeId) return;
  if (!(await membersOf(ctx.db, p.id)).includes(assigneeId)) throw badInput('the assignee is not a member of this private project');
}

/** A cycle a task may go into: one of its project's rhythm, and — for open work — not closed (C3: no open work in a closed cycle). */
async function checkCycle(ctx: Ctx, p: ProjectRow | null, cycleId: string | null | undefined, open = true) {
  if (!cycleId) return;
  const [c] = await ctx.db.select({ cadenceId: cycle.cadenceId }).from(cycle).where(eq(cycle.id, cycleId));
  if (!c) throw badInput('unknown cycle');
  if (!p?.cadenceId || c.cadenceId !== p.cadenceId) throw badInput('the cycle belongs to another rhythm');
  const closed = open ? await openCycleError(ctx, cycleId) : null;
  if (closed) throw badInput(closed);
}

/** The name of a cycle for the activity (and null for the backlog). */
async function cycleNameOf(ctx: Ctx, id: string | null): Promise<string | null> {
  return id ? cycleLabel(await cycleRow(ctx, id)) : null;
}

/**
 * The cycle automations of a status change (ADR 0015 §3, grill C5): work that starts (enters doing) outside a cycle in a
 * development project joins the running one; work reopened in a closed cycle leaves it for the running one (no open work in
 * a closed cycle). Epics never join a cycle. Returns whether the row changed.
 */
async function cycleOnStatus(ctx: Ctx, row: TaskRow, from: StatusCategory, to: StatusCategory, now: string): Promise<boolean> {
  if (row.type === 'epic' || !row.projectId || !isOpenCategory(to)) return false;
  const reopened = !isOpenCategory(from) && !!row.cycleId && !!(await openCycleError(ctx, row.cycleId));
  const started = to === 'doing' && !row.cycleId;
  if (!reopened && !started) return false;
  const p = await projectRow(ctx, row.projectId, { deleted: true });
  const cy = await cycleToStart(ctx, p);
  if (!cy && !reopened) return false;
  await ctx.db
    .update(task)
    .set({ cycleId: cy?.id ?? null, cycleAt: cy ? await todayOf(ctx) : null, updatedAt: now })
    .where(eq(task.id, row.id));
  await logActivity(ctx, row.id, 'cycle', { reason: reopened ? 'reopened' : 'started', from: row.cycleId, fromName: await cycleNameOf(ctx, row.cycleId), to: cy?.id ?? null, toName: cy ? cycleLabel(cy) : null }, 'cycle');
  return true;
}

function devFieldsError(p: ProjectRow | null, i: { type?: string | null; estimate?: number | null; cycleId?: string | null }): string | null {
  const set = (i.type ?? null) !== null || (i.estimate ?? null) !== null || (i.cycleId ?? null) !== null;
  if (set && !p?.development) return DEV_ONLY;
  if (i.type === 'epic' && ((i.estimate ?? null) !== null || (i.cycleId ?? null) !== null)) return 'an epic has no estimate and no cycle of its own';
  return null;
}

const tree = async (ctx: Ctx, ids: string[]) => {
  const nodes = await treesOf(ctx.db, ids);
  return { byId: new Map(nodes.map((n) => [n.id, n])), children: childrenMap(nodes as TreeNode[]) };
};


/**
 * Change a task's status; completed_at follows the category. Entering Done completes an occurrence of a repeating task:
 * the next one is created (`nextInSeries`). Returns the categories before and after.
 */
async function applyStatus(ctx: Ctx, pub: Publisher, row: TaskRow, to: StatusRow, now: string, today?: string): Promise<{ from: StatusCategory; to: StatusCategory } | null> {
  if (to.id === row.statusId) return null;
  const from = await statusRow(ctx, row.statusId);
  await ctx.db
    .update(task)
    .set({ statusId: to.id, completedAt: completedAtFor(to.category, from.category === 'done' ? row.completedAt : null, now), updatedAt: now })
    .where(eq(task.id, row.id));
  await logActivity(ctx, row.id, 'status', { from: from.id, fromName: from.name, to: to.id, toName: to.name, category: to.category });
  await cycleOnStatus(ctx, row, from.category, to.category, now);
  await noticeBlockers(ctx, row, from.category, to.category, to.name);
  if (to.category === 'done' && from.category !== 'done') {
    await emitCompletion(ctx, row, true);
    if (row.recurrence) await nextInSeries(ctx, pub, row, await todayOf(ctx, today), now);
  }
  // a done task opened again — whoever follows it opens again too
  if (from.category === 'done' && to.category !== 'done') await emitCompletion(ctx, row, false);
  return { from: from.category, to: to.category };
}

/** `tasks.task.completed` / `tasks.task.reopened` (public fields: whoever follows a task moves with it). */
async function emitCompletion(ctx: Ctx, row: Pick<TaskRow, 'id' | 'title' | 'projectId'>, done: boolean) {
  const audience = await audienceOf(ctx.db, row.id);
  ctx.emit(done ? 'tasks.task.completed' : 'tasks.task.reopened', { taskId: row.id, title: row.title, projectId: row.projectId, private: audience !== null });
}

/**
 * The next occurrence of a repeating task (R1, ADR 0013 §2): a new task with `repeat_of` = this one (the previous
 * occurrence), `occurrence + 1`, dates by the rule — the first ones after today, missed ones are not replayed — and a copy
 * of the live subtree in To do. Exactly one per occurrence (unique `repeat_of`): if it exists it is kept; if it went to
 * Trash (the undo of a completion) it comes back with its subtree instead of a second copy. Null when the series ended.
 */
async function nextInSeries(ctx: Ctx, pub: Publisher, row: TaskRow, today: string, now: string): Promise<string | null> {
  await ctx.db.execute(sql`select 1 from mod_tasks.task where id = ${row.id} for update`);
  const [have] = await ctx.db.select().from(task).where(eq(task.repeatOf, row.id));
  if (have) {
    if (have.deletedAt) {
      const ids = [have.id, ...(await descendantIds(ctx.db, have.id, { deleted: true }))];
      for (const id of ids) {
        const r = await taskRow(ctx, id, { deleted: true });
        if (r.deletedAt) await ctx.db.update(task).set({ deletedAt: null, statusId: await liveStatus(ctx, r), updatedAt: now }).where(eq(task.id, id));
      }
      await logActivity(ctx, have.id, 'restored', { subtasks: ids.length - 1 }, 'recurrence');
      pub.task(...ids);
    }
    return have.id;
  }
  const next = nextOccurrence(row, today, today);
  if (!next) {
    await logActivity(ctx, row.id, 'recurrence', { ended: true }, 'recurrence');
    return null;
  }
  const p = row.projectId ? await projectRow(ctx, row.projectId, { deleted: true }) : null;
  const st = defaultStatus(await workflowOf(ctx, row.projectId));
  const id = randomUUID();
  const key = await allocateKey(ctx, p);
  await ctx.db.insert(task).values({
    id,
    tenantId: ctx.tenantId,
    key,
    projectId: row.projectId,
    parentId: row.parentId,
    title: row.title,
    description: row.description,
    statusId: st.id,
    priority: row.priority,
    assigneeId: row.assigneeId,
    // the series keeps its creator: without a project the creator is part of the audience
    createdBy: row.createdBy,
    startOn: next.startOn,
    startTime: next.startOn ? row.startTime : null,
    dueOn: next.dueOn,
    recurrence: row.recurrence,
    recurFromCompletion: row.recurFromCompletion,
    repeatOf: row.id,
    occurrence: (row.occurrence ?? 1) + 1,
    milestone: row.milestone,
    rank: await rankAtEnd(ctx, row.projectId, row.parentId),
    completedAt: completedAtFor(st.category, null, now),
    source: 'recurrence',
    fromTemplate: row.fromTemplate,
    type: p?.development ? row.type : null,
    estimate: p?.development ? row.estimate : null,
    createdAt: now,
    updatedAt: now,
  });
  await ctx.db.execute(sql`insert into mod_tasks.task_label (tenant_id, task_id, label_id) select tenant_id, ${id}, label_id from mod_tasks.task_label where task_id = ${row.id}`);
  await ctx.db.execute(sql`insert into mod_tasks.task_watcher (tenant_id, task_id, person_id) select tenant_id, ${id}, person_id from mod_tasks.task_watcher where task_id = ${row.id}`);
  await logActivity(ctx, id, 'created', { repeatOf: row.id, repeatOfKey: row.key }, 'recurrence');
  pub.task(id);
  await copyChildren(ctx, pub, row.id, id, row.projectId, now, { source: 'recurrence', createdBy: row.createdBy });
  await logActivity(ctx, row.id, 'recurrence', { next: id, nextKey: key, startOn: next.startOn, dueOn: next.dueOn }, 'recurrence');
  return id;
}

/**
 * Move a top-level task and its subtree to another project (or out of any): new keys (an old key under the target
 * prefix comes back), the previous keys become aliases, statuses map by category, cycles are dropped unless the
 * target shares the rhythm. Trashed subtasks move too, so a later restore lands in the same project.
 */
async function moveTree(ctx: Ctx, pub: Publisher, root: TaskRow, target: ProjectRow | null, now: string) {
  const fromWf = await workflowOf(ctx, root.projectId, { archived: true });
  const toWf = await workflowOf(ctx, target?.id ?? null);
  const ids = [root.id, ...(await descendantIds(ctx.db, root.id, { deleted: true }))];
  const nodes = await ctx.db.select().from(task).where(inArray(task.id, ids));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const aliasRows = await ctx.db.select().from(taskKeyAlias).where(inArray(taskKeyAlias.taskId, ids));
  const prefix = keyPrefix(target?.key);
  let keepCycles = new Set<string>();
  if (target?.development && target.cadenceId) {
    keepCycles = new Set((await ctx.db.select({ id: cycle.id }).from(cycle).where(eq(cycle.cadenceId, target.cadenceId))).map((c) => c.id));
  }
  const cats = new Map(fromWf.map((s) => [s.id, s.category]));
  for (const id of ids) {
    const n = byId.get(id)!;
    const mine = aliasRows.filter((a) => a.taskId === id).map((a) => a.key);
    const back = aliasFor(mine, prefix);
    const key = back ?? (await allocateKey(ctx, target));
    if (back) await ctx.db.delete(taskKeyAlias).where(eq(taskKeyAlias.key, back));
    await ctx.db.insert(taskKeyAlias).values({ tenantId: ctx.tenantId, key: n.key, taskId: id }).onConflictDoNothing();
    const statusId = mapStatus(fromWf, n.statusId, toWf);
    const category = toWf.find((s) => s.id === statusId)!.category;
    const keep = n.cycleId && keepCycles.has(n.cycleId);
    await ctx.db
      .update(task)
      .set({
        key,
        projectId: target?.id ?? null,
        statusId,
        completedAt: completedAtFor(category, cats.get(n.statusId) === 'done' ? n.completedAt : null, now),
        ...(keep ? {} : { cycleId: null, cycleAt: null }),
        updatedAt: now,
      })
      .where(eq(task.id, id));
  }
  await logActivity(ctx, root.id, 'project', { from: root.projectId, to: target?.id ?? null, fromKey: root.key, toKey: (await taskRow(ctx, root.id)).key });
  pub.task(...ids);
}

/** Trash a task with its live subtree under one deleted_at (T5). The root is published first. */
async function trash(ctx: Ctx, pub: Publisher, row: TaskRow, now: string) {
  const ids = [row.id, ...(await descendantIds(ctx.db, row.id))];
  await ctx.db.update(task).set({ deletedAt: now, updatedAt: now }).where(inArray(task.id, ids));
  await logActivity(ctx, row.id, 'deleted', { subtasks: ids.length - 1 });
  pub.task(...ids);
}

/** A restored task whose status was removed from the workflow meanwhile gets the first status of its category. */
async function liveStatus(ctx: Ctx, row: TaskRow): Promise<string> {
  const s = await statusRow(ctx, row.statusId);
  if (!s.archivedAt) return s.id;
  const wf = await workflowOf(ctx, row.projectId);
  return (firstOf(wf, s.category) ?? defaultStatus(wf)).id;
}

async function visibleOrNotFound(ctx: Ctx, id: string) {
  const a = await audienceOf(ctx.db, id);
  if (a === undefined || !canSee(a, ctx.actorId)) throw notFound();
}

interface CopySpec {
  from: TaskRow;
  parentId: string | null;
  projectId: string | null;
  title: string;
  statusId: string;
  id?: string;
}

interface CopyOpts {
  source?: 'recurrence';
  /** keep the creator (a series keeps its creator); default — the actor */
  createdBy?: string;
}

/** Copy one task (fields, labels) — duplicate, project copy, next occurrence. Subtasks are copied by the caller. */
async function copyTask(ctx: Ctx, pub: Publisher, s: CopySpec, now: string, o: CopyOpts = {}): Promise<TaskRow> {
  const p = s.projectId ? await projectRow(ctx, s.projectId) : null;
  const wf = await workflowOf(ctx, s.projectId);
  const st = wf.find((x) => x.id === s.statusId) ?? defaultStatus(wf);
  const id = s.id ?? randomUUID();
  const [row] = await ctx.db
    .insert(task)
    .values({
      id,
      tenantId: ctx.tenantId,
      key: await allocateKey(ctx, p),
      projectId: s.projectId,
      parentId: s.parentId,
      title: s.title,
      description: s.from.description,
      statusId: st.id,
      priority: s.from.priority,
      assigneeId: s.from.assigneeId,
      createdBy: o.createdBy ?? ctx.actorId,
      startOn: s.from.startOn,
      startTime: s.from.startTime,
      dueOn: s.from.dueOn,
      recurrence: s.from.recurrence,
      recurFromCompletion: s.from.recurFromCompletion,
      milestone: s.from.milestone,
      rank: await rankAtEnd(ctx, s.projectId, s.parentId),
      completedAt: completedAtFor(st.category, null, now),
      source: o.source ?? (ctx.source === 'ai' ? 'ai' : 'ui'),
      type: p?.development ? s.from.type : null,
      estimate: p?.development ? s.from.estimate : null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await ctx.db.execute(sql`insert into mod_tasks.task_label (tenant_id, task_id, label_id) select tenant_id, ${id}, label_id from mod_tasks.task_label where task_id = ${s.from.id}`);
  await addWatchers(ctx, id, [o.createdBy ?? ctx.actorId, s.from.assigneeId]);
  await logActivity(ctx, id, 'created', { copyOf: s.from.id, copyOfKey: s.from.key }, o.source);
  pub.task(id);
  return row!;
}

/** Copy the live subtree of `fromId` under `toId`; copies start in the first To do status (prototype copyChildren). */
async function copyChildren(ctx: Ctx, pub: Publisher, fromId: string, toId: string, projectId: string | null, now: string, o: CopyOpts = {}) {
  const kids = await ctx.db
    .select()
    .from(task)
    .where(and(eq(task.parentId, fromId), isNull(task.deletedAt)))
    .orderBy(sql`rank collate "C"`);
  const todo = defaultStatus(await workflowOf(ctx, projectId));
  for (const c of kids) {
    const n = await copyTask(ctx, pub, { from: c, parentId: toId, projectId, title: c.title, statusId: todo.id }, now, o);
    await copyChildren(ctx, pub, c.id, n.id, projectId, now, o);
  }
}

/**
 * Delete a trashed task and its subtree for good. The graph keeps a tombstone without the content (title, description) —
 * nothing of it stays searchable; the reminders of those tasks go with them. Files attached to the tasks stay the core's:
 * they follow their parent's deletion and stay invisible (ADR 0016 §1). One snapshot read — queries on the command's
 * connection run one after another (never `Promise.all` over `ctx.db`).
 */
async function purgeTree(ctx: Ctx, pub: Publisher, row: TaskRow) {
  if (!row.deletedAt) throw conflict('only a task in Trash can be deleted for good');
  const ids = [row.id, ...(await descendantIds(ctx.db, row.id, { deleted: true }))];
  const snaps = await taskSnapshots(ctx.db, ids);
  const reminderIds = (await ctx.db.select({ id: reminder.id }).from(reminder).where(inArray(reminder.taskId, ids))).map((r) => r.id);
  const reminders = await reminderSnapshots(ctx.db, reminderIds);
  await ctx.db.delete(task).where(inArray(task.id, ids));
  for (const id of ids) pub.gone({ id, type: TASK, title: 'Deleted task', state: 'closed', audience: snaps.get(id)?.audience ?? [ctx.actorId], data: { purged: true }, deleted: true });
  for (const r of reminders.values()) pub.gone({ ...r, data: { purged: true }, deleted: true });
}

/**
 * The message a task is created from (M2): a message of the graph the actor reads, in a conversation that takes new work —
 * not a read-only one (an archived channel, ADR 0019 §2). Only its id is kept; its text stays where it was said.
 */
async function sourceMessage(ctx: Ctx, messageId: string): Promise<string> {
  const m = await ctx.getEntity(messageId);
  const d = m?.data as { discussionId?: string; deleted?: boolean } | undefined;
  if (!m || m.type !== 'core.message' || !d?.discussionId || d.deleted) throw notFound('message');
  const disc = await ctx.discussion.get(d.discussionId);
  if (disc?.readOnly || disc?.archived) throw conflict('the conversation of this message is read-only');
  return m.id;
}

/**
 * A new task — `tasks.task.create` and every command that makes tasks (a template's root and subtasks). Registers it with
 * the publisher; the caller flushes. From a message (`sourceMessageId`): it links to the message (`core.related {kind:
 * 'source'}` — its card under the message), in the same transaction — one undo takes both.
 */
export async function createTask(ctx: Ctx, pub: Publisher, i: z.infer<typeof inputs.taskCreate>): Promise<{ id: string; key: string }> {
  const now = nowIso();
  const id = i.id ?? randomUUID();
  const sourceMessageId = i.sourceMessageId ? await sourceMessage(ctx, i.sourceMessageId) : null;
  const parent = i.parentId ? await taskRow(ctx, i.parentId) : null;
  const projectId = parent ? parent.projectId : (i.projectId ?? null);
  const p = projectId ? await usableProject(ctx, projectId) : null;
  const err = devFieldsError(p, i);
  if (err) throw badInput(err);
  if (parent) {
    const t = await tree(ctx, [parent.id]);
    const e = placementError(t.byId, t.children, { id, type: i.type ?? null }, parent.id);
    if (e) throw badInput(e);
  }
  await checkAssignee(ctx, p, i.assigneeId);
  const wErr = whenError(i.startOn ?? null, i.startTime ?? null);
  if (wErr) throw badInput(wErr);
  // a repeating task without dates starts on the first day that fits its rule (prototype firstFit)
  const rule = parseRRule(i.recurrence);
  const startOn = i.startOn ?? (rule && !i.dueOn ? firstFit(rule, await todayOf(ctx)) : null);
  const wf = await workflowOf(ctx, projectId);
  const st = i.statusId ? wf.find((s) => s.id === i.statusId) : defaultStatus(wf);
  if (!st) throw badInput('the status is not in this workflow');
  await checkCycle(ctx, p, i.cycleId, isOpenCategory(st.category));
  // C5: work that starts in doing joins the running cycle (not an epic, not when a cycle or the backlog is asked for)
  const started = i.cycleId === undefined && st.category === 'doing' && i.type !== 'epic' ? await cycleToStart(ctx, p) : undefined;
  const cycleId = i.cycleId ?? started?.id ?? null;
  await liveLabels(ctx, i.labelIds ?? []);
  const labelIds = [...(i.labelIds ?? []), ...(await ensureLabels(ctx, pub, i.newLabels ?? []))];
  const source = ctx.source === 'ai' ? 'ai' : ctx.source === 'event' ? 'event' : ctx.source === 'api' && !i.source ? 'api' : (i.source ?? 'ui');
  const [row] = await ctx.db
    .insert(task)
    .values({
      id,
      tenantId: ctx.tenantId,
      key: await allocateKey(ctx, p),
      projectId,
      parentId: parent?.id ?? null,
      title: i.title,
      description: i.description ?? '',
      statusId: st.id,
      priority: i.priority ?? null,
      assigneeId: i.assigneeId ?? null,
      createdBy: ctx.actorId,
      startOn,
      startTime: i.startTime ?? null,
      dueOn: i.dueOn ?? null,
      recurrence: i.recurrence ?? null,
      recurFromCompletion: i.recurFromCompletion ?? false,
      milestone: i.milestone ?? false,
      rank: i.rank ?? (await rankAtEnd(ctx, projectId, parent?.id ?? null)),
      completedAt: completedAtFor(st.category, null, now),
      source,
      fromTemplate: i.fromTemplate ?? null,
      sourceMessageId,
      type: i.type === 'task' ? null : (i.type ?? null),
      estimate: i.estimate ?? null,
      cycleId,
      cycleAt: cycleId ? await todayOf(ctx) : null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await setLabels(ctx, id, labelIds);
  await addWatchers(ctx, id, [ctx.actorId, i.assigneeId]);
  await logActivity(ctx, id, 'created', parent ? { parentId: parent.id } : {}, source === 'template' || source === 'recurrence' ? source : undefined);
  if (started) await logActivity(ctx, id, 'cycle', { reason: 'started', from: null, fromName: null, to: started.id, toName: cycleLabel(started) }, 'cycle');
  pub.task(id);
  // task → its message (the task's provenance: linking needs the right to change the task, so its creator undoes it too)
  if (sourceMessageId) ctx.relate({ type: 'core.related', fromId: id, toId: sourceMessageId, meta: { kind: 'source' } });
  ctx.emit('tasks.task.created', { taskId: id, title: row!.title, private: (await audienceOf(ctx.db, id)) !== null });
  return { id, key: row!.key };
}

/* ---------------------------------------------------------------- commands */

/** What an edit of the description did: a checklist item ticked / unticked, or the text edited (the text itself is not copied). */
function checklistChange(before: string, after: string): Record<string, unknown> {
  const a = descriptionBlocks(before);
  const b = descriptionBlocks(after);
  if (a.length === b.length) {
    const flips = b.filter((x, n) => {
      const y = a[n]!;
      return x.kind === 'check' && y.kind === 'check' && x.text === y.text && x.done !== y.done;
    });
    const same = b.every((x, n) => {
      const y = a[n]!;
      return x.kind === y.kind && x.text === y.text;
    });
    const f = flips[0];
    if (same && flips.length === 1 && f?.kind === 'check') return { ticked: f.done, item: f.text };
  }
  return { edited: true };
}

export const taskCommands = {
  'tasks.task.create': defineCommand({
    input: inputs.taskCreate,
    description: 'Create a task. Without a project it is private to the creator and the assignee; with parentId it is a subtask',
    action: 'task.create',
    effect: 'write',
    target: (i) => i.parentId ?? i.projectId ?? undefined,
    handler: async (ctx, i) => {
      const pub = new Publisher(ctx);
      const r = await createTask(ctx, pub, i);
      await pub.flush();
      return r;
    },
  }),

  'tasks.task.update': defineCommand({
    input: inputs.taskUpdate,
    description: 'Change a task: title, description, status, priority, assignee, dates, labels, parent, or move a top-level task to another project',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const now = nowIso();
      const pub = new Publisher(ctx).task(i.id);
      let row = await taskRow(ctx, i.id, { lock: true });
      let subtree = false;

      // parent (same project; the branch keeps ≤ 3 levels, an epic stays on top)
      if (i.parentId !== undefined && i.parentId !== row.parentId) {
        if (i.parentId) {
          const parent = await taskRow(ctx, i.parentId);
          if (!(await ctx.getEntity(parent.id))) throw notFound('parent task');
          if (parent.projectId !== row.projectId) throw badInput('a subtask lives in its parent’s project — move the task to that project first');
        }
        const t = await tree(ctx, [row.id, ...(i.parentId ? [i.parentId] : [])]);
        const e = placementError(t.byId, t.children, { id: row.id, type: i.type !== undefined ? i.type : row.type }, i.parentId);
        if (e) throw badInput(e);
        await ctx.db
          .update(task)
          .set({ parentId: i.parentId, rank: i.rank ?? (await rankAtEnd(ctx, row.projectId, i.parentId)), updatedAt: now })
          .where(eq(task.id, row.id));
        await logActivity(ctx, row.id, 'parent', { from: row.parentId, to: i.parentId });
        subtree = true;
        row = await taskRow(ctx, row.id);
      }

      // project (a top-level task with its subtree)
      if (i.projectId !== undefined && i.projectId !== row.projectId) {
        if (row.parentId) throw badInput('only a top-level task moves to another project — its subtasks follow it');
        const target = i.projectId ? await usableProject(ctx, i.projectId) : null;
        await moveTree(ctx, pub, row, target, now);
        row = await taskRow(ctx, row.id);
      }

      const p = row.projectId ? await projectRow(ctx, row.projectId, { deleted: true }) : null;
      const set: Partial<typeof task.$inferInsert> = {};

      // development fields (ADR 0015 §1, 4, 5; grill E1–E5, C5): only in a development project; an epic only on top, without
      // an estimate and a cycle of its own; a cycle given to a parent goes to its open subtasks too
      const devErr = devFieldsError(p, { type: i.type, estimate: i.estimate, cycleId: i.cycleId });
      if (devErr) throw badInput(devErr);
      let cascadeCycle: string | null | undefined;
      if (i.type !== undefined && (i.type === 'task' ? null : i.type) !== row.type) {
        const t = await tree(ctx, [row.id]);
        const e = typeChangeError(t.byId, t.children, { id: row.id, parentId: row.parentId, type: row.type }, i.type);
        if (e) throw badInput(e);
        set.type = i.type === 'task' ? null : i.type;
        await logActivity(ctx, row.id, 'type', { from: row.type ?? 'task', to: i.type });
        if (i.type === 'epic') {
          Object.assign(set, { estimate: null, cycleId: null, cycleAt: null });
          if (row.cycleId) await logActivity(ctx, row.id, 'cycle', { reason: 'epic', from: row.cycleId, fromName: await cycleNameOf(ctx, row.cycleId), to: null, toName: null });
        }
        subtree = true;
      }
      const epic = (set.type !== undefined ? set.type : row.type) === 'epic';
      if (i.estimate !== undefined && (!epic || i.estimate !== null) && i.estimate !== row.estimate) {
        if (epic) throw badInput('an epic has no estimate of its own — it is the sum of its children');
        set.estimate = i.estimate;
        await logActivity(ctx, row.id, 'estimate', { from: row.estimate, to: i.estimate });
      }
      if (i.cycleId !== undefined && i.cycleId !== row.cycleId && !(epic && i.cycleId === null)) {
        if (epic) throw badInput('an epic spans cycles — put its stories into the cycle instead');
        await checkCycle(ctx, p, i.cycleId, isOpenCategory((await statusRow(ctx, row.statusId)).category));
        set.cycleId = i.cycleId;
        set.cycleAt = i.cycleId ? await todayOf(ctx) : null;
        await logActivity(ctx, row.id, 'cycle', { from: row.cycleId, fromName: await cycleNameOf(ctx, row.cycleId), to: i.cycleId, toName: await cycleNameOf(ctx, i.cycleId) });
        cascadeCycle = i.cycleId;
      }

      // assignee
      if (i.assigneeId !== undefined && i.assigneeId !== row.assigneeId) {
        await checkAssignee(ctx, p, i.assigneeId);
        set.assigneeId = i.assigneeId;
        await addWatchers(ctx, row.id, [i.assigneeId]);
        await logActivity(ctx, row.id, 'assignee', { from: row.assigneeId, to: i.assigneeId });
        // without a project the root's assignee is the audience of the whole tree
        if (!row.projectId) subtree = true;
      }

      // plain fields (each change the person sees in the task's Activity)
      if (i.title !== undefined && i.title !== row.title) {
        set.title = i.title;
        await logActivity(ctx, row.id, 'title', { from: row.title, to: i.title });
      }
      if (i.description !== undefined && i.description !== row.description) {
        set.description = i.description;
        await logActivity(ctx, row.id, 'description', checklistChange(row.description, i.description));
      }
      if (i.priority !== undefined && i.priority !== row.priority) {
        set.priority = i.priority;
        await logActivity(ctx, row.id, 'priority', { from: row.priority, to: i.priority });
      }
      if (i.recurrence !== undefined && i.recurrence !== row.recurrence) await logActivity(ctx, row.id, 'repeat', { from: row.recurrence, to: i.recurrence });
      if (i.recurrence !== undefined) set.recurrence = i.recurrence;
      if (i.recurFromCompletion !== undefined) set.recurFromCompletion = i.recurFromCompletion;
      if (i.milestone !== undefined && i.milestone !== row.milestone) await logActivity(ctx, row.id, 'milestone', { on: i.milestone });
      if (i.milestone !== undefined) set.milestone = i.milestone;
      if (i.rank !== undefined) set.rank = i.rank;
      const startOn = i.startOn !== undefined ? i.startOn : row.startOn;
      const startTime = i.startTime !== undefined ? i.startTime : startOn ? row.startTime : null;
      const dueOn = i.dueOn !== undefined ? i.dueOn : row.dueOn;
      const wErr = whenError(startOn, startTime);
      if (wErr) throw badInput(wErr);
      if (startOn !== row.startOn || startTime !== row.startTime || dueOn !== row.dueOn) {
        Object.assign(set, { startOn, startTime, dueOn });
        await logActivity(ctx, row.id, 'dates', { from: { startOn: row.startOn, startTime: row.startTime, dueOn: row.dueOn }, to: { startOn, startTime, dueOn } });
      }
      if (Object.keys(set).length) await ctx.db.update(task).set({ ...set, updatedAt: now }).where(eq(task.id, row.id));
      if (i.labelIds !== undefined || i.addLabelIds !== undefined || i.removeLabelIds !== undefined) {
        if (i.labelIds !== undefined && (i.addLabelIds || i.removeLabelIds)) throw badInput('labelIds replaces all labels: send it alone, or addLabelIds / removeLabelIds');
        await liveLabels(ctx, i.labelIds ?? i.addLabelIds ?? []);
        const d = await setLabels(ctx, row.id, i.labelIds ?? (await labelsWith(ctx, row.id, i.addLabelIds ?? [], i.removeLabelIds ?? [])));
        if (d.added.length || d.removed.length) {
          const names = new Map((await ctx.db.select({ id: label.id, name: label.name }).from(label).where(inArray(label.id, [...d.added, ...d.removed]))).map((l) => [l.id, l.name]));
          await logActivity(ctx, row.id, 'labels', { added: d.added.map((x) => names.get(x) ?? x), removed: d.removed.map((x) => names.get(x) ?? x) });
        }
      }
      if (i.watcherIds !== undefined) await setWatchers(ctx, row.id, i.watcherIds);

      // the open subtasks follow their parent into the cycle (or to the backlog)
      if (cascadeCycle !== undefined) {
        const kids = await descendantIds(ctx.db, row.id);
        const open = kids.length
          ? await rows<{ id: string; cycleId: string | null }>(
              ctx.db,
              sql`select t.id, t.cycle_id as "cycleId" from mod_tasks.task t join mod_tasks.status s on s.id = t.status_id
                  where t.id = any(${sql.param(kids)}::uuid[]) and s.category in ('todo', 'doing') and t.type is distinct from 'epic'`,
            )
          : [];
        const day = cascadeCycle ? await todayOf(ctx) : null;
        for (const k of kids) {
          const c = open.find((x) => x.id === k);
          if (!c || c.cycleId === cascadeCycle) continue;
          await ctx.db.update(task).set({ cycleId: cascadeCycle, cycleAt: day, updatedAt: now }).where(eq(task.id, k));
          await logActivity(ctx, k, 'cycle', { reason: 'parent', parent: row.id, parentKey: row.key, from: c.cycleId, fromName: await cycleNameOf(ctx, c.cycleId), to: cascadeCycle, toName: await cycleNameOf(ctx, cascadeCycle) });
          pub.task(k);
        }
      }

      // status last: completion sees the final title and project
      if (i.statusId !== undefined || i.category !== undefined) {
        const wf = await workflowOf(ctx, row.projectId);
        const to = i.statusId !== undefined ? wf.find((s) => s.id === i.statusId) : firstOf(wf, i.category!);
        if (!to) throw badInput(i.statusId !== undefined ? 'the status is not in this task’s workflow' : 'this workflow has no status of that category');
        await applyStatus(ctx, pub, await taskRow(ctx, row.id), to, now);
      }

      if (subtree) pub.task(...(await descendantIds(ctx.db, row.id)));
      await pub.flush();
      return { id: row.id, key: row.key };
    },
  }),

  'tasks.task.check': defineCommand({
    input: inputs.taskCheck,
    description: 'Tick or untick one item of the checklist in a task’s description; the rest of the text stays as it is now',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { lock: true });
      const description = setCheckLine(row.description, i, i.done);
      if (description === null) throw conflict('this checklist item was changed or removed');
      if (description === row.description) return { id: row.id };
      await ctx.db.update(task).set({ description, updatedAt: nowIso() }).where(eq(task.id, row.id));
      await logActivity(ctx, row.id, 'description', checklistChange(row.description, description));
      await new Publisher(ctx).task(row.id).flush();
      return { id: row.id };
    },
  }),

  'tasks.task.complete': defineCommand({
    input: inputs.taskComplete,
    description: 'Mark a task done (done=true) or reopen it (done=false)',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { lock: true });
      const wf = await workflowOf(ctx, row.projectId);
      const cur = await statusRow(ctx, row.statusId);
      if (i.done ? cur.category === 'done' : isOpenCategory(cur.category)) return { id: row.id };
      const to = completionTarget(wf, i.done);
      if (!to) throw badInput('this workflow has no status for that');
      const pub = new Publisher(ctx).task(row.id);
      await applyStatus(ctx, pub, row, to, nowIso(), i.today);
      await pub.flush();
      return { id: row.id };
    },
  }),

  'tasks.task.skip': defineCommand({
    input: inputs.taskSkip,
    description: 'Skip this occurrence of a repeating task: it is cancelled and the next occurrence is created',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { lock: true });
      if (!parseRRule(row.recurrence)) throw badInput('only an occurrence of a repeating task can be skipped');
      if (!isOpenCategory((await statusRow(ctx, row.statusId)).category)) throw conflict('this occurrence is already closed');
      const now = nowIso();
      const pub = new Publisher(ctx).task(row.id);
      const next = await nextInSeries(ctx, pub, row, await todayOf(ctx, i.today), now);
      const wf = await workflowOf(ctx, row.projectId);
      const to = firstOf(wf, 'cancelled') ?? firstOf(wf, 'done');
      if (to) await applyStatus(ctx, pub, row, to, now, i.today);
      await logActivity(ctx, row.id, 'skipped', { next }, 'recurrence');
      await pub.flush();
      return { id: row.id, next };
    },
  }),

  'tasks.task.delete': defineCommand({
    input: inputs.byId,
    description: 'Move a task and its subtasks to Trash (kept 30 days)',
    action: 'task.delete',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const pub = new Publisher(ctx);
      await trash(ctx, pub, await taskRow(ctx, i.id, { lock: true }), nowIso());
      await pub.flush();
      return { id: i.id };
    },
  }),

  'tasks.task.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a task back from Trash with the subtasks that went there with it',
    action: 'task.delete',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { deleted: true, lock: true });
      await visibleOrNotFound(ctx, row.id);
      if (!row.deletedAt) return { id: row.id };
      if (row.projectId && (await projectRow(ctx, row.projectId, { deleted: true })).deletedAt) throw conflict('its project is in Trash — restore the project');
      const pub = new Publisher(ctx);
      const ids = [row.id, ...(await descendantIds(ctx.db, row.id, { deletedAt: row.deletedAt }))];
      const now = nowIso();
      for (const id of ids) {
        const r = await taskRow(ctx, id, { deleted: true });
        await ctx.db
          .update(task)
          .set({ deletedAt: null, statusId: await liveStatus(ctx, r), updatedAt: now })
          .where(eq(task.id, id));
      }
      // a restored subtask whose parent is still in Trash is lifted to the top level
      if (row.parentId) {
        const [parent] = await ctx.db.select({ deletedAt: task.deletedAt }).from(task).where(eq(task.id, row.parentId));
        if (parent?.deletedAt) await ctx.db.update(task).set({ parentId: null, rank: await rankAtEnd(ctx, row.projectId, null) }).where(eq(task.id, row.id));
      }
      await logActivity(ctx, row.id, 'restored', { subtasks: ids.length - 1 });
      pub.task(...ids);
      await pub.flush();
      return { id: row.id };
    },
  }),

  // One command, two declared actions: `task.purgeOwn` lets it run at all (a task you created), `task.purge` extends it to
  // anyone's — owner/admin by the manifest. The handler only picks which of the two this row needs (ctx.can, ADR 0017).
  'tasks.task.purge': defineCommand({
    input: inputs.byId,
    description: 'Delete a task in Trash for good (with its subtasks); a member only one they created; cannot be undone',
    action: 'task.purgeOwn',
    effect: 'destructive',
    ai: false,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { deleted: true, lock: true });
      await visibleOrNotFound(ctx, row.id);
      if (row.createdBy !== ctx.actorId && !ctx.can('task.purge')) throw forbidden('only its creator or an owner may delete this task for good');
      const pub = new Publisher(ctx);
      await purgeTree(ctx, pub, row);
      await pub.flush();
      return { id: row.id };
    },
  }),

  // The job `purge-trash` (daily): what has been in Trash longer than 30 days goes for good, subtree by subtree.
  'tasks.task.purgeExpired': defineCommand({
    input: inputs.none,
    description: 'Delete for good what has been in Trash longer than 30 days (job purge-trash)',
    system: true,
    ai: false,
    handler: async (ctx) => {
      const expired = await rows<{ id: string; parentId: string | null }>(
        ctx.db,
        sql`select id, parent_id as "parentId" from mod_tasks.task where deleted_at < now() - make_interval(days => ${TRASH_DAYS})`,
      );
      const ids = new Set(expired.map((t) => t.id));
      const pub = new Publisher(ctx);
      let purged = 0;
      for (const t of expired) {
        if (t.parentId && ids.has(t.parentId)) continue; // goes with its root
        await purgeTree(ctx, pub, await taskRow(ctx, t.id, { deleted: true }));
        purged++;
      }
      await pub.flush();
      return { purged };
    },
  }),

  'tasks.task.duplicate': defineCommand({
    input: inputs.taskDuplicate,
    description: 'Copy a task with its open subtasks next to it',
    action: 'task.create',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const now = nowIso();
      const pub = new Publisher(ctx);
      const src = await taskRow(ctx, i.id);
      const cur = await statusRow(ctx, src.statusId);
      const wf = await workflowOf(ctx, src.projectId);
      const statusId = isOpenCategory(cur.category) && !cur.archivedAt ? cur.id : defaultStatus(wf).id;
      const copy = await copyTask(ctx, pub, { id: i.newId, from: src, parentId: src.parentId, projectId: src.projectId, title: `${src.title} (copy)`.slice(0, 500), statusId }, now);
      await copyChildren(ctx, pub, src.id, copy.id, src.projectId, now);
      await pub.flush();
      return { id: copy.id, key: copy.key };
    },
  }),

  'tasks.task.markDuplicate': defineCommand({
    input: inputs.taskMarkDuplicate,
    description: 'Mark a task as a duplicate of another: it is cancelled, linked, and its followers move to the original',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      if (i.id === i.of) throw badInput('a task cannot duplicate itself');
      const row = await taskRow(ctx, i.id, { lock: true });
      const of = await taskRow(ctx, i.of);
      if (!(await ctx.getEntity(of.id))) throw notFound();
      const pub = new Publisher(ctx).task(row.id, of.id);
      await ctx.db.insert(dependency).values({ tenantId: ctx.tenantId, fromTask: row.id, toTask: of.id, type: 'duplicate' }).onConflictDoNothing();
      const wf = await workflowOf(ctx, row.projectId);
      const target = firstOf(wf, 'cancelled') ?? firstOf(wf, 'done');
      if (target) await applyStatus(ctx, pub, row, target, nowIso());
      const followers = (await ctx.db.select({ p: taskWatcher.personId }).from(taskWatcher).where(eq(taskWatcher.taskId, row.id))).map((w) => w.p);
      await addWatchers(ctx, of.id, followers);
      await logActivity(ctx, row.id, 'duplicate', { of: of.id, ofKey: of.key });
      await pub.flush();
      return { id: row.id };
    },
  }),

  'tasks.task.follow': defineCommand({
    input: inputs.taskFollow,
    description: 'Follow a task (get its updates) or stop following it',
    action: 'task.follow',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      await taskRow(ctx, i.id);
      if (i.on) await addWatchers(ctx, i.id, [ctx.actorId]);
      else await ctx.db.delete(taskWatcher).where(and(eq(taskWatcher.taskId, i.id), eq(taskWatcher.personId, ctx.actorId)));
      await new Publisher(ctx).task(i.id).flush();
      return { id: i.id };
    },
  }),

  /* ------------------------------------------------ undo (the core's inverses, entities.task.undo) */

  'tasks.task.revert': defineCommand({
    input: taskRevert,
    description: 'Undo only: write a task back to an earlier snapshot',
    action: 'task.update',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { deleted: true, lock: true });
      const was = await statusRow(ctx, row.statusId);
      const pick = <K extends keyof TaskData>(k: K, cur: TaskData[K]): TaskData[K] => (i[k as keyof typeof i] !== undefined ? (i[k as keyof typeof i] as TaskData[K]) : cur);
      const next = {
        title: pick('title', row.title),
        key: pick('key', row.key),
        description: pick('description', row.description),
        projectId: pick('projectId', row.projectId),
        parentId: pick('parentId', row.parentId),
        statusId: pick('statusId', row.statusId),
        priority: pick('priority', row.priority),
        assigneeId: pick('assigneeId', row.assigneeId),
        createdBy: pick('createdBy', row.createdBy),
        startOn: pick('startOn', row.startOn),
        startTime: pick('startTime', row.startTime),
        dueOn: pick('dueOn', row.dueOn),
        recurrence: pick('recurrence', row.recurrence),
        recurFromCompletion: pick('recurFromCompletion', row.recurFromCompletion),
        repeatOf: pick('repeatOf', row.repeatOf),
        occurrence: pick('occurrence', row.occurrence),
        milestone: pick('milestone', row.milestone),
        rank: pick('rank', row.rank),
        completedAt: pick('completedAt', row.completedAt),
        createdAt: pick('createdAt', row.createdAt),
        source: pick('source', row.source),
        fromTemplate: pick('fromTemplate', row.fromTemplate),
        type: pick('type', row.type),
        estimate: pick('estimate', row.estimate),
        cycleId: pick('cycleId', row.cycleId),
        cycleAt: pick('cycleAt', row.cycleAt),
        rolloverCount: pick('rolloverCount', row.rolloverCount),
      };
      // the earlier parent may have moved under this task since: the undo keeps the rules of the tree like any other command
      if (next.parentId && next.parentId !== row.parentId) {
        const t = await tree(ctx, [row.id, next.parentId]);
        const e = placementError(t.byId, t.children, { id: row.id, type: next.type }, next.parentId);
        if (e) throw conflict(`${row.key} cannot go back under its earlier parent: ${e}`);
      }
      // the aliases first: a key coming back from the alias table must leave it before the task takes it
      if (i.aliases !== undefined) await setAliases(ctx, row.id, i.aliases.filter((a) => a !== next.key));
      else await ctx.db.delete(taskKeyAlias).where(and(eq(taskKeyAlias.taskId, row.id), eq(taskKeyAlias.key, next.key)));
      await ctx.db
        .update(task)
        .set({ ...next, updatedAt: nowIso() })
        .where(eq(task.id, row.id));
      if (i.watcherIds !== undefined) await setWatchers(ctx, row.id, i.watcherIds);
      if (i.labelIds !== undefined) {
        const live = (await ctx.db.select({ id: label.id }).from(label).where(inArray(label.id, i.labelIds.length ? i.labelIds : [randomUUID()]))).map((l) => l.id);
        await setLabels(ctx, row.id, live);
      }
      if (i.deps !== undefined) {
        const exist = new Set((await ctx.db.select({ id: task.id }).from(task).where(inArray(task.id, i.deps.length ? i.deps.map((d) => d.taskId) : [randomUUID()]))).map((t) => t.id));
        await setDeps(
          ctx,
          row.id,
          i.deps.filter((d) => exist.has(d.taskId)),
        );
      }
      if (i.linked !== undefined) await setLinked(ctx, row.id, i.linked);
      // a completion undone reopens its blocker: the “Unblocked” notes it sent are withdrawn (and the other way round)
      if (next.statusId !== row.statusId && !row.deletedAt) {
        const st = await statusRow(ctx, next.statusId);
        await noticeBlockers(ctx, { id: row.id, key: next.key }, was.category, st.category, st.name);
        // an undone completion (or an undone reopening) is told like one
        if ((was.category === 'done') !== (st.category === 'done')) await emitCompletion(ctx, { id: row.id, title: next.title, projectId: next.projectId }, st.category === 'done');
      }
      await logActivity(ctx, row.id, 'reverted');
      // the audience of the subtree follows the root: republish it (the undo reverts children before their root)
      await new Publisher(ctx)
        .task(row.id, ...(await descendantIds(ctx.db, row.id)))
        .flush();
      return { id: row.id };
    },
  }),

  'tasks.task.undelete': defineCommand({
    input: inputs.byId,
    description: 'Undo only: bring back exactly this task from Trash',
    action: 'task.update',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { deleted: true, lock: true });
      if (row.deletedAt) await ctx.db.update(task).set({ deletedAt: null, statusId: await liveStatus(ctx, row), updatedAt: nowIso() }).where(eq(task.id, row.id));
      await logActivity(ctx, row.id, 'restored', { subtasks: 0 });
      await new Publisher(ctx).task(row.id).flush();
      return { id: row.id };
    },
  }),

  'tasks.task.discard': defineCommand({
    input: inputs.byId,
    description: 'Throw away a task you created (to Trash, with its subtasks); the undo of a create',
    action: 'task.create',
    effect: 'destructive',
    ai: false,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.id, { deleted: true, lock: true });
      if (ctx.source !== 'undo') {
        if (row.createdBy !== ctx.actorId) throw forbidden('only the creator may throw a task away');
        await visibleOrNotFound(ctx, row.id);
      }
      if (row.deletedAt) return { id: row.id };
      const pub = new Publisher(ctx);
      const now = nowIso();
      // the undo inverts entity by entity (the subtasks it created are journalled on their own): exactly this row
      if (ctx.source === 'undo') {
        await ctx.db.update(task).set({ deletedAt: now, updatedAt: now }).where(eq(task.id, row.id));
        await logActivity(ctx, row.id, 'deleted', { subtasks: 0 });
        pub.task(row.id);
      } else await trash(ctx, pub, row, now);
      await pub.flush();
      return { id: row.id };
    },
  }),

  /* ------------------------------------------------ linked context (T1) and tasks asked for by other modules (D35) */

  'tasks.task.linkMessage': defineCommand({
    input: inputs.taskMessage,
    description: 'Link a message to a task as context: it shows in the task’s Linked context and the task’s card under the message',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.taskId,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.taskId, { lock: true });
      const messageId = await sourceMessage(ctx, i.messageId);
      const [have] = await ctx.db.select().from(taskMessage).where(and(eq(taskMessage.taskId, row.id), eq(taskMessage.messageId, messageId)));
      // the message it was made from is its source already (M2): shown once, as its Source
      if (have || row.sourceMessageId === messageId) return { taskId: row.id, messageId, linked: false };
      await ctx.db.insert(taskMessage).values({ tenantId: ctx.tenantId, taskId: row.id, messageId, addedBy: ctx.actorId, addedAt: nowIso() });
      ctx.relate({ type: 'core.related', fromId: row.id, toId: messageId, meta: { kind: 'source' } });
      await logActivity(ctx, row.id, 'context', { messageId, on: true });
      await new Publisher(ctx).task(row.id).flush();
      return { taskId: row.id, messageId, linked: true };
    },
  }),

  'tasks.task.unlinkMessage': defineCommand({
    input: inputs.taskMessage,
    description: 'Remove a message from a task’s Linked context',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.taskId,
    handler: async (ctx, i) => {
      const row = await taskRow(ctx, i.taskId, { lock: true });
      const gone = await ctx.db.delete(taskMessage).where(and(eq(taskMessage.taskId, row.id), eq(taskMessage.messageId, i.messageId))).returning();
      if (!gone.length) return { taskId: row.id, messageId: i.messageId, unlinked: false };
      if (row.sourceMessageId !== i.messageId) ctx.unrelate({ type: 'core.related', fromId: row.id, toId: i.messageId });
      await logActivity(ctx, row.id, 'context', { messageId: i.messageId, on: false });
      await new Publisher(ctx).task(row.id).flush();
      return { taskId: row.id, messageId: i.messageId, unlinked: true };
    },
  }),

  /* ------------------------------------------------ dependencies */

  'tasks.dependency.add': defineCommand({
    input: inputs.dependency,
    description: 'Link two tasks: `from` blocks / relates to / duplicates `to`',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.from,
    handler: async (ctx, i) => {
      await taskRow(ctx, i.from);
      await taskRow(ctx, i.to);
      if (!(await ctx.getEntity(i.to))) throw notFound();
      const edges = await rows<Edge>(
        ctx.db,
        sql`select from_task as "from", to_task as "to", type from mod_tasks.dependency
            where type = 'blocks' or (from_task in (${i.from}, ${i.to}) and to_task in (${i.from}, ${i.to}))`,
      );
      const e = dependencyError(edges, i.from, i.to, i.type);
      if (e) throw badInput(e);
      await ctx.db.insert(dependency).values({ tenantId: ctx.tenantId, fromTask: i.from, toTask: i.to, type: i.type });
      await logActivity(ctx, i.from, 'link', { type: i.type, to: i.to });
      await new Publisher(ctx).task(i.from).flush();
      return { from: i.from, to: i.to, type: i.type };
    },
  }),

  'tasks.dependency.remove': defineCommand({
    input: inputs.dependency,
    description: 'Remove a link between two tasks',
    action: 'task.update',
    effect: 'write',
    target: (i) => i.from,
    handler: async (ctx, i) => {
      await taskRow(ctx, i.from);
      await ctx.db.delete(dependency).where(and(eq(dependency.fromTask, i.from), eq(dependency.toTask, i.to), eq(dependency.type, i.type)));
      await logActivity(ctx, i.from, 'unlink', { type: i.type, to: i.to });
      await new Publisher(ctx).task(i.from).flush();
      return { from: i.from, to: i.to, type: i.type };
    },
  }),
};

/* ---------------------------------------------------------------- used by project commands */

export { copyChildren, copyTask, trash };

/** Tasks of a project whose snapshot follows the project (audience, workflow categories) — in tree order (`treeOrder`). */
export async function projectTaskIds(ctx: Ctx, projectId: string, opts: { statusIds?: string[]; deleted?: boolean } = {}): Promise<string[]> {
  const r = await ctx.db
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.projectId, projectId), opts.deleted ? isNotNull(task.deletedAt) : isNull(task.deletedAt), opts.statusIds ? inArray(task.statusId, opts.statusIds.length ? opts.statusIds : [randomUUID()]) : undefined))
    .orderBy(sql`rank collate "C"`, task.id);
  return treeOrder(ctx.db, r.map((x) => x.id));
}

