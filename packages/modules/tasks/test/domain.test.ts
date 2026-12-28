/**
 * The tasks domain without a database (plan §2, L5a-1): workflow, keys, tree, dependencies, dates, rank, visibility.
 * Ported from the prototype's checks where they exist (scripts/test-tasks-logic.ts covers quick add / recurrence / Gantt —
 * later lanes); the rest pins the rules of ADR 0013 / 0015 and the grill.
 */
import { describe, expect, it } from 'vitest';
import { completedAtFor, completionTarget, defaultStatus, firstOf, mapStatus, presetStatuses, workflowError } from '../src/domain/workflow.ts';
import { aliasFor, formatKey, isProjectKey, LOOSE_KEY, parseKey, suggestProjectKey } from '../src/domain/keys.ts';
import { ancestorsOf, childrenMap, descendantsOf, MAX_DEPTH, placementError, rootOf, typeChangeError, workDepth, type TreeNode } from '../src/domain/tree.ts';
import { blockersOf, dependencyError, type Edge } from '../src/domain/deps.ts';
import { daysBetween, isIsoDate, plusDays, weekday, whenError } from '../src/domain/dates.ts';
import { compareRank, isRank, rankAfter, rankBefore, rankBetween } from '../src/domain/rank.ts';
import { canSee, projectAudience, taskAudience, type VisibleProject, type VisibleTask } from '../src/domain/visibility.ts';

describe('workflow', () => {
  const wf = presetStatuses('team').map((s, i) => ({ ...s, id: `s${i}` }));
  it('presets: simple is a checkbox, team has Backlog…In review, development has WIP limits', () => {
    expect(presetStatuses('simple').map((s) => s.name)).toEqual(['To do', 'Done', 'Cancelled']);
    expect(presetStatuses('team').map((s) => [s.name, s.category])).toEqual([
      ['Backlog', 'todo'],
      ['To do', 'todo'],
      ['In progress', 'doing'],
      ['In review', 'doing'],
      ['Done', 'done'],
      ['Cancelled', 'cancelled'],
    ]);
    expect(presetStatuses('development').find((s) => s.name === 'In progress')?.wipLimit).toBe(5);
  });
  it('the invariant: ≥ 1 todo and ≥ 1 done, unique names', () => {
    expect(workflowError(presetStatuses('team'))).toBeNull();
    expect(workflowError([{ name: 'Done', category: 'done' }])).toMatch(/To do/);
    expect(workflowError([{ name: 'Todo', category: 'todo' }])).toMatch(/Done/);
    expect(
      workflowError([
        { name: 'A', category: 'todo' },
        { name: 'a ', category: 'done' },
      ]),
    ).toMatch(/unique/);
  });
  it('default is the first To do; the checkbox goes to the first Done / first To do', () => {
    expect(defaultStatus(wf).name).toBe('Backlog');
    expect(completionTarget(wf, true)?.name).toBe('Done');
    expect(completionTarget(wf, false)?.name).toBe('Backlog');
    expect(firstOf(wf, 'doing')?.name).toBe('In progress');
  });
  it('mapStatus keeps the category: In review → the target’s first doing; unknown → todo', () => {
    const simple = presetStatuses('simple').map((s, i) => ({ ...s, id: `x${i}` }));
    expect(mapStatus(wf, 's3', simple)).toBe('x0'); // no doing in simple → first todo
    expect(mapStatus(wf, 's4', simple)).toBe('x1');
    expect(mapStatus(simple, 'x2', wf)).toBe('s5');
    expect(mapStatus(wf, 's3', wf)).toBe('s3');
  });
  it('completed_at follows the category', () => {
    expect(completedAtFor('done', null, 'now')).toBe('now');
    expect(completedAtFor('done', 'then', 'now')).toBe('then');
    expect(completedAtFor('cancelled', 'then', 'now')).toBeNull();
    expect(completedAtFor('doing', null, 'now')).toBeNull();
  });
});

describe('keys', () => {
  it('KEY-N, T-N, parse and aliases', () => {
    expect(formatKey('ONB', 12)).toBe('ONB-12');
    expect(parseKey('onb-12')).toEqual({ prefix: 'ONB', n: 12 });
    expect(parseKey('ONB12')).toBeNull();
    expect(LOOSE_KEY).toBe('T');
    expect(aliasFor(['T-3', 'WEB-7'], 'WEB')).toBe('WEB-7');
    expect(aliasFor(['T-3'], 'WEB')).toBeUndefined();
  });
  it('a project key: 2–6 uppercase, not T; suggested from initials, numbered when taken', () => {
    expect(isProjectKey('GEN')).toBe(true);
    expect(isProjectKey('T')).toBe(false);
    expect(isProjectKey('gen')).toBe(false);
    expect(suggestProjectKey('Onboarding v2', new Set())).toBe('OV');
    expect(suggestProjectKey('Website', new Set())).toBe('WEBS');
    expect(suggestProjectKey('Website', new Set(['WEBS']))).toBe('WEB2');
    expect(suggestProjectKey('!', new Set())).toBe('PRJ');
  });
});

