/**
 * Module routes (ADR 0017 §3): the shell hands a module its whole subtree `/<space>/m/<module>/…` and knows nothing
 * about it; the module reads and changes its **subpath** through `useModulePath()` — never through the router itself
 * (module packages may not import `@tanstack/react-router`, `scripts/check-boundaries.ts`). The shell provides the
 * location (`ModuleLocationProvider`); this file does not depend on any router.
 */
import { createContext, useContext, useMemo } from 'react';

/** What the shell tells a module's screen about the URL. */
export interface ModuleLocation {
  /** The module's URL prefix: `/acme/m/tasks`, `/p/alex/m/messenger`. */
  base: string;
  /** The current path (`/acme/m/tasks/task/KOL-12`) and query string (`?x=1` or ''). */
  pathname: string;
  searchStr: string;
  /** Go to a full URL inside the app (the shell's router). */
  go: (href: string, opts?: { replace?: boolean }) => void;
}

export interface ModulePath {
  /** The decoded subpath: `/m/tasks/task/KOL-12` → `['task', 'KOL-12']`; the module's root → `[]`. */
  segments: string[];
  /** The query parameters of the subpath (the last value of a repeated key). */
  search: Record<string, string>;
  /** Go to a path inside the module (`'task/KOL-12'`, `'today?sort=due'`, `''` = the root); `replace` rewrites history. */
  navigate(sub: string, opts?: { replace?: boolean }): void;
  /** The full URL of a subpath — for links and “open in a new tab”. */
  href(sub: string): string;
}

/** `navigate` / `href` for a subpath that tries to leave the module (`..`, an absolute URL). */
export class ModulePathError extends Error {}

/**
 * The full URL of `sub` under `base`. `sub` is a path inside the module, optionally with `?query`; a leading `/` means
 * the module's root, not the site's. `.`/`..` segments, a scheme, `//host` and backslashes are refused: a module can not
 * leave its subtree. Segments are encoded, so `href('t/a b')` round-trips to `segments ['t', 'a b']`.
 */
export function moduleHref(base: string, sub: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(sub) || sub.startsWith('//') || sub.includes('\\')) throw new ModulePathError(`not a path inside the module: ${sub}`);
  const cut = sub.search(/[?#]/);
  const path = cut < 0 ? sub : sub.slice(0, cut);
  const query = cut < 0 ? '' : sub.slice(cut).replace(/#.*$/, '');
  const segments = path.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) throw new ModulePathError(`not a path inside the module: ${sub}`);
  const q = query.startsWith('?') ? new URLSearchParams(query.slice(1)).toString() : '';
  return `${base}${segments.map((s) => `/${encodeURIComponent(s)}`).join('')}${q ? `?${q}` : ''}`;
}

/** The subpath of `pathname` under `base` and the query of `searchStr` (null when the path is not under `base`). */
export function parseModulePath(base: string, pathname: string, searchStr: string): Pick<ModulePath, 'segments' | 'search'> | null {
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const segments = pathname
    .slice(base.length)
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  return { segments, search: Object.fromEntries(new URLSearchParams(searchStr.replace(/^\?/, ''))) };
}

const ModuleLocationCtx = createContext<ModuleLocation | null>(null);
/** The shell wraps each module's screen in this. */
export const ModuleLocationProvider = ModuleLocationCtx.Provider;

/** The module's subpath, its query and navigation inside the module (ADR 0017 §3). Inside a module's screen or its `background`. */
export function useModulePath(): ModulePath {
  const loc = useContext(ModuleLocationCtx);
  if (!loc) throw new Error('useModulePath() is only available inside a module screen or its background');
  const { base, pathname, searchStr, go } = loc;
  return useMemo(() => {
    const parsed = parseModulePath(base, pathname, searchStr) ?? { segments: [], search: {} };
    return {
      ...parsed,
      navigate: (sub, opts) => go(moduleHref(base, sub), opts),
      href: (sub) => moduleHref(base, sub),
    };
  }, [base, pathname, searchStr, go]);
}
