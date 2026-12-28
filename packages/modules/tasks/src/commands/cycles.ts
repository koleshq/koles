/**
 * Development mode (ADR 0015, grill C1–C5, D18): rhythms (`tasks.cadence`), their cycles (`tasks.cycle`), sharing a rhythm
 * between projects, and the job `cycles` that plans ahead and closes cycles — open work rolls into the next one, the
 * statistics of the closed one are frozen. The rules live in `domain/cycles.ts`; this file only reads rows, applies what the
 * domain decided and publishes the snapshots. Prototype store/store.ts:1623-1720 (setDevelopment, updateCadence,
 * shareCadence, updateCycle, syncCycles).
 *
 * Planning ahead happens in the person's command (turning development on, changing the rhythm, sharing it); closing — only
 * in the job, as the system actor: a rollover is never part of someone's undo.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { cadence, cycle, project, task } from '../schema.ts';
import { inputs } from '../shared.ts';
import { clampCadence, cycleLabel, cyclesOf, DEFAULT_CADENCE, mapCycle, planCycles, redateFuture, startedCycle, syncCycles, type CadenceLike, type CycleLike, type DevTask } from '../domain/cycles.ts';
import { plusDays, utcDay } from '../domain/dates.ts';
import { badInput, cadenceFamily, cadenceSnapshots, conflict, cycleSnapshots, cyclesOfCadences, logActivity, notFound, nowIso, projectRow, Publisher, rows, todayOf, treeOrder, type ProjectRow } from '../repo.ts';

type Ctx = CommandContext;

/** A field of an undo snapshot, or the row's own when the snapshot does not name it. */
const pick = <T>(v: T | undefined, cur: T) => (v !== undefined ? v : cur);

const cadenceLike = (c: typeof cadence.$inferSelect): CadenceLike => ({ id: c.id, weeks: c.weeks, startDay: c.startDay, cooldownWeeks: c.cooldownWeeks, ahead: c.ahead });

async function cadenceRow(ctx: Ctx, id: string) {
  const [c] = await ctx.db.select().from(cadence).where(eq(cadence.id, id));
  if (!c) throw notFound('rhythm');
  return c;
}

export async function cycleRow(ctx: Ctx, id: string) {
  const [c] = await ctx.db.select().from(cycle).where(eq(cycle.id, id));
  if (!c) throw notFound('cycle');
  return c;
}

/** A first day of cycles someone may choose: up to half a year back (a team already mid-cycle), two months ahead. */
function firstDayError(firstOn: string | undefined, today: string): string | null {
  if (!firstOn) return null;
  return firstOn < plusDays(today, -26 * 7) || firstOn > plusDays(today, 8 * 7) ? 'the first cycle starts at most half a year back or two months ahead' : null;
}

/** Insert the cycles a cadence lacks (the running one and `ahead` upcoming); returns their ids (published by the caller). */
export async function planAhead(ctx: Ctx, pub: Publisher, cadenceId: string, firstOn?: string): Promise<string[]> {
  const cad = cadenceLike(await cadenceRow(ctx, cadenceId));
  const today = await todayOf(ctx);
  const err = firstDayError(firstOn, today);
  if (err) throw badInput(err);
  const made = planCycles(cad, await cyclesOfCadences(ctx.db, [cadenceId]), nowIso(), today, randomUUID, firstOn);
  for (const c of made) await ctx.db.insert(cycle).values({ id: c.id, tenantId: ctx.tenantId, cadenceId, number: c.number, startOn: c.startOn, endOn: c.endOn, closeAt: c.closeAt });
  pub.cycle(...made.map((c) => c.id));
  return made.map((c) => c.id);
}

/**
 * A development project gets its rhythm (ADR 0015 §2): a new cadence of two-week cycles from Monday, two ahead — unless it
 * has one already (development turned off and on again keeps its cycles). Plans ahead either way.
 */
export async function ensureRhythm(ctx: Ctx, pub: Publisher, p: Pick<ProjectRow, 'id' | 'cadenceId'>, firstOn?: string): Promise<string> {
  let cadenceId = p.cadenceId;
  if (!cadenceId) {
    cadenceId = randomUUID();
    await ctx.db.insert(cadence).values({ id: cadenceId, tenantId: ctx.tenantId, ...DEFAULT_CADENCE });
    await ctx.db.update(project).set({ cadenceId }).where(eq(project.id, p.id));
    pub.cadence(cadenceId);
  }
  await planAhead(ctx, pub, cadenceId, p.cadenceId ? undefined : firstOn);
  return cadenceId;
}

/** The cycle work in a development project joins when it starts (C5) or with `~now`: the running one, in a cooldown — the next. */
export async function cycleToStart(ctx: Ctx, p: Pick<ProjectRow, 'development' | 'cadenceId'> | null): Promise<CycleLike | undefined> {
  if (!p?.development || !p.cadenceId) return undefined;
  return startedCycle(await cyclesOfCadences(ctx.db, [p.cadenceId]), await todayOf(ctx));
}

