/**
 * Scopes, filters, sorting and grouping of task lists (grill V1–V6, plan §3 FilterBar) — pure functions over task
 * snapshots, shared by the client's views and a saved view (`tasks.view`: scope + query + groupBy + sortBy). "Today"
 * and "me" are always passed in. Prototype tasks/model.ts:229-409.
 */
import { plusDays } from './dates.ts';
import type { DateFilter, GroupBy, Priority, SortBy, StatusCategory, TaskData, TaskQuery, TaskType } from '../shared.ts';
import { CATEGORIES, TASK_TYPES } from '../shared.ts';

/** The fields of a task the queries read — a `TaskData` snapshot plus its id. */
export type QTask = { id: string } & Pick<
  TaskData,
  'key' | 'title' | 'description' | 'projectId' | 'parentId' | 'statusId' | 'category' | 'priority' | 'assigneeId' | 'createdBy' | 'labelIds' | 'deps' | 'startOn' | 'startTime' | 'dueOn' | 'rank' | 'createdAt' | 'type' | 'estimate' | 'cycleId'
>;

export interface QProject {
  name: string;
  color?: number;
  development?: boolean;
  statuses?: ReadonlyArray<{ id: string; name: string; category: StatusCategory }>;
}

export interface QCycle {
  number: number;
  name?: string | null;
  startOn: string;
  endOn: string;
  closedAt?: string | null;
}

export interface QueryCtx {
  /** the person's calendar day */
  today: string;
  /** the person looking */
  me: string;
  /** ids of open tasks that have an open blocker (`blockedIds`) */
  blocked?: ReadonlySet<string>;
  projects?: ReadonlyMap<string, QProject>;
  labels?: ReadonlyMap<string, { name: string; color?: number }>;
  personName?: (id: string) => string;
  cycles?: ReadonlyMap<string, QCycle>;
  /** a cycle token of a project ('current' / 'next') → the cycle id (development mode, L5d) */
  cycleOf?: (projectId: string | null, token: 'current' | 'next') => string | undefined;
}

export const UPCOMING_DAYS = 14;

export const isOpen = (t: Pick<QTask, 'category'>) => t.category === 'todo' || t.category === 'doing';

/** Mine for personal scopes: assigned to me, or my own task without a project and without an assignee. */
export const isMine = (t: Pick<QTask, 'assigneeId' | 'projectId' | 'createdBy'>, me: string) => t.assigneeId === me || (!t.assigneeId && !t.projectId && t.createdBy === me);

/** Ids of open tasks with at least one open blocker (`deps` are outgoing: the blocker lists `{type: 'blocks', taskId}`). */
export function blockedIds(tasks: ReadonlyArray<Pick<QTask, 'id' | 'category' | 'deps'>>): Set<string> {
  const open = new Set(tasks.filter(isOpen).map((t) => t.id));
  const out = new Set<string>();
  for (const t of tasks) {
    if (!open.has(t.id)) continue;
    for (const d of t.deps) if (d.type === 'blocks' && open.has(d.taskId)) out.add(d.taskId);
  }
  return out;
}

/** Tasks of a built-in scope (today / upcoming / mine / all) or of a project (its id), before filters. */
export function inScope(t: QTask, scope: string, ctx: Pick<QueryCtx, 'today' | 'me'>): boolean {
  const d = ctx.today;
  switch (scope) {
    case 'today':
      return isMine(t, ctx.me) && isOpen(t) && ((!!t.startOn && t.startOn <= d) || (!!t.dueOn && t.dueOn <= d));
    case 'upcoming':
      return isMine(t, ctx.me) && isOpen(t) && (!!t.startOn || !!t.dueOn);
    case 'mine':
      return isMine(t, ctx.me);
    case 'all':
      return true;
    default:
      return t.projectId === scope;
  }
}

export function dateMatch(day: string | null, f: DateFilter | undefined, today: string): boolean {
  if (!f) return true;
  switch (f) {
    case 'overdue':
      return !!day && day < today;
    case 'today':
      return !!day && day <= today;
    case 'week':
      return !!day && day < plusDays(today, 7);
    case 'none':
      return !day;
    case 'set':
      return !!day;
    default:
      return true;
  }
}

export const queryIsEmpty = (q?: TaskQuery | null) =>
  !q ||
  !(
    q.cats?.length ||
    q.assignees?.length ||
    q.priorities?.length ||
    q.labels?.length ||
    q.projects?.length ||
    q.when ||
    q.deadline ||
    q.blocked ||
    q.text?.trim() ||
    q.types?.length ||
    q.cycles?.length ||
    q.estimate
  );

