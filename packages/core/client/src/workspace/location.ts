/**
 * Addresses of tabs (ADR 0018 §7): a tab holds the path inside the space — `/m/tasks/p/WEB/list?q=x`, `/inbox`,
 * `/settings/members` — the same string the browser shows after the space prefix (`/acme`, `/p/alex`). A module's tab
 * reads it through `useModulePath()` (ADR 0017 §3, the contract unchanged): the shell hands each pane its own
 * `ModuleLocation`. The URL of the browser is the address of the focused pane.
 */

/** What a tab address points at: a module's subtree (`module` set) or a screen of the shell. */
export interface TabLocation {
  /** `tasks` for `/m/tasks/…`; null for a screen of the shell (`/inbox`). */
  module: string | null;
  /** Decoded segments after `/m/<module>` (a module) or of the whole path (a shell screen). */
  segments: string[];
  search: Record<string, string>;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Split an address into its path and its query string (`?…` or ''). */
export function splitAddress(path: string): { pathname: string; searchStr: string } {
  const cut = path.search(/[?#]/);
  const pathname = cut < 0 ? path : path.slice(0, cut);
  const searchStr = cut < 0 ? '' : path.slice(cut).replace(/#.*$/, '');
  return { pathname: pathname || '/', searchStr: searchStr === '?' ? '' : searchStr };
}

export function tabLocation(path: string): TabLocation {
  const { pathname, searchStr } = splitAddress(path);
  const all = pathname.split('/').filter(Boolean).map(decode);
  const search = Object.fromEntries(new URLSearchParams(searchStr.replace(/^\?/, '')));
  if (all[0] === 'm' && all[1]) return { module: all[1], segments: all.slice(2), search };
  return { module: null, segments: all, search };
}

/**
 * The address inside the space of a browser location, or null when it is not under the space's prefix (`/login`,
 * another space). `/acme` → `/`; trailing slashes go; the query is kept.
 */
export function addressOf(base: string, pathname: string, searchStr: string): string | null {
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null;
  const rest = pathname.slice(base.length).replace(/\/+$/, '') || '/';
  const q = searchStr && searchStr !== '?' ? (searchStr.startsWith('?') ? searchStr : `?${searchStr}`) : '';
  return `${rest}${q}`;
}

/** The browser URL of an address in the space `base`. */
export function hrefOf(base: string, address: string): string {
  const { pathname, searchStr } = splitAddress(address);
  return `${base}${pathname === '/' ? '' : pathname}${searchStr}`;
}

const trimSlash = (p: string) => p.replace(/\/+$/, '') || '/';

/** Two addresses mean the same place (trailing slashes and an empty query do not count). */
export function sameAddress(a: string, b: string): boolean {
  const x = splitAddress(a);
  const y = splitAddress(b);
  return trimSlash(x.pathname) === trimSlash(y.pathname) && x.searchStr === y.searchStr;
}
