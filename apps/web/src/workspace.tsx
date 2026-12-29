/**
 * The workspace of the shell (ADR 0018 §7, extends ADR 0017 §3): panes with tabs in the main area, each tab — an address
 * inside the space (`/m/tasks/today`, `/inbox`). This file wires the core's `Workspace` (`@koles/client`) to the app:
 *
 *  - **the URL is the address of the focused pane.** A navigation anywhere (a link, the palette, a module's
 *    `navigate`) moves the focused pane; Back / Forward land in the tab that wrote that history entry (the pane is
 *    focused), a change of focus or of the active tab rewrites the URL (`replace`, no new history entry).
 *  - what a tab shows: a module's screen with its own `useModulePath()` (per-pane `ModuleLocation`), or a screen of
 *    the shell; the router's routes only match URLs, they draw nothing themselves.
 *  - opening: a reload / Back / the space's root → the saved workspace; a fresh link from outside → one pane with it
 *    (`openMode`). The workspace is kept per account × space × device next to the sync cache (D38).
 *  - named layouts: the menu (save as, switch, rename, overwrite, delete; presets Triage and Deep work) — opened from the
 *    rail (W2).
 *  - a module's tab: the module's sidebar (W2, `ClientModule.useSidebar`, `sidebar.tsx`) next to its screen — drawn by the
 *    shell, outside the module's own drag context, so its rows drag into the workspace.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useRouter } from '@tanstack/react-router';
import {
  Icon,
  ModuleLocationProvider,
  Workspace,
  WorkspaceControls,
  WorkspaceView,
  addressOf,
  hrefOf,
  initialState,
  layoutOf,
  layoutSignature,
  openMode,
  sameAddress,
  splitAddress,
  tabLocation,
  useMe,
  useModulePath,
  useStore,
  useToasts,
  useWorkspaceState,
  type ClientModule,
  type ModuleLocation,
  type PaneInfo,
  type SavedLayout,
  type SyncStore,
  type Tab,
  type TabTitle,
} from '@koles/client';
import { ModuleSidebar } from './sidebar.tsx';

/* ------------------------------------------------------------------ opening */

/**
 * The URL the document was loaded with: a space opened at exactly this URL before any move inside the app is a fresh
 * load (a link, a typed address). Idempotent — StrictMode runs the opening twice.
 */
const DOCUMENT_HREF = typeof location === 'undefined' ? '' : location.href;
let movedInApp = false;

const WORKSPACE_KEY = 'workspace';

/** Named layouts every space starts with (the prototype's Triage and Deep work, on what the space has enabled). */
export function presetLayouts(enabled: string[]): SavedLayout[] {
  const at = new Date().toISOString();
  const tasks = enabled.includes('tasks');
  const first = enabled[0];
  const home = tasks ? '/m/tasks/today' : first ? `/m/${first}` : '/inbox';
  return [
    { id: 'layout-triage', name: 'Triage', root: layoutOf(tasks ? [['/inbox'], ['/m/tasks/today'], ['/m/tasks/upcoming']] : [['/inbox'], [home]], tasks ? [28, 36, 36] : [40, 60]), savedAt: at },
    { id: 'layout-deep', name: 'Deep work', root: layoutOf([[tasks ? '/m/tasks/mine' : home]]), savedAt: at },
  ];
}

/** The workspace of this account × space, from the device, for the URL of the page. */
export async function loadWorkspace(store: SyncStore, base: string, enabled: string[]): Promise<Workspace> {
  const saved = await store.getLocal<unknown>(WORKSPACE_KEY).catch(() => undefined);
  const address = addressOf(base, location.pathname, location.search) ?? '/';
  const freshLoad = !movedInApp && location.href === DOCUMENT_HREF;
  const navigationType = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type;
  const mode = openMode({ saved, address, freshLoad, navigationType });
  const state = initialState({ saved, address, mode, presets: presetLayouts(enabled) });
  return new Workspace(state, { save: (s) => store.setLocal(WORKSPACE_KEY, s) }, { homePath: '/' });
}

