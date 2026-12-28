/**
 * Hierarchy (T1, ADR 0015 §4): three levels under an epic or from the root; an epic lives only at the top and does not
 * eat a level; no cycles. Prototype tasks/model.ts:99-139 and tasks/cycles.ts:28-57 (`workDepth`, not `depthOf`).
 */
import type { TaskType } from '../shared.ts';

export interface TreeNode {
  id: string;
  parentId: string | null;
  type: TaskType | null;
}

/** task (0) → subtask (1) → sub-subtask (2) */
export const MAX_DEPTH = 2;

type ById<N> = ReadonlyMap<string, N>;
const isEpic = (n: Pick<TreeNode, 'type'> | undefined) => n?.type === 'epic';

/** Depth for the three-level rule: an epic ancestor does not count. */
export function workDepth<N extends TreeNode>(byId: ById<N>, node: N): number {
  let d = 0;
  let p = node.parentId ? byId.get(node.parentId) : undefined;
  for (let guard = 0; p && guard < 64; guard++) {
    if (!isEpic(p)) d++;
    p = p.parentId ? byId.get(p.parentId) : undefined;
  }
  return d;
}

export function childrenMap<N extends TreeNode>(nodes: Iterable<N>): Map<string, N[]> {
  const out = new Map<string, N[]>();
  for (const n of nodes) if (n.parentId) out.set(n.parentId, [...(out.get(n.parentId) ?? []), n]);
  return out;
}

/** Every node below `id`, parents before children. */
export function descendantsOf<N extends TreeNode>(children: ReadonlyMap<string, N[]>, id: string): N[] {
  const out: N[] = [];
  const seen = new Set([id]);
  const walk = (pid: string) => {
    for (const c of children.get(pid) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
      walk(c.id);
    }
  };
  walk(id);
  return out;
}

export function ancestorsOf<N extends TreeNode>(byId: ById<N>, node: N): N[] {
  const out: N[] = [];
  let p = node.parentId ? byId.get(node.parentId) : undefined;
  while (p && out.length < 64 && p.id !== node.id) {
    out.unshift(p);
    p = p.parentId ? byId.get(p.parentId) : undefined;
  }
  return out;
}

export const rootOf = <N extends TreeNode>(byId: ById<N>, node: N): N => ancestorsOf(byId, node)[0] ?? node;

/**
 * Can `node` (a new one: no descendants) sit under `parentId`? The branch must keep ≤ 3 levels, an epic stays on top,
 * and a task never goes under itself or its own descendant. Returns why not, or null.
 */
export function placementError<N extends TreeNode>(byId: ById<N>, children: ReadonlyMap<string, N[]>, node: Pick<N, 'id' | 'type'>, parentId: string | null): string | null {
  if (!parentId) return null;
  if (parentId === node.id) return 'a task cannot be its own parent';
  const parent = byId.get(parentId);
  if (!parent) return 'parent task not found';
  if (isEpic(node)) return 'an epic lives at the top of the tree';
  const below = descendantsOf(children, node.id);
  if (below.some((d) => d.id === parentId)) return 'a task cannot go under its own subtask';
  const base = workDepth(byId, parent) + (isEpic(parent) ? 0 : 1);
  // the moved branch, measured from the node itself (an epic below it cannot exist: epics are roots)
  const own = byId.get(node.id);
  const rel = own ? Math.max(0, ...below.map((d) => workDepth(byId, d) - workDepth(byId, own))) : 0;
  return base + rel > MAX_DEPTH ? 'three levels is the limit — this branch would go deeper' : null;
}

/** Can the node take this type? An epic only at the top; an epic that stops being one must still fit its subtasks. */
export function typeChangeError<N extends TreeNode>(byId: ById<N>, children: ReadonlyMap<string, N[]>, node: N, type: TaskType | null): string | null {
  if (type === 'epic') return node.parentId ? 'an epic lives at the top of the tree' : null;
  if (isEpic(node)) {
    const deepest = Math.max(-1, ...descendantsOf(children, node.id).map((d) => workDepth(byId, d)));
    if (deepest + 1 > MAX_DEPTH) return 'its subtasks are too deep to stop being an epic';
  }
  return null;
}