const n = (id: string, parentId: string | null, type: TreeNode['type'] = null): TreeNode => ({ id, parentId, type });

describe('tree', () => {
  const nodes = [n('r', null), n('a', 'r'), n('b', 'a'), n('e', null, 'epic'), n('s', 'e', 'story'), n('s1', 's'), n('s2', 's1'), n('x', null), n('y', 'x')];
  const byId = new Map(nodes.map((x) => [x.id, x]));
  const kids = childrenMap(nodes);
  it('workDepth: three levels from the root; an epic does not eat a level', () => {
    expect(MAX_DEPTH).toBe(2);
    expect(workDepth(byId, byId.get('b')!)).toBe(2);
    expect(workDepth(byId, byId.get('s')!)).toBe(0);
    expect(workDepth(byId, byId.get('s2')!)).toBe(2);
  });
  it('descendants, ancestors, root', () => {
    expect(descendantsOf(kids, 'r').map((x) => x.id)).toEqual(['a', 'b']);
    expect(ancestorsOf(byId, byId.get('b')!).map((x) => x.id)).toEqual(['r', 'a']);
    expect(rootOf(byId, byId.get('s2')!).id).toBe('e');
  });
  it('placement: depth, epic on top only, no cycles', () => {
    expect(placementError(byId, kids, { id: 'new', type: null }, 'a')).toBeNull();
    expect(placementError(byId, kids, { id: 'new', type: null }, 'b')).toMatch(/three levels/);
    expect(placementError(byId, kids, { id: 'new', type: null }, 's1')).toBeNull(); // under an epic: story → s1 → new
    expect(placementError(byId, kids, { id: 'new', type: null }, 's2')).toMatch(/three levels/);
    expect(placementError(byId, kids, { id: 'new', type: 'epic' }, 'r')).toMatch(/epic/);
    expect(placementError(byId, kids, { id: 'r', type: null }, 'b')).toMatch(/own subtask/);
    expect(placementError(byId, kids, { id: 'r', type: null }, 'r')).toMatch(/own parent/);
    expect(placementError(byId, kids, { id: 'x', type: null }, 'r')).toBeNull(); // x+y under r → r/x/y = 3 levels
    expect(placementError(byId, kids, { id: 'x', type: null }, 'a')).toMatch(/three levels/); // r/a/x/y = 4
    expect(placementError(byId, kids, { id: 'n', type: null }, 'nope')).toMatch(/not found/);
  });
  it('type change: epic only at the top; an epic that stops being one must fit', () => {
    expect(typeChangeError(byId, kids, byId.get('a')!, 'epic')).toMatch(/top/);
    expect(typeChangeError(byId, kids, byId.get('r')!, 'epic')).toBeNull();
    expect(typeChangeError(byId, kids, byId.get('e')!, 'story')).toMatch(/too deep/);
  });
});

describe('dependencies', () => {
  const edges: Edge[] = [
    { from: 'a', to: 'b', type: 'blocks' },
    { from: 'b', to: 'c', type: 'blocks' },
    { from: 'a', to: 'x', type: 'relates' },
  ];
  it('no self, no duplicate, no reverse blocks, no cycle of blocks', () => {
    expect(dependencyError(edges, 'a', 'a', 'relates')).toMatch(/itself/);
    expect(dependencyError(edges, 'a', 'b', 'blocks')).toMatch(/exists/);
    expect(dependencyError(edges, 'b', 'a', 'blocks')).toMatch(/already blocks/);
    expect(dependencyError(edges, 'c', 'a', 'blocks')).toMatch(/cycle/);
    expect(dependencyError(edges, 'c', 'a', 'relates')).toBeNull();
    expect(dependencyError(edges, 'a', 'c', 'blocks')).toBeNull();
    expect(dependencyError(edges, 'x', 'a', 'duplicate')).toBeNull();
    expect(blockersOf(edges, 'b')).toEqual(['a']);
  });
});