declare global {
  interface Window {
    /** Dev builds only: the workspace of the open space (e2e). */
    __kolesWorkspace?: Workspace;
  }
}

/* ------------------------------------------------------------------ the URL ↔ the focused pane */

/** Which tab wrote a history entry (`__TSR_key` → tab id): the browser tab's own history, so sessionStorage. */
function historyTags(base: string) {
  const key = `koles:ws-history:${base}`;
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(sessionStorage.getItem(key) ?? '{}') as Record<string, string>;
  } catch {
    map = {};
  }
  return {
    get: (k: string | undefined) => (k ? map[k] : undefined),
    set(k: string | undefined, tabId: string | null) {
      if (!k || !tabId || map[k] === tabId) return;
      map[k] = tabId;
      const keys = Object.keys(map);
      if (keys.length > 300) for (const x of keys.slice(0, keys.length - 300)) delete map[x];
      sessionStorage.setItem(key, JSON.stringify(map));
    },
  };
}

export function RouterSync({ ws, base }: { ws: Workspace; base: string }) {
  const router = useRouter();
  useEffect(() => {
    const tags = historyTags(base);
    const here = () => {
      const l = router.history.location;
      return { address: addressOf(base, l.pathname, l.search), key: l.state.__TSR_key ?? l.state.key };
    };
    const offHistory = router.history.subscribe(({ location: l, action }) => {
      movedInApp = true;
      const address = addressOf(base, l.pathname, l.search);
      if (address === null) return; // left the space
      const key = l.state.__TSR_key ?? l.state.key;
      if (action.type === 'PUSH' || action.type === 'REPLACE') {
        ws.setFocusedPath(address);
        tags.set(key, ws.focusedTabId());
      } else ws.applyHistory(address, tags.get(key));
    });
    const toUrl = () => {
      const want = ws.focusedPath();
      const cur = here();
      if (!want || cur.address === null) return;
      if (sameAddress(cur.address, want)) return tags.set(cur.key, ws.focusedTabId());
      void router.navigate({ href: hrefOf(base, want), replace: true });
    };
    const offWs = ws.subscribe(toUrl);
    toUrl();
    if (import.meta.env.DEV) window.__kolesWorkspace = ws; // e2e reads the state
    // a change made right before a reload / close is written before the page goes
    const hide = () => ws.flushPending();
    addEventListener('pagehide', hide);
    return () => {
      removeEventListener('pagehide', hide);
      offHistory();
      offWs();
      if (window.__kolesWorkspace === ws) delete window.__kolesWorkspace;
    };
  }, [router, ws, base]);
  return null;
}

/* ------------------------------------------------------------------ what a tab shows */

/** The screens of the shell a tab can show, by their path in the space (`/inbox` → `inbox`). */
export type ShellScreens = Record<string, ComponentType>;

interface PaneAddress {
  /** Segments of the tab's address (`/dev/discussion/d1` → `['dev', 'discussion', 'd1']`). */
  segments: string[];
  /** Go somewhere in the space from this tab (the focused pane moves the URL, another pane only its tab). */
  go: (address: string, opts?: { replace?: boolean }) => void;
}
const PaneAddressCtx = createContext<PaneAddress | null>(null);
/** The mobile shell (MB1) draws the same screens of the shell on its stack, with the address of the screen. */
export const PaneAddressProvider = PaneAddressCtx.Provider;

/** The address of the tab a screen of the shell is drawn in (its route params — a pane is not the router's match). */
export function usePaneAddress(): PaneAddress | null {
  return useContext(PaneAddressCtx);
}

const WsCtx = createContext<Workspace | null>(null);
/** The shell provides the space's workspace to everything (the sidebar's Layouts menu, the panes). */
export const WorkspaceProvider = WsCtx.Provider;
export function useWorkspace(): Workspace {
  const ws = useContext(WsCtx);
  if (!ws) throw new Error('workspace missing');
  return ws;
}

