/**
 * tasks.*.import — tasks of another product (ADR 0027), written by `kolesctl import` and by nobody else (`sources: ['import']`).
 * They keep their number, author and times; what is here already is left alone, and nobody is told. What does not fit the
 * rules of the model is not guessed: it is answered back, and the importer puts it into its report.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineCommand } from '@koles/core';
import { activity, dependency, project, task, taskKeyAlias } from '../schema.ts';
import { DEP_TYPES, POINTS, PRIORITIES, PROJECT_PEOPLE_MAX } from '../shared.ts';
import { dependencyError, type Edge } from '../domain/deps.ts';
import { formatKey } from '../domain/keys.ts';
import { rankAfter } from '../domain/rank.ts';
import { childrenMap, placementError, type TreeNode } from '../domain/tree.ts';
import { addWatchers, allocateKey, badInput, baselineIdsOf, cadenceFamily, projectRow, Publisher, rows, setLabels, treesOf, uuids, workflowOf } from '../repo.ts';
import { ensureLabels } from './labels.ts';
import { setMembers } from './projects.ts';
import { projectTaskIds } from './tasks.ts';

export const IMPORT_BATCH = 100;
const DESCRIPTION_MAX = 100_000;

const importedTask = z.object({
  id: z.uuid(),
  /** Its number there; taken when it is free here. */
  number: z.number().int().positive().max(2_000_000_000).nullable(),
  /** Its other keys: links to them keep working. */
  aliases: z.array(z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/).max(20)).max(20).default([]),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(DESCRIPTION_MAX).default(''),
  statusId: z.uuid(),
  priority: z.enum(PRIORITIES).nullable().default(null),
  estimate: z.literal(POINTS).nullable().default(null),
  assigneeId: z.uuid().nullable().default(null),
  createdBy: z.uuid(),
  /** Its creator has no account here and `createdBy` stands in for them: they are not made a watcher. */
  unknownCreator: z.boolean().default(false),
  labels: z.array(z.string().trim().min(1).max(40)).max(50).default([]),
  dueOn: z.iso.date().nullable().default(null),
  parentId: z.uuid().nullable().default(null),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable().default(null),
});
export type ImportedTask = z.input<typeof importedTask>;

