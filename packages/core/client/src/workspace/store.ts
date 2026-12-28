/**
 * The state of the workspace (ADR 0018 §7, D38): the tree of panes and tabs, the focused pane, full view, the stack of
 * closed tabs and the named layouts. It lives on the client only — per account × space × device, in the IndexedDB of
 * the sync cache (`SyncStore.setLocal('workspace')`, it goes with the cache on sign-out) — and is never synced: the URL
 * of the browser is the address of the focused pane, the other panes' addresses are here.
 *
 * Behaviour of the prototype (`store/store.ts` openRef / dropTab / closeTab / named layouts, README «Full view»):
 * ≤ 4 panes (the fifth — a notice), a new split and a change of focus leave full view, closed tabs come back
 * (a stack of 20), a saved layout is copied with fresh ids on every switch.
 */
import { useSyncExternalStore } from 'react';
import {
  MAX_PANES,
  activeTab,
  cloneLayout,
  countPanes,
  equalSizes,
  findPane,
  findPaneByTab,
  findSplit,
  findTab,
  insertTab,
  mapPanes,
  moveTab,
  neighbour,
  newPane,
  newTab,
  normalize,
  panes,
  removeTab,
  setSizes,
  singlePane,
  splitAt,
  uid,
  validLayout,
  type LayoutNode,
  type PaneNode,
  type Zone,
} from './layout.ts';
import { sameAddress } from './location.ts';

export interface SavedLayout {
  id: string;
  name: string;
  root: LayoutNode;
  savedAt: string;
}

export interface ClosedTab {
  path: string;
  paneId: string;
  index: number;
}

export interface WorkspaceState {
  root: LayoutNode;
  focusedPaneId: string;
  /** Full view: this pane fills the window, the others (and the sidebar) are hidden; the tree is kept. */
  fullViewPaneId: string | null;
  closedTabs: ClosedTab[];
  layouts: SavedLayout[];
  /** The named layout loaded last (the menu marks it, «modified» when the tree differs). */
  activeLayoutId: string | null;
}

/** What is kept on the device. */
export interface WorkspaceSnapshot extends WorkspaceState {
  v: 1;
}

export interface WorkspaceStorage {
  save(s: WorkspaceSnapshot): Promise<void> | void;
}

/** Something the person should be told (a toast), optionally with Undo. */
export interface WorkspaceNotice {
  kind: 'limit' | 'nothing-to-reopen' | 'layout-saved' | 'layout-updated' | 'layout-switched' | 'layout-deleted';
  text: string;
  undo?: () => void;
}

export const CLOSED_TABS_MAX = 20;

/**
 * How to open the workspace for a URL (D38 + «a direct link opens one pane»): a reload, Back/Forward, an in-app move
 * into the space, the space's root or the address the focused pane already had → the saved workspace; a fresh load of
 * another address (a link from outside) → one pane with it (named layouts and closed tabs stay).
 */
export function openMode(o: { saved: unknown; address: string; freshLoad: boolean; navigationType?: string }): 'restore' | 'single' {
  const s = o.saved as Partial<WorkspaceSnapshot> | undefined;
  if (!s || !validLayout(s.root)) return 'single';
  if (o.address === '/' || !o.freshLoad || o.navigationType === 'reload' || o.navigationType === 'back_forward') return 'restore';
  const focused = activeTab(findPane(s.root, s.focusedPaneId) ?? panes(s.root)[0]);
  return focused && sameAddress(focused.path, o.address) ? 'restore' : 'single';
}

