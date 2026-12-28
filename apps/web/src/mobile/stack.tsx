/**
 * The phone's navigation (MB1, ADR 0018 §7; prototype `mobile/MobileApp.tsx:173-259` — behaviour): a tab, and a stack of
 * screens opened above it — a channel, a thread, a task, a profile. The URL is the address on screen (the top of the stack,
 * or the tab's root), so a link opened anywhere — a row, a search hit, a module's own `navigate` — is a new history entry
 * and lands on the stack; the browser's Back pops it; the header's ‹ and a swipe from the left edge do the same. A tab
 * change rewrites the entry (tabs are not history: the tab bar shows only at a root).
 *
 * Which entry holds which stack is kept per browser tab (sessionStorage, by the router's history key), so Back / Forward
 * restore the stack exactly; an entry without one (made on the desktop) opens as `navFrom` says. The rules themselves —
 * `pushNav`, `replaceNav`, `popNav`, `navFrom` — are the core client's (`mobile.ts`, tested there).
 *
 * The address on the phone is also the focused pane's of the desktop workspace (`Workspace.setFocusedPath`): narrowing
 * the window keeps what is open, widening it opens the desktop at the same place (Search and You aside — the desktop's own).
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import {
  ModuleLocationProvider,
  SWIPE_THRESHOLD_PX,
  SlotBoundary,
  addressOf,
  capturePointer,
  hrefOf,
  navFrom,
  popNav,
  pushNav,
  replaceNav,
  rootTab,
  sameAddress,
  selectTab as selectTabNav,
  splitAddress,
  swipeAxis,
  tabLocation,
  topOf,
  useSlots,
  type ClientModule,
  type MobileNav,
  type MobileTabDef,
  type ModuleLocation,
  type Workspace,
} from '@koles/client';
import { PaneAddressProvider, shellScreenAt, usePaneAddress, useTitleOf, type ShellScreens } from '../workspace.tsx';

export interface MobileNavApi {
  base: string;
  tabs: MobileTabDef[];
  /** The tab shown (a tab gone with its module falls back to the first). */
  tab: string;
  stack: string[];
  /** The address on screen. */
  top: string;
  /** Open an address above the current screen (a new history entry). */
  open: (address: string) => void;
  /** Back from the screen on top: the browser's Back when the entry below is this app's, otherwise a pop in place. */
  back: () => void;
  selectTab: (key: string) => void;
  /** The space switcher's bottom sheet (long-press You, You → Switch). */
  sheet: boolean;
  setSheet: (open: boolean) => void;
}

const NavCtx = createContext<MobileNavApi | null>(null);

/** The phone's navigation; null outside the mobile shell (Search and You are desktop screens too). */
export function useMobileNav(): MobileNavApi | null {
  return useContext(NavCtx);
}

interface Tag {
  nav: MobileNav;
  /** The entry was pushed from inside the app: Back goes to an entry of the app. */
  pushed: boolean;
}

/** Which stack each history entry holds (the router's key → the stack), in this browser tab. */
function historyTags(base: string) {
  const key = `koles:mobile-history:${base}`;
  let map: Record<string, Tag> = {};
  try {
    map = JSON.parse(sessionStorage.getItem(key) ?? '{}') as Record<string, Tag>;
  } catch {
    map = {};
  }
  return {
    get: (k: string | undefined): Tag | undefined => (k ? map[k] : undefined),
    set(k: string | undefined, tag: Tag) {
      if (!k) return;
      map[k] = tag;
      const keys = Object.keys(map);
      if (keys.length > 300) for (const x of keys.slice(0, keys.length - 300)) delete map[x];
      try {
        sessionStorage.setItem(key, JSON.stringify(map));
      } catch {
        // full or refused: Back falls back to `navFrom`
      }
    },
  };
}

const keyOf = (state: { __TSR_key?: string; key?: string }) => state.__TSR_key ?? state.key;
const sameNav = (a: MobileNav, b: MobileNav) => a.tab === b.tab && a.stack.length === b.stack.length && a.stack.every((x, i) => x === b.stack[i]);

