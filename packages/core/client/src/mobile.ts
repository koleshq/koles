/**
 * The mobile shell's rules without a screen (ADR 0018 §7; plan § MB1, D37, D47; prototype `mobile/MobileApp.tsx` —
 * behaviour, not code): below 768 CSS px the shell is the phone's, switched live both ways; bottom tabs Inbox · <the
 * modules' tabs> · Search · You; a stack of screens above the tab. The shell (`apps/web/src/mobile/*`) draws; this file
 * decides — what a tab is, which tab an address belongs to, how Back / a link / a tab change move the stack, when a
 * finger's drag is a swipe, what a search result highlights. Pure, so it is tested without a browser.
 *
 * Addresses are the workspace's (`workspace/location.ts`): a path inside the space, `/inbox`, `/m/messenger/c/<id>`.
 */
import { useSyncExternalStore } from 'react';
import type { CollectedSlots } from './slots.ts';
import { sameAddress, splitAddress, tabLocation } from './workspace/location.ts';

/* ------------------------------------------------------------------ the switch */

/** The phone's shell below 768 CSS px (ADR 0018 §7): `max-width: 767px`. */
export const MOBILE_QUERY = '(max-width: 767px)';

/** Whether the window is a phone's now; follows the window live (no reload), both ways. */
export function useIsMobile(query: string = MOBILE_QUERY): boolean {
  return useSyncExternalStore(
    (on) => {
      if (typeof matchMedia === 'undefined') return () => undefined;
      const mq = matchMedia(query);
      mq.addEventListener('change', on);
      return () => mq.removeEventListener('change', on);
    },
    () => (typeof matchMedia === 'undefined' ? false : matchMedia(query).matches),
    () => false,
  );
}

/**
 * How much of the window's bottom the on-screen keyboard covers now (CSS px, 0 without one): the layout viewport's height
 * less the visual viewport's (`visualViewport` — a phone's keyboard shrinks only the visual one, so `100dvh` does not see
 * it). A screen with a composer at its bottom pads itself by it so the composer stays above the keyboard (MB2).
 */
export function keyboardInset(win: { innerHeight: number; visualViewport?: { height: number; offsetTop: number } | null }): number {
  const vv = win.visualViewport;
  if (!vv) return 0;
  const covered = Math.round(win.innerHeight - vv.height - vv.offsetTop);
  // a pinch-zoom or a browser bar's jitter is not a keyboard
  return covered > 80 ? covered : 0;
}

/** `keyboardInset` of this window, live (resize / scroll of the visual viewport). */
export function useKeyboardInset(): number {
  return useSyncExternalStore(
    (on) => {
      const vv = typeof window === 'undefined' ? undefined : window.visualViewport;
      if (!vv) return () => undefined;
      vv.addEventListener('resize', on);
      vv.addEventListener('scroll', on);
      return () => {
        vv.removeEventListener('resize', on);
        vv.removeEventListener('scroll', on);
      };
    },
    () => (typeof window === 'undefined' ? 0 : keyboardInset(window)),
    () => 0,
  );
}

/* ------------------------------------------------------------------ tabs */

/** A bottom tab: the shell's (`inbox`, `search`, `you`) or a module's (its name), and the address of its root. */
export interface MobileTabDef {
  key: string;
  /** The address the tab's root stands at (the URL while it is shown): `/inbox`, `/m/messenger`, `/search`, `/you`. */
  root: string;
  /** The module whose `mobile.tab` it is. */
  module?: string;
}

/** The shell's addresses that belong to You (the profile, the space's settings, the developer screens). */
const YOU_SCREENS = new Set(['people', 'settings', 'dev']);

/**
 * The tabs in their order (D47): Inbox · the modules' tabs by `order` (ties — the modules' order) · Search · You. In a
 * personal space the messenger is off (D37), so the second tab is Tasks.
 */
export function mobileTabs(mobile: CollectedSlots['mobile']): MobileTabDef[] {
  const mods = mobile
    .flatMap((x, i) => (x.slot.tab ? [{ module: x.module, order: x.slot.tab.order ?? 100, i }] : []))
    .toSorted((a, b) => a.order - b.order || a.i - b.i)
    .map((x) => ({ key: x.module, root: `/m/${x.module}`, module: x.module }));
  return [{ key: 'inbox', root: '/inbox' }, ...mods, { key: 'search', root: '/search' }, { key: 'you', root: '/you' }];
}

const pathOf = (address: string) => splitAddress(address).pathname.replace(/\/+$/, '') || '/';

/** The tab whose root `address` is (its query aside), if any. */
export function rootTab(address: string, tabs: readonly MobileTabDef[]): MobileTabDef | undefined {
  const p = pathOf(address);
  return tabs.find((t) => t.root === p);
}

/** The tab an address belongs to: its module's, You for the profile and settings, otherwise the first. */
export function tabOf(address: string, tabs: readonly MobileTabDef[]): string {
  const root = rootTab(address, tabs);
  if (root) return root.key;
  const loc = tabLocation(address);
  if (loc.module && tabs.some((t) => t.module === loc.module)) return loc.module;
  if (!loc.module && YOU_SCREENS.has(loc.segments[0] ?? '') && tabs.some((t) => t.key === 'you')) return 'you';
  return tabs[0]?.key ?? 'inbox';
}