/** Where the list of links ends: more of them go there, and a description without one gets it, above the line about its author. */
export function withLinks(description: string, lines: readonly string[]): string {
  const list = lines.join('\n');
  const have = [...description.matchAll(/^\*\*Links\*\*(?:\n- \[.*)+/gm)].at(-1);
  if (have) {
    const end = have.index + have[0].length;
    return `${description.slice(0, end)}\n${list}${description.slice(end)}`;
  }
  const by = /(?:^|\n\n)_Created in Linear by [^\n]*_$/.exec(description);
  const text = by ? description.slice(0, by.index) : description;
  return [text, `**Links**\n${list}`, by?.[0].trim() ?? ''].filter(Boolean).join('\n\n');
}

export const importCommands = {
  'tasks.project.importAccess': defineCommand({
    input: z.object({ id: z.uuid(), memberIds: z.array(z.uuid()).min(1).max(PROJECT_PEOPLE_MAX), ownerId: z.uuid().describe('One of them: the project becomes theirs when its creator is not among them') }),
    description: 'A project of an earlier import becomes private, with exactly these people: whoever ran the import is not kept in it',
    action: 'project.update',
    effect: 'write',
    sources: ['import'],
    ai: false,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.id);
      const ids = new Set(i.memberIds);
      const members = await ctx.members();
      if ([...ids].some((m) => !members.some((x) => x.id === m))) throw badInput('people of a project are members of this space');
      if (!ids.has(i.ownerId) || members.find((m) => m.id === i.ownerId)!.role === 'guest') throw badInput('a project belongs to one of its people, and not to a guest');
      // the dialog of a project always keeps its creator in it: one who is not of the team would come back with the next change
      await ctx.db.update(project).set({ isPrivate: true, ...(!ids.has(p.createdBy) && { createdBy: i.ownerId }) }).where(eq(project.id, p.id));
      await setMembers(ctx, p.id, i.memberIds);
      await new Publisher(ctx)
        .project(p.id)
        .task(...(await projectTaskIds(ctx, p.id)))
        .baseline(...(await baselineIdsOf(ctx.db, `project:${p.id}`)))
        .family(await cadenceFamily(ctx.db, [p.cadenceId]))
        .flush();
      return { id: p.id };
    },
  }),

  'tasks.link.import': defineCommand({
    input: z.object({ tasks: z.array(z.object({ id: z.uuid(), lines: z.array(z.string().regex(/^- \[[^\n]*$/)).min(1) })).min(1).max(IMPORT_BATCH) }),
    description: 'Links of issues whose tasks are here already, into the list in their descriptions',
    action: 'task.update',
    effect: 'write',
    sources: ['import'],
    ai: false,
    handler: async (ctx, i) => {
      const pub = new Publisher(ctx);
      const refused: string[] = [];
      for (const { id, lines } of i.tasks) {
        const [t] = await ctx.db.select({ description: task.description, deletedAt: task.deletedAt }).from(task).where(eq(task.id, id)).for('update');
        const description = t && !t.deletedAt ? withLinks(t.description, lines) : null;
        if (description === null || description.length > DESCRIPTION_MAX) {
          refused.push(id);
          continue;
        }
        await ctx.db.update(task).set({ description }).where(eq(task.id, id));
        pub.task(id);
      }
      await pub.flush();
      return { refused };
    },
  }),

  'tasks.task.import': defineCommand({
    input: z.object({ projectId: z.uuid(), tasks: z.array(importedTask).min(1).max(IMPORT_BATCH).describe('A parent comes before its subtasks, and is in the same project') }),
    description: 'Tasks of another product into a project, with their numbers, authors and times',
    action: 'task.create',
    effect: 'write',
    sources: ['import'],
    ai: false,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.projectId);
      await ctx.db.execute(sql`select 1 from mod_tasks.project where id = ${p.id} for update`);
      const have = new Set((await ctx.db.select({ id: task.id }).from(task).where(inArray(task.id, i.tasks.map((t) => t.id)))).map((r) => r.id));
      const fresh = i.tasks.filter((t) => !have.has(t.id));
      const wf = new Map((await workflowOf(ctx, p.id, { archived: true })).map((s) => [s.id, s]));
      const members = new Set((await ctx.members()).map((m) => m.id));
      const nodes = await treesOf(ctx.db, [...new Set(fresh.flatMap((t) => (t.parentId ? [t.parentId] : [])))]);
      const byId = new Map<string, TreeNode>(nodes.map((n) => [n.id, n]));
      // who reads a subtask is decided by the project of the task at the top: under a parent elsewhere it would be read by others
      const inside = new Set(byId.size ? (await ctx.db.select({ id: task.id }).from(task).where(and(inArray(task.id, [...byId.keys()]), eq(task.projectId, p.id)))).map((r) => r.id) : []);
      const wanted = [...new Set(fresh.flatMap((t) => [...(t.number ? [formatKey(p.key, t.number)] : []), ...t.aliases]))];
      const taken = new Set(
        (await rows<{ key: string }>(ctx.db, sql`select key from mod_tasks.task where key = any(${sql.param(wanted)}::text[]) union select key from mod_tasks.task_key_alias where key = any(${sql.param(wanted)}::text[])`)).map((r) => r.key),
      );
      const last = new Map<string, string | null>();
      const pub = new Publisher(ctx);
      const imported: Array<{ id: string; key: string }> = [];
      const detached: string[] = [];
      for (const t of fresh) {
        const st = wf.get(t.statusId);
        if (!st) throw badInput('the status is not in this workflow');
        if (!members.has(t.createdBy) || (t.assigneeId && !members.has(t.assigneeId))) throw badInput('people of a task are members of this space');
        let parentId = t.parentId;
        if (parentId && (!inside.has(parentId) || placementError(byId, childrenMap(byId.values()), { id: t.id, type: null }, parentId))) {
          parentId = null;
          detached.push(t.id);
        }
        byId.set(t.id, { id: t.id, parentId, type: null });
        inside.add(t.id);
        const own = t.number ? formatKey(p.key, t.number) : null;
        let key: string;
        if (own && !taken.has(own)) {
          key = own;
          await ctx.db.execute(sql`update mod_tasks.project set next_number = greatest(next_number, ${t.number! + 1}) where id = ${p.id}`);
        } else key = await allocateKey(ctx, p);
        taken.add(key);
        const place = parentId ?? '';
        if (!last.has(place)) {
          const [r] = await rows<{ rank: string | null }>(ctx.db, sql`select max(rank collate "C") as rank from mod_tasks.task where project_id = ${p.id} and parent_id is not distinct from ${parentId}::uuid and deleted_at is null`);
          last.set(place, r?.rank ?? null);
        }
        const rank = rankAfter(last.get(place) ?? null);
        last.set(place, rank);
        await ctx.db.insert(task).values({
          id: t.id,
          tenantId: ctx.tenantId,
          key,
          projectId: p.id,
          parentId,
          title: t.title,
          description: t.description,
          statusId: st.id,
          priority: t.priority,
          assigneeId: t.assigneeId,
          createdBy: t.createdBy,
          dueOn: t.dueOn,
          rank,
          completedAt: st.category === 'done' ? (t.completedAt ?? t.createdAt) : null,
          source: 'import',
          estimate: p.development ? t.estimate : null,
          createdAt: t.createdAt,
          updatedAt: t.createdAt,
        });
        const aliases = [...new Set(t.aliases)].filter((a) => a !== key && !taken.has(a));
        for (const a of aliases) taken.add(a);
        if (aliases.length) await ctx.db.insert(taskKeyAlias).values(aliases.map((a) => ({ tenantId: ctx.tenantId, key: a, taskId: t.id })));
        await setLabels(ctx, t.id, await ensureLabels(ctx, pub, t.labels));
        await addWatchers(ctx, t.id, [t.unknownCreator ? null : t.createdBy, t.assigneeId]);
        await ctx.db.insert(activity).values({ id: randomUUID(), tenantId: ctx.tenantId, taskId: t.id, actorId: t.createdBy, via: 'system', kind: 'created', payload: { imported: true }, at: t.createdAt });
        pub.task(t.id);
        imported.push({ id: t.id, key });
      }
      await pub.flush();
      return { imported, detached };
    },
  }),

  'tasks.dependency.import': defineCommand({
    input: z.object({ links: z.array(z.object({ from: z.uuid(), to: z.uuid(), type: z.enum(DEP_TYPES) })).min(1).max(IMPORT_BATCH) }),
    description: 'Links between tasks of another product',
    action: 'task.update',
    effect: 'write',
    sources: ['import'],
    ai: false,
    handler: async (ctx, { links }) => {
      const ids = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      const live = new Set((await rows<{ id: string }>(ctx.db, sql`select id from mod_tasks.task where id = any(${uuids(ids)}) and deleted_at is null`)).map((r) => r.id));
      const edges = await rows<Edge>(ctx.db, sql`select from_task as "from", to_task as "to", type from mod_tasks.dependency where type = 'blocks' or from_task = any(${uuids(ids)})`);
      const pub = new Publisher(ctx);
      const refused: Array<{ from: string; to: string; type: string; reason: string }> = [];
      let imported = 0;
      for (const l of links) {
        if (edges.some((e) => e.from === l.from && e.to === l.to && e.type === l.type)) continue;
        const reason = live.has(l.from) && live.has(l.to) ? dependencyError(edges, l.from, l.to, l.type) : 'one of the tasks is gone';
        if (reason) {
          refused.push({ ...l, reason });
          continue;
        }
        await ctx.db.insert(dependency).values({ tenantId: ctx.tenantId, fromTask: l.from, toTask: l.to, type: l.type });
        edges.push(l);
        pub.task(l.from);
        imported++;
      }
      await pub.flush();
      return { imported, refused };
    },
  }),
};
