/**
 * The module's side of the inbox (T1; ADR 0018 §3, ADR 0020 §1–2, D19, D28): the notes a status change sends about the
 * tasks it blocks (`noticeBlockers`, called by every status change and its undo), and the job `digest` — once a day in each
 * person's own time zone, one item with their deadlines of tomorrow. Reminders send theirs in `reminders.ts`.
 * Rules and texts: `domain/notices.ts`.
 */
import { sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { INBOX_KINDS, INBOX_SECTION, inputs, isOpenCategory, type StatusCategory } from '../shared.ts';
import { digestKey, digestsAt, localDays, ownerOf, unblockedKey, unblockedTitle, type DigestTask } from '../domain/notices.ts';
import { rows } from '../repo.ts';

type Ctx = CommandContext;

/**
 * A task's status went from `from` to `to` (named `toName`). Closed (done / cancelled): each open task it blocks that has no
 * open blocker left → an inbox item to that task's assignee (else its creator), unless they did it themselves. Reopened:
 * the items about the tasks it blocks again are withdrawn — they are blocked once more (ADR 0020 §1).
 */
export async function noticeBlockers(ctx: Ctx, blocker: { id: string; key: string }, from: StatusCategory, to: StatusCategory, toName: string) {
  const wasOpen = isOpenCategory(from);
  const open = isOpenCategory(to);
  if (wasOpen === open) return;
  const blocked = await rows<{ id: string; key: string; title: string; assigneeId: string | null; createdBy: string; category: StatusCategory }>(
    ctx.db,
    sql`select t.id, t.key, t.title, t.assignee_id as "assigneeId", t.created_by as "createdBy", s.category
        from mod_tasks.dependency d join mod_tasks.task t on t.id = d.to_task join mod_tasks.status s on s.id = t.status_id
        where d.from_task = ${blocker.id} and d.type = 'blocks' and t.deleted_at is null`,
  );
  if (!blocked.length) return;
  if (open) {
    for (const b of blocked) await ctx.inbox.resolve({ dedupKey: unblockedKey(b.id), as: 'withdrawn' });
    return;
  }
  const still = new Set(
    (
      await rows<{ id: string }>(
        ctx.db,
        sql`select distinct d.to_task as id from mod_tasks.dependency d join mod_tasks.task b on b.id = d.from_task join mod_tasks.status s on s.id = b.status_id
            where d.to_task = any(${sql.param(blocked.map((b) => b.id))}::uuid[]) and d.type = 'blocks' and b.deleted_at is null and s.category in ('todo', 'doing')`,
      )
    ).map((r) => r.id),
  );
  for (const b of blocked) {
    const who = ownerOf(b);
    if (!isOpenCategory(b.category) || still.has(b.id) || who === ctx.actorId) continue;
    ctx.notify({ recipients: [who], kind: INBOX_KINDS.unblocked, section: INBOX_SECTION, subjectId: b.id, title: unblockedTitle(blocker.key, toName), preview: `${b.key} ${b.title}`, dedupKey: unblockedKey(b.id) });
  }
}

export const inboxCommands = {
  // The job `digest` (hourly; every minute on a dev server): idempotent over the data — a person whose local day has turned
  // gets one item with their open deadlines of tomorrow (none — nothing), and the day is recorded, whatever the ticks.
  'tasks.task.digest': defineCommand({
    input: inputs.none,
    description: 'Put each person’s deadlines of tomorrow into their inbox, once a day in their time zone (job digest)',
    system: true,
    ai: false,
    handler: async (ctx) => {
      const now = new Date();
      const people = await ctx.members();
      const last = new Map((await rows<{ personId: string; day: string }>(ctx.db, sql`select person_id as "personId", day::text as day from mod_tasks.digest_day`)).map((r) => [r.personId, r.day]));
      const turning = people.filter((p) => last.get(p.id) !== localDays(p.timeZone, now).today);
      if (!turning.length) return { people: 0, sent: 0 };
      const ids = turning.map((p) => p.id);
      // every local tomorrow across the time zones (two or three distinct days at most)
      const tomorrows = [...new Set(turning.map((p) => localDays(p.timeZone, now).tomorrow))];
      const open = await rows<DigestTask>(
        ctx.db,
        sql`select t.id, t.key, t.title, t.assignee_id as "assigneeId", t.created_by as "createdBy", t.due_on::text as "dueOn"
            from mod_tasks.task t join mod_tasks.status s on s.id = t.status_id
            where t.deleted_at is null and s.category in ('todo', 'doing') and t.due_on = any(${sql.param(tomorrows)}::date[])
              and (t.assignee_id = any(${sql.param(ids)}::uuid[]) or (t.assignee_id is null and t.created_by = any(${sql.param(ids)}::uuid[])))`,
      );
      const { due, digests } = digestsAt(now, turning, last, open);
      for (const d of digests) ctx.notify({ recipients: [d.personId], kind: INBOX_KINDS.digest, section: INBOX_SECTION, subjectId: d.subjectId, title: d.title, preview: d.preview, dedupKey: digestKey(d.day) });
      for (const d of due) {
        await ctx.db.execute(
          sql`insert into mod_tasks.digest_day (tenant_id, person_id, day) values (${ctx.tenantId}, ${d.personId}, ${d.day}::date)
              on conflict (tenant_id, person_id) do update set day = excluded.day`,
        );
      }
      return { people: due.length, sent: digests.length };
    },
  }),
};
