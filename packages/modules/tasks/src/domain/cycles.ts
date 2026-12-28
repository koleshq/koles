/**
 * Development in tasks (ADR 0015) — pure functions, no store, no database; the server
 * (commands, the job `cycles`) and the client (DevProps, pickers, quick add, filters) share them. Port of the prototype
 * `tasks/cycles.ts:72-329` onto floating days (`YYYY-MM-DD`, one `plusDays`) and the task snapshot of v1:
 *  - story points and the "lowest estimated level counts" rollup (P1, P2)
 *  - cadences and cycles: dates, current / next, planning ahead, rollover of open work (C1–C5), re-dating (C2)
 *  - the frozen statistics of a closed cycle (D18), velocity and capacity (P3), burnup (C6), time in status (B4)
 *
 * A cycle's days are floating: `startOn` … `endOn` (the last working day, inclusive); a cooldown follows it; the cycle
 * closes at `closeAt` = 00:00 UTC of the day after the cooldown — the day the next cycle starts on. Closing is the job's
 * (C3): open work (categories todo / doing) rolls into the next cycle, hop by hop after a long break.
 */
import type { StatusCategory, TaskType } from '../shared.ts';
import { daysBetween, isIsoDate, plusDays, weekday } from './dates.ts';
import { isOpenCategory } from './workflow.ts';

/* ------------------------------------------------------------------ shapes */

export interface CadenceLike {
  id: string;
  /** length of a cycle, 1–4 weeks */
  weeks: number;
  /** 0 = Sunday … 6 = Saturday */
  startDay: number;
  /** 0–1 week between cycles */
  cooldownWeeks: number;
  /** how many upcoming cycles exist ahead of the running one, 1–4 */
  ahead: number;
}

/** What a closed cycle keeps of itself (D18): points unless said otherwise; `count` — tasks. */
export interface ClosedStats {
  scope: number;
  done: number;
  /** joined after the start (not rolled in) */
  added: number;
  rolledIn: number;
  rolledOut: number;
  count: { scope: number; done: number; added: number; rolledIn: number; rolledOut: number };
  /** per assignee (unassigned work is not listed) */
  people: Record<string, { scope: number; done: number; rolledOut: number }>;
}

export interface RolledOut {
  id: string;
  points: number;
}

export interface CycleLike {
  id: string;
  cadenceId: string;
  number: number;
  startOn: string;
  /** the last day, inclusive */
  endOn: string;
  /** ISO instant */
  closeAt: string;
  name?: string | null;
  goal?: string | null;
  closedAt?: string | null;
  rolledOut?: RolledOut[] | null;
  /** person id → points, overrides the velocity for this cycle */
  capacity?: Record<string, number> | null;
  closedStats?: ClosedStats | null;
}

/** The fields of a task the development logic reads (a `TaskData` snapshot fits). */
export interface DevTask {
  id: string;
  parentId: string | null;
  projectId: string | null;
  type: TaskType | null;
  estimate: number | null;
  cycleId: string | null;
  /** the day it joined its cycle */
  cycleAt: string | null;
  category: StatusCategory;
  assigneeId: string | null;
  completedAt: string | null;
  rolloverCount?: number;
  deleted?: boolean;
}

export const typeOf = (t: Pick<DevTask, 'type'>): TaskType => t.type ?? 'task';
export const isEpic = (t?: Pick<DevTask, 'type'> | null) => t?.type === 'epic';
const isDoneCat = (c: StatusCategory) => c === 'done';

/** The epic a task belongs to (itself excluded). */
export function epicOf<T extends DevTask>(byId: ReadonlyMap<string, T>, t: T): T | undefined {
  let p = t.parentId ? byId.get(t.parentId) : undefined;
  for (let guard = 0; p && guard < 64; guard++) {
    if (isEpic(p)) return p;
    p = p.parentId ? byId.get(p.parentId) : undefined;
  }
  return undefined;
}

