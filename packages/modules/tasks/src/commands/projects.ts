/**
 * tasks.project.* — projects, their workflow and privacy (D13). Prototype store/store.ts:1373-1446 (create, update,
 * setWorkflow, duplicate), tasks/model.ts:28-73 (presets, mapStatus). A change of privacy or members republishes the
 * project's tasks in the same transaction: their audience follows the project.
 */
import { randomUUID } from 'node:crypto';
import { and, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { project, projectMember, status, task } from '../schema.ts';
import { inputs, type StatusCategory } from '../shared.ts';
import { isProjectKey, suggestProjectKey } from '../domain/keys.ts';
import { canSee, projectAudience } from '../domain/visibility.ts';
import { completedAtFor, mapStatus, presetStatuses, workflowError, type StatusSpec } from '../domain/workflow.ts';
import { ensureRhythm } from './cycles.ts';
import { badInput, baselineIdsOf, cadenceFamily, conflict, forbidden, logActivity, membersOf, notFound, nowIso, projectRow, Publisher, treeOrder, workflowOf, type StatusRow } from '../repo.ts';
import { hueOf } from './labels.ts';
import { copyChildren, copyTask, projectTaskIds } from './tasks.ts';
import { noticeBlockers } from './inbox.ts';

type Ctx = CommandContext;

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

async function takenKeys(ctx: Ctx) {
  return new Set((await ctx.db.select({ key: project.key }).from(project)).map((r) => r.key));
}

/** Live projects of one space, archived ones included. */
export const MAX_PROJECTS = 1000;

async function checkProjectLimit(ctx: Ctx) {
  const [r] = await ctx.db.select({ n: count() }).from(project).where(isNull(project.deletedAt));
  if (r!.n >= MAX_PROJECTS) throw conflict(`a space holds at most ${MAX_PROJECTS} projects: delete the ones you no longer need`);
}

/** The given key when it is free, else one made from the name. */
async function newKey(ctx: Ctx, name: string, given?: string): Promise<string> {
  const taken = await takenKeys(ctx);
  if (given) {
    if (taken.has(given)) throw conflict(`the key ${given} is taken`);
    if (!isProjectKey(given)) throw badInput('bad project key');
    return given;
  }
  const key = suggestProjectKey(name, taken);
  if (!key) throw conflict('no free key for this name: choose one yourself');
  return key;
}

/** Who sees a project, its archive and its deletion are up to its creator and the holders of `project.manage`. */
function checkManages(ctx: Ctx, p: { createdBy: string }) {
  if (p.createdBy !== ctx.actorId && !ctx.can('project.manage')) throw forbidden('only the creator of a project or an owner or admin of the space may do this');
}

/**
 * Owners and admins who see the project now and stay in it when the actor narrows its audience: a creator takes neither
 * out, an admin takes no owner out.
 */
async function keptManagers(ctx: Ctx, p: { isPrivate: boolean }, before: readonly string[]): Promise<string[]> {
  if (ctx.role === null || ctx.role === 'owner') return [];
  const kept = (await ctx.members()).filter((m) => m.role === 'owner' || (m.role === 'admin' && !ctx.can('project.manage')));
  return kept.map((m) => m.id).filter((id) => !p.isPrivate || before.includes(id));
}

export async function setMembers(ctx: Ctx, projectId: string, people: readonly string[]) {
  await ctx.db.delete(projectMember).where(eq(projectMember.projectId, projectId));
  const uniq = [...new Set(people)];
  if (uniq.length) await ctx.db.insert(projectMember).values(uniq.map((personId) => ({ tenantId: ctx.tenantId, projectId, personId })));
}

/** Members of a private project: the given people plus the actor — nobody locks themselves out. Public: none. */
const membersFor = (ctx: Ctx, isPrivate: boolean, given: readonly string[]) => (isPrivate ? [...new Set([...given, ctx.actorId])].toSorted() : []);

async function insertStatuses(ctx: Ctx, projectId: string, specs: ReadonlyArray<StatusSpec & { id?: string }>) {
  const out: StatusRow[] = [];
  for (const [position, s] of specs.entries()) {
    const [r] = await ctx.db
      .insert(status)
      .values({ id: s.id ?? randomUUID(), tenantId: ctx.tenantId, projectId, name: s.name, category: s.category, position, wipLimit: s.wipLimit ?? null })
      .returning();
    out.push(r!);
  }
  return out;
}

/**
 * Write a project's workflow: listed statuses are kept/created in this order, the others are archived (kept for undo).
 * Returns the ids whose category changed — their tasks' snapshots change with them.
 */
async function writeWorkflow(ctx: Ctx, projectId: string, list: ReadonlyArray<StatusSpec & { id: string }>, now: string): Promise<string[]> {
  const all = await workflowOf(ctx, projectId, { archived: true });
  const have = new Map(all.map((s) => [s.id, s]));
  const recategorised: string[] = [];
  for (const [position, s] of list.entries()) {
    const cur = have.get(s.id);
    if (cur) {
      if (cur.category !== s.category) recategorised.push(s.id);
      await ctx.db
        .update(status)
        .set({ name: s.name, category: s.category, position, wipLimit: s.wipLimit ?? null, archivedAt: null })
        .where(eq(status.id, s.id));
    } else await ctx.db.insert(status).values({ id: s.id, tenantId: ctx.tenantId, projectId, name: s.name, category: s.category, position, wipLimit: s.wipLimit ?? null });
  }
  const keep = new Set(list.map((s) => s.id));
  const drop = all.filter((s) => !keep.has(s.id) && !s.archivedAt).map((s) => s.id);
  if (drop.length) await ctx.db.update(status).set({ archivedAt: now }).where(inArray(status.id, drop));
  return recategorised;
}

async function visibleProject(ctx: Ctx, p: { id: string; isPrivate: boolean }) {
  if (!canSee(projectAudience({ isPrivate: p.isPrivate, memberIds: await membersOf(ctx.db, p.id) }), ctx.actorId)) throw notFound('project');
}

export const projectCommands = {
  'tasks.project.create': defineCommand({
    input: inputs.projectCreate,
    description: 'Create a project that groups tasks; public projects are visible to the whole space, private ones to their members',
    action: 'project.create',
    effect: 'write',
    handler: async (ctx, i) => {
      await checkProjectLimit(ctx);
      const key = await newKey(ctx, i.name, i.key);
      const id = i.id ?? randomUUID();
      const preset = i.preset ?? 'team';
      const isPrivate = i.isPrivate ?? false;
      await ctx.db.insert(project).values({ id, tenantId: ctx.tenantId, key, name: i.name, color: i.color ?? hueOf(i.name), isPrivate, development: preset === 'development', createdBy: ctx.actorId });
      await setMembers(ctx, id, membersFor(ctx, isPrivate, i.memberIds ?? []));
      await insertStatuses(ctx, id, presetStatuses(preset));
      const pub = new Publisher(ctx).project(id);
      // a development project gets its rhythm of cycles right away (ADR 0015 §2)
      if (preset === 'development') await ensureRhythm(ctx, pub, { id, cadenceId: null }, i.firstCycleOn);
      await pub.flush();
      return { id, key };
    },
  }),

  'tasks.project.update': defineCommand({
    input: inputs.projectUpdate,
    description: 'Rename, recolour, archive a project, make it private (with members) or public, switch development mode',
    action: 'project.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id);
      const pub = new Publisher(ctx).project(p.id);
      const set: Partial<typeof project.$inferInsert> = {};
      if (i.name !== undefined) set.name = i.name;
      if (i.color !== undefined) set.color = i.color;
      if (i.development !== undefined) set.development = i.development;
      if (i.archived !== undefined && i.archived !== !!p.archivedAt) set.archivedAt = i.archived ? nowIso() : null;
      const before = await membersOf(ctx.db, p.id);
      const isPrivate = i.isPrivate ?? p.isPrivate;
      let members = membersFor(ctx, isPrivate, i.memberIds ?? before);
      const changesAccess = isPrivate !== p.isPrivate || !sameSet(members, before);
      if (changesAccess || set.archivedAt !== undefined) checkManages(ctx, p);
      if (changesAccess && isPrivate) members = membersFor(ctx, true, [...members, ...(await keptManagers(ctx, p, before))]);
      if (isPrivate !== p.isPrivate) set.isPrivate = isPrivate;
      if (Object.keys(set).length) await ctx.db.update(project).set(set).where(eq(project.id, p.id));
      if (!sameSet(members, before)) await setMembers(ctx, p.id, members);
      // development on: the project's rhythm (made now, or the one it had — its cycles come back) and cycles ahead
      // (a development project made before rhythms existed gets one the same way)
      if (i.development && (!p.development || !p.cadenceId)) await ensureRhythm(ctx, pub, p, i.firstCycleOn);
      if (isPrivate !== p.isPrivate || (isPrivate && !sameSet(members, before))) {
        pub
          .task(...(await projectTaskIds(ctx, p.id)))
          .baseline(...(await baselineIdsOf(ctx.db, `project:${p.id}`)))
          .family(await cadenceFamily(ctx.db, [p.cadenceId]));
      }
      await pub.flush();
      return { id: p.id };
    },
  }),

  'tasks.project.setWorkflow': defineCommand({
    input: inputs.projectSetWorkflow,
    description: 'Replace a project’s workflow of statuses; tasks of a removed status move to its replacement',
    action: 'project.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id);
      const err = workflowError(i.statuses);
      if (err) throw badInput(err);
      const now = nowIso();
      const all = await workflowOf(ctx, p.id, { archived: true });
      const mine = new Set(all.map((s) => s.id));
      const given = i.statuses.flatMap((s) => (s.id ? [s.id] : []));
      if (new Set(given).size !== given.length) throw badInput('a status is listed twice');
      const foreign = given.filter((x) => !mine.has(x));
      if (foreign.length && (await ctx.db.select({ id: status.id }).from(status).where(inArray(status.id, foreign))).length) throw badInput('a status of another workflow');
      const list = i.statuses.map((s) => ({ ...s, id: s.id ?? randomUUID() }));
      const ids = new Set(list.map((s) => s.id));
      for (const to of Object.values(i.remap ?? {})) if (!ids.has(to)) throw badInput('remap points outside the new workflow');
      const pub = new Publisher(ctx).project(p.id);
      const recategorised = new Set(await writeWorkflow(ctx, p.id, list, now));
      const oldCat = new Map<string, StatusCategory>(all.map((s) => [s.id, s.category]));
      const live = await ctx.db
        .select()
        .from(task)
        .where(and(eq(task.projectId, p.id), isNull(task.deletedAt)))
        .orderBy(sql`rank collate "C"`, task.id);
      // journalled parents before children: the undo reverts a child before its parent republishes it (`treeOrder`)
      const byId = new Map(live.map((t) => [t.id, t]));
      for (const t of (await treeOrder(ctx.db, live.map((x) => x.id))).map((x) => byId.get(x)!)) {
        if (ids.has(t.statusId)) {
          if (!recategorised.has(t.statusId)) continue;
          const cat = list.find((s) => s.id === t.statusId)!.category;
          await ctx.db
            .update(task)
            .set({ completedAt: completedAtFor(cat, oldCat.get(t.statusId) === 'done' ? t.completedAt : null, now), updatedAt: now })
            .where(eq(task.id, t.id));
          await noticeBlockers(ctx, t, oldCat.get(t.statusId)!, cat, list.find((s) => s.id === t.statusId)!.name);
          pub.task(t.id);
          continue;
        }
        const to = i.remap?.[t.statusId] ?? mapStatus(all, t.statusId, list);
        const def = list.find((s) => s.id === to)!;
        await ctx.db
          .update(task)
          .set({ statusId: to, completedAt: completedAtFor(def.category, oldCat.get(t.statusId) === 'done' ? t.completedAt : null, now), updatedAt: now })
          .where(eq(task.id, t.id));
        await logActivity(ctx, t.id, 'status', { from: t.statusId, fromName: all.find((s) => s.id === t.statusId)?.name, to, toName: def.name, category: def.category, reason: 'workflow' });
        if (oldCat.get(t.statusId)) await noticeBlockers(ctx, t, oldCat.get(t.statusId)!, def.category, def.name);
        pub.task(t.id);
      }
      await pub.flush();
      return { id: p.id, statusIds: list.map((s) => s.id) };
    },
  }),

  'tasks.project.duplicate': defineCommand({
    input: inputs.projectDuplicate,
    description: 'Copy a project: its workflow, members and open tasks',
    action: 'project.create',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const src = await projectRow(ctx, i.id);
      await checkProjectLimit(ctx);
      const now = nowIso();
      const id = i.newId ?? randomUUID();
      const name = `${src.name} (copy)`.slice(0, 80);
      const key = await newKey(ctx, name);
      await ctx.db.insert(project).values({ id, tenantId: ctx.tenantId, key, name, color: (src.color + 40) % 360, isPrivate: src.isPrivate, development: false, createdBy: ctx.actorId });
      await setMembers(ctx, id, membersFor(ctx, src.isPrivate, await membersOf(ctx.db, src.id)));
      const statuses = await workflowOf(ctx, src.id);
      const copies = await insertStatuses(
        ctx,
        id,
        statuses.map((s) => ({ name: s.name, category: s.category, wipLimit: s.wipLimit })),
      );
      const mapTo = new Map(statuses.map((s, n) => [s.id, copies[n]!.id]));
      const pub = new Publisher(ctx).project(id);
      const roots = await ctx.db
        .select()
        .from(task)
        .where(and(eq(task.projectId, src.id), isNull(task.parentId), isNull(task.deletedAt)))
        .orderBy(sql`rank collate "C"`);
      for (const t of roots) {
        const cat = statuses.find((s) => s.id === t.statusId)?.category;
        if (cat !== 'todo' && cat !== 'doing') continue;
        const n = await copyTask(ctx, pub, { from: t, parentId: null, projectId: id, title: t.title, statusId: mapTo.get(t.statusId)! }, now);
        await copyChildren(ctx, pub, t.id, n.id, id, now);
      }
      await pub.flush();
      return { id, key };
    },
  }),

  'tasks.project.delete': defineCommand({
    input: inputs.byId,
    description: 'Move a project with all its tasks to Trash',
    action: 'project.update',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id);
      checkManages(ctx, p);
      const now = nowIso();
      const ids = await projectTaskIds(ctx, p.id);
      await ctx.db.update(project).set({ deletedAt: now }).where(eq(project.id, p.id));
      if (ids.length) await ctx.db.update(task).set({ deletedAt: now, updatedAt: now }).where(inArray(task.id, ids));
      await new Publisher(ctx)
        .project(p.id)
        .task(...ids)
        .family(await cadenceFamily(ctx.db, [p.cadenceId]))
        .flush();
      return { id: p.id };
    },
  }),

  'tasks.project.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a project back from Trash with the tasks that went there with it',
    action: 'project.update',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id, { deleted: true });
      await visibleProject(ctx, p);
      checkManages(ctx, p);
      const pub = new Publisher(ctx).project(p.id);
      if (p.deletedAt) {
        const ids = (
          await ctx.db
            .select({ id: task.id })
            .from(task)
            .where(and(eq(task.projectId, p.id), eq(task.deletedAt, p.deletedAt)))
        ).map((t) => t.id);
        await ctx.db.update(project).set({ deletedAt: null }).where(eq(project.id, p.id));
        if (ids.length) await ctx.db.update(task).set({ deletedAt: null }).where(inArray(task.id, ids));
        pub.task(...ids).family(await cadenceFamily(ctx.db, [p.cadenceId]));
      }
      await pub.flush();
      return { id: p.id };
    },
  }),

  'tasks.project.revert': defineCommand({
    input: inputs.projectRevert,
    description: 'Undo only: write a project back to an earlier snapshot (workflow and members included)',
    action: 'project.update',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id, { deleted: true });
      const now = nowIso();
      const set: Partial<typeof project.$inferInsert> = {};
      if (i.key !== undefined) set.key = i.key;
      if (i.name !== undefined) set.name = i.name;
      if (i.color !== undefined) set.color = i.color;
      if (i.development !== undefined) set.development = i.development;
      if (i.cadenceId !== undefined) set.cadenceId = i.cadenceId;
      if (i.archived !== undefined && i.archived !== !!p.archivedAt) set.archivedAt = i.archived ? now : null;
      const isPrivate = i.isPrivate ?? p.isPrivate;
      if (isPrivate !== p.isPrivate) set.isPrivate = isPrivate;
      const before = await membersOf(ctx.db, p.id);
      const members = isPrivate ? (i.memberIds ?? before) : [];
      if (isPrivate !== p.isPrivate || !sameSet(members, before) || set.archivedAt !== undefined) checkManages(ctx, p);
      if (Object.keys(set).length) await ctx.db.update(project).set(set).where(eq(project.id, p.id));
      if (!sameSet(members, before)) await setMembers(ctx, p.id, members);
      const pub = new Publisher(ctx).project(p.id);
      if (isPrivate !== p.isPrivate || !sameSet(members, before)) pub.task(...(await projectTaskIds(ctx, p.id))).baseline(...(await baselineIdsOf(ctx.db, `project:${p.id}`)));
      if (i.statuses) {
        const recategorised = await writeWorkflow(ctx, p.id, i.statuses, now);
        if (recategorised.length) pub.task(...(await projectTaskIds(ctx, p.id, { statusIds: recategorised })));
      }
      // who sees a rhythm follows its projects: the one it had and the one it has again (undone after them)
      if (isPrivate !== p.isPrivate || !sameSet(members, before) || (i.cadenceId !== undefined && i.cadenceId !== p.cadenceId)) pub.family(await cadenceFamily(ctx.db, [p.cadenceId, i.cadenceId]));
      await pub.flush();
      return { id: p.id };
    },
  }),
};

/** The project every space starts with. */
export const GENERAL = { name: 'General', key: 'GEN', preset: 'simple' } as const;
