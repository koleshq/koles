/**
 * tasks.reminder.* — "Remind me" (grill R6, D15): a reminder is one person's, on a task they can see, at an absolute
 * instant (`timestamptz`). The job `remind` (every minute) runs `tasks.reminder.fire` as the system actor: it marks every
 * reminder that is due, publishes the change — the client of that person shows a toast / browser notification (L5b) —
 * and puts it into their inbox, section Tasks (T1, D28): one item per reminder, never a second one.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { reminder } from '../schema.ts';
import { INBOX_KINDS, INBOX_SECTION, inputs } from '../shared.ts';
import { REMINDER_TITLE, reminderKey } from '../domain/notices.ts';
import { notFound, nowIso, Publisher, rows, taskRow } from '../repo.ts';

/** A reminder of the actor (someone else's does not exist for them). */
async function ownReminder(ctx: CommandContext, id: string) {
  const [r] = await ctx.db.select().from(reminder).where(eq(reminder.id, id));
  if (!r || r.personId !== ctx.actorId) throw notFound('reminder');
  return r;
}

export const reminderCommands = {
  'tasks.reminder.create': defineCommand({
    input: inputs.reminderCreate,
    description: 'Remind me of a task at a moment (for myself only)',
    action: 'reminder.manage',
    effect: 'write',
    target: (i) => i.taskId,
    handler: async (ctx, i) => {
      await taskRow(ctx, i.taskId);
      const id = i.id ?? randomUUID();
      await ctx.db.insert(reminder).values({ id, tenantId: ctx.tenantId, taskId: i.taskId, personId: ctx.actorId, remindAt: new Date(i.remindAt).toISOString() });
      await new Publisher(ctx).reminder(id).flush();
      return { id };
    },
  }),

  'tasks.reminder.delete': defineCommand({
    input: inputs.byId,
    description: 'Delete one of my reminders',
    action: 'reminder.manage',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const r = await ownReminder(ctx, i.id);
      if (!r.deletedAt) await ctx.db.update(reminder).set({ deletedAt: nowIso() }).where(eq(reminder.id, r.id));
      await new Publisher(ctx).reminder(r.id).flush();
      return { id: r.id };
    },
  }),

  'tasks.reminder.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring back a deleted reminder of mine',
    action: 'reminder.manage',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const r = await ownReminder(ctx, i.id);
      if (r.deletedAt) await ctx.db.update(reminder).set({ deletedAt: null }).where(eq(reminder.id, r.id));
      await new Publisher(ctx).reminder(r.id).flush();
      return { id: r.id };
    },
  }),

  // Idempotent over the data (ADR 0017 §1): "everything due and not fired yet", whatever ticks were missed. A reminder of a
  // task in Trash waits — it fires if the task comes back.
  'tasks.reminder.fire': defineCommand({
    input: inputs.none,
    description: 'Mark every due reminder as fired and publish it (job remind)',
    system: true,
    ai: false,
    handler: async (ctx) => {
      const due = await rows<{ id: string; taskId: string; personId: string; key: string; title: string }>(
        ctx.db,
        sql`update mod_tasks.reminder r set fired_at = now()
            from mod_tasks.task t
            where t.id = r.task_id and t.deleted_at is null and r.fired_at is null and r.deleted_at is null and r.remind_at <= now()
            returning r.id, r.task_id as "taskId", r.person_id as "personId", t.key, t.title`,
      );
      // D28: the inbox has it (a person who no longer sees the task gets nothing — the core skips them)
      for (const r of due) ctx.notify({ recipients: [r.personId], kind: INBOX_KINDS.reminder, section: INBOX_SECTION, subjectId: r.taskId, title: REMINDER_TITLE, preview: `${r.key} ${r.title}`, dedupKey: reminderKey(r.id) });
      await new Publisher(ctx).reminder(...due.map((r) => r.id)).flush();
      return { fired: due.length };
    },
  }),
};
