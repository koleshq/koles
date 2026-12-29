/** Release versions: only an exact one is ever installed — a moving tag cannot be rolled back to, or told apart. */
import { KOLES_VERSION } from '@koles/core/version';
import { Fail } from './run.ts';

/** The release this kolesctl belongs to. */
export const VERSION = `v${KOLES_VERSION}`;

const FORM = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function checkVersion(v: string): string {
  const named = /^\d/.test(v) ? `v${v}` : v;
  if (!FORM.test(named)) throw new Fail(`--version takes one release, such as ${VERSION}; got ${JSON.stringify(v)} (latest is not a version)`, 2);
  return named;
}

/** Negative when `a` is older. A pre-release is older than its release; two pre-releases are compared part by part. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [FORM.exec(a), FORM.exec(b)];
  if (!x || !y) throw new Fail(`cannot compare versions ${a} and ${b}`);
  for (const i of [1, 2, 3]) if (x[i] !== y[i]) return Number(x[i]) - Number(y[i]);
  if (x[4] === y[4]) return 0;
  if (!x[4] || !y[4]) return x[4] ? -1 : 1;
  return x[4].localeCompare(y[4], 'en', { numeric: true });
}