/** The initial state: a saved one (checked, repaired) or one pane with `address`. */
export function initialState(o: { saved: unknown; address: string; mode: 'restore' | 'single'; presets?: SavedLayout[] }): WorkspaceState {
  const s = (o.saved ?? {}) as Partial<WorkspaceSnapshot>;
  const layouts = Array.isArray(s.layouts) ? s.layouts.filter((l) => l && typeof l.id === 'string' && typeof l.name === 'string' && validLayout(l.root)) : (o.presets ?? []);
  const closedTabs = Array.isArray(s.closedTabs) ? s.closedTabs.filter((c) => c && typeof c.path === 'string').slice(-CLOSED_TABS_MAX) : [];
  if (o.mode === 'single' || !validLayout(s.root)) {
    const p = singlePane(o.address);
    return { root: p, focusedPaneId: p.id, fullViewPaneId: null, closedTabs, layouts, activeLayoutId: null };
  }
  let root = normalize(s.root);
  if (!panes(root).some((p) => p.tabs.length)) root = singlePane(o.address);
  // a pane whose active tab went missing shows its first tab
  root = mapPanes(root, (p) => (p.tabs.some((t) => t.id === p.activeTabId) ? p : { ...p, activeTabId: p.tabs[0]?.id ?? null }));
  const focusedPaneId = findPane(root, s.focusedPaneId)?.id ?? panes(root)[0]!.id;
  const fullViewPaneId = findPane(root, s.fullViewPaneId)?.id ?? null;
  const state: WorkspaceState = { root, focusedPaneId, fullViewPaneId, closedTabs, layouts, activeLayoutId: layouts.some((l) => l.id === s.activeLayoutId) ? s.activeLayoutId! : null };
  // the URL wins for the focused pane — the space's root `/` too: it opens the space's first screen there, as it always
  // did (a switch of space lands on Tasks), the other panes come back as they were
  return withFocusedPath(state, o.address);
}

