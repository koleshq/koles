/**
 * tasks — module manifest (server). The only file the core reads; it never imports anything else from here.
 * Task model v1: ADR 0013 (task without a project, key aliases, occurrences, views as objects), ADR 0015 (development
 * development mode — L5d-1: rhythms, cycles, the job `cycles`), ADR 0017 (jobs run as the system actor) §1–2 (L5a-1, L5a-2).
 * T1 (plan § T1, D19, D28, D35): inbox notes — reminders, “Unblocked”, the deadline digest (job `digest`); messages linked
 * as context.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { defineModule, defineQuery, KOLES_VERSION, KolesError } from '@koles/core';
import { activity, task, taskKeyAlias } from './schema.ts';
import { inputs, PRIORITIES, TRASH_DAYS, type StatusCategory } from './shared.ts';
import { rows, taskSnapshots } from './repo.ts';
import { taskCommands } from './commands/tasks.ts';
import { projectCommands, GENERAL } from './commands/projects.ts';
import { labelCommands } from './commands/labels.ts';
import { reminderCommands } from './commands/reminders.ts';
import { templateCommands } from './commands/templates.ts';
import { viewCommands } from './commands/views.ts';
import { baselineCommands } from './commands/baselines.ts';
import { cycleCommands } from './commands/cycles.ts';
import { inboxCommands } from './commands/inbox.ts';
import { importCommands } from './commands/import.ts';

const completed = z.object({ taskId: z.uuid(), title: z.string(), projectId: z.uuid().nullable(), private: z.boolean() });

export default defineModule({
  name: 'tasks',
  version: KOLES_VERSION,
  title: 'Tasks',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'),
  entities: {
    // Search (ADR 0016 §2): the title, the key, the old keys and the description. `GEN-5` and `gen 5` both find the task:
    // the core's normaliser turns key separators into spaces (core migration 0014_search_key_separators).
    // Undo (ADR 0016 §4): a task goes back to its snapshot verbatim (`revert`), one row at a time — the domain commands
    // cascade (a move re-keys a subtree, a restore lifts orphans), which the per-entity undo must not repeat.
    task: {
      title: 'Task',
      searchable: ['key', 'aliases', 'description'],
      edit: 'task.update',
      undo: { update: 'tasks.task.revert', delete: 'tasks.task.discard', restore: 'tasks.task.undelete' },
    },
    project: { title: 'Project', searchable: ['key'], edit: 'project.update', undo: { update: 'tasks.project.revert' } },
    label: { title: 'Label' },
    // one person's; only they see it (sync, search, the toast). No update: only the job changes it (fired).
    reminder: { title: 'Reminder' },
    // undo writes them back through tasks.<type>.update — the snapshot keys are its input keys
    template: { title: 'Template' },
    view: { title: 'View' },
    // a kept plan of a Gantt (L5c): never updated in place — take / delete / restore; the undo uses the last two
    baseline: { title: 'Baseline' },
    // development mode (ADR 0015 §2): a rhythm and its cycles, seen by the people of the projects that work in it. The undo
    // writes them back verbatim and removes the ones a command made; closing a cycle is the job's, never undone.
    cadence: { title: 'Rhythm of cycles', undo: { update: 'tasks.cadence.revert', delete: 'tasks.cadence.discard' } },
    cycle: { title: 'Cycle', searchable: ['goal'], edit: 'cycle.update', undo: { update: 'tasks.cycle.revert', delete: 'tasks.cycle.discard' } },
  },
  permissions: {
    roles: {
      // `task.purgeOwn` — delete for good what you created; `task.purge` — anyone's (`tasks.task.purge` asks ctx.can).
      // `view.share` — share a saved view with a project (asked by ctx.can in tasks.view.*).
      // `project.manage` — who sees a project (private, its members), archive and Trash of anyone's project; without it only
      // of the projects one created (asked by ctx.can in tasks.project.*).
      // `cadence.manage` — a rhythm and who shares it; `cycle.update` — a cycle's name, goal, capacity (ADR 0015).
      owner: ['project.create', 'project.update', 'project.manage', 'task.create', 'task.update', 'task.delete', 'task.purge', 'task.purgeOwn', 'task.follow', 'label.manage', 'reminder.manage', 'template.manage', 'view.manage', 'view.share', 'cadence.manage', 'cycle.update'],
      member: ['project.create', 'project.update', 'task.create', 'task.update', 'task.delete', 'task.purgeOwn', 'task.follow', 'label.manage', 'reminder.manage', 'template.manage', 'view.manage', 'view.share', 'cadence.manage', 'cycle.update'],
      // plan §2: a guest creates tasks only where they can see — a visible project (the bus checks the target) or none;
      // reminders for themselves and personal views
      guest: ['task.create', 'task.update', 'task.follow', 'reminder.manage', 'view.manage'],
    },
  },
  // ADR 0024: the task card, the board and the digest of MCP
  agent: {
    work: {
      type: 'task',
      container: 'project',
      create: 'tasks.task.create',
      update: 'tasks.task.update',
      fields: { key: 'key', aliases: 'aliases', description: 'description', category: 'category', priority: 'priority', assignee: 'assigneeId', start: 'startOn', due: 'dueOn', container: 'projectId', source: 'sourceMessageId' },
      containerKey: 'key',
      categories: [{ id: 'todo', title: 'To do' }, { id: 'doing', title: 'In progress' }, { id: 'done', title: 'Done', over: true }, { id: 'cancelled', title: 'Cancelled', over: true }] satisfies Array<{ id: StatusCategory; title: string; over?: boolean }>,
      priorities: PRIORITIES,
      path: '/m/tasks/t/{key}',
    },
  },
  events: {
    publishes: {
      'tasks.task.created': z.object({ taskId: z.uuid(), title: z.string(), private: z.boolean() }),
      'tasks.task.completed': completed,
      // a done task opened again (by a person or an undo)
      'tasks.task.reopened': completed,
      // whose a task is, when it is due, whether it is open — when one of them changed (never the title)
      'tasks.task.planned': z.object({ taskId: z.uuid(), assigneeId: z.uuid().nullable(), dueOn: z.iso.date().nullable(), open: z.boolean(), deleted: z.boolean(), closedAt: z.string().nullable() }),
    },
  },
  commands: { ...projectCommands, ...taskCommands, ...labelCommands, ...reminderCommands, ...templateCommands, ...viewCommands, ...baselineCommands, ...cycleCommands, ...inboxCommands, ...importCommands },
  // ADR 0017 §1: cron in UTC, run as the system actor in every space with the module on; both commands are idempotent
  jobs: {
    remind: { schedule: '* * * * *', command: 'tasks.reminder.fire' },
    'purge-trash': { schedule: '17 3 * * *', command: 'tasks.task.purgeExpired' },
    // plan cycles ahead, close the ones that are over and roll their open work (ADR 0015 §3). Hourly; a dev server
    // (KOLES_DEV=1 — the dev and e2e servers) ticks every minute, so a seeded cycle that is over rolls within a minute.
    cycles: { schedule: process.env.KOLES_DEV === '1' ? '* * * * *' : '0 * * * *', command: 'tasks.cycle.sync' },
    // T1 (D19): each person's deadlines of tomorrow, once a day in their time zone — hourly, so every zone's day is caught
    // near its start; a dev server ticks every minute (as `cycles`) for a check by hand
    digest: { schedule: process.env.KOLES_DEV === '1' ? '* * * * *' : '0 * * * *', command: 'tasks.task.digest' },
  },
  queries: {
    'tasks.task.activity': defineQuery({
      input: inputs.activity,
      action: '*',
      description: 'History of a task: created, status, assignee, dates, project, parent, trash, duplicates',
      handler: async (ctx, i) => {
        const snap = (await taskSnapshots(ctx.db, [i.taskId])).get(i.taskId);
        if (!snap || !ctx.canSee(snap.audience)) throw new KolesError('not_found', 'task not found');
        const list = await ctx.db.select().from(activity).where(eq(activity.taskId, i.taskId)).orderBy(activity.at);
        return list.map((a) => ({ id: a.id, at: a.at, actorId: a.actorId, via: a.via, kind: a.kind, payload: a.payload }));
      },
    }),
    // L5d-2 (grill B4): time in the column is derived from the activity — the Cycle board asks for the cards it shows at once
    'tasks.task.statusSince': defineQuery({
      input: z.object({ ids: z.array(z.uuid()).max(500) }),
      action: '*',
      description: 'When each of these tasks got its current status (the last status change, else its creation) — for “days in the column”',
      handler: async (ctx, i) => {
        if (!i.ids.length) return {};
        const snaps = await taskSnapshots(ctx.db, i.ids);
        const seen = i.ids.filter((id) => {
          const s = snaps.get(id);
          return s && ctx.canSee(s.audience);
        });
        if (!seen.length) return {};
        const last = await ctx.db
          .select({ taskId: activity.taskId, at: sql<string>`max(${activity.at})` })
          .from(activity)
          .where(and(inArray(activity.taskId, seen), eq(activity.kind, 'status')))
          .groupBy(activity.taskId);
        const out: Record<string, string> = {};
        for (const id of seen) out[id] = (snaps.get(id)!.data as { createdAt: string }).createdAt;
        for (const r of last) if (r.at) out[r.taskId] = new Date(r.at).toISOString();
        return out;
      },
    }),
    'tasks.task.trash': defineQuery({
      input: inputs.none,
      action: '*',
      description: 'Trash: deleted tasks the caller sees (each with the subtasks that went with it — `with`: their ids, keys, titles) and the days left before they go for good',
      handler: async (ctx) => {
        const all = await rows<{ id: string; key: string; title: string; parentId: string | null; deletedAt: string }>(
          ctx.db,
          sql`select id, key, title, parent_id as "parentId", deleted_at as "deletedAt" from mod_tasks.task where deleted_at is not null order by deleted_at desc, id`,
        );
        const byId = new Map(all.map((t) => [t.id, t]));
        // a root of Trash: its parent is live, or went to Trash at another moment (on its own)
        const isRoot = (t: (typeof all)[number]) => !t.parentId || byId.get(t.parentId)?.deletedAt !== t.deletedAt;
        const roots = all.filter(isRoot);
        const snaps = await taskSnapshots(ctx.db, roots.map((t) => t.id));
        // the subtasks that went to Trash with a root (its whole branch, deleted at the same moment)
        const branch = (id: string, at: string): Array<{ id: string; key: string; title: string }> =>
          all.filter((c) => c.parentId === id && c.deletedAt === at).flatMap((c) => [{ id: c.id, key: c.key, title: c.title }, ...branch(c.id, at)]);
        const day = 86_400_000;
        return roots
          .filter((t) => {
            const s = snaps.get(t.id);
            return s && ctx.canSee(s.audience);
          })
          .map((t) => {
            const d = snaps.get(t.id)!.data as { key: string; projectId: string | null };
            return {
              id: t.id,
              key: d.key,
              title: snaps.get(t.id)!.title,
              projectId: d.projectId,
              parentId: t.parentId,
              deletedAt: new Date(t.deletedAt).toISOString(),
              subtasks: branch(t.id, t.deletedAt).length,
              with: branch(t.id, t.deletedAt),
              daysLeft: Math.max(0, TRASH_DAYS - Math.floor((Date.now() - new Date(t.deletedAt).getTime()) / day)),
            };
          });
      },
    }),
    'tasks.task.byKey': defineQuery({
      input: z.object({ key: z.string().min(3).max(20) }),
      action: '*',
      description: 'Find a task by its key or an old key (links never break)',
      handler: async (ctx, i) => {
        const key = i.key.trim().toUpperCase();
        const [hit] = await ctx.db
          .select({ id: task.id })
          .from(task)
          .leftJoin(taskKeyAlias, eq(taskKeyAlias.taskId, task.id))
          .where(or(eq(task.key, key), eq(taskKeyAlias.key, key)))
          .limit(1);
        if (!hit) return null;
        const snap = (await taskSnapshots(ctx.db, [hit.id])).get(hit.id);
        return snap && !snap.deleted && ctx.canSee(snap.audience) ? { id: hit.id, key: (snap.data as { key: string }).key } : null;
      },
    }),
  },
  onEnable: async (run) => {
    await run('tasks.project.create', GENERAL);
  },
});