/* ------------------------------------------------------------------ points (P2) */

export interface PointsIndex {
  /** what a task adds to any sum: its own estimate, unless something below it is estimated; an epic adds nothing */
  counted: (t: DevTask) => number;
  /** what a task shows: its own estimate, or the sum below it when there is one ("5 → 8"); undefined = not estimated */
  shown: (t: DevTask) => number | undefined;
  /** its own estimate is overridden by the sum of its subtasks */
  overridden: (t: DevTask) => boolean;
}

/**
 * Only the lowest estimated level counts: a task's own estimate goes into sums until one of its descendants is estimated;
 * then it shows the sum below it and its own estimate is the original guess. An epic has no estimate — only the sum.
 */
export function pointsIndex(tasks: Iterable<DevTask>): PointsIndex {
  const list = [...tasks].filter((t) => !t.deleted);
  const byId = new Map(list.map((t) => [t.id, t]));
  const below = new Map<string, number>();
  const up = (t: DevTask, f: (p: DevTask) => void) => {
    let p = t.parentId ? byId.get(t.parentId) : undefined;
    for (let guard = 0; p && guard < 64; guard++) {
      f(p);
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
  };
  for (const t of list) if (t.estimate !== null && !isEpic(t)) up(t, (p) => below.set(p.id, 0));
  const counted = (t: DevTask) => (isEpic(t) || t.deleted || below.has(t.id) ? 0 : (t.estimate ?? 0));
  for (const t of list) {
    const c = counted(t);
    if (c) up(t, (p) => below.set(p.id, (below.get(p.id) ?? 0) + c));
  }
  return {
    counted,
    shown: (t) => (below.has(t.id) ? below.get(t.id) : isEpic(t) ? undefined : (t.estimate ?? undefined)),
    overridden: (t) => below.has(t.id) && t.estimate !== null && !isEpic(t),
  };
}

export const sumPoints = (idx: PointsIndex, list: Iterable<DevTask>) => [...list].reduce((n, t) => n + idx.counted(t), 0);

/* ------------------------------------------------------------------ cadences and cycles */

export const DEFAULT_CADENCE = { weeks: 2, startDay: 1, cooldownWeeks: 0, ahead: 2 } as const;
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, Math.round(v)));
/** Settings as the database takes them (the CHECKs of `mod_tasks.cadence`): 1–4 weeks, a weekday, 0–1 week cooldown, 1–4 ahead. */
export function clampCadence(c: { weeks: number; startDay: number; cooldownWeeks: number; ahead: number }) {
  return { weeks: clamp(c.weeks, 1, 4), startDay: clamp(c.startDay, 0, 6), cooldownWeeks: clamp(c.cooldownWeeks, 0, 1), ahead: clamp(c.ahead, 1, 4) };
}

/** The last day ≤ `day` that is the start weekday. */
export const alignBack = (day: string, startDay: number) => plusDays(day, -((weekday(day) - startDay + 7) % 7));
/** The first day ≥ `day` that is the start weekday. */
export const alignStart = (day: string, startDay: number) => plusDays(day, (startDay - weekday(day) + 7) % 7);

/** 00:00 UTC of a day — the instant a cycle closes (the day after its cooldown). */
export const instantOf = (day: string) => `${day}T00:00:00.000Z`;
/** The day the cycle after this one starts on (after its cooldown). */
export const closeDay = (c: Pick<CycleLike, 'closeAt'>) => c.closeAt.slice(0, 10);

export function makeCycle(cad: CadenceLike, number: number, startOn: string, id: string): CycleLike {
  const endOn = plusDays(startOn, cad.weeks * 7 - 1);
  return { id, cadenceId: cad.id, number, startOn, endOn, closeAt: instantOf(plusDays(endOn, 1 + cad.cooldownWeeks * 7)), name: null, goal: null, closedAt: null, rolledOut: null, capacity: null, closedStats: null };
}

