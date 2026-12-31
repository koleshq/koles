/**
 * Optimistic concurrency of entity writes (docs/concurrent-edits.md): a caller names the version its change was made from
 * (`expectedVersion`), and the write is refused with `version_conflict` (409) when a field it changes was changed since.
 *
 * Every entity remembers at which of its versions each field last changed (`core.entity.field_versions`), so two people who
 * edit different fields do not get in each other's way. `*` is the version of every field not listed: 1 for an entity made
 * since, for an older one its version when it was first written after the upgrade (what happened before is not known).
 * `@` is the version the record was written at: a release that does not keep it raises only the entity's own version, and
 * then what changed is not known either.
 */
import { isDeepStrictEqual } from 'node:util';

export type FieldVersions = Record<string, number>;

/** The version of an entity and of its fields before a transaction first wrote it. */
export interface Before {
  version: number;
  fields: FieldVersions;
}

/** The entity versions one transaction works with. Its own earlier writes are never a conflict for its later steps. */
export class TxVersions {
  readonly before = new Map<string, Before>();
  readonly now = new Map<string, number>();
}

/** What the running command expects of the object it names; `met` once a write of that object was checked. */
export interface Expectation {
  id: string;
  version: number;
  met: boolean;
}

interface Snapshot {
  title: string;
  data: Record<string, unknown>;
}

/** The fields of a snapshot as they are stored (jsonb): the title is one of them. */
const fieldsOf = (s: Snapshot): Record<string, unknown> => ({ title: s.title, ...(JSON.parse(JSON.stringify(s.data)) as Record<string, unknown>) });

/** The fields a write changes. */
export function changedFields(prev: Snapshot, next: Snapshot): string[] {
  const a = fieldsOf(prev);
  const b = fieldsOf(next);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => !isDeepStrictEqual(a[f], b[f]));
}

/** The record as far as it can be trusted: one of an older version than the entity's says nothing. */
const known = (fields: FieldVersions, version: number): FieldVersions => (fields['@'] === version ? fields : {});

/** `field_versions` after a write. `prev` — the row before it; null — a new entity. */
export function fieldVersionsAfter(prev: { version: number; field_versions: FieldVersions } | null, changed: readonly string[], version: number): FieldVersions {
  if (!prev) return { '*': version, '@': version };
  return { '*': prev.version, ...known(prev.field_versions, prev.version), ...Object.fromEntries(changed.map((f) => [f, version])), '@': version };
}

/** The fields known to have changed after `version`. */
export const changedSince = (b: Before, version: number) => Object.entries(known(b.fields, b.version)).flatMap(([f, v]) => (f !== '*' && f !== '@' && v > version ? [f] : []));

/**
 * The fields that stand in the way of a change made from version `expected`; null — nothing does. `whole` — the change is
 * of the object as a whole (its deletion, or a command that does not write its fields): anything newer stands in the way.
 */
export function conflictingFields(b: Before, expected: number, changed: readonly string[], whole: boolean): string[] | null {
  if (expected === b.version) return null;
  if (whole || expected > b.version) return changedSince(b, expected);
  const at = known(b.fields, b.version);
  const lost = changed.filter((f) => (at[f] ?? at['*'] ?? b.version) > expected);
  return lost.length ? lost : null;
}
