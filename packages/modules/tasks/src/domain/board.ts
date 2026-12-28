/**
 * Board (plan §3, prototype tasks/Board.tsx without swimlanes — they come with L5d): columns, what a column holds, where
 * a dropped card lands and what it changes, and the keyboard's move between columns. Pure — no store, no React.
 *
 * Columns: one workflow (a project, or tasks without a project) → its statuses in board order, Cancelled apart (a
 * narrow column at the end, opened on demand); a scope over several workflows (My tasks, a view across projects) →
 * the categories To do / In progress / Done (+ Cancelled). Done shows the last 14 days unless asked for older ones.
 */
import { plusDays } from './dates.ts';
import { compareRank, rankBetween } from './rank.ts';
import type { StatusCategory, StatusDef } from '../shared.ts';

/** How far back the Done column looks by default. */
export const DONE_DAYS = 14;

export interface BoardColumn {
  /** a status id, or `cat:<category>` on a board over several workflows */
  key: string;
  label: string;
  category: StatusCategory;
  /** the status a card dropped here gets; absent on a category column (the task's own workflow decides) */
  statusId?: string;
}

export interface BoardTask {
  id: string;
  statusId: string;
  category: StatusCategory;
  rank: string;
  key: string;
  completedAt: string | null;
}

const CATEGORY_NAMES: Record<StatusCategory, string> = { todo: 'To do', doing: 'In progress', done: 'Done', cancelled: 'Cancelled' };

/** The columns of a board: the statuses of one workflow, or the categories when `workflow` is null (several). */
export function boardColumns(workflow: ReadonlyArray<StatusDef> | null): BoardColumn[] {
  if (workflow) {
    const open = workflow.filter((s) => s.category !== 'cancelled').map((s) => ({ key: s.id, label: s.name, category: s.category, statusId: s.id }));
    const cancelled = workflow.filter((s) => s.category === 'cancelled').map((s) => ({ key: s.id, label: s.name, category: s.category, statusId: s.id }));
    return [...open, ...cancelled];
  }
  return (['todo', 'doing', 'done', 'cancelled'] as const).map((c) => ({ key: `cat:${c}`, label: CATEGORY_NAMES[c], category: c }));
}

/** Is the task in this column: its status, or its category on a category column. */
export const inColumn = (c: BoardColumn, t: Pick<BoardTask, 'statusId' | 'category'>) => (c.statusId ? t.statusId === c.statusId : t.category === c.category);

/** A done task is on the board for `DONE_DAYS` after it was completed (`dayOf` = the person's calendar day of an instant). */
export function recentlyDone(t: Pick<BoardTask, 'category' | 'completedAt'>, today: string, dayOf: (iso: string) => string, days = DONE_DAYS): boolean {
  if (t.category !== 'done') return true;
  if (!t.completedAt) return true;
  return dayOf(t.completedAt) >= plusDays(today, -days);
}

/** Cards of a column in board order: manual rank, then key. */
export function columnOrder<T extends Pick<BoardTask, 'rank' | 'key'>>(tasks: ReadonlyArray<T>): T[] {
  return tasks.toSorted((a, b) => compareRank(a.rank, b.rank) || a.key.localeCompare(b.key, undefined, { numeric: true }));
}

/**
 * The patch of `tasks.task.update` for a card dropped into `col`: next to `overId` (before it, or after it with
 * `after`), or at the end of the column when dropped on its empty part. The status (or the category on a category
 * column) and the new rank go in ONE step. Null when nothing changes.
 *
 * `cards` — the column's cards in board order (the dragged card may be among them). `extra` — the fields of the lane path
 * (L5d-2, `lanePatch`) and the cycle of a Cycle board: written in the same step.
 */
export function dropPatch(task: BoardTask, col: BoardColumn, cards: ReadonlyArray<Pick<BoardTask, 'id' | 'rank'>>, overId: string | null, after = false, extra: Record<string, unknown> = {}): Record<string, unknown> | null {
  const rest = cards.filter((c) => c.id !== task.id);
  let at = rest.length;
  if (overId && overId !== task.id) {
    const i = rest.findIndex((c) => c.id === overId);
    if (i >= 0) at = after ? i + 1 : i;
  }
  const same = inColumn(col, task);
  // the fields of a swimlane (L5d-2) / the cycle of a Cycle board go in the same step as the status and the rank
  const patch: Record<string, unknown> = { ...extra };
  if (!same) {
    if (col.statusId) patch.statusId = col.statusId;
    else patch.category = col.category;
  }
  const from = cards.findIndex((c) => c.id === task.id);
  const unmoved = same && (overId === task.id || (from >= 0 && from === at)) && !Object.keys(extra).length;
  if (!unmoved) {
    const rank = rankAt(rest, at);
    if (rank && rank !== task.rank) patch.rank = rank;
  }
  return Object.keys(patch).length ? patch : null;
}

/** A rank that puts a card at position `at` of `list` (the card itself left out); tolerant of equal / missing ranks. */
export function rankAt(list: ReadonlyArray<{ rank: string }>, at: number): string | null {
  const prev = list[at - 1]?.rank || null;
  const next = list[at]?.rank || null;
  try {
    return rankBetween(prev, next);
  } catch {
    try {
      return prev ? rankBetween(prev, null) : next ? rankBetween(null, next) : rankBetween(null, null);
    } catch {
      return null;
    }
  }
}

/**
 * The keyboard on a board (←/→ between columns, ↑/↓ within one): the card the cursor goes to. `columns` — the ids of
 * the cards of each open column in board order (collapsed and empty columns are skipped on ←/→).
 */
export function boardMove(columns: ReadonlyArray<ReadonlyArray<string>>, cursor: string | null, dir: 'left' | 'right' | 'up' | 'down'): string | null {
  const ci = cursor ? columns.findIndex((c) => c.includes(cursor)) : -1;
  if (ci < 0) return columns.find((c) => c.length)?.[0] ?? null;
  const col = columns[ci]!;
  const i = col.indexOf(cursor!);
  if (dir === 'up') return col[Math.max(0, i - 1)] ?? null;
  if (dir === 'down') return col[Math.min(col.length - 1, i + 1)] ?? null;
  const step = dir === 'left' ? -1 : 1;
  for (let c = ci + step; c >= 0 && c < columns.length; c += step) {
    const next = columns[c]!;
    if (next.length) return next[Math.min(i, next.length - 1)]!;
  }
  return cursor;
}

/**
 * WIP of a column (ADR 0015 §6, grill B1): the count against the status' limit. Over the limit — red, never a block. `after`
 * — the count once a card that is not in the column yet lands in it.
 */
export function wipOf(count: number, limit: number | null | undefined): { limit: number; over: boolean } | null {
  return limit ? { limit, over: count > limit } : null;
}

/** A drop into a column with a WIP limit that takes it over the limit: the new count (the drop still goes); null = fine. */
export function wipBreach(count: number, limit: number | null | undefined, alreadyIn: boolean): number | null {
  const next = alreadyIn ? count : count + 1;
  return limit && next > limit ? next : null;
}
