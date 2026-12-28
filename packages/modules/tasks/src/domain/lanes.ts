/**
 * Swimlanes of a board (L5d-2; prototype tasks/lanes.ts without `team`: tasks know no
 * org units): up to three nested fields — assignee, project, epic, type, priority. A lane is a projection of a task
 * field: a card dropped into a cell writes the column (status) AND every field of the lane path, in one step (plan D16).
 * A field that cannot take the lane's value for this task is **locked**: the drop applies the other fields and leaves it,
 * and the board says why. Pure — no store, no React.
 */
import { compareRank } from './rank.ts';
import { epicOf, isEpic, typeOf } from './cycles.ts';
import { PRIORITIES, TASK_TYPES, type LANE_FIELDS, type Priority, type StatusCategory, type TaskType } from '../shared.ts';

export type LaneField = (typeof LANE_FIELDS)[number];

/** The fields of a task the lanes read (a `TaskData` snapshot fits). */
export interface LaneTask {
  id: string;
  key: string;
  rank: string;
  parentId: string | null;
  projectId: string | null;
  assigneeId: string | null;
  priority: Priority | null;
  type: TaskType | null;
  estimate: number | null;
  cycleId: string | null;
  cycleAt: string | null;
  category: StatusCategory;
  completedAt: string | null;
}

export interface LaneCtx<T extends LaneTask = LaneTask> {
  byId: ReadonlyMap<string, T>;
  isDev: (projectId: string | null | undefined) => boolean;
  /** people in the order their lanes go (the viewer first is the caller's choice); others follow by id */
  people?: ReadonlyArray<string>;
  /** projects in navigation order */
  projects?: ReadonlyArray<string>;
}

/** '' = the lane of tasks without a value (Unassigned, No epic, No priority …). */
export type LaneValue = string;

interface LaneDef {
  field: LaneField;
  /** development projects only */
  dev?: boolean;
  get: (ctx: LaneCtx, t: LaneTask) => LaneValue;
  /** lanes of one level in board order */
  compare: (ctx: LaneCtx, a: LaneValue, b: LaneValue) => number;
  /** why this task cannot take `v` by a drop; null = it can (or already has it) */
  lock: (ctx: LaneCtx, t: LaneTask, v: LaneValue) => string | null;
  /** the input of `tasks.task.update` that writes `v` */
  patch: (v: LaneValue) => Record<string, unknown>;
}

/** Position in a list; the empty value last, unknown values before it. */
const at = (xs: ReadonlyArray<string> | undefined, v: string) => (v === '' ? 1e6 : xs && xs.includes(v) ? xs.indexOf(v) : 1e5);
const byList = (xs: (ctx: LaneCtx) => ReadonlyArray<string> | undefined) => (ctx: LaneCtx, a: string, b: string) => at(xs(ctx), a) - at(xs(ctx), b) || a.localeCompare(b);

export const LANES: Record<LaneField, LaneDef> = {
  assignee: {
    field: 'assignee',
    get: (_, t) => t.assigneeId ?? '',
    compare: byList((c) => c.people),
    lock: () => null,
    patch: (v) => ({ assigneeId: v || null }),
  },
  project: {
    field: 'project',
    get: (_, t) => t.projectId ?? '',
    compare: byList((c) => c.projects),
    lock: (_, t, v) => (v === (t.projectId ?? '') ? null : t.parentId ? 'a subtask moves together with its parent' : null),
    patch: (v) => ({ projectId: v || null }),
  },
  epic: {
    field: 'epic',
    dev: true,
    get: (ctx, t) => epicOf(ctx.byId, t)?.id ?? '',
    compare: (ctx, a, b) => {
      if (a === b) return 0;
      if (!a || !b) return a ? -1 : 1;
      const ea = ctx.byId.get(a);
      const eb = ctx.byId.get(b);
      return compareRank(ea?.rank ?? '', eb?.rank ?? '') || (ea?.key ?? a).localeCompare(eb?.key ?? b, undefined, { numeric: true });
    },
    lock: (ctx, t, v) => {
      if (v === (epicOf(ctx.byId, t)?.id ?? '')) return null;
      if (isEpic(t)) return 'an epic is not put inside another epic';
      const e = v ? ctx.byId.get(v) : undefined;
      if (v && (!e || !isEpic(e))) return 'not an epic';
      if (e && e.projectId !== t.projectId) return 'the epic is in another project';
      const parent = t.parentId ? ctx.byId.get(t.parentId) : undefined;
      if (t.parentId && !isEpic(parent)) return 'a subtask stays with its parent';
      return null;
    },
    patch: (v) => ({ parentId: v || null }),
  },
  type: {
    field: 'type',
    dev: true,
    get: (ctx, t) => (ctx.isDev(t.projectId) ? typeOf(t) : ''),
    compare: (_, a, b) => at(TASK_TYPES, a) - at(TASK_TYPES, b),
    lock: (ctx, t, v) => {
      if (v === LANES.type.get(ctx, t)) return null;
      if (!ctx.isDev(t.projectId)) return 'type is only for development projects';
      if (!v) return 'a task of a development project always has a type';
      if (isEpic(t)) return 'an epic stays an epic — change its type on its page';
      if (v === 'epic') return 'an epic is made on its page — it lives at the top of the tree';
      return null;
    },
    patch: (v) => ({ type: v }),
  },
  priority: {
    field: 'priority',
    get: (_, t) => t.priority ?? '',
    compare: (_, a, b) => at(PRIORITIES, a) - at(PRIORITIES, b),
    lock: () => null,
    patch: (v) => ({ priority: v || null }),
  },
};