const isDev = (t: QTask, ctx: QueryCtx) => !!(t.projectId && ctx.projects?.get(t.projectId)?.development);
export const typeOf = (t: Pick<QTask, 'type'>): TaskType => t.type ?? 'task';

/** Whether a task passes a filter. Label filters take label ids; 'none' is "no assignee / priority / project". */
export function matchesQuery(t: QTask, q: TaskQuery | null | undefined, ctx: QueryCtx): boolean {
  if (!q) return true;
  if (q.cats?.length && !q.cats.includes(t.category)) return false;
  if (q.assignees?.length && !q.assignees.includes(t.assigneeId ?? 'none') && !(q.assignees.includes('me') && t.assigneeId === ctx.me)) return false;
  if (q.priorities?.length && !q.priorities.includes(t.priority ?? 'none')) return false;
  if (q.labels?.length && !q.labels.some((l) => t.labelIds.includes(l))) return false;
  if (q.projects?.length && !q.projects.includes(t.projectId ?? 'none')) return false;
  if (!dateMatch(t.startOn, q.when, ctx.today)) return false;
  if (!dateMatch(t.dueOn, q.deadline, ctx.today)) return false;
  if (q.blocked && !ctx.blocked?.has(t.id)) return false;
  if (q.types?.length && !(isDev(t, ctx) && q.types.includes(typeOf(t)))) return false;
  if (q.estimate && (!isDev(t, ctx) || t.type === 'epic' || (q.estimate === 'none') !== (t.estimate === null))) return false;
  if (q.cycles?.length) {
    const ok = q.cycles.some((c) => {
      if (c === 'none') return isDev(t, ctx) && t.type !== 'epic' && !t.cycleId;
      if (c === 'current' || c === 'next') return !!t.cycleId && ctx.cycleOf?.(t.projectId, c) === t.cycleId;
      return t.cycleId === c;
    });
    if (!ok) return false;
  }
  const text = q.text?.trim().toLowerCase();
  if (text) {
    const labels = t.labelIds.map((id) => ctx.labels?.get(id)?.name ?? '').join(' ');
    if (!`${t.key} ${t.title} ${t.description} ${labels}`.toLowerCase().includes(text)) return false;
  }
  return true;
}

const PRIO_RANK: Record<Priority | 'none', number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
export const PRIORITY_LABEL: Record<Priority | 'none', string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low', none: 'No priority' };
export const CATEGORY_LABEL: Record<StatusCategory, string> = { todo: 'To do', doing: 'In progress', done: 'Done', cancelled: 'Cancelled' };
export const TYPE_LABEL: Record<TaskType, string> = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', spike: 'Spike' };

const FAR = '9999-12-31';
const byRank = (a: QTask, b: QTask) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);

/** A sorted copy; ties fall back to the manual order, then the key. */
export function sortTasks<T extends QTask>(list: ReadonlyArray<T>, sort: SortBy = 'manual'): T[] {
  const cmp: Record<SortBy, (a: QTask, b: QTask) => number> = {
    manual: byRank,
    priority: (a, b) => PRIO_RANK[a.priority ?? 'none'] - PRIO_RANK[b.priority ?? 'none'],
    deadline: (a, b) => (a.dueOn ?? FAR).localeCompare(b.dueOn ?? FAR),
    when: (a, b) => (a.startOn ?? FAR).localeCompare(b.startOn ?? FAR) || (a.startTime ?? '99').localeCompare(b.startTime ?? '99'),
    created: (a, b) => b.createdAt.localeCompare(a.createdAt),
    title: (a, b) => a.title.localeCompare(b.title),
  };
  return list.toSorted((a, b) => cmp[sort](a, b) || byRank(a, b) || a.key.localeCompare(b.key));
}

export interface Group<T extends QTask = QTask> {
  key: string;
  label: string;
  tasks: T[];
  color?: number;
  category?: StatusCategory;
  /** group by cycle: where a drop into this group puts a task (null = backlog) */
  cycleId?: string | null;
}

