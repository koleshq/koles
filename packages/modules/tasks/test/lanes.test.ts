/**
 * Swimlanes and the Cycle board without a database (L5d-2): nested lanes, their order and seeds, the patch of a drop into a
 * lane path (every field in one step; a locked field is left and named — D16), the drop patch of the board with lane fields,
 * WIP (never a block), and the numbers of a cycle's page — frozen for a closed cycle (D18), live otherwise.
 */
import { describe, expect, it } from 'vitest';
import { boardColumns, dropPatch, wipBreach, wipOf } from '../src/domain/board.ts';
import { createInput } from '../src/domain/defaults.ts';
import { closedStatsOf, cycleStats, pointsIndex, type CycleLike } from '../src/domain/cycles.ts';
import { buildLanes, laneKey, laneKeysAt, laneOptions, lanePatch, LANES, type LaneCtx, type LaneTask } from '../src/domain/lanes.ts';
import type { StatusDef } from '../src/shared.ts';

const DEV = 'p-dev';
const OTHER = 'p-other';
const PLAIN = 'p-plain';
let n = 0;
const task = (o: Partial<LaneTask> & { id: string }): LaneTask => ({
  key: `K-${++n}`,
  rank: `a${n}`,
  parentId: null,
  projectId: DEV,
  assigneeId: null,
  priority: null,
  type: null,
  estimate: null,
  cycleId: null,
  cycleAt: null,
  category: 'todo',
  completedAt: null,
  ...o,
});

const epicA = task({ id: 'epicA', type: 'epic', rank: 'a1' });
const epicB = task({ id: 'epicB', type: 'epic', rank: 'a0' });
const epicX = task({ id: 'epicX', type: 'epic', projectId: OTHER });
const story = task({ id: 'story', type: 'story', parentId: 'epicA', assigneeId: 'maria', priority: 'high', estimate: 5 });
const sub = task({ id: 'sub', parentId: 'story', assigneeId: 'alex', estimate: 3 });
const loose = task({ id: 'loose', assigneeId: 'alex', type: 'bug' });
const plain = task({ id: 'plain', projectId: PLAIN, assigneeId: 'maria' });
const all = [epicA, epicB, epicX, story, sub, loose, plain];
const ctx: LaneCtx = { byId: new Map(all.map((t) => [t.id, t])), isDev: (p) => p === DEV || p === OTHER, people: ['alex', 'maria'], projects: [PLAIN, DEV, OTHER] };

describe('lanes', () => {
  it('options: epic and type only in development, project over several projects, assignee not alone', () => {
    expect(laneOptions({ dev: true, multiProject: false, solo: false })).toEqual(['assignee', 'epic', 'type', 'priority']);
    expect(laneOptions({ dev: false, multiProject: true, solo: true })).toEqual(['priority', 'project']);
  });

  it('nests up to three levels in board order; the empty value last; keys are stable', () => {
    const cards = [story, sub, loose, plain];
    const tree = buildLanes(ctx, cards, ['assignee', 'epic', 'priority', 'type']);
    expect(tree.map((l) => l.value)).toEqual(['alex', 'maria']);
    const alex = tree[0]!;
    expect(alex.children.map((l) => l.value)).toEqual(['epicA', '']); // sub is under epicA; loose has no epic
    expect(alex.children[0]!.children.map((l) => l.field)).toEqual(['priority']);
    expect(alex.children[0]!.children[0]!.children).toEqual([]); // a fourth level is never built
    expect(laneKey(alex.children[1]!.path)).toBe('assignee=alex/epic=');
    expect(laneKeysAt(tree, 1)).toEqual(['assignee=alex/epic=epicA', 'assignee=alex/epic=', 'assignee=maria/epic=epicA', 'assignee=maria/epic=']);
  });

  it('seeds give empty lanes of the first level (an epic without cards); epics follow their rank', () => {
    const tree = buildLanes(ctx, [loose], ['epic'], ['epicA', 'epicB']);
    expect(tree.map((l) => [l.value, l.tasks.length])).toEqual([
      ['epicB', 0],
      ['epicA', 0],
      ['', 1],
    ]);
  });

  it('a drop writes every lane field that changes, in one patch', () => {
    const d = lanePatch(ctx, loose, [
      { field: 'assignee', value: 'maria' },
      { field: 'epic', value: 'epicA' },
      { field: 'priority', value: 'urgent' },
      { field: 'type', value: 'story' },
    ]);
    expect(d).toEqual({ patch: { assigneeId: 'maria', parentId: 'epicA', priority: 'urgent', type: 'story' }, locked: [] });
    expect(lanePatch(ctx, loose, [{ field: 'assignee', value: '' }]).patch).toEqual({ assigneeId: null });
    expect(lanePatch(ctx, story, [{ field: 'assignee', value: 'maria' }])).toEqual({ patch: {}, locked: [] }); // nothing changes
  });

  it('locked fields are left and named (D16): another project’s epic, a subtask, the type of an epic, type outside development', () => {
    const x = lanePatch(ctx, loose, [
      { field: 'assignee', value: 'maria' },
      { field: 'epic', value: 'epicX' },
    ]);
    expect(x.patch).toEqual({ assigneeId: 'maria' });
    expect(x.locked).toEqual([{ field: 'epic', value: 'epicX', reason: 'the epic is in another project' }]);
    expect(lanePatch(ctx, sub, [{ field: 'epic', value: 'epicB' }]).locked[0]?.reason).toBe('a subtask stays with its parent');
    expect(lanePatch(ctx, epicA, [{ field: 'type', value: 'story' }]).locked[0]?.reason).toMatch(/an epic stays an epic/);
    expect(lanePatch(ctx, loose, [{ field: 'type', value: 'epic' }]).locked[0]?.reason).toMatch(/made on its page/);
    expect(lanePatch(ctx, plain, [{ field: 'type', value: 'bug' }]).locked[0]?.reason).toMatch(/only for development/);
    expect(lanePatch(ctx, sub, [{ field: 'project', value: PLAIN }]).locked[0]?.reason).toMatch(/moves together with its parent/);
    // the story under epicA moves to epicB (its parent is an epic), and out of every epic
    expect(lanePatch(ctx, story, [{ field: 'epic', value: 'epicB' }]).patch).toEqual({ parentId: 'epicB' });
    expect(lanePatch(ctx, story, [{ field: 'epic', value: '' }]).patch).toEqual({ parentId: null });
    expect(LANES.type.get(ctx, plain)).toBe('');
  });
});