const SHELL_TITLES: Record<string, TabTitle> = {
  '': { title: 'Home', icon: 'home' },
  inbox: { title: 'Inbox', icon: 'inbox' },
  settings: { title: 'Space settings', icon: 'settings' },
  'settings/members': { title: 'Members', icon: 'users' },
  'settings/tokens': { title: 'API tokens and MCP', icon: 'key' },
  dev: { title: 'API · metrics', icon: 'activity' },
  search: { title: 'Search', icon: 'search' },
  you: { title: 'You', icon: 'user' },
  'dev/discussion': { title: 'Discussions (dev)', icon: 'chat' },
};

export function WorkspaceArea({ ws, base, modules, screens }: { ws: Workspace; base: string; modules: Record<string, ClientModule>; screens: ShellScreens }) {
  const toasts = useToasts();
  useEffect(
    () => ws.setNoticeHandler((n) => toasts?.show({ id: `workspace-${n.kind}`, text: n.text, testId: 'workspace-notice', ttlMs: 6000, ...(n.undo ? { action: { label: 'Undo', run: n.undo } } : {}) })),
    [ws, toasts],
  );

  const titleOf = useTitleOf(modules);
  const newTabPath = useCallback(() => newTabPathOf(modules), [modules]);
  const renderTab = useCallback((tab: Tab, pane: PaneInfo) => <TabScreen tab={tab} pane={pane} base={base} modules={modules} screens={screens} />, [base, modules, screens]);

  return <WorkspaceView workspace={ws} renderTab={renderTab} titleOf={titleOf} newTabPath={newTabPath} />;
}

/** The title of an address: a tab's, the header of a screen on the phone's stack (MB1). */
export function useTitleOf(modules: Record<string, ClientModule>): (path: string) => TabTitle {
  const me = useMe();
  const store = useStore();
  return useCallback(
    (path: string): TabTitle => {
      const loc = tabLocation(path);
      if (!loc.module && loc.segments[0] === 'people' && loc.segments.length === 2) return { title: me.members.find((x) => x.id === loc.segments[1])?.name ?? 'Person', icon: 'user', hint: 'Profile' };
      if (loc.module) {
        const m = modules[loc.module];
        const own = m?.tabTitle?.(loc.segments, store);
        if (own) return { title: own.title, icon: own.icon ?? m?.icon, hint: m?.title };
        const hint = loc.segments.filter((s) => s.length > 1).join(' / ') || undefined;
        return { title: m?.title ?? loc.module, icon: m?.icon, hint };
      }
      const key = loc.segments.join('/');
      return SHELL_TITLES[key] ?? (loc.segments[0] === 'dev' && loc.segments[1] === 'discussion' ? SHELL_TITLES['dev/discussion']! : { title: key || 'Home' });
    },
    [modules, me.members, store],
  );
}

/** The address of a new tab: the space's first module. */
const newTabPathOf = (modules: Record<string, ClientModule>) => (modules.tasks ? '/m/tasks' : Object.keys(modules)[0] ? `/m/${Object.keys(modules)[0]}` : '/inbox');

/** The single pane's buttons (new tab, split, full view) in the shell's top row, while that pane has no tab bar. */
export function TopControls({ modules }: { modules: Record<string, ClientModule> }) {
  const ws = useWorkspace();
  const newTabPath = useCallback(() => newTabPathOf(modules), [modules]);
  return <WorkspaceControls workspace={ws} newTabPath={newTabPath} />;
}