/* ---------------------------------------------------------------- the job */

/**
 * One tick of the job `cycles` in a space: every rhythm a development project works in gets its cycles ahead; every cycle
 * whose close instant passed closes — open work rolls into the next cycle (cycle_at = its start, rollover_count + 1 per
 * hop, activity via cycle), done and cancelled stay, `rolled_out` and `closed_stats` are frozen (D18). Idempotent.
 */
async function syncSpace(ctx: Ctx) {
  const now = nowIso();
  const pub = new Publisher(ctx);
  const cads = await ctx.db
    .selectDistinct({ c: cadence })
    .from(cadence)
    .innerJoin(project, eq(project.cadenceId, cadence.id))
    .where(and(eq(project.development, true), isNull(project.deletedAt)));
  if (!cads.length) return { created: 0, closed: 0, moved: 0 };
  const cadenceIds = cads.map((r) => r.c.id);
  const cycles = await cyclesOfCadences(ctx.db, cadenceIds);
  // every live task of the projects in these rhythms: the points rollup needs whole trees
  const taskRows = await rows<DevTask & { key: string }>(
    ctx.db,
    sql`select t.id, t.key, t.parent_id as "parentId", t.project_id as "projectId", t.type, t.estimate, t.cycle_id as "cycleId", t.cycle_at::text as "cycleAt",
               s.category, t.assignee_id as "assigneeId", t.completed_at as "completedAt", t.rollover_count as "rolloverCount"
        from mod_tasks.task t join mod_tasks.status s on s.id = t.status_id join mod_tasks.project p on p.id = t.project_id
        where t.deleted_at is null and p.cadence_id in (${sql.join(
          cadenceIds.map((x) => sql`${x}::uuid`),
          sql`, `,
        )})`,
  );
  const r = syncCycles({ cadences: cads.map((x) => cadenceLike(x.c)), cycles, tasks: taskRows, now, today: utcDay(now), newId: randomUUID });
  for (const c of r.created) await ctx.db.insert(cycle).values({ id: c.id, tenantId: ctx.tenantId, cadenceId: c.cadenceId, number: c.number, startOn: c.startOn, endOn: c.endOn, closeAt: c.closeAt });
  for (const c of r.closed) await ctx.db.update(cycle).set({ closedAt: now, rolledOut: c.rolledOut, closedStats: c.stats }).where(eq(cycle.id, c.cycle.id));
  const hops = new Map<string, typeof r.moves>();
  for (const m of r.moves) hops.set(m.id, [...(hops.get(m.id) ?? []), m]);
  for (const [id, list] of hops) {
    const to = list.at(-1)!.to;
    await ctx.db
      .update(task)
      .set({ cycleId: to.id, cycleAt: to.startOn, rolloverCount: sql`${task.rolloverCount} + ${list.length}`, updatedAt: now })
      .where(eq(task.id, id));
    for (const m of list) await logActivity(ctx, id, 'cycle', { reason: 'rollover', from: m.from.id, fromName: cycleLabel(m.from), to: m.to.id, toName: cycleLabel(m.to) }, 'cycle');
  }
  pub.cycle(...r.closed.map((c) => c.cycle.id), ...r.created.map((c) => c.id)).task(...(await treeOrder(ctx.db, [...hops.keys()])));
  await pub.flush();
  return { created: r.created.length, closed: r.closed.length, moved: hops.size };
}

/* ---------------------------------------------------------------- commands */

