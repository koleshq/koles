/** How MCP answers look (ADR 0023): short tables instead of repeated keys, whole rows within a size, no characters that hide text. */
import { fieldOrder, MESSAGE_FIELDS } from '../ai/context.ts';
import type { ClientEntity } from '../sync.ts';

export const DEFAULT_FIELDS = 12;
const SHORT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** Everything but tab and line breaks that a person reading the text would not see: control, direction, zero-width characters. */
// oxlint-disable-next-line no-control-regex -- finding control characters is the point
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
export function clean<T>(v: T): T {
  if (typeof v === 'string') return v.replace(HIDDEN, '') as T;
  if (v instanceof Date) return v.toISOString() as T;
  if (Array.isArray(v)) return v.map(clean) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), clean(x)])) as T;
  return v;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const own = new Set(['id', 'type', 'module', 'title', 'state', 'version', 'aclRef']);

/** A column of an entity: its own (`title`, `state`) or a field of its snapshot. */
const valueOf = (e: ClientEntity, f: string): unknown => (own.has(f) ? (e as unknown as Record<string, unknown>)[f] : e.data?.[f]) ?? null;

export interface Table {
  cols: string[];
  rows: unknown[][];
  /** Asked for and held by none of these objects. */
  absent?: string[];
}

/**
 * Entities as a table. Without `fields` — at most 12 short ones, chosen as for the AI context; with them — exactly those, whole.
 * `searchable` puts a type's headline first; `max` cuts every string (a single object that does not fit otherwise).
 * An object with a text that was cut has no version (null): a part written back with it would pass for the whole.
 */
export function table(entities: ClientEntity[], q: { fields?: string[]; withType: boolean; withVersion?: boolean; searchable: readonly string[]; max?: number }): Table {
  const held = new Set(entities.flatMap((e) => Object.keys(e.data ?? {}).filter((f) => e.data[f] !== null && e.data[f] !== undefined)));
  const head = ['id', ...(q.withType ? ['type'] : []), ...(q.withVersion ? ['version'] : []), 'title'];
  let picked: string[];
  let absent: string[] = [];
  if (q.fields) {
    const wanted = [...new Set(q.fields)].filter((f) => !head.includes(f));
    absent = wanted.filter((f) => !own.has(f) && !held.has(f));
    picked = wanted.filter((f) => !absent.includes(f));
  } else {
    const messages = entities.every((e) => e.type === 'core.message');
    // a structure goes whole or not at all: half of it would read as all of it
    const short = (f: string) => entities.every((e) => typeof e.data?.[f] !== 'object' || JSON.stringify(e.data[f] ?? null).length <= SHORT);
    const names = messages ? MESSAGE_FIELDS.filter((f) => held.has(f)) : fieldOrder([...held], q.searchable);
    picked = ['state', ...names.filter((f) => !own.has(f) && short(f)).slice(0, DEFAULT_FIELDS)];
  }
  const cols = [...head, ...picked];
  const rows = entities.map((e) => {
    let whole = true;
    const row = cols.map((f) => {
      const v = clean(valueOf(e, f));
      if (typeof v !== 'string') return q.max && v && typeof v === 'object' && JSON.stringify(v).length > q.max ? null : v;
      const shown = cut(v, q.max ?? (q.fields && f !== 'title' ? Infinity : SHORT));
      if (shown !== v) whole = false;
      return shown;
    });
    return whole || !q.withVersion ? row : row.map((v, n) => (cols[n] === 'version' ? null : v));
  });
  return { cols, rows, ...(absent.length && { absent }) };
}

/** Every account-like id in a value. */
export function idsOf(v: unknown, out = new Set<string>()): Set<string> {
  if (isUuid(v)) out.add(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) idsOf(x, out);
  return out;
}

/**
 * A result of any form within `max` characters: the largest arrays lose whole elements from the end, and the answer says how
 * many of how many are shown. Null — it does not fit even so.
 */
export function fit(result: unknown, max: number): { result: unknown; truncated?: { shown: number; total: number } } | null {
  let out = result;
  let note: { shown: number; total: number } | undefined;
  for (let i = 0; i < 12; i++) {
    const size = JSON.stringify(out ?? null).length;
    if (size <= max) return { result: out, ...(note && { truncated: note }) };
    let big: { path: string[]; list: unknown[]; size: number } | null = null;
    const walk = (v: unknown, path: string[]) => {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v) && v.length) {
        const s = JSON.stringify(v).length;
        if (!big || s > big.size) big = { path, list: v, size: s };
      }
      for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
    };
    walk(out, []);
    const b = big as { path: string[]; list: unknown[]; size: number } | null;
    if (!b) return null;
    const room = b.size - (size - max);
    let used = 2;
    let keep = 0;
    while (keep < b.list.length && (used += JSON.stringify(b.list[keep] ?? null).length + 1) <= room) keep++;
    if (keep === b.list.length) keep--;
    note ??= { shown: keep, total: b.list.length };
    const set = (v: unknown, [k, ...rest]: string[]): unknown => {
      if (k === undefined) return b.list.slice(0, keep);
      if (Array.isArray(v)) return v.map((x, j) => (String(j) === k ? set(x, rest) : x));
      return { ...(v as Record<string, unknown>), [k]: set((v as Record<string, unknown>)[k], rest) };
    };
    out = set(out, b.path);
  }
  return null;
}