export const cyclesOf = <C extends CycleLike>(cycles: Iterable<C>, cadenceId: string): C[] => [...cycles].filter((c) => c.cadenceId === cadenceId).toSorted((a, b) => a.number - b.number);

export type CycleState = 'past' | 'current' | 'cooldown' | 'upcoming';
/** Where a cycle stands on a day: before its start, running, in its cooldown, or over. */
export function cycleState(c: CycleLike, today: string): CycleState {
  if (today < c.startOn) return 'upcoming';
  if (today <= c.endOn) return 'current';
  return today < closeDay(c) && !c.closedAt ? 'cooldown' : 'past';
}

/** The cycle running on `today`. During a cooldown there is none. */
export const currentCycle = <C extends CycleLike>(list: ReadonlyArray<C>, today: string) => list.find((c) => !c.closedAt && c.startOn <= today && today <= c.endOn);
/** The first cycle that hasn't started yet. */
export const nextCycle = <C extends CycleLike>(list: ReadonlyArray<C>, today: string) => list.find((c) => !c.closedAt && c.startOn > today);
/** A cycle whose work is over but whose cooldown still runs. */
export const cooldownCycle = <C extends CycleLike>(list: ReadonlyArray<C>, today: string) => list.find((c) => cycleState(c, today) === 'cooldown');
/** What "the current cycle" of a board points to: the running one, else the one in its cooldown, else the next. */
export const focusCycle = <C extends CycleLike>(list: ReadonlyArray<C>, today: string) => currentCycle(list, today) ?? cooldownCycle(list, today) ?? nextCycle(list, today);
/** The cycle work goes into when it starts (C5) or with `~now`: the running one; in a cooldown — the next (as Linear). */
export const startedCycle = <C extends CycleLike>(list: ReadonlyArray<C>, today: string) => currentCycle(list, today) ?? nextCycle(list, today);
/** `~next`: the cycle after the running (or cooling-down) one; with none running — the second upcoming. */
export function followingCycle<C extends CycleLike>(list: ReadonlyArray<C>, today: string): C | undefined {
  const running = currentCycle(list, today) ?? cooldownCycle(list, today);
  if (running) return list.find((c) => !c.closedAt && c.number > running.number);
  return list.filter((c) => !c.closedAt && c.startOn > today)[1];
}

/** Resolve `current` / `next` (a filter, a quick-add token) in a cadence. */
export function cycleByToken<C extends CycleLike>(list: ReadonlyArray<C>, token: 'current' | 'next', today: string): C | undefined {
  return token === 'current' ? startedCycle(list, today) : followingCycle(list, today);
}

export const cycleName = (c?: Pick<CycleLike, 'number' | 'name'> | null) => (!c ? 'No cycle' : c.name ? `Cycle ${c.number} · ${c.name}` : `Cycle ${c.number}`);
export const cycleLabel = (c: Pick<CycleLike, 'number'>) => `Cycle ${c.number}`;

/**
 * Cycles to create so a cadence has one running (or the first one, from `firstOn`) and `ahead` upcoming ones: numbers and
 * dates chain from the last cycle's close day. `now` — the instant; `today` — the day "upcoming" is counted from.
 */
export function planCycles(cad: CadenceLike, existing: ReadonlyArray<CycleLike>, now: string, today: string, newId: () => string, firstOn?: string): CycleLike[] {
  const list = cyclesOf(existing, cad.id);
  const created: CycleLike[] = [];
  if (!list.length) {
    const c = makeCycle(cad, 1, alignBack(firstOn ?? today, cad.startDay), newId());
    list.push(c);
    created.push(c);
  }
  for (let guard = 0; guard < 400; guard++) {
    const last = list[list.length - 1]!;
    const upcoming = list.filter((c) => c.startOn > today).length;
    if (last.closeAt > now && upcoming >= cad.ahead) break;
    const c = makeCycle(cad, last.number + 1, closeDay(last), newId());
    list.push(c);
    created.push(c);
  }
  return created;
}