export const cycleCommands = {
  'tasks.cadence.update': defineCommand({
    input: inputs.cadenceUpdate,
    description: 'Change the rhythm of cycles of a development project (every project sharing it follows): length 1–4 weeks, start weekday, cooldown 0–1 week, cycles planned ahead 1–4. The running cycle keeps its dates; upcoming ones move',
    action: 'cadence.manage',
    effect: 'write',
    target: (i) => i.projectId ?? i.cadenceId,
    handler: async (ctx, i) => {
      let cadenceId = i.cadenceId;
      const pub = new Publisher(ctx);
      if (i.projectId) {
        const p = await projectRow(ctx, i.projectId);
        if (!p.development) throw badInput('cycles live only in a development project');
        // a development project made before rhythms existed gets its rhythm now
        cadenceId = p.cadenceId ?? (await ensureRhythm(ctx, pub.project(p.id), p));
      }
      const cur = await cadenceRow(ctx, cadenceId!);
      const next = clampCadence({ weeks: i.weeks ?? cur.weeks, startDay: i.startDay ?? cur.startDay, cooldownWeeks: i.cooldownWeeks ?? cur.cooldownWeeks, ahead: i.ahead ?? cur.ahead });
      pub.cadence(cur.id);
      await ctx.db.update(cadence).set(next).where(eq(cadence.id, cur.id));
      const moved = redateFuture({ id: cur.id, ...next }, await cyclesOfCadences(ctx.db, [cur.id]), await todayOf(ctx));
      for (const c of moved) await ctx.db.update(cycle).set({ startOn: c.startOn, endOn: c.endOn, closeAt: c.closeAt }).where(eq(cycle.id, c.id));
      pub.cycle(...moved.map((c) => c.id));
      await planAhead(ctx, pub, cur.id);
      await pub.flush();
      return { id: cur.id, ...next };
    },
  }),

  'tasks.project.shareCadence': defineCommand({
    input: inputs.projectShareCadence,
    description: 'Make a development project share the cycles of another one (the same Cycle N), or give it a rhythm of its own again; its open work keeps its place in time',
    action: 'cadence.manage',
    effect: 'write',
    target: (i) => i.projectId,
    handler: async (ctx, i) => {
      const p = await projectRow(ctx, i.projectId);
      if (!p.development || !p.cadenceId) throw badInput('cycles live only in a development project');
      const pub = new Publisher(ctx).project(p.id);
      let target: string;
      if (i.withProjectId) {
        if (i.withProjectId === p.id) throw badInput('a project shares its rhythm with another project');
        const w = await projectRow(ctx, i.withProjectId);
        if (!(await ctx.getEntity(w.id))) throw notFound('project');
        if (!w.development || !w.cadenceId) throw badInput('that project has no cycles — turn development on there first');
        target = w.cadenceId;
      } else {
        const [{ n }] = (await rows<{ n: number }>(ctx.db, sql`select count(*)::int as n from mod_tasks.project where cadence_id = ${p.cadenceId} and deleted_at is null`)) as [{ n: number }];
        if (n <= 1) return { id: p.id, cadenceId: p.cadenceId };
        // a rhythm of its own: the same settings, numbering from 1
        const base = await cadenceRow(ctx, p.cadenceId);
        target = randomUUID();
        await ctx.db.insert(cadence).values({ id: target, tenantId: ctx.tenantId, weeks: base.weeks, startDay: base.startDay, cooldownWeeks: base.cooldownWeeks, ahead: base.ahead });
        pub.cadence(target);
      }
      if (target === p.cadenceId) return { id: p.id, cadenceId: target };
      const from = p.cadenceId;
      await ctx.db.update(project).set({ cadenceId: target }).where(eq(project.id, p.id));
      // journal order = the undo's in reverse: new rhythm and cycles before the tasks moved into them (undone after them)
      await planAhead(ctx, pub, target);
      // open work keeps its place in time: the running cycle → the running one, the n-th upcoming → the n-th upcoming
      const today = await todayOf(ctx);
      const all = await cyclesOfCadences(ctx.db, [from, target]);
      const fromList = cyclesOf(all, from);
      const toList = cyclesOf(all, target);
      const open = await rows<{ id: string; cycleId: string }>(
        ctx.db,
        sql`select t.id, t.cycle_id as "cycleId" from mod_tasks.task t join mod_tasks.status s on s.id = t.status_id
            where t.project_id = ${p.id} and t.deleted_at is null and t.cycle_id is not null and s.category in ('todo', 'doing')`,
      );
      const now = nowIso();
      const moved: string[] = [];
      for (const t of open) {
        const was = fromList.find((c) => c.id === t.cycleId);
        if (!was) continue;
        const to = mapCycle(was, fromList, toList, today);
        await ctx.db
          .update(task)
          .set({ cycleId: to?.id ?? null, cycleAt: to ? today : null, updatedAt: now })
          .where(eq(task.id, t.id));
        await logActivity(ctx, t.id, 'cycle', { reason: 'rhythm', from: was.id, fromName: cycleLabel(was), to: to?.id ?? null, toName: to ? cycleLabel(to) : null });
        moved.push(t.id);
      }
      // closed and done work keeps the old cycles: the old rhythm stays (its audience shrinks)
      pub.task(...(await treeOrder(ctx.db, moved)));
      pub.family(await cadenceFamily(ctx.db, [from, target]));
      await pub.flush();
      return { id: p.id, cadenceId: target };
    },
  }),

  'tasks.cycle.update': defineCommand({
    input: inputs.cycleUpdate,
    description: 'Name a cycle, set its goal, or override how many points a person can take in it (capacity)',
    action: 'cycle.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const c = await cycleRow(ctx, i.id);
      const set: Partial<typeof cycle.$inferInsert> = {};
      if (i.name !== undefined) set.name = i.name || null;
      if (i.goal !== undefined) set.goal = i.goal || null;
      if (i.capacity !== undefined) set.capacity = i.capacity && Object.keys(i.capacity).length ? i.capacity : null;
      if (Object.keys(set).length) await ctx.db.update(cycle).set(set).where(eq(cycle.id, c.id));
      await new Publisher(ctx).cycle(c.id).flush();
      return { id: c.id };
    },
  }),

  // The job `cycles` (hourly; every minute on a dev server): plan ahead, close what is over, roll open work (ADR 0017 §1)
  'tasks.cycle.sync': defineCommand({
    input: inputs.none,
    description: 'Plan cycles ahead and close the cycles that are over, rolling their open work into the next one (job cycles)',
    system: true,
    ai: false,
    handler: async (ctx) => syncSpace(ctx),
  }),

  /* ------------------------------------------------ undo (entities.cadence.undo, entities.cycle.undo) */

  'tasks.cadence.revert': defineCommand({
    input: inputs.cadenceRevert,
    description: 'Undo only: write a rhythm back to an earlier snapshot',
    action: 'cadence.manage',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const c = await cadenceRow(ctx, i.id);
      await ctx.db
        .update(cadence)
        .set(clampCadence({ weeks: i.weeks ?? c.weeks, startDay: i.startDay ?? c.startDay, cooldownWeeks: i.cooldownWeeks ?? c.cooldownWeeks, ahead: i.ahead ?? c.ahead }))
        .where(eq(cadence.id, c.id));
      await new Publisher(ctx).cadence(c.id).flush();
      return { id: c.id };
    },
  }),

  'tasks.cadence.discard': defineCommand({
    input: inputs.byId,
    description: 'Undo only: remove a rhythm that the undone command made',
    action: 'cadence.manage',
    effect: 'destructive',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const [c] = await ctx.db.select().from(cadence).where(eq(cadence.id, i.id));
      if (!c) return { id: i.id };
      const users = await ctx.db.select({ id: project.id }).from(project).where(eq(project.cadenceId, c.id));
      if (users.length > 1) throw conflict('another project works in this rhythm now');
      const planned = await ctx.db
        .select({ id: task.id })
        .from(task)
        .innerJoin(cycle, eq(cycle.id, task.cycleId))
        .where(and(eq(cycle.cadenceId, c.id), isNull(task.deletedAt)))
        .limit(1);
      if (planned.length) throw conflict('work is planned in its cycles now');
      const before = (await cadenceSnapshots(ctx.db, [c.id])).get(c.id)!;
      await ctx.db.delete(cadence).where(eq(cadence.id, c.id));
      await new Publisher(ctx).gone({ ...before, deleted: true }).flush();
      return { id: c.id };
    },
  }),

  'tasks.cycle.revert': defineCommand({
    input: inputs.cycleRevert,
    description: 'Undo only: write a cycle back to an earlier snapshot',
    action: 'cycle.update',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const c = await cycleRow(ctx, i.id);
      await ctx.db
        .update(cycle)
        .set({
          number: pick(i.number, c.number),
          name: pick(i.name, c.name),
          goal: pick(i.goal, c.goal),
          startOn: pick(i.startOn, c.startOn),
          endOn: pick(i.endOn, c.endOn),
          closeAt: pick(i.closeAt, c.closeAt),
          closedAt: pick(i.closedAt, c.closedAt),
          rolledOut: pick(i.rolledOut, c.rolledOut as never),
          capacity: pick(i.capacity, c.capacity as never),
          closedStats: pick(i.closedStats, c.closedStats as never),
        })
        .where(eq(cycle.id, c.id));
      await new Publisher(ctx).cycle(c.id).flush();
      return { id: c.id };
    },
  }),

  'tasks.cycle.discard': defineCommand({
    input: inputs.byId,
    description: 'Undo only: remove a cycle that the undone command made',
    action: 'cycle.update',
    effect: 'destructive',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const [c] = await ctx.db.select().from(cycle).where(eq(cycle.id, i.id));
      if (!c) return { id: i.id };
      const planned = await ctx.db
        .select({ id: task.id })
        .from(task)
        .where(and(eq(task.cycleId, c.id), isNull(task.deletedAt)))
        .limit(1);
      if (planned.length) throw conflict(`work is planned in ${cycleLabel(c)} now`);
      const before = (await cycleSnapshots(ctx.db, [c.id])).get(c.id)!;
      await ctx.db.delete(cycle).where(eq(cycle.id, c.id));
      await new Publisher(ctx).gone({ ...before, deleted: true }).flush();
      return { id: c.id };
    },
  }),
};

/** Cycles closed or not — used by the task rules: is this cycle one open work may sit in? */
export async function openCycleError(ctx: Ctx, cycleId: string): Promise<string | null> {
  const [c] = await ctx.db.select({ closedAt: cycle.closedAt }).from(cycle).where(and(eq(cycle.id, cycleId), isNotNull(cycle.closedAt)));
  return c ? 'that cycle is closed — open work goes into a running or an upcoming cycle' : null;
}
