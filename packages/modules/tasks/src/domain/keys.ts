/**
 * Human keys (C4, ADR 0013 §4): KEY-N inside a project, T-N without one. The internal id never changes; the key changes
 * when a task moves to another project and the old one stays an alias. Prototype tasks/model.ts:79-97.
 */

/** Key prefix of tasks without a project. */
export const LOOSE_KEY = 'T';
export const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,5}$/;

export const formatKey = (prefix: string, n: number) => `${prefix}-${n}`;

export function parseKey(key: string): { prefix: string; n: number } | null {
  const m = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(key.trim().toUpperCase());
  return m ? { prefix: m[1]!, n: Number(m[2]) } : null;
}

export const keyPrefix = (projectKey: string | null | undefined) => projectKey ?? LOOSE_KEY;

/** An old key of this task under `prefix` — moving back to a project gives the task its old key again. */
export function aliasFor(aliases: ReadonlyArray<string>, prefix: string): string | undefined {
  return aliases.find((a) => parseKey(a)?.prefix === prefix);
}

export const isProjectKey = (key: string) => PROJECT_KEY.test(key) && key !== LOOSE_KEY;

/** The longest number a suggested key ends with: a key is at most six characters, the first of them a letter. */
const MAX_SUFFIX = 99_999;

/**
 * A key for a new project from its name: initials (2–4 letters), numbered when taken (prototype store.ts createProject).
 * Null when every numbered key is taken too — the search is finite whatever the space holds.
 */
export function suggestProjectKey(name: string, taken: ReadonlySet<string>): string | null {
  const words = name.replace(/[^a-zA-Z ]/g, ' ').split(/\s+/).filter(Boolean);
  let key = (words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '')).toUpperCase().slice(0, 4);
  if (key.length < 2) key = name.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
  if (key.length < 2) key = 'PRJ';
  const base = key;
  for (let n = 2; taken.has(key) || !isProjectKey(key); n++) {
    if (n > MAX_SUFFIX) return null;
    const suffix = String(n);
    key = `${base.slice(0, Math.min(3, 6 - suffix.length))}${suffix}`;
  }
  return key;
}