/** Lane fields that make sense for a board: epic / type — development only; project — over several projects; assignee — not alone. */
export function laneOptions(o: { dev: boolean; multiProject: boolean; solo: boolean }): LaneField[] {
  return (['assignee', 'epic', 'type', 'priority', 'project'] as const).filter((f) => (!LANES[f].dev || o.dev) && (f !== 'project' || o.multiProject) && (f !== 'assignee' || !o.solo));
}

export type LanePath = ReadonlyArray<{ field: LaneField; value: LaneValue }>;

export interface LaneNode<T extends LaneTask = LaneTask> {
  path: LanePath;
  field: LaneField;
  value: LaneValue;
  tasks: T[];
  children: LaneNode<T>[];
}

/** A lane's stable key (kept in `closedLanes`): `assignee=<id>/epic=<id>`; the board without lanes is `root`. */
export const laneKey = (p: LanePath) => p.map((x) => `${x.field}=${x.value}`).join('/') || 'root';

/**
 * The lane tree of `tasks` over `fields` (≤ 3). `seeds` — values of the FIRST level that get a lane even when empty (the
 * epics of a development project: a lane to drop into).
 */
export function buildLanes<T extends LaneTask>(ctx: LaneCtx, tasks: ReadonlyArray<T>, fields: ReadonlyArray<LaneField>, seeds: ReadonlyArray<LaneValue> = [], path: LanePath = []): LaneNode<T>[] {
  const [f, ...rest] = fields.slice(0, 3 - path.length);
  if (!f) return [];
  const def = LANES[f];
  const groups = new Map<string, T[]>(seeds.map((s) => [s, []]));
  for (const t of tasks) {
    const v = def.get(ctx, t);
    let g = groups.get(v);
    if (!g) groups.set(v, (g = []));
    g.push(t);
  }
  return [...groups.keys()]
    .toSorted((a, b) => def.compare(ctx, a, b))
    .map((v) => {
      const p = [...path, { field: f, value: v }];
      const ts = groups.get(v)!;
      return { path: p, field: f, value: v, tasks: ts, children: buildLanes(ctx, ts, rest, [], p) };
    });
}

/** Every lane key of a tree at a depth (0 = the first level) — “collapse to level N”. */
export function laneKeysAt(nodes: ReadonlyArray<LaneNode>, depth: number, out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.path.length - 1 === depth) out.push(laneKey(n.path));
    else if (n.path.length - 1 < depth) laneKeysAt(n.children, depth, out);
  }
  return out;
}

export interface LaneDrop {
  /** the fields of the lane path this task takes (only what changes) */
  patch: Record<string, unknown>;
  /** fields of the path it cannot take — the drop leaves them (D16) */
  locked: Array<{ field: LaneField; value: LaneValue; reason: string }>;
}

/** What a drop into a cell on `path` writes besides the column: every lane field that changes, minus the locked ones. */
export function lanePatch(ctx: LaneCtx, t: LaneTask, path: LanePath): LaneDrop {
  const out: LaneDrop = { patch: {}, locked: [] };
  for (const { field, value } of path) {
    const def = LANES[field];
    if (def.get(ctx, t) === value) continue;
    const reason = def.lock(ctx, t, value);
    if (reason) out.locked.push({ field, value, reason });
    else Object.assign(out.patch, def.patch(value));
  }
  return out;
}