/**
 * The statistics a cycle keeps when it closes (D18): what was in it (its tasks plus those rolling out now), what got done,
 * what joined after the start, what rolled in from the previous cycle and out to the next; per person. Epics never count.
 */
export function closedStatsOf(c: CycleLike, tasks: ReadonlyArray<DevTask>, idx: PointsIndex, rolledOut: ReadonlyArray<RolledOut>, rolledInIds: ReadonlySet<string>): ClosedStats {
  const out = new Set(rolledOut.map((r) => r.id));
  const list = tasks.filter((t) => !t.deleted && !isEpic(t) && (t.cycleId === c.id || out.has(t.id)));
  const s: ClosedStats = { scope: 0, done: 0, added: 0, rolledIn: 0, rolledOut: 0, count: { scope: 0, done: 0, added: 0, rolledIn: 0, rolledOut: 0 }, people: {} };
  for (const t of list) {
    const pts = idx.counted(t);
    const done = t.cycleId === c.id && !out.has(t.id) && isDoneCat(t.category);
    const rolledIn = rolledInIds.has(t.id);
    const added = !rolledIn && !!t.cycleAt && t.cycleAt > c.startOn;
    s.scope += pts;
    s.count.scope++;
    const add = (k: 'done' | 'added' | 'rolledIn' | 'rolledOut') => {
      s[k] += pts;
      s.count[k]++;
    };
    if (done) add('done');
    if (added) add('added');
    if (rolledIn) add('rolledIn');
    if (out.has(t.id)) add('rolledOut');
    if (t.assigneeId) {
      const p = (s.people[t.assigneeId] ??= { scope: 0, done: 0, rolledOut: 0 });
      p.scope += pts;
      if (done) p.done += pts;
      if (out.has(t.id)) p.rolledOut += pts;
    }
  }
  return s;
}

/**
 * The numbers of a cycle's page (L5d-2): a closed cycle shows what it froze when it closed (D18) — a later change of an
 * estimate never moves them; a running / upcoming one counts live, with the same arithmetic as the closing (rolled in = what
 * the previous cycle rolled out into it).
 */
export function cycleStats(c: CycleLike, cycles: ReadonlyArray<CycleLike>, tasks: ReadonlyArray<DevTask>, idx: PointsIndex): ClosedStats & { frozen: boolean } {
  if (c.closedAt && c.closedStats) return { ...c.closedStats, frozen: true };
  const prev = cyclesOf(cycles, c.cadenceId).find((x) => x.number === c.number - 1);
  const rolledIn = new Set((prev?.rolledOut ?? []).map((r) => r.id).filter((id) => tasks.some((t) => t.id === id && t.cycleId === c.id)));
  return { ...closedStatsOf(c, tasks, idx, [], rolledIn), frozen: false };
}

export interface CycleClose {
  cycle: CycleLike;
  /** the cycle the open work went to */
  next: CycleLike;
  rolledOut: RolledOut[];
  stats: ClosedStats;
}
export interface CycleMove {
  id: string;
  from: CycleLike;
  to: CycleLike;
}
export interface SyncResult {
  created: CycleLike[];
  closed: CycleClose[];
  /** one entry per hop: a task that sat out a long break moves (and counts a rollover) once per closed cycle */
  moves: CycleMove[];
}

/**
 * The job `cycles` (C3): every used cadence gets its running cycle and `ahead` upcoming ones, and every cycle whose close
 * instant has passed is closed — its open work (todo / doing, not epics) rolls into the next cycle, hop by hop, done and
 * cancelled work stays; the statistics are frozen (D18). Pure and idempotent: a second run on its own result changes nothing.
 */
