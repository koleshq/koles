/**
 * What MCP does with the JSON Schemas of commands and queries: cuts the fields nobody may reach through a token (D63), checks
 * an input against what is left before the module sees it, and builds an example. A field that was cut and a field that never
 * existed are refused with the same words.
 */
export type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function lean(v: unknown, names: boolean): unknown {
  if (Array.isArray(v)) return v.map((x) => lean(x, false));
  if (!isObject(v)) return v;
  return Object.fromEntries(
    Object.entries(v).flatMap(([key, x]) => {
      if (names) return [[key, lean(x, false)]];
      if (key === '$schema' || (key === 'pattern' && v.format) || ((key === 'maximum' || key === 'minimum') && Math.abs(x as number) === Number.MAX_SAFE_INTEGER)) return [];
      if (key === 'enum' || key === 'const' || key === 'default' || key === 'examples') return [[key, x]];
      return [[key, lean(x, key === 'properties' || key === '$defs')]];
    }),
  );
}
/** Without what costs a model tokens and tells it nothing: the dialect, the regular expression of a known format, the range of a safe integer. */
export const compact = (schema: unknown): Json => lean(schema, false) as Json;

/** The schema without `closed` field names, at any depth; null — it cannot be filled without one of them. */
export function prune(schema: unknown, closed: ReadonlySet<string>): Json | null {
  if (!closed.size) return isObject(schema) ? schema : {};
  let possible = true;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isObject(v)) return v;
    const out: Json = {};
    for (const [key, x] of Object.entries(v)) {
      if (key === 'properties' && isObject(x)) out[key] = Object.fromEntries(Object.entries(x).flatMap(([n, s]) => (closed.has(n) ? [] : [[n, walk(s)]])));
      else if (key === 'required' && Array.isArray(x)) {
        if (x.some((n) => closed.has(n as string))) possible = false;
        out[key] = x;
      } else if (key === 'enum' || key === 'const' || key === 'default' || key === 'examples') out[key] = strip(x, closed);
      else out[key] = walk(x);
    }
    return out;
  };
  const out = walk(schema) as Json;
  return possible ? out : null;
}

/** A value without the keys in `closed`, at any depth. */
export function strip(v: unknown, closed: ReadonlySet<string>): unknown {
  if (!closed.size || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => strip(x, closed));
  return Object.fromEntries(Object.entries(v).flatMap(([key, x]) => (closed.has(key) ? [] : [[key, strip(x, closed)]])));
}

const ref = (root: Json, s: unknown): unknown => {
  let cur = s;
  for (let i = 0; i < 20 && isObject(cur) && typeof cur.$ref === 'string' && cur.$ref.startsWith('#'); i++) {
    const path = cur.$ref.slice(1).split('/').filter(Boolean);
    cur = path.reduce<unknown>((at, p) => (isObject(at) ? at[p.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined), root);
  }
  return cur;
};

const alternatives = (s: unknown): unknown[] | null => (isObject(s) ? ((s.anyOf ?? s.oneOf) as unknown[] | undefined) ?? null : null);

/** The first key of `value` the schema does not know, as a path; null — it knows them all. */
export function unknownKey(root: Json, value: unknown, closed: ReadonlySet<string>): string | null {
  const walk = (schema: unknown, v: unknown, at: string, depth: number): string | null => {
    if (v === null || typeof v !== 'object' || depth > 40) return null;
    const s = ref(root, schema);
    const inside = (k: string) => (at ? `${at}.${k}` : k);
    if (Array.isArray(v)) {
      const items = isObject(s) ? s.items : undefined;
      const prefix = isObject(s) && Array.isArray(s.prefixItems) ? s.prefixItems : [];
      const alt = alternatives(s);
      if (alt) return best(alt, (x) => walk(x, v, at, depth + 1));
      for (const [i, x] of v.entries()) {
        const bad = walk(prefix[i] ?? items ?? {}, x, `${at}[${i}]`, depth + 1);
        if (bad) return bad;
      }
      return null;
    }
    const alt = alternatives(s);
    if (alt) return best(alt, (x) => walk(x, v, at, depth + 1));
    const parts = isObject(s) && Array.isArray(s.allOf) ? [s, ...s.allOf.map((x) => ref(root, x))] : [s];
    const objects = parts.filter(isObject).filter((x) => isObject(x.properties) || x.additionalProperties !== undefined);
    for (const [k, x] of Object.entries(v)) {
      if (closed.has(k)) return inside(k);
      if (!objects.length) {
        const bad = walk({}, x, inside(k), depth + 1);
        if (bad) return bad;
        continue;
      }
      const own = objects.map((o) => (isObject(o.properties) && Object.hasOwn(o.properties, k) ? o.properties[k] : undefined)).find((o) => o !== undefined);
      const rest = objects.map((o) => o.additionalProperties).find((o) => o !== undefined && o !== false);
      if (own === undefined && rest === undefined) return inside(k);
      const bad = walk(own ?? (rest === true ? {} : rest), x, inside(k), depth + 1);
      if (bad) return bad;
    }
    return null;
  };
  const best = (alts: unknown[], check: (s: unknown) => string | null): string | null => {
    let first: string | null = null;
    // an alternative of another kind (null, a string) says nothing about an object's keys
    for (const a of alts.filter((x) => { const s = ref(root, x); return !isObject(s) || !['null', 'string', 'number', 'integer', 'boolean'].includes(s.type as string); })) {
      const bad = check(a);
      if (!bad) return null;
      first ??= bad;
    }
    return first;
  };
  return walk(root, value, '', 0);
}

/** The smallest input that fills what the schema requires. */
export function exampleOf(root: Json): unknown {
  const make = (schema: unknown, name: string, depth: number): unknown => {
    const s = ref(root, schema);
    if (!isObject(s) || depth > 12) return {};
    if (s.default !== undefined) return s.default;
    if (s.const !== undefined) return s.const;
    if (Array.isArray(s.enum)) return s.enum[0];
    const alt = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
    if (alt?.length) return make(alt[0], name, depth + 1);
    if (Array.isArray(s.allOf)) return Object.assign({}, ...s.allOf.map((x) => make(x, name, depth + 1)));
    const type = Array.isArray(s.type) ? s.type[0] : s.type;
    if (type === 'object') return Object.fromEntries(((s.required as string[] | undefined) ?? []).map((n) => [n, make((s.properties as Json | undefined)?.[n], n, depth + 1)]));
    if (type === 'array') return Array.from({ length: Number(s.minItems ?? 0) }, () => make(s.items ?? {}, name, depth + 1));
    if (type === 'integer' || type === 'number') return Math.max(Number(s.minimum ?? 0), typeof s.exclusiveMinimum === 'number' ? s.exclusiveMinimum + 1 : 0);
    if (type === 'boolean') return true;
    if (type === 'null') return null;
    if (type !== 'string') return {};
    if (s.format === 'uuid') return '0b9f5a51-6d0c-4c5e-9f0e-2f6f0c1d7a10';
    if (s.format === 'date') return '2027-01-15';
    if (s.format === 'date-time') return '2027-01-15T09:00:00Z';
    if (s.format === 'email') return 'alex@example.com';
    return name.padEnd(Number(s.minLength ?? 0), '-').slice(0, Number(s.maxLength ?? 200));
  };
  return make(root, 'text', 0);
}
