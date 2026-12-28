/**
 * Dependencies (D1–D3): blocks / relates / duplicate, stored on the source task. Visibility only — dates and statuses
 * never move. No self-links, no duplicates, no reverse `blocks`, no cycle of `blocks`. Prototype tasks/model.ts:146-169.
 */
import type { DepType } from '../shared.ts';

export interface Edge {
  from: string;
  to: string;
  type: DepType;
}

/** Why `from → to` of `type` cannot be added, or null. */
export function dependencyError(edges: ReadonlyArray<Edge>, from: string, to: string, type: DepType): string | null {
  if (from === to) return 'a task cannot depend on itself';
  if (edges.some((e) => e.from === from && e.to === to && e.type === type)) return 'this link already exists';
  if (type !== 'blocks') return null;
  if (edges.some((e) => e.type === 'blocks' && e.from === to && e.to === from)) return 'that task already blocks this one';
  // a cycle: `to` already (transitively) blocks `from`
  const next = new Map<string, string[]>();
  for (const e of edges) if (e.type === 'blocks') next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === from) return 'this would make a cycle of blocking tasks';
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(next.get(cur) ?? []));
  }
  return null;
}

/** Tasks that block `id` (their `blocks` edges point at it). */
export const blockersOf = (edges: ReadonlyArray<Edge>, id: string) => edges.filter((e) => e.type === 'blocks' && e.to === id).map((e) => e.from);