export function syncCycles(input: { cadences: ReadonlyArray<CadenceLike>; cycles: ReadonlyArray<CycleLike>; tasks: ReadonlyArray<DevTask>; now: string; today: string; newId: () => string }): SyncResult {
  const { now, today } = input;
  const res: SyncResult = { created: [], closed: [], moves: [] };
  const idx = pointsIndex(input.tasks);
  const at = new Map<string, string>(); // task → the cycle it is in as the closing goes
  for (const t of input.tasks) if (t.cycleId && !t.deleted && !isEpic(t) && isOpenCategory(t.category)) at.set(t.id, t.cycleId);
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  for (const cad of input.cadences) {
    const created = planCycles(cad, input.cycles, now, today, input.newId);
    res.created.push(...created);
    const list = cyclesOf([...input.cycles, ...created], cad.id);
    let prevOut = new Set<string>();
    for (const c of list) {
      if (c.closedAt) {
        prevOut = new Set((c.rolledOut ?? []).map((r) => r.id));
        continue;
      }
      if (c.closeAt > now) break;
      const next = list.find((x) => x.number === c.number + 1)!;
      const rolled: RolledOut[] = [];
      for (const [id, cy] of at) {
        if (cy !== c.id) continue;
        rolled.push({ id, points: idx.counted(byId.get(id)!) });
        res.moves.push({ id, from: c, to: next });
        at.set(id, next.id);
      }
      rolled.sort((a, b) => a.id.localeCompare(b.id));
      // the statistics see the work rolling out of this cycle as its own (after a long break it came in by earlier hops)
      const out = new Set(rolled.map((r) => r.id));
      const view = input.tasks.map((t) => (out.has(t.id) ? { ...t, cycleId: c.id } : t));
      res.closed.push({ cycle: c, next, rolledOut: rolled, stats: closedStatsOf(c, view, idx, rolled, prevOut) });
      prevOut = out;
    }
  }
  return res;
}

/**
 * New dates for the cycles of a cadence after its settings changed (C2): the running cycle keeps its dates and takes the new
 * cooldown; cycles that haven't started move to the new rhythm, chained from it (or from the first start day ≥ today).
 * Returns only the changed cycles.
 */
export function redateFuture(cad: CadenceLike, existing: ReadonlyArray<CycleLike>, today: string): CycleLike[] {
  const out: CycleLike[] = [];
  let prev: CycleLike | undefined;
  for (const c of cyclesOf(existing, cad.id)) {
    if (c.closedAt || c.startOn <= today) {
      if (!c.closedAt && cycleState(c, today) !== 'past') {
        const closeAt = instantOf(plusDays(c.endOn, 1 + cad.cooldownWeeks * 7));
        if (closeAt !== c.closeAt) out.push((prev = { ...c, closeAt }));
        else prev = c;
      } else prev = c;
      continue;
    }
    const fresh = makeCycle(cad, c.number, prev ? closeDay(prev) : alignStart(today, cad.startDay), c.id);
    prev = { ...c, startOn: fresh.startOn, endOn: fresh.endOn, closeAt: fresh.closeAt };
    if (prev.startOn !== c.startOn || prev.endOn !== c.endOn || prev.closeAt !== c.closeAt) out.push(prev);
  }
  return out;
}

/**
 * Where open work of a project goes when the project moves to another cadence (C1, "share cadence"): the running cycle →
 * the running (or next) one there, the n-th upcoming → the n-th upcoming (or the last there), past or closed → nowhere.
 */
export function mapCycle(from: CycleLike, fromList: ReadonlyArray<CycleLike>, toList: ReadonlyArray<CycleLike>, today: string): CycleLike | undefined {
  const st = cycleState(from, today);
  if (from.closedAt || st === 'past') return undefined;
  if (st !== 'upcoming') return startedCycle(toList, today) ?? toList.at(-1);
  const upFrom = fromList.filter((c) => !c.closedAt && c.startOn > today);
  const upTo = toList.filter((c) => !c.closedAt && c.startOn > today);
  return upTo[Math.min(Math.max(0, upFrom.findIndex((c) => c.id === from.id)), upTo.length - 1)];
}