export function MobileNavProvider({ base, tabs, ws, children }: { base: string; tabs: MobileTabDef[]; ws: Workspace; children: ReactNode }) {
  const router = useRouter();
  const tags = useMemo(() => historyTags(base), [base]);
  const here = useCallback(() => {
    const l = router.history.location;
    return { address: addressOf(base, l.pathname, l.search) ?? '/', key: keyOf(l.state) };
  }, [router, base]);
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  const [nav, setNavState] = useState<MobileNav>(() => {
    const h = here();
    const t = tags.get(h.key);
    return t && sameAddress(topOf(t.nav, tabs), h.address) ? t.nav : navFrom(h.address, tabs);
  });
  const navRef = useRef(nav);
  const keyRef = useRef(here().key);
  const pending = useRef<MobileNav | null>(null);
  const [sheet, setSheet] = useState(false);

  const setNav = useCallback((next: MobileNav) => {
    navRef.current = next;
    setNavState(next);
  }, []);

  useEffect(() => {
    const h = here();
    keyRef.current = h.key;
    const want = topOf(navRef.current, tabsRef.current);
    // the URL says what is on screen (the space's root `/acme` → the first tab's root)
    if (!sameAddress(h.address, want)) {
      pending.current = navRef.current;
      void router.navigate({ href: hrefOf(base, want), replace: true });
    } else tags.set(h.key, { nav: navRef.current, pushed: tags.get(h.key)?.pushed ?? false });
    return router.history.subscribe(({ location: l, action }) => {
      const address = addressOf(base, l.pathname, l.search);
      if (address === null) return; // left the space
      const key = keyOf(l.state);
      const prevKey = keyRef.current;
      keyRef.current = key;
      const cur = navRef.current;
      const list = tabsRef.current;
      let next: MobileNav;
      let pushed: boolean;
      if (action.type === 'PUSH') {
        next = pending.current ?? pushNav(cur, address, list);
        pushed = true;
      } else if (action.type === 'REPLACE') {
        next = pending.current ?? replaceNav(cur, address, list);
        pushed = tags.get(prevKey)?.pushed ?? false;
      } else {
        const t = tags.get(key);
        next = t && sameAddress(topOf(t.nav, list), address) ? t.nav : navFrom(address, list);
        pushed = t?.pushed ?? false;
      }
      pending.current = null;
      tags.set(key, { nav: next, pushed });
      if (!sameNav(next, cur)) setNav(next);
    });
  }, [router, base, tags, here, setNav]);

  // a tab gone with its module (switched off): the first tab
  const tab = tabs.some((t) => t.key === nav.tab) ? nav.tab : (tabs[0]?.key ?? 'inbox');
  const shown = useMemo<MobileNav>(() => (tab === nav.tab ? nav : { tab, stack: nav.stack }), [nav, tab]);
  const top = topOf(shown, tabs);

  // the desktop's focused pane follows (Search and You are the phone's own places)
  useEffect(() => {
    const root = rootTab(top, tabs);
    if (root?.key === 'search' || root?.key === 'you') return;
    ws.setFocusedPath(top);
  }, [top, tabs, ws]);

  /** Move to `next`: through the router (so the URL says it), or in place when the URL already does. */
  const go = useCallback(
    (next: MobileNav, replace: boolean) => {
      const address = topOf(next, tabsRef.current);
      const h = here();
      if (sameAddress(address, h.address)) {
        tags.set(h.key, { nav: next, pushed: tags.get(h.key)?.pushed ?? false });
        setNav(next);
        return;
      }
      pending.current = next;
      void router.navigate({ href: hrefOf(base, address), replace });
    },
    [here, tags, setNav, router, base],
  );

  const api = useMemo<MobileNavApi>(
    () => ({
      base,
      tabs,
      tab,
      stack: shown.stack,
      top,
      open: (address) => void router.navigate({ href: hrefOf(base, address) }),
      back: () => {
        const cur = navRef.current;
        if (!cur.stack.length) return;
        if (tags.get(keyRef.current)?.pushed) return router.history.back();
        go(popNav(cur), true);
      },
      selectTab: (key) => {
        const next = selectTabNav(key);
        if (!sameNav(next, navRef.current)) go(next, true);
      },
      sheet,
      setSheet,
    }),
    [base, tabs, tab, shown.stack, top, router, tags, go, sheet],
  );
  return <NavCtx.Provider value={api}>{children}</NavCtx.Provider>;
}

/**
 * Open an address of the space: on the phone — above the current screen; on the desktop — in the pane the screen is in
 * (Search and You are shell screens there too).
 */
export function useOpenAddress(base: string): (address: string) => void {
  const nav = useMobileNav();
  const pane = usePaneAddress();
  const router = useRouter();
  return useCallback(
    (address: string) => {
      if (nav) nav.open(address);
      else if (pane) pane.go(address);
      else void router.navigate({ href: hrefOf(base, address) });
    },
    [nav, pane, router, base],
  );
}

/* ------------------------------------------------------------------ what an address shows */

/** A module's `useModulePath()` at an address (its root for a tab, a screen on the stack); a link goes through the router. */
export function ModuleAt({ base, module, address, children }: { base: string; module: string; address: string; children: ReactNode }) {
  const router = useRouter();
  const go = useCallback<ModuleLocation['go']>((href, opts) => void router.navigate({ href, replace: opts?.replace }), [router]);
  const { pathname, searchStr } = splitAddress(address);
  const value = useMemo<ModuleLocation>(() => ({ base: `${base}/m/${module}`, pathname: `${base}${pathname}`, searchStr, go }), [base, module, pathname, searchStr, go]);
  return <ModuleLocationProvider value={value}>{children}</ModuleLocationProvider>;
}