/* ------------------------------------------------------------------ the stack */

/** Where the phone is: a tab, and the screens opened above it (addresses, the top last). */
export interface MobileNav {
  tab: string;
  stack: string[];
}

/** How deep the stack goes; the oldest screens fall off below it. */
export const MOBILE_STACK_MAX = 30;

/** The address on screen: the top of the stack, or the tab's root. */
export function topOf(nav: MobileNav, tabs: readonly MobileTabDef[]): string {
  return nav.stack.at(-1) ?? tabs.find((t) => t.key === nav.tab)?.root ?? tabs[0]?.root ?? '/inbox';
}

/** The phone opened at an address (a link, a reload, the switch from the desktop): a tab's root, or a screen on its tab. */
export function navFrom(address: string, tabs: readonly MobileTabDef[]): MobileNav {
  if (pathOf(address) === '/') return { tab: tabs[0]?.key ?? 'inbox', stack: [] };
  const root = rootTab(address, tabs);
  if (root) return { tab: root.key, stack: [] };
  return { tab: tabOf(address, tabs), stack: [address] };
}

/** A link followed (a new history entry): a tab's root switches to that tab; anything else opens above the current screen. */
export function pushNav(nav: MobileNav, address: string, tabs: readonly MobileTabDef[]): MobileNav {
  if (sameAddress(address, topOf(nav, tabs))) return nav;
  const root = rootTab(address, tabs);
  if (root) return { tab: root.key, stack: [] };
  return { tab: nav.tab, stack: [...nav.stack, address].slice(-MOBILE_STACK_MAX) };
}

/** The screen on top rewrote its address (a redirect, a filter): the top is replaced, not stacked. */
export function replaceNav(nav: MobileNav, address: string, tabs: readonly MobileTabDef[]): MobileNav {
  if (sameAddress(address, topOf(nav, tabs))) return nav;
  const root = rootTab(address, tabs);
  if (root) return { tab: root.key, stack: [] };
  return { tab: nav.tab, stack: [...nav.stack.slice(0, -1), address] };
}

/** Back from the screen on top (nothing to go back to at a tab's root). */
export function popNav(nav: MobileNav): MobileNav {
  return nav.stack.length ? { tab: nav.tab, stack: nav.stack.slice(0, -1) } : nav;
}

/** A tab pressed: its root, the stack cleared (the tab bar shows only at a root). */
export function selectTab(key: string): MobileNav {
  return { tab: key, stack: [] };
}

/* ------------------------------------------------------------------ swipes (prototype `MobileApp.tsx:514-570`) */

/** How far a row moves before it is a swipe that acts (CSS px). */
export const SWIPE_THRESHOLD_PX = 90;
/** How far a press moves before its axis is decided: along the row — a swipe, across — the list's scroll. */
export const SWIPE_LOCK_PX = 8;

/** The axis of a drag once it has moved `SWIPE_LOCK_PX` (null — not yet). */
export function swipeAxis(dx: number, dy: number, lock: number = SWIPE_LOCK_PX): 'x' | 'y' | null {
  if (Math.abs(dx) <= lock && Math.abs(dy) <= lock) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}

/**
 * What a row swiped by `dx` does when released: `left` (it moved left — the action on its right edge), `right`, or nothing
 * (it springs back) — below the threshold, or towards a side without an action.
 */
export function swipeOutcome(dx: number, sides: { left: boolean; right: boolean }, threshold: number = SWIPE_THRESHOLD_PX): 'left' | 'right' | null {
  if (dx <= -threshold && sides.left) return 'left';
  if (dx >= threshold && sides.right) return 'right';
  return null;
}

/** How far a row follows the finger towards a side without an action: a quarter, so it is felt, not done. */
export const swipeResist = (dx: number, sides: { left: boolean; right: boolean }) => ((dx < 0 && !sides.left) || (dx > 0 && !sides.right) ? dx / 4 : dx);

/* ------------------------------------------------------------------ search highlight (prototype `MobileApp.tsx:614`) */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The words of a query, longest first (so `plan` does not cut `planning` short). */
export function queryTerms(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))].toSorted((a, b) => b.length - a.length);
}

/** A text cut into pieces, the matches of the query's words marked (case-insensitive). */
export function highlightParts(text: string, q: string): Array<{ text: string; hit: boolean }> {
  const terms = queryTerms(q);
  if (!terms.length || !text) return text ? [{ text, hit: false }] : [];
  const re = new RegExp(terms.map(escape).join('|'), 'gi');
  const out: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), hit: false });
    out.push({ text: m[0], hit: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

/**
 * The part of a long text that keeps its first match in view of a two-line clamp: from a word a little before it, with
 * `…` (the whole text when the match is near the start or absent).
 */
export function aroundMatch(text: string, q: string, lead = 60): string {
  const terms = queryTerms(q);
  const lower = text.toLowerCase();
  const i = Math.min(...terms.map((t) => lower.indexOf(t)).filter((x) => x >= 0));
  if (!Number.isFinite(i) || i <= lead) return text;
  const from = text.lastIndexOf(' ', i - 30) + 1;
  return `…${text.slice(from)}`;
}
