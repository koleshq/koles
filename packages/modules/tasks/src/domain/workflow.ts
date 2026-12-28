/**
 * Workflow of statuses (T4): every status belongs to one of four categories — reports, automations and "is it done?"
 * only ask the category. Pure functions; the prototype's tasks/model.ts:28-73.
 */
import type { Preset, StatusCategory } from '../shared.ts';

export interface StatusSpec {
  name: string;
  category: StatusCategory;
  wipLimit?: number | null;
}

type WithCategory = { id: string; category: StatusCategory };

/** The workflow a new project starts with. */
export const presetStatuses = (preset: Preset): StatusSpec[] => PRESETS[preset].map((s) => ({ ...s }));

const PRESETS: Record<Preset, StatusSpec[]> = {
  simple: [
    { name: 'To do', category: 'todo' },
    { name: 'Done', category: 'done' },
    { name: 'Cancelled', category: 'cancelled' },
  ],
  team: [
    { name: 'Backlog', category: 'todo' },
    { name: 'To do', category: 'todo' },
    { name: 'In progress', category: 'doing' },
    { name: 'In review', category: 'doing' },
    { name: 'Done', category: 'done' },
    { name: 'Cancelled', category: 'cancelled' },
  ],
  development: [
    { name: 'Todo', category: 'todo' },
    { name: 'In progress', category: 'doing', wipLimit: 5 },
    { name: 'In review', category: 'doing', wipLimit: 3 },
    { name: 'QA', category: 'doing', wipLimit: 2 },
    { name: 'Done', category: 'done' },
    { name: 'Cancelled', category: 'cancelled' },
  ],
};

/** The invariant of a workflow: at least one todo and one done status, names unique (case-insensitive). */
export function workflowError(statuses: ReadonlyArray<StatusSpec>): string | null {
  if (!statuses.some((s) => s.category === 'todo')) return 'a workflow needs at least one To do status';
  if (!statuses.some((s) => s.category === 'done')) return 'a workflow needs at least one Done status';
  const names = statuses.map((s) => s.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) return 'status names must be unique';
  return null;
}

export const isOpenCategory = (c: StatusCategory) => c === 'todo' || c === 'doing';

export const firstOf = <S extends WithCategory>(wf: ReadonlyArray<S>, cat: StatusCategory): S | undefined => wf.find((s) => s.category === cat);

/** Where a new task starts: the first To do status. */
export const defaultStatus = <S extends WithCategory>(wf: ReadonlyArray<S>): S => firstOf(wf, 'todo') ?? wf[0]!;

/** Same status in another workflow: the same id if it has the same category there, otherwise the first of the category. */
export function mapStatus(from: ReadonlyArray<WithCategory>, statusId: string, to: ReadonlyArray<WithCategory>): string {
  const cat = from.find((s) => s.id === statusId)?.category ?? 'todo';
  return (to.find((s) => s.id === statusId && s.category === cat) ?? firstOf(to, cat) ?? firstOf(to, 'todo') ?? to[0]!).id;
}

/** The checkbox: done → the first Done status, reopen → the first To do. */
export const completionTarget = <S extends WithCategory>(wf: ReadonlyArray<S>, done: boolean): S | undefined => (done ? firstOf(wf, 'done') : firstOf(wf, 'todo'));

/** completed_at follows the category: set when a task enters Done (kept if it already was), cleared otherwise. */
export function completedAtFor(category: StatusCategory, prev: string | null, now: string): string | null {
  return category === 'done' ? (prev ?? now) : null;
}

/**
 * The workflow editor (ProjectDialog): may this status go? Only if at least one To do and one Done stay — the invariant
 * above; the reason is shown on the disabled button.
 */
export function removalBlocked(statuses: ReadonlyArray<WithCategory>, id: string): string | null {
  const rest = statuses.filter((s) => s.id !== id);
  if (!rest.some((s) => s.category === 'todo')) return 'The last To do status can’t go — a workflow needs one';
  if (!rest.some((s) => s.category === 'done')) return 'The last Done status can’t go — a workflow needs one';
  return null;
}

/** Where a new status goes: before the closed ones (Done, Cancelled), in progress by default. */
export function withNewStatus<S extends WithCategory>(statuses: ReadonlyArray<S>, s: S): S[] {
  const at = statuses.findIndex((x) => x.category === 'done' || x.category === 'cancelled');
  return at < 0 ? [...statuses, s] : [...statuses.slice(0, at), s, ...statuses.slice(at)];
}