/** Group a sorted list. Status groups use the project's workflow when all tasks share one, categories otherwise. */
export function groupTasks<T extends QTask>(list: ReadonlyArray<T>, by: GroupBy, ctx: QueryCtx): Group<T>[] {
  if (by === 'none') return [{ key: 'all', label: '', tasks: [...list] }];
  const groups = new Map<string, Group<T>>();
  const put = (key: string, label: string, t: T, extra: Partial<Group<T>> = {}) => {
    if (!groups.has(key)) groups.set(key, { key, label, tasks: [], ...extra });
    groups.get(key)!.tasks.push(t);
  };
  const oneWorkflow = new Set(list.map((t) => t.projectId ?? '')).size <= 1;
  const d = ctx.today;
  const dayBucket = (day: string | null): [string, string] => {
    if (!day) return ['9-none', 'No date'];
    if (day < d) return ['0-overdue', 'Overdue'];
    if (day === d) return ['1-today', 'Today'];
    if (day < plusDays(d, 7)) return ['2-week', 'Next 7 days'];
    return ['3-later', 'Later'];
  };
  for (const t of list) {
    switch (by) {
      case 'status': {
        const st = t.projectId ? ctx.projects?.get(t.projectId)?.statuses?.find((s) => s.id === t.statusId) : undefined;
        if (oneWorkflow && st) put(st.id, st.name, t, { category: st.category });
        else put(t.category, CATEGORY_LABEL[t.category], t, { category: t.category });
        break;
      }
      case 'assignee':
        put(t.assigneeId ? `a-${t.assigneeId === ctx.me ? '0' : '1'}-${ctx.personName?.(t.assigneeId) ?? t.assigneeId}` : '~none', t.assigneeId ? (ctx.personName?.(t.assigneeId) ?? t.assigneeId) : 'No assignee', t);
        break;
      case 'priority':
        put(`${PRIO_RANK[t.priority ?? 'none']}`, PRIORITY_LABEL[t.priority ?? 'none'], t);
        break;
      case 'project': {
        const p = t.projectId ? ctx.projects?.get(t.projectId) : undefined;
        put(p ? `p-${p.name}` : '0-none', p?.name ?? 'No project', t, { color: p?.color });
        break;
      }
      case 'label':
        if (!t.labelIds.length) put('~none', 'No label', t);
        for (const id of t.labelIds) {
          const l = ctx.labels?.get(id);
          put(`l-${l?.name ?? id}`, l?.name ?? id, t, { color: l?.color });
        }
        break;
      case 'when':
        put(...dayBucket(t.startOn), t);
        break;
      case 'deadline':
        put(...dayBucket(t.dueOn), t);
        break;
      case 'type':
        if (!isDev(t, ctx)) put('9', 'No type', t);
        else put(`${TASK_TYPES.indexOf(typeOf(t))}`, TYPE_LABEL[typeOf(t)], t);
        break;
      case 'cycle': {
        const c = t.cycleId ? ctx.cycles?.get(t.cycleId) : undefined;
        if (!c || !isDev(t, ctx)) {
          if (isDev(t, ctx) && t.type === 'epic') put('8z-epics', 'Epics — across cycles', t);
          else put('8-backlog', isDev(t, ctx) ? 'Backlog' : 'No cycle', t, { cycleId: isDev(t, ctx) ? null : undefined });
          break;
        }
        const name = c.name || `Cycle ${c.number}`;
        if (t.cycleId === ctx.cycleOf?.(t.projectId, 'current')) put(`0-${t.cycleId}`, `Current · ${name}`, t, { cycleId: t.cycleId });
        else if (t.cycleId === ctx.cycleOf?.(t.projectId, 'next')) put(`1-${t.cycleId}`, `Next · ${name}`, t, { cycleId: t.cycleId });
        else if (!c.closedAt && c.startOn > d) put(`2-${String(c.number).padStart(4, '0')}-${t.cycleId}`, `Later · ${name}`, t, { cycleId: t.cycleId });
        else put(`9-${String(9999 - c.number).padStart(4, '0')}-${t.cycleId}`, `${name} · closed`, t, { cycleId: t.cycleId });
        break;
      }
    }
  }
  const out = [...groups.values()];
  if (by === 'status') {
    const wf = oneWorkflow && list[0]?.projectId ? (ctx.projects?.get(list[0].projectId)?.statuses ?? []) : [];
    const pos = (g: Group<T>) => (wf.length ? wf.findIndex((s) => s.id === g.key) : CATEGORIES.indexOf(g.key as StatusCategory));
    out.sort((a, b) => pos(a) - pos(b));
  } else {
    // code units (lower-cased), not locale order: the "none" groups ('~none', '9-none') sort last as their keys say
    const k = (g: Group<T>) => g.key.toLowerCase();
    out.sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0));
  }
  return out;
}