function withFocusedPath(s: WorkspaceState, path: string): WorkspaceState {
  const pane = findPane(s.root, s.focusedPaneId)!;
  const tab = activeTab(pane);
  if (tab && tab.path === path) return s;
  if (!tab) {
    const t = newTab(path);
    return { ...s, root: insertTab(s.root, pane.id, t) };
  }
  return { ...s, root: mapPanes(s.root, (p) => (p.id === pane.id ? { ...p, tabs: p.tabs.map((x) => (x.id === tab.id ? { ...x, path } : x)) } : p)) };
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

export class Workspace {
  private state: WorkspaceState;
  private listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private onNotice: (n: WorkspaceNotice) => void = () => undefined;

  constructor(
    initial: WorkspaceState,
    private readonly storage?: WorkspaceStorage,
    private readonly opts: { saveDelayMs?: number; homePath?: string; now?: () => string } = {},
  ) {
    this.state = initial;
  }

  /* ------------------------------------------------------------ reading */

  getState = (): WorkspaceState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  focusedPane(): PaneNode {
    return findPane(this.state.root, this.state.focusedPaneId) ?? panes(this.state.root)[0]!;
  }

  /** The address of the focused pane — what the browser's URL shows. */
  focusedPath(): string | null {
    return activeTab(this.focusedPane())?.path ?? null;
  }

  focusedTabId(): string | null {
    return this.focusedPane().activeTabId;
  }

  /* ------------------------------------------------------------ writing */

  private set(patch: Partial<WorkspaceState>) {
    const next = { ...this.state, ...patch };
    if (!findPane(next.root, next.focusedPaneId)) next.focusedPaneId = panes(next.root)[0]!.id;
    if (next.fullViewPaneId && !findPane(next.root, next.fullViewPaneId)) next.fullViewPaneId = null;
    this.state = next;
    for (const l of this.listeners) l();
    this.scheduleSave();
  }

  /** A change not written yet. */
  private dirty = false;

  /** Changes are written in the next task (several changes of one gesture — one write); `flushPending` on page hide. */
  private scheduleSave() {
    if (!this.storage) return;
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), this.opts.saveDelayMs ?? 0);
  }

  /** Write the state now. */
  async flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.dirty = false;
    await this.storage?.save({ v: 1, ...this.state });
  }

  /** Write only a change still waiting (the page is going away) — never rewrite what is on disk for nothing. */
  flushPending(): void {
    if (this.dirty) void this.flush();
  }

  /** Where notices go (the shell's toasts); returns the un-setter. */
  setNoticeHandler(fn: (n: WorkspaceNotice) => void): () => void {
    this.onNotice = fn;
    return () => {
      if (this.onNotice === fn) this.onNotice = () => undefined;
    };
  }

  private notice(n: WorkspaceNotice) {
    this.onNotice(n);
  }

  private limit() {
    this.notice({ kind: 'limit', text: `Up to ${MAX_PANES} panes — close one to split again` });
  }

  focusPane(paneId: string) {
    if (paneId !== this.state.focusedPaneId && findPane(this.state.root, paneId)) this.set({ focusedPaneId: paneId });
  }

  /** ⌘⌥← / → — also leaves full view. */
  focusNeighbour(dir: 1 | -1) {
    const next = neighbour(this.state.root, this.state.focusedPaneId, dir);
    this.set({ focusedPaneId: next.id, fullViewPaneId: null });
  }

  /** The focused pane's address follows the browser (a link, the palette, Back). */
  setFocusedPath(path: string) {
    const next = withFocusedPath(this.state, path);
    if (next !== this.state) this.set({ root: next.root });
  }

  /** A tab's address (a navigation inside a pane that is not the focused one). */
  setTabPath(tabId: string, path: string) {
    const t = findTab(this.state.root, tabId);
    if (!t || t.path === path) return;
    this.set({ root: mapPanes(this.state.root, (p) => ({ ...p, tabs: p.tabs.map((x) => (x.id === tabId ? { ...x, path } : x)) })) });
  }

  /**
   * Back / Forward landed on an entry written by `tabId`: that tab gets the address, and it (its pane) is focused. An
   * entry of a tab closed since, or one of before the reload, goes to the focused pane.
   */
  applyHistory(path: string, tabId?: string | null) {
    const pane = tabId ? findPaneByTab(this.state.root, tabId) : undefined;
    if (!pane || !tabId) return this.setFocusedPath(path);
    const root = mapPanes(this.state.root, (p) => (p.id === pane.id ? { ...p, activeTabId: tabId, tabs: p.tabs.map((x) => (x.id === tabId ? { ...x, path } : x)) } : p));
    const hidden = this.state.fullViewPaneId && this.state.fullViewPaneId !== pane.id;
    this.set({ root, focusedPaneId: pane.id, ...(hidden ? { fullViewPaneId: null } : {}) });
  }

  /** ⌘\ / the split button: the pane's current address in a new pane on its right. False at the limit. */
  split(paneId?: string, path?: string): boolean {
    const pane = findPane(this.state.root, paneId) ?? this.focusedPane();
    if (countPanes(this.state.root) >= MAX_PANES) {
      this.limit();
      return false;
    }
    const p = newPane([newTab(path ?? activeTab(pane)?.path ?? this.opts.homePath ?? '/')]);
    this.set({ root: splitAt(this.state.root, pane.id, 'right', p), focusedPaneId: p.id, fullViewPaneId: null });
    return true;
  }

  /** A new tab in a pane (the focused one by default) at `index` (the end), active; returns its id. */
  openTab(path: string, paneId?: string, index?: number): string {
    const pane = findPane(this.state.root, paneId) ?? this.focusedPane();
    const t = newTab(path);
    this.set({ root: insertTab(this.state.root, pane.id, t, index), focusedPaneId: pane.id });
    return t.id;
  }

  activateTab(paneId: string, tabId: string) {
    const pane = findPane(this.state.root, paneId);
    if (!pane?.tabs.some((t) => t.id === tabId)) return;
    if (pane.activeTabId === tabId && this.state.focusedPaneId === paneId) return;
    this.set({ root: mapPanes(this.state.root, (p) => (p.id === paneId ? { ...p, activeTabId: tabId } : p)), focusedPaneId: paneId });
  }

  /** ⌥1…8 / ⌘1…8 — the n-th tab of the focused pane; 9 — the last one. */
  activateIndex(n: number) {
    const pane = this.focusedPane();
    const tab = n === 9 ? pane.tabs.at(-1) : pane.tabs[n - 1];
    if (tab) this.activateTab(pane.id, tab.id);
  }

  /** Next / previous tab of the focused pane (wrapping). */
  cycleTab(dir: 1 | -1) {
    const pane = this.focusedPane();
    if (pane.tabs.length < 2) return;
    const i = pane.tabs.findIndex((x) => x.id === pane.activeTabId);
    this.activateTab(pane.id, pane.tabs[(i + dir + pane.tabs.length) % pane.tabs.length]!.id);
  }

  /** Close a tab (the focused pane's active one by default); the last tab of the workspace is replaced by the home. */
  closeTab(tabId?: string | null) {
    const id = tabId ?? this.focusedTabId();
    if (!id) return;
    const { root: without, tab, paneId, index } = removeTab(this.state.root, id);
    if (!tab || !paneId) return;
    let root = normalize(without);
    if (!panes(root).some((p) => p.tabs.length)) root = singlePane(this.opts.homePath ?? '/');
    const closedTabs = [...this.state.closedTabs, { path: tab.path, paneId, index }].slice(-CLOSED_TABS_MAX);
    const focusedPaneId = findPane(root, this.state.focusedPaneId)?.id ?? findPane(root, paneId)?.id ?? panes(root)[0]!.id;
    this.set({ root, closedTabs, focusedPaneId });
  }

  /** ⌥⇧T / ⌘⇧T — the last closed tab, where it was. */
  reopenClosedTab() {
    const stack = [...this.state.closedTabs];
    const last = stack.pop();
    if (!last) return this.notice({ kind: 'nothing-to-reopen', text: 'No closed tabs to reopen' });
    const pane = findPane(this.state.root, last.paneId) ?? this.focusedPane();
    const t = newTab(last.path);
    this.set({ closedTabs: stack, root: insertTab(this.state.root, pane.id, t, Math.min(last.index, pane.tabs.length)), focusedPaneId: pane.id });
  }

  /** An address dropped on a pane (a row of the shell, D39): an edge → a new split with it, the centre → a tab there. */
  openAt(path: string, paneId: string, zone: Zone) {
    if (!findPane(this.state.root, paneId)) return;
    if (zone === 'center') return void this.openTab(path, paneId);
    if (countPanes(this.state.root) >= MAX_PANES) return this.limit();
    const p = newPane([newTab(path)]);
    this.set({ root: splitAt(this.state.root, paneId, zone, p), focusedPaneId: p.id, fullViewPaneId: null });
  }

  /** Drag within a tab bar or onto another pane's bar. */
  moveTab(tabId: string, toPaneId: string, index: number) {
    const root = moveTab(this.state.root, tabId, toPaneId, index);
    if (root !== this.state.root) this.set({ root, focusedPaneId: toPaneId });
  }

  /** A tab dropped on a pane: an edge → a new split with it, the centre → into that pane. */
  dropTab(tabId: string, paneId: string, zone: Zone) {
    const { root } = this.state;
    const from = findPaneByTab(root, tabId);
    if (!from || !findPane(root, paneId)) return;
    if (zone === 'center') {
      if (from.id !== paneId) this.moveTab(tabId, paneId, Number.MAX_SAFE_INTEGER);
      return;
    }
    if (from.id === paneId && from.tabs.length === 1) return; // a pane can not be split by its only tab
    const adds = from.tabs.length > 1;
    if (adds && countPanes(root) >= MAX_PANES) return this.limit();
    const { root: without, tab } = removeTab(root, tabId);
    if (!tab) return;
    const p = newPane([tab]);
    this.set({ root: splitAt(without, paneId, zone, p), focusedPaneId: p.id, fullViewPaneId: null });
  }

  setSizes(splitId: string, sizes: number[]) {
    const s = findSplit(this.state.root, splitId);
    if (!s || s.sizes.length !== sizes.length || s.sizes.every((x, i) => Math.abs(x - sizes[i]!) < 0.5)) return;
    this.set({ root: setSizes(this.state.root, splitId, sizes) });
  }

  /** Double-click on a divider: its split's panes become equal. */
  equalize(splitId: string) {
    const s = findSplit(this.state.root, splitId);
    if (s) this.set({ root: setSizes(this.state.root, splitId, equalSizes(s.children.length)) });
  }

  /** ⌘⇧↵, ⤢, a double-click on a tab: full view on / off. */
  toggleFullView(paneId?: string) {
    const { root, fullViewPaneId } = this.state;
    if (fullViewPaneId && findPane(root, fullViewPaneId) && (!paneId || paneId === fullViewPaneId)) return this.set({ fullViewPaneId: null });
    const pane = findPane(root, paneId) ?? this.focusedPane();
    this.set({ fullViewPaneId: pane.id, focusedPaneId: pane.id });
  }

  exitFullView() {
    if (this.state.fullViewPaneId) this.set({ fullViewPaneId: null });
  }

  /* ------------------------------------------------------------ named layouts */

  saveLayoutAs(name: string): string | null {
    const n = name.trim();
    if (!n) return null;
    const existing = this.state.layouts.find((l) => l.name.toLowerCase() === n.toLowerCase());
    if (existing) {
      this.overwriteLayout(existing.id);
      return existing.id;
    }
    const l: SavedLayout = { id: uid('layout'), name: n, root: clone(this.state.root), savedAt: this.now() };
    this.set({ layouts: [...this.state.layouts, l], activeLayoutId: l.id });
    this.notice({ kind: 'layout-saved', text: `Layout “${n}” saved` });
    return l.id;
  }

  switchLayout(id: string) {
    const l = this.state.layouts.find((x) => x.id === id);
    if (!l) return;
    const root = cloneLayout(l.root);
    this.set({ root, focusedPaneId: panes(root)[0]!.id, activeLayoutId: id, fullViewPaneId: null });
    this.notice({ kind: 'layout-switched', text: `Switched to “${l.name}”` });
  }

  renameLayout(id: string, name: string) {
    const n = name.trim();
    if (!n || !this.state.layouts.some((l) => l.id === id)) return;
    this.set({ layouts: this.state.layouts.map((l) => (l.id === id ? { ...l, name: n } : l)) });
  }

  deleteLayout(id: string) {
    const l = this.state.layouts.find((x) => x.id === id);
    if (!l) return;
    const before = this.state.layouts;
    const wasActive = this.state.activeLayoutId;
    this.set({ layouts: before.filter((x) => x.id !== id), activeLayoutId: wasActive === id ? null : wasActive });
    this.notice({ kind: 'layout-deleted', text: `Layout “${l.name}” deleted`, undo: () => this.set({ layouts: before, activeLayoutId: wasActive }) });
  }

  /** Overwrite a saved layout with the current tree. */
  overwriteLayout(id: string) {
    const l = this.state.layouts.find((x) => x.id === id);
    if (!l) return;
    this.set({ layouts: this.state.layouts.map((x) => (x.id === id ? { ...x, root: clone(this.state.root), savedAt: this.now() } : x)), activeLayoutId: id });
    this.notice({ kind: 'layout-updated', text: `Layout “${l.name}” updated` });
  }

  private now() {
    return this.opts.now?.() ?? new Date().toISOString();
  }
}

/** The whole state, re-rendered on every change of the workspace. */
export function useWorkspaceState(ws: Workspace): WorkspaceState {
  return useSyncExternalStore(ws.subscribe, ws.getState, ws.getState);
}