function TabScreen({ tab, pane, base, modules, screens }: { tab: Tab; pane: PaneInfo; base: string; modules: Record<string, ClientModule>; screens: ShellScreens }) {
  const ws = useWorkspace();
  const router = useRouter();
  const tabId = tab.id;
  // a link inside the space: the focused pane moves the URL (its history), another pane only its own tab
  const go = useCallback(
    (href: string, opts?: { replace?: boolean }) => {
      const { pathname, searchStr } = splitAddress(href);
      const address = addressOf(base, pathname, searchStr);
      if (address !== null && !(pane.isFocused() && ws.focusedTabId() === tabId)) return ws.setTabPath(tabId, address);
      void router.navigate({ href, replace: opts?.replace });
    },
    [base, pane, ws, tabId, router],
  );
  const loc = tabLocation(tab.path);
  const paneAddress: PaneAddress = { segments: loc.segments, go: (address, opts) => go(hrefOf(base, address), opts) };

  if (loc.module) return <ModuleTab key={loc.module} module={loc.module} path={tab.path} base={base} go={go} focused={pane.focused} m={modules[loc.module]} ws={ws} />;
  if (!loc.segments.length) return <SpaceHome go={paneAddress.go} modules={modules} />;
  return <PaneAddressCtx.Provider value={paneAddress}>{shellScreenAt(screens, loc.segments) ?? <div className="p-8 text-sm text-zinc-500">Nothing at “{tab.path}” in this space.</div>}</PaneAddressCtx.Provider>;
}

/** The screen of the shell at an address's segments (`['people', id]` → `people/:id`), drawn; undefined — none there. */
export function shellScreenAt(screens: ShellScreens, segments: readonly string[]): ReactNode | undefined {
  const key = segments.join('/');
  // a screen with an id at its end is registered as `<path>/:id` (`people/:id`); the dev discussions predate that
  const screen = screens[key] ?? screens[`${segments.slice(0, -1).join('/')}/:id`] ?? (segments[0] === 'dev' && segments[1] === 'discussion' && segments.length === 3 ? screens['dev/discussion'] : undefined);
  return screen ? createElement(screen) : undefined;
}

/** A module's screen with the tab's address as its subtree of the URL (ADR 0017 §3): `useModulePath()` reads it. */
function ModuleTab({ module, path, base, go, focused, m, ws }: { module: string; path: string; base: string; go: ModuleLocation['go']; focused: boolean; m: ClientModule | undefined; ws: Workspace }) {
  const { pathname, searchStr } = splitAddress(path);
  const location = useMemo<ModuleLocation>(() => ({ base: `${base}/m/${module}`, pathname: `${base}${pathname}`, searchStr, go }), [base, module, pathname, searchStr, go]);
  if (!m) return <div className="p-8 text-sm text-zinc-500">Module “{module}” is not enabled in this space.</div>;
  return (
    <ModuleLocationProvider value={location}>
      {import.meta.env.DEV && focused && <ModulePathProbe />}
      <div className="flex h-full min-h-0">
        {m.useSidebar && <ModuleSidebar module={m} ws={ws} />}
        <div className="flex min-w-0 flex-1 flex-col">
          <m.View />
        </div>
      </div>
    </ModuleLocationProvider>
  );
}

/** `/acme` → the space's first screen: Tasks when enabled, otherwise the first enabled module (in this tab). */
function SpaceHome({ go, modules }: { go: PaneAddress['go']; modules: Record<string, ClientModule> }) {
  const first = modules.tasks ? 'tasks' : Object.keys(modules)[0];
  const done = useRef(false);
  useEffect(() => {
    if (!first || done.current) return;
    done.current = true;
    go(`/m/${first}`, { replace: true });
  }, [first, go]);
  return first ? null : <div className="p-8 text-sm text-zinc-500">No modules are enabled in this space yet.</div>;
}

/** Dev builds only: what `useModulePath()` of the focused pane sees, for e2e (`client-core.spec.ts`). */
function ModulePathProbe() {
  const p = useModulePath();
  useEffect(() => {
    window.__kolesModulePath = p;
    return () => {
      if (window.__kolesModulePath === p) delete window.__kolesModulePath;
    };
  }, [p]);
  return <output hidden data-testid="module-path" data-segments={JSON.stringify(p.segments)} data-search={JSON.stringify(p.search)} />;
}

/* ------------------------------------------------------------------ named layouts */

