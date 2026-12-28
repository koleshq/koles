/**
 * tasks.template.* — a task saved as a template and made again (grill, prototype store/store.ts:1342-1370). A template
 * is its owner's; one with a project is shared with that project's people. Applying one is a single command — the root
 * and its flat subtasks in one transaction, so one undo removes them all.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { label, project, task, template } from '../schema.ts';
import { inputs, type TemplateSubtask } from '../shared.ts';
import { badInput, forbidden, liveLabels, logActivity, notFound, nowIso, Publisher, taskRow } from '../repo.ts';
import { createTask } from './tasks.ts';

type Ctx = CommandContext;

async function templateRow(ctx: Ctx, id: string, deleted = false) {
  const [t] = await ctx.db.select().from(template).where(eq(template.id, id));
  if (!t || (!deleted && t.deletedAt)) throw notFound('template');
  return t;
}

/** Its owner changes a template; a template shared with a project — anyone who sees it and may manage templates. */
async function mayChange(ctx: Ctx, t: { id: string; ownerId: string; projectId: string | null }) {
  if (t.ownerId === ctx.actorId) return;
  if (t.projectId && (await ctx.getEntity(t.id))) return;
  throw forbidden('only its owner changes this template');
}

/** A project for a template: it must exist and be visible to the actor. */
async function checkProject(ctx: Ctx, projectId: string | null | undefined) {
  if (!projectId) return;
  if (!(await ctx.getEntity(projectId))) throw notFound('project');
}

export const templateCommands = {
  'tasks.template.create': defineCommand({
    input: inputs.templateCreate,
    description: 'Save a task (title, description, priority, labels, project and its subtasks) as a template',
    action: 'template.manage',
    effect: 'write',
    target: (i) => i.fromTaskId,
    handler: async (ctx, i) => {
      const src = await taskRow(ctx, i.fromTaskId);
      const kids = await ctx.db
        .select()
        .from(task)
        .where(and(eq(task.parentId, src.id), isNull(task.deletedAt)))
        .orderBy(sql`rank collate "C"`);
      const subtasks: TemplateSubtask[] = kids.map((k) => ({ title: k.title, description: k.description, priority: k.priority }));
      const labelIds = (await ctx.db.execute(sql`select label_id as id from mod_tasks.task_label where task_id = ${src.id} order by label_id`)).rows.map((r) => r.id as string);
      const id = i.id ?? randomUUID();
      await ctx.db.insert(template).values({
        id,
        tenantId: ctx.tenantId,
        ownerId: ctx.actorId,
        name: i.name,
        title: src.title,
        description: src.description,
        priority: src.priority,
        labelIds,
        projectId: src.projectId,
        subtasks,
      });
      await new Publisher(ctx).template(id).flush();
      return { id };
    },
  }),

  'tasks.template.update': defineCommand({
    input: inputs.templateUpdate,
    description: 'Change a template: name, title, description, priority, labels, project, subtasks',
    action: 'template.manage',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const t = await templateRow(ctx, i.id);
      await mayChange(ctx, t);
      if (i.projectId !== undefined && i.projectId !== t.projectId) await checkProject(ctx, i.projectId);
      let labelIds = i.labelIds;
      if (labelIds !== undefined) {
        // the undo writes back labels that may have been deleted since; a person picks only live ones
        if (ctx.source === 'undo') labelIds = (await ctx.db.select({ id: label.id }).from(label).where(inArray(label.id, labelIds.length ? labelIds : [randomUUID()]))).map((l) => l.id);
        else await liveLabels(ctx, labelIds);
      }
      const set = {
        ...(i.name !== undefined && { name: i.name }),
        ...(i.title !== undefined && { title: i.title }),
        ...(i.description !== undefined && { description: i.description }),
        ...(i.priority !== undefined && { priority: i.priority }),
        ...(labelIds !== undefined && { labelIds: [...new Set(labelIds)] }),
        ...(i.projectId !== undefined && { projectId: i.projectId }),
        ...(i.subtasks !== undefined && { subtasks: i.subtasks }),
      };
      if (Object.keys(set).length) await ctx.db.update(template).set(set).where(eq(template.id, t.id));
      await new Publisher(ctx).template(t.id).flush();
      return { id: t.id };
    },
  }),

  'tasks.template.delete': defineCommand({
    input: inputs.byId,
    description: 'Delete a template (tasks made from it stay)',
    action: 'template.manage',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const t = await templateRow(ctx, i.id);
      await mayChange(ctx, t);
      await ctx.db.update(template).set({ deletedAt: nowIso() }).where(eq(template.id, t.id));
      await new Publisher(ctx).template(t.id).flush();
      return { id: t.id };
    },
  }),

  'tasks.template.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a deleted template back',
    action: 'template.manage',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const t = await templateRow(ctx, i.id, true);
      if (t.ownerId !== ctx.actorId && !(t.projectId && (await ctx.getEntity(t.projectId)))) throw notFound('template');
      if (t.deletedAt) await ctx.db.update(template).set({ deletedAt: null }).where(eq(template.id, t.id));
      await new Publisher(ctx).template(t.id).flush();
      return { id: t.id };
    },
  }),

  'tasks.template.apply': defineCommand({
    input: inputs.templateApply,
    description: 'Make a task (with its subtasks) from a template; overrides: project, title, When, deadline',
    action: 'task.create',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const t = await templateRow(ctx, i.id);
      const o = i.overrides ?? {};
      let projectId: string | null;
      if (o.projectId !== undefined) projectId = o.projectId;
      else if (t.projectId) {
        // the template's project, if it is still there for the actor; otherwise the task is made without one
        const [p] = await ctx.db.select({ archivedAt: project.archivedAt, deletedAt: project.deletedAt }).from(project).where(eq(project.id, t.projectId));
        projectId = p && !p.archivedAt && !p.deletedAt && (await ctx.getEntity(t.projectId)) ? t.projectId : null;
      } else projectId = null;
      const labelIds = (await ctx.db.select({ id: label.id }).from(label).where(and(inArray(label.id, t.labelIds.length ? t.labelIds : [randomUUID()]), isNull(label.deletedAt)))).map((l) => l.id);
      const pub = new Publisher(ctx);
      const root = await createTask(ctx, pub, {
        id: i.newId,
        title: o.title ?? t.title,
        description: t.description,
        priority: t.priority,
        labelIds,
        projectId,
        startOn: o.startOn ?? undefined,
        dueOn: o.dueOn ?? undefined,
        source: 'template',
        fromTemplate: t.id,
      });
      for (const s of t.subtasks as TemplateSubtask[]) {
        if (!s.title?.trim()) throw badInput('a subtask of the template has no title');
        await createTask(ctx, pub, { title: s.title, description: s.description, priority: s.priority, parentId: root.id, source: 'template', fromTemplate: t.id });
      }
      await logActivity(ctx, root.id, 'template', { templateId: t.id, name: t.name }, 'template');
      await pub.flush();
      return root;
    },
  }),
};