describe('the board drop with lane fields, WIP', () => {
  const wf: StatusDef[] = [
    { id: 'todo', name: 'Todo', category: 'todo', wipLimit: null },
    { id: 'doing', name: 'In progress', category: 'doing', wipLimit: 2 },
    { id: 'done', name: 'Done', category: 'done', wipLimit: null },
  ];
  const [todo, doing] = boardColumns(wf);
  const t = { id: 't', statusId: 'todo', category: 'todo' as const, rank: 'a0', key: 'D-1', completedAt: null };

  it('status + lane fields + rank in ONE patch; lane fields alone move a card within its column', () => {
    expect(dropPatch(t, doing!, [{ id: 'x', rank: 'a5' }], null, false, { assigneeId: 'maria' })).toMatchObject({ statusId: 'doing', assigneeId: 'maria', rank: expect.any(String) });
    // same column, another lane: the lane field and a rank at the end of the cell
    const p = dropPatch(t, todo!, [{ id: 'y', rank: 'a3' }], null, false, { priority: 'high' });
    expect(p).toMatchObject({ priority: 'high' });
    expect(p).not.toHaveProperty('statusId');
    // same place, no lane change: nothing
    expect(dropPatch(t, todo!, [{ id: 't', rank: 'a0' }], 't')).toBeNull();
  });

  it('WIP: over the limit is a warning, never a block', () => {
    expect(wipOf(3, 2)).toEqual({ limit: 2, over: true });
    expect(wipOf(2, 2)).toEqual({ limit: 2, over: false });
    expect(wipOf(9, null)).toBeNull();
    expect(wipBreach(2, 2, false)).toBe(3);
    expect(wipBreach(2, 2, true)).toBeNull();
    expect(wipBreach(1, 2, false)).toBeNull();
  });
});

describe('cycle stats (D18)', () => {
  const c1: CycleLike = { id: 'c1', cadenceId: 'cad', number: 1, startOn: '2026-09-01', endOn: '2026-09-14', closeAt: '2026-09-15T00:00:00.000Z' };
  const c2: CycleLike = { id: 'c2', cadenceId: 'cad', number: 2, startOn: '2026-09-15', endOn: '2026-09-28', closeAt: '2026-09-29T00:00:00.000Z' };
  const done = task({ id: 'd', cycleId: 'c1', cycleAt: '2026-09-01', estimate: 3, category: 'done', completedAt: '2026-09-10T10:00:00Z' });
  const open = task({ id: 'o', cycleId: 'c2', cycleAt: '2026-09-15', estimate: 5, rank: 'b' });
  const added = task({ id: 'a', cycleId: 'c2', cycleAt: '2026-09-20', estimate: 2 });

  it('a closed cycle shows what it froze — changing an estimate afterwards moves nothing', () => {
    const idx = pointsIndex([done, open]);
    const frozen = closedStatsOf(c1, [done, { ...open, cycleId: 'c1' }], idx, [{ id: 'o', points: 5 }], new Set());
    const closed = { ...c1, closedAt: '2026-09-15T00:00:00Z', closedStats: frozen, rolledOut: [{ id: 'o', points: 5 }] };
    const later = [{ ...done, estimate: 13 }, open, added];
    const s = cycleStats(closed, [closed, c2], later, pointsIndex(later));
    expect(s).toMatchObject({ frozen: true, scope: 8, done: 3, rolledOut: 5 });
  });

  it('a running cycle counts live: rolled in from the previous one, added after the start', () => {
    const closed = { ...c1, closedAt: '2026-09-15T00:00:00Z', rolledOut: [{ id: 'o', points: 5 }] };
    const list = [done, open, added];
    const s = cycleStats(c2, [closed, c2], list, pointsIndex(list));
    expect(s).toMatchObject({ frozen: false, scope: 7, done: 0, rolledIn: 5, added: 2 });
  });
});

const parsed = (fields: Record<string, unknown> = {}) => ({ title: 'x', fields }) as Parameters<typeof createInput>[0];
describe('the quick add of a Cycle board', () => {
  it('joins the cycle the board shows — unless the line names a cycle, another project, or it is not development', () => {
    const d = { projectId: DEV, cycleId: 'c2' };
    expect(createInput(parsed(), d, { development: true })).toMatchObject({ cycleId: 'c2' });
    expect(createInput(parsed({ cycle: 'backlog' }), d, { development: true }).cycleId).toBeNull();
    expect(createInput(parsed({ projectId: OTHER }), d, { development: true })).not.toHaveProperty('cycleId');
    expect(createInput(parsed(), d, { development: false })).not.toHaveProperty('cycleId');
  });
});