/* ------------------------------------------------------------------ velocity, capacity, burnup, time in status */

/**
 * Velocity (P3): average done points over the last 3 closed cycles of the cadence in which the person had work — from the
 * frozen statistics (D18). Undefined = no history (a newcomer gets no load bar).
 */
export function velocity(cycles: ReadonlyArray<CycleLike>, cadenceId: string, personId: string): number | undefined {
  const closed = cyclesOf(cycles, cadenceId).filter((c) => c.closedAt && c.closedStats);
  const per: number[] = [];
  for (const c of closed.toReversed()) {
    const p = c.closedStats!.people[personId];
    if (!p || !p.scope) continue;
    per.push(p.done);
    if (per.length === 3) break;
  }
  return per.length ? Math.round(per.reduce((a, b) => a + b, 0) / per.length) : undefined;
}

/** A person's capacity in a cycle: the override set on the cycle, else their velocity. */
export const capacityOf = (cycle: CycleLike, cycles: ReadonlyArray<CycleLike>, personId: string) => cycle.capacity?.[personId] ?? velocity(cycles, cycle.cadenceId, personId);

export interface BurnPoint {
  day: string;
  scope: number;
  done: number;
}

/**
 * Burnup (C6): scope and done points per day, from the cycle's start to today (or its last day). Scope steps up on the day a
 * task joined (`cycleAt`; rolled-in work — from the start), done — on the day it was completed (`dayOf(completedAt)`, the
 * person's day). Epics never count; `projectId` narrows a shared cadence to one project.
 */
export function burnup(cycle: CycleLike, tasks: ReadonlyArray<DevTask>, today: string, opts: { idx?: PointsIndex; projectId?: string; dayOf?: (iso: string) => string } = {}): BurnPoint[] {
  const idx = opts.idx ?? pointsIndex(tasks);
  const dayOf = opts.dayOf ?? ((iso: string) => iso.slice(0, 10));
  const rolled = new Set((cycle.rolledOut ?? []).map((r) => r.id));
  const list = tasks.filter((t) => !t.deleted && !isEpic(t) && (t.cycleId === cycle.id || rolled.has(t.id)) && (!opts.projectId || t.projectId === opts.projectId));
  const last = today < cycle.endOn ? today : cycle.endOn;
  const out: BurnPoint[] = [];
  if (!isIsoDate(cycle.startOn) || !isIsoDate(last)) return out; // a cycle whose days are withheld (K6) draws no line
  for (let d = cycle.startOn; d <= last; d = plusDays(d, 1)) {
    let scope = 0;
    let done = 0;
    for (const t of list) {
      const pts = idx.counted(t);
      if (!pts) continue;
      const joined = rolled.has(t.id) || !t.cycleAt || t.cycleAt < cycle.startOn ? cycle.startOn : t.cycleAt;
      if (joined > d) continue;
      scope += pts;
      if (t.cycleId === cycle.id && isDoneCat(t.category) && t.completedAt && dayOf(t.completedAt) <= d) done += pts;
    }
    out.push({ day: d, scope, done });
  }
  return out;
}

/** The activity of a task as the query `tasks.task.activity` returns it (the fields this reads). */
export interface ActivityLike {
  at: string;
  kind: string;
}

/** Days in the current status (B4): from the last status change in the activity, else the creation — no stored field. */
export function daysInStatus(createdAt: string, activity: ReadonlyArray<ActivityLike>, today: string, dayOf: (iso: string) => string = (iso) => iso.slice(0, 10)): number {
  let since = createdAt;
  for (const a of activity) if (a.kind === 'status' && a.at > since) since = a.at;
  return Math.max(0, daysBetween(dayOf(since), today));
}

/** From this many days a card's time in its column turns amber (B4). */
export const STALE_DAYS = 5;
