/**
 * The state of a list — filter, grouping, sorting — lives in the address (plan §3: "tab semantics"): a link, Back and a
 * reload bring back exactly what the person looked at. A project or a saved view is the BASE; the search parameters
 * hold only what differs from it, so a saved view with a changed sort is "modified" (`sameState`), and a key present
 * with an empty value clears the base's filter ("who=" — any assignee).
 *
 *   q — text · st — categories · who — assignees (me / none / ids) · pr — priorities · lb — label ids · pj — projects
 *   w / dl — When / Deadline (overdue | today | week | set | none) · bl=1 — blocked · g — group · s — sort
 *   development projects (L5d): ty — types · cy — cycles (ids, current, next, none = backlog) · pt — points (set | none)
 *   l — the layout of a saved view (L5b-3: a view opened as a board shows its calendar with `l=calendar`)
 */
import { CATEGORIES, DATE_FILTERS, GROUP_BY, LAYOUTS, PRIORITIES, SORT_BY, TASK_TYPES, type DateFilter, type GroupBy, type Layout, type SortBy, type TaskQuery } from '../shared.ts';

export interface ListState {
  query: TaskQuery;
  groupBy: GroupBy;
  sortBy: SortBy;
  /** a saved view's layout (a project's is in its path, not here) */
  layout?: Layout;
}

type ArrayKey = 'cats' | 'assignees' | 'priorities' | 'labels' | 'projects' | 'types' | 'cycles';
const ARRAYS: Array<[string, ArrayKey]> = [
  ['st', 'cats'],
  ['who', 'assignees'],
  ['pr', 'priorities'],
  ['lb', 'labels'],
  ['pj', 'projects'],
  ['ty', 'types'],
  ['cy', 'cycles'],
];
/** Every search key the list owns (other keys of the address are left alone). */
export const STATE_KEYS = ['l', 'q', 'st', 'who', 'pr', 'lb', 'pj', 'ty', 'cy', 'pt', 'w', 'dl', 'bl', 'g', 's'] as const;

const ok: Record<ArrayKey, (x: string) => boolean> = {
  cats: (x) => (CATEGORIES as readonly string[]).includes(x),
  assignees: (x) => x === 'me' || x === 'none' || /^[0-9a-f-]{36}$/i.test(x),
  priorities: (x) => x === 'none' || (PRIORITIES as readonly string[]).includes(x),
  labels: (x) => /^[0-9a-f-]{36}$/i.test(x),
  projects: (x) => x === 'none' || /^[0-9a-f-]{36}$/i.test(x),
  types: (x) => (TASK_TYPES as readonly string[]).includes(x),
  cycles: (x) => x === 'current' || x === 'next' || x === 'none' || /^[0-9a-f-]{36}$/i.test(x),
};
const isDate = (x: string | undefined): x is DateFilter => !!x && (DATE_FILTERS as readonly string[]).includes(x);

/** A filter without empty parts, arrays sorted — two equal filters compare equal. */
export function normalizeQuery(q: TaskQuery | null | undefined): TaskQuery {
  const out: Record<string, unknown> = {};
  for (const [, k] of ARRAYS) {
    const v: readonly string[] | undefined = q?.[k];
    if (v?.length) out[k] = [...new Set(v)].toSorted();
  }
  if (q?.text?.trim()) out.text = q.text;
  if (q?.when) out.when = q.when;
  if (q?.deadline) out.deadline = q.deadline;
  if (q?.blocked) out.blocked = true;
  if (q?.estimate) out.estimate = q.estimate;
  // eslint-disable-next-line typescript/no-unnecessary-type-assertion -- built key by key from a TaskQuery
  return out as TaskQuery;
}

/** The state the address shows: the base, overridden by the keys present in `search`. */
export function readState(search: Readonly<Record<string, string>>, base: ListState): ListState {
  const q: TaskQuery = { ...base.query };
  for (const [key, k] of ARRAYS) {
    if (!(key in search)) continue;
    const xs = search[key]!.split(',').filter((x) => x && ok[k](x));
    (q as Record<string, unknown>)[k] = xs.length ? xs : undefined;
  }
  if ('q' in search) q.text = search.q || undefined;
  if ('w' in search) q.when = isDate(search.w) ? search.w : undefined;
  if ('dl' in search) q.deadline = isDate(search.dl) ? search.dl : undefined;
  if ('bl' in search) q.blocked = search.bl === '1' || undefined;
  if ('pt' in search) q.estimate = search.pt === 'set' || search.pt === 'none' ? search.pt : undefined;
  const g = search.g && (GROUP_BY as readonly string[]).includes(search.g) ? (search.g as GroupBy) : base.groupBy;
  const s = search.s && (SORT_BY as readonly string[]).includes(search.s) ? (search.s as SortBy) : base.sortBy;
  const l = search.l && (LAYOUTS as readonly string[]).includes(search.l) ? (search.l as Layout) : base.layout;
  return { query: normalizeQuery(q), groupBy: g, sortBy: s, ...(l && { layout: l }) };
}

/** The search parameters for `state` over `base`: only the differences (an empty value clears a base filter). */
export function writeState(state: ListState, base: ListState): Record<string, string> {
  const a = normalizeQuery(state.query);
  const b = normalizeQuery(base.query);
  const out: Record<string, string> = {};
  for (const [key, k] of ARRAYS) {
    const x: readonly string[] = a[k] ?? [];
    const y: readonly string[] = b[k] ?? [];
    if (x.join(',') !== y.join(',')) out[key] = x.join(',');
  }
  if ((a.text ?? '') !== (b.text ?? '')) out.q = a.text ?? '';
  if ((a.when ?? '') !== (b.when ?? '')) out.w = a.when ?? '';
  if ((a.deadline ?? '') !== (b.deadline ?? '')) out.dl = a.deadline ?? '';
  if (!!a.blocked !== !!b.blocked) out.bl = a.blocked ? '1' : '';
  if ((a.estimate ?? '') !== (b.estimate ?? '')) out.pt = a.estimate ?? '';
  if (state.groupBy !== base.groupBy) out.g = state.groupBy;
  if (state.sortBy !== base.sortBy) out.s = state.sortBy;
  if (state.layout && state.layout !== base.layout) out.l = state.layout;
  return out;
}

export function sameState(a: ListState, b: ListState): boolean {
  return a.groupBy === b.groupBy && a.sortBy === b.sortBy && (a.layout ?? null) === (b.layout ?? null) && JSON.stringify(normalizeQuery(a.query)) === JSON.stringify(normalizeQuery(b.query));
}

/** `?a=1&b=` from a record (keys in a stable order), '' when empty. */
export function searchString(params: Readonly<Record<string, string>>): string {
  const keys = Object.keys(params).toSorted((x, y) => STATE_KEYS.indexOf(x as (typeof STATE_KEYS)[number]) - STATE_KEYS.indexOf(y as (typeof STATE_KEYS)[number]));
  if (!keys.length) return '';
  return `?${keys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]!)}`).join('&')}`;
}