/**
 * Save the current layout, switch, rename, overwrite, delete (prototype `components/LayoutsMenu.tsx`). The rail opens it
 * in its popover (Escape and a press outside close it there); the palette offers the same actions (W2).
 */
export function LayoutsMenu({ onClose }: { onClose: () => void }) {
  const ws = useWorkspace();
  const s = useWorkspaceState(ws);
  const current = layoutSignature(s.root);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; v: string } | null>(null);
  return (
    <div className="p-1.5 text-[13px]" data-testid="layouts-menu">
      <div className="px-2 pt-1 pb-1.5 text-[11.5px] font-medium text-muted">Layouts</div>
      {s.layouts.length === 0 && <div className="px-2 py-1 text-[12.5px] text-muted">No saved layouts yet.</div>}
      {s.layouts.map((l) => {
        const active = l.id === s.activeLayoutId;
        const modified = active && layoutSignature(l.root) !== current;
        if (renaming?.id === l.id)
          return (
            <form
              key={l.id}
              className="flex items-center gap-1 px-1 py-0.5"
              onSubmit={(e) => {
                e.preventDefault();
                ws.renameLayout(l.id, renaming.v);
                setRenaming(null);
              }}
            >
              <input autoFocus value={renaming.v} data-testid="layout-rename-input" onChange={(e) => setRenaming({ id: l.id, v: e.target.value })} onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setRenaming(null))} className="h-7 min-w-0 flex-1 rounded-md border border-copper-300 bg-bg px-2 outline-none" />
              <button type="submit" className="h-7 rounded-md bg-primary px-2 text-[12px] font-medium text-on-primary" data-testid="layout-rename-save">
                Save
              </button>
            </form>
          );
        return (
          <div key={l.id} className={`group flex h-8 items-center gap-1 rounded-md pr-1 pl-2 hover:bg-hover ${active ? 'bg-active' : ''}`} data-testid="layout-item" data-layout={l.name} data-active={active ? 'true' : 'false'}>
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
              onClick={() => {
                ws.switchLayout(l.id);
                onClose();
              }}
              data-testid="layout-switch"
            >
              <span className="w-3.5 text-copper-600">{active && <Icon name="check" size={14} />}</span>
              <span className="truncate">{l.name}</span>
              {modified && <span className="text-[11px] text-muted italic" data-testid="layout-modified">modified</span>}
            </button>
            <span className="flex items-center opacity-60 group-hover:opacity-100">
              <IconBtn title="Overwrite with the current layout" onClick={() => ws.overwriteLayout(l.id)} action="overwrite">
                <Icon name="refresh" size={14} />
              </IconBtn>
              <IconBtn title="Rename" onClick={() => setRenaming({ id: l.id, v: l.name })} action="rename">
                <Icon name="edit" size={14} />
              </IconBtn>
              <IconBtn title="Delete" onClick={() => ws.deleteLayout(l.id)} action="delete">
                <Icon name="trash" size={14} />
              </IconBtn>
            </span>
          </div>
        );
      })}
      <div className="my-1.5 h-px bg-line" />
      <form
        className="flex items-center gap-1 px-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          ws.saveLayoutAs(name);
          setName('');
        }}
      >
        <input value={name} data-testid="layout-name-input" onChange={(e) => setName(e.target.value)} placeholder="Save current layout as…" aria-label="Save current layout as" className="h-7 min-w-0 flex-1 bg-transparent px-1 outline-none placeholder:text-faint" />
        <button type="submit" disabled={!name.trim()} className="h-7 rounded-md bg-primary px-2 text-[12px] font-medium text-on-primary disabled:opacity-40" data-testid="layout-save">
          Save
        </button>
      </form>
    </div>
  );
}

function IconBtn({ children, title, onClick, action }: { children: ReactNode; title: string; onClick: () => void; action: string }) {
  return (
    <button type="button" title={title} aria-label={title} data-layout-action={action} onClick={onClick} className="flex h-6 w-6 items-center justify-center rounded text-[12px] text-muted hover:bg-active hover:text-fg">
      {children}
    </button>
  );
}
