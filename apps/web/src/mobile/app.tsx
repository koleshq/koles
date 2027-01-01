/**
 * The mobile shell (MB1, ADR 0018 §7; plan § MB1, D37, D44, D47, Q2; prototype `mobile/MobileApp.tsx`, `App.tsx:39-49,
 * 141-148` — behaviour, not code). Below 768 CSS px the shell draws this instead of the rail and the panes — live, no
 * reload, both ways (`useIsMobile`, `shell.tsx`); everything above it (the space's store, the modules' backgrounds and
 * slots, the undo toast, the palette) stays mounted across the switch.
 *
 *  - bottom tabs: Inbox · the modules' tabs (the `mobile` slot — Chats in a team space, Tasks) · Search · You, with badges;
 *    a long press on You — the space switcher's sheet (`tabs.tsx`);
 *  - the stack: an object opened from any tab slides over it with ‹ and its title; Back — the browser's, the ‹, a swipe from
 *    the left edge (`stack.tsx`); the tab bar shows at a tab's root only;
 *  - the same theme as the desktop (W2, light / dark, density) — no skin of its own (Q2: no `data-skin`);
 *  - MB2: the shell ends above the on-screen keyboard (`useKeyboardInset`), so a composer stays in view.
 */
import { useEffect, useMemo } from 'react';
import { mobileTabs, useKeyboardInset, useSlots, type ClientModule, type Workspace } from '@koles/client';
import { useUi } from '../theme.tsx';
import { DemoBanner } from '../demo.tsx';
import { LicenseBanner } from '../license.tsx';
import type { ShellScreens } from '../workspace.tsx';
import { MobileNavProvider, StackScreen, useMobileNav } from './stack.tsx';
import { BottomTabs, TabRoot } from './tabs.tsx';
import { SpaceSheet } from './you.tsx';

/** The toasts sit above the tab bar (54 px) while the phone's shell is on. */
const TOAST_LIFT = `[data-testid='undo-toast'],[data-testid='toasts'],[data-testid='toast']{bottom:calc(64px + env(safe-area-inset-bottom))!important}`;

export function MobileShell({ base, modules, ws, screens }: { base: string; modules: Record<string, ClientModule>; ws: Workspace; screens: ShellScreens }) {
  const { slots } = useSlots();
  const tabs = useMemo(() => mobileTabs(slots.mobile), [slots.mobile]);
  return (
    <MobileNavProvider base={base} tabs={tabs} ws={ws}>
      <MobileLayout modules={modules} screens={screens} />
    </MobileNavProvider>
  );
}

function MobileLayout({ modules, screens }: { modules: Record<string, ClientModule>; screens: ShellScreens }) {
  const nav = useMobileNav()!;
  const ui = useUi();
  const tab = nav.tabs.find((t) => t.key === nav.tab) ?? nav.tabs[0]!;
  const stacked = nav.stack.length > 0;
  // MB2: the on-screen keyboard covers the bottom of the window without shrinking `100dvh` — the shell ends above it, so a
  // composer or a sheet's field stays in view
  const keyboard = useKeyboardInset();

  // the browser's chrome (the status bar of an installed app) takes the page's background, in both themes
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'theme-color';
        document.head.append(meta);
      }
      if (bg) meta.content = bg;
    });
    return () => cancelAnimationFrame(id);
  }, [ui.prefs.theme]);

  return (
    <div
      className="flex h-dvh flex-col overflow-hidden bg-bg pt-[env(safe-area-inset-top)] text-fg"
      style={keyboard ? { height: `calc(100dvh - ${keyboard}px)` } : undefined}
      data-testid="mobile-shell"
      data-tab={nav.tab}
      data-depth={nav.stack.length}
      data-keyboard={keyboard || undefined}
    >
      <style>{TOAST_LIFT}</style>
      <DemoBanner />
      <LicenseBanner />
      {/* the tab's root stays mounted under the stack: Back returns to it where it was */}
      <div className={`min-h-0 flex-1 flex-col ${stacked ? 'hidden' : 'flex'}`} data-testid="mobile-root" data-tab={tab.key}>
        <TabRoot key={tab.key} tab={tab} modules={modules} />
      </div>
      {stacked ? <StackScreen key={`${nav.stack.length}:${nav.top}`} address={nav.top} modules={modules} screens={screens} /> : <BottomTabs />}
      {nav.sheet && <SpaceSheet onClose={() => nav.setSheet(false)} />}
    </div>
  );
}