/** What an address shows on the phone: the module's own phone screen for it (`mobile.screens`) or its `View`; a shell screen. */
function AddressView({ address, base, modules, screens }: { address: string; base: string; modules: Record<string, ClientModule>; screens: ShellScreens }) {
  const loc = tabLocation(address);
  const { slots } = useSlots();
  const router = useRouter();
  const paneGo = useCallback((a: string, opts?: { replace?: boolean }) => void router.navigate({ href: hrefOf(base, a), replace: opts?.replace }), [router, base]);
  if (loc.module) {
    const m = modules[loc.module];
    if (!m) return <Nothing text={`Module “${loc.module}” is not enabled in this space.`} />;
    let screen: ComponentType = m.View;
    try {
      screen = slots.mobile.find((x) => x.module === m.name)?.slot.screens?.(loc.segments) ?? m.View;
    } catch (e) {
      console.error(`the mobile slot of module “${m.name}” failed`, e);
    }
    return (
      <ModuleAt base={base} module={m.name} address={address}>
        <SlotBoundary slot="mobile" module={m.name}>
          {createElement(screen)}
        </SlotBoundary>
      </ModuleAt>
    );
  }
  return <PaneAddressProvider value={{ segments: loc.segments, go: paneGo }}>{shellScreenAt(screens, loc.segments) ?? <Nothing text={`Nothing at “${address}” in this space.`} />}</PaneAddressProvider>;
}

function Nothing({ text }: { text: string }) {
  return <div className="p-6 text-sm text-muted">{text}</div>;
}

/** How near the left edge a press starts the swipe back (CSS px). */
const EDGE_PX = 24;

/** A screen on the stack: ‹ and its title, the address's screen; a swipe from the left edge goes back. */
export function StackScreen({ address, modules, screens }: { address: string; modules: Record<string, ClientModule>; screens: ShellScreens }) {
  const nav = useMobileNav()!;
  const titleOf = useTitleOf(modules);
  const t = titleOf(address);
  const el = useRef<HTMLDivElement>(null);
  const dx = useRef(0);
  const press = useRef<{ id: number; x: number; y: number; axis: 'x' | 'y' | null } | null>(null);
  // the screen follows the finger without re-rendering what it shows
  const slide = (d: number, animate: boolean) => {
    dx.current = d;
    const s = el.current?.style;
    if (!s) return;
    s.transition = animate ? 'transform 160ms ease' : 'none';
    s.transform = d ? `translateX(${d}px)` : '';
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const left = e.currentTarget.getBoundingClientRect().left;
    press.current = e.clientX - left <= EDGE_PX ? { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null } : null;
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    const mx = e.clientX - p.x;
    if (p.axis === null) {
      p.axis = swipeAxis(mx, e.clientY - p.y);
      if (p.axis === 'x' && mx > 0) capturePointer(e.currentTarget, e.pointerId);
      else if (p.axis) press.current = null;
    }
    if (press.current?.axis === 'x') slide(Math.max(0, mx), false);
  };
  const onPointerUp = () => {
    const p = press.current;
    press.current = null;
    const d = dx.current;
    slide(0, true);
    if (p?.axis === 'x' && d >= SWIPE_THRESHOLD_PX) nav.back();
  };

  return (
    <div
      ref={el}
      className="flex min-h-0 flex-1 flex-col bg-bg"
      data-testid="mobile-screen"
      data-address={address}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        press.current = null;
        slide(0, true);
      }}
    >
      <header className="flex h-[52px] shrink-0 items-center gap-1 border-b border-line pr-3 pl-1">
        <button type="button" onClick={nav.back} aria-label="Back" data-testid="mobile-back" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-fg active:bg-hover">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[15.5px] font-semibold" data-testid="mobile-screen-title">
            {t.title}
          </div>
          {t.hint && <div className="truncate text-[11.5px] text-muted">{t.hint}</div>}
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <AddressView address={address} base={nav.base} modules={modules} screens={screens} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ small parts of the phone's screens */

/** A tab root's heading: large title, an optional control on the right. */
export function MobileHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 px-4">
      <h1 className="min-w-0 flex-1 truncate text-[20px] font-semibold tracking-[-0.01em]">{title}</h1>
      {children}
    </header>
  );
}

/** A section's small caps heading with its count. */
export function Eyebrow({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <div className="px-4 pt-4 pb-1.5 text-[11.5px] font-semibold tracking-wide text-muted uppercase">
      {children}
      {count !== undefined && <span className="ml-1.5 font-normal text-faint tabular-nums">{count}</span>}
    </div>
  );
}
