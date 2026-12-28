/**
 * Complete snapshots (K6, ADR 0014 §3 / ADR 0018 §5): the server cuts a field a reader may not read — the key is absent, not
 * empty — and an admin may make ANY field of a module's type non-public. A module's client therefore never trusts a key of
 * `data` to be there: it reads its entities through its table of neutral defaults (an empty description, no date, no
 * list), and asks `hiddenKeys` which of them the server withheld (a screen shows nothing for those, never an editor that
 * would overwrite the hidden value).
 *
 * Pure and cached per entity object (the store makes a new object on every change), so memoised screens keep their
 * identities. Core types are never cut (the core refuses to override them) and need no table.
 */

/** Neutral values per entity type: every key of the type's snapshot, `type` → `field` → value. */
export type SnapshotDefaults = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

interface Snap {
  type: string;
  data: Record<string, unknown>;
}

const completed = new WeakMap<object, { defaults: SnapshotDefaults; value: object }>();
const withheld = new WeakMap<object, readonly string[]>();
const NONE: readonly string[] = Object.freeze([]);

/** A fresh copy of a default (lists and records are never shared between snapshots). */
const fresh = (v: unknown): unknown => (v !== null && typeof v === 'object' ? structuredClone(v) : v);

/**
 * The entity with every key of its type present: the ones the server withheld take the type's neutral value. The same
 * object when nothing is missing (or the type has no table). Remember which keys were filled: `hiddenKeys`.
 */
export function complete<E extends Snap>(e: E, defaults: SnapshotDefaults): E {
  const table = defaults[e.type];
  if (!table || !e.data) return e;
  const hit = completed.get(e);
  if (hit && hit.defaults === defaults) return hit.value as E;
  const missing = Object.keys(table).filter((k) => !Object.hasOwn(e.data, k));
  let value: E = e;
  if (missing.length) {
    const data: Record<string, unknown> = { ...e.data };
    for (const k of missing) data[k] = fresh(table[k]);
    value = { ...e, data };
    withheld.set(value, missing);
    withheld.set(data, missing);
  }
  completed.set(e, { defaults, value });
  return value;
}

/** `complete(e).data` typed as the module's snapshot. */
// Caller-declared data shape over the untyped store — the type parameter is the API.
// eslint-disable-next-line typescript/no-unnecessary-type-parameters
export function completeData<D>(e: Snap, defaults: SnapshotDefaults): D {
  return complete(e, defaults).data as D;
}

/**
 * The keys the server withheld from this snapshot (filled by `complete`) — of a completed entity, its `data`, or an object
 * a module built from them and registered with `markHidden`. Empty when everything is there.
 */
export function hiddenKeys(x: object | null | undefined): readonly string[] {
  return (x && withheld.get(x)) || NONE;
}

/** Carry the withheld keys of a completed snapshot over to an object built from it (a module's flattened view). */
export function markHidden<T extends object>(target: T, from: object): T {
  const keys = withheld.get(from);
  if (keys) withheld.set(target, keys);
  return target;
}