describe('dates', () => {
  it('floating calendar days, one plusDays', () => {
    expect(plusDays('2026-09-28', 3)).toBe('2026-10-01');
    expect(plusDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(plusDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(daysBetween('2026-09-24', '2026-10-01')).toBe(7);
    expect(weekday('2026-09-28')).toBe(1); // Monday
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(whenError(null, '15:00')).toMatch(/When/);
    expect(whenError('2026-09-28', '15:00')).toBeNull();
  });
});

describe('rank', () => {
  it('always a rank strictly between, never ending in 0', () => {
    const first = rankAfter(null);
    expect(isRank(first)).toBe(true);
    let list = [first];
    // 200 inserts at random positions keep the order and the format
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 200; i++) {
      const at = Math.floor(rnd() * (list.length + 1));
      const r = rankBetween(list[at - 1] ?? null, list[at] ?? null);
      expect(isRank(r)).toBe(true);
      list = [...list.slice(0, at), r, ...list.slice(at)];
    }
    expect(list.toSorted(compareRank)).toEqual(list);
    expect(new Set(list).size).toBe(list.length);
  });
  it('edges: before the first, after the last, between neighbours', () => {
    expect(rankAfter(null)).toBe('a0');
    expect(compareRank(rankBefore('a1'), 'a1')).toBe(-1);
    expect(rankBetween('a1', 'a2') > 'a1' && rankBetween('a1', 'a2') < 'a2').toBe(true);
    expect(rankAfter('az')).toBe('b00');
    expect(rankBefore('a0')).toBe('Zz');
    expect(rankBetween('a0', 'a0V') < 'a0V').toBe(true);
    expect(() => rankBetween('a2', 'a1')).toThrow();
    expect(() => rankBetween('a10', null)).toThrow(); // a fraction ending in 0 is not a rank
    expect(isRank('V')).toBe(false); // the first scheme's ranks are not ranks any more (the seed is regenerated)
  });
  it('10 000 appends at the end and 10 000 at the start stay short (≤ 12) and strictly ordered', () => {
    for (const dir of ['end', 'start'] as const) {
      let cur = rankAfter(null);
      const list = [cur];
      for (let i = 0; i < 10_000; i++) {
        cur = dir === 'end' ? rankAfter(cur) : rankBefore(cur);
        expect(cur.length).toBeLessThanOrEqual(12);
        list.push(cur);
      }
      const ordered = dir === 'end' ? list : list.toReversed();
      for (let i = 1; i < ordered.length; i++) expect(ordered[i - 1]! < ordered[i]!).toBe(true);
      expect(Math.max(...list.map((r) => r.length))).toBeLessThanOrEqual(4);
    }
  });
  it('1 000 random inserts between neighbours keep a strict order', () => {
    let list = [rankAfter(null)];
    let seed = 11;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 1_000; i++) {
      const at = Math.floor(rnd() * (list.length + 1));
      list = [...list.slice(0, at), rankBetween(list[at - 1] ?? null, list[at] ?? null), ...list.slice(at)];
    }
    for (let i = 1; i < list.length; i++) expect(list[i - 1]! < list[i]!).toBe(true);
    expect(list.every(isRank)).toBe(true);
  });
});

describe('visibility', () => {
  const tasks = new Map<string, VisibleTask>([
    ['root', { id: 'root', parentId: null, projectId: null, createdBy: 'alex', assigneeId: null }],
    ['sub', { id: 'sub', parentId: 'root', projectId: null, createdBy: 'alex', assigneeId: 'maria' }],
    ['subsub', { id: 'subsub', parentId: 'sub', projectId: null, createdBy: 'maria', assigneeId: null }],
    ['pub', { id: 'pub', parentId: null, projectId: 'P', createdBy: 'alex', assigneeId: null }],
    ['sec', { id: 'sec', parentId: null, projectId: 'S', createdBy: 'alex', assigneeId: null }],
    ['secSub', { id: 'secSub', parentId: 'sec', projectId: 'S', createdBy: 'alex', assigneeId: 'bob' }],
  ]);
  const projects = new Map<string, VisibleProject>([
    ['P', { isPrivate: false, memberIds: [] }],
    ['S', { isPrivate: true, memberIds: ['maria', 'alex'] }],
  ]);
  const aud = (id: string) => taskAudience(tasks.get(id)!, (x) => tasks.get(x), (x) => projects.get(x));
  it('no project: the root’s creator and assignee, plus the subtask’s own assignee (D12)', () => {
    expect(aud('root')).toEqual(['alex']);
    expect(aud('sub')).toEqual(['alex', 'maria']);
    expect(aud('subsub')).toEqual(['alex']); // the root decides: maria created it, but the root is Alex's
  });
  it('a project: public → everyone; private → its members only, the subtask assignee does not widen it (D13)', () => {
    expect(aud('pub')).toBeNull();
    expect(aud('sec')).toEqual(['alex', 'maria']);
    expect(aud('secSub')).toEqual(['alex', 'maria']);
    expect(projectAudience({ isPrivate: false, memberIds: ['x'] })).toBeNull();
    expect(canSee(null, 'bob')).toBe(true);
    expect(canSee(aud('secSub'), 'bob')).toBe(false);
  });
});
